import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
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
import { readMessageTriggerInput, resolveMessageTriggerForTask } from '../src/core/schedule-message-trigger.js';
import { isSchedulePrivateDelivery, normalizeScheduleResultDelivery, SCHEDULE_PRIVATE_CHAT_ID } from '../src/core/schedule-result-targets.js';
import { isSilentMessageListenerSession, messageListenerSendBlocked } from '../src/core/message-listener-silence.js';
import { resolveRunAs } from '../src/core/run-as.js';
import { parseSchedule } from '../src/core/scheduler.js';
import { config } from '../src/config.js';
import * as realScheduler from '../src/core/scheduler.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import * as scheduleStore from '../src/services/schedule-store.js';

const REPO = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-add-')));
const OUTSIDE = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-out-')));
const ROLE_LIB = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-role-')));
afterAll(() => {
  rmSync(REPO, { recursive: true, force: true });
  rmSync(OUTSIDE, { recursive: true, force: true });
  rmSync(ROLE_LIB, { recursive: true, force: true });
});

const source = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
function extractFn(name: string): string {
  const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!fn) throw new Error(`missing function ${name} in src/daemon.ts`);
  return fn.getText(source);
}
function extractConst(name: string): string {
  for (const stmt of source.statements) {
    if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === name)) {
      return stmt.getText(source);
    }
  }
  throw new Error(`missing const ${name} in src/daemon.ts`);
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
  extractConst('SESSION_CREATE_TASK_WHITELIST'),
  `const addHandler = ${extractRoute('SCHEDULE_DELEGATED_ADD_ROUTE')};`,
  `const listHandler = ${extractRoute('SCHEDULE_LIST_ROUTE')};`,
].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

const CAP = 'c'.repeat(64);
function harness(opts: {
  body?: Record<string, unknown>;
  session?: Record<string, unknown>;
  ds?: Record<string, unknown>;
  trustedHost?: boolean;
  records?: unknown[];
  messageChatIds?: Record<string, string | null>;
  resolveLoopbackPeerProcesses?: (...args: any[]) => Promise<any>;
  attestCurrentExecutionLoopbackPeer?: (...args: any[]) => any;
} = {}) {
  const turnId = String(opts.ds?.turnId ?? 'trg_any_source');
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
      sessionId: 'target-session',
      status: 'active',
      scope: 'thread',
      rootMessageId: 'om_root',
      replyTargets: { [turnId]: { rootMessageId: 'om_root' } },
      ...(opts.session ?? {}),
    },
    ...(opts.ds ?? {}),
  };
  const activeMap = new Map<string, any>([['cli_target:oc_chat:target-session', ds]]);
  const body: any = {
    sessionId: 'target-session',
    originCapability: CAP,
    originTurnId: turnId,
    originDispatchAttempt: 1,
    task: {
      id: 'a1b2c3d4',
      name: 'poll',
      schedule: 'every 30m',
      prompt: 'check status',
      workingDir: REPO,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      executionPosition: 'topic',
      larkAppId: 'cli_target',
    },
    ...(opts.body ?? {}),
  };
  const addTaskWithReplay = vi.fn((params: any, _ctx?: any) => ({
    replay: false,
    task: { ...params, enabled: true, createdAt: '2026-12-21T00:00:00.000Z' },
  }));
  const records: any[] = opts.records ?? [];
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
    readMessageTriggerInput,
    resolveMessageTriggerForTask,
    normalizeScheduleResultDelivery,
    isSchedulePrivateDelivery,
    SCHEDULE_PRIVATE_CHAT_ID,
    isSilentMessageListenerSession,
    messageListenerSendBlocked,
    readJsonBody: async () => body,
    existsSync,
    realpathSync,
    validateRoleLibraryPath: vi.fn((p: string, _base: unknown, appId: string) => {
      if (appId === 'cli_target' && p === ROLE_LIB) return { ok: true, resolvedPath: ROLE_LIB };
      return { ok: false };
    }),
    isTrustedHostIpcRequest: () => opts.trustedHost === true || body.remoteRunnerSessionTool === true,
    selfDaemonLarkAppId: 'cli_target',
    jsonRes: (_res: unknown, status: number, value: unknown) => {
      lastRes = { status, value };
      return lastRes;
    },
    findActiveBySessionId: (sid: string) => sid === ds.session.sessionId ? ds : undefined,
    daemonSessionAuthorityRegistry: {
      findActiveBySessionId: (sid: string) => sid === ds.session.sessionId ? ds : undefined,
      activeSessions: activeMap,
      activeSessionKey: (candidate: any) => `${candidate.larkAppId}:${candidate.chatId}:${candidate.session.sessionId}`,
    },
    activeSessions: activeMap,
    getChatRoutingFacts: vi.fn(async () => ({ external: false, mode: 'group' })),
    logger: { warn: vi.fn() },
    getMessageChatId: vi.fn(async (_appId: string, msgId: string) => opts.messageChatIds?.[msgId] ?? null),
    resolveRunAs: vi.fn(async (appId: string, chatId: string, runAs: unknown) =>
      resolveRunAs(appId, chatId, runAs, {
        resolveAllowedUsersWithMap: async () => ({ map: new Map() }),
        resolveUnionIdFromOpenId: async () => runAs === 'ou_allowed' ? 'on_allowed' : null,
        canOperate: (_a, _c, id) => id === 'ou_allowed',
      })),
    scheduleAuthorityStore: {
      listRecords: vi.fn(() => records),
      getRecord: vi.fn(() => undefined),
    },
    scheduler: { parseSchedule, addTaskWithReplay },
    config,
  };
  const handlers = new Function('scope', `with (scope) { ${code}; return { addHandler, listHandler }; }`)(scope);
  return {
    ds,
    body,
    scope,
    activeMap,
    addTaskWithReplay,
    runAdd: async () => { lastRes = undefined; await handlers.addHandler({}, {}); return lastRes; },
    runList: async () => { lastRes = undefined; await handlers.listHandler({}, {}); return lastRes; },
  };
}

describe('single-model schedule add & list routes', () => {
  it.each([undefined, { retryMinutes: 30 }])(
    'refuses session-bound creation from a personal-substitute lane, including until-done: %s',
    async untilDone => {
      const h = harness();
      h.ds.session.personalSubstituteSessionLane = 'read-only';
      if (untilDone) h.body.task.untilDone = untilDone;

      expect(await h.runAdd()).toMatchObject({
        status: 403,
        value: { ok: false, error: 'schedule_personal_lane_unsupported' },
      });
      expect(h.addTaskWithReplay).not.toHaveBeenCalled();

    },
  );
  it.each([
    'om_human_msg',
    'trg_bot_proposal',
    'schedule:deadbeef:run-1',
    'bmx-continuation-1',
    'opaque-background-turn',
  ])('creates ownerless same-scope task for any admitted turn id (%s) without bot grants', async turnId => {
    const h = harness({
      ds: { turnId, managedTurnOrigin: { capability: CAP, turnId, dispatchAttempt: 1 }, activeInteractiveTurn: undefined },
      body: { originTurnId: turnId },
    });
    const res = await h.runAdd();
    expect(res.status).toBe(201);
    expect(res.value).toMatchObject({ ok: true, replay: false, task: { id: 'a1b2c3d4', chatId: 'oc_chat' } });
    expect(h.addTaskWithReplay).toHaveBeenCalledWith(
      expect.objectContaining({ owner: { kind: 'ownerless' }, larkAppId: 'cli_target', chatId: 'oc_chat' }),
      expect.objectContaining({ directTurn: expect.objectContaining({ turnId, targetGeneration: 7 }) }),
    );
  });

  it('creates atomically with messageTrigger in a single request and returns 200 replay on identical retry', async () => {
    const h = harness({
      body: {
        task: {
          id: 'a1b2c3d4', name: 'triggered', schedule: '0 9 * * *', prompt: 'run',
          workingDir: REPO, chatId: 'oc_chat', rootMessageId: 'om_root',
          executionPosition: 'topic', larkAppId: 'cli_target',
          messageTrigger: { senderIds: ['ou_mail_bot'], maxPerHour: 3 },
        },
      },
    });
    h.addTaskWithReplay.mockReturnValueOnce({ replay: true, task: { id: 'a1b2c3d4' } });
    const res = await h.runAdd();
    expect(res.status).toBe(200);
    expect(res.value).toMatchObject({ ok: true, replay: true });
    expect(h.addTaskWithReplay.mock.calls[0][0].messageTrigger).toEqual({
      chatId: 'oc_chat', senderIds: ['ou_mail_bot'], maxPerHour: 3,
    });
  });

  it('rejects forged authority/owner/runAs/control fields in session mode', async () => {
    for (const forbidden of [
      { ownerOpenId: 'ou_victim' },
      { ownerUnionId: 'on_victim' },
      { runAs: 'ou_victim' },
      { controlOpenId: 'ou_victim' },
      { chatIds: ['oc_other'] },
    ]) {
      const h = harness();
      Object.assign(h.body.task, forbidden);
      const res = await h.runAdd();
      expect(res.status).toBe(403);
      expect(res.value.error).toBe('schedule_forbidden_field');
      expect(h.addTaskWithReplay).not.toHaveBeenCalled();
    }
  });

  it('rejects cross-app, cross-chat, cross-root, and thread-to-group upgrades', async () => {
    const wrongApp = harness();
    wrongApp.body.task.larkAppId = 'cli_other';
    expect((await wrongApp.runAdd()).status).toBe(403);

    const wrongChat = harness();
    wrongChat.body.task.chatId = 'oc_other';
    expect((await wrongChat.runAdd()).value.error).toBe('target_chat_forbidden');

    const wrongRoot = harness();
    wrongRoot.body.task.rootMessageId = 'om_other';
    expect((await wrongRoot.runAdd()).value.error).toBe('target_root_forbidden');

    const upgrade = harness();
    upgrade.body.task.executionPosition = 'top-level';
    delete upgrade.body.task.rootMessageId;
    expect((await upgrade.runAdd()).value.error).toBe('group_scope_required');
  });

  it('rejects chat-session topic creation for a foreign or unproven root and allows owned/verified roots', async () => {
    const foreignDs = {
      larkAppId: 'cli_target', chatId: 'oc_chat',
      session: { sessionId: 'other-thread', status: 'active', scope: 'thread', rootMessageId: 'om_foreign' },
    };
    const foreign = harness({
      session: { scope: 'chat', rootMessageId: undefined, replyTargets: {} },
      ds: { scope: 'chat' },
    });
    foreign.body.task.rootMessageId = 'om_foreign';
    foreign.activeMap.set('cli_target:oc_chat:other-thread', foreignDs);
    expect((await foreign.runAdd()).value.error).toBe('target_root_forbidden');

    const unproven = harness({
      session: { scope: 'chat', rootMessageId: undefined, replyTargets: {} },
      ds: { scope: 'chat' },
      messageChatIds: { om_unproven: 'oc_other' },
    });
    unproven.body.task.rootMessageId = 'om_unproven';
    expect((await unproven.runAdd()).value.error).toBe('target_root_forbidden');

    const verified = harness({
      session: { scope: 'chat', rootMessageId: undefined, replyTargets: {} },
      ds: { scope: 'chat' },
      messageChatIds: { om_same_chat: 'oc_chat' },
    });
    verified.body.task.rootMessageId = 'om_same_chat';
    expect((await verified.runAdd()).status).toBe(201);
  });

  it('enforces working dir containment, symlink escape rejection, and own role library acceptance', async () => {
    const link = join(REPO, 'escape-link');
    if (!existsSync(link)) symlinkSync(OUTSIDE, link);
    const escaped = harness();
    escaped.body.task.workingDir = link;
    expect((await escaped.runAdd()).value.error).toBe('schedule_working_dir_forbidden');

    const missing = harness();
    missing.body.task.workingDir = join(REPO, 'does-not-exist');
    expect((await missing.runAdd()).value.error).toBe('schedule_working_dir_forbidden');

    const role = harness();
    role.body.task.workingDir = ROLE_LIB;
    expect((await role.runAdd()).status).toBe(201);
  });

  it('blocks outbound creates from silent message listener sessions', async () => {
    const h = harness({
      session: { chatId: 'oc_chat', messageListenerRun: { sourceMessageId: 'om_src', replyMode: 'none' } },
      messageChatIds: { om_root: 'oc_chat' },
    });
    const res = await h.runAdd();
    expect(res.status).toBe(403);
    expect(res.value.error).toBe('silent_message_listener');
    expect(h.addTaskWithReplay).not.toHaveBeenCalled();
  });

  it('rejects private result recipients without explicit outbound binding', async () => {
    const h = harness();
    h.body.task.executionPosition = 'top-level';
    delete h.body.task.rootMessageId;
    h.body.task.chatId = SCHEDULE_PRIVATE_CHAT_ID;
    h.body.task.executionPosition = 'task';
    h.body.task.resultDelivery = { users: ['ou_recipient'], chats: [] };
    h.ds.session.scope = 'chat';
    h.ds.session.rootMessageId = undefined;
    const res = await h.runAdd();
    expect(res.status).toBe(403);
    expect(res.value.error).toBe('private_recipient_forbidden');
    expect(h.addTaskWithReplay).not.toHaveBeenCalled();
  });

  it('rejects stale capability, wrong attempt, and worker generation rotation before commit', async () => {
    const staleCap = harness({ body: { originCapability: 'd'.repeat(64) } });
    expect((await staleCap.runAdd()).status).toBe(409);

    const wrongAttempt = harness({ body: { originDispatchAttempt: 2 } });
    expect((await wrongAttempt.runAdd()).status).toBe(409);

    const rotated = harness();
    rotated.scope.getMessageChatId.mockImplementationOnce(async () => {
      rotated.ds.workerGeneration = 8;
      return 'oc_chat';
    });
    rotated.ds.session.scope = 'chat';
    rotated.ds.session.replyTargets = {};
    expect((await rotated.runAdd()).status).toBe(409);
    expect(rotated.addTaskWithReplay).not.toHaveBeenCalled();
  });

  it('never degrades a managed-clue request with missing session to host-only mode', async () => {
    const h = harness({ trustedHost: true });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.daemonSessionAuthorityRegistry.findActiveBySessionId = () => undefined;
    const res = await h.runAdd();
    expect(res.status).toBe(403);
    expect(h.addTaskWithReplay).not.toHaveBeenCalled();
  });

  it.each(['p2p', 'group'])('allows sessionless host --run-as and resolves %s without persisting group defaults', async mode => {
    const h = harness({
      trustedHost: true,
      body: {
        sessionId: undefined,
        originCapability: undefined,
        originTurnId: undefined,
        originDispatchAttempt: undefined,
        task: {
          id: 'a1b2c3d4', name: 'host', schedule: 'every 1h', prompt: 'run',
          workingDir: OUTSIDE, chatId: 'oc_chat', executionPosition: 'top-level',
          larkAppId: 'cli_target', runAs: 'ou_allowed',
        },
      },
    });
    h.scope.getChatRoutingFacts.mockResolvedValue({ external: false, mode });
    const res = await h.runAdd();
    expect(h.scope.getChatRoutingFacts).toHaveBeenCalledWith('cli_target', 'oc_chat');
    expect(h.addTaskWithReplay.mock.calls[0]?.[0].chatType).toBe(mode === 'p2p' ? 'p2p' : undefined);
    expect(res.status).toBe(201);
    expect(h.addTaskWithReplay).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: OUTSIDE, owner: { kind: 'human', openId: 'ou_allowed', unionId: 'on_allowed' } }),
    );
  });

  it('filters SCHEDULE_LIST_ROUTE by session scope before counting or returning tasks', async () => {
    const h = harness({
      records: [
        {
          kind: 'direct', state: 'active',
          scopeBinding: { installationKey: 'cli_target', tenantKey: 'cli_target', spaceKey: 'default:cli_target:cli_target:oc_chat', managementScope: 'thread', fixedRootMessageId: 'om_root' },
          task: { id: 'same0001', chatId: 'oc_chat', larkAppId: 'cli_target', executionPosition: 'topic', rootMessageId: 'om_root', workingDir: REPO },
        },
        {
          kind: 'direct', state: 'active',
          scopeBinding: { installationKey: 'cli_target', tenantKey: 'cli_target', spaceKey: 'default:cli_target:cli_target:oc_chat', managementScope: 'thread', fixedRootMessageId: 'om_other' },
          task: { id: 'other002', chatId: 'oc_chat', larkAppId: 'cli_target', executionPosition: 'topic', rootMessageId: 'om_other', workingDir: REPO },
        },
        {
          kind: 'direct', state: 'active',
          scopeBinding: { installationKey: 'cli_target', tenantKey: 'cli_target', spaceKey: 'default:cli_target:cli_target:oc_other_chat', managementScope: 'chat', fixedRootMessageId: null },
          task: { id: 'other003', chatId: 'oc_other_chat', larkAppId: 'cli_target', executionPosition: 'top-level', workingDir: REPO },
        },
      ],
    });
    const res = await h.runList();
    expect(res.status).toBe(200);
    expect(res.value.total).toBe(1);
    expect(res.value.tasks.map((t: any) => t.id)).toEqual(['same0001']);
  });

  it('allows creating >20 tasks in the real SQLite authority store without any per-turn quota', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-sched-no-quota-'));
    const prevData = config.session.dataDir;
    config.session.dataDir = dir;
    const store = ScheduleAuthorityStore.open(dir);
    try {
      scheduleStore.setScheduleScope('cli_target');
      realScheduler.setScheduleAuthorityStore(store);
      store.initializeApp('cli_target', []);
      for (let i = 0; i < 25; i++) {
        const id = `cc0000${i.toString(16).padStart(2, '0')}`;
        const res = realScheduler.addTaskWithReplay({
          id, name: `t-${i}`, schedule: 'every 30m', prompt: 'run',
          workingDir: REPO, chatId: 'oc_chat', executionPosition: 'top-level',
          larkAppId: 'cli_target', owner: { kind: 'ownerless' },
        }, {
          directTurn: { turnId: 'trg_same_turn', targetGeneration: 1, sourceSessionId: 's1' },
        });
        expect(res.replay).toBe(false);
      }
      expect(store.listTasks('cli_target')).toHaveLength(25);
    } finally {
      realScheduler.stopScheduler();
      realScheduler.setScheduleAuthorityStore(null);
      store.close();
      config.session.dataDir = prevData;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows non-isolated live scheduled turns without originClaim via verified loopback peer lineage and rejects unattested/stale/channel-bound requests', async () => {
    const schedTurn = 'schedule:f94a0001:850846d2-0f3d-4895-99e4-7f90aa9b2416';
    const makeLineageHarness = (overrides: {
      originChannelId?: string;
      body?: Record<string, unknown>;
      resolvePeer?: (...args: any[]) => Promise<any>;
      attest?: (...args: any[]) => any;
    } = {}) => {
      const h = harness({
        ds: {
          turnId: schedTurn,
          managedTurnOrigin: {
            capability: CAP,
            turnId: schedTurn,
            dispatchAttempt: 1,
            ...(overrides.originChannelId ? { originChannelId: overrides.originChannelId } : {}),
          },
          activeInteractiveTurn: undefined,
        },
        body: {
          originCapability: undefined,
          originTurnId: undefined,
          originDispatchAttempt: undefined,
          ...(overrides.body ?? {}),
        },
        resolveLoopbackPeerProcesses: overrides.resolvePeer ?? (async () => ({
          ok: true,
          peer: { pid: 5555, procStart: 'birth-5555' },
        })),
        attestCurrentExecutionLoopbackPeer: overrides.attest ?? ((input: any) => ({
          ds: h.ds,
          turnId: schedTurn,
          generation: 7,
          dispatchAttempt: 1,
          capability: CAP,
          workerPid: 4242,
          workerProcStart: 'birth-4242',
          callerOpenId: undefined,
          processIdentities: ['111:birth-111'],
          ...(input.sessionId !== 'target-session' ? { ds: undefined } : {}),
        })),
      });
      return h;
    };

    // Valid non-isolated scheduled turn succeeds for add and list.
    const okH = makeLineageHarness();
    expect((await okH.runAdd()).status).toBe(201);
    expect((await okH.runList()).status).toBe(200);

    // Spoofed/non-descendant caller is rejected with 403 origin_unproven.
    const spoofH = makeLineageHarness({ attest: () => null });
    expect((await spoofH.runAdd())).toMatchObject({ status: 403, value: { error: 'origin_unproven' } });

    // Channel-bound (isolated) session never falls back to peer lineage.
    const isolatedH = makeLineageHarness({ originChannelId: 'a'.repeat(64) });
    expect((await isolatedH.runAdd())).toMatchObject({ status: 403, value: { error: 'origin_unproven' } });

    // Explicit stale capability never falls back to peer lineage.
    const staleClaimH = makeLineageHarness({ body: { originCapability: 'd'.repeat(64), originTurnId: schedTurn, originDispatchAttempt: 1 } });
    expect((await staleClaimH.runAdd())).toMatchObject({ status: 409, value: { error: 'session_execution_stale' } });

    // Turn rotation during async socket peer scan fails closed with 409.
    const rotatedH = makeLineageHarness({
      resolvePeer: async () => {
        rotatedH.ds.managedTurnOrigin = { capability: 'e'.repeat(64), turnId: 'om_next', dispatchAttempt: 1 };
        return { ok: true, peer: { pid: 5555, procStart: 'birth-5555' } };
      },
    });
    expect((await rotatedH.runAdd())).toMatchObject({ status: 409, value: { error: 'session_execution_stale' } });
  });
});
