import { isDeepStrictEqual } from 'node:util';
import { SILENT_REPLY_ROUTE } from '../core/absorbed-reply-route.js';
import { replaceQueuedCliInputMembers, type PendingCliInput } from './pending-input-queue.js';

// Only the live ordinary IM ingress can attest text. A rendered prompt cannot
// distinguish a slash command or failed download from a plain message.
export function plainTextPlacement(input: {
  sessionId: string; chatId: string; threadId?: string; rootMessageId?: string;
  messageId: string; parentId?: string; senderOpenId?: string; msgType?: string; text: string; attachments: number; resources: number;
}): PendingCliInput['plainTextPlacement'] {
  if (input.msgType !== 'text' || input.attachments || input.resources || !input.text.trim()
    || input.text.trimStart().startsWith('/') || !input.senderOpenId || !input.sessionId || !input.chatId) return;
  return { native: true, sessionId: input.sessionId, chatId: input.chatId, threadId: input.threadId,
    root: input.rootMessageId, sender: input.senderOpenId, messageId: input.messageId, parentId: input.parentId };
}

function placementKey(source: PendingCliInput['plainTextPlacement']) {
  return typeof source === 'object'
    ? JSON.stringify([source.sessionId, source.chatId, source.threadId, source.root, source.sender])
    : source;
}

function routed(source: PendingCliInput['plainTextPlacement']) {
  return typeof source === 'object' && !source.native;
}

function ordinary(item: PendingCliInput): item is PendingCliInput & { turnId: string } {
  return !!item.plainTextPlacement && !!item.chatPrompt && !!item.turnId
    && !!item.content.trim() && !item.content.trimStart().startsWith('/')
    && !item.replyTurnId && !item.mergedInputs && !item.structuredSourceTurnIds
    && !item.queueAfterActiveTurn && !item.activeTurnSteer
    && !item.queuedActivationToken && !item.vcMeetingImTurnOrigin && !item.absorbedReplyFollowUp
    && item.dispatchAttempt === undefined && !item.durablePrimaryInbox && !item.expectedHostExecution
    && (!item.noReplay || routed(item.plainTextPlacement))
    && !item.localImages?.length && !item.taskContinuation && !item.scheduledRun
    && !item.codexAppDispatchId && !item.codexAppInput && !item.logicalContent
    && !item.nativeSessionTitle && !item.nativeSessionTitlePrompt && !item.mojoLivePatch
    && !item.restartNote && !item.traexAutoModelRecovery && !item.traexSkillCatalog;
}

/** One worker, one FIFO. The prepared head retains the plugin result and
 * reply route. All members already received their own IPC admission ACK. */
export class PrewriteBatches {
  private readonly groups = new Map<string, string[]>();
  private readonly originals = new WeakMap<PendingCliInput, PendingCliInput[]>();

  /** A deferred adapter still owns no bytes. Restore distinct objects so its
   * stale beforeSubmit callback cannot commit a cancelled member's text. */
  split(item: PendingCliInput): PendingCliInput[] | undefined {
    const originals = this.originals.get(item);
    if (!originals || !item.turnId) return;
    this.originals.delete(item);
    this.groups.delete(item.turnId);
    return originals.filter(input => item.mergedInputs?.some(member => member.turnId === input.turnId));
  }

  /** Inspect the FIFO without taking ownership across asynchronous plugin work.
   * Re-scan at dequeue so a cancellation or a new head cannot be overtaken. */
  prefix(head: PendingCliInput, pending: PendingCliInput[], route: (id: string) => string | undefined,
    unwritten: (id: string) => boolean | 'drop'): Array<PendingCliInput & { turnId: string }> {
    if (!pending.length || !ordinary(head)) return [];
    const destination = route(head.turnId);
    const placement = placementKey(head.plainTextPlacement);
    if (!destination || (destination === SILENT_REPLY_ROUTE && !routed(head.plainTextPlacement))
      || unwritten(head.turnId) !== true) return [];
    const ids = new Set([head.turnId]);
    const result = [];
    for (const next of pending) {
      if (!ordinary(next) || ids.has(next.turnId)
        || (destination === SILENT_REPLY_ROUTE && !routed(next.plainTextPlacement))
        || next.linkRefMode !== head.linkRefMode || next.codexAppSteerable !== head.codexAppSteerable
        || !isDeepStrictEqual(next.trustedCaller, head.trustedCaller)
        || !isDeepStrictEqual(next.trustedController, head.trustedController)
        || route(next.turnId) !== destination) break;
      if (placement !== placementKey(next.plainTextPlacement)) break;
      if (unwritten(next.turnId) === false) break;
      ids.add(next.turnId);
      result.push(next);
    }
    return result;
  }

  coalesce(head: PendingCliInput, pending: PendingCliInput[], route: (id: string) => string | undefined,
    unwritten: (id: string) => boolean | 'drop', drop?: (id: string) => void): void {
    const removed = new Set<string>();
    const prefix = this.prefix(head, pending, route, id => {
      const state = unwritten(id);
      if (state === 'drop') removed.add(id);
      return state;
    });
    if (!prefix.length) return;
    pending.splice(0, prefix.length);
    const kept = prefix.filter(next => !removed.has(next.turnId));
    for (const id of removed) drop?.(id);
    if (!kept.length) return;
    this.originals.set(head, [{ ...head }, ...kept]);
    const members = [head, ...kept].map(({ content, turnId, plainTextPlacement: source }) => {
      const header = typeof source === 'object'
        ? `[message_id: ${source.messageId}] [sender: ${source.sender}]`
          + (source.root ? ` [reply_root: ${source.root}]` : '')
          + (source.parentId ? ` [reply_to: ${source.parentId}]` : '')
        : `[message_id: ${turnId}]`;
      return { turnId, content: header + '\n' + content };
    });
    this.bind(head, members);
  }

  // Detach before emitting cancellations. A recalled host must never cancel
  // its surviving siblings, even if the batch was requeued after a veto.
  bind(item: PendingCliInput, members: NonNullable<PendingCliInput['mergedInputs']>): void {
    if (item.turnId) this.groups.delete(item.turnId);
    if (!members.length) return;
    // Never replay an at-most-once member. Recompute after recall so a
    // surviving native message regains its own retry policy.
    const originals = this.originals.get(item);
    if (originals) {
      const ids = new Set(members.map(member => member.turnId));
      if (originals.some(input => input.noReplay && ids.has(input.turnId))) item.noReplay = true;
      else delete item.noReplay;
    }
    replaceQueuedCliInputMembers(item, members);
    item.turnId = members[0]!.turnId;
    if (members.length === 1) {
      this.originals.delete(item);
      delete item.plainTextPlacement; // already framed; do not wrap it again on retry
    }
    if (item.turnId && item.structuredSourceTurnIds) this.groups.set(item.turnId, item.structuredSourceTurnIds.slice(1));
  }

  members(id: string): readonly string[] { return this.groups.get(id) ?? []; }

  settle(id: string): readonly string[] {
    const members = this.members(id);
    this.groups.delete(id);
    return members;
  }
}
