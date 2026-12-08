import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import type { PendingCliInput } from '../utils/pending-input-queue.js';
import { sameActiveClaudeDelivery, validActiveClaudeDeliveryId, type ActiveClaudeSteerInput,
  type ActiveClaudeSteerReceipt } from '../core/active-claude-steer.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { pidNotProvablyGone } from '../utils/process-alive.js';
import { readAttestedProcessStartIdentity, readLinuxBootIdentity } from '../utils/process-identity.js';
import { scanJsonlFromOffset } from './jsonl-cursor.js';
import {
  extractClaudeInboxPrompt,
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
  for (const event of events) {
    if (event.isSidechain) continue;
    if (event.type === 'queue-operation' && event.operation === 'enqueue') {
      if (typeof event.content === 'string' && fingerprintPromptText(event.content) === fingerprint) {
        receipt = 'held';
      }
      continue;
    }
    const prompt = transport === 'inbox' ? extractClaudeInboxPrompt(event)
      : isMeaningfulUserEvent(event) || isMeaningfulQueuedCommand(event) || isMidTurnAbsorbedQueuedCommand(event)
        ? extractTurnStartText(event)
        : undefined;
    if (prompt && fingerprintPromptText(prompt) === fingerprint) {
      onConsumed?.(event);
      return 'consumed';
    }
  }
  return receipt;
}

export interface ManagedClaudeSteerAttempt {
  attemptId: string;
  item: Pick<PendingCliInput, 'turnId' | 'content' | 'dispatchAttempt'
    | 'durablePrimaryInbox' | 'structuredSourceTurnIds' | 'queuedActivationToken' | 'activeClaudeSteer'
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
  return join(directory, claudeSteerAttemptKey(attempt.item) + '.json');
}

function validAttempt(value: unknown): value is ManagedClaudeSteerAttempt {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ManagedClaudeSteerAttempt>;
  return typeof record.attemptId === 'string' && /^[0-9a-f]{32}$/.test(record.attemptId)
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

type ActiveDeliveryBinding = Omit<ActiveClaudeSteerInput, 'content' | 'reconcileOnly'>;
type ActiveDeliveryRecord = { binding: ActiveDeliveryBinding; receipt: ActiveClaudeSteerReceipt };

function activeDeliveryReceiptPath(directory: string, id: string): string {
  if (!validActiveClaudeDeliveryId(id)) throw new Error('Invalid Claude active delivery ID');
  return join(directory, `receipt-${id}.json`);
}

export function readActiveClaudeDelivery(directory: string, id: string): ActiveDeliveryRecord | undefined {
  const path = activeDeliveryReceiptPath(directory, id);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Invalid Claude active delivery receipt');
  const record = JSON.parse(readFileSync(path, 'utf8')) as ActiveDeliveryRecord;
  if (record.binding?.deliveryId !== id || record.receipt?.deliveryId !== id
    || typeof record.receipt.actualTurnId !== 'string' || typeof record.receipt.nativeSessionId !== 'string') {
    throw new Error('Invalid Claude active delivery receipt');
  }
  return record;
}

export function recordActiveClaudeDelivery(directory: string, binding: ActiveDeliveryBinding, receipt: ActiveClaudeSteerReceipt): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = activeDeliveryReceiptPath(directory, binding.deliveryId);
  withFileLockSync(path, () => {
    const existing = readActiveClaudeDelivery(directory, binding.deliveryId);
    if (existing) {
      if (!sameActiveClaudeDelivery(existing.binding, binding)) throw new Error('Conflicting Claude active delivery');
      return;
    }
    atomicWriteFileSync(path, JSON.stringify({ binding, receipt }) + '\n', { mode: 0o600, durable: true, followTargetSymlink: false });
  }, { maxWaitMs: 0 });
}
