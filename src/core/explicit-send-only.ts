import type { BotConfig } from '../bot-registry.js';
import { logger } from '../utils/logger.js';

/**
 * Whether this bot publishes assistant replies to IM only through explicit
 * `botmux send`. When true, the automatic forward of a turn's final answer to
 * the chat is suppressed; HTTP callers still receive the final output.
 * `chatExplicitSendOnly` overrides the bot-wide value for single chats.
 */
export function explicitSendOnlyFor(
  bot: Pick<BotConfig, 'explicitSendOnly' | 'chatExplicitSendOnly'> | undefined, chatId: string | undefined,
): boolean {
  if (!bot) return false;
  const perChat = chatId ? bot.chatExplicitSendOnly?.[chatId] : undefined;
  return perChat ?? bot.explicitSendOnly === true;
}

/** Any chat of this bots.json entry asks for explicit-send-only delivery. */
export function explicitSendOnlyConfigured(entry: any): boolean {
  if (entry?.explicitSendOnly === true) return true;
  const perChat = entry?.chatExplicitSendOnly;
  return !!perChat && typeof perChat === 'object'
    && Object.values(perChat as Record<string, unknown>).some(value => value === true);
}

const warnedTranscriptDelivery = new Set<string>();
const warnedDurableReplies = new Set<string>();

/**
 * `explicitSendOnly` as it applies to one session. With `replyDelivery`
 * resolving to `transcript` (a CLI default such as Doubao's, or zero prompt
 * injection) the model was told that BotMux forwards its final answer, so
 * suppressing that forward would leave the turn with no output at all. There
 * explicitSendOnly does not take effect, and that is logged once per bot and
 * CLI. An explicitly configured combination is refused when bots.json is
 * written (`explicit_send_only_requires_send_delivery`).
 */
export function explicitSendOnlyEffective(
  wanted: boolean, delivery: 'send' | 'transcript', larkAppId: string, cliId: string | undefined,
): boolean {
  if (!wanted) return false;
  if (delivery === 'send') return true;
  const key = `${larkAppId}:${cliId ?? ''}`;
  if (!warnedTranscriptDelivery.has(key)) {
    warnedTranscriptDelivery.add(key);
    logger.warn(`[explicit-send-only] bot ${larkAppId}: replyDelivery resolves to transcript for cliId=${cliId ?? '(none)'}; explicitSendOnly does not take effect there, finals are forwarded`);
  }
  return false;
}

/** In a chat where explicitSendOnly takes effect, durableImReplies does not:
 * there is no automatic final to persist, and a missing reply is the model's
 * choice, not a lost answer. Logged once per bot. */
export function noteDurableRepliesYieldToExplicitSend(larkAppId: string): void {
  if (warnedDurableReplies.has(larkAppId)) return;
  warnedDurableReplies.add(larkAppId);
  logger.warn(`[explicit-send-only] bot ${larkAppId}: durableImReplies does not apply in chats where explicitSendOnly takes effect`);
}
