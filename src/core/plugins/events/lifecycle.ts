import type { EventV1 } from './contract.js';
import { chatScope, type TurnStage } from './host-events.js';
import { publishHostEvent } from './publisher.js';

type Correlation = NonNullable<EventV1['correlation']>;

interface TurnOwner {
  larkAppId: string;
  chatId: string;
  scope?: 'chat' | 'thread';
  session: { sessionId: string; rootMessageId?: string; scope?: 'chat' | 'thread'; vcMeetingReceiver?: unknown;
    turnReplyContexts?: Record<string, { sourceMessageId?: string }> };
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
}): Promise<void> {
  return publishHostEvent({ op: 'delivery', ...input });
}
