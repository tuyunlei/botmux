import { expect, it, vi } from 'vitest';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { explicitSendOnlyConfigured, explicitSendOnlyEffective, explicitSendOnlyFor } from '../src/core/explicit-send-only.js';
import { botConfigInvariantError } from '../src/services/bot-config-invariants.js';

it('suppresses automatic finals per bot, with per-chat overrides both ways', () => {
  const [bot] = parseBotConfigsFromText(JSON.stringify([{
    larkAppId: 'cli_fixture', larkAppSecret: 'secret', explicitSendOnly: true,
    chatExplicitSendOnly: { oc_auto: false, oc_bad: 'yes' },
  }]));
  expect(bot!.chatExplicitSendOnly).toEqual({ oc_auto: false });
  expect(explicitSendOnlyFor(bot, 'oc_any')).toBe(true);
  expect(explicitSendOnlyFor(bot, 'oc_auto')).toBe(false);
  expect(explicitSendOnlyFor({ chatExplicitSendOnly: { oc_quiet: true } }, 'oc_quiet')).toBe(true);
  expect(explicitSendOnlyFor({ chatExplicitSendOnly: { oc_quiet: true } }, 'oc_other')).toBe(false);
  expect(explicitSendOnlyFor(undefined, 'oc_any')).toBe(false);
});

it('does not take effect where delivery resolves to transcript, and says so once', async () => {
  const { logger } = await import('../src/utils/logger.js');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    expect(explicitSendOnlyEffective(true, 'send', 'cli_a', 'codex')).toBe(true);
    expect(explicitSendOnlyEffective(false, 'send', 'cli_a', 'codex')).toBe(false);
    expect(explicitSendOnlyEffective(true, 'transcript', 'cli_a', 'doubao')).toBe(false);
    expect(explicitSendOnlyEffective(true, 'transcript', 'cli_a', 'doubao')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

it('refuses an explicit combination that would leave every turn silent', () => {
  expect(botConfigInvariantError({ cliId: 'codex', explicitSendOnly: true, replyDelivery: 'transcript' }))
    .toBe('explicit_send_only_requires_send_delivery');
  expect(botConfigInvariantError({ cliId: 'codex', explicitSendOnly: true, promptInjection: 'none' }))
    .toBe('explicit_send_only_requires_send_delivery');
  expect(botConfigInvariantError({ cliId: 'codex', chatExplicitSendOnly: { oc_x: true }, replyDelivery: 'transcript' }))
    .toBe('explicit_send_only_requires_send_delivery');
  // A CLI default of transcript (doubao) is left to the runtime fallback above.
  expect(botConfigInvariantError({ cliId: 'doubao', explicitSendOnly: true })).toBeUndefined();
  expect(botConfigInvariantError({ cliId: 'codex', explicitSendOnly: true, replyDelivery: 'send' })).toBeUndefined();
  expect(botConfigInvariantError({ cliId: 'codex', chatExplicitSendOnly: { oc_x: false }, replyDelivery: 'transcript' }))
    .toBeUndefined();
  expect(explicitSendOnlyConfigured({ chatExplicitSendOnly: { oc_x: false } })).toBe(false);
});
