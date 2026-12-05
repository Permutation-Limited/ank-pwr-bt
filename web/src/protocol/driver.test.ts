// SessionDriver tests: handshake choice, resend/fallback timing and a full
// session against a fake station that runs the device side of the plain
// handshake with this package's own crypto. Run with `bazel test //web:driver_test`.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { concat, fromHex, hex, u8, utf8 } from "./bytes";
import { type SessionKeys, cbcDecrypt, cbcEncrypt, deriveSessionKeys, generateEcdhKey, publicXY } from "./crypto";
import { type DriverMessage, SessionDriver, type Timers } from "./driver";
import {
  CHANNEL_NEGOTIATION, type Params, buildCommand, buildPacket, buildParams, channelOf, parseCommand, parsePacket,
  parseParams,
} from "./packet";

const tick = () => new Promise((r) => setTimeout(r, 0));

async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), `timed out waiting for ${what}`);
}

/** Timers that only fire when the test says so. */
function manualTimers() {
  const pending = new Map<number, () => void>();
  let next = 0;
  const timers: Timers = {
    set: (fn) => { pending.set(++next, fn); return next; },
    clear: (h) => { pending.delete(h as number); },
  };
  return {
    timers,
    get count() { return pending.size; },
    /** Run every pending timer once, then let async work settle. */
    async fire() {
      const fns = [...pending.values()];
      pending.clear();
      for (const fn of fns) fn();
      for (let i = 0; i < 5; i++) await tick();
    },
  };
}

/** Telemetry tags captured live from a C2000 Gen 2 set to °F (see solix.test.ts). */
const C2000_TELEMETRY: [number, Uint8Array][] = [
  [0xa2, fromHex("062011415858585858585858303030303030303100054131373833060102010001")],
  [0xa4, fromHex("04 00 00 00 00 20 03 3c 01 00 00 00 00 01 a0 05 0a 00 01 00 01 00 00 00 64 01 00 00 00 00 00 00 08 00".replace(/ /g, ""))],
  [0xa5, fromHex("04180064e800")],
  [0xa6, fromHex("04200000006600430064")],
];

/**
 * The device side of the plain-outer handshake (as recorded from a C1000 in
 * solix.test.ts), then one encrypted c421 telemetry push in answer to the
 * Gen 2 subscribe command (4100).
 */
class FakeStation {
  keys: SessionKeys | null = null;
  readonly received: { cmd: string; msgtype: number; params: Params }[] = [];

  constructor(private readonly deliver: (frame: Uint8Array) => void) {}

  async onFrame(frame: Uint8Array) {
    const p = parsePacket(frame);
    const c = parseCommand(p.cmd);
    const payload = c.encrypted ? await cbcDecrypt(this.keys!, p.payload) : p.payload;
    const { params } = parseParams(payload);
    this.received.push({ cmd: hex(p.cmd), msgtype: c.msgtype, params });
    if (channelOf(p.pattern) === CHANNEL_NEGOTIATION) {
      switch (c.msgtype) {
        case 0x001: return this.reply(0x801, [[0xa1, u8(1)]]);
        case 0x003: return this.reply(0x803, [[0xa1, u8(2)], [0xa2, fromHex("fd00")], [0xa3, u8(0x44)], [0xa5, u8(2)]]);
        case 0x029: return this.reply(0x829, [[0xa1, u8(3)], [0xa4, utf8("TESTSERIAL000001")]]);
        case 0x005: return this.reply(0x805, []);
        case 0x021: {
          const pair = await generateEcdhKey();
          this.keys = await deriveSessionKeys(pair, params.get(0xa1)!);
          return this.reply(0x821, [[0xa1, await publicXY(pair)]]);
        }
        case 0x022: return this.reply(0x822, [[0xa1, u8(1)]], true);
      }
    } else if (hex(p.cmd) === "4100") {
      // Telemetry: channel 0f, cmd c421 = fragmented | encrypted | 0x421, one fragment (0x11).
      const body = await cbcEncrypt(this.keys!, buildParams(C2000_TELEMETRY));
      this.deliver(buildPacket(fromHex("03010f"), fromHex("c421"), concat(u8(0x11), body)));
    }
  }

  private async reply(msgtype: number, tags: [number, Uint8Array][], encrypted = false) {
    const plain = concat(u8(0), buildParams(tags)); // status 00, then tags
    const body = encrypted ? await cbcEncrypt(this.keys!, plain) : plain;
    this.deliver(buildPacket(fromHex("030001"), buildCommand({ encrypted, msgtype }), body));
  }
}

describe("handshake choice", () => {
  const driver = (hints = {}) => new SessionDriver({ write: async () => {} }, hints);

  test("explicit setting, then advertised capability, then model, then plain", () => {
    assert.equal(driver().chooseOuter(), "plain");
    assert.equal(driver({ name: "SOLIX C2000 Gen 2" }).chooseOuter(), "encrypted"); // model preference
    assert.equal(driver({ name: "SOLIX C2000 Gen 2", capability: 0x00 }).chooseOuter(), "plain"); // advertisement wins
    assert.equal(driver({ capability: 0x04 }).chooseOuter(), "encrypted");
    const d = driver({ capability: 0x04 });
    d.settings.outer = "plain";
    assert.equal(d.chooseOuter(), "plain"); // explicit setting wins
  });

  test("advertisement hints re-resolve the model until a session starts", async () => {
    const models: string[] = [];
    const d = new SessionDriver({ write: async () => {}, onModel: (m) => models.push(m.id) });
    assert.equal(d.model.id, "solix-generic");
    d.setHints({ productType: "b118" });
    assert.deepEqual(models, ["solix-gen2"]);
    await d.start();
    d.setHints({ name: "SOLIX C2000 Gen 2" });
    assert.equal(d.model.id, "solix-gen2");
    d.stop();
  });

  test("a link dropped before the plain handshake was answered switches to encrypted, once", async () => {
    const d = driver();
    await d.start();
    assert.equal(d.noteLinkLost(), true);
    assert.equal(d.chooseOuter(), "encrypted");
    await d.start();
    assert.equal(d.noteLinkLost(), false);
  });
});

describe("retries", () => {
  test("resends x001, falls back to encrypted, then gives up once", async () => {
    const t = manualTimers();
    const sent: string[] = [];
    const settled: [boolean, string?][] = [];
    const d = new SessionDriver({
      write: async (f) => { sent.push(hex(parsePacket(f).cmd)); },
      onSettled: (ok, reason) => settled.push([ok, reason]),
      timers: t.timers,
      maxOpens: 3,
    });
    await d.start();
    assert.deepEqual(sent, ["0001"]);
    await t.fire();
    await t.fire();
    assert.deepEqual(sent, ["0001", "0001", "0001"]);
    await t.fire(); // three plain opens unanswered: encrypted handshake (cmd flag 0x4000)
    assert.equal(d.session?.outer, "encrypted");
    assert.equal(sent.at(-1), "4001");
    await t.fire();
    await t.fire();
    await t.fire();
    assert.deepEqual(settled, [[false, "device never answered the handshake"]]);
    assert.equal(t.count, 0);
  });

  test("an explicit outer never falls back", async () => {
    const t = manualTimers();
    const settled: boolean[] = [];
    const d = new SessionDriver({ write: async () => {}, onSettled: (ok) => settled.push(ok), timers: t.timers, maxOpens: 1 });
    d.settings.outer = "plain";
    await d.start();
    await t.fire();
    assert.equal(d.session?.outer, "plain");
    assert.deepEqual(settled, [false]);
  });
});

describe("session", () => {
  test("authorizes, subscribes, identifies the model and decodes telemetry in °C", async () => {
    let driver!: SessionDriver;
    const station = new FakeStation((f) => queueMicrotask(() => void driver.handleNotification(f)));
    const messages: DriverMessage[] = [];
    const states: string[] = [];
    const settled: boolean[] = [];
    driver = new SessionDriver({
      clientId: "test-client",
      write: async (f) => { queueMicrotask(() => void station.onFrame(f)); },
      onState: (s) => states.push(s),
      onSettled: (ok) => settled.push(ok),
      onMessage: (m) => messages.push(m),
    }, { productType: "b118" }); // advertises as a C1000 Gen 2...
    driver.settings.outer = "plain";
    await driver.start();
    await until(() => messages.length > 0, "telemetry");

    assert.ok(states.includes("authorized"));
    assert.deepEqual(settled, [true]);
    // The model's start-up command went out: 4100 a1=21 (subscribe).
    const sub = station.received.find((r) => r.cmd === "4100");
    assert.equal(hex(sub!.params.get(0xa1)!), "21");
    // The client id is registered in x001.
    assert.equal(new TextDecoder().decode(station.received[0]!.params.get(0xa2)!), "test-client");

    // ...but its telemetry names an A1783: the driver switches to the C2000 Gen 2 model.
    assert.equal(driver.model.id, "solix-c2000-gen2");
    const fields = new Map(messages.at(-1)!.fields.map((f) => [f.key, f]));
    assert.equal(fields.get("device_pn")?.value, "A1783");
    // Canonical units: 24 °C even though the station displays °F...
    assert.deepEqual([fields.get("temperature")?.value, fields.get("temperature")?.unit], [24, "°C"]);
    assert.equal(fields.get("main_battery_soc")?.value, 100);
    // ...and the model's presentation converts for display.
    const shown = new Map(driver.model.present!(messages.at(-1)!.fields).map((f) => [f.key, f]));
    assert.deepEqual([shown.get("temperature")?.value, shown.get("temperature")?.unit], [75, "°F"]);
    driver.stop();
  });
});
