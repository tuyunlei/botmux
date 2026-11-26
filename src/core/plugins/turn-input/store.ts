import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../../../services/sqlite-compat.js';

/** Per-app SQLite store for turn input: the frozen result of each turn
 * attempt (so retries and replacements receive identical input) and the
 * segments the daemon recorded when it built the turn. Rows expire after
 * RETENTION_MS. */
export interface TurnHookIdentity {
  appId: string;
  sessionId: string;
  turnId: string;
  dispatchAttempt?: number;
}

export function validTurnHookIdentity(turn: TurnHookIdentity): boolean {
  return [turn.appId, turn.sessionId, turn.turnId].every(id =>
    typeof id === 'string' && id.length > 0 && id.length <= 256)
    && (turn.dispatchAttempt === undefined
      || (Number.isSafeInteger(turn.dispatchAttempt) && turn.dispatchAttempt >= 0));
}

const snapshots = new Map<string, DatabaseSyncLike>();
function snapshotPath(dataDir: string, appId: string): string {
  return join(dataDir, 'turn-plugin-snapshots', `${createHash('sha256').update(appId).digest('hex')}.sqlite`);
}

export function hasAppTurnHookSnapshots(dataDir: string, appId: string): boolean {
  return existsSync(snapshotPath(dataDir, appId));
}

function database(dataDir: string, appId: string, create: boolean): DatabaseSyncLike | undefined {
  const directory = join(dataDir, 'turn-plugin-snapshots');
  const path = snapshotPath(dataDir, appId);
  const existing = snapshots.get(path);
  if (existing) return existing;
  if (!create && !existsSync(path)) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(directory).isSymbolicLink() || (existsSync(path) && lstatSync(path).isSymbolicLink())) {
    throw new Error('unsafe_turn_plugin_snapshot_path');
  }
  closeSync(openSync(path, 'a', 0o600));
  const db = openDatabaseSyncOrThrow(path);
  try {
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS turn_snapshots (
        app TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL, attempt INTEGER NOT NULL,
        hook TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app,session,turn,attempt,hook)
      );
      CREATE TABLE IF NOT EXISTS turn_segments (
        app TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL, message TEXT NOT NULL,
        PRIMARY KEY(app,session,turn)
      );
      CREATE TABLE IF NOT EXISTS row_times (
        app TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL, created INTEGER NOT NULL,
        PRIMARY KEY(app,session,turn)
      );
      CREATE INDEX IF NOT EXISTS row_times_created ON row_times(created);`);
    // Rows written before retention existed start their clock now.
    db.prepare(`INSERT OR IGNORE INTO row_times SELECT DISTINCT app,session,turn,? FROM turn_snapshots`).run(Date.now());
    chmodSync(path, 0o600);
    snapshots.set(path, db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type Hook = 'input';
const key = (turn: TurnHookIdentity, hook: Hook) =>
  [turn.appId, turn.sessionId, turn.turnId, turn.dispatchAttempt ?? -1, hook];

export const RETENTION_MS = 7 * 86_400_000;
let lastPrune = 0;

function touch(db: DatabaseSyncLike, turn: TurnHookIdentity, now: number): void {
  db.prepare('INSERT OR IGNORE INTO row_times VALUES(?,?,?,?)').run(turn.appId, turn.sessionId, turn.turnId, now);
  if (now - lastPrune < 3_600_000) return;
  lastPrune = now;
  pruneTurnInput(db, now);
}

function pruneTurnInput(db: DatabaseSyncLike, now: number): void {
  const cutoff = now - RETENTION_MS;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of ['turn_snapshots', 'turn_segments']) {
      db.prepare(`DELETE FROM ${table} WHERE EXISTS (SELECT 1 FROM row_times r WHERE r.app=${table}.app
        AND r.session=${table}.session AND r.turn=${table}.turn AND r.created<?)`).run(cutoff);
    }
    db.prepare('DELETE FROM row_times WHERE created<?').run(cutoff);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function readTurnHook(dataDir: string, turn: TurnHookIdentity, hook: Hook): string | undefined {
  if (!validTurnHookIdentity(turn)) return;
  const db = database(dataDir, turn.appId, false);
  return (db?.prepare('SELECT value FROM turn_snapshots WHERE app=? AND session=? AND turn=? AND attempt=? AND hook=?')
    .get(...key(turn, hook)) as { value: string } | undefined)?.value;
}

export function freezeTurnHook(dataDir: string, turn: TurnHookIdentity, hook: Hook, value: string, now = Date.now()): string {
  if (!validTurnHookIdentity(turn)) throw new Error('invalid_turn_plugin_identity');
  const db = database(dataDir, turn.appId, true)!;
  const result = db.prepare('INSERT OR IGNORE INTO turn_snapshots VALUES(?,?,?,?,?,?)').run(...key(turn, hook), value);
  touch(db, turn, now);
  return result.changes ? value : readTurnHook(dataDir, turn, hook)!;
}

/** The speaker's message exactly as the built turn carries it inline. A
 * rebuilt turn replaces the record; the frozen result keeps the text it was
 * computed for, and a replacement that no longer matches stays inline. */
export function recordTurnMessage(dataDir: string, turn: Omit<TurnHookIdentity, 'dispatchAttempt'>, message: string, now = Date.now()): void {
  if (!validTurnHookIdentity(turn) || !message) return;
  const db = database(dataDir, turn.appId, true)!;
  db.prepare('INSERT OR REPLACE INTO turn_segments VALUES(?,?,?,?)').run(turn.appId, turn.sessionId, turn.turnId, message);
  touch(db, turn, now);
}

export function readTurnMessage(dataDir: string, turn: Omit<TurnHookIdentity, 'dispatchAttempt'>): string | undefined {
  if (!validTurnHookIdentity(turn)) return;
  const db = database(dataDir, turn.appId, false);
  return (db?.prepare('SELECT message FROM turn_segments WHERE app=? AND session=? AND turn=?')
    .get(turn.appId, turn.sessionId, turn.turnId) as { message: string } | undefined)?.message;
}

export const __testOnly_pruneTurnInput = (dataDir: string, appId: string, now: number): void => {
  const db = database(dataDir, appId, false);
  if (db) pruneTurnInput(db, now);
};
