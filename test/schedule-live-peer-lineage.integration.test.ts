import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import {
  attestCurrentExecutionLoopbackPeer,
  resolveLoopbackPeerProcesses,
  snapshotProcessIdentities,
} from '../src/core/current-actor-attestation.js';
import { readProcStart } from '../src/core/loopback-peer-process.js';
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
import { SCHEDULE_DELEGATED_ADD_ROUTE, SCHEDULE_LIST_ROUTE, SCHEDULE_MANAGED_MUTATE_ROUTE } from '../src/core/dispatch-user-delegation.js';
import { scheduleTaskRevisionFingerprint, ScheduleTaskGenerationConflictError } from '../src/core/schedule-task-generation.js';
import { parseScheduledTurnId } from '../src/core/scheduled-turn-provenance.js';
import { applyManagedScheduleUpdate, readManagedScheduleUpdate } from '../src/core/schedule-managed-update.js';
import { isSchedulePrivateDelivery, normalizeScheduleResultDelivery, SCHEDULE_PRIVATE_CHAT_ID } from '../src/core/schedule-result-targets.js';
import { readMessageTriggerInput, resolveMessageTriggerForTask } from '../src/core/schedule-message-trigger.js';
import { isSilentMessageListenerSession, messageListenerSendBlocked } from '../src/core/message-listener-silence.js';
import { isUntilDoneClosed, UNTIL_DONE_NOTE_MAX_CHARS } from '../src/services/schedule-until-done.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import * as realScheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const APP_ID = 'cli_a9278c9536b81bb6';
const CHAT_ID = 'oc_b709049ef0ddfc380ac0b022ad7ddddc';
const SESSION_ID = 'd9d9db08-0103-45b6-b479-77010460dd50';
const SCHED_TURN = 'schedule:f94a0001:850846d2-0f3d-4895-99e4-7f90aa9b2416';
const SECRET = 'synthetic-live-peer-ipc-secret-0123456789';
const CAP = 'ab'.repeat(32);

const daemonSource = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
function extractFn(name: string): string {
  const fn = daemonSource.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!fn) throw new Error(`missing function ${name} in src/daemon.ts`);
  return fn.getText(daemonSource);
}
function extractConst(name: string): string {
  for (const stmt of daemonSource.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const decl = stmt.declarationList.declarations.find(d => ts.isIdentifier(d.name) && d.name.text === name);
    if (decl) return stmt.getText(daemonSource);
  }
  throw new Error(`missing const ${name} in src/daemon.ts`);
}
function extractRoute(routeConst: string): string {
  const stmt = daemonSource.statements.find(n => ts.isExpressionStatement(n)
    && ts.isCallExpression(n.expression)
    && n.expression.expression.getText(daemonSource) === 'ipcRoute'
    && n.expression.arguments[1]?.getText(daemonSource) === routeConst) as ts.ExpressionStatement | undefined;
  if (!stmt) throw new Error(`missing route ${routeConst}`);
  return (stmt.expression as ts.CallExpression).arguments[2].getText(daemonSource);
}

const transpiled = ts.transpileModule([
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
  `const mutateHandler = ${extractRoute('SCHEDULE_MANAGED_MUTATE_ROUTE')};`,
].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; output: string }> {
  return new Promise(resolve => {
    const child = spawnTsScript(CLI_PATH, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout?.on('data', chunk => { output += String(chunk); });
    child.stderr?.on('data', chunk => { output += String(chunk); });
    child.on('close', code => resolve({ code: code ?? 1, output }));
  });
}

describe('live non-isolated session scheduled-turn CLI CRUD via real loopback peer lineage', () => {
  it('allows add / update / list / delete / list on a non-sandboxed persistent session and rejects unproven/isolated/preexisting callers', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-live-peer-sched-')));
    tempDirs.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const workDir = join(root, 'repo');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(botmuxHome, 'bots.json'), JSON.stringify([
      { larkAppId: APP_ID, larkAppSecret: 'synthetic', cliId: 'antigravity', backendType: 'hc', allowedUsers: ['ou_owner'] },
    ]));
    writeFileSync(join(dataDir, '.dashboard-secret'), SECRET, { mode: 0o600 });
    chmodSync(join(dataDir, '.dashboard-secret'), 0o600);

    seedPersistedSessionRows(dataDir, APP_ID, {
      [SESSION_ID]: {
        sessionId: SESSION_ID,
        larkAppId: APP_ID,
        chatId: CHAT_ID,
        chatType: 'group',
        scope: 'chat',
        rootMessageId: CHAT_ID,
        status: 'active',
        workingDir: workDir,
        backendType: 'hc',
        cliId: 'antigravity',
      },
    });

    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    const store = ScheduleAuthorityStore.open(dataDir);
    store.initializeApp(APP_ID, []);
    realScheduler.setScheduleAuthorityStore(store);
    scheduleStore.setScheduleScope(APP_ID);

    const cliProcStart = readProcStart(process.pid, '/proc');
    expect(cliProcStart).toBeTruthy();
    const baselineIdentities = snapshotProcessIdentities(process.pid, '/proc');
    expect(baselineIdentities?.length).toBeGreaterThan(0);

    const ds: any = {
      larkAppId: APP_ID,
      chatId: CHAT_ID,
      chatType: 'group',
      scope: 'chat',
      workingDir: workDir,
      workerGeneration: 19,
      worker: { pid: process.pid, killed: false, exitCode: null, connected: true },
      localProcessAttestation: {
        backendType: 'hc',
        credentialIsolated: false,
        cliPid: process.pid,
        cliProcStart,
        workerGeneration: 19,
      },
      // Non-sandboxed session: no originChannelId, rotating capability lives only in memory/daemon.
      managedTurnOrigin: {
        capability: CAP,
        turnId: SCHED_TURN,
        dispatchAttempt: 1,
        preexistingProcessIdentities: baselineIdentities,
      },
      session: {
        sessionId: SESSION_ID,
        larkAppId: APP_ID,
        chatId: CHAT_ID,
        chatType: 'group',
        scope: 'chat',
        rootMessageId: CHAT_ID,
        status: 'active',
        workingDir: workDir,
        backendType: 'hc',
        cliId: 'antigravity',
        scheduledRuns: {
          [SCHED_TURN]: { taskId: 'f94a0001', runId: '850846d2-0f3d-4895-99e4-7f90aa9b2416', turnId: SCHED_TURN, trigger: 'scheduler', silent: true },
        },
        scheduledRunOutstanding: { [SCHED_TURN]: true },
      },
    };
    const activeSessions = new Map<string, any>([[`${APP_ID}:${CHAT_ID}:${SESSION_ID}`, ds]]);
    const jsonRes = (res: ServerResponse, status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const scope: any = {
      assertSessionCurrent,
      detectManagedSessionClue,
      isHostOnlyMode,
      projectSessionScope,
      requireSessionAuthority,
      sameLiveExecutionOrigin,
      SessionAuthorityError,
      resolveLoopbackPeerProcesses,
      attestCurrentExecutionLoopbackPeer,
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
      readMessageTriggerInput,
      resolveMessageTriggerForTask,
      normalizeScheduleResultDelivery,
      isSchedulePrivateDelivery,
      SCHEDULE_PRIVATE_CHAT_ID,
      isSilentMessageListenerSession,
      messageListenerSendBlocked,
      existsSync,
      realpathSync,
      validateRoleLibraryPath: () => ({ ok: false }),
      readJsonBody: (req: IncomingMessage) => readRequestBodyJson(req),
      // Intentionally simulate a verified host-HMAC request so the test proves
      // HMAC alone never bypasses session authority for idle/isolated/spoofed callers.
      isTrustedHostIpcRequest: () => true,
      selfDaemonLarkAppId: APP_ID,
      jsonRes,
      findActiveBySessionId: (sid: string) => sid === SESSION_ID ? ds : undefined,
      daemonSessionAuthorityRegistry: {
        findActiveBySessionId: (sid: string) => sid === SESSION_ID ? ds : undefined,
        activeSessions,
        activeSessionKey: (candidate: any) => `${candidate.larkAppId}:${candidate.chatId}:${candidate.session.sessionId}`,
      },
      activeSessions,
      getMessageChatId: async () => null,
      resolveRunAs: async () => ({ ok: false, reason: 'not_allowed' }),
      scheduleAuthorityStore: store,
      scheduler: realScheduler,
      applyManagedScheduleUpdate,
      config,
    };

    const handlers = new Function('scope', `with (scope) { ${transpiled}; return { addHandler, listHandler, mutateHandler }; }`)(scope);
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const run = path === SCHEDULE_DELEGATED_ADD_ROUTE
        ? handlers.addHandler
        : path === SCHEDULE_LIST_ROUTE
          ? handlers.listHandler
          : path === SCHEDULE_MANAGED_MUTATE_ROUTE
            ? handlers.mutateHandler
            : undefined;
      if (!run) {
        jsonRes(res, 404, { ok: false, error: 'not_found' });
        return;
      }
      Promise.resolve(run(req, res)).catch(err => {
        jsonRes(res, 500, { ok: false, error: String(err) });
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const cliEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: root,
      BOTMUX_HOME: botmuxHome,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_DAEMON_IPC_PORT: String(port),
      BOTMUX_SESSION_ID: SESSION_ID,
      BOTMUX_LARK_APP_ID: APP_ID,
      BOTMUX_CHAT_ID: CHAT_ID,
      BOTMUX_SESSION_SCOPE: 'chat',
      BOTMUX_ROOT_MESSAGE_ID: CHAT_ID,
    };

    const { spawn } = await import('node:child_process');
    const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      // Exact 5-step sequence that failed with origin_unproven at 22:48:57 SGT.
      const addRes = await runCli([
        'schedule', 'add', '23h', 'isolated child task', '--id', 'f94a0002', '--name', 'F94-child', '--top-level', '--silent',
      ], cliEnv);
      expect(addRes.code, addRes.output).toBe(0);
      expect(store.getRecord(APP_ID, 'f94a0002')?.task.prompt).toBe('isolated child task');

      const updateRes = await runCli([
        'schedule', 'update', 'f94a0002', '--schedule', '22h', '--prompt', 'isolated child task updated',
      ], cliEnv);
      expect(updateRes.code, updateRes.output).toBe(0);
      expect(store.getRecord(APP_ID, 'f94a0002')?.task.prompt).toBe('isolated child task updated');

      const listAfterUpdate = await runCli(['schedule', 'list'], cliEnv);
      expect(listAfterUpdate.code, listAfterUpdate.output).toBe(0);
      expect(listAfterUpdate.output).toContain('f94a0002');

      const deleteRes = await runCli(['schedule', 'delete', 'f94a0002'], cliEnv);
      expect(deleteRes.code, deleteRes.output).toBe(0);
      expect(store.getRecord(APP_ID, 'f94a0002')?.state).toBe('revoked');

      const listAfterDelete = await runCli(['schedule', 'list'], cliEnv);
      expect(listAfterDelete.code, listAfterDelete.output).toBe(0);
      expect(listAfterDelete.output).not.toContain('f94a0002');

      // Channel-bound (isolated) session without capability MUST still be rejected with origin_unproven.
      ds.managedTurnOrigin = { ...ds.managedTurnOrigin, originChannelId: '77'.repeat(32) };
      const isolatedDenied = await runCli(['schedule', 'list'], cliEnv);
      expect(isolatedDenied.code).toBe(1);
      expect(isolatedDenied.output).toContain('缺少当前活会话的执行证明');

      // Non-live turn MUST still be rejected with origin_unproven.
      ds.managedTurnOrigin = undefined;
      const idleDenied = await runCli(['schedule', 'list'], cliEnv);
      expect(idleDenied.code).toBe(1);
      expect(idleDenied.output).toContain('缺少当前活会话的执行证明');

      // Unrelated / spoofed caller (not a descendant of attested cliPid) MUST be rejected with origin_unproven.
      const dummyBaseline = snapshotProcessIdentities(dummy.pid!, '/proc');
      expect(dummyBaseline?.length).toBeGreaterThan(0);
      ds.managedTurnOrigin = {
        capability: CAP,
        turnId: SCHED_TURN,
        dispatchAttempt: 1,
        preexistingProcessIdentities: dummyBaseline,
      };
      ds.localProcessAttestation = {
        backendType: 'hc',
        credentialIsolated: false,
        cliPid: dummy.pid!,
        cliProcStart: readProcStart(dummy.pid!, '/proc'),
        workerGeneration: 19,
      };
      const spoofDenied = await runCli(['schedule', 'list'], cliEnv);
      expect(spoofDenied.code).toBe(1);
      expect(spoofDenied.output).toContain('缺少当前活会话的执行证明');

      // Explicit wrong/stale capability MUST NOT fall back to peer lineage even from a genuine child process.
      ds.localProcessAttestation = {
        backendType: 'hc',
        credentialIsolated: false,
        cliPid: process.pid,
        cliProcStart,
        workerGeneration: 19,
      };
      const path = SCHEDULE_LIST_ROUTE;
      const staleRes = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: daemonIpcAuthHeaders({
          secret: SECRET,
          port,
          method: 'POST',
          path,
          headers: new Headers({ 'content-type': 'application/json' }),
        }),
        body: JSON.stringify({
          sessionId: SESSION_ID,
          originCapability: 'ff'.repeat(32),
          originTurnId: SCHED_TURN,
          originDispatchAttempt: 1,
        }),
      });
      expect(staleRes.status).toBe(409);
      expect(await staleRes.json()).toMatchObject({ ok: false, error: 'session_execution_stale' });
    } finally {
      try { dummy.kill('SIGKILL'); } catch { /* exited */ }
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      realScheduler.stopScheduler();
      realScheduler.setScheduleAuthorityStore(null);
      store.close();
      config.session.dataDir = prevDataDir;
    }
  }, 60_000);
});
