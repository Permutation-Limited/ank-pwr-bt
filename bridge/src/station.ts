// Keeps one authorized SOLIX session alive over BlueZ: find the station,
// connect, hand the link to the shared SessionDriver (handshake, model
// commands, decoding: protocol/driver.ts, as in the web app), wait for the
// on-device button approval the first time, and reconnect with backoff
// whenever the link drops or goes quiet. Reports merged telemetry fields.

import {
  ANKER_COMPANY_ID, type DeviceModel, type SessionState, SessionDriver, type SettingSpec, type TelemetryField, errMsg,
  parseAnkerRecord,
} from "../../web/src/protocol";
import { BluezLink, type DeviceMatch, findDevice } from "./bluez";
import type { SystemBus } from "./dbus";

/** Give up on a handshake that hasn't authorized in this long (unless waiting for the button). */
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** How long to wait for the button press if the station doesn't say. */
const DEFAULT_CONFIRM_WINDOW_S = 60;
/** Reconnect if no telemetry arrives for this long while authorized (it streams every ~3 s). */
const TELEMETRY_WATCHDOG_MS = 30_000;
const BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000];

export type StationStatus =
  | "stopped" | "searching" | "connecting" | "handshaking" | "awaiting-button" | "streaming" | "waiting-to-retry";

export interface StationOptions {
  bus: SystemBus;
  match: DeviceMatch;
  /** Registered with the station (x027); approved once with a button press. */
  clientId: string;
  log(msg: string): void;
  /** Also log every protocol frame. */
  debug?: boolean;
  onStatus?(status: StationStatus): void;
  /** Every telemetry message, with all fields seen so far merged in (canonical units, °C). */
  onTelemetry?(fields: ReadonlyMap<string, TelemetryField>): void;
}

export class Station {
  readonly fields = new Map<string, TelemetryField>();
  status: StationStatus = "stopped";

  private readonly driver: SessionDriver;
  private link: BluezLink | null = null;
  private running = false;
  private attempt = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private lastTelemetry = 0;
  /** Bumped on every connection attempt; stale link callbacks compare against it. */
  private generation = 0;

  constructor(private readonly opts: StationOptions) {
    this.driver = new SessionDriver({
      clientId: opts.clientId,
      write: (frame) => {
        if (!this.link) throw new Error("not connected");
        return this.link.write(frame);
      },
      log: (m) => { if (opts.debug || !m.startsWith("solix: ")) opts.log(m); },
      onState: (s) => this.onSessionState(s),
      onSettled: (ok, reason) => { if (!ok) this.retry(`handshake: ${reason ?? "failed"}`); },
      onMessage: (m) => {
        if (!m.fields.length) return;
        this.lastTelemetry = Date.now();
        for (const f of m.fields) this.fields.set(f.key, f);
        this.opts.onTelemetry?.(this.fields);
      },
    });
  }

  get model(): DeviceModel { return this.driver.model; }
  get authorized() { return this.driver.authorized; }

  start() {
    if (this.running) return;
    this.running = true;
    void this.connectLoop();
  }

  async stop() {
    this.running = false;
    this.generation++;
    this.clearTimers();
    this.driver.stop();
    await this.link?.disconnect();
    this.link = null;
    this.setStatus("stopped");
  }

  /** Send one settings command (values in the spec's field order). */
  async sendSetting(spec: SettingSpec, values: number[]) {
    if (!this.driver.authorized) throw new Error("station not connected");
    await this.driver.sendSetting(spec, values);
  }

  // ---------------------------------------------------------------- lifecycle

  private setStatus(s: StationStatus) {
    if (this.status === s) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }

  private later(ms: number, fn: () => void) {
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    this.timers.add(t);
  }

  private clearTimers() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private async connectLoop() {
    if (!this.running) return;
    const gen = ++this.generation;
    this.clearTimers();
    const log = this.opts.log;
    try {
      this.setStatus("searching");
      const device = await findDevice(this.opts.bus, this.opts.match);
      if (gen !== this.generation) return;
      log(`found ${device.name ?? "?"} ${device.address}${device.rssi !== undefined ? ` (RSSI ${device.rssi} dBm)` : ""}`);

      const anker = device.manufacturerData.get(ANKER_COMPANY_ID);
      const record = anker ? parseAnkerRecord(new DataView(anker.buffer, anker.byteOffset, anker.byteLength)) : null;
      this.driver.setHints({ name: device.name, productType: record?.productType, capability: record?.capability });

      this.setStatus("connecting");
      const link = new BluezLink(this.opts.bus, device, {
        log: (m) => log(`ble: ${m}`),
        onData: (b) => { if (gen === this.generation) void this.driver.handleNotification(b); },
        onDisconnected: () => {
          if (gen !== this.generation) return;
          this.driver.noteLinkLost();
          this.retry("station dropped the link");
        },
      });
      this.link = link;
      await link.connect();
      if (gen !== this.generation) { await link.disconnect(); return; }

      this.setStatus("handshaking");
      await this.driver.start();
      this.later(HANDSHAKE_TIMEOUT_MS, () => {
        if (gen === this.generation && this.status === "handshaking") this.retry("handshake timed out");
      });
    } catch (e) {
      if (gen === this.generation) this.retry(errMsg(e));
    }
  }

  private onSessionState(state: SessionState) {
    const gen = this.generation;
    if (state === "authorized") {
      this.attempt = 0;
      this.setStatus("streaming");
      this.lastTelemetry = Date.now();
      this.watchdog(gen);
    } else if (state === "awaiting-confirmation") {
      const w = this.driver.announcement.confirmationWindow ?? DEFAULT_CONFIRM_WINDOW_S;
      this.opts.log(`>>> APPROVE THE BRIDGE ON THE STATION: short-press its IoT (or power) button within ${w} s <<<`);
      this.setStatus("awaiting-button");
      this.clearTimers();
      this.later((w + 5) * 1000, () => {
        if (gen === this.generation && this.status === "awaiting-button") this.retry("button not pressed in time");
      });
    }
  }

  private watchdog(gen: number) {
    this.later(5_000, () => {
      if (gen !== this.generation) return;
      if (Date.now() - this.lastTelemetry > TELEMETRY_WATCHDOG_MS) {
        this.retry(`no telemetry for ${TELEMETRY_WATCHDOG_MS / 1000}s`);
      } else {
        this.watchdog(gen);
      }
    });
  }

  private retry(reason: string) {
    if (!this.running) return;
    const gen = ++this.generation;
    this.clearTimers();
    this.driver.stop();
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
    this.attempt++;
    this.opts.log(`${reason}; reconnecting in ${delay / 1000}s`);
    this.setStatus("waiting-to-retry");
    const link = this.link;
    this.link = null;
    void Promise.resolve(link?.disconnect()).catch(() => undefined).finally(() => {
      this.later(delay, () => { if (gen === this.generation) void this.connectLoop(); });
    });
  }
}
