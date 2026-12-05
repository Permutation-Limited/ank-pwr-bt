// Web Bluetooth client for SOLIX devices. Owns the BluetoothDevice and the
// GATT connection; the handshake policy, model and decoding come from the
// shared SessionDriver (protocol/driver.ts, also used by the Node bridge).
// Reports everything through typed events. No DOM: any UI can sit on top.

import {
  type AnkerRecord, type Announcement, type CommandOptions, KNOWN_PRODUCT_TYPES, type LogLevel, type OuterName,
  type OuterPreference, type Params, type SessionState, type SettingSpec, SessionDriver, type TelemetryField,
  type TimestampStyle, errMsg, parseAnkerRecord,
} from "../protocol";
import { Emitter } from "./emitter";
import { exploreGatt, type ServiceInfo } from "./gatt-explorer";
import {
  ANKER_COMPANY_ID, DEFAULT_OPTIONAL_SERVICES, SOLIX_COMMAND, SOLIX_GATT_CANDIDATES, SOLIX_SERVICES,
  SOLIX_TELEMETRY,
} from "./uuids";

export type { LogLevel, OuterPreference };

export interface ClientSettings {
  /** Handshake variant; "auto" uses advertisement, then model hint, then plain with encrypted fallback. */
  outer: OuterPreference;
  /** Send the model's post-authorization commands (e.g. telemetry subscribe). */
  runModelCommands: boolean;
}

export interface DeviceFilter {
  /** Show every nearby device instead of only Anker ones. */
  acceptAll: boolean;
  extraServices: BluetoothServiceUUID[];
  manufacturerIds: number[];
}

export interface ConnectionSnapshot {
  device: { id: string; name?: string } | null;
  connected: boolean;
  watchingAdvertisements?: boolean;
}

export interface SessionSnapshot {
  state: SessionState | "not-started" | "unsupported";
  outer?: OuterName;
  model: { id: string; name: string };
  announcement: Announcement;
  error?: string;
}

export interface TelemetryEvent {
  at: Date;
  cmd: string;
  encrypted: boolean;
  params: Params;
  fields: TelemetryField[];
}

export interface AdvertisementInfo {
  at: Date;
  name?: string;
  rssi?: number;
  txPower?: number;
  appearance?: number;
  uuids: string[];
  manufacturerData: { companyId: number; bytes: Uint8Array }[];
  serviceData: { uuid: string; bytes: Uint8Array }[];
  anker?: AnkerRecord & { productName?: string };
}

export interface ClientEvents extends Record<string, unknown> {
  log: { message: string; level: LogLevel };
  connection: ConnectionSnapshot;
  session: SessionSnapshot;
  telemetry: TelemetryEvent;
  advertisement: AdvertisementInfo;
  /** The handshake reached a final state (authorized, failed, gave up), or the device isn't SOLIX. */
  settled: { authorized: boolean };
  /** watchAdvertisements() isn't available. */
  advertisementsUnsupported: { reason: string };
}

const bytesOf = (v: DataView) => new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));

export function buildRequestOptions(filter: DeviceFilter): RequestDeviceOptions {
  const opts: RequestDeviceOptions = {
    optionalServices: [...DEFAULT_OPTIONAL_SERVICES, ...filter.extraServices],
    optionalManufacturerData: [ANKER_COMPANY_ID, ...filter.manufacturerIds],
  };
  if (filter.acceptAll) {
    opts.acceptAllDevices = true;
  } else {
    // SolixBLE's discover_devices() rule: the Anker manufacturer record
    // (company 0xffff) or a SOLIX transport service; names as a backstop.
    opts.filters = [
      { manufacturerData: [{ companyIdentifier: ANKER_COMPANY_ID }] },
      ...SOLIX_SERVICES.map((s) => ({ services: [s] })),
      { namePrefix: "Anker" },
      { namePrefix: "SOLIX" },
    ];
  }
  return opts;
}

export class SolixClient extends Emitter<ClientEvents> {
  private device: BluetoothDevice | null = null;
  private advAbort: AbortController | null = null;
  private clientSettings: ClientSettings = { outer: "auto", runModelCommands: true };
  private driver = this.newDriver();
  private write: BluetoothRemoteGATTCharacteristic | null = null;
  private notify: BluetoothRemoteGATTCharacteristic | null = null;
  private userDisconnect = false;
  private isSolix = false;

  // ---------------------------------------------------------------- public API

  get settings(): ClientSettings { return this.clientSettings; }
  set settings(s: ClientSettings) {
    this.clientSettings = s;
    this.driver.settings = s;
  }

  get hasDevice() { return !!this.device; }
  get connected() { return !!this.device?.gatt?.connected; }
  get authorized() { return this.driver.authorized; }

  /** Show the browser's device picker; resolves false if the user cancels. */
  async requestDevice(filter: DeviceFilter): Promise<boolean> {
    const opts = buildRequestOptions(filter);
    this.log(`requestDevice(${JSON.stringify(opts)})`);
    let device: BluetoothDevice;
    try {
      device = await navigator.bluetooth!.requestDevice(opts);
    } catch (e) {
      this.log(errMsg(e), "err");
      return false;
    }
    this.adopt(device);
    return true;
  }

  /** Connect GATT and, for SOLIX devices, run the handshake. */
  async connect(): Promise<void> {
    const gatt = this.device?.gatt;
    if (!gatt) return;
    this.userDisconnect = false;
    await this.watchAdvertisements();
    try {
      this.log("gatt.connect()…");
      await gatt.connect();
      this.log("connected");
    } catch (e) {
      this.log(errMsg(e), "err");
    }
    this.emitConnection();
    if (!gatt.connected) return;
    try {
      this.isSolix = await this.attachSolix();
    } catch (e) {
      this.log(`SOLIX setup: ${errMsg(e)}`, "err");
      this.isSolix = false;
    }
    if (!this.isSolix) {
      this.emitSession("unsupported");
      this.emit("settled", { authorized: false });
    }
  }

  disconnect() {
    this.userDisconnect = true;
    this.detachSolix();
    this.driver.stop();
    this.advAbort?.abort();
    this.device?.gatt?.disconnect();
    this.emitConnection();
    this.emitSession();
  }

  /** Send a raw session command, e.g. ("4100", [[0xa1, Uint8Array.of(0x21)]]). */
  async sendCommand(cmd: string, tags: [number, Uint8Array][], timestamp: TimestampStyle = "fe") {
    await this.driver.sendCommand(cmd, tags, timestamp);
  }

  /** Settings the current model can change. */
  get settingSpecs(): readonly SettingSpec[] { return this.driver.model.settings ?? []; }

  /** Send one settings command; values are in the spec's field order. */
  async sendSetting(spec: SettingSpec, values: number[], opts: CommandOptions & { timestamp?: TimestampStyle } = {}) {
    await this.driver.sendSetting(spec, values, opts);
  }

  /** Send the resolved model's post-authorization commands. */
  async runModelCommands() { await this.driver.runModelCommands(); }

  /** Commands the current model sends after authorization (for display). */
  get modelCommands() { return this.driver.model.onAuthorized; }

  /** Enumerate the accessible GATT tree. Throws if nothing is accessible. */
  async exploreGatt(): Promise<ServiceInfo[]> {
    if (!this.device?.gatt?.connected) throw new Error("not connected");
    const services = await exploreGatt(this.device.gatt);
    this.log(`found ${services.length} accessible primary service(s)`);
    return services;
  }

  // ---------------------------------------------------------------- device lifecycle

  private adopt(device: BluetoothDevice) {
    this.detachSolix();
    this.driver.stop();
    this.device = device;
    this.driver = this.newDriver({ name: device.name });
    device.addEventListener("gattserverdisconnected", () => void this.onDisconnected());
    this.log(`selected ${device.name ?? "(unnamed)"} [${device.id}] → model: ${this.driver.model.name}`);
    this.emitConnection();
    this.emitSession();
  }

  private async onDisconnected() {
    this.log("gattserverdisconnected");
    this.emitConnection();
    if (this.driver.noteLinkLost() && !this.userDisconnect) {
      await this.connect();
      return;
    }
    this.emitSession();
  }

  private async watchAdvertisements() {
    const d = this.device;
    if (!d?.watchAdvertisements) {
      this.emit("advertisementsUnsupported", { reason: "watchAdvertisements() not supported in this browser" });
      return;
    }
    this.advAbort?.abort();
    this.advAbort = new AbortController();
    d.addEventListener("advertisementreceived", (ev) => this.onAdvertisement(ev as BluetoothAdvertisingEvent),
      { signal: this.advAbort.signal });
    try {
      await d.watchAdvertisements({ signal: this.advAbort.signal });
      this.log("watching advertisements");
    } catch (e) {
      this.log(`watchAdvertisements: ${errMsg(e)}`, "err");
    }
  }

  private onAdvertisement(e: BluetoothAdvertisingEvent) {
    const info: AdvertisementInfo = {
      at: new Date(), name: e.name, rssi: e.rssi, txPower: e.txPower, appearance: e.appearance,
      uuids: e.uuids, manufacturerData: [], serviceData: [],
    };
    e.manufacturerData.forEach((v, companyId) => {
      info.manufacturerData.push({ companyId, bytes: bytesOf(v) });
      if (companyId !== ANKER_COMPANY_ID) return;
      const rec = parseAnkerRecord(v);
      if (!rec) return;
      info.anker = { ...rec, productName: KNOWN_PRODUCT_TYPES[rec.productType] };
      this.driver.setHints({ name: this.device?.name, productType: rec.productType, capability: rec.capability });
    });
    e.serviceData.forEach((v, uuid) => info.serviceData.push({ uuid, bytes: bytesOf(v) }));
    this.emit("advertisement", info);
  }

  // ---------------------------------------------------------------- SOLIX session

  private async attachSolix(): Promise<boolean> {
    this.detachSolix();
    const gatt = this.device!.gatt!;
    let found: [BluetoothRemoteGATTCharacteristic, BluetoothRemoteGATTCharacteristic] | null = null;
    for (const uuid of SOLIX_GATT_CANDIDATES) {
      try {
        const service = await gatt.getPrimaryService(uuid);
        found = [await service.getCharacteristic(SOLIX_COMMAND), await service.getCharacteristic(SOLIX_TELEMETRY)];
        this.log(`SOLIX characteristics found in service ${uuid}`);
        break;
      } catch (e) {
        this.log(`service ${uuid}: ${errMsg(e)}`);
      }
    }
    if (!found) {
      this.log("no SOLIX command/telemetry characteristics found; not a supported SOLIX transport", "warn");
      return false;
    }
    [this.write, this.notify] = found;
    this.notify.addEventListener("characteristicvaluechanged", this.onValue);
    await this.notify.startNotifications();
    await this.driver.start();
    return true;
  }

  private detachSolix() {
    this.notify?.removeEventListener("characteristicvaluechanged", this.onValue);
    this.notify = null;
    this.write = null;
  }

  private newDriver(hints: { name?: string } = {}) {
    const driver = new SessionDriver({
      write: (frame) => this.writeFrame(frame),
      log: (m, level) => this.log(m, level),
      onState: () => this.emitSession(),
      onModel: () => this.emitSession(),
      onSettled: (authorized) => this.emit("settled", { authorized }),
      onMessage: (m) => this.emit("telemetry", {
        at: new Date(), cmd: m.cmd, encrypted: m.encrypted, params: m.params,
        fields: this.driver.model.present?.(m.fields) ?? m.fields,
      }),
    }, hints);
    driver.settings = this.clientSettings;
    return driver;
  }

  private async writeFrame(frame: Uint8Array) {
    const c = this.write;
    if (!c) throw new Error("not connected");
    const buf = new Uint8Array(frame);
    if (c.properties.write) await c.writeValueWithResponse(buf);
    else await c.writeValueWithoutResponse(buf);
  }

  private onValue = (ev: Event) => {
    const v = (ev.target as BluetoothRemoteGATTCharacteristic).value;
    if (v) void this.driver.handleNotification(bytesOf(v));
  };

  // ---------------------------------------------------------------- events

  private log(message: string, level: LogLevel = "info") {
    this.emit("log", { message, level });
  }

  private emitConnection() {
    this.emit("connection", {
      device: this.device ? { id: this.device.id, name: this.device.name } : null,
      connected: this.connected,
      watchingAdvertisements: this.device?.watchingAdvertisements,
    });
  }

  private emitSession(override?: SessionSnapshot["state"]) {
    const s = this.driver.session;
    const model = this.driver.model;
    this.emit("session", {
      state: override ?? s?.state ?? "not-started",
      outer: s?.outer,
      model: { id: model.id, name: model.name },
      announcement: { ...(s?.announcement ?? {}) },
      error: s?.error,
    });
  }
}
