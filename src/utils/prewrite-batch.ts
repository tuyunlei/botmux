import { isDeepStrictEqual } from 'node:util';
import { isQuoteMessageId, SILENT_REPLY_ROUTE } from '../core/absorbed-reply-route.js';
import { replaceQueuedCliInputMembers, type PendingCliInput } from './pending-input-queue.js';

// Only the live ordinary IM ingress can attest text. A rendered prompt cannot
// distinguish a slash command or failed download from a plain message.
export function plainTextPlacement(input: {
  sessionId: string; chatId: string; threadId?: string; rootMessageId?: string;
  senderOpenId?: string; msgType?: string; text: string; attachments: number; resources: number;
}): string | undefined {
  if (input.msgType !== 'text' || input.attachments || input.resources || !input.text.trim()
    || input.text.trimStart().startsWith('/') || !input.senderOpenId || !input.sessionId || !input.chatId) return;
  return JSON.stringify([input.sessionId, input.chatId, input.threadId, input.rootMessageId, input.senderOpenId]);
}

function ordinary(item: PendingCliInput): item is PendingCliInput & { turnId: string } {
  const caller = item.trustedCaller;
  return !!item.plainTextPlacement && !!item.chatPrompt && isQuoteMessageId(item.turnId)
    && !!caller?.requestUserOpenId && caller.senderType === 'user' && !caller.source && !caller.taskContinuation
    && caller.requestUserOpenId === item.turnCallerOpenId
    && !!item.content.trim() && !item.content.trimStart().startsWith('/')
    && !item.replyTurnId && !item.mergedInputs && !item.structuredSourceTurnIds
    && !item.scheduledRun && !item.taskContinuation && !item.queueAfterActiveTurn
    && !item.foreignBotInput && !item.steeredBotInput && !item.activeTurnSteer
    && !item.queuedActivationToken && !item.vcMeetingImTurnOrigin && !item.absorbedReplyFollowUp
    && item.dispatchAttempt === undefined && !item.durablePrimaryInbox && !item.noReplay
    && !item.codexAppDispatchId && !item.codexAppInput && !item.logicalContent
    && !item.nativeSessionTitle && !item.nativeSessionTitlePrompt && !item.mojoLivePatch
    && !item.restartNote && !item.traexAutoModelRecovery && !item.traexSkillCatalog;
}

/** One worker, one FIFO. The prepared head retains the plugin result and
 * reply route. All members already received their own IPC admission ACK. */
export class PrewriteBatches {
  private readonly groups = new Map<string, string[]>();

  coalesce(head: PendingCliInput, pending: PendingCliInput[], route: (id: string) => string | undefined,
    unwritten: (id: string) => boolean): void {
    if (!pending.length || !ordinary(head)) return;
    const destination = route(head.turnId);
    if (!destination || destination === SILENT_REPLY_ROUTE || !unwritten(head.turnId)) return;
    const ids = new Set([head.turnId]);
    for (const next of pending) {
      if (!ordinary(next) || ids.has(next.turnId) || next.plainTextPlacement !== head.plainTextPlacement
        || next.linkRefMode !== head.linkRefMode || next.codexAppSteerable !== head.codexAppSteerable
        || !isDeepStrictEqual(next.trustedCaller, head.trustedCaller)
        || !isDeepStrictEqual(next.trustedController, head.trustedController)
        || route(next.turnId) !== destination || !unwritten(next.turnId)) break;
      ids.add(next.turnId);
    }
    if (ids.size === 1) return;
    const members = [head, ...pending.splice(0, ids.size - 1)].map(({ content, turnId }) => ({
      turnId, content: `[message_id: ${turnId}]\n${content}`,
    }));
    this.bind(head, members);
  }

  // Detach before emitting cancellations. A recalled host must never cancel
  // its surviving siblings, even if the batch was requeued after a veto.
  bind(item: PendingCliInput, members: NonNullable<PendingCliInput['mergedInputs']>): void {
    if (item.turnId) this.groups.delete(item.turnId);
    if (!members.length) return;
    replaceQueuedCliInputMembers(item, members);
    item.turnId = members[0]!.turnId;
    if (item.turnId && item.structuredSourceTurnIds) this.groups.set(item.turnId, item.structuredSourceTurnIds.slice(1));
  }

  members(id: string): readonly string[] { return this.groups.get(id) ?? []; }

  settle(id: string): readonly string[] {
    const members = this.members(id);
    this.groups.delete(id);
    return members;
  }
}
