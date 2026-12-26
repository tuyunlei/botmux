/**
 * SQLite compatibility shim so botmux runs on BOTH runtimes:
 *   • Node (npm / dev): the built-in `node:sqlite` `DatabaseSync` (Node 22+).
 *   • Bun single-file executable: use Bun's built-in `bun:sqlite` `Database`.
 *     (Historically `node:sqlite` did NOT exist under Bun — verified missing on
 *     Bun 1.3.14; Bun 1.4 now ships it, but we keep using `bun:sqlite` under Bun:
 *     it's the native engine, already verified, and switching would be a
 *     behavior change for no benefit. The runtime split stays.)
 *
 * Both back the same tiny synchronous API botmux uses (open, exec, prepare→
 * get/run/all, close), so we expose one `DatabaseSyncLike` interface and pick
 * the backing engine by runtime. Callers import from here instead of
 * importing `node:sqlite` directly.
 *
 * Two open contracts:
 *   • `openDatabaseSyncNow` — best-effort (adapters / feedback): any failure
 *     returns null, including a missing module AND a corrupt file.
 *   • `sqliteEngineAvailable` + `openDatabaseSyncOrThrow` — fail-closed
 *     stores (session-store): module-load failure is "no engine"; a
 *     corrupt/locked file surfaces at first exec/query after the engine
 *     loaded (not a missing runtime). Do not collapse the two.
 *
 * Kept deliberately synchronous to match the existing feedback store's contract
 * (a synchronous write under a busy_timeout serializes concurrent opens without
 * an async barrier — see skill-feedback-store.ts). Both engines are synchronous.
 */

import { accessSync, closeSync, constants as fsConstants, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The result of a mutating statement: both engines expose changes + rowid. */
export interface RunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

/** The synchronous statement handle both engines expose (the subset botmux uses). */
export interface StatementLike {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): RunResult;
  all(...params: unknown[]): unknown[];
}

/** The synchronous DB handle both engines expose (the subset botmux uses). */
export interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): StatementLike;
  close(): void;
  /** node:sqlite exposes isTransaction; bun:sqlite calls it inTransaction. */
  readonly isTransaction?: boolean;
  readonly inTransaction?: boolean;
}

export function sqliteTransactionIsOpen(db: DatabaseSyncLike): boolean {
  return db.isTransaction === true || db.inTransaction === true;
}

export interface OpenOptions {
  /** Open read-only (node:sqlite `readOnly` / bun:sqlite `readonly`). */
  readOnly?: boolean;
}

/** True when running under Bun (has the `Bun` global). We back it with
 *  `bun:sqlite` regardless of whether this Bun also exposes node:sqlite (1.4+). */
function isBunRuntime(): boolean {
  // @ts-ignore — Bun global absent under Node/tsc.
  return typeof Bun !== 'undefined';
}

type BunDatabaseHandle = {
  exec(sql: string): void;
  prepare(sql: string): { get(...p: unknown[]): unknown; run(...p: unknown[]): RunResult; all(...p: unknown[]): unknown[] };
  close(throwOnError?: boolean): void;
  readonly inTransaction: boolean;
};

type BunDatabaseCtor = new (
  path: string,
  options?: { readonly?: boolean; create?: boolean },
) => BunDatabaseHandle;

const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';

function isWalSqliteFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 20) return false;
    fd = openSync(filePath, 'r');
    const header = Buffer.allocUnsafe(20);
    const bytesRead = readSync(fd, header, 0, 20, 0);
    return bytesRead === 20
      && header.subarray(0, 16).toString('latin1') === SQLITE_HEADER_MAGIC
      && header[18] === 2
      && header[19] === 2;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function isWritableDirectory(dirPath: string): boolean {
  try {
    accessSync(dirPath, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function hasNonEmptyFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function resolveRealPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

/**
 * Wrap a `bun:sqlite` Database in the DatabaseSyncLike shape. Bun's API is nearly
 * identical; adapt option names at open time and finalize outstanding prepared
 * statements at close so releasing the connection does not depend on GC.
 */
function wrapBunDatabase(db: BunDatabaseHandle): DatabaseSyncLike {
  return {
    get inTransaction() { return db.inTransaction; },
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      return {
        // bun:sqlite returns null for no matching row; node:sqlite returns
        // undefined. Keep the shared store contract independent of runtime.
        get: (...params) => stmt.get(...params) ?? undefined,
        run: (...params) => stmt.run(...params),
        all: (...params) => stmt.all(...params),
      };
    },
    close: () => db.close(true),
  };
}

/**
 * Open a SQLite database via `bun:sqlite`.
 *
 * Bun's `{ readonly: true }` throws `SQLITE_CANTOPEN` (errno 14) on the first
 * statement when opening a WAL-mode database whose `-wal`/`-shm` sidecars were
 * removed (for example after an external `sqlite3` connection closed cleanly).
 *
 * Read-only strategy:
 *  - When both `-wal` and `-shm` already exist (the normal healthy WAL fast
 *    path), or when `-wal` exists in a writable directory, open natively with
 *    `{ readonly: true }` so closing the reader never triggers a WAL checkpoint
 *    or mutates the main database file's bytes/`mtime` and the hot path incurs
 *    no header/PRAGMA overhead.
 *  - Otherwise, if the resolved target is an existing WAL file:
 *    - In a writable real parent directory (where `-wal` is missing), open
 *      existing-only (`{ create: false }`) and immediately set
 *      `PRAGMA query_only = ON` so SQLite can rebuild WAL shared state while
 *      rejecting every mutating SQL statement with `SQLITE_READONLY`.
 *    - In a read-only real parent directory where either sidecar is missing and
 *      no non-empty `-wal` holds uncheckpointed frames, fall back to a
 *      `file:...?mode=ro&immutable=1` URI so reads still succeed without writing
 *      to the directory.
 *  - Missing, non-file, corrupt, non-WAL, `:memory:`, and URI paths keep the
 *    native `{ readonly: true }` contract unchanged (fail-closed, never
 *    creating empty files).
 */
function openBunDatabase(DatabaseCtor: BunDatabaseCtor, path: string, opts: OpenOptions): DatabaseSyncLike {
  if (!opts.readOnly) {
    // Omit the options arg entirely when not read-only: both engines reject an
    // explicit `undefined` second arg ("options argument must be an object").
    return wrapBunDatabase(new DatabaseCtor(path));
  }
  if (path && path !== ':memory:' && !path.startsWith('file:')) {
    const resolvedPath = resolveRealPath(path);
    const hasWal = existsSync(`${resolvedPath}-wal`);
    const hasShm = existsSync(`${resolvedPath}-shm`);
    if (hasWal && hasShm) {
      return wrapBunDatabase(new DatabaseCtor(path, { readonly: true }));
    }
    if (isWalSqliteFile(resolvedPath)) {
      const dirWritable = isWritableDirectory(dirname(resolvedPath));
      if (hasWal && dirWritable) {
        return wrapBunDatabase(new DatabaseCtor(path, { readonly: true }));
      }
      if (dirWritable) {
        try {
          const db = new DatabaseCtor(resolvedPath, { create: false });
          try {
            db.exec('PRAGMA query_only = ON');
            return wrapBunDatabase(db);
          } catch (err) {
            try { db.close(true); } catch { /* ignore */ }
            throw err;
          }
        } catch {
          // Fall through to read-only fallback below if create:false fails
          // (e.g. concurrent chmod or read-only filesystem).
        }
      }
      if ((!hasWal || !hasShm) && !hasNonEmptyFile(`${resolvedPath}-wal`)) {
        const immutableUri = `${pathToFileURL(resolvedPath).href}?mode=ro&immutable=1`;
        try {
          return wrapBunDatabase(new DatabaseCtor(immutableUri, { readonly: true }));
        } catch (err) {
          // On Linux x64, bun:sqlite can reject `file:...?immutable=1` with
          // SQLITE_CANTOPEN (errno 14) on a readable WAL DB in a 0o555 dir.
          // Fall back to node:sqlite's DatabaseSync (honors SQLITE_OPEN_URI)
          // and normalize null-prototype row objects to match bun:sqlite before
          // failing closed with the original error.
          try {
            const require = createRequire(import.meta.url);
            const { DatabaseSync } = requireNodeSqlite(require) as {
              DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => DatabaseSyncLike;
            };
            const db = new DatabaseSync(immutableUri, { readOnly: true });
            const normalizeRow = (row: unknown): unknown => (
              row && typeof row === 'object' && Object.getPrototypeOf(row) === null
                ? { ...(row as Record<string, unknown>) }
                : row
            );
            return {
              get isTransaction() { return db.isTransaction; },
              get inTransaction() { return db.inTransaction; },
              exec: (sql) => db.exec(sql),
              prepare: (sql) => {
                const stmt = db.prepare(sql);
                return {
                  get: (...params) => normalizeRow(stmt.get(...params)),
                  run: (...params) => stmt.run(...params),
                  all: (...params) => stmt.all(...params).map(normalizeRow),
                };
              },
              close: () => db.close(),
            };
          } catch {
            throw err;
          }
        }
      }
    }
  }
  return wrapBunDatabase(new DatabaseCtor(path, { readonly: true }));
}

/**
 * Load `node:sqlite` WITHOUT letting Node print its experimental warning.
 *
 * On Node 22 (the version CI and most installs run) the first load of
 * `node:sqlite` emits
 *   `(node:PID) ExperimentalWarning: SQLite is an experimental feature …`
 * plus a "use --trace-warnings" line, on STDERR. Node 24 no longer does, which
 * is why this went unnoticed on a 24 dev box.
 *
 * For a daemon that is one stray log line. For the CLI it is a real defect: the
 * two lines land in the middle of a full-screen TUI (`botmux list` runs on the
 * alternate screen — the warning scrolls the pinned header off the top), and
 * they pollute the stderr of every agent-facing `botmux` command that touches
 * the session store. Adding a `process.on('warning')` listener does NOT stop
 * it — Node's default printer runs regardless — so the emit itself has to be
 * filtered, narrowly and only for the duration of this require.
 */
function requireNodeSqlite(require: NodeRequire): unknown {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = function patchedEmitWarning(warning: unknown, ...rest: unknown[]): void {
    const text = typeof warning === 'string' ? warning : (warning as Error | undefined)?.message ?? '';
    const type = typeof rest[0] === 'string'
      ? rest[0]
      : (rest[0] as { type?: string } | undefined)?.type;
    if (type === 'ExperimentalWarning' && /\bSQLite\b/i.test(text)) return;
    (originalEmitWarning as (...a: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    return require('node:sqlite');
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

function openWithLoadedEngine(path: string, opts: OpenOptions = {}): DatabaseSyncLike {
  const require = createRequire(import.meta.url);
  if (isBunRuntime()) {
    const { Database } = require('bun:sqlite') as { Database: BunDatabaseCtor };
    return openBunDatabase(Database, path, opts);
  }
  const { DatabaseSync } = requireNodeSqlite(require) as {
    DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => unknown;
  };
  const db = opts.readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
  return db as unknown as DatabaseSyncLike;
}

/** Probe whether a SQLite engine can be loaded. Does not open a file, so a
 *  corrupt database is not mistaken for a missing runtime. */
export function sqliteEngineAvailable(): boolean {
  try {
    const require = createRequire(import.meta.url);
    if (isBunRuntime()) {
      require('bun:sqlite');
      return true;
    }
    requireNodeSqlite(require);
    return true;
  } catch {
    return false;
  }
}

/**
 * Open a SQLite database with the right engine for the current runtime, returning
 * a unified synchronous handle. Async because Node's binding is imported lazily
 * (matches the existing `await import('node:sqlite')` call sites, and keeps the
 * `node:sqlite` specifier out of the Bun bundle's static graph — Bun's bundler
 * would otherwise try to resolve a module that doesn't exist there).
 */
export async function openDatabaseSync(path: string, opts: OpenOptions = {}): Promise<DatabaseSyncLike> {
  if (isBunRuntime()) {
    // Dynamic specifier keeps `bun:sqlite` out of Node's static resolution too.
    const { Database } = await import('bun:sqlite' as string) as { Database: BunDatabaseCtor };
    return openBunDatabase(Database, path, opts);
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = opts.readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
  // node:sqlite's DatabaseSync already matches DatabaseSyncLike structurally.
  return db as unknown as DatabaseSyncLike;
}

/**
 * Synchronous open, for call sites that must stay sync (e.g. the opencode/traex
 * adapters' `withDb`, which run inside synchronous input-delivery paths). Uses
 * `createRequire` so the runtime-specific specifier stays out of the bundler's
 * static graph. Returns null if the engine can't be loaded OR the open fails
 * (caller degrades), matching the adapters' existing best-effort contract.
 */
export function openDatabaseSyncNow(path: string, opts: OpenOptions = {}): DatabaseSyncLike | null {
  try {
    return openWithLoadedEngine(path, opts);
  } catch {
    return null;
  }
}

/**
 * Synchronous open that distinguishes "no engine" from "engine loaded, file
 * unusable". Module-load errors throw from `require`. Neither runtime validates
 * the file in the constructor, and `PRAGMA busy_timeout` does not either (it is
 * connection-level and touches no page). A corrupt / locked file is rejected by
 * the first PAGE-TOUCHING statement, which differs per path:
 *   • write path (`openDbForOwnStore`): `PRAGMA journal_mode` — inside the helper.
 *   • read path (`openDbForRead`): the helper RETURNS A HANDLE; the caller's
 *     first SELECT throws (`file is not a database`).
 * Either way the throw lands inside a scan loop's try, which rethrows only
 * `SessionStoreSqliteUnavailableError` and skips everything else — so
 * SQLITE_NOTADB stays "skippable store", never "runtime has no SQLite".
 */
export function openDatabaseSyncOrThrow(path: string, opts: OpenOptions = {}): DatabaseSyncLike {
  return openWithLoadedEngine(path, opts);
}
