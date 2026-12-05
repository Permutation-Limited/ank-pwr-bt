// BLE GATT link to a SOLIX station through BlueZ over D-Bus, the Linux
// counterpart of web/src/ble/'s Web Bluetooth calls. Talks to the host's
// bluetoothd, so it shares the adapter with Home Assistant instead of taking
// raw HCI.

import { SOLIX_COMMAND, SOLIX_TELEMETRY } from "../../web/src/protocol";
import { type DbusMessage, type SystemBus, dict, unwrap } from "./dbus";

const BLUEZ = "org.bluez";
const DEVICE = "org.bluez.Device1";
const ADAPTER = "org.bluez.Adapter1";
const CHARACTERISTIC = "org.bluez.GattCharacteristic1";
const PROPS = "org.freedesktop.DBus.Properties";


export interface DeviceMatch {
  /** Bluetooth address, e.g. "AA:BB:CC:DD:EE:FF". Preferred: names aren't unique. */
  address?: string;
  /** Advertised name prefix, used when no address is configured. */
  namePrefix?: string;
}

export interface FoundDevice {
  path: string;
  address: string;
  name?: string;
  rssi?: number;
  /** Manufacturer data by company id. */
  manufacturerData: Map<number, Uint8Array>;
}

type Objects = Map<string, Record<string, Record<string, unknown>>>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function managedObjects(bus: SystemBus): Promise<Objects> {
  const raw = await bus.call<[string, [string, unknown][]][]>({
    destination: BLUEZ, path: "/", interface: "org.freedesktop.DBus.ObjectManager", member: "GetManagedObjects",
  });
  const out: Objects = new Map();
  for (const [path, ifaces] of raw) {
    const byIface: Record<string, Record<string, unknown>> = {};
    for (const [iface, props] of ifaces) byIface[iface] = dict(props);
    out.set(path, byIface);
  }
  return out;
}

function toDevice(path: string, p: Record<string, unknown>): FoundDevice {
  const manufacturerData = new Map<number, Uint8Array>();
  for (const [id, v] of (p.ManufacturerData ?? []) as [number, unknown][]) {
    manufacturerData.set(id, new Uint8Array(unwrap(v) as Buffer));
  }
  return {
    path,
    address: String(p.Address),
    name: p.Name as string | undefined,
    rssi: p.RSSI as number | undefined,
    manufacturerData,
  };
}

function matches(d: FoundDevice, m: DeviceMatch) {
  if (m.address) return d.address.toUpperCase() === m.address.toUpperCase();
  return !!m.namePrefix && !!d.name?.startsWith(m.namePrefix);
}

/**
 * Find the station among BlueZ's known devices. If it isn't known yet (BlueZ
 * forgets unpaired devices it hasn't heard for a while), run an LE discovery
 * until it shows up or the timeout passes.
 */
export async function findDevice(bus: SystemBus, m: DeviceMatch, timeoutMs = 30_000): Promise<FoundDevice> {
  const lookup = async () => {
    for (const [path, ifaces] of await managedObjects(bus)) {
      const p = ifaces[DEVICE];
      if (!p) continue;
      const d = toDevice(path, p);
      if (matches(d, m)) return d;
    }
    return undefined;
  };
  const known = await lookup();
  if (known) return known;

  const adapter = [...(await managedObjects(bus))].find(([, i]) => i[ADAPTER])?.[0];
  if (!adapter) throw new Error("no Bluetooth adapter found");
  await bus.call({
    destination: BLUEZ, path: adapter, interface: ADAPTER, member: "SetDiscoveryFilter",
    signature: "a{sv}", body: [[["Transport", ["s", "le"]]]],
  }).catch(() => undefined);
  await bus.call({ destination: BLUEZ, path: adapter, interface: ADAPTER, member: "StartDiscovery" });
  try {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      await sleep(2000);
      const d = await lookup();
      if (d) return d;
    }
    throw new Error(`station ${m.address ?? m.namePrefix} not found within ${timeoutMs / 1000}s`);
  } finally {
    await bus.call({ destination: BLUEZ, path: adapter, interface: ADAPTER, member: "StopDiscovery" })
      .catch(() => undefined);
  }
}

export interface LinkHandlers {
  onData(bytes: Uint8Array): void;
  onDisconnected(): void;
  log(msg: string): void;
}

/** One GATT connection: connect, subscribe to telemetry, write commands. */
export class BluezLink {
  private writePath = "";
  private notifyPath = "";
  private writeType: "request" | "command" = "request";
  private unsubscribe: (() => Promise<void>) | null = null;
  private open = false;

  constructor(
    private readonly bus: SystemBus,
    readonly device: FoundDevice,
    private readonly h: LinkHandlers,
  ) {}

  get connected() { return this.open; }

  async connect(timeoutMs = 20_000): Promise<void> {
    const dev = this.device.path;
    // Subscribe before connecting so no state change is missed. path_namespace
    // covers the device and its GATT objects.
    this.unsubscribe = await this.bus.onSignal(
      `type='signal',sender='${BLUEZ}',interface='${PROPS}',member='PropertiesChanged',path_namespace='${dev}'`,
      (msg) => this.onSignal(msg),
    );
    this.h.log(`connecting to ${this.device.address}…`);
    await this.bus.call({ destination: BLUEZ, path: dev, interface: DEVICE, member: "Connect" });

    // GATT objects appear once services are resolved.
    const until = Date.now() + timeoutMs;
    for (;;) {
      const resolved = unwrap(await this.bus.call({
        destination: BLUEZ, path: dev, interface: PROPS, member: "Get", signature: "ss",
        body: [DEVICE, "ServicesResolved"],
      }));
      if (resolved) break;
      if (Date.now() > until) throw new Error("GATT services not resolved in time");
      await sleep(250);
    }

    for (const [path, ifaces] of await managedObjects(this.bus)) {
      const c = ifaces[CHARACTERISTIC];
      if (!c || !path.startsWith(`${dev}/`)) continue;
      const uuid = String(c.UUID).toLowerCase();
      if (uuid === SOLIX_COMMAND) {
        this.writePath = path;
        const flags = (c.Flags ?? []) as string[];
        this.writeType = flags.includes("write") ? "request" : "command";
      } else if (uuid === SOLIX_TELEMETRY) {
        this.notifyPath = path;
      }
    }
    if (!this.writePath || !this.notifyPath) throw new Error("SOLIX command/telemetry characteristics not found");

    await this.bus.call({ destination: BLUEZ, path: this.notifyPath, interface: CHARACTERISTIC, member: "StartNotify" });
    this.open = true;
    this.h.log(`GATT ready (write ${this.writeType}, notify on)`);
  }

  async write(frame: Uint8Array): Promise<void> {
    if (!this.open) throw new Error("not connected");
    await this.bus.call({
      destination: BLUEZ, path: this.writePath, interface: CHARACTERISTIC, member: "WriteValue",
      signature: "aya{sv}", body: [Array.from(frame), [["type", ["s", this.writeType]]]],
    });
  }

  /** Drop the connection (idempotent). */
  async disconnect(): Promise<void> {
    const wasOpen = this.open;
    this.open = false;
    if (this.notifyPath && wasOpen) {
      await this.bus.call({ destination: BLUEZ, path: this.notifyPath, interface: CHARACTERISTIC, member: "StopNotify" })
        .catch(() => undefined);
    }
    await this.bus.call({ destination: BLUEZ, path: this.device.path, interface: DEVICE, member: "Disconnect" })
      .catch(() => undefined);
    await this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private onSignal(msg: DbusMessage) {
    const [iface, changed] = (msg.body ?? []) as [string, unknown];
    const props = dict(changed);
    if (msg.path === this.notifyPath && iface === CHARACTERISTIC && props.Value) {
      this.h.onData(new Uint8Array(props.Value as Buffer));
    } else if (msg.path === this.device.path && iface === DEVICE && props.Connected === false) {
      const wasOpen = this.open;
      this.open = false;
      void this.unsubscribe?.();
      this.unsubscribe = null;
      if (wasOpen) this.h.onDisconnected();
    }
  }
}
