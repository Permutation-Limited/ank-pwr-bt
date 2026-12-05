// Stand-in for Bun's built-in "bun:sqlite". matter.js imports it statically for
// its optional SQLite storage driver under Bun; the bridge runs on Node with
// file storage, so nothing here is ever called.
export const constants = {};
export class Database {
  constructor() {
    throw new Error("bun:sqlite is not available on Node");
  }
}
