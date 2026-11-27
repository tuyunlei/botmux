import { createHash } from 'node:crypto';

/**
 * One `botmux send` invocation is one logical request. Feishu deduplicates a
 * message create/reply/forward by its `uuid` for about an hour, so a request
 * that is run again (the host retrying a send that failed in a turn) must put
 * the same uuid on every provider call it repeats. Without a scope, a call
 * that has no caller-supplied uuid gets a random one and a retry of a message
 * that actually landed would post it a second time.
 *
 * The scope is process-wide and opt-in: only `botmux send` enters it. The
 * daemon and every other command never do, and keep random uuids.
 *
 * Within a scope the uuid of the n-th call to the same operation and target is
 * derived from the request id, so a retry that repeats the same calls in the
 * same order reuses each uuid, while two calls in one attempt still differ.
 * Content is deliberately not part of the derivation: a retry may render a
 * slightly different body (elapsed time, footer), and must still hit the
 * provider's deduplication of the first attempt.
 */
export const SEND_REQUEST_ID_ENV = 'BOTMUX_SEND_REQUEST_ID';
export const SEND_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

interface SendRequestScope {
  requestId: string;
  occurrences: Map<string, number>;
  providerCalls: number;
}

let scope: SendRequestScope | undefined;

export function enterSendRequestScope(requestId: string): void {
  if (!SEND_REQUEST_ID_RE.test(requestId)) throw new Error('Invalid send request id');
  scope = { requestId, occurrences: new Map(), providerCalls: 0 };
}

export function currentSendRequestId(): string | undefined {
  return scope?.requestId;
}

/** Whether any provider message call was prepared in this request. A failure
 * before that point had no provider effect. */
export function sendRequestProviderCalls(): number {
  return scope?.providerCalls ?? 0;
}

/** Deterministic provider uuid for the next call of `op` to `target`, or
 * undefined outside a send request scope. At most 50 characters (Feishu's
 * limit). */
export function sendRequestScopedUuid(op: string, target: string): string | undefined {
  if (!scope) return undefined;
  scope.providerCalls += 1;
  const key = `${op}\0${target}`;
  const occurrence = scope.occurrences.get(key) ?? 0;
  scope.occurrences.set(key, occurrence + 1);
  return `bsr_${createHash('sha256').update(`${scope.requestId}\0${key}\0${occurrence}`).digest('hex').slice(0, 40)}`;
}

export function __testOnly_resetSendRequestScope(): void {
  scope = undefined;
}
