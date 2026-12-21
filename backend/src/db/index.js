/**
 * DATABASE CONNECTION FACTORY (Phase 6A).
 *
 * One libSQL client serves BOTH backends through the helpers in
 * `./driver.js`, so repository/service code never knows which physical
 * database answers:
 *
 *   Turso Cloud primary  — TURSO_DATABASE_URL (+ TURSO_AUTH_TOKEN)
 *   Local SQLite fallback — backend/data/worldbank.db (`file:` URL)
 *
 * Selection: explicit DB_MODE wins ('turso' | 'local'); otherwise Turso is
 * used whenever TURSO_DATABASE_URL is configured. `getDb()` stays
 * synchronous (client construction is lazy — no I/O happens here);
 * `initDatabase()` performs the async schema/pragma setup exactly once per
 * handle. Credentials are never logged; use describeDbTarget() for logs.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { fileURLToPath, pathToFileURL } from 'node:url';
import config, { BACKEND_ROOT, METRICS } from '../config.js';
import { queryExec } from './driver.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

let db = null;
let dbDescriptor = null;

/**
 * THE PROTECTED DEVELOPMENT DATABASE.
 *
 * `backend/data/worldbank.db` is a project artifact, not a test fixture. A
 * test process must never open it: the application under test can issue a
 * boot-time or TTL refresh, and that would republish live World Bank data
 * into the developer's working database.
 *
 * The test bootstrap (backend/test/isolation.js) redirects DATABASE_FILE to a
 * disposable per-process fixture before `src/config.js` freezes the path. This
 * guard is the backstop for the case where that bootstrap did NOT run (for
 * example a single test file executed without the suite's --import hook):
 * the protected file is refused LOUDLY instead of being opened.
 */
export const PROTECTED_DEV_DATABASE = path.join(BACKEND_ROOT, 'data', 'worldbank.db');

/** True when this process is a test process (node --test child or NODE_ENV=test). */
export function isTestProcess() {
  return process.env.NODE_TEST_CONTEXT !== undefined || process.env.NODE_ENV === 'test';
}

/** Path comparison that is case-insensitive on Windows. */
function samePath(a, b) {
  if (!a || !b) return false;
  const norm = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/**
 * Refuse to open the protected development database from a test process.
 * Throws a loud, actionable error; never returns a handle.
 */
export function assertNotProtectedDatabase(file) {
  if (!isTestProcess()) return;
  if (!samePath(file, PROTECTED_DEV_DATABASE)) return;
  throw new Error(
    `Refusing to open the protected development database (${file}) in a test process. ` +
      'The repository database is a project artifact and must never be modified by tests. ' +
      'Run the suite with `npm test` (backend/package.json), which preloads ' +
      'test/isolation.js and points DATABASE_FILE at a disposable fixture, or set ' +
      'DATABASE_FILE to a disposable database yourself.',
  );
}

/**
 * Columns added after the first release.
 *
 * `CREATE TABLE IF NOT EXISTS` cannot add a column to a table that already
 * exists, so an existing database is upgraded in place here: no table, row
 * or value is ever removed. Keys are table names, values map a column to
 * its SQL definition.
 */
const ADDED_COLUMNS = Object.freeze({
  dataset_state: Object.freeze({
    integrity_checks_json: 'TEXT',
  }),
  fetch_runs: Object.freeze({    rows_with_value: 'INTEGER DEFAULT 0',
    rows_non_finite_skipped: 'INTEGER DEFAULT 0',
    rows_invalid_year: 'INTEGER DEFAULT 0',
    pages_fetched: 'INTEGER DEFAULT 0',
    requests: 'INTEGER DEFAULT 0',
    universe_snapshot: 'TEXT',
    rows_aggregate_stored: 'INTEGER DEFAULT 0',
    rows_skipped_unchanged: 'INTEGER DEFAULT 0',
    progress_summary: 'TEXT',
  }),
  ingest_year_stats: Object.freeze({
    rows_aggregate_stored: 'INTEGER NOT NULL DEFAULT 0',
  }),
  observations: Object.freeze({
    value_raw: 'TEXT',
  }),
});

/** Resolved backend: 'turso' or 'local'. Explicit DB_MODE wins. */
export function resolveDbMode() {
  if (config.dbMode === 'turso' || config.dbMode === 'local') return config.dbMode;
  if (config.dbMode !== '') throw new Error('DB_MODE must be local, turso, or empty for automatic selection.');
  return config.tursoDatabaseUrl !== '' ? 'turso' : 'local';
}

/** Log-safe target description. Remote endpoints and credentials stay private. */
export function describeDbTarget() {
  if (resolveDbMode() === 'turso') {
    return { mode: 'turso' };
  }
  return { mode: 'local', file: config.databaseFile };
}

/** Column names currently present on a table (empty set for a missing table). */
async function existingColumns(handle, table) {
  const rows = await handle.execute(`PRAGMA table_info(${table})`);
  return new Set(rows.rows.map((row) => row.name));
}

/** Add any column the current code expects but the stored table is missing. Returns the set of added "table.column" names. */
async function applyColumnMigrations(handle) {
  const added = new Set();
  for (const [table, columns] of Object.entries(ADDED_COLUMNS)) {
    const present = await existingColumns(handle, table);
    if (present.size === 0) continue;
    for (const [column, definition] of Object.entries(columns)) {
      if (!present.has(column)) {
        await handle.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
        added.add(`${table}.${column}`);
      }
    }
  }
  return added;
}

/**
 * Apply the schema, then upgrade any pre-existing table in place.
 * Idempotent: every statement uses IF NOT EXISTS / a column presence check.
 * The value_raw backfill runs ONLY when the column was newly added by the
 * migration above (Phase 7B): it is a completed one-time migration, not a
 * startup operation — running it unconditionally rescans the observations
 * table on every process start for zero matching rows.
 */
async function applySchema(handle) {
  const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');
  await queryExec(handle, schema);
  const added = await applyColumnMigrations(handle);
  if (added.has('observations.value_raw')) {
    try {
      await handle.execute('UPDATE observations SET value_raw = CAST(value AS TEXT) WHERE value_raw IS NULL;');
    } catch {
      // Table may not exist yet in exotic flows; fresh schema already has values.
    }
  }
}

/**
 * Async one-time setup for a handle: pragmas (local file only — remote
 * databases manage their own journaling) plus the idempotent schema.
 */
export async function initDatabase(handle, { localFile = false } = {}) {
  if (localFile) {
    try {
      await handle.execute('PRAGMA journal_mode = WAL;');
    } catch {
      // Non-fatal: some filesystems do not support WAL.
    }
  }
  try {
    await handle.execute('PRAGMA foreign_keys = ON;');
  } catch {
    // Non-fatal: enforced explicitly by publish logic regardless.
  }
  await applySchema(handle);
}

/**
 * Bounded remote transport (Update 012, F01). The installed @libsql/client
 * HTTP client accepts a custom `fetch` (expandConfig passes config.fetch
 * into HttpClient/hrana), so every Turso request can carry a real abort
 * signal: expiry aborts the underlying HTTP request itself — this is
 * cancellation, not a Promise.race abandoning a still-running operation.
 * Two budgets apply, whichever fires first:
 *   - a generous per-request cap (120 s) so no serving/refresh HTTP request
 *     can hang forever (legitimate publish batches are far below this);
 *   - while a boot/recovery deadline is armed via setRemoteRequestDeadline,
 *     the remaining overall budget, so the whole pre-readiness sequence is
 *     bounded end-to-end (nested retries included: a retry issued after
 *     expiry aborts immediately instead of buying a fresh full timeout).
 * Aborted requests reject with a transport-class error the existing driver
 * retry/degraded machinery already understands; nothing is left running to
 * mutate readiness or handle selection later. Local file clients ignore
 * `fetch` entirely, so SQLite paths are untouched.
 */
const REMOTE_REQUEST_TIMEOUT_MS = 120000;
let remoteRequestDeadlineAt = 0;
export function setRemoteRequestDeadline(timeoutMs) {
  remoteRequestDeadlineAt = timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Date.now() + timeoutMs
    : 0;
}
export function clearRemoteRequestDeadline() {
  remoteRequestDeadlineAt = 0;
}
function boundedTursoFetch(input, init = {}) {
  let timeoutMs = REMOTE_REQUEST_TIMEOUT_MS;
  if (remoteRequestDeadlineAt) {
    timeoutMs = Math.min(timeoutMs, Math.max(1, remoteRequestDeadlineAt - Date.now()));
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init?.signal
    ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([init.signal, timeoutSignal]) : init.signal)
    : timeoutSignal;
  return fetch(input, { ...init, signal });
}
function createTursoClient() {
  return createClient({
    url: config.tursoDatabaseUrl,
    authToken: config.tursoAuthToken || undefined,
    fetch: boundedTursoFetch,
  });
}

/**
 * Open (once) and return the shared database handle. Synchronous:
 * construction performs no I/O — call `initDatabase()` before serving.
 */
export function getDb() {
  if (db) return db;
  const mode = resolveDbMode();
  if (mode === 'turso') {
    if (config.tursoDatabaseUrl === '') {
      throw new Error('DB_MODE=turso but TURSO_DATABASE_URL is not set.');
    }
    db = createTursoClient();
    dbDescriptor = { mode: 'turso' };
    return db;
  }
  const file = config.databaseFile;
  assertNotProtectedDatabase(file);
  assertProductionLocalStorage(file);
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  db = createClient({ url: file === ':memory:' ? ':memory:' : pathToFileURL(file).href });
  dbDescriptor = { mode: 'local', file };
  return db;
}

/** Which backend the shared handle serves (null before first open). */
export function getDbDescriptor() {
  return dbDescriptor;
}

/**
 * Phase 8F: create a FRESH primary (Turso) handle for recovery probing.
 * Unlike getDb() it never returns a cached handle: each probe gets its own
 * client so a poisoned/unreachable previous client cannot mask recovery.
 * Throws when the configured backend is not Turso. The caller owns the
 * handle (close it when the probe fails; keep it when the probe promotes).
 */
export function createPrimaryHandle() {
  if (resolveDbMode() !== 'turso') {
    throw new Error('Recovery probe requires a Turso-configured primary (DB_MODE=turso).');
  }
  if (config.tursoDatabaseUrl === '') {
    throw new Error('Recovery probe requires TURSO_DATABASE_URL to be set.');
  }
  return createConfiguredTursoHandle();
}

/** The configured Turso store can be maintained even when SQLite serves. */
export function createConfiguredTursoHandle() {
  if (!config.tursoDatabaseUrl) throw new Error('Turso synchronization requires a configured database.');
  return createTursoClient();
}

/** An operator-declared production disk must exist, contain the resolved
 * database location, and be writable. Do not create an alleged mount point. */
export function persistentLocalStorageAvailable(file = config.databaseFile, directory = config.sqlitePersistentDirectory) {
  if (!directory || !path.isAbsolute(directory)) return false;
  try {
    const root = fs.realpathSync(directory);
    const parent = fs.realpathSync(path.dirname(file));
    const within = candidate => {
      const relative = path.relative(root, candidate);
      return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
    };
    if (!within(parent) || !fs.statSync(root).isDirectory()) return false;
    fs.accessSync(parent, fs.constants.R_OK | fs.constants.W_OK);
    if (fs.existsSync(file)) {
      if (!within(fs.realpathSync(file)) || !fs.statSync(file).isFile()) return false;
      fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
    }
    return true;
  } catch { return false; }
}

function ephemeralLocalStorageAllowed() {
  return resolveDbMode() === 'turso' && config.allowEphemeralSqliteFallback && !config.sqlitePersistentDirectory;
}

/** A declared absolute disk remains a target even when temporarily unavailable.
 * Eligibility is checked again when opening it, so a mount can recover. */
export function localSynchronizationConfigured() {
  return process.env.NODE_ENV !== 'production' || resolveDbMode() === 'local' ||
    path.isAbsolute(config.sqlitePersistentDirectory) || ephemeralLocalStorageAllowed();
}

function localStorageEligible(file) {
  return process.env.NODE_ENV !== 'production' || persistentLocalStorageAvailable(file) ||
    ephemeralLocalStorageAllowed();
}

function assertProductionLocalStorage(file) {
  if (!localStorageEligible(file)) {
    const error = new Error('Persistent writable SQLite storage has not been verified and temporary storage is not eligible.');
    error.code = 'SQLITE_PERSISTENCE_UNVERIFIED';
    throw error;
  }
}

/** Open and initialize the separately configured SQLite store for syncing. */
export async function createSynchronizationLocalHandle() {
  const file = config.databaseFile;
  assertNotProtectedDatabase(file);
  assertProductionLocalStorage(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const handle = createClient({ url: pathToFileURL(file).href });
  try { await initDatabase(handle, { localFile: true }); return handle; }
  catch (error) { handle.close(); throw error; }
}

/** Lightweight reachability check (used at boot for fallback decisions). */
export async function pingDatabase(handle) {
  await handle.execute('SELECT 1;');
}

/** Close the shared handle, if open. */
export function closeDb() {
  if (db) {
    try {
      const result = db.close();
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch {
      // Already closed.
    }
    db = null;
    dbDescriptor = null;
  }
}

/** Open an existing usable fallback without initialization or schema writes. */
export async function openExistingLocalDb() {
  const file = config.databaseFile;
  assertNotProtectedDatabase(file);
  if (!localStorageEligible(file)) return null;
  let handle;
  let usable = false;
  try {
    if (file === ':memory:' || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
    handle = createClient({ url: pathToFileURL(file).href });
    const tx = await handle.transaction('read');
    try {
      const check = await tx.execute('PRAGMA quick_check(1)');
      if (check.rows.length !== 1 || check.rows[0][0] !== 'ok') return null;
      // Read the columns needed by serving and by the existing refresh lock.
      await tx.execute('SELECT value_raw, wb_last_updated, fetched_at FROM observations LIMIT 0');
      await tx.execute('SELECT status, completed_at, universe_snapshot FROM fetch_runs LIMIT 0');
      await tx.execute('SELECT metric_key, year, rows_received FROM ingest_year_stats LIMIT 0');
      const lock = await tx.execute('SELECT locked, run_id, holder, updated_at FROM refresh_locks WHERE id = 1');
      if (lock.rows.length !== 1) return null;
      const indicators = await tx.execute('SELECT id, code, metric_key FROM indicators');
      if (indicators.rows.some((row) => METRICS[row.metric_key]?.indicatorCode !== row.code)) return null;
      const coverage = await tx.execute(`
        SELECT SUM(CASE WHEN c.is_aggregate = 0 THEN 1 ELSE 0 END) AS eligible,
               SUM(CASE WHEN i.id IS NULL OR c.id IS NULL OR c.is_aggregate NOT IN (0, 1)
                   OR typeof(o.year) != 'integer' OR o.year NOT BETWEEN 1000 AND 9999
                   OR typeof(o.value) NOT IN ('integer', 'real')
                   OR ABS(o.value) > 1.7976931348623157e308 THEN 1 ELSE 0 END) AS invalid
          FROM observations o
          LEFT JOIN countries c ON c.id = o.country_id
          LEFT JOIN indicators i ON i.id = o.indicator_id
      `);
      usable = Number(coverage.rows[0]?.eligible) > 0 && Number(coverage.rows[0]?.invalid) === 0;
    } finally {
      tx.close();
    }
    return usable ? { handle, file } : null;
  } catch {
    usable = false;
    return null;
  } finally {
    if (!usable) {
      try { handle?.close(); } catch { /* best effort */ }
    }
  }
}

/**
 * Create a brand new isolated scratch database with the schema applied.
 * Used by unit tests so they never touch the real cache file.
 *
 * Backed by a temp FILE (deleted on close), not `:memory:`: the in-memory
 * libSQL client holds a single connection, so any read on the shared handle
 * while a write transaction is open throws TRANSACTION_ACTIVE. Temp files
 * (like Turso remote) serve pre-commit snapshots to concurrent readers, so
 * tests exercise the same read-during-refresh semantics as production.
 */
export async function createMemoryDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));
  const file = path.join(dir, 'test.db');
  const handle = createClient({ url: pathToFileURL(file).href });
  await initDatabase(handle, { localFile: true });
  const origClose = handle.close.bind(handle);
  handle.close = () => {
    try {
      origClose();
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup; OS reclaims tmp eventually.
      }
    }
  };
  return handle;
}

export { SCHEMA_PATH };
export default getDb;
