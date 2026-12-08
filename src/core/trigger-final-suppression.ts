import { isDutyTurn } from '../utils/duty-turn.js';
import type { DaemonSession } from './types.js';

// Turn-exact suppression of the daemon-rendered final_output for loud external
// triggers whose owner opted into "no trailing final notice" (connector
// suppressFinalOutput). Unlike silent scheduled fires this leaves the streaming
// card and start notice alone — only the transcript-driven final_output reply
// is dropped. Keyed on the trigger's turn id so a normal user turn queued on the
// same session can neither inherit nor un-hush the suppression. Entries outlive
// turn_terminal briefly to cover trailing worker events and are pruned by
// age/size when new suppressions are armed.
const SUPPRESS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SUPPRESSED_TURNS_PER_SESSION = 256;

function pruneTriggerFinalSuppression(ds: DaemonSession, now: number): void {
  const turns = ds.suppressedTriggerFinalTurns;
  if (!turns) return;
  for (const [turnId, armedAt] of turns) {
    if (now - armedAt > SUPPRESS_TTL_MS) turns.delete(turnId);
  }
  while (turns.size >= MAX_SUPPRESSED_TURNS_PER_SESSION) {
    const oldest = turns.keys().next().value as string | undefined;
    if (!oldest) break;
    turns.delete(oldest);
  }
  if (turns.size === 0) ds.suppressedTriggerFinalTurns = undefined;
}

export function armTriggerFinalSuppression(
  ds: DaemonSession,
  turnId: string,
  now = Date.now(),
): void {
  pruneTriggerFinalSuppression(ds, now);
  const turns = ds.suppressedTriggerFinalTurns ??= new Map<string, number>();
  turns.set(turnId, now);
}

export function isTriggerFinalSuppressed(
  ds: DaemonSession,
  turnId?: string,
  now = Date.now(),
): boolean {
  if (!turnId) return false;
  const armedAt = ds.suppressedTriggerFinalTurns?.get(turnId);
  if (armedAt === undefined) return false;
  if (now - armedAt <= SUPPRESS_TTL_MS) return true;
  ds.suppressedTriggerFinalTurns?.delete(turnId);
  if (ds.suppressedTriggerFinalTurns?.size === 0) ds.suppressedTriggerFinalTurns = undefined;
  return false;
}

/** Persist the failure-visibility decision before input admission. Recovery
 * notices can outlive the process and the in-memory final-output registry. */
export function recordTriggerFailureSuppression(ds: DaemonSession, turnId: string, now = Date.now()): void {
  const current = ds.session.suppressedTriggerFailureTurns;
  const recent = Object.entries(current ?? {}).filter(([, at]) => now - at <= SUPPRESS_TTL_MS);
  ds.session.suppressedTriggerFailureTurns = Object.fromEntries([
    ...recent.filter(([id]) => id !== turnId).slice(-(MAX_SUPPRESSED_TURNS_PER_SESSION - 1)),
    [turnId, now],
  ]);
}

export function isTriggerFailureSuppressed(ds: DaemonSession, turnId: string | undefined): boolean {
  return !!turnId && (Object.hasOwn(ds.session?.suppressedTriggerFailureTurns ?? {}, turnId)
    || isTriggerFinalSuppressed(ds, turnId));
}

/** Admission owns this decision even when a restored producer has no execution grant.
 * A synthetic recovery final keeps the policy of the input it is recovering. */
export function isTriggerOutputSuppressed(ds: DaemonSession, output: {
  turnId: string;
  replyTurnId?: string;
  dispatchAttempt?: number;
}): boolean {
  const turnId = output.turnId.startsWith('late-recovery-') && output.replyTurnId
    ? output.replyTurnId : output.turnId;
  if (isTriggerFailureSuppressed(ds, turnId)) return true;
  const armedThrough = ds.suppressedFinalOutputTurns?.get(turnId);
  return output.dispatchAttempt !== undefined && armedThrough !== undefined && output.dispatchAttempt <= armedThrough;
}

/** A silent internal result is never itself published. Its absorbed IM may
 * publish a separate answer under the IM's own frozen reply context. */
export function allowsAbsorbedTriggerReply(ds: DaemonSession, output: {
  sessionId?: string;
  turnId: string;
  absorbedTriggerHost?: { turnId: string; dispatchAttempt?: number };
}): boolean {
  const host = output.absorbedTriggerHost;
  if (!host || output.sessionId !== ds.session.sessionId || !output.turnId.startsWith('om_')
    || !host.turnId.startsWith('trg_') || isDutyTurn(host.turnId) || !isTriggerOutputSuppressed(ds, host)) return false;
  const context = ds.session.turnReplyContexts?.[output.turnId];
  return context?.sourceMessageId === output.turnId && !!context.requesterOpenId
    && context.requesterIsBot === false && !context.crossChatOrigin;
}

export function disarmTriggerFinalSuppression(ds: DaemonSession, turnId: string): void {
  ds.suppressedTriggerFinalTurns?.delete(turnId);
  if (ds.suppressedTriggerFinalTurns?.size === 0) ds.suppressedTriggerFinalTurns = undefined;
}

/** Carry internal-result isolation across a worker-confirmed live interruption.
 * Keep the source entry for trailing events; later independent turns receive
 * no inheritance event and retain their ordinary reply behavior. */
export function inheritActiveTurnFinalSuppression(
  ds: DaemonSession,
  previousTurnId: string,
  turnId: string,
): void {
  if (isTriggerFinalSuppressed(ds, previousTurnId)) {
    armTriggerFinalSuppression(ds, turnId);
  }
}
