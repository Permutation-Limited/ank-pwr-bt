// The station as a Matter node (matter.js), for Home Assistant's Matter
// integration or any other Matter controller.
//
// One node, one endpoint per reading:
//   Electrical Sensor (Power Topology + Electrical Power Measurement) per port
//   Power Source (battery, rechargeable) for the main and expansion batteries
//   Temperature Sensor for the main unit and the expansion pack
//   Contact Sensor for the AC grid (closed = grid absent; HA shows it inverted)
//   On/Off Plug-in Unit for the car DC and AC outputs (HA: one child device each)
//   Mode Select for the max charge and min discharge limits (HA: Configuration)
// Every endpoint carries a FixedLabel "ha_entitylabel", which Home Assistant
// appends to the entity name for test vendor 0xFFF1 / product 0x8000
// (homeassistant/components/matter/semantic_tags.py VENDOR_LABELING_LIST).
//
// Updates are throttled: the station reports every ~3 s, which would mean a
// database row per sensor per 3 s in Home Assistant.
//
// Controls send the station's own settings commands. Their state always comes
// from telemetry: after a command it is shown at once, then telemetry is
// ignored for that control for HOLD_MS (the station reports the change within
// ~4 s) and takes over again, so a refused command reverts in Home Assistant.

import { Endpoint, Environment, ServerNode, VendorId } from "@matter/main";
import { ElectricalPowerMeasurementServer } from "@matter/main/behaviors/electrical-power-measurement";
import { DescriptorServer } from "@matter/main/behaviors/descriptor";
import { FixedLabelServer } from "@matter/main/behaviors/fixed-label";
import { ModeSelectServer } from "@matter/main/behaviors/mode-select";
import { OnOffServer } from "@matter/main/behaviors/on-off";
import { PowerSourceServer } from "@matter/main/behaviors/power-source";
import { PowerTopologyServer } from "@matter/main/behaviors/power-topology";
import { ElectricalPowerMeasurement } from "@matter/main/clusters/electrical-power-measurement";
import type { ModeSelect } from "@matter/main/clusters/mode-select";
import { PowerSource } from "@matter/main/clusters/power-source";
import { ContactSensorDevice } from "@matter/main/devices/contact-sensor";
import { ModeSelectDevice } from "@matter/main/devices/mode-select";
import { OnOffPlugInUnitDevice } from "@matter/main/devices/on-off-plug-in-unit";
import { TemperatureSensorDevice } from "@matter/main/devices/temperature-sensor";
import { ElectricalSensorEndpoint } from "@matter/main/endpoints/electrical-sensor";
import { PowerSourceEndpoint } from "@matter/main/endpoints/power-source";
import { MeasurementType, Namespace, Status, StatusResponseError } from "@matter/main/types";
import { type TelemetryField, errMsg } from "../../web/src/protocol";
import { C2000G2_SETTINGS } from "../../web/src/protocol/models/c2000g2";

/** Test vendor and the product id Home Assistant reads ha_entitylabel for. */
const VENDOR_ID = 0xfff1;
const PRODUCT_ID = 0x8000;

/** A power reading is sent at once if it moved this much... */
const MIN_DELTA_W = 2;
/** ...and any smaller change at most this often. */
const MIN_INTERVAL_MS = 30_000;
/** After a command, show the commanded state this long before trusting telemetry again. */
const HOLD_MS = 10_000;
/** Give up on a command the station link hasn't taken in this long. */
const COMMAND_TIMEOUT_MS = 10_000;

/** Power readings: endpoint id, entity label, AC or DC, telemetry field key. */
const POWER: readonly { id: string; label: string; ac: boolean; key: string }[] = [
  { id: "ac-in", label: "AC input", ac: true, key: "ac_input_power" },
  { id: "solar-in", label: "Solar input", ac: false, key: "dc_input_power" },
  { id: "ac-out", label: "AC output", ac: true, key: "ac_output_power" },
  { id: "dc-out", label: "Car DC output", ac: false, key: "dc_output_power_total" },
  { id: "usbc1-out", label: "USB-C1 output", ac: false, key: "usbc_1_power" },
  { id: "usbc2-out", label: "USB-C2 output", ac: false, key: "usbc_2_power" },
  { id: "usbc3-out", label: "USB-C3 output", ac: false, key: "usbc_3_power" },
  { id: "usba-out", label: "USB-A output", ac: false, key: "usba_1_power" },
  { id: "total-out", label: "Total output", ac: false, key: "output_power_total" },
];

export interface MatterOptions {
  storagePath: string;
  port: number;
  /** Interface to announce on (mDNS), e.g. eth0; all if unset. */
  networkInterface?: string;
  passcode: number;
  discriminator: number;
  /** Stable per-station identifier (the Bluetooth address works). */
  uniqueId: string;
  /** Shown as the device's serial number; must differ from uniqueId. */
  serialNumber: string;
  /** Send one station setting: SettingSpec id, values in the spec's field order. */
  control(settingId: string, values: number[]): Promise<void>;
  /** Let controllers switch the AC output; otherwise its switch only shows the state. */
  allowAcSwitch: boolean;
  log(msg: string): void;
}

// ------------------------------------------------------------------ controls

/** Command handlers by endpoint id (behaviors are instantiated by matter.js, so they look theirs up). */
const handlers = new Map<string, (value: number) => Promise<void>>();

async function runHandler(endpointId: string, value: number) {
  const handler = handlers.get(endpointId);
  if (!handler) throw new StatusResponseError(`${endpointId} is read-only in this bridge`, Status.UnsupportedAccess);
  try {
    await handler(value);
  } catch (e) {
    if (e instanceof StatusResponseError) throw e;
    throw new StatusResponseError(errMsg(e), Status.Failure);
  }
}

/** On/Off that switches a station output before reporting the new state. */
class StationOnOffServer extends OnOffServer.with("Lighting") {
  override async on() {
    await runHandler(this.endpoint.id, 1);
    await super.on();
  }

  override async off() {
    await runHandler(this.endpoint.id, 0);
    await super.off();
  }
}

/** Mode Select that changes a station setting before reporting the new mode. */
class StationModeSelectServer extends ModeSelectServer {
  override async changeToMode({ newMode }: ModeSelect.ChangeToModeRequest) {
    if (!this.state.supportedModes.some((m) => m.mode === newMode)) {
      throw new StatusResponseError(`mode ${newMode} is not supported`, Status.InvalidCommand);
    }
    await runHandler(this.endpoint.id, newMode);
    this.state.currentMode = newMode;
  }
}

/** Percent choices of one soc_limits field, from the C2000 Gen 2 setting spec. */
function socOptions(stateKey: string): number[] {
  const field = C2000G2_SETTINGS.find((s) => s.id === "soc_limits")?.fields.find((f) => f.stateKey === stateKey);
  return Object.keys(field?.options ?? {}).map(Number).sort((a, b) => a - b);
}
const MAX_SOC_OPTIONS = socOptions("max_soc");
const MIN_SOC_OPTIONS = socOptions("min_soc");

/** FixedLabel values are at most 16 bytes (Matter constraint). */
const label = (value: string) => ({ labelList: [{ label: "ha_entitylabel", value }] });

function powerEndpoint(id: string, name: string, ac: boolean) {
  const type = ElectricalSensorEndpoint.with(
    PowerTopologyServer.with("TreeTopology"),
    ElectricalPowerMeasurementServer.with(ac ? "AlternatingCurrent" : "DirectCurrent"),
    FixedLabelServer,
  );
  return new Endpoint(type, {
    id,
    fixedLabel: label(name),
    electricalPowerMeasurement: {
      powerMode: ac ? ElectricalPowerMeasurement.PowerMode.Ac : ElectricalPowerMeasurement.PowerMode.Dc,
      numberOfMeasurementTypes: 1,
      accuracy: [{
        measurementType: MeasurementType.ActivePower,
        measured: true,
        minMeasuredValue: 0,
        maxMeasuredValue: 4_000_000, // mW
        accuracyRanges: [{ rangeMin: 0, rangeMax: 4_000_000, fixedMax: 1_000 }],
      }],
      activePower: null,
    },
  });
}

function batteryEndpoint(id: string, name: string, order: number) {
  const type = PowerSourceEndpoint.with(PowerSourceServer.with("Battery", "Rechargeable"), FixedLabelServer);
  return new Endpoint(type, {
    id,
    fixedLabel: label(name),
    powerSource: {
      status: PowerSource.PowerSourceStatus.Active,
      order,
      description: name,
      endpointList: [],
      batChargeLevel: PowerSource.BatChargeLevel.Ok,
      batReplacementNeeded: false,
      batReplaceability: PowerSource.BatReplaceability.NotReplaceable,
      batPercentRemaining: null,
      batTimeRemaining: null,
      batPresent: true,
      batChargeState: PowerSource.BatChargeState.Unknown,
      batFunctionalWhileCharging: true,
      batTimeToFullCharge: null,
    },
  });
}

/**
 * Sibling endpoints of one device type must be told apart by Descriptor tags
 * (Matter 1.3+): Common Number 1, 2... with the name as the tag label.
 */
function temperatureEndpoint(id: string, name: string, n: number) {
  return new Endpoint(TemperatureSensorDevice.with(FixedLabelServer, DescriptorServer.with("TagList")), {
    id,
    fixedLabel: label(name),
    descriptor: { tagList: [{ mfgCode: null, namespaceId: Namespace.CommonNumber, tag: n, label: name }] },
    temperatureMeasurement: { measuredValue: null, minMeasuredValue: -2000, maxMeasuredValue: 8000 },
  });
}

/** Sibling endpoints of one device type need Descriptor tags to tell them apart (Matter 1.3+). */
const numberTag = (n: number, name: string) => ({
  tagList: [{ mfgCode: null, namespaceId: Namespace.CommonNumber, tag: n, label: name }],
});

/**
 * A tag in this vendor's own namespace. Home Assistant splits sibling plugs into
 * child devices and, for Matter 1.3+ nodes, names them from tags only: a Common
 * Number tag would make them "Channel 1/2", a manufacturer tag's label is used as is.
 */
const vendorTag = (n: number, name: string) => ({
  tagList: [{ mfgCode: VendorId(VENDOR_ID), namespaceId: Namespace.CommonNumber, tag: n, label: name }],
});

function switchEndpoint(id: string, name: string, n: number) {
  const type = OnOffPlugInUnitDevice.with(StationOnOffServer, FixedLabelServer, DescriptorServer.with("TagList"));
  return new Endpoint(type, { id, fixedLabel: label(name), descriptor: vendorTag(n, name), onOff: { onOff: false } });
}

function limitEndpoint(id: string, name: string, n: number, options: number[], initial: number) {
  const type = ModeSelectDevice.with(StationModeSelectServer, FixedLabelServer, DescriptorServer.with("TagList"));
  return new Endpoint(type, {
    id,
    fixedLabel: label(name),
    descriptor: numberTag(n, name),
    modeSelect: {
      description: name,
      standardNamespace: null,
      supportedModes: options.map((v) => ({ label: `${v} %`, mode: v, semanticTags: [] })),
      currentMode: initial,
    },
  });
}

function gridEndpoint() {
  return new Endpoint(ContactSensorDevice.with(FixedLabelServer), {
    id: "ac-grid",
    fixedLabel: label("AC grid"),
    booleanState: { stateValue: false },
  });
}

type Fields = ReadonlyMap<string, TelemetryField>;

const num = (f: Fields, key: string): number | undefined => {
  const v = f.get(key);
  return v && typeof v.value === "number" ? v.value : undefined;
};
/** The undecoded number (enum fields carry their label in value). */
const raw = (f: Fields, key: string): number | undefined => {
  const v = f.get(key);
  return v?.raw ?? (typeof v?.value === "number" ? v.value : undefined);
};
/** 0 standby, 1 discharging, 2 charging (battery_status / exp_1_status). */
function chargeState(status: number | undefined, soc: number | undefined, maxSoc: number | undefined) {
  if (status === 2) return PowerSource.BatChargeState.IsCharging;
  if (status === undefined) return PowerSource.BatChargeState.Unknown;
  if (soc !== undefined && soc >= (maxSoc ?? 100)) return PowerSource.BatChargeState.IsAtFullCharge;
  return PowerSource.BatChargeState.IsNotCharging;
}

function chargeLevel(soc: number | undefined) {
  if (soc === undefined) return PowerSource.BatChargeLevel.Ok;
  if (soc <= 5) return PowerSource.BatChargeLevel.Critical;
  if (soc <= 15) return PowerSource.BatChargeLevel.Warning;
  return PowerSource.BatChargeLevel.Ok;
}

export class SolixMatterNode {
  private readonly power = new Map<string, { ep: Endpoint; sentW: number | null; sentAt: number }>();
  private readonly main = batteryEndpoint("battery", "Main", 0);
  private readonly expansion = batteryEndpoint("expansion-battery", "Expansion", 1);
  private readonly temp = temperatureEndpoint("temperature", "Main", 1);
  private readonly expTemp = temperatureEndpoint("expansion-temperature", "Expansion", 2);
  private readonly grid = gridEndpoint();
  /** Telemetry-backed controls: endpoint, telemetry key, and the state to write for a raw value. */
  private readonly controls: { ep: Endpoint; key: string; state(v: number): Record<string, unknown> | null }[] = [];
  private readonly heldUntil = new Map<string, number>();
  private fields: Fields = new Map();
  /** Last state written per endpoint id, to skip no-op writes. */
  private readonly last = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();

  private constructor(readonly node: ServerNode, private readonly opts: MatterOptions) {}

  private log(m: string) { this.opts.log(m); }

  static async create(o: MatterOptions): Promise<SolixMatterNode> {
    const vars = Environment.default.vars;
    vars.set("storage.path", o.storagePath);
    vars.set("runtime.signals", false); // main.ts releases the station on SIGTERM first
    if (o.networkInterface) vars.set("mdns.networkInterface", o.networkInterface);

    const node = await ServerNode.create({
      id: "solix-bridge",
      network: { port: o.port },
      commissioning: { passcode: o.passcode, discriminator: o.discriminator },
      productDescription: { name: "SOLIX power station", deviceType: ElectricalSensorEndpoint.deviceType },
      basicInformation: {
        vendorName: "ank-pwr-bt",
        vendorId: VendorId(VENDOR_ID),
        productName: "SOLIX BLE bridge",
        productLabel: "SOLIX power station",
        productId: PRODUCT_ID,
        nodeLabel: "SOLIX power station",
        serialNumber: o.serialNumber,
        uniqueId: o.uniqueId,
        hardwareVersion: 1,
        softwareVersion: 1,
        softwareVersionString: "0.1.0",
      },
    });
    const self = new SolixMatterNode(node, o);
    for (const p of POWER) {
      const ep = powerEndpoint(p.id, p.label, p.ac);
      await node.add(ep);
      self.power.set(p.key, { ep, sentW: null, sentAt: 0 });
    }
    const others: Endpoint[] = [self.main, self.expansion, self.temp, self.expTemp, self.grid];
    for (const ep of others) await node.add(ep);
    await self.addControls();
    return self;
  }

  private async addControls() {
    const onOff = (v: number) => ({ onOff: { onOff: v === 1 } });
    const mode = (options: number[]) => (v: number) => options.includes(v) ? { modeSelect: { currentMode: v } } : null;

    const dc = switchEndpoint("dc-switch", "Car DC output", 1);
    const ac = switchEndpoint("ac-switch", "AC output", 2);
    const max = limitEndpoint("max-charge", "Max charge", 1, MAX_SOC_OPTIONS, 100);
    const min = limitEndpoint("min-discharge", "Min discharge", 2, MIN_SOC_OPTIONS, MIN_SOC_OPTIONS[0]!);
    const eps: Endpoint[] = [dc, ac, max, min];
    for (const ep of eps) await this.node.add(ep);
    this.controls.push(
      { ep: dc, key: "dc_output_power_switch", state: onOff },
      { ep: ac, key: "ac_output_power_switch", state: onOff },
      { ep: max, key: "max_soc", state: mode(MAX_SOC_OPTIONS) },
      { ep: min, key: "min_soc", state: mode(MIN_SOC_OPTIONS) },
    );

    handlers.set(dc.id, (v) => this.command(dc, "dc_output_switch", [v]));
    if (this.opts.allowAcSwitch) handlers.set(ac.id, (v) => this.command(ac, "ac_output_switch", [v]));
    // soc_limits carries both limits: send the other one as the station last reported it.
    const limits = (which: "max" | "min") => (v: number) => {
      const other = num(this.fields, which === "max" ? "min_soc" : "max_soc");
      if (other === undefined) throw new Error("charge limits not known yet (no telemetry)");
      return this.command(which === "max" ? max : min, "soc_limits", which === "max" ? [v, other] : [other, v]);
    };
    handlers.set(max.id, limits("max"));
    handlers.set(min.id, limits("min"));
  }

  /** Send a setting for a control; hold its displayed state while the station catches up. */
  private async command(ep: Endpoint, settingId: string, values: number[]) {
    this.log(`controller: ${settingId} = ${values.join(", ")}`);
    this.heldUntil.set(ep.id, Date.now() + HOLD_MS + COMMAND_TIMEOUT_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.opts.control(settingId, values),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("station did not take the command in time")), COMMAND_TIMEOUT_MS);
        }),
      ]);
    } catch (e) {
      this.heldUntil.delete(ep.id);
      this.log(`controller: ${settingId} failed: ${errMsg(e)}`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
    this.heldUntil.set(ep.id, Date.now() + HOLD_MS);
    this.last.delete(ep.id); // let the next report rewrite it, even if unchanged since before
  }

  async start() {
    await this.node.start();
    if (!this.node.state.commissioning.commissioned) {
      const { manualPairingCode, qrPairingCode } = this.node.state.commissioning.pairingCodes;
      this.log(`not commissioned yet. Matter pairing code: ${manualPairingCode} (QR: ${qrPairingCode})`);
    } else {
      this.log("commissioned; waiting for controllers");
    }
  }

  async close() {
    await this.queue.catch(() => undefined);
    await this.node.close();
  }

  /** Push new telemetry (serialized, so writes never interleave). */
  update(f: Fields) {
    this.queue = this.queue.then(() => this.apply(f)).catch((e) => this.log(`matter update failed: ${e}`));
  }

  /** Station unreachable for a while: show readings as unknown rather than stale. */
  clear() {
    this.queue = this.queue.then(() => this.applyUnknown()).catch((e) => this.log(`matter clear failed: ${e}`));
  }

  private async setIfChanged(ep: Endpoint, state: Record<string, unknown>) {
    const key = JSON.stringify(state);
    if (this.last.get(ep.id) === key) return;
    this.last.set(ep.id, key);
    await (ep.set as (s: Record<string, unknown>) => Promise<void>)(state);
  }

  private async apply(f: Fields) {
    this.fields = f;
    const now = Date.now();
    for (const [key, p] of this.power) {
      const w = num(f, key);
      if (w === undefined) continue;
      const prev = p.sentW;
      const due = prev === null
        || Math.abs(w - prev) >= MIN_DELTA_W
        || (w === 0) !== (prev === 0)
        || (w !== prev && now - p.sentAt >= MIN_INTERVAL_MS);
      if (!due) continue;
      p.sentW = w;
      p.sentAt = now;
      await this.setIfChanged(p.ep, { electricalPowerMeasurement: { activePower: Math.round(w * 1000) } });
    }

    const maxSoc = num(f, "max_soc");
    const soc = num(f, "main_battery_soc");
    const status = raw(f, "battery_status");
    const hours = num(f, "remaining_time_hours");
    const seconds = hours !== undefined && hours > 0 ? Math.round(hours * 3600) : null;
    if (soc !== undefined) {
      await this.setIfChanged(this.main, {
        powerSource: {
          batPercentRemaining: Math.round(soc * 2),
          batChargeLevel: chargeLevel(soc),
          batChargeState: chargeState(status, soc, maxSoc),
          batTimeRemaining: status === 1 ? seconds : null,
          batTimeToFullCharge: status === 2 ? seconds : null,
        },
      });
    }

    const fitted = raw(f, "exp_1_connection_status") === 1 || num(f, "exp_1_soc") !== undefined;
    const expSoc = num(f, "exp_1_soc");
    await this.setIfChanged(this.expansion, {
      powerSource: fitted && expSoc !== undefined
        ? {
          batPresent: true,
          status: PowerSource.PowerSourceStatus.Active,
          batPercentRemaining: Math.round(expSoc * 2),
          batChargeLevel: chargeLevel(expSoc),
          batChargeState: chargeState(raw(f, "exp_1_status"), expSoc, maxSoc),
        }
        : { batPresent: false, status: PowerSource.PowerSourceStatus.Unavailable, batPercentRemaining: null },
    });

    const t = num(f, "temperature"); // decoded fields are always °C
    if (t !== undefined) await this.setIfChanged(this.temp, { temperatureMeasurement: { measuredValue: Math.round(t * 100) } });
    const et = num(f, "exp_1_temperature");
    if (et !== undefined) await this.setIfChanged(this.expTemp, { temperatureMeasurement: { measuredValue: Math.round(et * 100) } });

    const absent = raw(f, "ac_grid_absent");
    if (absent !== undefined) await this.setIfChanged(this.grid, { booleanState: { stateValue: absent === 1 } });

    for (const c of this.controls) {
      const v = raw(f, c.key);
      if (v === undefined || (this.heldUntil.get(c.ep.id) ?? 0) > now) continue;
      const state = c.state(v);
      if (state) await this.setIfChanged(c.ep, state);
      else if (this.last.get(c.ep.id) !== `unsupported ${v}`) {
        this.last.set(c.ep.id, `unsupported ${v}`);
        this.log(`${c.key} = ${v} has no matching option; ${c.ep.id} not updated`);
      }
    }
  }

  private async applyUnknown() {
    for (const p of this.power.values()) {
      p.sentW = null;
      await this.setIfChanged(p.ep, { electricalPowerMeasurement: { activePower: null } });
    }
    for (const ep of [this.main, this.expansion]) {
      await this.setIfChanged(ep, {
        powerSource: {
          batPercentRemaining: null, batTimeRemaining: null, batTimeToFullCharge: null,
          batChargeState: PowerSource.BatChargeState.Unknown,
        },
      });
    }
    for (const ep of [this.temp, this.expTemp]) {
      await this.setIfChanged(ep, { temperatureMeasurement: { measuredValue: null } });
    }
  }
}
