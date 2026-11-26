import type { BotConfig } from '../../../bot-registry.js';
import { grantAllows, grantHasCapability } from '../grants.js';

export type TurnInputBot = Pick<BotConfig, 'plugins' | 'pluginGrants' | 'apiOnly'>;

const chatTarget = (chatId: string) => ({ scope: { kind: 'chat' as const, id: chatId } });

/** Whether any plugin is granted turn input on this bot, in any chat. */
export function turnInputGranted(bot: TurnInputBot | undefined): boolean {
  return !!bot && !bot.apiOnly && Object.values(bot.pluginGrants ?? {})
    .some(grant => grantHasCapability(grant, 'turn.input') || grantHasCapability(grant, 'turn.input.externalize'));
}

/** Whether a plugin may shape turns in this chat. */
export function turnInputConfigured(bot: TurnInputBot, chatId: string): boolean {
  return !bot.apiOnly && Object.values(bot.pluginGrants ?? {}).some(grant =>
    grantAllows(grant, 'turn.input', chatTarget(chatId)) || grantAllows(grant, 'turn.input.externalize', chatTarget(chatId)));
}
