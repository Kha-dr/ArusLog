// Record IDs must be unique across devices: the phone and the MCP server both write deltas
// that are replayed in different orders, so AUTOINCREMENT would hand the same row different
// IDs on each side. Time-based IDs (ms since 2024-01-01 × 100 + 2 random digits) are
// 13 digits today, stay below Number.MAX_SAFE_INTEGER for centuries, and sort by creation.
// Keep in sync with mcp-server/src/tools/sqlite.ts newRecordId().
const ID_EPOCH_MS = Date.UTC(2024, 0, 1);
let lastId = 0;

export function newRecordId() {
  const candidate = (Date.now() - ID_EPOCH_MS) * 100 + Math.floor(Math.random() * 100);
  lastId = Math.max(candidate, lastId + 1);
  return lastId;
}

/**
 * Row edit time for `updated_at`: UTC "YYYY-MM-DD HH:MM:SS", the same format as SQLite's
 * datetime('now'), so values compare correctly as strings across devices and the MCP server.
 * Keep in sync with mcp-server/src/tools/sqlite.ts nowStamp().
 */
export function nowStamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}
