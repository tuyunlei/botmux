import type { DaemonSession } from './types.js';
import { SILENT_REPLY_ROUTE, isQuoteMessageId, type AbsorbedReplyRoute } from './absorbed-reply-route.js';
import { frozenReplyContextForTurn, replyTargetKey } from './reply-target.js';
import { privateReplyEnabled } from './private-reply.js';
import { isSilentScheduledTurn, resolveDeferredScheduledTurnId } from './silent-schedule-turns.js';
import { isTriggerOutputSuppressed } from './trigger-final-suppression.js';
import { isDutyTurn } from '../utils/duty-turn.js';

/** Whether this turn's own final is never published to IM. */
export function turnFinalIsSilent(
  ds: DaemonSession,
  turnId: string,
  replyTurnId?: string,
  dispatchAttempt?: number,
): boolean {
  return isDutyTurn(turnId)
    || isTriggerOutputSuppressed(ds, { turnId, replyTurnId, dispatchAttempt })
    || isSilentScheduledTurn(ds, turnId)
    || resolveDeferredScheduledTurnId(ds, turnId) === turnId;
}

/** The IM message id a turn replies to, independent of how the turn entered
 *  (native `@`/reply `om_...`, Router proposal `trg_...`, emoji wake, etc.). */
function replySourceMessageIdFor(ds: DaemonSession, turnId: string): string | undefined {
  const sourceMessageId = ds.session.turnReplyContexts?.[turnId]?.sourceMessageId;
  return isQuoteMessageId(sourceMessageId) ? sourceMessageId : undefined;
}

/** The reply route of `turnId`'s final: the frozen destination, plus the
 *  requester when every final is answered privately. */
export function turnReplyRouteKey(ds: DaemonSession, turnId: string): string {
  const context = frozenReplyContextForTurn(ds, turnId);
  let key = replyTargetKey(context.target);
  if (context.crossChatOrigin) key += `|from:${context.crossChatOrigin.sourceChatId}`;
  if (privateReplyEnabled(ds.session)) key += `|to:${context.requesterOpenId ?? ''}`;
  return key;
}

/** Route facts the worker records for each dispatched turn (see
 *  absorbed-reply-route.ts). */
export function workerReplyRouteFor(
  ds: DaemonSession,
  turnId: string | undefined,
  replyTurnId?: string,
  dispatchAttempt?: number,
): AbsorbedReplyRoute {
  if (!turnId) return {};
  let replyRoute: string;
  let replySourceMessageId: string | undefined;
  let silent = false;
  try {
    silent = turnFinalIsSilent(ds, turnId, replyTurnId, dispatchAttempt);
    replyRoute = silent
      ? SILENT_REPLY_ROUTE
      : turnReplyRouteKey(ds, replyTurnId ?? turnId);
    if (!silent) replySourceMessageId = replySourceMessageIdFor(ds, turnId);
  } catch {
    return {};
  }
  return {
    replyRoute,
    // Decouple needsReply from quoteability: any non-silent turn with a frozen
    // visible reply destination needs an answer, even without an `om_` messageId.
    ...(!silent && replyRoute ? { needsReply: true as const } : {}),
    ...(replySourceMessageId ? { replySourceMessageId } : {}),
  };
}

/** A worker-emitted answer for an absorbed input is published under that
 *  input's own frozen reply context, by the same per-turn routing as any of
 *  its finals. The host's final never contributes to it: the worker builds it
 *  only from what the model wrote right after the input. */
export function allowsAbsorbedMemberReply(ds: DaemonSession, output: {
  sessionId?: string;
  turnId: string;
  absorbedHost?: { turnId: string; dispatchAttempt?: number };
}): boolean {
  const host = output.absorbedHost;
  if (!host || output.sessionId !== ds.session.sessionId || host.turnId === output.turnId) return false;
  if (!ds.session.turnReplyContexts?.[output.turnId]) return false;
  return !turnFinalIsSilent(ds, output.turnId) && Boolean(turnReplyRouteKey(ds, output.turnId));
}
