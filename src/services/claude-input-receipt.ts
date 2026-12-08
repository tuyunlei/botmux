import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import type { PendingCliInput } from '../utils/pending-input-queue.js';
import { sameActiveClaudeDelivery, validActiveClaudeDeliveryId, type ActiveClaudeSteerInput,
  type ActiveClaudeSteerReceipt } from '../core/active-claude-steer.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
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

/** Claude Code stores a multiline terminal paste inside a single native frame.
 * Only remove that complete frame and still compare the entire submitted body. */
function matchesTerminalPaste(text: string, fingerprint: string): boolean {
  const frame = /^<pasted_content id="([0-9]+)">\r?\n([\s\S]*)\r?\n<\/pasted_content id="\1">(?![\s\S])/.exec(text);
  return frame !== null && fingerprintPromptText(frame[2]!) === fingerprint;
}

/** Only the owned transcript, from the physical write's byte cursor, may be
 * passed here. An enqueue is evidence against retry, never model consumption. */
export function observeClaudeInputReceipt(
  receipt: ClaudeInputReceipt,
  fingerprint: string,
  transport: 'terminal' | 'inbox',
  events: readonly TranscriptEvent[],
): ClaudeInputReceipt {
  if (receipt === 'consumed') return receipt;
  const matches = (text: string): boolean => fingerprintPromptText(text) === fingerprint
    || (transport === 'terminal' && matchesTerminalPaste(text, fingerprint));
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
    if (prompt && matches(prompt)) return 'consumed';
  }
  return receipt;
}

export interface ManagedClaudeSteerAttempt {
  attemptId: string;
  recallAttemptId?: string;
  item: Pick<PendingCliInput, 'turnId' | 'content' | 'dispatchAttempt'
    | 'durablePrimaryInbox' | 'structuredSourceTurnIds' | 'queuedActivationToken' | 'activeClaudeSteer'>;
  path: string;
  file: string;
  /** The first byte Claude could have written for this attempt. */
  startOffset: number;
  fingerprint: string;
  transport: 'terminal' | 'inbox';
  nativeSessionId: string;
  pid: number;
  processStart: string;
}

export function claudeSteerJournalDirectory(dataDir: string, appId: string, sessionId: string): string {
  if (!/^[\w-]{1,128}$/.test(appId) || !/^[\w-]{1,128}$/.test(sessionId)) {
    throw new Error('Invalid Claude steer journal identity');
  }
  return join(dataDir, 'turn-marks', `${appId}.${sessionId}.claude-steer`);
}

function attemptFile(directory: string, attempt: ManagedClaudeSteerAttempt): string {
  const key = createHash('sha256')
    .update(JSON.stringify([attempt.item.turnId, attempt.item.dispatchAttempt]))
    .digest('hex');
  return join(directory, key + '.json');
}

function validAttempt(value: unknown): value is ManagedClaudeSteerAttempt {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ManagedClaudeSteerAttempt>;
  return typeof record.attemptId === 'string' && /^[0-9a-f]{32}$/.test(record.attemptId)
    && (record.recallAttemptId === undefined || /^[0-9a-f]{32}$/.test(record.recallAttemptId))
    && typeof record.item?.turnId === 'string' && typeof record.item.content === 'string'
    && (record.item.dispatchAttempt === undefined || Number.isSafeInteger(record.item.dispatchAttempt))
    && typeof record.path === 'string' && isAbsolute(record.path)
    && typeof record.nativeSessionId === 'string' && basename(record.path) === record.nativeSessionId + '.jsonl'
    && typeof record.pid === 'number' && Number.isSafeInteger(record.pid) && record.pid > 0
    && typeof record.processStart === 'string' && record.processStart.length > 0
    && /^[\da-f-]{36}$/i.test(record.nativeSessionId)
    && typeof record.file === 'string' && /^\d+:\d+$/.test(record.file)
    && typeof record.startOffset === 'number' && Number.isSafeInteger(record.startOffset) && record.startOffset >= 0
    && typeof record.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(record.fingerprint)
    && (record.transport === 'terminal' || record.transport === 'inbox');
}

export function readClaudeSteerAttempts(directory: string): ManagedClaudeSteerAttempt[] {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error('Invalid Claude steer journal directory');
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (!/^[0-9a-f]{64}\.json$/.test(entry.name)) return [];
    if (!entry.isFile()) throw new Error('Invalid Claude steer journal record');
    const path = join(directory, entry.name);
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    if (!validAttempt(value) || attemptFile(directory, value) !== path) {
      throw new Error('Invalid Claude steer attempt');
    }
    return [value];
  });
}

/** Commit ownership before the irreversible key or socket write. Absent proof
 * of consumption, a successor may observe this attempt but never repeat it. */
export function persistClaudeSteerAttempt(directory: string, attempt: ManagedClaudeSteerAttempt): void {
  if (!validAttempt(attempt)) throw new Error('Invalid Claude steer attempt');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid Claude steer journal directory');
  const path = attemptFile(directory, attempt);
  withFileLockSync(path, () => {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('Claude steer attempt already exists');
    atomicWriteFileSync(path, JSON.stringify(attempt) + '\n', { mode: 0o600, durable: true, followTargetSymlink: false });
  }, { maxWaitMs: 0 });
}

export function finishClaudeSteerAttempt(directory: string, attempt: ManagedClaudeSteerAttempt): void {
  const path = attemptFile(directory, attempt);
  withFileLockSync(path, () => {
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    const current: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!validAttempt(current) || current.attemptId !== attempt.attemptId) return;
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
