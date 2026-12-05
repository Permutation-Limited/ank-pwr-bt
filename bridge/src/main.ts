// solix-bridge: a SOLIX power station over Bluetooth (BlueZ), exposed as a
// Matter device. Configuration comes from the environment:
//
//   SOLIX_ADDRESS        station Bluetooth address (recommended), e.g. AA:BB:CC:DD:EE:FF
//   SOLIX_NAME_PREFIX    otherwise the first device whose name starts with this ("SOLIX")
//   BRIDGE_DATA          state directory (default /data): bridge.json + Matter storage
//   MATTER_PORT          Matter UDP port (default 5540)
//   MATTER_INTERFACE     network interface to announce on, e.g. eth0 (default all)
//   STALE_AFTER_S        show readings as unknown after this long without the station (default 120)
//   SOLIX_DEBUG          log every protocol frame
//   SOLIX_ALLOW_AC_SWITCH let controllers switch the AC output (default: its switch only shows the state)
//
// bridge.json holds this bridge's SOLIX client id (the station approves it
// once, with a button press) and its Matter passcode and discriminator.

import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SystemBus } from "./dbus";
import { SolixMatterNode } from "./matter";
import { Station, type StationStatus } from "./station";

interface BridgeState {
  clientId: string;
  passcode: number;
  discriminator: number;
}

/** Passcodes the Matter spec forbids. */
const INVALID_PASSCODES = new Set([
  0, 11111111, 22222222, 33333333, 44444444, 55555555, 66666666, 77777777, 88888888, 99999999, 12345678, 87654321,
]);

const log = (scope: string) => (msg: string) => console.log(`${new Date().toISOString()} [${scope}] ${msg}`);
const main = log("bridge");

function loadState(dir: string): BridgeState {
  const file = join(dir, "bridge.json");
  try {
    return JSON.parse(readFileSync(file, "utf8")) as BridgeState;
  } catch {
    let passcode = 0;
    while (INVALID_PASSCODES.has(passcode)) passcode = randomInt(1, 99_999_999);
    const state: BridgeState = { clientId: randomUUID(), passcode, discriminator: randomInt(0, 4096) };
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    main(`created ${file} (new client id and Matter passcode)`);
    return state;
  }
}

async function run() {
  const env = process.env;
  const address = env.SOLIX_ADDRESS?.trim().toUpperCase() || undefined;
  const namePrefix = env.SOLIX_NAME_PREFIX?.trim() || (address ? undefined : "SOLIX");
  const dataDir = env.BRIDGE_DATA || "/data";
  const staleMs = Number(env.STALE_AFTER_S || 120) * 1000;
  const state = loadState(dataDir);

  const matter = await SolixMatterNode.create({
    storagePath: join(dataDir, "matter"),
    port: Number(env.MATTER_PORT || 5540),
    networkInterface: env.MATTER_INTERFACE || undefined,
    passcode: state.passcode,
    discriminator: state.discriminator,
    uniqueId: `solix-bridge-${(address ?? namePrefix ?? "station").replace(/[^0-9A-Za-z]/g, "").toLowerCase()}`,
    serialNumber: address ?? "unknown",
    allowAcSwitch: env.SOLIX_ALLOW_AC_SWITCH === "1",
    control: async (id, values) => {
      const spec = station.model.settings?.find((s) => s.id === id);
      if (!spec) throw new Error(`${station.model.name} has no setting ${id}`);
      await station.sendSetting(spec, values);
    },
    log: log("matter"),
  });

  const bus = new SystemBus((e) => {
    main(`D-Bus error: ${e.message}; exiting so the container restarts`);
    process.exit(1);
  });

  let staleTimer: ReturnType<typeof setTimeout> | undefined;
  const onStatus = (s: StationStatus) => {
    main(`station: ${s}`);
    if (s === "streaming") {
      clearTimeout(staleTimer);
      staleTimer = undefined;
    } else if (!staleTimer) {
      staleTimer = setTimeout(() => {
        main(`station unreachable for ${staleMs / 1000}s; readings now unknown`);
        matter.clear();
      }, staleMs);
    }
  };

  const station = new Station({
    bus,
    match: { address, namePrefix },
    clientId: state.clientId,
    log: log("station"),
    debug: !!env.SOLIX_DEBUG,
    onStatus,
    onTelemetry: (f) => matter.update(f),
  });

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    main(`${sig}: releasing the station and stopping`);
    clearTimeout(staleTimer);
    await station.stop().catch(() => undefined);
    await matter.close().catch(() => undefined);
    bus.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await matter.start();
  main(`looking for ${address ?? `a device named ${namePrefix}*`}`);
  station.start();
}

/** An error with its causes (matter.js reports validation failures as nested AggregateErrors). */
function describe(e: unknown, depth = 0): string {
  const pad = "  ".repeat(depth);
  if (!(e instanceof Error)) return `${pad}${String(e)}`;
  const lines = [`${pad}${depth ? e.message : e.stack}`];
  for (const sub of (e as Partial<AggregateError>).errors ?? []) lines.push(describe(sub, depth + 1));
  if (e.cause) lines.push(describe(e.cause, depth + 1));
  return lines.join("\n");
}

run().catch((e) => {
  main(`fatal: ${describe(e)}`);
  process.exit(1);
});
