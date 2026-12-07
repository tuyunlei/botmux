import type { EventV1 } from './contract.js';
import { chatScope, type PublicationOrigin, type TurnStage } from './host-events.js';
import { ownedEventJournal, ownsEventJournal, publishHostEvent } from './publisher.js';
import { appendLarkExchange, exchangeObserved, exchangeObservers } from './lark-exchange.js';

/** A marker exchange: writes of this turn may have reached Feishu unrecorded. */
export function recordUnobservedWrites(appId: string, chatId: string, turnId: string): void {
  if (!chatId.startsWith('oc_') || !ownsEventJournal(appId) || !exchangeObserved(appId)) return;
  try {
    appendLarkExchange(ownedEventJournal(appId), appId, exchangeObservers(appId), {
      exchangeId: `unobserved:${turnId}`, at: Date.now(), method: 'POST', path: '/open-apis/im/v1/messages', query: {},
      status: 0, response: { outcome: 'unknown', reason: 'unobserved_writer', turnId }, chatId,
    });
  } catch { /* the journal reports its own failures */ }
}

type Correlation = NonNullable<EventV1['correlation']>;

interface TurnOwner {
  larkAppId: string;
  chatId: string;
  scope?: 'chat' | 'thread';
  session: { sessionId: string; rootMessageId?: string; scope?: 'chat' | 'thread'; vcMeetingReceiver?: unknown;
    turnReplyContexts?: Record<string, { sourceMessageId?: string }> };
  /** What the worker reported about the CLI's sandbox (absent: not reported). */
  reportedIdentityModel?: { sandboxEngaged: boolean };
}

/** Host acknowledgements are metadata. They carry no prompts, outputs or credentials. */
export function publishTurnLifecycle(
  owner: TurnOwner, stage: TurnStage,
  terminal: { turnId: string; dispatchAttempt?: number; status?: string; completedAtMs?: number },
): void {
  if (!terminal.turnId || terminal.turnId.startsWith('admitted-turn-') || owner.session.vcMeetingReceiver) return;
  const { sessionId } = owner.session;
  const { turnId, dispatchAttempt, status, completedAtMs } = terminal;
  const sourceMessageId = turnId.startsWith('om_') ? turnId : owner.session.turnReplyContexts?.[turnId]?.sourceMessageId;
  // A sandboxed CLI writes to Feishu with its own credential and cannot reach
  // this daemon, so its writes are never recorded as exchanges. Say so in the
  // chat's lane when the turn ends: the record of this chat may miss them.
  if (stage === 'terminal' && owner.reportedIdentityModel?.sandboxEngaged !== false) {
    recordUnobservedWrites(owner.larkAppId, owner.chatId, turnId);
  }
  void publishHostEvent({
    op: 'turn', appId: owner.larkAppId, stage, sessionId, turnId, dispatchAttempt, status, completedAtMs, sourceMessageId,
    scope: chatScope(owner.chatId,
      (owner.scope ?? owner.session.scope) === 'thread' ? owner.session.rootMessageId : undefined),
  });
}

/**
 * Record that a Feishu write landed. Outside the daemon this is a round trip
 * to the daemon that owns the journal; callers that may exit right after a
 * send (the CLI) await it so the receipt is not dropped with the process.
 */
export function publishDeliveryConfirmed(input: {
  appId: string;
  operation: 'send' | 'update';
  messageId: string;
  chatId?: string;
  threadId?: string;
  parentId?: string;
  operationId?: string;
  revision?: string | number;
  messageType?: string;
  needsAttentionFrom?: string;
  correlation?: Correlation;
  publicationOrigin?: PublicationOrigin;
}): Promise<void> {
  return publishHostEvent({ op: 'delivery', ...input });
}
