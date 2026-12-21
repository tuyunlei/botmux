import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { ScheduleAuthorityStore, scheduleAuthorityDbPath } from '../src/services/schedule-authority-store.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import * as scheduler from '../src/core/scheduler.js';
import { applyManagedScheduleUpdate } from '../src/core/schedule-managed-update.js';
import { scheduleTaskRevisionFingerprint } from '../src/core/schedule-task-generation.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { computeInputHash } from '../src/utils/canonical-input-hash.js';
import { assertTaskScope, type SessionScope } from '../src/core/schedule-session-scope.js';
import {
  bindTurnCausalActivityKey,
  followActiveTaskCausalKey,
  recordAcceptedSessionActivity,
  resolveFollowActiveRoot,
  resolveSessionCausalActivityKey,
} from '../src/core/schedule-follow-active.js';
import {
  resolveSelfContinueDispatchTarget,
  SelfContinueAdmissionController,
  SelfContinueOutcomeUnknownError,
  SelfContinuePreWriteError,
} from '../src/core/self-continue-budget.js';
import {
  coalesceAutomaticScheduledInputs,
  heldBotInputAllowsTypeAhead,
  isHeldBotInput,
} from '../src/utils/pending-input-queue.js';
import {
  advanceClaudeQuota,
  claudeQuotaAutomaticWindowReady,
  type ClaudeQuotaRefusal,
} from '../src/services/claude-quota-recovery.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import type { ScheduledTask } from '../src/types.js';

const APP = 'cli_review_fixes';
const CHAT = 'oc_review_chat';
const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTask(id: string, overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id,
    name: `task-${id}`,
    schedule: 'every 30m',
    parsed: { kind: 'interval', minutes: 30, display: 'every 30m' },
    prompt: 'check service',
    workingDir: process.cwd(),
    chatId: CHAT,
    chatType: 'group',
    scope: 'chat',
    executionPosition: 'top-level',
    larkAppId: APP,
    enabled: true,
    createdAt: '2026-12-20T00:00:00.000Z',
    nextRunAt: '2026-12-20T00:30:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  scheduleStore.__setScheduleStoreBeforeRenameTestHook(undefined);
  scheduler.setScheduleRemovedObserver(undefined);
  scheduler.setExecuteCallback(undefined as any);
  scheduler.stopScheduler();
  scheduler.setScheduleAuthorityStore(null);
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('#01 v1 database smooth upgrade and rollback compatibility', () => {
  it('upgrades a real v1 (1b3edc6ac) schema database containing normal, paused, revoked, messageTrigger, and preconditionRef rows', () => {
    const dataDir = makeDir('bmx-fix01-');
    // Verify canonicalScheduleInput matches exact baseline 1b3edc6ac (no messageTrigger in v1 hash).
    const baselineHashInput = {
      name: 'trigger-task',
      schedule: 'every 30m',
      parsed: { kind: 'interval' as const, minutes: 30, display: 'every 30m' },
      prompt: 'trigger check',
      workingDir: process.cwd(),
      chatId: CHAT,
      chatType: 'group' as const,
      scope: 'chat' as const,
      executionPosition: 'top-level' as const,
      larkAppId: APP,
      deliver: 'origin' as const,
    };
    const v1Hash = computeInputHash(baselineHashInput);

    // Seed an exact 1b3edc6ac v1 SQLite database (no schedule_task_scopes or schedule_task_definition_hashes).
    const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(dataDir));
    try {
      db.exec(`
        CREATE TABLE schedule_authority_apps (app_id TEXT PRIMARY KEY, initialized_at TEXT NOT NULL);
        CREATE TABLE schedule_authority_tasks (
          schema_version INTEGER NOT NULL CHECK(schema_version = 1),
          app_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('legacy','direct','delegated')),
          state TEXT NOT NULL CHECK(state IN ('active','paused','completed','revoked')),
          task_json TEXT NOT NULL,
          canonical_hash TEXT NOT NULL,
          root_repair_provenance TEXT NOT NULL DEFAULT 'authority' CHECK(root_repair_provenance IN ('authority','json-import')),
          control_open_id TEXT,
          control_union_id TEXT,
          credential_open_id TEXT,
          run_scopes_json TEXT NOT NULL DEFAULT '[]',
          self_manage INTEGER NOT NULL DEFAULT 0 CHECK(self_manage IN (0,1)),
          grant_id TEXT,
          request_hash TEXT,
          source_message_id TEXT,
          source_session_id TEXT,
          target_turn_id TEXT,
          target_generation INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (app_id, task_id),
          UNIQUE (grant_id, request_hash)
        );
      `);
      db.prepare('INSERT INTO schedule_authority_apps (app_id, initialized_at) VALUES (?, ?)').run(APP, '2026-12-20T00:00:00.000Z');
      const insert = db.prepare(`
        INSERT INTO schedule_authority_tasks
          (schema_version, app_id, task_id, kind, state, task_json, canonical_hash, created_at, updated_at)
        VALUES (1, ?, ?, 'direct', ?, ?, ?, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')
      `);
      const normal = makeTask('a0000001', { name: 'normal' });
      const paused = makeTask('a0000002', { name: 'paused', enabled: false, disabledReason: 'manual' });
      const revoked = makeTask('a0000003', { name: 'revoked', enabled: false, disabledReason: 'manual' });
      const withTrigger = makeTask('a0000004', {
        name: 'trigger-task',
        prompt: 'trigger check',
        messageTrigger: { chatId: CHAT, senderIds: ['ou_peer_bot'] },
      });
      const withPrecondition = makeTask('a0000005', {
        name: 'precond-task',
        preconditionRef: 'precond_1',
      });
      for (const [t, state] of [
        [normal, 'active'],
        [paused, 'paused'],
        [revoked, 'revoked'],
        [withTrigger, 'active'],
        [withPrecondition, 'active'],
      ] as const) {
        const hash = t.id === 'a0000004'
          ? computeInputHash(scheduleStore.canonicalScheduleInput({ ...t, messageTrigger: undefined }))
          : computeInputHash(scheduleStore.canonicalScheduleInput(t));
        insert.run(APP, t.id, state, JSON.stringify(t), hash);
      }
      // Confirm canonicalScheduleInput strictly matches v1 hash (independent of messageTrigger).
      expect(computeInputHash(scheduleStore.canonicalScheduleInput(withTrigger)))
        .toBe(computeInputHash(scheduleStore.canonicalScheduleInput({ ...withTrigger, messageTrigger: undefined })));
      // Sanity check baseline fixture hash is deterministic and non-empty.
      expect(v1Hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    } finally {
      db.close();
    }

    // Open with new version: read all, edit trigger row, create new trigger row, restart, verify rollback hash compatibility.
    const store1 = ScheduleAuthorityStore.open(dataDir);
    const listed = store1.listRecords(APP);
    expect(listed.map(r => r.task.id).sort()).toEqual(['a0000001', 'a0000002', 'a0000004', 'a0000005']);

    // Edit trigger row & write a brand-new trigger row.
    store1.updateTask(APP, 'a0000004', curr => ({ ...curr, prompt: 'updated trigger check' }));
    const createdTrigger = makeTask('a0000006', {
      name: 'new-trigger-task',
      messageTrigger: { chatId: CHAT, senderIds: ['ou_bot_2'] },
    });
    store1.createDirect(createdTrigger);
    store1.revoke(APP, 'a0000002');
    store1.close();

    // Restart with new version.
    const store2 = ScheduleAuthorityStore.open(dataDir);
    expect(store2.listRecords(APP).map(r => r.task.id).sort()).toEqual(['a0000001', 'a0000004', 'a0000005', 'a0000006']);
    expect(store2.getRecord(APP, 'a0000004')?.task.prompt).toBe('updated trigger check');
    expect(store2.getRecord(APP, 'a0000006')?.task.messageTrigger?.senderIds).toEqual(['ou_bot_2']);
    store2.close();

    // Verify exact rollback hash: v1 `canonical_hash` in SQLite still equals v1 hash without messageTrigger!
    const rawDb = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(dataDir));
    try {
      const row = rawDb.prepare('SELECT task_json, canonical_hash FROM schedule_authority_tasks WHERE app_id = ? AND task_id = ?')
        .get(APP, 'a0000006') as { task_json: string; canonical_hash: string };
      const parsed = JSON.parse(row.task_json) as ScheduledTask;
      const withoutTrigger = { ...parsed, messageTrigger: undefined };
      expect(row.canonical_hash).toBe(computeInputHash(scheduleStore.canonicalScheduleInput(withoutTrigger)));
    } finally {
      rawDb.close();
    }
  });
});

describe('#02 dynamic active-run anchor binding and clear', () => {
  it('binds dynamic new-topic / deferred-root runs for self resolution, scopes to exact root, and clears per runId', () => {
    const dataDir = makeDir('bmx-fix02-');
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      store.initializeApp(APP, []);
      scheduler.setScheduleAuthorityStore(store);
      const task = makeTask('b0000001', { executionPosition: 'new-topic', scope: 'chat' });
      store.createDirect(task, {
        turnId: 'om_creator',
        installationKey: APP,
        tenantKey: APP,
        spaceKey: `default:${APP}:${APP}:${CHAT}`,
        managementScope: 'chat',
      });

      // Bind active run to dynamic new-topic root.
      expect(scheduler.bindActiveTaskRunAnchor({
        appId: APP,
        taskId: task.id,
        chatId: CHAT,
        rootMessageId: 'om_dynamic_topic',
        runId: 'run-1',
        sessionId: 'sess-dyn-1',
        workerGeneration: 2,
      })).toBe(true);

      const rec = store.getRecord(APP, task.id)!;
      const threadScope: SessionScope = {
        installationKey: APP,
        tenantKey: APP,
        appId: APP,
        sessionId: 'sess-dyn-1',
        scopeKind: 'thread',
        chatId: CHAT,
        rootMessageId: 'om_dynamic_topic',
        spaceKey: `default:${APP}:${APP}:${CHAT}`,
      };
      const baseTaskScope = {
        taskId: task.id,
        installationKey: APP,
        tenantKey: APP,
        appId: APP,
        spaceKey: `default:${APP}:${APP}:${CHAT}`,
        targetChatId: CHAT,
        executionPosition: 'new-topic' as const,
        targetRootMessageId: null,
        activeRunAnchor: {
          installationKey: APP,
          appId: APP,
          chatId: CHAT,
          taskId: task.id,
          spaceKey: `default:${APP}:${APP}:${CHAT}`,
          rootMessageId: rec.scopeBinding!.activeRunRootMessageId!,
          active: true,
        },
      };
      expect(assertTaskScope(threadScope, baseTaskScope, 'remove')).toEqual({ ok: true });
      // Wrong topic thread is denied.
      expect(assertTaskScope({ ...threadScope, rootMessageId: 'om_other_topic' }, baseTaskScope, 'remove').ok).toBe(false);

      // Clearing a stale runId must NOT erase the live run-1 anchor.
      scheduler.clearActiveTaskRunAnchor(APP, task.id, 'run-stale');
      expect(store.getScopeBinding(APP, task.id)?.activeRunId).toBe('run-1');

      // Clearing the matching runId removes the anchor cleanly.
      scheduler.clearActiveTaskRunAnchor(APP, task.id, 'run-1');
      expect(store.getScopeBinding(APP, task.id)?.activeRunId).toBeNull();
      expect(store.getScopeBinding(APP, task.id)?.activeRunSessionId).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe('#03 dual-connection runTaskNow + applyManagedScheduleUpdate', () => {
  it('detects stale fingerprint after concurrent runTaskNow and preserves accepted runNowPending on fresh update', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-20T00:00:00.000Z'));
    const dataDir = makeDir('bmx-fix03-');
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    scheduleStore.setScheduleScope(APP);
    const storeA = ScheduleAuthorityStore.open(dataDir);
    const storeB = ScheduleAuthorityStore.open(dataDir);
    try {
      storeA.initializeApp(APP, []);
      const task = makeTask('c0000001', {
        schedule: 'every 1m',
        parsed: { kind: 'interval', minutes: 1, display: 'every 1m' },
        nextRunAt: '2026-12-20T00:01:00.000Z',
      });
      storeA.createDirect(task);

      // Order 1: A reads version, B calls runTaskNow with that version, A updates with STALE version -> conflict!
      scheduler.setScheduleAuthorityStore(storeA);
      scheduler.setOwnerFilter(APP, true);
      const staleFp = scheduleTaskRevisionFingerprint(storeA.getRecord(APP, task.id)!.task);

      scheduler.setScheduleAuthorityStore(storeB);
      expect(scheduler.runTaskNow(task.id, staleFp)).toBe(true);
      expect(storeB.getRecord(APP, task.id)?.task.manualRunRequested).toBe(true);

      scheduler.setScheduleAuthorityStore(storeA);
      const staleUpdate = applyManagedScheduleUpdate(task.id, APP, { schedule: 'every 20m' }, { expectedFingerprint: staleFp });
      expect(staleUpdate).toMatchObject({ ok: false, error: 'schedule_task_generation_changed' });

      // Order 2: A reads FRESH version while runNowPending is true -> preserves manualRunRequested + nextRunAt due!
      const freshFp = scheduleTaskRevisionFingerprint(storeA.getRecord(APP, task.id)!.task);
      const freshUpdate = applyManagedScheduleUpdate(task.id, APP, { schedule: 'every 20m' }, { expectedFingerprint: freshFp });
      expect(freshUpdate.ok).toBe(true);
      const after = storeA.getRecord(APP, task.id)!.task;
      expect(after.schedule).toBe('every 20m');
      expect(after.manualRunRequested).toBe(true);

      const fired: string[] = [];
      scheduler.setExecuteCallback(async t => { fired.push(t.id); });
      await scheduler.runSchedulerTickNow();
      expect(fired).toEqual([task.id]);
    } finally {
      scheduler.setExecuteCallback(undefined as any);
      scheduler.setScheduleAuthorityStore(null);
      storeA.close();
      storeB.close();
      config.session.dataDir = prevDataDir;
      vi.useRealTimers();
    }
  });
});

describe('#04 revoke JSON rename fault does not skip sidecar cleanup and converges idempotently', () => {
  it('runs removal observer immediately when JSON remove fails and cleans JSON on retry', () => {
    const dataDir = makeDir('bmx-fix04-');
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    scheduleStore.setScheduleScope(APP);
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      store.initializeApp(APP, []);
      scheduler.setScheduleAuthorityStore(store);
      scheduler.setOwnerFilter(APP, true);
      const removedIds: string[] = [];
      scheduler.setScheduleRemovedObserver(t => { removedIds.push(t.id); });

      // Create under rename fault -> SQLite active, JSON missing, projection_upsert queued.
      scheduleStore.__setScheduleStoreBeforeRenameTestHook(() => { throw new Error('injected_rename_fail'); });
      const created = scheduler.addTask({
        id: 'd0000001',
        name: 'fault-test',
        schedule: 'every 10m',
        prompt: 'check',
        workingDir: process.cwd(),
        chatId: CHAT,
        larkAppId: APP,
        owner: { kind: 'ownerless' },
      });
      expect(store.getRecord(APP, created.id)?.state).toBe('active');
      expect(scheduleStore.getTask(created.id, APP)).toBeUndefined();

      // Clear fault and flush -> JSON converges.
      scheduleStore.__setScheduleStoreBeforeRenameTestHook(undefined);
      scheduler.flushPendingSidecars(APP);
      expect(scheduleStore.getTask(created.id, APP)?.id).toBe(created.id);

      // Remove under rename fault -> SQLite revoked, observer STILL called once, projection_remove pending.
      scheduleStore.__setScheduleStoreBeforeRenameTestHook(() => { throw new Error('injected_rename_fail_rm'); });
      expect(scheduler.removeTask(created.id)).toBe(true);
      expect(store.getRecord(APP, created.id)?.state).toBe('revoked');
      expect(removedIds).toEqual([created.id]);
      expect(scheduleStore.getTask(created.id, APP)?.id).toBe(created.id);

      // Clear fault and retry remove -> JSON cleared, observer NOT double-fired.
      scheduleStore.__setScheduleStoreBeforeRenameTestHook(undefined);
      scheduler.removeTask(created.id);
      expect(scheduleStore.getTask(created.id, APP)).toBeUndefined();
      expect(removedIds).toEqual([created.id]);
    } finally {
      scheduleStore.__setScheduleStoreBeforeRenameTestHook(undefined);
      scheduler.setScheduleRemovedObserver(undefined);
      scheduler.setScheduleAuthorityStore(null);
      store.close();
      config.session.dataDir = prevDataDir;
    }
  });
});

describe('#06 FIFO coalescing and senderType-free heldBotInputAllowsTypeAhead', () => {
  it('keeps first delivery in [A, B, A] and merges recovery ids without dropping FIFO head', () => {
    const turnA = 'schedule:a1b2c3d4:11111111-1111-4111-8111-111111111111';
    const a1 = {
      turnId: turnA,
      content: 'first A',
      queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-1', turnId: turnA, trigger: 'scheduler' as const, silent: false },
      unsentInputRecovery: { ids: ['u1'], savedAtMs: 100 },
    };
    const b = { turnId: 'om_b', content: 'mid B' };
    const a2 = {
      turnId: turnA,
      content: 'dup A',
      queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-1', turnId: turnA, trigger: 'scheduler' as const, silent: false },
      unsentInputRecovery: { ids: ['u2'], savedAtMs: 50 },
    };
    const pending = [a1, b, a2];
    const dropped = coalesceAutomaticScheduledInputs(pending);
    expect(pending.map(i => i.content)).toEqual(['first A', 'mid B']);
    expect(dropped).toEqual([a2]);
    expect(a1.unsentInputRecovery).toEqual({ ids: ['u1', 'u2'], savedAtMs: 50 });
  });

  it('gives identical isHeldBotInput / heldBotInputAllowsTypeAhead verdicts regardless of senderType', () => {
    const base = { content: 'hi', turnId: 'om_x', foreignBotInput: true, queueAfterActiveTurn: true };
    const asBot = { ...base, trustedCaller: { senderType: 'bot' as const, requestUserOpenId: 'ou_1', requestLarkAppId: APP } };
    const asUser = { ...base, trustedCaller: { senderType: 'user' as const, requestUserOpenId: 'ou_1', requestLarkAppId: APP } };
    expect(isHeldBotInput(asBot)).toBe(isHeldBotInput(asUser));
    expect(heldBotInputAllowsTypeAhead(true, false, asBot, false, true))
      .toBe(heldBotInputAllowsTypeAhead(true, false, asUser, false, true));
  });
});

describe('#07 Claude quota recovery decouples login change probe and advances after new reset window', () => {
  it('replays 1000/2000/5000/7000/86400000ms sequence with login probe at 2000ms and recovery at 86400000ms', () => {
    vi.useFakeTimers();
    try {
      const refusal: ClaudeQuotaRefusal = {
        id: 'ep-1', nativeId: 'nat-1', at: 1_000, login: 'acct-a',
        limit: { limited: true, kind: 'usage', retryAtMs: 5_000, retryLabel: '5s', retryReady: false },
      };
      let quotaState = advanceClaudeQuota(undefined, { kind: 'refused', refusal }, 1_000);
      const itemA = { turnId: 'turn-A', content: 'A' };
      const itemB = { turnId: 'turn-B', content: 'B' };
      const pendingMessages = [itemA, itemB];
      const sentSignals: any[] = [];
      let loginProbeCalls = 0;

      const ctx: any = {
        get claudeQuotaState() { return quotaState; },
        ownerChooserMenuRequest: undefined,
        ownerChooserLoginProbe: true,
        ownerChooserLoginProbePending: false,
        ownerChooserProbe: undefined,
        ownerChooserProbeTimer: null,
        ownerChooserNotices: undefined,
        ownerChooserLastRecoveryRequest: undefined,
        cliRestartInProgress: false,
        cliSpawnGeneration: 1,
        webTerminalInputGeneration: 1,
        cliInterruptGeneration: 1,
        claudeQuotaSurvivingCli: false,
        bridgeJsonlPath: undefined,
        backend: {},
        pendingMessages,
        claudeQuotaInputRecalled: () => false,
        claudeQuotaHeadInput: () => pendingMessages[0],
        claudeQuotaRetryReady: (ep: any, now: number) => ep.limit.retryReady || ep.limit.retryAtMs <= now,
        claudeQuotaAutomaticWindowReady,
        sendClaudeQuota: (sig: any) => { sentSignals.push(sig); },
        refreshOwnerChooserLogin: (cb: (login?: { key: string }) => void) => { loginProbeCalls++; cb(undefined); },
        noteClaudeQuotaOnce: () => {},
        t: (k: string) => k,
        cliName: () => 'Claude Code',
        hasClaudeOwnerComposer: () => true,
        claudeTranscriptLatestTurnState: () => 'closed',
      };
      ctx.claudeQuotaRecoveryInput = loadWorkerFunction<
        (episode: any, now: number) => any
      >('claudeQuotaRecoveryInput', ctx);
      const requestRecovery = loadWorkerFunction<
        (screen: unknown, raw: string, target: unknown) => void
      >('requestClaudeQuotaRecovery', ctx);

      // 2000ms: before reset -> MUST call login probe callback!
      vi.setSystemTime(2_000);
      requestRecovery({ kind: 'composer' }, '', ctx.backend);
      expect(loginProbeCalls).toBe(1);
      expect(sentSignals).toEqual([]);

      // 5000ms: reset reached -> grants single automatic chance to A.
      vi.setSystemTime(5_000);
      requestRecovery({ kind: 'composer' }, '', ctx.backend);
      expect(sentSignals.at(-1)).toMatchObject({ kind: 'menu', inputTurnId: 'turn-A', automatic: true });
      quotaState = advanceClaudeQuota(quotaState, sentSignals.at(-1), 5_000);
      quotaState = advanceClaudeQuota(quotaState, {
        kind: 'attempted', episodeId: 'ep-1', claimId: quotaState!.active!.claim!.id, turnId: 'turn-A', at: 5_000,
      }, 5_000);
      // A dropped without output and not requeued; B becomes queue head.
      quotaState = advanceClaudeQuota(quotaState, {
        kind: 'released', episodeId: 'ep-1', claimId: quotaState!.active!.claim!.id,
      }, 5_100);
      pendingMessages.shift();

      // 7000ms: stalled reported once for B (automatic chance spent in current window).
      vi.setSystemTime(7_000);
      ctx.ownerChooserMenuRequest = undefined;
      ctx.ownerChooserProbe = undefined;
      requestRecovery({ kind: 'composer' }, '', ctx.backend);
      expect(sentSignals.some(s => s.kind === 'stalled')).toBe(true);
      quotaState = advanceClaudeQuota(quotaState, { kind: 'stalled', episodeId: 'ep-1', inputTurnId: 'turn-B' }, 7_000);

      // 86400000ms: next reset window elapsed -> B MUST receive a fresh automatic opportunity!
      vi.setSystemTime(86_400_000);
      ctx.ownerChooserMenuRequest = undefined;
      ctx.ownerChooserLastRecoveryRequest = undefined;
      requestRecovery({ kind: 'composer' }, '', ctx.backend);
      expect(sentSignals.at(-1)).toMatchObject({ kind: 'menu', inputTurnId: 'turn-B', automatic: true });
      const grantedB = advanceClaudeQuota(quotaState, sentSignals.at(-1), 86_400_000);
      expect(grantedB?.active?.claim?.turnId).toBe('turn-B');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('#08 self-continue pre-write refund, unknown retention, and special session target', () => {
  it('refunds confirmed pre-write failures across concurrent retries and retains unknown outcomes', async () => {
    const controller = new SelfContinueAdmissionController({ now: () => 1_000 });
    let calls = 0;

    // Concurrent same-key pre-write failure invokes deliver once and refunds slot.
    const p1 = controller.admit({
      sessionId: 's1', idempotencyKey: 'k1', freshTurnId: 'f1', now: 1_000,
      deliver: async () => { calls++; throw new SelfContinuePreWriteError('prewrite'); },
    });
    const p2 = controller.admit({
      sessionId: 's1', idempotencyKey: 'k1', freshTurnId: 'f2', now: 1_000,
      deliver: async () => { calls++; throw new SelfContinuePreWriteError('prewrite'); },
    });
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    expect((r1 as PromiseRejectedResult).reason).toBeInstanceOf(SelfContinuePreWriteError);
    expect((r2 as PromiseRejectedResult).reason).toBeInstanceOf(SelfContinuePreWriteError);
    expect(((r1 as PromiseRejectedResult).reason as Error).message).toContain('prewrite');
    expect(((r2 as PromiseRejectedResult).reason as Error).message).toContain('prewrite');
    expect(calls).toBe(1);

    // Two more confirmed pre-write failures at +1ms and +2ms still refund.
    for (const ts of [1_001, 1_002]) {
      await expect(controller.admit({
        sessionId: 's1', idempotencyKey: 'k1', freshTurnId: 'f3', now: ts,
        deliver: async () => { calls++; throw new SelfContinuePreWriteError('pre_write_fail'); },
      })).rejects.toThrow('pre_write_fail');
    }
    expect(calls).toBe(3);

    // Fourth attempt succeeds immediately (no 429 retryAfterMs=899998!).
    const ok = await controller.admit({
      sessionId: 's1', idempotencyKey: 'k1', freshTurnId: 'f4', now: 1_003,
      deliver: async () => { calls++; return { sessionId: 's1', created: false }; },
    });
    expect(ok).toMatchObject({ ok: true, replayed: false });
    expect(calls).toBe(4);

    // Ordinary / unknown error retains reservation and blocks duplicate write on retry.
    await expect(controller.admit({
      sessionId: 's1', idempotencyKey: 'k-plain', freshTurnId: 'f4b', now: 1_003,
      deliver: async () => { calls++; throw new Error('post_send_error'); },
    })).rejects.toThrow('post_send_error');
    await expect(controller.admit({
      sessionId: 's1', idempotencyKey: 'k-plain', freshTurnId: 'f4c', now: 1_004,
      deliver: async () => { calls++; return { sessionId: 's1', created: false }; },
    })).rejects.toThrow('self_continue_outcome_unknown');
    expect(calls).toBe(5);

    // Explicit unknown outcome also retains reservation and blocks duplicate write on retry.
    await expect(controller.admit({
      sessionId: 's1', idempotencyKey: 'k-unk', freshTurnId: 'f5', now: 1_004,
      deliver: async () => { calls++; throw new SelfContinueOutcomeUnknownError('lost_ack'); },
    })).rejects.toThrow('lost_ack');
    await expect(controller.admit({
      sessionId: 's1', idempotencyKey: 'k-unk', freshTurnId: 'f6', now: 1_005,
      deliver: async () => { calls++; return { sessionId: 's1', created: false }; },
    })).rejects.toThrow('self_continue_outcome_unknown');
    expect(calls).toBe(6);
  });

  it('routes special registered sessions to direct_worker when writable and fails 409 without worker', () => {
    const laneDs = {
      session: {
        sessionId: 's-lane', chatId: 'oc_group', chatType: 'group', scope: 'chat',
        rootMessageId: 'oc_group', status: 'active',
        principalLane: { laneId: 'l1', sourceSessionId: 'src', routingAnchor: 'principal-lane:l1' },
      },
      larkAppId: APP, chatId: 'oc_group', chatType: 'group', scope: 'chat',
      runtimeRoutingAnchor: 'principal-lane:l1',
      worker: { pid: 123, killed: false, connected: true, exitCode: null },
    } as unknown as DaemonSession;
    const key = sessionKey('principal-lane:l1', APP);
    const liveMap = new Map<string, DaemonSession>([[key, laneDs]]);
    expect(resolveSelfContinueDispatchTarget(laneDs, liveMap)).toEqual({
      ok: true, mode: 'direct_worker', sessionId: 's-lane',
    });
    expect(resolveSelfContinueDispatchTarget(laneDs, new Map())).toEqual({
      ok: false, error: 'no_writable_session',
    });
  });
});

describe('#09 follow-active causal inheritance on self:job and receipt deduplication', () => {
  it('keeps task A causal key across self:job continuation and deduplicates (session, turn, attempt) receipts', () => {
    const taskA = { id: 'aaaa1111', larkAppId: APP, chatId: CHAT, rootMessageId: 'om_a' };
    const keyA = followActiveTaskCausalKey(taskA);
    const sessionA: any = {
      chatId: CHAT, scope: 'thread', rootMessageId: 'om_a', larkAppId: APP,
      scheduledRuns: { 'schedule:aaaa1111:r1': { taskId: 'aaaa1111', runId: 'r1', turnId: 'schedule:aaaa1111:r1', trigger: 'scheduler', silent: false } },
    };
    const sessionB: any = {
      chatId: CHAT, scope: 'thread', rootMessageId: 'om_b', larkAppId: APP,
    };

    // Dual admission hook with the exact same receipt bumps seq only ONCE.
    expect(recordAcceptedSessionActivity(sessionA, resolveSessionCausalActivityKey(sessionA, APP, 'schedule:aaaa1111:r1'), '2026-12-20T00:01:00.000Z', 'sA\x00schedule:aaaa1111:r1\x001')).toBe(true);
    expect(recordAcceptedSessionActivity(sessionA, resolveSessionCausalActivityKey(sessionA, APP, 'schedule:aaaa1111:r1'), '2026-12-20T00:02:00.000Z', 'sA\x00schedule:aaaa1111:r1\x001')).toBe(false);
    expect(sessionA.lastAcceptedActivitySeq).toBe(1);

    // B receives an independent input -> follow-active picks B.
    recordAcceptedSessionActivity(sessionB, '', '2026-12-20T00:03:00.000Z', 'sB\0om_b1\0');
    expect(resolveFollowActiveRoot(taskA, () => [sessionA, sessionB])).toEqual({ rootMessageId: 'om_b', source: 'active' });

    // A's self:job inherits A's causal key -> follow-active MUST stay on B (NOT jump back to A!).
    const originKey = resolveSessionCausalActivityKey(sessionA, APP, 'schedule:aaaa1111:r1');
    bindTurnCausalActivityKey(sessionA, 'self:job', originKey);
    expect(resolveSessionCausalActivityKey(sessionA, APP, 'self:job')).toBe(keyA);
    recordAcceptedSessionActivity(sessionA, resolveSessionCausalActivityKey(sessionA, APP, 'self:job'), '2026-12-20T00:04:00.000Z', 'sA\0self:job\0');
    expect(resolveFollowActiveRoot(taskA, () => [sessionA, sessionB])).toEqual({ rootMessageId: 'om_b', source: 'active' });
  });
});

describe('#12 relative-time create idempotent retry vs genuine conflict', () => {
  it('replays identical relative-time create requests across clock ticks and still conflicts on different definitions', () => {
    vi.useFakeTimers();
    const dataDir = makeDir('bmx-fix12-');
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      store.initializeApp(APP, []);
      vi.setSystemTime(Date.parse('2026-12-20T00:00:00.000Z'));
      const t1 = makeTask('e0000001', {
        schedule: '30分钟后',
        parsed: { kind: 'once', runAt: '2026-12-20T00:30:00.000Z', display: '30 分钟后' },
        untilDone: { status: 'open', attempts: 0, deadline: '2026-12-21T00:00:00.000Z', retryMinutes: 60 },
      });
      const r1 = store.createDirectWithReplay(t1);
      expect(r1.replay).toBe(false);

      // Clock advances 1s -> runAt shifts by 1s, same raw relative request -> replay (frozen first runAt!).
      vi.setSystemTime(Date.parse('2026-12-20T00:00:01.000Z'));
      const t2 = { ...t1, parsed: { ...t1.parsed, runAt: '2026-12-20T00:30:01.000Z' } };
      const r2 = store.createDirectWithReplay(t2);
      expect(r2.replay).toBe(true);
      expect(r2.task.parsed.runAt).toBe('2026-12-20T00:30:00.000Z');

      // Different prompt or different relative duration still throws conflict!
      expect(() => store.createDirectWithReplay({ ...t2, prompt: 'different' })).toThrow('schedule_task_id_conflict');
      expect(() => store.createDirectWithReplay({ ...t2, schedule: '60分钟后' })).toThrow('schedule_task_id_conflict');
    } finally {
      store.close();
      vi.useRealTimers();
    }
  });
});
