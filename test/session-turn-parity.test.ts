import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as scheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { applyManagedScheduleUpdate } from '../src/core/schedule-managed-update.js';
import { coalesceAutomaticScheduledInputs, mergeQueuedCliInput } from '../src/utils/pending-input-queue.js';
import { ProposalStore } from '../src/core/plugins/events/proposal-store.js';
import { startDeliveryPlan } from '../src/core/plugins/events/proposal-contract.js';
import { canPropose, delegableFor, drainProposals, submitProposals } from '../src/core/plugins/events/proposals.js';
import { createEventObserverRuntime } from '../src/core/plugins/events/runtime.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import { proposalTtl } from '../src/core/plugins/events/policy.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { advanceClaudeQuota, claudeQuotaAutomaticWindowReady } from '../src/services/claude-quota-recovery.js';
import * as sessionStore from '../src/services/session-store.js';
import { resolveFollowActiveRoot } from '../src/core/schedule-follow-active.js';
import { createHash } from 'node:crypto';
import { sweep } from './helpers/plugin-events.js';
import { mkdirSync, renameSync } from 'node:fs';
import { scheduleRunLogPath } from '../src/services/schedule-run-log-store.js';
import {
  removeTakenUnsentInputs,
  saveUnsentInputs,
  settleTakenUnsentInputs,
  takeUnsentInputs,
  coalesceTakenUnsentInputs,
} from '../src/services/unsent-input-journal.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { scheduleTaskRevisionFingerprint, ScheduleTaskGenerationConflictError } from '../src/core/schedule-task-generation.js';
import {
  activeExecution,
  assertSessionCurrent,
  projectSessionScope,
  requireSessionAuthority,
  SessionAuthorityError,
  type SessionAuthorityRegistry,
} from '../src/core/session-authority.js';
import {
  assertCreateScope,
  assertTaskScope,
  assertUpdateScope,
  assertWorkingDirContainment,
  type SessionScope,
  type TaskScope,
} from '../src/core/schedule-session-scope.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { PrewriteBatches } from '../src/utils/prewrite-batch.js';
import { isAuthorityHoldEligibleTurn } from '../src/core/background-turn-authority.js';
import {
  followActiveTaskCausalKey,
  isTopicHumanHeld,
  pickMostRecentHumanTopic,
  recordAcceptedSessionActivity,
  type FollowActiveCandidate,
} from '../src/core/schedule-follow-active.js';
import {
  admitSelfContinue,
  SELF_CONTINUE_MAX_PER_WINDOW,
  SELF_CONTINUE_WINDOW_MS,
  type SelfContinueBudget,
} from '../src/core/self-continue-budget.js';
import { shouldQueueAfterActiveTurn } from '../src/core/trusted-session-controller.js';
import { isEligibleReplyCardTurn } from '../src/core/turn-reply-card.js';
import { allowsAbsorbedMemberReply, workerReplyRouteFor } from '../src/core/absorbed-reply-dispatch.js';
import { SILENT_REPLY_ROUTE } from '../src/core/absorbed-reply-route.js';
import type { DaemonSession } from '../src/core/types.js';
import type { ScheduledTask } from '../src/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface SourceFixture {
  readonly label: string;
  readonly turnId: string;
  readonly dispatchAttempt?: number;
  readonly sourceMessageId?: string;
}

const SOURCE_MATRIX: readonly SourceFixture[] = [
  { label: 'human-im', turnId: 'om_human_001', sourceMessageId: 'om_human_001' },
  { label: 'admitted-bot', turnId: 'om_bot_peer_001', sourceMessageId: 'om_bot_peer_001' },
  { label: 'router-message', turnId: 'trg_router_msg_001', sourceMessageId: 'om_router_src' },
  { label: 'router-reaction', turnId: 'trg_router_rxn_001' },
  { label: 'background-wake', turnId: 'bg_wake_001' },
  { label: 'agents-bridge', turnId: 'bridge_handoff_001' },
  { label: 'scheduled-run', turnId: 'schedule:a1b2c3d4:11111111-2222-3333-4444-555555555555', dispatchAttempt: 1 },
  { label: 'programmatic', turnId: 'prog_rpc_001' },
  { label: 'runas-admitted', turnId: 'runas_exec_001' },
  { label: 'callerless', turnId: 'exec_callerless_001' },
  { label: 'recovery', turnId: 'bmx-recovery-11111111-2222-3333-4444-555555555555' },
  { label: 'prefix-free-opaque', turnId: 'opaque_7f9a2c4e' },
];

function makeLiveDaemonSession(opts: {
  sessionId?: string;
  appId?: string;
  chatId?: string;
  scope?: 'chat' | 'thread' | 'p2p';
  rootMessageId?: string;
  workerGeneration?: number;
  capability?: string;
  turnId: string;
  dispatchAttempt?: number;
  workingDir?: string;
  killed?: boolean;
  connected?: boolean;
  activeExecutionState?: DaemonSession['activeExecutionState'];
  silentScheduledTurnId?: string;
}): {
  ds: DaemonSession;
  registry: SessionAuthorityRegistry;
  capability: string;
} {
  const sessionId = opts.sessionId ?? 'sess_parity';
  const appId = opts.appId ?? 'cli_app_a';
  const chatId = opts.chatId ?? 'oc_group_a';
  const scope = opts.scope ?? 'thread';
  const rootMessageId = opts.rootMessageId ?? 'om_root_a';
  const workerGeneration = opts.workerGeneration ?? 3;
  const capability = opts.capability ?? 'ab'.repeat(32);
  const worker = {
    pid: 4242,
    killed: opts.killed ?? false,
    connected: opts.connected ?? true,
    exitCode: null,
  } as unknown as DaemonSession['worker'];
  const scheduledRuns = opts.silentScheduledTurnId
    ? {
        [opts.silentScheduledTurnId]: {
          taskId: 'a1b2c3d4',
          runId: 'run-silent-1',
          turnId: opts.silentScheduledTurnId,
          trigger: 'scheduler' as const,
          silent: true,
        },
      }
    : undefined;
  const ds = {
    larkAppId: appId,
    chatId,
    chatType: scope === 'p2p' ? 'p2p' : 'group',
    scope,
    workingDir: opts.workingDir,
    worker,
    workerGeneration,
    activeExecutionState: opts.activeExecutionState,
    managedTurnOrigin: {
      capability,
      turnId: opts.turnId,
      ...(opts.dispatchAttempt !== undefined ? { dispatchAttempt: opts.dispatchAttempt } : {}),
    },
    session: {
      sessionId,
      larkAppId: appId,
      chatId,
      chatType: scope === 'p2p' ? 'p2p' : 'group',
      scope,
      rootMessageId,
      status: 'active',
      workingDir: opts.workingDir,
      workerGeneration,
      ...(scheduledRuns ? { scheduledRuns } : {}),
      turnReplyContexts: {
        [opts.turnId]: {
          target: { mode: 'thread', rootMessageId },
          ...(opts.turnId.startsWith('om_') ? { sourceMessageId: opts.turnId } : {}),
        },
      },
    },
  } as unknown as DaemonSession;
  const key = `${rootMessageId}:${appId}`;
  const activeSessions = new Map<string, DaemonSession>([[key, ds]]);
  const registry: SessionAuthorityRegistry = {
    findActiveBySessionId: id => (id === sessionId ? ds : undefined),
    activeSessions,
    activeSessionKey: s => `${s.session.rootMessageId}:${s.larkAppId}`,
    resolveInstallationKey: () => 'inst_1',
    resolveTenantKey: () => 'tenant_1',
    resolveSpaceKey: s => `default:inst_1:${s.larkAppId}:${s.chatId}`,
    isMultiTenantApp: () => false,
  };
  return { ds, registry, capability };
}

function makeTask(overrides: Partial<ScheduledTask> & Pick<ScheduledTask, 'id' | 'larkAppId' | 'chatId'>): ScheduledTask {
  return {
    name: `task-${overrides.id}`,
    prompt: 'run daily check',
    schedule: '0 * * * *',
    parsed: { kind: 'cron', expr: '0 * * * *', display: '0 * * * *' },
    workingDir: process.cwd(),
    scope: 'thread',
    enabled: true,
    chatType: 'group',
    executionPosition: 'topic',
    rootMessageId: 'om_root_a',
    createdAt: '2026-12-20T00:00:00.000Z',
    nextRunAt: '2026-12-20T01:00:00.000Z',
    ...overrides,
  } as ScheduledTask;
}

describe('single-turn session parity matrix (all sources)', () => {
  it('grants identical authority, scope, store lifecycle (>20 tasks/turn), queue, card, hold, and budget decisions across every source', () => {
    registerBot({ larkAppId: 'cli_app_a', larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_fixture'], disableStreamingCard: true });
    const dataDir = makeTempDir('bmx-parity-matrix-');
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      const baselineSnapshots: unknown[] = [];
      let budget: SelfContinueBudget | undefined;

      for (let i = 0; i < SOURCE_MATRIX.length; i++) {
        const src = SOURCE_MATRIX[i]!;
        const { ds, registry, capability } = makeLiveDaemonSession({
          turnId: src.turnId,
          dispatchAttempt: src.dispatchAttempt,
          scope: 'thread',
          rootMessageId: 'om_root_a',
        });

        const authority = requireSessionAuthority(
          {
            pathSessionId: 'sess_parity',
            originClaim: {
              capability,
              turnId: src.turnId,
              dispatchAttempt: src.dispatchAttempt,
              workerGeneration: 3,
            },
          },
          registry,
          { appId: 'cli_app_a', installationKey: 'inst_1', tenantKey: 'tenant_1' },
        );
        expect(authority.kind).toBe('session-authority');
        const scope: SessionScope = projectSessionScope(authority);
        assertSessionCurrent(authority);

        // Same-domain create (>20 tasks total inside a single turnId with no per-turn/service cap).
        const createdIds: string[] = [];
        for (let k = 0; k < 2; k++) {
          const hexId = ((i * 2 + k + 1) >>> 0).toString(16).padStart(8, '0');
          const task = makeTask({
            id: hexId,
            larkAppId: 'cli_app_a',
            chatId: 'oc_group_a',
            rootMessageId: 'om_root_a',
            executionPosition: 'topic',
          });
          expect(assertCreateScope(scope, {
            targetChatId: task.chatId,
            executionPosition: task.executionPosition,
            targetRootMessageId: task.rootMessageId,
          })).toEqual({ ok: true });
          const res = store.createDirectWithReplay(task, {
            turnId: src.turnId,
            dispatchAttempt: src.dispatchAttempt,
            sourceMessageId: src.sourceMessageId,
            sourceSessionId: ds.session.sessionId,
            targetGeneration: 3,
            installationKey: scope.installationKey,
            tenantKey: scope.tenantKey,
            spaceKey: scope.spaceKey,
            managementScope: scope.scopeKind,
            fixedRootMessageId: scope.rootMessageId,
          });
          expect(res.replay).toBe(false);
          createdIds.push(hexId);

          // Idempotent replay with same definition never creates a duplicate row.
          const replay = store.createDirectWithReplay(task, {
            turnId: src.turnId,
            dispatchAttempt: src.dispatchAttempt,
            sourceMessageId: src.sourceMessageId,
            sourceSessionId: ds.session.sessionId,
            targetGeneration: 3,
            installationKey: scope.installationKey,
            tenantKey: scope.tenantKey,
            spaceKey: scope.spaceKey,
            managementScope: scope.scopeKind,
            fixedRootMessageId: scope.rootMessageId,
          });
          expect(replay.replay).toBe(true);
        }

        const primaryId = createdIds[0]!;
        const rec = store.getRecord('cli_app_a', primaryId)!;
        expect(rec.targetTurnId).toBe(src.turnId);
        // Unprovable IM message IDs stay NULL rather than borrowing another turn's message ID.
        expect(rec.sourceMessageId).toBe(src.sourceMessageId);

        const taskScope: TaskScope = {
          taskId: primaryId,
          installationKey: 'inst_1',
          tenantKey: 'tenant_1',
          appId: 'cli_app_a',
          spaceKey: scope.spaceKey,
          targetChatId: 'oc_group_a',
          executionPosition: 'topic',
          targetRootMessageId: 'om_root_a',
        };
        const actions = ['list', 'read', 'update', 'pause', 'resume', 'run', 'done', 'remove'] as const;
        const actionOutcomes = actions.map(action => assertTaskScope(scope, taskScope, action).ok);

        const holdEligible = isAuthorityHoldEligibleTurn({
          turnId: src.turnId,
          adoptMode: false,
          provenanceIncomplete: false,
        });
        const cardEligible = isEligibleReplyCardTurn(ds, src.turnId);
        const route = workerReplyRouteFor(ds, src.turnId);
        const queued = shouldQueueAfterActiveTurn(ds, { turnId: src.turnId });

        baselineSnapshots.push({
          scopeKind: scope.scopeKind,
          actionOutcomes,
          holdEligible,
          cardEligible,
          needsReply: route.needsReply,
          queued,
        });

        // Cleanup the second task via revoke so state matches.
        expect(store.revoke('cli_app_a', primaryId, undefined, {
          sessionId: ds.session.sessionId,
          turnId: src.turnId,
          dispatchAttempt: src.dispatchAttempt,
          workerGeneration: 3,
          action: 'remove',
        })).toBe(true);
      }

      // 24 tasks created across the matrix (12 revoked above, 12 active remaining).
      expect(store.listRecords('cli_app_a')).toHaveLength(SOURCE_MATRIX.length);
      // Every single source category yields the exact same normalized decision tuple.
      const first = baselineSnapshots[0];
      for (const snap of baselineSnapshots) {
        expect(snap).toEqual(first);
      }
      expect(first).toEqual({
        scopeKind: 'thread',
        actionOutcomes: [true, true, true, true, true, true, true, true],
        holdEligible: true,
        cardEligible: true,
        needsReply: true,
        queued: false,
      });

      // Same-turn creation of 22 tasks succeeds with zero per-turn/per-owner/service cap.
      for (let k = 0; k < 22; k++) {
        const hexId = (0xaa000000 + k).toString(16).padStart(8, '0');
        store.createDirect(
          makeTask({ id: hexId, larkAppId: 'cli_app_a', chatId: 'oc_group_a', rootMessageId: 'om_root_a' }),
          {
            turnId: 'exec_same_turn_bulk',
            sourceSessionId: 'sess_parity',
            targetGeneration: 3,
            installationKey: 'inst_1',
            tenantKey: 'tenant_1',
            spaceKey: 'default:inst_1:cli_app_a:oc_group_a',
            managementScope: 'thread',
            fixedRootMessageId: 'om_root_a',
          },
        );
      }
      expect(store.listRecords('cli_app_a').filter(r => r.targetTurnId === 'exec_same_turn_bulk')).toHaveLength(22);

      // Shared self-continue budget never resets when the source changes.
      const now = 1_000_000;
      for (let k = 0; k < SELF_CONTINUE_MAX_PER_WINDOW; k++) {
        const admission = admitSelfContinue(budget, now + k * 1000);
        expect(admission.ok).toBe(true);
        if (admission.ok) budget = admission.budget;
      }
      expect(admitSelfContinue(budget, now + 5_000).ok).toBe(false);
      expect(admitSelfContinue(budget, now + SELF_CONTINUE_WINDOW_MS + 10).ok).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe('four blocking incident replays', () => {
  it('replays 14:03 background finish removing an existing owner-created schedule through scheduler, split cleanup, async observer, and revoked replay', async () => {
    const dataDir = makeTempDir('bmx-replay-1403-');
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      store.initializeApp('cli_app_a', []);
      scheduler.setScheduleAuthorityStore(store);
      scheduler.setOwnerFilter('cli_app_a', true);
      scheduleStore.setScheduleScope('cli_app_a');
      const taskId = '1403beef';
      store.createDirect(
        makeTask({
          id: taskId,
          larkAppId: 'cli_app_a',
          chatId: 'oc_group_a',
          rootMessageId: 'om_root_a',
          ownerOpenId: 'ou_original_owner',
        }),
        {
          turnId: 'om_initial_owner_turn',
          sourceMessageId: 'om_initial_owner_turn',
          sourceSessionId: 'sess_1403',
          targetGeneration: 1,
          installationKey: 'inst_1',
          tenantKey: 'tenant_1',
          spaceKey: 'default:inst_1:cli_app_a:oc_group_a',
          managementScope: 'thread',
          fixedRootMessageId: 'om_root_a',
        },
      );
      // Bind active run anchor for the executing task, then verify a late old-run callback cannot overwrite a newer run.
      expect(scheduler.bindActiveTaskRunAnchor({
        appId: 'cli_app_a', taskId, chatId: 'oc_group_a', rootMessageId: 'om_root_a',
        runId: 'run-new', sessionId: 'sess_1403', workerGeneration: 4,
      })).toBe(true);
      expect(scheduler.bindActiveTaskRunAnchor({
        appId: 'cli_app_a', taskId, chatId: 'oc_group_a', rootMessageId: 'om_stale',
        runId: 'run-old', sessionId: 'sess_1403', workerGeneration: 3,
      })).toBe(false);
      expect(store.getScopeBinding('cli_app_a', taskId)?.activeRunId).toBe('run-new');

      // Inject log directory fault + async observer returning false first, then true.
      const logPath = scheduleRunLogPath(taskId, 'cli_app_a');
      mkdirSync(logPath, { recursive: true });
      let observerCalls = 0;
      let observerShouldAck = false;
      scheduler.setScheduleRemovedObserver(async () => {
        observerCalls++;
        return observerShouldAck;
      });

      const silentHostTurn = 'schedule:1403beef:aaaaaaaa-bbbb-cccc-dddd-000000001403';
      const { ds, registry, capability } = makeLiveDaemonSession({
        sessionId: 'sess_1403',
        workerGeneration: 4,
        turnId: silentHostTurn,
        silentScheduledTurnId: silentHostTurn,
      });
      const authority = requireSessionAuthority(
        { pathSessionId: 'sess_1403', originClaim: { capability, turnId: silentHostTurn, workerGeneration: 4 } },
        registry,
        { appId: 'cli_app_a', installationKey: 'inst_1', tenantKey: 'tenant_1' },
      );
      const scope = projectSessionScope(authority);
      const binding = store.getScopeBinding('cli_app_a', taskId)!;
      const fp = scheduleTaskRevisionFingerprint(store.getRecord('cli_app_a', taskId)!.task, binding.activeRunVersion);
      expect(assertTaskScope(scope, {
        taskId,
        installationKey: binding.installationKey,
        tenantKey: binding.tenantKey,
        appId: 'cli_app_a',
        spaceKey: binding.spaceKey,
        targetChatId: 'oc_group_a',
        executionPosition: 'topic',
        targetRootMessageId: 'om_root_a',
      }, 'remove')).toEqual({ ok: true });
      assertSessionCurrent(authority);
      expect(scheduler.removeTask(taskId, fp, {
        sessionId: 'sess_1403',
        turnId: silentHostTurn,
        workerGeneration: 4,
        action: 'remove',
      })).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(store.getRecord('cli_app_a', taskId)?.state).toBe('revoked');
      // Frozen pre-revocation anchor survives on revokedActiveRun* while live activeRunId is cleared.
      const revokedBinding = store.getScopeBinding('cli_app_a', taskId)!;
      expect(revokedBinding.activeRunId).toBeNull();
      expect(revokedBinding.revokedActiveRunId).toBe('run-new');
      // Unconfirmed async observer and failed log_cleanup stay pending independently.
      expect(observerCalls).toBe(1);
      expect(store.listPendingSidecars('cli_app_a', taskId).map(s => s.kind).sort())
        .toEqual(['log_cleanup', 'removed_observer']);

      // Observer confirms on retry; log_cleanup still failing does NOT re-invoke observer after it confirms.
      observerShouldAck = true;
      scheduler.flushPendingSidecars('cli_app_a', taskId);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(observerCalls).toBe(2);
      expect(store.listPendingSidecars('cli_app_a', taskId).map(s => s.kind)).toEqual(['log_cleanup']);

      // Fixing log path drains only log_cleanup without firing observer a third time.
      renameSync(logPath, `${logPath}.saved`);
      scheduler.flushPendingSidecars('cli_app_a', taskId);
      expect(observerCalls).toBe(2);
      expect(store.listPendingSidecars('cli_app_a', taskId)).toEqual([]);

      // Duplicate remove returns false (already revoked) without resurrecting.
      expect(scheduler.removeTask(taskId)).toBe(false);
      expect(store.getRecord('cli_app_a', taskId)?.state).toBe('revoked');

      // Silent host stays silent while an answer-requiring member still gets its own reply route.
      expect(workerReplyRouteFor(ds, silentHostTurn).replyRoute).toBe(SILENT_REPLY_ROUTE);
      const memberTurn = 'om_member_answer_1403';
      ds.session.turnReplyContexts![memberTurn] = { target: { mode: 'thread', rootMessageId: 'om_root_a' } };
      expect(allowsAbsorbedMemberReply(ds, {
        sessionId: 'sess_1403',
        turnId: memberTurn,
        absorbedHost: { turnId: silentHostTurn },
      })).toBe(true);

      // Once released (capability cleared), stale authority cannot act again.
      ds.managedTurnOrigin = undefined;
      expect(() => assertSessionCurrent(authority)).toThrowError(SessionAuthorityError);
    } finally {
      scheduler.setScheduleRemovedObserver(undefined);
      scheduler.setScheduleAuthorityStore(null);
      store.close();
      config.session.dataDir = prevDataDir;
    }
  });

  it('replays 12-19 cross-group handoff updating patrol in B via applyManagedScheduleUpdate with real nextRunAt and tick', async () => {
    vi.useFakeTimers();
    const t0 = Date.parse('2026-12-20T00:00:00.000Z');
    vi.setSystemTime(t0);
    const dataDir = makeTempDir('bmx-replay-1219-');
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      store.initializeApp('cli_app_a', []);
      store.initializeApp('cli_app_b', []);
      scheduler.setScheduleAuthorityStore(store);
      scheduler.setOwnerFilter('cli_app_b', true);
      scheduleStore.setScheduleScope('cli_app_b');

      const sharedId = '1219abcd';
      const taskA = makeTask({
        id: sharedId,
        larkAppId: 'cli_app_a',
        chatId: 'oc_group_a',
        rootMessageId: 'om_root_a',
        ownerOpenId: 'ou_admin_a',
        schedule: '0 * * * *',
        parsed: { kind: 'cron', expr: '0 * * * *', display: '0 * * * *' },
        nextRunAt: '2026-12-20T01:00:00.000Z',
      });
      const taskB = makeTask({
        id: sharedId,
        larkAppId: 'cli_app_b',
        chatId: 'oc_group_b',
        rootMessageId: 'om_root_b',
        ownerOpenId: 'ou_admin_b',
        schedule: '0 * * * *',
        parsed: { kind: 'cron', expr: '0 * * * *', display: '0 * * * *' },
        nextRunAt: '2026-12-20T01:00:00.000Z',
      });
      store.createDirect(taskA, {
        turnId: 'om_seed_a',
        sourceSessionId: 'sess_a',
        installationKey: 'inst_1',
        tenantKey: 'tenant_1',
        spaceKey: 'default:inst_1:cli_app_a:oc_group_a',
        managementScope: 'thread',
        fixedRootMessageId: 'om_root_a',
      });
      store.createDirect(taskB, {
        turnId: 'om_seed_b',
        sourceSessionId: 'sess_b',
        installationKey: 'inst_1',
        tenantKey: 'tenant_1',
        spaceKey: 'default:inst_1:cli_app_b:oc_group_b',
        managementScope: 'thread',
        fixedRootMessageId: 'om_root_b',
      });
      scheduleStore.projectAuthoritativeTask(taskB, 'cli_app_b');

      const sessionB = makeLiveDaemonSession({
        sessionId: 'sess_b',
        appId: 'cli_app_b',
        chatId: 'oc_group_b',
        rootMessageId: 'om_root_b',
        turnId: 'bridge_handoff_from_a',
      });
      const authB = requireSessionAuthority(
        { pathSessionId: 'sess_b', originClaim: { capability: sessionB.capability, turnId: 'bridge_handoff_from_a', workerGeneration: 3 } },
        sessionB.registry,
        { appId: 'cli_app_b', installationKey: 'inst_1', tenantKey: 'tenant_1' },
      );
      const scopeB = projectSessionScope(authB);
      const bindingB = store.getScopeBinding('cli_app_b', sharedId)!;
      const bindingA = store.getScopeBinding('cli_app_a', sharedId)!;

      // B cannot see or touch A's task even with the identical 8-hex task id.
      expect(assertTaskScope(scopeB, {
        taskId: sharedId,
        installationKey: bindingA.installationKey,
        tenantKey: bindingA.tenantKey,
        appId: 'cli_app_a',
        spaceKey: bindingA.spaceKey,
        targetChatId: 'oc_group_a',
        executionPosition: 'topic',
        targetRootMessageId: 'om_root_a',
      }, 'update')).toMatchObject({ ok: false, status: 404 });

      // B updates B's patrol task through the real managed update pipeline.
      expect(assertUpdateScope(scopeB, {
        taskId: sharedId,
        installationKey: bindingB.installationKey,
        tenantKey: bindingB.tenantKey,
        appId: 'cli_app_b',
        spaceKey: bindingB.spaceKey,
        targetChatId: 'oc_group_b',
        executionPosition: 'topic',
        targetRootMessageId: 'om_root_b',
      }, {
        taskId: sharedId,
        installationKey: bindingB.installationKey,
        tenantKey: bindingB.tenantKey,
        appId: 'cli_app_b',
        spaceKey: bindingB.spaceKey,
        targetChatId: 'oc_group_b',
        executionPosition: 'topic',
        targetRootMessageId: 'om_root_b',
      })).toEqual({ ok: true });

      const staleFp = scheduleTaskRevisionFingerprint(store.getRecord('cli_app_b', sharedId)!.task, bindingB.activeRunVersion);
      const updated = applyManagedScheduleUpdate(sharedId, 'cli_app_b', { schedule: '*/15 * * * *' }, { expectedFingerprint: staleFp });
      expect(updated.ok).toBe(true);
      expect(() => scheduler.runTaskNow(sharedId, staleFp)).toThrowError(ScheduleTaskGenerationConflictError);
      const updatedB = store.getRecord('cli_app_b', sharedId)!.task;
      expect(updatedB.schedule).toBe('*/15 * * * *');
      expect(updatedB.parsed.expr).toBe('*/15 * * * *');
      expect(updatedB.nextRunAt).toBe('2026-12-20T00:15:00.000Z');
      expect(updatedB.ownerOpenId).toBe('ou_admin_b');
      expect(scheduleStore.getTask(sharedId, 'cli_app_b')?.nextRunAt).toBe('2026-12-20T00:15:00.000Z');
      expect(store.getRecord('cli_app_a', sharedId)?.task.schedule).toBe('0 * * * *');
      expect(store.getRecord('cli_app_a', sharedId)?.task.nextRunAt).toBe('2026-12-20T01:00:00.000Z');

      const executed: string[] = [];
      scheduler.setExecuteCallback(async task => { executed.push(task.larkAppId + ':' + task.id); });
      vi.setSystemTime(Date.parse('2026-12-20T00:15:00.001Z'));
      await scheduler.runSchedulerTickNow();
      expect(executed).toEqual(['cli_app_b:1219abcd']);
      expect(store.getRecord('cli_app_b', sharedId)?.task.nextRunAt).toBe('2026-12-20T00:30:00.000Z');
    } finally {
      scheduler.setExecuteCallback(undefined as any);
      scheduler.setScheduleAuthorityStore(null);
      store.close();
      config.session.dataDir = prevDataDir;
      vi.useRealTimers();
    }
  });

  it('preserves FIFO until plugin preparation admits the full prefix and deduplicates scheduled copies', () => {
    const batches = new PrewriteBatches();
    const head = {
      turnId: 'om_item_a',
      content: 'task A recall sentinel A',
      chatPrompt: true as const,
      plainTextPlacement: '["s","oc","om_root","om_root","ou_a"]',
    };
    const next = {
      turnId: 'om_item_b',
      content: 'task B recall sentinel B',
      chatPrompt: true as const,
      plainTextPlacement: '["s","oc","om_root","om_root","ou_a"]',
    };
    const pending = [next];
    const prepared = new Set([head.turnId]);
    batches.coalesce(head, pending, () => 'thread:om_root', id => prepared.has(id));
    expect(pending).toHaveLength(1);
    expect(head.turnId).toBe('om_item_a');
    expect(pending[0]?.turnId).toBe('om_item_b');
    expect(batches.members('om_item_a')).toEqual([]);
    expect(mergeQueuedCliInput([head], next, { pluginsActive: true })).toBe(false);

    prepared.add(next.turnId);
    batches.coalesce(head, pending, () => 'thread:om_root', id => prepared.has(id));
    expect(batches.members(head.turnId)).toEqual([next.turnId]);
    expect(pending).toHaveLength(0);

    // Duplicate automatic scheduled delivery preserves first item's FIFO slot and merges recovery ids.
    const dupTurnId = 'schedule:a1b2c3d4:11111111-1111-4111-8111-111111111111';
    const dupA1 = {
      turnId: dupTurnId,
      content: 'sched A1',
      queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-1', turnId: dupTurnId, trigger: 'scheduler' as const, silent: false },
      unsentInputRecovery: { ids: ['r1'], savedAtMs: 10 },
    };
    const midB = { turnId: 'om_b', content: 'ordinary B' };
    const dupA2 = {
      turnId: dupTurnId,
      content: 'sched A2',
      queueAfterActiveTurn: true,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-1', turnId: dupTurnId, trigger: 'scheduler' as const, silent: false },
      unsentInputRecovery: { ids: ['r2'], savedAtMs: 20 },
    };
    const queue = [dupA1, midB, dupA2];
    const dropped = coalesceAutomaticScheduledInputs(queue);
    expect(queue.map(i => i.turnId)).toEqual([dupTurnId, 'om_b']);
    expect(dropped).toEqual([dupA2]);
    expect(dupA1.unsentInputRecovery).toEqual({ ids: ['r1', 'r2'], savedAtMs: 10 });

    // Full worker journal recovery + double crash deduplicates logical unconfirmed items.
    const jDir = makeTempDir('bmx-replay-journal-');
    const jPath = join(jDir, 'replay.unsent.json');
    const jItems = Array.from({ length: 5 }, (_, n) => ({
      turnId: `schedule:a1b2c3d4:${String(n).padStart(8, '0')}-1234-1234-1234-123456789abc`,
      content: `input${n}`, queueAfterActiveTurn: true as const,
    }));
    jItems.push({ ...jItems[2]!, content: 'dup' });
    saveUnsentInputs(jPath, jItems, Date.now());
    const scope = {
      sessionId: 'replay', pendingMessages: [] as any[], restoredUnsentInputs: new Set<any>(),
      unsentInputJournalPath: () => jPath, takeUnsentInputs, removeTakenUnsentInputs,
      settleTakenUnsentInputs, coalesceTakenUnsentInputs, log: () => {}, send: () => {}, t: (k: string) => k,
    };
    const taken = loadWorkerFunction<any>('takeUnsentInputsFromPredecessor', scope)({ cliId: 'codex' });
    expect(taken.map((i: any) => i.content)).toEqual(['input0', 'input1', 'input2', 'input3', 'input4']);
    expect(taken[2].unsentInputRecovery.ids).toHaveLength(2);
    expect(takeUnsentInputs(jPath).unconfirmed.map(i => i.content)).toEqual(['input0', 'input1', 'input2', 'input3', 'input4']);
  });

  it('replays Router busy append with execution_changed requeue, early/late confirmation ordering, short lane wait, and WAKE_ACTIVE checks', async () => {
    const { ds } = makeLiveDaemonSession({
      turnId: 'bg_wake_append',
      workerGeneration: 7,
      activeExecutionState: {
        phase: 'running',
        workerGeneration: 7,
        turnId: 'bg_wake_append',
        dispatchAttempt: 2,
        appendable: true,
      },
    });
    expect(ds.activeInteractiveTurn).toBeUndefined();
    const exec = activeExecution(ds)!;
    expect(exec).toMatchObject({
      sessionId: 'sess_parity',
      workerGeneration: 7,
      turnId: 'bg_wake_append',
      dispatchAttempt: 2,
      phase: 'running',
      appendable: true,
    });
    // Plan omits `receipt` until native consumption actually confirms `appended`.
    expect(startDeliveryPlan('append', exec)).toMatchObject({
      queueAfterActiveTurn: false,
      expectedExecutionKey: 'bg_wake_append#2',
    });

    const dataDir = makeTempDir('bmx-proposal-confirm-');
    const pStore = new ProposalStore(dataDir, 'cli_app_a');
    try {
      const now = 1_795_555_000_000;
      const grant = [{
        events: ['im.message.receive_v1'],
        scope: { chats: ['oc_group_a'] },
        capabilities: ['observe' as const, 'turn.start' as const, 'turn.append' as const, 'turn.start.cross_thread' as const],
      }];
      const observer = {
        pluginId: 'router',
        types: new Set(['im.message.receive_v1']),
        proposeTypes: new Set(['im.message.receive_v1']),
        grant,
      };
      const mkEvent = (ch: string, msgId: string) => ({
        schemaVersion: 1 as const,
        id: ch.repeat(64),
        seq: 1,
        source: { kind: 'feishu' as const, appId: 'cli_app_a' },
        scope: { kind: 'chat' as const, id: 'oc_group_a' },
        providerType: 'im.message.receive_v1',
        kind: 'message.received' as const,
        partition: 'oc_group_a',
        receivedAt: now,
        provenance: 'live' as const,
        actor: { kind: 'app' as const, appId: 'cli_peer_app', openId: 'ou_peer_bot' },
        subject: { kind: 'message' as const, id: msgId },
        nativeDisposition: 'eligible' as const,
        nativeRevision: 0,
        data: { messageId: msgId },
      });

      // 1. Execution switch requeues instead of losing input as unknown, then succeeds against new turn.
      const evSwitch = mkEvent('1', 'om_peer_sw');
      pStore.beginNative('om_peer_sw', 'oc_group_a', now);
      pStore.settleNative('om_peer_sw', 'eligible', now, 0, now);
      pStore.permit('router', evSwitch, now);
      const sw = submitProposals(pStore, 'router', [{
        eventId: evSwitch.id,
        proposal: { kind: 'start', key: 'sw', target: { sessionId: 'sess_parity' }, input: 'hi', delivery: 'append' },
      }], now)[0]!;
      let attempt = 0;
      await drainProposals(pStore, {
        ready: () => true,
        canStart: () => true,
        action: async () => undefined,
        start: async () => {
          attempt++;
          if (attempt === 1) throw new Error('event_proposal_execution_changed');
          return { turnId: `trg_proposal_${sw.id}`, sessionId: 'sess_parity', expectedHostTurnId: 'next_turn' };
        },
      }, () => [observer], () => now);
      expect(pStore.native('om_peer_sw')?.state).toBe('eligible');
      expect(submitProposals(pStore, 'router', [{
        eventId: evSwitch.id,
        proposal: { kind: 'start', key: 'sw', target: { sessionId: 'sess_parity' }, input: 'hi', delivery: 'append' },
      }], now)[0]?.state).toBe('queued');
      await drainProposals(pStore, {
        ready: () => true,
        canStart: () => true,
        action: async () => undefined,
        start: async () => {
          attempt++;
          // Early confirmation before finish MUST survive, while wrong hostTurnId cannot overwrite.
          pStore.confirmDelivery(sw.id, 'appended', { hostTurnId: 'next_turn' });
          return { turnId: `trg_proposal_${sw.id}`, sessionId: 'sess_parity', expectedHostTurnId: 'next_turn' };
        },
      }, () => [observer], () => now);
      expect(submitProposals(pStore, 'router', [{
        eventId: evSwitch.id,
        proposal: { kind: 'start', key: 'sw', target: { sessionId: 'sess_parity' }, input: 'hi', delivery: 'append' },
      }], now)[0]?.details).toMatchObject({ delivery: 'appended', hostTurnId: 'next_turn' });

      // 2. Late confirmation from a different host turn is rejected.
      const evLate = mkEvent('2', 'om_peer_late');
      pStore.beginNative('om_peer_late', 'oc_group_a', now);
      pStore.settleNative('om_peer_late', 'eligible', now, 0, now);
      pStore.permit('router', evLate, now);
      const late = submitProposals(pStore, 'router', [{
        eventId: evLate.id,
        proposal: { kind: 'start', key: 'late', target: { sessionId: 'sess_parity' }, input: 'hi', delivery: 'append' },
      }], now)[0]!;
      expect(pStore.beginEffect(late.id)).toBe(true);
      pStore.finish(late.id, 'accepted', { turnId: `trg_proposal_${late.id}`, sessionId: 'sess_parity', expectedHostTurnId: 'old' });
      pStore.confirmDelivery(late.id, 'appended', { hostTurnId: 'other' });
      expect(submitProposals(pStore, 'router', [{
        eventId: evLate.id,
        proposal: { kind: 'start', key: 'late', target: { sessionId: 'sess_parity' }, input: 'hi', delivery: 'append' },
      }], now)[0]?.details?.delivery).toBeUndefined();

      expect(canPropose(observer, evLate)).toBe(true);
      expect(delegableFor(grant, evLate, { state: 'eligible', reason: null, talk: 'allowed' })).toBe(true);
      // Anti-loop guard: app reply to a pluginTurn and self app stay rejected.
      const loopEv = { ...evLate, addressing: { repliesTo: { pluginTurn: true } } };
      expect(canPropose(observer, loopEv)).toBe(false);
      expect(delegableFor(grant, loopEv, { state: 'eligible', reason: null, talk: 'allowed' })).toBe(false);
      expect(canPropose(observer, { ...evLate, actor: { kind: 'app', appId: 'cli_app_a' } })).toBe(false);
    } finally {
      pStore.close();
    }

    // 3. Unsettled peer app message releases the lane within 3s, never blocking for 30m proposal TTL.
    let at = 1_795_555_000_000;
    const laneEvents: string[] = [];
    const journal = new EventJournal(':memory:');
    const laneDir = makeTempDir('bmx-replay-lane-');
    const laneObs = {
      pluginId: 'listener',
      types: new Set(['im.message.receive_v1']),
      proposeTypes: new Set(['im.message.receive_v1']),
      grant: [{ events: ['im.message.receive_v1'], scope: { chats: ['oc_lane'] }, capabilities: ['observe' as const, 'turn.start' as const] }],
    };
    const rt = createEventObserverRuntime({
      appId: 'cli_app_a',
      observers: () => [laneObs],
      deliver: async (_p, e) => { laneEvents.push(e.subject?.id ?? ''); return []; },
      report: () => {},
      now: () => at,
      botOpenId: () => 'ou_self',
      openJournal: () => journal,
      closeJournal: () => {},
      proposals: { dataDir: laneDir, host: { ready: () => true, canStart: () => true, start: async () => undefined, action: async () => undefined } },
    });
    try {
      rt.native!.begin('om_a', 'oc_lane');
      rt.tap('im.message.receive_v1', { sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer' } }, message: { message_id: 'om_a', chat_id: 'oc_lane', chat_type: 'group', message_type: 'text', create_time: String(at - 1000), content: JSON.stringify({ text: 'test' }), mentions: [] } });
      rt.native!.begin('om_b', 'oc_lane');
      rt.tap('im.message.receive_v1', { sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } }, message: { message_id: 'om_b', chat_id: 'oc_lane', chat_type: 'group', message_type: 'text', create_time: String(at - 1000), content: JSON.stringify({ text: 'test' }), mentions: [] } });
      rt.native!.settle('om_b', 'eligible');
      await sweep(rt);
      expect(laneEvents).toEqual([]);
      at += 3_001;
      expect(3_001).toBeLessThan(proposalTtl());
      await sweep(rt);
      expect(laneEvents).toEqual(['om_a', 'om_b']);
    } finally {
      await rt.close();
      journal.close();
    }

    // Waiting-only or rotated worker generation cannot falsely report appendable execution or premature `started`.
    ds.activeExecutionState = {
      phase: 'waiting',
      workerGeneration: 7,
      turnId: 'bg_wake_append',
      appendable: false,
    };
    expect(activeExecution(ds)?.appendable).toBe(false);
    expect(startDeliveryPlan('append', activeExecution(ds))).toEqual({
      queueAfterActiveTurn: true,
    });

    ds.managedTurnOrigin = undefined;
    ds.activeExecutionState = {
      phase: 'running',
      workerGeneration: 6,
      turnId: 'bg_wake_stale',
      appendable: true,
    };
    expect(activeExecution(ds)).toBeUndefined();
  });
});

describe('security, outer-gate, stale, personal-auth, and follow-active negatives', () => {
  it('fails closed on cross-tenant/chat/root/space/outbound/workingDir escapes and ignored trustedHost', () => {
    const baseDir = makeTempDir('bmx-wd-base-');
    const escapeDir = makeTempDir('bmx-wd-escape-');
    expect(assertWorkingDirContainment({
      requestedDir: escapeDir,
      sessionDir: baseDir,
      isAssistant: false,
      appId: 'cli_app_a',
      realpath: p => realpathSync(p),
    })).toEqual({ ok: false, code: 'working_dir_forbidden' });

    const { ds, registry, capability } = makeLiveDaemonSession({ turnId: 'exec_sec_1' });
    // Even with trustedHost=true, managed sessionId + invalid capability is rejected.
    expect(() => requireSessionAuthority(
      {
        trustedHost: true,
        pathSessionId: 'sess_parity',
        originClaim: { capability: 'ff'.repeat(32), turnId: 'exec_sec_1', workerGeneration: 3 },
      },
      registry,
      { appId: 'cli_app_a', installationKey: 'inst_1', tenantKey: 'tenant_1' },
    )).toThrowError(SessionAuthorityError);

    // Worker killed / disconnected invalidates authority even with matching capability.
    const auth = requireSessionAuthority(
      { pathSessionId: 'sess_parity', originClaim: { capability, turnId: 'exec_sec_1', workerGeneration: 3 } },
      registry,
      { appId: 'cli_app_a', installationKey: 'inst_1', tenantKey: 'tenant_1' },
    );
    (ds.worker as unknown as { killed: boolean }).killed = true;
    expect(() => assertSessionCurrent(auth)).toThrowError(SessionAuthorityError);

    const threadScope: SessionScope = {
      installationKey: 'inst_1',
      tenantKey: 'tenant_1',
      appId: 'cli_app_a',
      sessionId: 'sess_parity',
      scopeKind: 'thread',
      chatId: 'oc_group_a',
      rootMessageId: 'om_root_a',
      spaceKey: 'default:inst_1:cli_app_a:oc_group_a',
      forbidOutbound: false,
      approvedPrivateRecipients: [],
      approvedExternalChats: [],
    };
    expect(assertCreateScope(threadScope, {
      targetChatId: 'oc_other_group',
      executionPosition: 'topic',
      targetRootMessageId: 'om_root_a',
    })).toMatchObject({ ok: false, status: 403, code: 'target_chat_forbidden' });
    expect(assertCreateScope(threadScope, {
      targetChatId: 'oc_group_a',
      executionPosition: 'top-level',
      explicitGroupUpgrade: true,
    })).toMatchObject({ ok: false, status: 403, code: 'group_scope_required' });
    expect(assertCreateScope(threadScope, {
      targetChatId: 'oc_group_a',
      executionPosition: 'topic',
      targetRootMessageId: 'om_root_a',
      resultDelivery: { users: ['ou_unapproved'], chats: ['oc_group_a'] },
    })).toMatchObject({ ok: false, status: 403, code: 'private_recipient_forbidden' });
    expect(assertCreateScope({ ...threadScope, forbidOutbound: true }, {
      targetChatId: 'oc_group_a',
      executionPosition: 'topic',
      targetRootMessageId: 'om_root_a',
      resultDelivery: { users: [], chats: ['oc_group_a'] },
    })).toMatchObject({ ok: false, status: 403, code: 'outbound_forbidden' });
  });

  it('invalidates prior personal run authorization when a task definition changes even if edited back', () => {
    const dataDir = makeTempDir('bmx-personal-auth-');
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      const task = makeTask({
        id: '99887766',
        larkAppId: 'cli_app_a',
        chatId: 'oc_group_a',
        rootMessageId: 'om_root_a',
        prompt: 'original safe prompt',
        ownerOpenId: 'ou_alice',
        ownerUnionId: 'on_alice',
      });
      store.createDirect(
        task,
        { turnId: 'om_grant_seed', sourceSessionId: 'sess_pa' },
        { larkAppId: 'cli_app_a', openId: 'ou_alice', unionId: 'on_alice' },
      );
      expect(store.personalRunAuthorization('cli_app_a', task.id)?.enabled).toBe(true);

      // Edit definition -> personal auth is invalidated.
      store.updateTask('cli_app_a', task.id, current => ({ ...current, prompt: 'modified prompt' }));
      expect(store.personalRunAuthorization('cli_app_a', task.id)?.enabled).toBe(false);

      // Editing back to the exact original prompt must NOT resurrect the old personal authorization.
      store.updateTask('cli_app_a', task.id, current => ({ ...current, prompt: 'original safe prompt' }));
      expect(store.personalRunAuthorization('cli_app_a', task.id)?.enabled).toBe(false);
    } finally {
      store.close();
    }
  });

  it('tracks follow-active using causal keys without self-pinning, cross-app leak, or lastHumanMessageAt backfill', () => {
    const ownTask = { id: 'a1b2c3d4', larkAppId: 'cli_app_a' };
    const otherTask = { id: 'deadbeef', larkAppId: 'cli_app_a' };
    const ownKey = followActiveTaskCausalKey(ownTask);
    const otherKey = followActiveTaskCausalKey(otherTask);

    const selfOnlyTopic: FollowActiveCandidate = {
      larkAppId: 'cli_app_a',
      chatId: 'oc_group_a',
      rootMessageId: 'om_self',
      scope: 'thread',
      lastHumanMessageAt: '2026-12-21T01:00:00.000Z',
    };
    recordAcceptedSessionActivity(selfOnlyTopic, ownKey, '2026-12-21T02:00:00.000Z');

    const otherTaskTopic: FollowActiveCandidate = {
      larkAppId: 'cli_app_a',
      chatId: 'oc_group_a',
      rootMessageId: 'om_other',
      scope: 'thread',
    };
    recordAcceptedSessionActivity(otherTaskTopic, otherKey, '2026-12-21T01:30:00.000Z');

    // Legacy row with only lastHumanMessageAt must never be backfilled as external activity.
    const legacyTopic: FollowActiveCandidate = {
      larkAppId: 'cli_app_a',
      chatId: 'oc_group_a',
      rootMessageId: 'om_legacy',
      scope: 'thread',
      lastHumanMessageAt: '2026-12-21T09:00:00.000Z',
    };

    const all = [selfOnlyTopic, otherTaskTopic, legacyTopic];
    expect(isTopicHumanHeld('oc_group_a', 'om_self', all, ownKey)).toBe(false);
    expect(isTopicHumanHeld('oc_group_a', 'om_other', all, ownKey)).toBe(true);
    expect(pickMostRecentHumanTopic('oc_group_a', all, ownKey)).toBe('om_other');
  });
});

describe('round-3 adversarial regression suite', () => {
  it('#05-A/B/C: keeps 7-col effects for rollback, migrates 8-col effects, terminates recalled pending writes, enforces strict 4-tuple confirmation, and reconciles on recover', async () => {
    const dir = makeTempDir('bmx-r3-router-');
    const appId = 'cli_r3_router';
    const dbPath = join(dir, 'plugin-proposals', `${createHash('sha256').update(appId).digest('hex')}.sqlite`);
    const store1 = new ProposalStore(dir, appId);
    const now = 1_795_555_000_000;
    const chat = 'oc_r3';
    const grant = [{
      events: ['im.message.receive_v1'],
      scope: { chats: [chat] },
      capabilities: ['observe' as const, 'turn.start' as const, 'turn.append' as const, 'turn.start.cross_thread' as const],
    }];
    const observer = {
      pluginId: 'plug',
      types: new Set(['im.message.receive_v1']),
      proposeTypes: new Set(['im.message.receive_v1']),
      grant,
    };
    const mkEv = (ch: string, msg: string) => ({
      schemaVersion: 1 as const, id: ch.repeat(64), seq: 1,
      source: { kind: 'feishu' as const, appId }, scope: { kind: 'chat' as const, id: chat },
      providerType: 'im.message.receive_v1', kind: 'message.received' as const, partition: chat,
      receivedAt: now, provenance: 'live' as const,
      actor: { kind: 'app' as const, appId: 'cli_peer' }, subject: { kind: 'message' as const, id: msg },
      nativeDisposition: 'eligible' as const, nativeRevision: 0, data: { messageId: msg },
    });
    store1.close();

    // Inject intermediate 8-column effects schema AND intermediate composite pending_delivery_confirmations(id, tuple_key),
    // verify lossless migration back to 7-column effects + legacy single-key pending_delivery_confirmations(id PK) + tuple table.
    const raw = openDatabaseSyncOrThrow(dbPath);
    raw.exec('ALTER TABLE effects ADD COLUMN expected_execution TEXT;');
    raw.prepare("INSERT INTO effects VALUES('legacy8','plug','{}','{}','running',NULL,?,?)")
      .run(now, JSON.stringify({ sessionId: 'sess_m', workerGeneration: 2, turnId: 'host_m', dispatchAttempt: 4 }));
    raw.exec(`
      DROP TABLE pending_delivery_confirmations;
      CREATE TABLE pending_delivery_confirmations (
        id TEXT NOT NULL,
        tuple_key TEXT NOT NULL,
        delivery TEXT NOT NULL CHECK(delivery IN ('appended','started')),
        extra TEXT,
        created INTEGER NOT NULL,
        PRIMARY KEY(id, tuple_key)
      );
    `);
    raw.prepare('INSERT INTO pending_delivery_confirmations(id,tuple_key,delivery,extra,created) VALUES(?,?,?,?,?)')
      .run('legacy8', '["appended","sess_m","2","host_m","4"]', 'appended',
        JSON.stringify({ sessionId: 'sess_m', workerGeneration: '2', hostTurnId: 'host_m', dispatchAttempt: '4' }), now);
    raw.close();

    const store = new ProposalStore(dir, appId);
    try {
      const checkDb = openDatabaseSyncOrThrow(dbPath);
      try {
        const cols = (checkDb.prepare('PRAGMA table_info(effects)').all() as Array<{ name: string }>).map(c => c.name);
        expect(cols).toEqual(['id', 'plugin', 'submission', 'event', 'state', 'details', 'created']);
        // Exact baseline 1b3edc6ac positional 7-value insert succeeds.
        expect(() => checkDb.prepare("INSERT INTO effects VALUES('b7','plug','{}','{}','queued',NULL,?)").run(now)).not.toThrow();
        checkDb.prepare("DELETE FROM effects WHERE id='b7'").run();
        // Exact parent b83adc04f single-key ON CONFLICT(id) insert into pending_delivery_confirmations succeeds.
        expect(() => checkDb.prepare(
          "INSERT INTO pending_delivery_confirmations(id,delivery,extra,created) VALUES('p1','appended',?,?) ON CONFLICT(id) DO UPDATE SET delivery=excluded.delivery,extra=excluded.extra,created=excluded.created",
        ).run(JSON.stringify({ sessionId: 'sess_m', workerGeneration: '2', hostTurnId: 'host_m', dispatchAttempt: '4' }), now)).not.toThrow();
        checkDb.prepare("DELETE FROM pending_delivery_confirmations WHERE id='p1'").run();
      } finally {
        checkDb.close();
      }

      // Restart recovery reconciles migrated running row with matching expected tuple + early confirmation.
      store.recover();
      expect(store.pending(10)).toEqual([]);
      const verifyMig = openDatabaseSyncOrThrow(dbPath);
      try {
        const migRow = verifyMig.prepare("SELECT state, details FROM effects WHERE id='legacy8'").get() as { state: string; details: string };
        expect(migRow.state).toBe('accepted');
        expect(JSON.parse(migRow.details)).toMatchObject({ delivery: 'appended', hostTurnId: 'host_m', dispatchAttempt: '4' });
      } finally {
        verifyMig.close();
      }

      // Recall during async start terminates proposal instead of requeuing and re-sending on next drain.
      const evRecall = mkEv('a', 'om_recall');
      store.beginNative('om_recall', chat, now);
      store.settleNative('om_recall', 'eligible', now, 0, now);
      store.permit('plug', evRecall, now);
      const rec = submitProposals(store, 'plug', [{
        eventId: evRecall.id,
        proposal: { kind: 'start', key: 'rec', target: { sessionId: 'sess_r' }, input: 'msg', delivery: 'append' },
      }], now)[0]!;
      let sent = 0;
      await drainProposals(store, {
        ready: () => true,
        canStart: () => true,
        action: async () => undefined,
        start: async (_intent, _ev, _id, _plugin, _opts, authorized) => {
          store.recall('om_recall', chat, now + 1);
          expect(store.native('om_recall')?.state).toBe('recalled');
          expect(authorized()).toBe(false);
          throw new Error('event_proposal_execution_changed');
        },
      }, () => [observer], () => now);
      expect(store.requeue(rec.id)).toBe(false);
      await drainProposals(store, {
        ready: () => true, canStart: () => true, action: async () => undefined,
        start: async () => { sent++; return { turnId: 'trg_x' }; },
      }, () => [observer], () => now);
      expect(sent).toBe(0);
      expect(submitProposals(store, 'plug', [{
        eventId: evRecall.id,
        proposal: { kind: 'start', key: 'rec', target: { sessionId: 'sess_r' }, input: 'msg', delivery: 'append' },
      }], now)[0]?.state).toBe('denied');

      // Missing dispatchAttempt is rejected; valid early confirmation survives a subsequent wrong-host early confirmation.
      const evOv = mkEv('b', 'om_ov');
      store.beginNative('om_ov', chat, now);
      store.settleNative('om_ov', 'eligible', now, 0, now);
      store.permit('plug', evOv, now);
      const ov = submitProposals(store, 'plug', [{
        eventId: evOv.id,
        proposal: { kind: 'start', key: 'ov', target: { sessionId: 'sess_r' }, input: 'msg', delivery: 'append' },
      }], now)[0]!;
      expect(store.beginEffect(ov.id)).toBe(true);
      const full = { sessionId: 'sess_r', workerGeneration: '2', hostTurnId: 'old', dispatchAttempt: '4' };
      store.confirmDelivery(ov.id, 'appended', { sessionId: 'sess_r', workerGeneration: '2', hostTurnId: 'old' });
      store.confirmDelivery(ov.id, 'appended', full);
      store.confirmDelivery(ov.id, 'appended', { ...full, hostTurnId: 'wrong' });
      store.finish(ov.id, 'accepted', {
        turnId: `trg_proposal_${ov.id}`,
        sessionId: 'sess_r',
        expectedSessionId: 'sess_r',
        expectedWorkerGeneration: '2',
        expectedHostTurnId: 'old',
        expectedDispatchAttempt: '4',
      });
      expect(submitProposals(store, 'plug', [{
        eventId: evOv.id,
        proposal: { kind: 'start', key: 'ov', target: { sessionId: 'sess_r' }, input: 'msg', delivery: 'append' },
      }], now)[0]?.details).toMatchObject({ delivery: 'appended', hostTurnId: 'old', dispatchAttempt: '4' });

      // #05-C: independent start strictly uses `self` identity and never inherits host dispatchAttempt.
      const evSelf = mkEv('c', 'om_self');
      store.beginNative('om_self', chat, now);
      store.settleNative('om_self', 'eligible', now, 0, now);
      store.permit('plug', evSelf, now);
      const sf = submitProposals(store, 'plug', [{
        eventId: evSelf.id,
        proposal: { kind: 'start', key: 'sf', target: { sessionId: 'sess_r' }, input: 'msg', delivery: 'append' },
      }], now)[0]!;
      expect(store.beginEffect(sf.id)).toBe(true);
      store.recordExpectedExecution(sf.id, {
        host: { sessionId: 'sess_r', workerGeneration: 2, turnId: 'host_4', dispatchAttempt: 4 },
        self: { sessionId: 'sess_r', workerGeneration: 2, turnId: `trg_proposal_${sf.id}` },
      });
      // Host's attempt 4 must NOT satisfy independent `started` confirmation.
      store.confirmDelivery(sf.id, 'started', {
        sessionId: 'sess_r', workerGeneration: '2', hostTurnId: `trg_proposal_${sf.id}`, dispatchAttempt: '4',
      });
      // Proposal's own confirmation (no dispatchAttempt) reconciles on recover().
      store.confirmDelivery(sf.id, 'started', {
        sessionId: 'sess_r', workerGeneration: '2', hostTurnId: `trg_proposal_${sf.id}`,
      });
      store.recover();
      expect(submitProposals(store, 'plug', [{
        eventId: evSelf.id,
        proposal: { kind: 'start', key: 'sf', target: { sessionId: 'sess_r' }, input: 'msg', delivery: 'append' },
      }], now)[0]).toMatchObject({ state: 'accepted', details: { delivery: 'started', hostTurnId: `trg_proposal_${sf.id}` } });

      // #05-C: fresh start without persisted `self` stays `unknown` across restart recovery.
      const evNoSelf = mkEv('d', 'om_noself');
      store.beginNative('om_noself', chat, now);
      store.settleNative('om_noself', 'eligible', now, 0, now);
      store.permit('plug', evNoSelf, now);
      const ns = submitProposals(store, 'plug', [{
        eventId: evNoSelf.id,
        proposal: { kind: 'start', key: 'ns', target: {}, input: 'fresh' },
      }], now)[0]!;
      expect(store.beginEffect(ns.id)).toBe(true);
      store.confirmDelivery(ns.id, 'started', {
        sessionId: 'sess_new', workerGeneration: '1', hostTurnId: `trg_proposal_${ns.id}`,
      });
      store.recover();
      expect(submitProposals(store, 'plug', [{
        eventId: evNoSelf.id,
        proposal: { kind: 'start', key: 'ns', target: {}, input: 'fresh' },
      }], now)[0]?.state).toBe('unknown');

      // #05-B: final worker steer gate refuses to write when active host switched from `old` to `next`.
      const auth = {
        snapshot: () => ({ turnId: 'next', dispatchAttempt: 4, started: true }),
      };
      const adapterMaySteer = loadWorkerFunction<(item: any) => boolean>('adapterPromptMaySteer', {
        usesAdapterActiveTurnSteer: () => true,
        currentBotmuxTurnId: 'next',
        currentBotmuxDispatchAttempt: 4,
        sessionId: 'sess_r',
        activeTurnAuthority: auth,
        inputForcesSerialTurn: () => false,
        isDutyTurn: () => false,
        privateTurnBlocksSuccessor: () => false,
        runtimePtyInputPolicy: () => ({ supportsTypeAhead: true }),
        backgroundAuthorityHold: { isIdleWaiting: () => false },
        directRpcTurnBlocksTypeAhead: () => false,
        programStatusBlockedHoldsTypeAhead: () => false,
        currentTurnHasFinalEvidence: () => false,
        currentInputDeliveryQuarantine: () => false,
        cliAdapter: { screenAcceptsActiveTurnSteer: () => true },
        backend: { captureCurrentScreen: () => 'idle' },
      });
      expect(adapterMaySteer({
        turnId: 'trg_proposal_sw',
        content: 'one more',
        expectedHostExecution: { sessionId: 'sess_r', workerGeneration: 2, turnId: 'old', dispatchAttempt: 4 },
      })).toBe(false);
      auth.snapshot = () => ({ turnId: 'old', dispatchAttempt: 4, started: true });
      const adapterMaySteerSame = loadWorkerFunction<(item: any) => boolean>('adapterPromptMaySteer', {
        usesAdapterActiveTurnSteer: () => true,
        currentBotmuxTurnId: 'old',
        currentBotmuxDispatchAttempt: 4,
        sessionId: 'sess_r',
        activeTurnAuthority: auth,
        inputForcesSerialTurn: () => false,
        isDutyTurn: () => false,
        privateTurnBlocksSuccessor: () => false,
        runtimePtyInputPolicy: () => ({ supportsTypeAhead: true }),
        backgroundAuthorityHold: { isIdleWaiting: () => false },
        directRpcTurnBlocksTypeAhead: () => false,
        programStatusBlockedHoldsTypeAhead: () => false,
        currentTurnHasFinalEvidence: () => false,
        currentInputDeliveryQuarantine: () => false,
        cliAdapter: { screenAcceptsActiveTurnSteer: () => true },
        backend: { captureCurrentScreen: () => 'idle' },
      });
      expect(adapterMaySteerSame({
        turnId: 'trg_proposal_sw',
        content: 'one more',
        expectedHostExecution: { sessionId: 'sess_r', workerGeneration: 2, turnId: 'old', dispatchAttempt: 4 },
      })).toBe(true);
    } finally {
      store.close();
    }
  });

  it('#01/#02/#04/#12: freezes v1 trigger snapshot, guards task root writes atomically, stabilizes observer idempotency keys across retries/legacy splits, and rejects bare zh trailing text', async () => {
    const dir = makeTempDir('bmx-r3-sched-');
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dir;
    const appId = 'cli_r3_sched';
    const store = ScheduleAuthorityStore.open(dir);
    try {
      store.initializeApp(appId, []);
      scheduler.setScheduleAuthorityStore(store);
      scheduler.setOwnerFilter(appId, true);
      scheduleStore.setScheduleScope(appId);

      // #12: bare Chinese relative duration with trailing text is rejected consistently on first parse.
      expect(() => scheduler.parseScheduleWithKind('30分钟后 提醒我')).toThrow(/unexpected trailing text/i);
      expect(() => scheduler.parseScheduleWithKind('2小时后提醒')).toThrow(/unexpected trailing text/i);

      // #01: simulated legitimate v1 write followed by raw tampering before v2 read MUST fail closed.
      const task1 = makeTask({ id: 'a1000001', larkAppId: appId, chatId: 'oc_g', messageTrigger: { chatId: 'oc_g', senderIds: ['ou_a'] } });
      store.createDirect(task1);
      const db = openDatabaseSyncOrThrow(join(dir, 'schedule-authority.sqlite'));
      try {
        // Trigger fires on updated_at update (simulating baseline v1 updateTask updating lastStatus).
        db.prepare('UPDATE schedule_authority_tasks SET updated_at = ? WHERE app_id = ? AND task_id = ?')
          .run('2026-12-21T01:00:00.000Z', appId, task1.id);
        // Tamper task_json without touching updated_at.
        db.prepare('UPDATE schedule_authority_tasks SET task_json = replace(task_json, ?, ?) WHERE app_id = ? AND task_id = ?')
          .run('ou_a', 'ou_tampered', appId, task1.id);
      } finally {
        db.close();
      }
      expect(() => store.getRecord(appId, task1.id)).toThrow('schedule_authority_canonical_mismatch');

      // #02: atomic activeRunGuard prevents late run1 from mutating task.rootMessageId when run2 owns the anchor.
      const task2 = makeTask({ id: 'a1000002', larkAppId: appId, chatId: 'oc_g', executionPosition: 'task', rootMessageId: undefined });
      store.createDirect(task2);
      expect(scheduler.bindActiveTaskRunAnchor({
        appId, taskId: task2.id, chatId: 'oc_g', rootMessageId: null, runId: 'run2', sessionId: 's2', workerGeneration: 2,
      })).toBe(true);
      expect(scheduler.bindRuntimeTaskRootMessageId(task2.id, 'om_stale_root', appId, 'task-materialize', {
        activeRunGuard: {
          appId, chatId: 'oc_g', runId: 'run1', sessionId: 's1', workerGeneration: 1,
          expectedRunId: 'run1', expectedSessionId: 's1', expectedGeneration: 1,
        },
      })).toBe(false);
      expect(store.getRecord(appId, task2.id)?.task.rootMessageId).toBeUndefined();
      expect(store.getScopeBinding(appId, task2.id)?.activeRunId).toBe('run2');

      // #04: stable idempotencyKey survives failures; remote-accepted-before-local-commit resends same key; async void stays pending.
      const task3 = makeTask({ id: 'a1000003', larkAppId: appId, chatId: 'oc_g' });
      store.createDirect(task3);
      const seenKeys: string[] = [];
      let remoteAccepted = false;
      scheduler.setScheduleRemovedObserver(async (_task, meta) => {
        seenKeys.push(meta?.idempotencyKey ?? '');
        if (seenKeys.length === 1) {
          remoteAccepted = true;
          throw new Error('response_lost_after_remote_accept');
        }
        return true;
      });
      scheduler.removeTask(task3.id);
      await new Promise(r => setImmediate(r));
      expect(remoteAccepted).toBe(true);
      scheduler.flushPendingSidecars(appId, task3.id);
      await new Promise(r => setImmediate(r));
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[0]).toBeTruthy();
      expect(seenKeys[1]).toBe(seenKeys[0]);
      expect(store.listPendingSidecars(appId, task3.id)).toEqual([]);

      const task4 = makeTask({ id: 'a1000004', larkAppId: appId, chatId: 'oc_g' });
      store.createDirect(task4);
      scheduler.setScheduleRemovedObserver(async () => {});
      scheduler.removeTask(task4.id);
      await new Promise(r => setImmediate(r));
      expect(store.listPendingSidecars(appId, task4.id).map(s => s.kind)).toEqual(['removed_observer']);

      // #01 (r4): parent DB with v1_pending_upgrade=1 and NULL snapshot columns clears clean bookkeeping
      // and revoked rows (so cleanup proceeds), while isolating rows whose definition changed.
      const taskBookkeep = makeTask({ id: 'a1000005', larkAppId: appId, chatId: 'oc_g', prompt: 'orig' });
      const taskChanged = makeTask({ id: 'a1000006', larkAppId: appId, chatId: 'oc_g', prompt: 'orig' });
      const taskRevoked = makeTask({ id: 'a1000007', larkAppId: appId, chatId: 'oc_g', prompt: 'orig' });
      store.createDirect(taskBookkeep);
      store.createDirect(taskChanged);
      store.createDirect(taskRevoked);
      const revTs = '2026-12-21T02:00:00.000Z';
      const origV2Hashes = new Map<string, string>();
      const preDb = openDatabaseSyncOrThrow(join(dir, 'schedule-authority.sqlite'));
      try {
        for (const tid of [taskBookkeep.id, taskChanged.id, taskRevoked.id]) {
          const r = preDb.prepare('SELECT canonical_hash FROM schedule_task_definition_hashes WHERE app_id=? AND task_id=?')
            .get(appId, tid) as { canonical_hash: string };
          origV2Hashes.set(tid, r.canonical_hash);
        }
      } finally {
        preDb.close();
      }
      store.updateTask(appId, taskBookkeep.id, cur => ({ ...cur, lastStatus: 'ok' }));
      store.updateTask(appId, taskChanged.id, cur => ({ ...cur, prompt: 'changed_without_snapshot' }));
      store.revoke(appId, taskRevoked.id);
      const legacyDb = openDatabaseSyncOrThrow(join(dir, 'schedule-authority.sqlite'));
      try {
        legacyDb.exec('DROP TRIGGER IF EXISTS schedule_authority_tasks_v1_write_marker;');
        for (const tid of [taskBookkeep.id, taskChanged.id, taskRevoked.id]) {
          legacyDb.prepare(`
            UPDATE schedule_task_definition_hashes
            SET canonical_hash=?, v1_pending_upgrade=1, pending_v1_task_json=NULL, pending_v1_hash=NULL, pending_v1_updated_at=NULL
            WHERE app_id=? AND task_id=?
          `).run(origV2Hashes.get(tid)!, appId, tid);
        }
        // #04 (r4): cross-version NULL idempotency_key backfills to parent `${appId}:${taskId}:${updatedAt}` format.
        legacyDb.prepare(`
          INSERT OR REPLACE INTO schedule_pending_sidecars
            (app_id, task_id, kind, payload_json, attempts, last_error, idempotency_key, updated_at)
          VALUES (?, ?, 'removed_observer', ?, 0, NULL, NULL, ?)
        `).run(appId, taskRevoked.id, JSON.stringify(taskRevoked), revTs);
      } finally {
        legacyDb.close();
      }
      const reopened = ScheduleAuthorityStore.open(dir);
      try {
        scheduler.setScheduleAuthorityStore(reopened);
        expect(reopened.getRecord(appId, taskBookkeep.id)?.task.lastStatus).toBe('ok');
        expect(() => reopened.getRecord(appId, taskChanged.id)).toThrow('schedule_authority_canonical_mismatch');
        expect(reopened.getRecord(appId, taskRevoked.id)?.state).toBe('revoked');
        const seenLegacyKeys = new Set<string>();
        let appliedCount = 0;
        const receiver = async (_task: unknown, meta?: { idempotencyKey?: string }) => {
          const key = meta?.idempotencyKey ?? '';
          if (!seenLegacyKeys.has(key)) {
            seenLegacyKeys.add(key);
            appliedCount++;
          }
          return true;
        };
        await receiver(taskRevoked, { idempotencyKey: `${appId}:${taskRevoked.id}:${revTs}` });
        scheduler.setScheduleRemovedObserver(receiver);
        scheduler.flushPendingSidecars(appId, taskRevoked.id);
        await new Promise(r => setImmediate(r));
        expect([...seenLegacyKeys]).toEqual([`${appId}:${taskRevoked.id}:${revTs}`]);
        expect(appliedCount).toBe(1);
        expect(reopened.listPendingSidecars(appId, taskRevoked.id)).toEqual([]);

        // #02 (r4): paused task with matching manualRunAuthorization upgrades gen 0->1 only with allowPausedManual.
        const pausedTask = makeTask({ id: 'a1000008', larkAppId: appId, chatId: 'oc_g', enabled: false, executionPosition: 'task', rootMessageId: undefined });
        reopened.createDirect(pausedTask);
        reopened.updateTask(appId, pausedTask.id, cur => ({
          ...cur,
          enabled: false,
          manualRunAuthorization: { runId: 'run-manual-1', grantedAt: revTs },
        }));
        expect(scheduler.bindActiveTaskRunAnchor({
          appId, taskId: pausedTask.id, chatId: 'oc_g', rootMessageId: null,
          runId: 'run-manual-1', sessionId: 's_manual', workerGeneration: 0,
          allowPausedManual: true,
        })).toBe(true);
        expect(scheduler.bindActiveTaskRunAnchor({
          appId, taskId: pausedTask.id, chatId: 'oc_g', rootMessageId: null,
          runId: 'run-manual-1', sessionId: 's_manual', workerGeneration: 1,
          expectedRunId: 'run-manual-1', expectedSessionId: 's_manual', expectedGeneration: 0,
        })).toBe(false);
        expect(reopened.getScopeBinding(appId, pausedTask.id)?.activeRunGeneration).toBe(0);
        expect(scheduler.bindActiveTaskRunAnchor({
          appId, taskId: pausedTask.id, chatId: 'oc_g', rootMessageId: null,
          runId: 'run-manual-1', sessionId: 's_manual', workerGeneration: 1,
          expectedRunId: 'run-manual-1', expectedSessionId: 's_manual', expectedGeneration: 0,
          allowPausedManual: true,
        })).toBe(true);
        expect(reopened.getScopeBinding(appId, pausedTask.id)?.activeRunGeneration).toBe(1);
      } finally {
        reopened.close();
        scheduler.setScheduleAuthorityStore(store);
      }
    } finally {
      scheduler.setScheduleRemovedObserver(undefined);
      scheduler.setScheduleAuthorityStore(null);
      store.close();
      config.session.dataDir = prevDataDir;
    }
  });

  it('#07/#09: isolates 5h automatic quota window from login-change attempts and retains replayable receipts across 65 ordinary inputs and 1,025 unsettled tasks', () => {
    // #07: non-automatic login change at +299m does NOT push back automatic window at +300m.
    const refusal = { id: 'ep_r3', at: 1000, login: 'A', limit: { retryAtMs: 100_000, retryReady: false, kind: 'usage' as const } };
    let q = advanceClaudeQuota(undefined, { kind: 'refused', refusal }, 1000);
    q = advanceClaudeQuota(q, { kind: 'menu', episodeId: 'ep_r3', requestId: 'r1', inputTurnId: 'a', automatic: true, login: 'A', canEscape: true }, 100_000);
    q = advanceClaudeQuota(q, { kind: 'attempted', episodeId: 'ep_r3', claimId: 'r1', turnId: 'a', at: 100_010 }, 100_010);
    q = advanceClaudeQuota(q, { kind: 'released', episodeId: 'ep_r3', claimId: 'r1' }, 100_011);
    const t299 = 100_010 + 299 * 60_000;
    q = advanceClaudeQuota(q, { kind: 'menu', episodeId: 'ep_r3', requestId: 'r2', inputTurnId: 'b', login: 'B', canEscape: true }, t299);
    q = advanceClaudeQuota(q, { kind: 'attempted', episodeId: 'ep_r3', claimId: 'r2', turnId: 'b', at: t299 + 1 }, t299 + 1);
    q = advanceClaudeQuota(q, { kind: 'released', episodeId: 'ep_r3', claimId: 'r2' }, t299 + 2);
    expect(claudeQuotaAutomaticWindowReady(q!.active!, 100_010 + 300 * 60_000)).toBe(true);

    // #07 (r4): upgraded legacy episode missing lastAutomaticAttemptAt falls back to lastAttemptAt
    // so a 299m attempt does NOT re-grant at 300m, even after a later non-automatic login attempt.
    const t0 = 5_000;
    const t299Leg = t0 + 299 * 60_000;
    const t300Leg = t0 + 300 * 60_000;
    const legacyState = {
      active: {
        id: 'ep_leg',
        at: 1_000,
        login: 'A',
        limit: { retryAtMs: t0, retryReady: false, kind: 'usage' as const },
        automaticAttempted: true as const,
        lastAttemptAt: t299Leg,
      },
    };
    expect(claudeQuotaAutomaticWindowReady(legacyState.active, t300Leg)).toBe(false);
    expect(advanceClaudeQuota(
      advanceClaudeQuota(legacyState, { kind: 'observe' }, t300Leg),
      { kind: 'menu', episodeId: 'ep_leg', requestId: 'r_leg', inputTurnId: 'next', automatic: true, canEscape: true },
      t300Leg,
    )?.active?.claim).toBeUndefined();
    const afterNonAutoMenu = advanceClaudeQuota(
      legacyState,
      { kind: 'menu', episodeId: 'ep_leg', requestId: 'r_swap', inputTurnId: 'swap', login: 'B', canEscape: true },
      t300Leg,
    );
    const afterNonAutoAttempt = advanceClaudeQuota(
      afterNonAutoMenu,
      { kind: 'attempted', episodeId: 'ep_leg', claimId: 'r_swap', turnId: 'swap', at: t300Leg + 1 },
      t300Leg + 1,
    );
    expect(afterNonAutoAttempt?.active?.lastAutomaticAttemptAt).toBe(t299Leg);

    // #09: 65 distinct ordinary inputs survive restart and block replay; 1,025 unsettled tasks block replay.
    const dir = makeTempDir('bmx-r3-follow-');
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dir;
    try {
      const appId = 'cli_r3_follow';
      const chatId = 'oc_r3_follow';
      sessionStore.init(appId);
      const y = sessionStore.createSession(chatId, 'om_b', 'om_b', 'group', 'thread');
      y.larkAppId = appId;
      recordAcceptedSessionActivity(y, '', new Date(300).toISOString(), `${y.sessionId}\0b\0`);
      sessionStore.updateSession(y);
      let z = sessionStore.createSession(chatId, 'om_c', 'om_c', 'group', 'thread');
      z.larkAppId = appId;
      for (let i = 0; i < 65; i++) {
        recordAcceptedSessionActivity(z, '', new Date(i + 10).toISOString(), `${z.sessionId}\0ind${i}\0`);
      }
      sessionStore.updateSession(z);
      sessionStore.init(appId);
      z = sessionStore.getSession(z.sessionId)!;
      const reloadedY = sessionStore.getSession(y.sessionId)!;
      const task = { id: 'ab000000', larkAppId: appId, chatId, rootMessageId: 'om_missing' };
      expect(resolveFollowActiveRoot(task, () => [z, reloadedY])).toMatchObject({ rootMessageId: 'om_b' });
      expect(recordAcceptedSessionActivity(z, '', new Date(500).toISOString(), `${z.sessionId}\0ind0\0`)).toBe(false);
      expect(resolveFollowActiveRoot(task, () => [z, reloadedY])).toMatchObject({ rootMessageId: 'om_b' });

      const w: any = { sessionId: 'w', scheduledRunOutstanding: {} };
      for (let i = 0; i < 1025; i++) {
        w.scheduledRunOutstanding[`t${i}`] = true;
        recordAcceptedSessionActivity(w, `${appId}:k${i}`, new Date(i + 1).toISOString(), `w\0t${i}\0`);
      }
      expect(recordAcceptedSessionActivity(w, `${appId}:k0`, new Date(2000).toISOString(), 'w\0t0\0')).toBe(false);
    } finally {
      config.session.dataDir = prevDataDir;
    }
  });
});
