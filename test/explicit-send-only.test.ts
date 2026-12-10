import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { explicitSendOnlyConfigured, explicitSendOnlyEffective, explicitSendOnlyFor } from '../src/core/explicit-send-only.js';
import type { DaemonSession } from '../src/core/types.js';
import { AntigravityBackgroundReplyPreview } from '../src/services/antigravity-background-reply.js';
import { botConfigInvariantError } from '../src/services/bot-config-invariants.js';
import type { WorkerToDaemon } from '../src/types.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';

afterEach(() => vi.useRealTimers());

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

describe('absorbed_reply under explicitSendOnly', () => {
  function workerMessageHarness(explicitOnly: boolean) {
    const worker = { send: vi.fn(), killed: false };
    const ds = {
      larkAppId: 'cli_fixture',
      chatId: 'oc_chat',
      workingDir: '/tmp/work',
      adoptedFrom: 'claude-adopted',
      worker,
      session: { sessionId: 'sid_explicit', cliId: 'antigravity', turnReplyContexts: {} },
    } as unknown as DaemonSession;
    const scopedReply = vi.fn(async () => 'om_sent');
    const ingest = vi.fn(() => ({ kind: 'current', context: { sequence: 1 } }));
    const run = vi.fn(async (_admission: unknown, fn: () => Promise<void>) => fn());
    const buildContextualReplyCard = vi.fn(() => '{"type":"contextual"}');
    const buildCanonicalFinalReplyCard = vi.fn(() => '{"type":"canonical"}');
    const getDaemonReplyCardRenderSnapshot = vi.fn(() => ({
      usage: {},
      footerPreferences: { replyFooterEnabled: false },
    }));
    const legacy = loadWorkerPoolClosure<(event: WorkerToDaemon) => Promise<void>>('handleLegacyWorkerMessage', {
      ds,
      worker,
      t: 'sid_expl',
      effectiveCliId: 'antigravity',
      sessionCliId: () => 'antigravity',
      botCfg: { cliId: 'antigravity', followUpReply: true, replyFooterEnabled: false },
      explicitSendOnly: () => explicitOnly,
      getBot: () => ({ config: { followUpReply: true, replyFooterEnabled: false } }),
      managedAuxUiSuppressed: () => false,
      cotEnabled: () => true,
      localeForBot: () => 'zh',
      ABSORBED_REPLY_MAX_CHARS: 4000,
      truncateUtf16WellFormed: (s: string) => s,
      tr: (k: string) => k,
      repairReplyMarkdown: (s: string) => s,
      buildCanonicalFinalReplyCard,
      buildContextualReplyCard,
      sessionCliDisplayName: () => 'Antigravity',
      daemonCardFooterRecipientOpenId: () => 'ou_owner',
      renderBrandTemplate: () => '',
      resolveBrandLabel: () => '',
      daemonCardLocalHomeLinkMode: () => 'off',
      getDaemonReplyCardRenderSnapshot,
      isMeetingDrivenTurn: () => false,
      frozenReplyContextForTurn: () => ({ target: undefined }),
      fallbackTurnId: (_d: unknown, id: string) => id,
      absorbedReplyUuid: () => 'ar_test_uuid',
      beginProgressDelivery: () => ({ id: 1 }),
      progressDeliveryIsCurrent: () => true,
      ownsLifecycleMutation: () => true,
      deliverWithRetry: async (fn: () => Promise<unknown>) => ({ delivered: true, value: await fn() }),
      scopedReply,
      beginFinalOutputDelivery: () => () => {},
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    });
    const handle = loadWorkerPoolClosure<(event: WorkerToDaemon) => Promise<void>>('handleWorkerMessage', {
      ds,
      worker,
      contractWorker: explicitOnly ? {} : undefined,
      sessionController: explicitOnly
        ? { ingest, run, flushPrimary: vi.fn(async () => {}), store: { acknowledgeDeferred: vi.fn() } }
        : undefined,
      explicitSendOnly: () => explicitOnly,
      handleLegacyWorkerMessage: legacy,
    });
    return { ds, worker, scopedReply, ingest, handle, legacy, buildContextualReplyCard, getDaemonReplyCardRenderSnapshot };
  }

  it.each([
    { label: 'backgroundProgress', extra: { progress: true as const, backgroundProgress: true as const } },
    { label: 'antigravityProgress', extra: { progress: true as const, antigravityProgress: true as const } },
    { label: 'plain progress', extra: { progress: true as const } },
  ])('suppresses $label absorbed_reply without sending to Lark and sends a suppression receipt to stop 5s retries', async ({ extra }) => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const h = workerMessageHarness(true);
    const preview = new AntigravityBackgroundReplyPreview();
    const owner = { turnId: 'om_bg', dispatchAttempt: 2 };
    const candidate = { kind: 'assistant_final' as const, uuid: 'transcript.jsonl:276241', timestampMs: Date.now(), text: 'Waiting for background task...' };

    const emitted = preview.take(owner, candidate)!;
    expect(emitted).toBeDefined();

    await h.handle({ ...emitted, ...extra });
    expect(h.scopedReply).not.toHaveBeenCalled();
    expect(h.ingest).not.toHaveBeenCalled();
    expect(h.worker.send).toHaveBeenCalledExactlyOnceWith({
      type: 'absorbed_reply_suppressed',
      turnId: 'om_bg',
      dispatchAttempt: 2,
      replyUuid: 'transcript.jsonl:276241',
    });

    // Wrong dispatchAttempt is fenced and ignored; exact owner/attempt suppresses retries.
    preview.suppress('om_bg', 1, 'transcript.jsonl:276241');
    vi.advanceTimersByTime(6_000);
    expect(preview.take(owner, candidate)).toEqual(emitted);

    const receipt = h.worker.send.mock.calls[0][0];
    preview.suppress(receipt.turnId, receipt.dispatchAttempt, receipt.replyUuid);
    vi.advanceTimersByTime(60_000);
    expect(preview.take(owner, candidate)).toBeUndefined();
    expect(preview.hasAcknowledgedText(owner, 'Waiting for background task...')).toBe(false);

    // Direct handleLegacyWorkerMessage path also suppresses and sends the receipt.
    h.worker.send.mockClear();
    await h.legacy({ ...emitted, ...extra });
    expect(h.scopedReply).not.toHaveBeenCalled();
    expect(h.worker.send).toHaveBeenCalledExactlyOnceWith({
      type: 'absorbed_reply_suppressed',
      turnId: 'om_bg',
      dispatchAttempt: 2,
      replyUuid: 'transcript.jsonl:276241',
    });
  });

  it('suppresses folded non-progress absorbed_reply under explicitSendOnly without sending any delivery receipt', async () => {
    const h = workerMessageHarness(true);
    await h.handle({
      type: 'absorbed_reply',
      turnId: 'om_fold',
      answer: 'Folded answer',
      replyUuid: 'fold-1',
      source: 'text',
    });
    expect(h.scopedReply).not.toHaveBeenCalled();
    expect(h.ingest).not.toHaveBeenCalled();
    expect(h.worker.send).not.toHaveBeenCalled();
  });

  it('allows absorbed_reply through when explicitSendOnly is off and passes presentation to contextual cards', async () => {
    const h = workerMessageHarness(false);
    await h.handle({
      type: 'absorbed_reply',
      turnId: 'om_bg_allowed',
      answer: 'Background report allowed',
      replyUuid: 'bg-allowed-1',
      source: 'text',
      progress: true,
      backgroundProgress: true,
    });
    expect(h.scopedReply).toHaveBeenCalledTimes(1);
    expect(h.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'absorbed_reply_delivered',
      turnId: 'om_bg_allowed',
      replyUuid: 'bg-allowed-1',
    }));

    // Non-progress folded follow-up card passes presentation snapshot so replyFooterEnabled=false is respected.
    await h.legacy({
      type: 'absorbed_reply',
      turnId: 'om_fold_allowed',
      answer: 'Folded follow-up allowed',
      replyUuid: 'fold-allowed-1',
      source: 'text',
    });
    expect(h.getDaemonReplyCardRenderSnapshot).toHaveBeenCalledWith(h.ds, {}, 'antigravity');
    expect(h.buildContextualReplyCard).toHaveBeenCalledWith(expect.objectContaining({
      presentation: { usage: {}, footerPreferences: { replyFooterEnabled: false } },
    }));
  });
});
