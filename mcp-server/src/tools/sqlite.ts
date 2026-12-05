import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from 'sql.js';
import { type DeltaOp, type LoadedDelta } from '../gdrive.js';

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface MutatingToolOutcome {
  result: unknown;
  ops: DeltaOp[];
}

let sqlPromise: Promise<SqlJsStatic> | null = null;
let wasmModule: WebAssembly.Module | null = null;

export function setSqlWasmModule(mod: WebAssembly.Module): void {
  wasmModule = mod;
}

export function getSqlJs(): Promise<SqlJsStatic> {
  if (!sqlPromise) {
    // sql.js >=1.13 (newer Emscripten) treats any runtime exposing WorkerGlobalScope as a
    // web worker and reads self.location.href to find its script directory. Cloudflare
    // Workers expose WorkerGlobalScope but no `location`, so init throws
    // "Cannot read properties of undefined (reading 'href')". The value is unused because
    // we supply the wasm module ourselves.
    const g = globalThis as { location?: { href: string } };
    if (!g.location) g.location = { href: 'https://worker.invalid/' };
    if (wasmModule) {
      const mod = wasmModule;
      sqlPromise = initSqlJs({
        instantiateWasm(
          imports: WebAssembly.Imports,
          receiveInstance: (instance: WebAssembly.Instance, module?: WebAssembly.Module) => void
        ) {
          const instance = new WebAssembly.Instance(mod, imports);
          receiveInstance(instance, mod);
          return instance.exports;
        }
      });
    } else {
      sqlPromise = initSqlJs();
    }
  }
  return sqlPromise!;
}

// Record IDs must be unique across devices (see web/js/db/ids.js, keep in sync): deltas from
// the phone and this server replay in different orders, so AUTOINCREMENT would diverge.
const ID_EPOCH_MS = Date.UTC(2024, 0, 1);
let lastRecordId = 0;

/** UTC "YYYY-MM-DD HH:MM:SS" for `updated_at` (see web/js/db/ids.js nowStamp, keep in sync). */
export function nowStamp(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

export function newRecordId(): number {
  const candidate = (Date.now() - ID_EPOCH_MS) * 100 + Math.floor(Math.random() * 100);
  lastRecordId = Math.max(candidate, lastRecordId + 1);
  return lastRecordId;
}

export function queryAll(
  db: Database,
  sql: string,
  params: SqlValue[] = []
): Record<string, SqlValue>[] {
  const stmt = db.prepare(sql);
  try {
    if (params.length > 0) {
      stmt.bind(params);
    }
    const rows: Record<string, SqlValue>[] = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    return rows;
  } finally {
    stmt.free();
  }
}

export function runStmt(
  db: Database,
  sql: string,
  params: SqlValue[] = []
): { lastInsertRowid: number; changes: number } {
  db.run(sql, params);
  const res = db.exec('SELECT last_insert_rowid() AS id, changes() AS changes');
  const row = res[0]?.values?.[0];
  return {
    lastInsertRowid: Number(row?.[0] ?? 0),
    changes: Number(row?.[1] ?? 0)
  };
}

function normalizeReplayBindValue(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string') return value;
  return String(value);
}

const EXPLICIT_ID_INSERT_RE = /^\s*INSERT\s+INTO\s+\w+\s*\(\s*id\s*,/i;

export function deltaIdFromName(name: string): string {
  return /^delta_(.+)\.json$/.exec(name)?.[1] ?? name;
}

export function markDeltaApplied(db: Database, deltaId: string): void {
  db.run('INSERT OR IGNORE INTO SYNC_APPLIED (delta_id) VALUES (?)', [deltaId]);
}

/**
 * Apply each delta not yet recorded in SYNC_APPLIED, recording it in the same transaction,
 * so every delta lands exactly once.
 * Legacy snapshots predate SYNC_APPLIED (table empty): deltas older than the snapshot were
 * already folded in, so they are only marked as applied — the old time-based rule, used once.
 */
export function replayDeltas(
  db: Database,
  deltas: LoadedDelta[],
  snapshotModifiedTime: string | null = null
): void {
  const applied = new Set(
    queryAll(db, 'SELECT delta_id FROM SYNC_APPLIED').map((r) => String(r.delta_id))
  );
  const legacySnapshotMs =
    applied.size === 0 && snapshotModifiedTime ? Date.parse(snapshotModifiedTime) : NaN;

  for (const delta of deltas) {
    const deltaId = deltaIdFromName(delta.name);
    if (applied.has(deltaId)) continue;

    const ops = delta.payload?.ops;
    const deltaMs = delta.modifiedTime ? Date.parse(delta.modifiedTime) : NaN;
    if (!Array.isArray(ops) || ops.length === 0 || deltaMs < legacySnapshotMs) {
      markDeltaApplied(db, deltaId);
      continue;
    }

    db.run('BEGIN IMMEDIATE');
    try {
      const results: Array<{ lastInsertRowid: number; changes: number }> = [];
      for (const op of ops) {
        const bind: SqlValue[] = Array.isArray(op.bind)
          ? op.bind.map(normalizeReplayBindValue)
          : [];
        if (
          Number.isInteger(op.relasiRefIndex) &&
          Number.isInteger(op.relasiParamIndex) &&
          (op.relasiParamIndex as number) >= 0
        ) {
          const target = results[op.relasiRefIndex as number];
          if (!target) {
            throw new Error(`Invalid relative row reference at index ${results.length}`);
          }
          bind[op.relasiParamIndex as number] = target.lastInsertRowid;
        }
        // Safety net for copies that diverged outside sync: an explicit-id insert whose row
        // already exists is skipped, and reports that id so relative references resolve.
        if (EXPLICIT_ID_INSERT_RE.test(op.sql)) {
          const res = runStmt(db, op.sql.replace(/^\s*INSERT\s+INTO/i, 'INSERT OR IGNORE INTO'), bind);
          results.push({ lastInsertRowid: Number(bind[0]), changes: res.changes });
        } else {
          results.push(runStmt(db, op.sql, bind));
        }
      }
      markDeltaApplied(db, deltaId);
      db.run('COMMIT');
    } catch (err) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Ignore rollback errors if transaction was already aborted
      }
      throw err;
    }
  }
}

export function formatDBDate(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function toNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}
