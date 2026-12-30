import { logger } from '../../utils/logger.js';
import { recordSentReply, type SentReply } from '../../services/session-turns.js';
import type { SessionReplyTarget } from '../../core/reply-target.js';

/** Short-lived, process-local evidence of the destination acknowledged by the
 * Lark provider. The daemon and CLI both create unified cards through this
 * client, so their publisher can persist the route that actually happened
 * rather than the pre-dispatch intent (which may be redirected by sessionReply).
 * Entries are consumed once by the unified-card publisher and bounded to avoid
 * retaining unrelated fleet traffic. */
// A quote's immediate parent and the provider's topic root can differ.
type ObservedTarget = SessionReplyTarget & { providerRootId?: string };
const observed = new Map<string, ObservedTarget>();
const MAX_OBSERVED_DELIVERY_TARGETS = 512;

function key(larkAppId: string, messageId: string): string {
  return `${larkAppId}\0${messageId}`;
}

export function noteLarkDeliveryTarget(
  larkAppId: string, messageId: string, target: ObservedTarget,
): void {
  if (!larkAppId || !messageId) return;
  const id = key(larkAppId, messageId);
  observed.delete(id);
  observed.set(id, { ...target });
  while (observed.size > MAX_OBSERVED_DELIVERY_TARGETS) {
    const oldest = observed.keys().next().value;
    if (oldest === undefined) break;
    observed.delete(oldest);
  }
}

export function takeLarkDeliveryTarget(
  larkAppId: string, messageId: string,
): ObservedTarget | undefined {
  const id = key(larkAppId, messageId);
  const target = observed.get(id);
  if (!target) return undefined;
  observed.delete(id);
  return { ...target };
}

type Delivery = Omit<SentReply, 'rootId' | 'editable'> & { target?: ObservedTarget; live: boolean };

export function rememberReply(dir: string, input: Delivery) {
  const { target } = input;
  if (!target || (target.chatId && target.chatId !== input.chatId) || !input.messageId.startsWith('om_')) return;
  try {
    recordSentReply(dir, {
      ...input, rootId: target.providerRootId ?? (target.mode === 'plain' ? '' : target.rootMessageId),
      editable: !input.live && !input.custom,
    });
  } catch (err) {
    // A failed index write must never cause a second delivery.
    logger.warn(`[message] Cannot index delivered reply ${input.messageId}: ${err}`);
  }
}
