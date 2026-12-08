import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import type { PendingCliInput } from '../utils/pending-input-queue.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { pidNotProvablyGone } from '../utils/process-alive.js';
import { readAttestedProcessStartIdentity, readLinuxBootIdentity } from '../utils/process-identity.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';
import {
  extractClaudeInboxPrompt,
  extractClaudeTerminalPasteBody,
  extractTurnStartText,
  fingerprintPromptText,
  isMeaningfulQueuedCommand,
  isMeaningfulUserEvent,
  isMidTurnAbsorbedQueuedCommand,
  type TranscriptEvent,
} from './claude-transcript.js';

export type ClaudeInputReceipt = 'unseen' | 'held' | 'consumed';

/** Only the owned transcript, from the physical write's byte cursor, may be
 * passed here. An enqueue is evidence against retry, never model consumption. */
export function observeClaudeInputReceipt(
  receipt: ClaudeInputReceipt,
  fingerprint: string,
  transport: 'terminal' | 'inbox',
  events: readonly TranscriptEvent[],
  onConsumed?: (event: TranscriptEvent) => void,
): ClaudeInputReceipt {
  if (receipt === 'consumed') return receipt;
  const matches = (text: string): boolean => {
    if (fingerprintPromptText(text) === fingerprint) return true;
    const body = transport === 'terminal' ? extractClaudeTerminalPasteBody(text) : undefined;
    return body !== undefined && fingerprintPromptText(body) === fingerprint;
  };
  for (const event of events) {
    if (event.isSidechain) continue;
    if (event.type === 'queue-operation' && event.operation === 'enqueue') {
      if (typeof event.content === 'string' && matches(event.content)) {
        receipt = 'held';
      }
      continue;
    }
    const prompt = transport === 'inbox' ? extractClaudeInboxPrompt(event)
      : isMeaningfulUserEvent(event) || isMeaningfulQueuedCommand(event) || isMidTurnAbsorbedQueuedCommand(event)
        ? extractTurnStartText(event)
        : undefined;
    if (prompt && matches(prompt)) {
      onConsumed?.(event);
      return 'consumed';
    }
  }
  return receipt;
}

/** The native rename record has no timestamp. Restrict command evidence to
 * complete records appended to this session's owned file after the raw write
 * was armed. User records for other commands carry their full command args. */
export function claudeRawCommandFingerprint(text: string): string {
  const command = /^(\/[\w:.-]+)(?:[ \t]+(.*))?$/.exec(text.trim());
  return command ? createHash('sha256').update(JSON.stringify([command[1], command[2] ?? ''])).digest('hex') : '';
}

export function claudeRawCommandWasRecorded(
  path: string, file: string, offset: number, fingerprint: string,
): boolean {
  if (!/^[0-9a-f]{64}$/.test(fingerprint) || !Number.isSafeInteger(offset) || offset < 0) return false;
  const stamp = statSync(path, { throwIfNoEntry: false });
  if (!stamp?.isFile() || stamp.size < offset || `${stamp.dev}:${stamp.ino}` !== file) return false;
  const nativeId = basename(path, '.jsonl');
  let matched = false;
  const scanned = scanJsonlFromOffset(path, offset, {
    expectedStat: stamp, endOffset: stamp.size,
    onLine: line => {
      let row: TranscriptEvent & { customTitle?: string };
      try { row = JSON.parse(line); } catch { return; }
      if (!row || row.sessionId !== nativeId || row.isSidechain) return;
      if (row.type === 'custom-title' && typeof row.customTitle === 'string') {
        matched ||= claudeRawCommandFingerprint('/rename ' + row.customTitle) === fingerprint;
      } else if (row.type === 'user') {
        const text = extractTurnStartText(row);
        const command = /^<command-name>(\/[\w:.-]+)<\/command-name>\s*(?:<command-message>[^<]*<\/command-message>\s*)?(?:<command-args>([^<]*)<\/command-args>)?\s*$/.exec(text ?? '');
        if (command) matched ||= claudeRawCommandFingerprint(command[1] + ' ' + (command[2] ?? '')) === fingerprint;
      }
    },
  });
  return !!scanned && matched;
}

export interface ManagedClaudeSteerAttempt {
  attemptId: string;
  recallAttemptId?: string;
  /** Keep a replay on its original journal file if withdrawal changes the batch head. */
  journalKey?: string;
  item: Pick<PendingCliInput, 'turnId' | 'content' | 'dispatchAttempt'
    | 'durablePrimaryInbox' | 'structuredSourceTurnIds' | 'queuedActivationToken' | 'mergedInputs'
    | 'chatPrompt' | 'replyTurnId' | 'queueAfterActiveTurn' | 'foreignBotInput' | 'trustedCaller' | 'trustedController'
    | 'turnCallerOpenId' | 'scheduledRun' | 'vcMeetingImTurnOrigin' | 'taskContinuation' | 'linkRefMode'>;
  path: string;
  file: string;
  /** The first byte Claude could have written for this attempt. */
  startOffset: number;
  fingerprint: string;
  transport: 'terminal' | 'inbox';
  nativeSessionId: string;
  pid: number;
  processStart: string;
  durableProcessIdentity?: string;
  armedAt?: number;
  replayReady?: true;
  accountCopyPending?: true;
  nativeReceipt?: {
    nativeSessionId?: string;
    nativeTurnId?: string;
    hostTurnId?: string;
    hostDispatchAttempt?: number;
  };
}

export function claudeSteerProcessIdentity(pid: number): string | undefined {
  const identity = readAttestedProcessStartIdentity(pid);
  if (!identity) return;
  if (process.platform !== 'linux') return identity;
  const boot = readLinuxBootIdentity();
  return boot ? boot + ':' + identity : undefined;
}

export function claudeSteerProcessGone(attempt: ManagedClaudeSteerAttempt): boolean {
  if (!pidNotProvablyGone(attempt.pid)) return true;
  if (!attempt.durableProcessIdentity) return false;
  const identity = claudeSteerProcessIdentity(attempt.pid);
  return identity !== undefined && identity !== attempt.durableProcessIdentity;
}

/** An absence proof must cover the complete, unmodified file window. The
 * normal live transcript reader deliberately skips malformed records. */
export function inspectRetiredClaudeSteer(attempt: ManagedClaudeSteerAttempt,
  onConsumed?: (event: TranscriptEvent) => void,
): 'unconsumed' | 'consumed' | 'unknown' {
  if (attempt.accountCopyPending) return 'unknown';
  try {
    const stamp = statSync(attempt.path);
    if (stamp.size < attempt.startOffset || `${stamp.dev}:${stamp.ino}` !== attempt.file) return 'unknown';
    let receipt: ClaudeInputReceipt = 'unseen';
    let consumedEvent: TranscriptEvent | undefined;
    const scan = scanJsonlFromOffset(attempt.path, attempt.startOffset, {
      expectedStat: stamp, endOffset: stamp.size,
      onLine: line => {
        if (!line.trim()) return;
        const event = JSON.parse(line) as TranscriptEvent;
        if (!event || typeof event.type !== 'string') throw new Error('Invalid Claude transcript row');
        receipt = observeClaudeInputReceipt(receipt, attempt.fingerprint, attempt.transport, [event],
          matched => { consumedEvent = matched; });
      },
    });
    if (!scan || scan.pendingTail || scan.newOffset !== stamp.size) return 'unknown';
    if (!consumedEvent) return 'unconsumed';
    onConsumed?.(consumedEvent);
    return 'consumed';
  } catch {
    return 'unknown';
  }
}

export function claudeSteerJournalDirectory(dataDir: string, appId: string, sessionId: string): string {
  if (!/^[\w-]{1,128}$/.test(appId) || !/^[\w-]{1,128}$/.test(sessionId)) {
    throw new Error('Invalid Claude steer journal identity');
  }
  return join(dataDir, 'turn-marks', `${appId}.${sessionId}.claude-steer`);
}

export function claudeSteerAttemptKey(item: Pick<PendingCliInput, 'turnId' | 'dispatchAttempt'>): string {
  return createHash('sha256')
    .update(JSON.stringify([item.turnId, item.dispatchAttempt]))
    .digest('hex');
}

function attemptFile(directory: string, attempt: ManagedClaudeSteerAttempt): string {
  return join(directory, (attempt.journalKey ?? claudeSteerAttemptKey(attempt.item)) + '.json');
}

function validAttempt(value: unknown): value is ManagedClaudeSteerAttempt {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ManagedClaudeSteerAttempt>;
  return typeof record.attemptId === 'string' && /^[0-9a-f]{32}$/.test(record.attemptId)
    && (record.journalKey === undefined || /^[a-f0-9]{64}$/.test(record.journalKey))
    && (record.recallAttemptId === undefined || /^[0-9a-f]{32}$/.test(record.recallAttemptId))
    && typeof record.item?.turnId === 'string' && typeof record.item.content === 'string'
    && (record.item.dispatchAttempt === undefined || Number.isSafeInteger(record.item.dispatchAttempt))
    && typeof record.path === 'string' && isAbsolute(record.path)
    && typeof record.nativeSessionId === 'string' && basename(record.path) === record.nativeSessionId + '.jsonl'
    && typeof record.pid === 'number' && Number.isSafeInteger(record.pid) && record.pid > 0
    && typeof record.processStart === 'string' && record.processStart.length > 0
    && (record.durableProcessIdentity === undefined || typeof record.durableProcessIdentity === 'string')
    && (record.armedAt === undefined || Number.isSafeInteger(record.armedAt))
    && (record.replayReady === undefined || record.replayReady === true)
    && (record.accountCopyPending === undefined || record.accountCopyPending === true)
    && (record.nativeReceipt === undefined || (record.nativeReceipt !== null && typeof record.nativeReceipt === 'object'
      && (record.nativeReceipt.nativeSessionId === undefined || typeof record.nativeReceipt.nativeSessionId === 'string')
      && (record.nativeReceipt.nativeTurnId === undefined || typeof record.nativeReceipt.nativeTurnId === 'string')
      && (record.nativeReceipt.hostTurnId === undefined || typeof record.nativeReceipt.hostTurnId === 'string')
      && (record.nativeReceipt.hostDispatchAttempt === undefined || Number.isSafeInteger(record.nativeReceipt.hostDispatchAttempt))))
    && /^[\da-f-]{36}$/i.test(record.nativeSessionId)
    && typeof record.file === 'string' && /^\d+:\d+$/.test(record.file)
    && typeof record.startOffset === 'number' && Number.isSafeInteger(record.startOffset) && record.startOffset >= 0
    && typeof record.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(record.fingerprint)
    && (record.transport === 'terminal' || record.transport === 'inbox');
}

export function readClaudeSteerAttempts(directory: string, invalidRecord?: (key: string) => void): ManagedClaudeSteerAttempt[] {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error('Invalid Claude steer journal directory');
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (!/^[0-9a-f]{64}\.json$/.test(entry.name)) return [];
    const path = join(directory, entry.name);
    try {
      if (!entry.isFile()) throw new Error('Invalid Claude steer journal record');
      const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (!validAttempt(value) || attemptFile(directory, value) !== path) throw new Error('Invalid Claude steer attempt');
      return [value];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') invalidRecord?.(entry.name.slice(0, -5));
      return [];
    }
  });
}

/** Commit ownership before the irreversible key or socket write. Absent proof
 * of consumption, a successor may observe this attempt but never repeat it. */
export function persistClaudeSteerAttempt(directory: string, attempt: ManagedClaudeSteerAttempt,
  previous?: ManagedClaudeSteerAttempt): void {
  if (!validAttempt(attempt)) throw new Error('Invalid Claude steer attempt');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid Claude steer journal directory');
  const path = attemptFile(directory, attempt);
  withFileLockSync(path, () => {
    if (lstatSync(path, { throwIfNoEntry: false })) {
      const current: unknown = previous && JSON.parse(readFileSync(path, 'utf8'));
      if (!previous || !validAttempt(current) || current.attemptId !== previous.attemptId
        || current.replayReady !== previous.replayReady || current.accountCopyPending !== previous.accountCopyPending
        || Boolean(current.nativeReceipt) !== Boolean(previous.nativeReceipt)) {
        throw new Error('Claude steer attempt already exists or changed');
      }
    } else if (previous) throw new Error('Claude steer attempt disappeared');
    atomicWriteFileSync(path, JSON.stringify(attempt) + '\n', { mode: 0o600, durable: true, followTargetSymlink: false });
  }, { maxWaitMs: 0 });
}

export function finishClaudeSteerAttempt(directory: string, attempt: ManagedClaudeSteerAttempt): void {
  const path = attemptFile(directory, attempt);
  withFileLockSync(path, () => {
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    const current: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!validAttempt(current) || current.attemptId !== attempt.attemptId
      || current.replayReady !== attempt.replayReady || current.accountCopyPending !== attempt.accountCopyPending
      || Boolean(current.nativeReceipt) !== Boolean(attempt.nativeReceipt)) return;
    unlinkSync(path);
  }, { maxWaitMs: 0 });
}
