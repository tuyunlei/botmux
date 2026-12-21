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

  it('replays 12-20/21 concurrent items with pluginsActive never coalescing, merging, or reordering FIFO', () => {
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
    batches.coalesce(head, pending, () => 'thread:om_root', () => true, { pluginsActive: true });
    expect(pending).toHaveLength(1);
    expect(head.turnId).toBe('om_item_a');
    expect(pending[0]?.turnId).toBe('om_item_b');
    expect(batches.members('om_item_a')).toEqual([]);
    expect(mergeQueuedCliInput([head], next, { pluginsActive: true })).toBe(false);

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
