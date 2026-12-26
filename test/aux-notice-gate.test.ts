import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimFirstPromptTimeoutNotice,
  createQuotaNotificationLedger,
  decideAuxNoticeDelivery,
  QUOTA_NOTIFY_FALLBACK_COOLDOWN_MS,
  stableQuotaNotificationKey,
} from '../src/core/aux-notice-gate.js';
import {
  __testOnly_resetTriggerTurns,
  rememberTriggerTurn,
} from '../src/core/turn-origin.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { CliUsageLimitState } from '../src/utils/cli-usage-limit.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  __testOnly_resetTriggerTurns();
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function makeBaseDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: 'sess-gate-1',
      chatId: 'oc_gate',
      rootMessageId: 'om_root_1',
      status: 'active',
      ownerOpenId: 'ou_owner',
      replyTargets: {},
    },
    larkAppId: 'app_gate',
    chatId: 'oc_gate',
    scope: 'thread',
    ...overrides,
  } as unknown as DaemonSession;
}

describe('decideAuxNoticeDelivery (unified turn-origin gate)', () => {
  it('allows only proven human IM, owner_actor, or explicitly public schedule turns', () => {
    const ds = makeBaseDs();
    ds.session.replyTargets = {
      om_human: {
        rootMessageId: 'om_root_1',
        senderOpenId: 'ou_alice',
        participants: [{ openId: 'ou_alice', isBot: false }],
        updatedAt: new Date().toISOString(),
      },
    };
    const pubScheduleTurn = 'schedule:task1:11111111-1111-1111-1111-111111111111';
    const silScheduleTurn = 'schedule:task1:22222222-2222-2222-2222-222222222222';
    const unmarkedScheduleTurn = 'schedule:task1:33333333-3333-3333-3333-333333333333';
    ds.session.scheduledRuns = {
      [pubScheduleTurn]: { turnId: pubScheduleTurn, silent: false } as any,
      [silScheduleTurn]: { turnId: silScheduleTurn, silent: true } as any,
    };

    expect(decideAuxNoticeDelivery({ ds, turnId: 'om_human' })).toEqual({ allowed: true, reason: 'human_im' });
    expect(decideAuxNoticeDelivery({ ds, turnId: pubScheduleTurn })).toEqual({ allowed: true, reason: 'public_schedule' });
    expect(decideAuxNoticeDelivery({ ds, turnId: silScheduleTurn })).toEqual({ allowed: false, reason: 'silent_schedule' });
    expect(decideAuxNoticeDelivery({ ds, turnId: unmarkedScheduleTurn })).toEqual({ allowed: false, reason: 'silent_or_unmarked_schedule' });

    const readOwnerActor = () => ({
      inbound: [{ messageId: 'trg_owner', text: 'do it', via: 'owner_actor' as const, placement: { kind: 'chat' as const } }],
    });
    expect(decideAuxNoticeDelivery({ ds, turnId: 'trg_owner', dataDir: '/fake', readTurn: readOwnerActor }))
      .toEqual({ allowed: true, reason: 'owner_actor' });
  });

  it('blocks internal trigger/bridge/dispatch/router/unknown sources even when replyTargets holds a human root', () => {
    const ds = makeBaseDs();
    ds.session.replyTargets = {
      trg_bridge: {
        rootMessageId: 'om_root_1',
        senderOpenId: 'ou_alice',
        participants: [{ openId: 'ou_alice', isBot: false }],
        updatedAt: new Date().toISOString(),
      },
      om_bot: {
        rootMessageId: 'om_root_1',
        senderOpenId: 'ou_peer_bot',
        participants: [{ openId: 'ou_peer_bot', isBot: true }],
        updatedAt: new Date().toISOString(),
      },
    };
    rememberTriggerTurn('trg_plugin', 'plugin');

    const readBridgeTrigger = () => ({
      inbound: [{ messageId: 'trg_bridge', text: 'agents-bridge peer message', via: 'trigger' as const, placement: { kind: 'thread' as const, rootMessageId: 'om_root_1' } }],
    });
    expect(decideAuxNoticeDelivery({ ds, turnId: 'trg_bridge', dataDir: '/fake', readTurn: readBridgeTrigger }))
      .toEqual({ allowed: false, reason: 'internal_trigger' });
    expect(decideAuxNoticeDelivery({ ds, turnId: 'trg_plugin' }))
      .toEqual({ allowed: false, reason: 'internal_trigger' });
    expect(decideAuxNoticeDelivery({ ds, turnId: 'om_bot' }))
      .toEqual({ allowed: false, reason: 'internal_dispatch' });
    expect(decideAuxNoticeDelivery({ ds, turnId: undefined }))
      .toEqual({ allowed: false, reason: 'unknown_source' });
    expect(decideAuxNoticeDelivery({ ds, turnId: 'missing-turn-id' }))
      .toEqual({ allowed: false, reason: 'unknown_source' });
    expect(decideAuxNoticeDelivery({ ds, turnId: 'om_human', auxUiSuppressed: true }))
      .toEqual({ allowed: false, reason: 'managed_aux_suppressed' });
  });
});

describe('stableQuotaNotificationKey & createQuotaNotificationLedger', () => {
  const T0 = Date.parse('2026-12-25T09:17:00.000Z');

  it('ignores fluctuating countdown labels and deduplicates within the same reset window', () => {
    const ledger = createQuotaNotificationLedger();
    const limit1: CliUsageLimitState = {
      limited: true,
      kind: 'usage',
      retryAtMs: T0 + 2 * 3600_000 + 39 * 60_000 + 35_000,
      retryLabel: '2h39m35s',
      retryReady: false,
      source: 'antigravity-native-log',
      nativeEpisodeKey: 'log:E1225 17:17:00.000000',
    };
    const limit2: CliUsageLimitState = {
      ...limit1,
      retryAtMs: limit1.retryAtMs + 15_000,
      retryLabel: '2h37m12s',
    };
    expect(stableQuotaNotificationKey({ sessionId: 's1', accountId: 'acc1', limit: limit1, nowMs: T0 }))
      .toBe(stableQuotaNotificationKey({ sessionId: 's1', accountId: 'acc1', limit: limit2, nowMs: T0 + 150_000 }));
    expect(stableQuotaNotificationKey({ sessionId: 's1', accountId: 'acc1', limit: limit1, nowMs: T0 }))
      .not.toContain('2h39m35s');

    expect(ledger.claim({ sessionId: 's1', accountId: 'acc1', limit: limit1, nowMs: T0 }).allowed).toBe(true);
    expect(ledger.claim({ sessionId: 's1', accountId: 'acc1', limit: limit2, nowMs: T0 + 150_000 }).allowed).toBe(false);

    // Distinct reset episode on a different account or after explicit recovery clears cleanly.
    expect(ledger.claim({ sessionId: 's1', accountId: 'acc2', limit: limit1, nowMs: T0 + 150_000 }).allowed).toBe(true);
    ledger.clearSession('s1', 'acc1');
    expect(ledger.claim({ sessionId: 's1', accountId: 'acc1', limit: limit1, nowMs: T0 + 160_000 }).allowed).toBe(true);
  });

  it('deduplicates boundary-straddling reset timestamps within 5 minutes and uses 5-min fallback when reset is absent', () => {
    const ledger = createQuotaNotificationLedger();
    const boundary = Math.floor(T0 / QUOTA_NOTIFY_FALLBACK_COOLDOWN_MS) * QUOTA_NOTIFY_FALLBACK_COOLDOWN_MS + 3600_000;
    const beforeBoundary: CliUsageLimitState = {
      limited: true, kind: 'usage', retryAtMs: boundary - 2_000, retryLabel: '59m58s', retryReady: false,
    };
    const afterBoundary: CliUsageLimitState = {
      limited: true, kind: 'usage', retryAtMs: boundary + 2_000, retryLabel: '1h00m02s', retryReady: false,
    };
    expect(ledger.claim({ sessionId: 's1', accountId: 'acc1', limit: beforeBoundary, nowMs: T0 }).allowed).toBe(true);
    expect(ledger.claim({ sessionId: 's1', accountId: 'acc1', limit: afterBoundary, nowMs: T0 + 10_000 }))
      .toMatchObject({ allowed: false, reason: 'same_reset_window' });

    const noReset: CliUsageLimitState = {
      limited: true, kind: 'rate', retryAtMs: Number.NaN, retryLabel: 'unknown', retryReady: false,
    };
    expect(ledger.claim({ sessionId: 's2', accountId: 'acc1', limit: noReset, nowMs: T0 }).allowed).toBe(true);
    expect(ledger.claim({ sessionId: 's2', accountId: 'acc1', limit: noReset, nowMs: T0 + QUOTA_NOTIFY_FALLBACK_COOLDOWN_MS - 1 }).allowed).toBe(false);
    expect(ledger.claim({ sessionId: 's2', accountId: 'acc1', limit: noReset, nowMs: T0 + QUOTA_NOTIFY_FALLBACK_COOLDOWN_MS }).allowed).toBe(true);
  });

  it('allows a distinct native episode after the prior reset timestamp has already elapsed', () => {
    const ledger = createQuotaNotificationLedger();
    const first: CliUsageLimitState = {
      limited: true,
      kind: 'usage',
      retryAtMs: T0 + 60_000,
      retryLabel: '1m',
      retryReady: false,
      source: 'antigravity-native-log',
      nativeEpisodeKey: 'log:E1225 18:00:00.000000',
    };
    const distinctAfterElapsed: CliUsageLimitState = {
      limited: true,
      kind: 'usage',
      retryAtMs: T0 + 355_000,
      retryLabel: '4m54s',
      retryReady: false,
      source: 'antigravity-native-log',
      nativeEpisodeKey: 'log:E1225 18:01:01.000000',
    };
    expect(ledger.claim({ sessionId: 's1', accountId: 'acc1', limit: first, nowMs: T0 }).allowed).toBe(true);
    // While the prior reset window has not elapsed yet, jitter stays deduplicated.
    expect(ledger.claim({ sessionId: 's1', accountId: 'acc1', limit: distinctAfterElapsed, nowMs: T0 + 30_000 }))
      .toMatchObject({ allowed: false, reason: 'same_reset_window' });
    // Once the prior retryAtMs has passed, a genuinely distinct native episode must notify.
    expect(ledger.claim({ sessionId: 's1', accountId: 'acc1', limit: distinctAfterElapsed, nowMs: T0 + 61_000 }))
      .toMatchObject({ allowed: true });
    // Re-observing the same new episode stays suppressed.
    expect(ledger.claim({ sessionId: 's1', accountId: 'acc1', limit: distinctAfterElapsed, nowMs: T0 + 62_000 }))
      .toMatchObject({ allowed: false, reason: 'duplicate_episode' });
  });
});

describe('claimFirstPromptTimeoutNotice', () => {
  it('allows only one startup timeout warning per real user turn', () => {
    const ds = makeBaseDs();
    expect(claimFirstPromptTimeoutNotice(ds, 'om_user_1')).toBe(true);
    expect(claimFirstPromptTimeoutNotice(ds, 'om_user_1')).toBe(false);
    expect(claimFirstPromptTimeoutNotice(ds, 'om_user_2')).toBe(true);
  });
});

describe('worker-pool auxiliary notice gating integration', () => {
  async function setupPoolHarness() {
    const root = mkdtempSync(join(tmpdir(), 'botmux-aux-gate-'));
    const previousDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(root, 'data');

    const { registerBot } = await import('../src/bot-registry.js');
    const sessionStore = await import('../src/services/session-store.js');
    const { stageSessionTurnInbound, recordSessionTurnInput } = await import('../src/services/session-turns.js');
    const {
      __testOnly_resetAuxNoticeState,
      __testOnly_setupWorkerHandlers,
      initWorkerPool,
      resetUsageLimitForNewTurn,
      setActiveSessionsRegistry,
    } = await import('../src/core/worker-pool.js');

    const app = `aux_gate_${Math.random().toString(36).slice(2, 10)}`;
    registerBot({
      larkAppId: app,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_owner'],
      disableStreamingCard: true,
    } as never);
    sessionStore.init(app);
    __testOnly_resetAuxNoticeState();

    const replies: Array<{ root: string; content: string; type: string }> = [];
    initWorkerPool({
      sessionReply: async (r: string, content: string, type: string) => {
        replies.push({ root: r, content, type });
        return `om_${replies.length}`;
      },
      getSessionWorkingDir: () => root,
      getActiveCount: () => 1,
      closeSession: () => {},
    } as never);

    const session = sessionStore.createSession('oc_aux', 'om_aux_root', 'aux gate test', 'group', 'thread');
    session.ownerOpenId = 'ou_owner';
    sessionStore.updateSession(session);
    const worker = Object.assign(new EventEmitter(), {
      killed: false,
      pid: 6262,
      send: vi.fn(() => true),
      kill: vi.fn(() => { worker.killed = true; return true; }),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    const ds: any = {
      session,
      larkAppId: app,
      chatId: session.chatId,
      chatType: 'group',
      scope: 'thread',
      worker,
      workerPort: 9876,
      workerReady: true,
      cliReady: true,
      spawnedAt: Date.now() - 60_000,
      lastMessageAt: Date.now() - 30_000,
    };
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    __testOnly_setupWorkerHandlers(ds, worker as never);

    cleanups.push(() => {
      __testOnly_resetAuxNoticeState();
      setActiveSessionsRegistry(new Map());
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
      rmSync(root, { recursive: true, force: true });
    });

    const flush = async () => {
      for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0));
    };

    const recordTurn = (turnId: string, via: 'lark' | 'trigger', senderType: 'user' | 'bot' = 'user') => {
      stageSessionTurnInbound(process.env.SESSION_DATA_DIR!, session.sessionId, turnId, {
        via,
        messageId: turnId,
        text: via === 'trigger' ? 'internal settlement / recovery note' : 'please check',
        ...(via === 'lark' ? { sender: { type: senderType, openId: 'ou_owner' } } : {}),
        placement: { kind: 'thread', rootMessageId: 'om_aux_root' },
      });
      recordSessionTurnInput({
        dataDir: process.env.SESSION_DATA_DIR!,
        sessionId: session.sessionId,
        turnId,
        sourceTurnIds: [turnId],
        input: via === 'trigger' ? 'internal settlement / recovery note' : 'please check',
        cliId: 'antigravity',
      });
    };

    return { ds, worker, replies, flush, recordTurn, resetUsageLimitForNewTurn };
  }

  it('cold-start after settlement receiving internal trigger past 90s keeps queue quiet with zero group messages', async () => {
    const { worker, replies, flush, recordTurn } = await setupPoolHarness();
    recordTurn('trg_settled_followup', 'trigger');

    worker.emit('message', {
      type: 'user_notify',
      kind: 'first_prompt_timeout',
      turnId: 'trg_settled_followup',
      dispatchAttempt: 1,
      message: 'Antigravity 启动超过 90 秒仍处于加载/等待状态',
    });
    await flush();
    expect(replies).toEqual([]);

    // Same gate also keeps un-kinded generic notices silent for unknown origin.
    worker.emit('message', {
      type: 'user_notify',
      message: 'generic unattributed notice',
    });
    await flush();
    expect(replies).toEqual([]);
  });

  it('real human turn emits first_prompt_timeout exactly once even on repeated checks', async () => {
    const { worker, replies, flush, recordTurn } = await setupPoolHarness();
    recordTurn('om_human_wait', 'lark', 'user');

    for (let i = 0; i < 3; i++) {
      worker.emit('message', {
        type: 'user_notify',
        kind: 'first_prompt_timeout',
        turnId: 'om_human_wait',
        dispatchAttempt: 1,
        message: 'Antigravity 启动超过 90 秒仍处于加载/等待状态',
      });
      await flush();
    }
    expect(replies.filter(r => r.type === 'text')).toHaveLength(1);
  });

  it('suppresses internal trigger quota spam and deduplicates fluctuating countdowns across turns for a human', async () => {
    const { ds, worker, replies, flush, recordTurn, resetUsageLimitForNewTurn } = await setupPoolHarness();
    recordTurn('trg_internal_quota', 'trigger');
    recordTurn('om_human_quota_1', 'lark', 'user');
    recordTurn('om_human_quota_2', 'lark', 'user');

    const baseReset = Date.now() + 2 * 3600_000;
    const internalLimit: CliUsageLimitState = {
      limited: true,
      kind: 'usage',
      retryAtMs: baseReset,
      retryLabel: '2h00m00s',
      retryReady: false,
      source: 'antigravity-native-log',
      nativeEpisodeKey: 'log:E1225 17:17:00.000000',
    };
    worker.emit('message', {
      type: 'screen_update',
      content: 'quota reached',
      status: 'limited',
      usageLimit: internalLimit,
      turnId: 'trg_internal_quota',
    });
    await flush();
    expect(replies.filter(r => r.type === 'text')).toEqual([]);

    // First real human hit posts once.
    resetUsageLimitForNewTurn(ds);
    ds.lastScreenStatus = 'working';
    worker.emit('message', {
      type: 'screen_update',
      content: 'quota reached',
      status: 'limited',
      usageLimit: { ...internalLimit, retryLabel: '1h59m30s' },
      turnId: 'om_human_quota_1',
    });
    await flush();
    expect(replies.filter(r => r.type === 'text')).toHaveLength(1);

    // Second real human turn during the exact same exhausted window with a
    // shifted countdown label must stay deduplicated even after resetUsageLimitForNewTurn.
    resetUsageLimitForNewTurn(ds);
    ds.lastScreenStatus = 'working';
    worker.emit('message', {
      type: 'screen_update',
      content: 'quota reached',
      status: 'limited',
      usageLimit: { ...internalLimit, retryAtMs: baseReset + 10_000, retryLabel: '1h57m10s' },
      turnId: 'om_human_quota_2',
    });
    await flush();
    expect(replies.filter(r => r.type === 'text')).toHaveLength(1);
  });

  it('gates restart_interruption and backend-outage notices against durable turns.sqlite trigger vs human provenance', async () => {
    const { ds, worker, replies, flush, recordTurn } = await setupPoolHarness();
    const { __testOnly_resetBackendOutage } = await import('../src/core/worker-pool.js');
    __testOnly_resetBackendOutage(
      { serverUp: async () => false },
      { gatherMs: 20, gatherJitterMs: 0, cardGraceMs: 0, serverBackoffMs: [50], summarySettleMs: 500 },
    );
    cleanups.push(() => __testOnly_resetBackendOutage());

    recordTurn('trg_durable_ri', 'trigger');
    recordTurn('om_durable_human_ri', 'lark', 'user');

    // Internal trigger carrying topic root in replyTargets must still be blocked by durable turns.sqlite.
    ds.session.replyTargets = {
      trg_durable_ri: {
        rootMessageId: 'om_aux_root',
        senderOpenId: 'ou_owner',
        participants: [{ openId: 'ou_owner', isBot: false }],
        updatedAt: new Date().toISOString(),
      },
    };
    worker.emit('message', {
      type: 'user_notify',
      kind: 'restart_interruption',
      turnId: 'trg_durable_ri',
      message: '⚠️ 会话刚刚重启（内部触发）',
    });
    await flush();
    expect(replies).toEqual([]);

    // Durable human turn is delivered.
    worker.emit('message', {
      type: 'user_notify',
      kind: 'restart_interruption',
      turnId: 'om_durable_human_ri',
      message: '⚠️ 会话刚刚重启（真人消息）',
    });
    await flush();
    expect(replies.filter(r => r.type === 'text')).toHaveLength(1);

    // Same durable turns.sqlite check applies to in-flight backend-outage cards.
    ds.lastScreenStatus = 'working';
    ds.currentTurnId = 'trg_durable_ri';
    ds.lastScreenTurnId = 'trg_durable_ri';
    worker.emit('message', {
      type: 'claude_exit',
      code: null,
      signal: null,
      turnId: 'trg_durable_ri',
      backendLost: { backend: 'hc', kind: 'gone', socketName: '/tmp/aux-gate/botmux.sock' },
    });
    await flush();
    expect(replies.filter(r => r.type === 'interactive')).toEqual([]);
  });
});
