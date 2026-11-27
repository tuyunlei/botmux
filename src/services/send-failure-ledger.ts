import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock, withFileLockSync } from '../utils/file-lock.js';
import { PROVIDER_TTL_MS } from '../workflows/shared/provider-reconciler.js';
import { TurnSendLedger, type TurnSendKind, type TurnSendLedgerKey } from './turn-send-ledger.js';

/**
 * Failed `botmux send` requests of one turn, so a message the agent could not
 * deliver does not vanish when the turn ends anyway.
 *
 * The CLI records a request that exited without delivering (provider rejected
 * it, or the outcome is unknown: timeout, connection reset). A later send of
 * the same turn to the same chat marks earlier failures there `superseded`:
 * the agent saw the error and moved on, and replaying the old request could
 * repeat what it already said differently. When the turn ends the session's
 * worker settles what is left: it retries an unknown/transient failure once
 * with the same request id (so provider deduplication returns the original
 * message if the first attempt landed) and hands every request that is still
 * undelivered back to the session as a notice.
 *
 * Records live beside the turn's send ledger in the session's own directory.
 * A sandboxed session can write there, so a record is a claim by the session,
 * never authority: the worker replays a request only for sessions that run
 * unsandboxed on the host (which could run the same command themselves).
 */

export type SendFailureRecoveryMode = 'retry' | 'notify' | 'off';

export function resolveSendFailureRecoveryMode(value: unknown): SendFailureRecoveryMode {
  return value === 'notify' || value === 'off' ? value : 'retry';
}

export type SendFailureState =
  | 'pending'
  | 'superseded'
  | 'retrying'
  | 'retried_delivered'
  | 'undelivered';

export interface SendFailureReplay {
  argv: string[];
  cwd: string;
  /** Body read from stdin by the first attempt (absent when none). */
  stdin?: string;
  /** The message the first attempt replied to, pinned for the retry. */
  replyMessageId?: string;
}

export interface SendFailureEntry {
  requestId: string;
  failedAtMs: number;
  /** `unknown`: transport failure or no verifiable answer, the message may or
   *  may not have landed. `rejected`: the provider or BotMux refused it. */
  outcome: 'unknown' | 'rejected';
  error: string;
  responseKind: TurnSendKind;
  chatId?: string;
  /** Start of the message text, for the notice. */
  preview: string;
  /** Absent when the request cannot be run again (body too large). */
  replay?: SendFailureReplay;
  state: SendFailureState;
  supersededBy?: string;
  /** Why the worker did not retry, or what the retry returned. */
  settlement?: {
    atMs: number;
    retried: boolean;
    reason?: string;
    outcome?: 'delivered' | 'rejected' | 'unknown';
    messageId?: string;
    error?: string;
  };
}

export interface SendFailureFile {
  version: 1;
  larkAppId: string;
  sessionId: string;
  turnId: string;
  entries: SendFailureEntry[];
}

const MAX_ENTRIES_PER_TURN = 20;
const MAX_ERROR_CHARS = 1_000;
const MAX_PREVIEW_CHARS = 600;
/** Larger bodies are recorded for the notice but not replayed. */
export const MAX_REPLAY_STDIN_BYTES = 256 * 1024;
const MAX_REPLAY_ARGV_BYTES = 64 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Provider uuid deduplication lasts an hour; never retry close to its end. */
export const SEND_FAILURE_RETRY_WINDOW_MS = PROVIDER_TTL_MS['feishu-im'] - 10 * 60_000;
const FILE_RE = /^\.send-failures-[a-f0-9]{32}\.json$/;

export function sendFailurePath(dataDir: string, key: TurnSendLedgerKey): string {
  const ledger = new TurnSendLedger(dataDir);
  return join(ledger.sessionDirectory(key.sessionId), `.send-failures-${ledger.id(key)}.json`);
}

function ensureDirectory(dataDir: string, sessionId: string): void {
  const ledger = new TurnSendLedger(dataDir);
  const directory = ledger.sessionDirectory(sessionId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const dir of [ledger.directory, directory]) {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Unsafe send failure directory');
  }
}

function validEntry(value: unknown): value is SendFailureEntry {
  const entry = value as SendFailureEntry | null;
  return !!entry && typeof entry.requestId === 'string' && Number.isFinite(entry.failedAtMs)
    && (entry.outcome === 'unknown' || entry.outcome === 'rejected')
    && typeof entry.error === 'string' && typeof entry.preview === 'string'
    && ['pending', 'superseded', 'retrying', 'retried_delivered', 'undelivered'].includes(entry.state)
    && (entry.replay === undefined || (Array.isArray(entry.replay.argv)
      && entry.replay.argv.every(arg => typeof arg === 'string') && typeof entry.replay.cwd === 'string'
      && (entry.replay.stdin === undefined || typeof entry.replay.stdin === 'string')));
}

export function readSendFailures(dataDir: string, key: TurnSendLedgerKey): SendFailureFile | undefined {
  const path = sendFailurePath(dataDir, key);
  if (!existsSync(path)) return undefined;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe send failure record');
  const raw = JSON.parse(readFileSync(path, 'utf8')) as SendFailureFile;
  if (raw?.version !== 1 || raw.larkAppId !== key.larkAppId || raw.sessionId !== key.sessionId
    || raw.turnId !== key.turnId || !Array.isArray(raw.entries)) return undefined;
  return { ...raw, entries: raw.entries.filter(validEntry) };
}

function writeFile(dataDir: string, key: TurnSendLedgerKey, file: SendFailureFile): void {
  atomicWriteFileSync(sendFailurePath(dataDir, key), JSON.stringify(file), {
    mode: 0o600, durable: true, followTargetSymlink: false,
  });
}

function emptyFile(key: TurnSendLedgerKey): SendFailureFile {
  return { version: 1, larkAppId: key.larkAppId, sessionId: key.sessionId, turnId: key.turnId, entries: [] };
}

export interface SendFailureInput {
  requestId: string;
  outcome: 'unknown' | 'rejected';
  error: string;
  responseKind: TurnSendKind;
  chatId?: string;
  content: string;
  replay: SendFailureReplay;
}

/** Bounded copy of what the CLI knows about a failed request. */
export function sendFailureEntry(input: SendFailureInput, nowMs = Date.now()): SendFailureEntry {
  const stdinBytes = input.replay.stdin === undefined ? 0 : Buffer.byteLength(input.replay.stdin, 'utf8');
  const argvBytes = Buffer.byteLength(JSON.stringify(input.replay.argv), 'utf8');
  const replayable = stdinBytes <= MAX_REPLAY_STDIN_BYTES && argvBytes <= MAX_REPLAY_ARGV_BYTES;
  return {
    requestId: input.requestId,
    failedAtMs: nowMs,
    outcome: input.outcome,
    error: input.error.slice(0, MAX_ERROR_CHARS),
    responseKind: input.responseKind,
    ...(input.chatId ? { chatId: input.chatId } : {}),
    preview: input.content.trim().slice(0, MAX_PREVIEW_CHARS),
    ...(replayable ? { replay: input.replay } : {}),
    state: 'pending',
  };
}

/** CLI side, synchronous so it can run in a process `exit` handler. */
export function recordSendFailure(dataDir: string, key: TurnSendLedgerKey, entry: SendFailureEntry): void {
  ensureDirectory(dataDir, key.sessionId);
  const path = sendFailurePath(dataDir, key);
  withFileLockSync(path, () => {
    const file = readSendFailures(dataDir, key) ?? emptyFile(key);
    const prior = file.entries.findIndex(item => item.requestId === entry.requestId);
    if (prior >= 0) {
      // The same request failed again (the agent re-ran it with the same id).
      // Keep its first failure time: the retry window counts from there.
      file.entries[prior] = { ...entry, failedAtMs: file.entries[prior]!.failedAtMs };
    } else {
      file.entries.push(entry);
      if (file.entries.length > MAX_ENTRIES_PER_TURN) file.entries = file.entries.slice(-MAX_ENTRIES_PER_TURN);
    }
    writeFile(dataDir, key, file);
  });
}

/** CLI side: a send of this turn was delivered. Earlier pending failures to
 * the same chat are superseded; nothing happens when the turn has none. */
export function noteSendDelivered(
  dataDir: string,
  key: TurnSendLedgerKey,
  delivered: { requestId: string; chatId?: string },
): void {
  const path = sendFailurePath(dataDir, key);
  if (!existsSync(path)) return;
  withFileLockSync(path, () => {
    const file = readSendFailures(dataDir, key);
    if (!file) return;
    let changed = false;
    for (const entry of file.entries) {
      if (entry.requestId === delivered.requestId) {
        if (entry.state === 'pending') { entry.state = 'retried_delivered'; changed = true; }
        continue;
      }
      if (entry.state !== 'pending' || entry.chatId !== delivered.chatId) continue;
      entry.state = 'superseded';
      entry.supersededBy = delivered.requestId;
      changed = true;
    }
    if (changed) writeFile(dataDir, key, file);
  });
}

export type SendFailurePlan =
  | { action: 'retry' }
  | { action: 'notify'; reason: 'rejected' | 'not_replayable' | 'host_retry_unavailable' | 'retry_disabled' | 'retry_window_expired' };

export function planSendFailureSettlement(
  entry: SendFailureEntry,
  context: { mode: SendFailureRecoveryMode; hostRetryAllowed: boolean; nowMs: number },
): SendFailurePlan {
  if (entry.outcome === 'rejected') return { action: 'notify', reason: 'rejected' };
  if (!entry.replay) return { action: 'notify', reason: 'not_replayable' };
  if (context.mode !== 'retry') return { action: 'notify', reason: 'retry_disabled' };
  if (!context.hostRetryAllowed) return { action: 'notify', reason: 'host_retry_unavailable' };
  const age = context.nowMs - entry.failedAtMs;
  if (age < 0 || age >= SEND_FAILURE_RETRY_WINDOW_MS) return { action: 'notify', reason: 'retry_window_expired' };
  return { action: 'retry' };
}

export interface SendFailureRetryResult {
  outcome: 'delivered' | 'rejected' | 'unknown';
  messageId?: string;
  error?: string;
}

export interface SettleSendFailuresOptions {
  dataDir: string;
  key: TurnSendLedgerKey;
  mode: SendFailureRecoveryMode;
  hostRetryAllowed: boolean;
  retry: (entry: SendFailureEntry) => Promise<SendFailureRetryResult>;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Worker side, once per ended turn. Returns the requests that are still
 * undelivered, for the notice. Pending entries are claimed under the lock and
 * retried outside it, because the retry is itself a `botmux send` that may
 * touch this file. A claimed entry is never retried twice.
 */
export async function settleSendFailures(options: SettleSendFailuresOptions): Promise<SendFailureEntry[]> {
  const { dataDir, key } = options;
  const now = options.now ?? Date.now;
  const path = sendFailurePath(dataDir, key);
  if (options.mode === 'off' || !existsSync(path)) return [];
  const claimed = await withFileLock(path, async () => {
    const file = readSendFailures(dataDir, key);
    if (!file) return [];
    const pending = file.entries.filter(entry => entry.state === 'pending');
    for (const entry of pending) entry.state = 'retrying';
    if (pending.length) writeFile(dataDir, key, file);
    return pending.map(entry => ({ ...entry }));
  });
  if (!claimed.length) return [];
  const results = new Map<string, SendFailureEntry>();
  for (const entry of claimed) {
    const plan = planSendFailureSettlement(entry, { mode: options.mode, hostRetryAllowed: options.hostRetryAllowed, nowMs: now() });
    if (plan.action === 'notify') {
      options.log?.(`[send-failure] not retried request=${entry.requestId} reason=${plan.reason}`);
      results.set(entry.requestId, { ...entry, state: 'undelivered',
        settlement: { atMs: now(), retried: false, reason: plan.reason } });
      continue;
    }
    let result: SendFailureRetryResult;
    try { result = await options.retry(entry); }
    catch (error) { result = { outcome: 'unknown', error: error instanceof Error ? error.message : String(error) }; }
    options.log?.(`[send-failure] retried request=${entry.requestId} outcome=${result.outcome}`
      + (result.messageId ? ` message=${result.messageId}` : ''));
    results.set(entry.requestId, {
      ...entry,
      state: result.outcome === 'delivered' ? 'retried_delivered' : 'undelivered',
      settlement: { atMs: now(), retried: true, outcome: result.outcome,
        ...(result.messageId ? { messageId: result.messageId } : {}),
        ...(result.error ? { error: result.error.slice(0, MAX_ERROR_CHARS) } : {}) },
    });
  }
  await withFileLock(path, async () => {
    const file = readSendFailures(dataDir, key) ?? emptyFile(key);
    file.entries = file.entries.map(entry => results.get(entry.requestId) ?? entry);
    writeFile(dataDir, key, file);
  });
  return [...results.values()].filter(entry => entry.state === 'undelivered');
}

/** Remove this session's failure records older than the retention horizon. */
export function pruneSendFailures(dataDir: string, sessionId: string, nowMs = Date.now()): number {
  const directory = new TurnSendLedger(dataDir).sessionDirectory(sessionId);
  if (!existsSync(directory)) return 0;
  let removed = 0;
  for (const name of readdirSync(directory)) {
    if (!FILE_RE.test(name)) continue;
    const path = join(directory, name);
    try {
      if (nowMs - statSync(path).mtimeMs > RETENTION_MS) { rmSync(path, { force: true }); removed++; }
    } catch { /* a concurrent prune or write; the next one retries */ }
  }
  return removed;
}

/** What the notice tells the session about one undelivered request. Content
 * comes from the session itself and is passed back as untrusted event data. */
export interface UndeliveredSendNotice {
  requestId: string;
  failedAt: string;
  responseKind: TurnSendKind;
  chatId?: string;
  preview: string;
  error: string;
  retried: boolean;
  retryOutcome?: 'rejected' | 'unknown';
  retryError?: string;
  notRetriedReason?: string;
}

export function undeliveredSendNotice(entry: SendFailureEntry): UndeliveredSendNotice {
  const settlement = entry.settlement;
  return {
    requestId: entry.requestId,
    failedAt: new Date(entry.failedAtMs).toISOString(),
    responseKind: entry.responseKind,
    ...(entry.chatId ? { chatId: entry.chatId } : {}),
    preview: entry.preview,
    error: entry.error,
    retried: !!settlement?.retried,
    ...(settlement?.retried && settlement.outcome && settlement.outcome !== 'delivered'
      ? { retryOutcome: settlement.outcome } : {}),
    ...(settlement?.error ? { retryError: settlement.error } : {}),
    ...(!settlement?.retried && settlement?.reason ? { notRetriedReason: settlement.reason } : {}),
  };
}
