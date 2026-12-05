// Over-the-air identifiers every SOLIX transport needs, whatever BLE stack
// carries the frames (Web Bluetooth in ble/, BlueZ in the bridge). Values from
// SolixBLE (github.com/flip-dots/SolixBLE).

const BASE = "-0000-1000-8000-00805f9b34fb";

/**
 * SolixBLE's identifying UUID for the ``ff09`` transport. Bleak finds the
 * characteristics by UUID alone, so SolixBLE never needed the GATT service
 * that actually contains them. Web Bluetooth does.
 */
export const SOLIX_SERVICE = "0000ff09" + BASE;
/** Likely GATT container of the command/telemetry characteristics (same base UUID). */
export const SOLIX_SERVICE_8C85 = "8c850001-0302-41c5-b46e-cf057c562025";
/** Write characteristic for commands and negotiation requests. */
export const SOLIX_COMMAND = "8c850002-0302-41c5-b46e-cf057c562025";
/** Notify characteristic for telemetry and negotiation replies. */
export const SOLIX_TELEMETRY = "8c850003-0302-41c5-b46e-cf057c562025";

/** BLE company identifier Anker publishes its advertisement record under. */
export const ANKER_COMPANY_ID = 0xffff;
