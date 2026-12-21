import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  assertSessionCurrent,
  detectManagedSessionClue,
  isHostOnlyMode,
  projectSessionScope,
  requireSessionAuthority,
  sameLiveExecutionOrigin,
  SessionAuthorityError,
} from '../src/core/session-authority.js';
import {
  assertCreateScope,
  assertTaskScope,
  assertUpdateScope,
  assertWorkingDirContainment,
} from '../src/core/schedule-session-scope.js';
import { scheduleTaskRevisionFingerprint, ScheduleTaskGenerationConflictError } from '../src/core/schedule-task-generation.js';
import { parseScheduledTurnId } from '../src/core/scheduled-turn-provenance.js';
import { isUntilDoneClosed, UNTIL_DONE_NOTE_MAX_CHARS } from '../src/services/schedule-until-done.js';
import { readManagedScheduleUpdate } from '../src/core/schedule-managed-update.js';
import { isSchedulePrivateDelivery } from '../src/core/schedule-result-targets.js';
import { isSilentMessageListenerSession } from '../src/core/message-listener-silence.js';

const REPO = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-mut-')));
afterAll(() => rmSync(REPO, { recursive: true, force: true }));

const source = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
function extractFn(name: string): string {
  const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!fn) throw new Error(`missing function ${name} in src/daemon.ts`);
  return fn.getText(source);
}
function extractRoute(routeConst: string): string {
  const stmt = source.statements.find(n => ts.isExpressionStatement(n)
    && ts.isCallExpression(n.expression)
    && n.expression.expression.getText(source) === 'ipcRoute'
    && n.expression.arguments[1]?.getText(source) === routeConst) as ts.ExpressionStatement | undefined;
  if (!stmt) throw new Error(`missing route ${routeConst}`);
  return (stmt.expression as ts.CallExpression).arguments[2].getText(source);
}

const code = ts.transpileModule([
  extractFn('capabilityScheduleWorkingDir'),
  extractFn('readScheduleOriginClaimFromBody'),
  extractFn('resolveThreadRootOwnershipForChatSession'),
  extractFn('deriveLegacyTaskSpaceKey'),
  extractFn('checkTaskWorkingDirForAction'),
  extractFn('projectDaemonTaskScope'),
  extractFn('resolveScheduleAuditSourceMessageId'),
  extractFn('resolveDaemonScheduleSession'),
  extractFn('sendAuthorityError'),
  `const handler = ${extractRoute('SCHEDULE_MANAGED_MUTATE_ROUTE')};`,
].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

const CAP = 'c'.repeat(64);
function harness(opts: {
  action?: string;
  id?: string;
  turnId?: string;
  body?: Record<string, unknown>;
  record?: Record<string, unknown>;
  session?: Record<string, unknown>;
  trustedHost?: boolean;
  records?: any[];
  resolveLoopbackPeerProcesses?: (...args: any[]) => Promise<any>;
  attestCurrentExecutionLoopbackPeer?: (...args: any[]) => any;
} = {}) {
  const turnId = opts.turnId ?? 'trg_any_turn';
  const ds: any = {
    larkAppId: 'cli_target',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    workingDir: REPO,
    workerGeneration: 7,
    worker: { killed: false, exitCode: null, connected: true },
    managedTurnOrigin: { capability: CAP, turnId, dispatchAttempt: 1 },
    session: {
      sessionId: 's1',
      status: 'active',
      scope: 'thread',
      rootMessageId: 'om_root',
      ...(opts.session ?? {}),
    },
  };
  const record: any = {
    kind: 'direct',
    state: 'active',
    selfManage: false,
    scopeBinding: {
      installationKey: 'cli_target',
      tenantKey: 'cli_target',
      spaceKey: 'default:cli_target:cli_target:oc_chat',
      managementScope: 'thread',
      fixedRootMessageId: 'om_root',
    },
    task: {
      id: 'a1b2c3d4',
      larkAppId: 'cli_target',
      chatId: 'oc_chat',
      executionPosition: 'topic',
      rootMessageId: 'om_root',
      workingDir: REPO,
      enabled: true,
      schedule: '0 9 * * *',
      prompt: 'old',
    },
    ...(opts.record ?? {}),
  };
  const scheduler = {
    removeTask: vi.fn(() => true),
    disableTask: vi.fn(() => true),
    enableTask: vi.fn(() => true),
    runTaskNow: vi.fn(() => true),
    completeTask: vi.fn((): { ok: boolean; replay?: boolean; error?: string } => ({ ok: true })),
    flushPendingSidecars: vi.fn(),
  };
  const applyManagedScheduleUpdate = vi.fn((_id: string, _appId: string, updates: Record<string, unknown>) => ({
    ok: true,
    task: { schedule: String(updates.schedule ?? '0 9 * * *'), nextRunAt: null, enabled: true },
  }));
  const body: any = {
    sessionId: 's1',
    originCapability: CAP,
    originTurnId: turnId,
    originDispatchAttempt: 1,
    action: opts.action ?? 'pause',
    id: opts.id ?? 'a1b2c3d4',
    ...(opts.body ?? {}),
  };
  const activeMap = new Map<string, any>([['cli_target:oc_chat:s1', ds]]);
  let lastRes: any;
  const scope: any = {
    assertSessionCurrent,
    detectManagedSessionClue,
    isHostOnlyMode,
    projectSessionScope,
    requireSessionAuthority,
    sameLiveExecutionOrigin,
    SessionAuthorityError,
    resolveLoopbackPeerProcesses: opts.resolveLoopbackPeerProcesses ?? (async () => ({ ok: false, reason: 'socket_unavailable' })),
    attestCurrentExecutionLoopbackPeer: opts.attestCurrentExecutionLoopbackPeer ?? (() => null),
    assertCreateScope,
    assertTaskScope,
    assertUpdateScope,
    assertWorkingDirContainment,
    scheduleTaskRevisionFingerprint,
    ScheduleTaskGenerationConflictError,
    parseScheduledTurnId,
    isUntilDoneClosed,
    UNTIL_DONE_NOTE_MAX_CHARS,
    readManagedScheduleUpdate,
    isSchedulePrivateDelivery,
    isSilentMessageListenerSession,
    existsSync,
    realpathSync,
    validateRoleLibraryPath: vi.fn(() => ({ ok: false })),
    readJsonBody: async () => body,
    isTrustedHostIpcRequest: () => opts.trustedHost === true,
    selfDaemonLarkAppId: 'cli_target',
    jsonRes: (_res: unknown, status: number, value: unknown) => {
      lastRes = { status, value };
      return lastRes;
    },
    findActiveBySessionId: (sid: string) => sid === 's1' ? ds : undefined,
    daemonSessionAuthorityRegistry: {
      findActiveBySessionId: (sid: string) => sid === 's1' ? ds : undefined,
      activeSessions: activeMap,
      activeSessionKey: (candidate: any) => `${candidate.larkAppId}:${candidate.chatId}:${candidate.session.sessionId}`,
    },
    activeSessions: activeMap,
    scheduleAuthorityStore: {
      getRecord: vi.fn((_appId: string, id: string) => id === record.task.id ? record : undefined),
      listRecords: vi.fn(() => opts.records ?? [record]),
    },
    scheduler,
    applyManagedScheduleUpdate,
  };
  const handler = new Function('scope', `with (scope) { ${code}; return handler; }`)(scope);
  return { ds, record, body, scope, scheduler, applyManagedScheduleUpdate, run: async () => { lastRes = undefined; await handler({}, {}); return lastRes; } };
}

describe('single-model schedule managed mutation route', () => {
  it.each(['update', 'pause', 'resume', 'remove', 'run', 'done'])(
    'allows %s from a non-isolated live scheduled turn via verified peer lineage without originClaim', async action => {
      const turnId = 'schedule:a1b2c3d4:850846d2-0f3d-4895-99e4-7f90aa9b2416';
      const h = harness({
        action,
        id: action === 'done' ? 'self' : 'a1b2c3d4',
        turnId,
        session: {
          scheduledRuns: { [turnId]: { taskId: 'a1b2c3d4', runId: 'r1', turnId, trigger: 'scheduler', silent: true } },
          scheduledRunOutstanding: { [turnId]: true },
        },
        body: {
          originCapability: undefined,
          originTurnId: undefined,
          originDispatchAttempt: undefined,
          ...(action === 'update' ? { prompt: 'updated' } : {}),
        },
        resolveLoopbackPeerProcesses: async () => ({ ok: true, peer: { pid: 5555, procStart: 'birth-5555' } }),
        attestCurrentExecutionLoopbackPeer: () => ({
          ds: h.ds, turnId, generation: 7, dispatchAttempt: 1, capability: CAP,
          workerPid: 4242, workerProcStart: 'birth-4242', processIdentities: ['111:birth-111'],
        }),
      });
      const res = await h.run();
      expect(res.status).toBe(200);
      expect(res.value.ok).toBe(true);
    },
  );

  it.each(['update', 'pause', 'resume', 'remove', 'run', 'done'])(
    'allows %s from a non-human/callerless turn within the same scope', async action => {
      const h = harness({
        action,
        turnId: 'opaque_background_turn',
        body: action === 'update' ? { prompt: 'updated' } : {},
      });
      const res = await h.run();
      expect(res.status).toBe(200);
      expect(res.value.ok).toBe(true);
    },
  );

  it('passes expectedFingerprint and execution audit tuple to mutations', async () => {
    const h = harness({ action: 'update', body: { prompt: 'changed', messageTrigger: { senderIds: ['ou_bot'] } } });
    const res = await h.run();
    expect(res.status).toBe(200);
    expect(h.applyManagedScheduleUpdate).toHaveBeenCalledWith(
      'a1b2c3d4',
      'cli_target',
      expect.objectContaining({ prompt: 'changed', messageTrigger: { senderIds: ['ou_bot'] } }),
      expect.objectContaining({
        expectedFingerprint: expect.stringMatching(/^rev1:/),
        audit: expect.objectContaining({ sessionId: 's1', turnId: 'trg_any_turn', dispatchAttempt: 1, workerGeneration: 7, action: 'update' }),
      }),
    );
  });

  it('maps CAS generation conflict to 409', async () => {
    const h = harness({ action: 'pause' });
    h.scheduler.disableTask.mockImplementationOnce(() => {
      throw new ScheduleTaskGenerationConflictError();
    });
    const res = await h.run();
    expect(res.status).toBe(409);
    expect(res.value.error).toBe('schedule_task_generation_changed');
  });

  it('returns 404 for cross-chat or cross-root tasks without leaking existence', async () => {
    const crossChat = harness({
      record: {
        task: { id: 'a1b2c3d4', larkAppId: 'cli_target', chatId: 'oc_other', executionPosition: 'top-level', workingDir: REPO, enabled: true },
        scopeBinding: { installationKey: 'cli_target', tenantKey: 'cli_target', spaceKey: 'default:cli_target:cli_target:oc_other', managementScope: 'chat', fixedRootMessageId: null },
      },
    });
    expect((await crossChat.run()).status).toBe(404);

    const crossRoot = harness({
      record: {
        task: { id: 'a1b2c3d4', larkAppId: 'cli_target', chatId: 'oc_chat', executionPosition: 'topic', rootMessageId: 'om_other', workingDir: REPO, enabled: true },
        scopeBinding: { installationKey: 'cli_target', tenantKey: 'cli_target', spaceKey: 'default:cli_target:cli_target:oc_chat', managementScope: 'thread', fixedRootMessageId: 'om_other' },
      },
    });
    expect((await crossRoot.run()).status).toBe(404);
  });

  it('blocks thread sessions from changing trigger chatId or adding private recipients', async () => {
    const triggerMove = harness({
      action: 'update',
      body: { messageTrigger: { senderIds: ['ou_bot'], chatId: 'oc_other' } },
    });
    expect((await triggerMove.run()).value.error).toBe('target_chat_forbidden');

    const privateUser = harness({
      action: 'update',
      body: { resultDelivery: { users: ['ou_priv'], chats: [] } },
    });
    expect((await privateUser.run()).value.error).toBe('private_recipient_forbidden');
  });

  it('resolves remove self strictly from active registered run binding, returning 200 replay when revoked in-scope', async () => {
    const unboundScheduled = harness({
      action: 'remove',
      id: 'self',
      turnId: 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc',
      record: { state: 'revoked' },
    });
    const unboundRes = await unboundScheduled.run();
    expect(unboundRes.status).toBe(400);
    expect(unboundRes.value.error).toBe('schedule_self_ambiguous');

    const scheduled = harness({
      action: 'remove',
      id: 'self',
      turnId: 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc',
      record: { state: 'revoked' },
    });
    scheduled.ds.session.scheduledRuns = {
      'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc': {
        taskId: 'a1b2c3d4',
        runId: 'run-1',
        turnId: 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc',
      },
    };
    scheduled.ds.session.scheduledRunOutstanding = {
      'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc': true,
    };
    const res = await scheduled.run();
    expect(res.status).toBe(200);
    expect(res.value).toEqual({ ok: true, replay: true });

    const outOfScopeRevoked = harness({
      action: 'remove',
      id: 'a1b2c3d4',
      record: {
        state: 'revoked',
        task: { id: 'a1b2c3d4', larkAppId: 'cli_target', chatId: 'oc_other', executionPosition: 'top-level', workingDir: REPO },
        scopeBinding: { installationKey: 'cli_target', tenantKey: 'cli_target', spaceKey: 'default:cli_target:cli_target:oc_other', managementScope: 'chat', fixedRootMessageId: null },
      },
    });
    expect((await outOfScopeRevoked.run()).status).toBe(404);

    const byAnchor = harness({ action: 'remove', id: 'self', turnId: 'opaque_turn' });
    byAnchor.ds.session.scheduledRuns = { opaque_turn: { taskId: 'a1b2c3d4', runId: 'run-1', turnId: 'opaque_turn' } };
    byAnchor.ds.session.scheduledRunOutstanding = { opaque_turn: true };
    byAnchor.record.scopeBinding.activeRunId = 'run-1';
    byAnchor.record.scopeBinding.activeRunSessionId = byAnchor.ds.session.sessionId;
    byAnchor.record.scopeBinding.activeRunChatId = 'oc_chat';
    byAnchor.record.scopeBinding.activeRunRootMessageId = 'om_root';
    expect((await byAnchor.run()).status).toBe(200);
    expect(byAnchor.scheduler.removeTask).toHaveBeenCalledWith('a1b2c3d4', expect.stringMatching(/^rev1:/), expect.any(Object));

    const unboundOpaque = harness({ action: 'remove', id: 'self', turnId: 'opaque_turn' });
    unboundOpaque.record.scopeBinding.activeRunId = 'run-1';
    unboundOpaque.record.scopeBinding.activeRunChatId = 'oc_chat';
    unboundOpaque.record.scopeBinding.activeRunRootMessageId = 'om_root';
    expect((await unboundOpaque.run()).status).toBe(400);
    expect((await unboundOpaque.run()).value.error).toBe('schedule_self_ambiguous');
  });

  it('rejects pause on revoked, run on paused, resume on closed until-done, and stale origin', async () => {
    const pauseRevoked = harness({ action: 'pause', record: { state: 'revoked' } });
    expect((await pauseRevoked.run()).status).toBe(404);

    const runPaused = harness({
      action: 'run',
      record: { state: 'paused', task: { id: 'a1b2c3d4', larkAppId: 'cli_target', chatId: 'oc_chat', executionPosition: 'topic', rootMessageId: 'om_root', workingDir: REPO, enabled: false } },
    });
    expect((await runPaused.run()).value.error).toBe('schedule_task_disabled');

    const resumeClosed = harness({
      action: 'resume',
      record: { task: { id: 'a1b2c3d4', larkAppId: 'cli_target', chatId: 'oc_chat', executionPosition: 'topic', rootMessageId: 'om_root', workingDir: REPO, enabled: false, disabledReason: 'until_done_completed', untilDone: {} } },
    });
    expect((await resumeClosed.run()).value.error).toBe('schedule_until_done_closed');

    const stale = harness({ action: 'remove', body: { originCapability: 'f'.repeat(64) } });
    expect((await stale.run()).status).toBe(409);
    expect(stale.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('allows safe pause/remove/done even when the pinned working directory no longer exists, while refusing update/run', async () => {
    const missingDir = join(REPO, 'vanished-dir');
    for (const action of ['pause', 'remove', 'done']) {
      const h = harness({
        action,
        record: { task: { id: 'a1b2c3d4', larkAppId: 'cli_target', chatId: 'oc_chat', executionPosition: 'topic', rootMessageId: 'om_root', workingDir: missingDir, enabled: true } },
      });
      expect((await h.run()).status).toBe(200);
    }
    for (const action of ['update', 'run']) {
      const h = harness({
        action,
        body: action === 'update' ? { prompt: 'x' } : {},
        record: { task: { id: 'a1b2c3d4', larkAppId: 'cli_target', chatId: 'oc_chat', executionPosition: 'topic', rootMessageId: 'om_root', workingDir: missingDir, enabled: true } },
      });
      expect((await h.run()).status).toBe(403);
    }
  });
});
