// Transport-independent connection policy around SolixSession: which
// handshake to use, resending the opening request, falling back to the
// encrypted handshake, the model's start-up commands, recognising the model
// from telemetry and decoding it. Shared by the Web Bluetooth client
// (ble/solix-client.ts) and the BlueZ bridge (bridge/src/station.ts); each
// only moves bytes and handles its own link.
//
// One driver per device, one SolixSession per connection: call start() once
// the link is up and feed it every notification.

import { CAPABILITY_ENCRYPTED_ECDH } from "./advertisement";
import { hex } from "./bytes";
import type { OuterName } from "./crypto";
import { errMsg } from "./errors";
import { type DeviceHints, type DeviceModel, type SettingSpec, type TelemetryField, resolveModel } from "./models";
import type { Params } from "./packet";
import { type Announcement, type SessionOptions, type SessionState, SolixSession } from "./session";
import { type CommandOptions, type TimestampStyle, buildSettingCommand } from "./settings";

export type LogLevel = "info" | "ok" | "warn" | "err";
export type OuterPreference = "auto" | OuterName;

/** What is known about the device before connecting (advertisement). */
export interface DriverHints {
  name?: string;
  /** Anker advertisement record product type (hex). */
  productType?: string;
  /** Anker advertisement record capability byte, if advertised. */
  capability?: number | null;
}

/** A decoded session message: telemetry push or reply to a command. */
export interface DriverMessage {
  cmd: string;
  encrypted: boolean;
  /** Reply status byte; null on telemetry pushes. */
  status: number | null;
  params: Params;
  /** Decoded by the current model, in canonical units (°C); [] if the model doesn't know the message. */
  fields: TelemetryField[];
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface DriverOptions {
  /** Write one frame to the command characteristic. */
  write(frame: Uint8Array): Promise<void>;
  /** Client id registered with the station (x027); SolixBLE's by default. */
  clientId?: string;
  log?(message: string, level: LogLevel): void;
  /** The session's state changed, or a new session started. */
  onState?(state: SessionState): void;
  onMessage?(message: DriverMessage): void;
  /** The model was resolved again (advertisement or part number in telemetry). */
  onModel?(model: DeviceModel): void;
  /**
   * The handshake reached an outcome, once per start(): authorized, refused,
   * or the station never answered. Not called while it waits for the button.
   */
  onSettled?(authorized: boolean, reason?: string): void;
  /** Resend the opening request this often while the station hasn't answered. */
  openRetryMs?: number;
  /** Opening requests per handshake before giving up (or falling back to encrypted). */
  maxOpens?: number;
  /** Injectable for tests. */
  timers?: Timers;
  /** Passed to every SolixSession (tests pin keys, time and timezone). */
  session?: Pick<SessionOptions, "now" | "generateKey" | "timezone">;
}

export class SessionDriver {
  /** Changeable at any time; applies from the next start(). */
  settings: { outer: OuterPreference; runModelCommands: boolean } = { outer: "auto", runModelCommands: true };
  model: DeviceModel;
  session: SolixSession | null = null;

  private hints: DriverHints;
  /** Set once the plain handshake proved unanswered; sticks for this device. */
  private forcedOuter: OuterName | null = null;
  private timer: unknown = null;
  private opens = 0;
  private settled = false;
  private readonly timers: Timers;

  constructor(private readonly opts: DriverOptions, hints: DriverHints = {}) {
    this.hints = { ...hints };
    this.model = resolveModel(hints);
    this.timers = opts.timers ?? realTimers;
  }

  get authorized() { return this.session?.state === "authorized"; }
  get announcement(): Announcement { return this.session?.announcement ?? {}; }

  /** New advertisement data. Re-resolves the model until a session has started. */
  setHints(hints: DriverHints) {
    this.hints = { ...this.hints, ...hints };
    if (this.session) return;
    const model = resolveModel(this.hints);
    if (model.id !== this.model.id) {
      this.model = model;
      this.opts.onModel?.(model);
    }
  }

  /**
   * Handshake to use: an explicit setting, then the encrypted fallback once
   * plain went unanswered, then the advertised capability, then the model's
   * preference, then plain (SolixBLE's default).
   */
  chooseOuter(): OuterName {
    if (this.settings.outer !== "auto") return this.settings.outer;
    if (this.forcedOuter) return this.forcedOuter;
    const cap = this.hints.capability;
    if (cap != null) return cap & CAPABILITY_ENCRYPTED_ECDH ? "encrypted" : "plain";
    return this.model.preferredOuter ?? "plain";
  }

  /** Start a handshake on a fresh link. Replaces any previous session. */
  async start(outer: OuterName = this.chooseOuter()): Promise<void> {
    this.cancelTimer();
    this.opens = 0;
    this.settled = false;
    const session: SolixSession = new SolixSession({
      ...this.opts.session,
      outer,
      clientId: this.opts.clientId,
      write: (frame) => this.opts.write(frame),
      log: (m) => this.log(`solix: ${m}`),
      onState: (s) => { if (this.session === session) this.onState(s); },
      onMessage: (m) => { if (this.session === session) this.onMessage(m.cmd, m.encrypted, m.params, m.status); },
    });
    this.session = session;
    this.log(`starting SOLIX handshake (${outer} outer, model: ${this.model.name})`);
    this.opts.onState?.(session.state);
    await this.open(session);
  }

  /** Forget the session (link closed). Keeps the model and the encrypted fallback. */
  stop() {
    this.cancelTimer();
    this.session = null;
  }

  /** Feed one notification from the telemetry characteristic. */
  handleNotification(data: Uint8Array): Promise<void> {
    return this.session?.handleNotification(data) ?? Promise.resolve();
  }

  /**
   * The link dropped. If it went before the station answered a plain
   * handshake (and the choice was automatic), switch to the encrypted one;
   * returns true when the caller should reconnect to try it.
   */
  noteLinkLost(): boolean {
    const s = this.session;
    this.stop();
    if (s && !s.replied && s.outer === "plain" && this.settings.outer === "auto" && this.forcedOuter !== "encrypted") {
      this.forcedOuter = "encrypted";
      this.log("device dropped the link before replying to the plain handshake; retrying with the encrypted one", "warn");
      return true;
    }
    return false;
  }

  /** Send a raw session command, e.g. ("4100", [[0xa1, Uint8Array.of(0x21)]]). */
  async sendCommand(cmd: string, tags: [number, Uint8Array][], timestamp: TimestampStyle = "fe") {
    if (!this.session) throw new Error("no session");
    await this.session.sendCommand(cmd, tags, timestamp);
  }

  /** Send one settings command; values are in the spec's field order. */
  async sendSetting(spec: SettingSpec, values: number[], opts: CommandOptions & { timestamp?: TimestampStyle } = {}) {
    const c = buildSettingCommand(spec, values, opts);
    await this.sendCommand(c.cmd, c.tags, opts.timestamp);
    this.log(`sent ${c.description} (${c.cmd})`, "ok");
  }

  /** Send the model's post-authorization commands (e.g. the telemetry subscribe). */
  async runModelCommands() {
    for (const c of this.model.onAuthorized) {
      try {
        await this.sendCommand(c.cmd, c.tags);
        this.log(`sent ${c.description} (${c.cmd})`);
      } catch (e) {
        this.log(`${c.description} failed: ${errMsg(e)}`, "err");
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private log(message: string, level: LogLevel = "info") { this.opts.log?.(message, level); }

  private cancelTimer() {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private async open(session: SolixSession) {
    this.opens++;
    try {
      await session.open();
    } catch (e) {
      this.log(`open failed: ${errMsg(e)}`, "err");
    }
    this.cancelTimer();
    this.timer = this.timers.set(() => {
      this.timer = null;
      if (this.session !== session || session.state !== "negotiating" || session.replied) return;
      if (this.opens < (this.opts.maxOpens ?? 3)) {
        this.log("no reply to the handshake yet; resending x001");
        void this.open(session);
      } else if (session.outer === "plain" && this.settings.outer === "auto" && this.forcedOuter !== "encrypted") {
        this.forcedOuter = "encrypted";
        void this.start("encrypted");
      } else {
        this.log("device never answered the handshake", "err");
        this.settle(false, "device never answered the handshake");
      }
    }, this.opts.openRetryMs ?? 8000);
  }

  private onState(state: SessionState) {
    this.opts.onState?.(state);
    if (state === "authorized") {
      this.log("SOLIX session authorized", "ok");
      if (this.settings.runModelCommands) void this.runModelCommands();
      this.settle(true);
    } else if (state === "awaiting-confirmation") {
      const w = this.session?.announcement.confirmationWindow;
      this.log(`approve this client on the power station (short-press its IoT or power button)${w ? ` within ${w}s` : ""}`, "warn");
    } else if (state === "failed") {
      this.settle(false, this.session?.error ?? "handshake failed");
    }
  }

  private settle(authorized: boolean, reason?: string) {
    if (this.settled) return;
    this.settled = true;
    this.opts.onSettled?.(authorized, reason);
  }

  private onMessage(cmd: string, encrypted: boolean, params: Params, status: number | null) {
    // Replies to our commands lead with a status byte; telemetry pushes don't.
    if (status !== null) {
      // Short replies (setting acks) in full; telemetry-sized ones (c900) as a tag count.
      const all = [...params].map(([k, v]) => `${k.toString(16)}=${hex(v)}`).join(" ");
      const tags = all.length <= 80 ? all : `${params.size} tags`;
      this.log(`reply ${cmd} status 0x${status.toString(16).padStart(2, "0")}${tags ? ` ${tags}` : ""}`,
        status === 0 ? "ok" : "warn");
    }
    // Telemetry may reveal the exact model (part number) on generic devices.
    const part = this.model.partNumber?.(params);
    if (part) {
      const better = resolveModel({ ...this.hints, partNumber: part } satisfies DeviceHints);
      if (better.id !== this.model.id) {
        this.model = better;
        this.log(`model identified from telemetry: ${better.name} (${part})`, "ok");
        this.opts.onModel?.(better);
      }
    }
    this.opts.onMessage?.({ cmd, encrypted, status, params, fields: this.model.decodeTelemetry(cmd, params) });
  }
}
