// Promise wrapper over @homebridge/dbus-native for the few calls the BlueZ
// link needs: method calls, PropertiesChanged signals and variant unwrapping.
//
// dbus-native hands variants back as [signatureTree, [value]] and takes them
// as [signature, value]; unwrap() turns the former into plain JS values.

import dbus from "@homebridge/dbus-native";

export interface DbusMessage {
  type?: number;
  path?: string;
  interface?: string;
  member?: string;
  destination?: string;
  sender?: string;
  signature?: string;
  body?: unknown[];
}

const SIGNAL = 4;

/** A variant as dbus-native returns it. */
type RawVariant = [unknown[], unknown[]];

const isVariant = (v: unknown): v is RawVariant =>
  Array.isArray(v) && v.length === 2 && Array.isArray(v[0]) && Array.isArray(v[1])
  && v[0].length === 1 && typeof (v[0][0] as { type?: unknown })?.type === "string";

/** Turn a dbus-native variant into its value (Buffers stay Buffers). */
export function unwrap(v: unknown): unknown {
  return isVariant(v) ? v[1][0] : v;
}

/** a{sv} as [[key, variant]] -> Record<key, value>. */
export function dict(entries: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of (entries ?? []) as [string, unknown][]) out[k] = unwrap(v);
  return out;
}

export type SignalHandler = (msg: DbusMessage) => void;

export class SystemBus {
  private readonly bus = dbus.systemBus();
  private readonly handlers = new Set<SignalHandler>();
  private closed = false;

  constructor(onError: (e: Error) => void) {
    this.bus.connection.on("message", (msg: DbusMessage) => {
      if (msg.type !== SIGNAL) return;
      for (const h of this.handlers) {
        try { h(msg); } catch (e) { onError(e as Error); }
      }
    });
    this.bus.connection.on("error", (e: Error) => onError(e));
    this.bus.connection.on("end", () => {
      if (!this.closed) onError(new Error("D-Bus connection closed"));
    });
  }

  call<T = unknown>(msg: Omit<DbusMessage, "type">): Promise<T> {
    return new Promise((resolve, reject) => {
      this.bus.invoke(msg, (err: unknown, value: unknown) => {
        if (err) {
          const e = err as { name?: string; message?: unknown };
          const text = Array.isArray(e.message) ? e.message.join(" ") : String(e.message ?? e);
          reject(new Error(`${msg.interface}.${msg.member}: ${e.name ?? "error"} ${text}`.trim()));
        } else {
          resolve(value as T);
        }
      });
    });
  }

  /** Subscribe to signals matching a D-Bus match rule; returns an unsubscribe function. */
  async onSignal(rule: string, handler: SignalHandler): Promise<() => Promise<void>> {
    await this.call({
      destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus",
      member: "AddMatch", signature: "s", body: [rule],
    });
    this.handlers.add(handler);
    return async () => {
      this.handlers.delete(handler);
      await this.call({
        destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus",
        member: "RemoveMatch", signature: "s", body: [rule],
      }).catch(() => undefined);
    };
  }

  close() {
    this.closed = true;
    this.bus.connection.end?.();
  }
}
