import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { DaemonToWorker, WorkerToDaemon } from '../types.js';

export interface ActiveClaudeSteerScope {
  appId: string;
  sessionId: string;
  chatId: string;
  threadId?: string;
}

export interface ActiveClaudeSteerSource extends ActiveClaudeSteerScope {
  turnId: string;
  attempt?: number;
  sourceMessageId?: string;
}

export interface ActiveClaudeSteerInput extends ActiveClaudeSteerScope {
  expectedTurnId: string;
  expectedAttempt?: number;
  sourceTurnId: string;
  sourceMessageId?: string;
  deliveryId: string;
  content: string;
  reconcileOnly?: true;
}

export type ActiveClaudeSteerRoute = 'pending' | 'active' | 'ended' | 'cancelled' | 'withdrawn' | 'closed';
export type ActiveClaudeSteerStatus = 'accepted' | 'consumed' | 'not-active' | 'rejected';
export type ActiveClaudeSteerRefusal = 'not-active' | 'withdrawn' | 'closed' | 'cancelled' | 'source-unverified' | 'delivery-conflict';

export interface ActiveClaudeSteerReceipt {
  deliveryId: string;
  expectedTurnId: string;
  expectedAttempt?: number;
  actualTurnId: string;
  actualAttempt?: number;
  nativeSessionId: string;
  nativeAnchor?: string;
}

export type ActiveClaudeSteerResult =
  | { status: 'accepted' }
  | { status: 'consumed'; receipt: ActiveClaudeSteerReceipt }
  | { status: 'not-active' | 'rejected'; reason: ActiveClaudeSteerRefusal };

export function validActiveClaudeDeliveryId(id: string): boolean {
  return /^[a-f0-9]{64}$/.test(id);
}

export function activeClaudeSteerTurnId(deliveryId: string): string {
  return `trg_recall_${deliveryId}`;
}

export function sameActiveClaudeDelivery(a: Omit<ActiveClaudeSteerInput, 'content'>, b: Omit<ActiveClaudeSteerInput, 'content'>): boolean {
  return a.deliveryId === b.deliveryId && a.appId === b.appId && a.sessionId === b.sessionId
    && a.chatId === b.chatId && a.threadId === b.threadId && a.expectedTurnId === b.expectedTurnId
    && a.expectedAttempt === b.expectedAttempt && a.sourceTurnId === b.sourceTurnId
    && a.sourceMessageId === b.sourceMessageId;
}

export function activeClaudeSteerRefusal(reason: ActiveClaudeSteerRefusal): ActiveClaudeSteerResult {
  return { status: reason === 'not-active' ? 'not-active' : 'rejected', reason };
}

export type ActiveClaudeSteerRequest =
  | { op: 'route'; source: ActiveClaudeSteerSource }
  | { op: 'append'; input: ActiveClaudeSteerInput };
type SteerReply = Extract<WorkerToDaemon, { type: 'active_claude_steer_result' }>;

/** A local IPC budget for returning a pending result to the recall plugin.
 * Only the queue admission ACK should be synchronous here. Source lookup and
 * native consumption may outlive this budget. A caller reconciles the same
 * deliveryId on timeout, since the worker may already own that delivery. */
export async function requestActiveClaudeSteer(worker: ChildProcess | null | undefined,
  request: ActiveClaudeSteerRequest, timeoutMs = 2_000): Promise<SteerReply | undefined> {
  if (!worker?.connected || worker.killed) return;
  const requestId = randomUUID();
  return new Promise(resolve => {
    const finish = (reply?: SteerReply) => {
      clearTimeout(timeout);
      worker.off('message', received);
      worker.off('disconnect', disconnected);
      resolve(reply);
    };
    const received = (message: WorkerToDaemon) => {
      if (message.type === 'active_claude_steer_result' && message.requestId === requestId) finish(message);
    };
    const disconnected = () => finish();
    const timeout = setTimeout(() => finish(), timeoutMs);
    worker.on('message', received);
    worker.once('disconnect', disconnected);
    try { worker.send({ request, type: 'active_claude_steer', requestId } satisfies DaemonToWorker, error => { if (error) finish(); }); }
    catch { finish(); }
  });
}
