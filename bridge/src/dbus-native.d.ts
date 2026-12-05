// The package ships typings for its high-level API only; these cover the
// low-level calls the bridge uses.
declare module "@homebridge/dbus-native" {
  import type { EventEmitter } from "node:events";

  interface BusConnection extends EventEmitter {
    end?(): void;
  }

  interface MessageBus {
    connection: BusConnection;
    invoke(message: unknown, callback: (error: unknown, value: unknown) => void): void;
  }

  const dbus: { systemBus(): MessageBus };
  export default dbus;
}
