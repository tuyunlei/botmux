import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as hc from '../src/adapters/backend/hc/cli-ops.js';
import * as hcCore from '../src/adapters/backend/hc/core.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import * as bots from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as selfSpawn from '../src/core/self-spawn.js';
import * as workerBudget from '../src/core/worker-budget.js';
import * as pool from '../src/core/worker-pool.js';
import * as store from '../src/services/session-store.js';
import * as hcInstall from '../src/setup/ensure-hc.js';

const APP = 'cli_cold_resume_fixture';
const NATIVE_ID = 'ae59bb73-5a22-4587-81fd-33860e8b885a';
let dataDir: string;
let originalDir: string;
let bot: ReturnType<typeof bots.getBot>;
let sessionReply: ReturnType<typeof vi.fn>;
let hcProbe: MockInstance<typeof hc.probeHcTerminal>;

beforeEach(() => {
  vi.useFakeTimers();
  originalDir = config.session.dataDir;
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-cold-resume-'));
  config.session.dataDir = dataDir;
  bot = {
    config: { larkAppId: APP, larkAppSecret: 'fixture-only', cliId: 'claude-code',
      cliPathOverride: process.execPath, backendType: 'hc', resumeFollowsBotBackend: true, apiOnly: true },
    botName: 'Fixture', resolvedAllowedUsers: [],
  } as ReturnType<typeof bots.getBot>;
  vi.spyOn(bots, 'getBot').mockReturnValue(bot);
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockImplementation(cfg => workerBudget.evaluateWorkerAdmission({
    totalMemoryBytes: 16 * 1024 ** 3, availableMemoryBytes: 12 * 1024 ** 3, memoryFullAvg10: 0,
    totalMemorySource: 'host', availableMemorySource: 'host', memoryFullAvg10Source: 'host', warnings: [],
  }, cfg));
  vi.spyOn(TmuxBackend, 'probeSession').mockReturnValue('missing');
  vi.spyOn(hcCore, 'hcCorePaths').mockReturnValue({
    session: 'botmux', socket: join(dataDir, 'hc.sock'), holderSocket: join(dataDir, 'hc-holder.sock'),
    configHome: dataDir, stateHome: dataDir, runtimeDir: dataDir,
  });
  hcProbe = vi.spyOn(hc, 'probeHcTerminal').mockReturnValue('missing');
  vi.spyOn(hcInstall, 'discoverHcBinary').mockReturnValue({ ok: true, bin: 'hc', version: 'hc test' });
  store.init(APP);
  pool.__testOnly_resetOrdinaryImDeliveries();
  sessionReply = vi.fn(async () => 'om_fixture_reply');
  pool.initWorkerPool({
    sessionReply, getSessionWorkingDir: () => dataDir, getActiveCount: () => 1, closeSession: vi.fn(),
  });
});

afterEach(() => {
  pool.__testOnly_resetOrdinaryImDeliveries();
  store.init(APP);
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const session = store.createSession('oc_fixture', 'om_fixture_root', 'Cold resume', 'group', 'thread', { source: 'external' });
  const source = { backendType: 'tmux' as const, sessionName: TmuxBackend.sessionName(session.sessionId), socketName: 'fixture' };
  Object.assign(session, {
    cliId: 'claude-code', backendType: 'tmux', persistentBackendTarget: source, cliSessionId: NATIVE_ID,
    workingDir: dataDir, suspendedColdResume: true,
  });
  store.updateSession(session);
  const ds = {
    session, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
    worker: null, lastMessageAt: Date.now(), hasHistory: true,
  } as Parameters<typeof pool.forkWorker>[0];
  const send = vi.fn((_msg: { type: string }) => true);
  const worker = Object.assign(new EventEmitter(), {
    killed: false, connected: true, pid: process.pid, stdout: new EventEmitter(),
    stderr: new EventEmitter(), kill: vi.fn(), send,
  });
  vi.spyOn(selfSpawn, 'spawnWorker').mockReturnValue(worker as unknown as ReturnType<typeof selfSpawn.spawnWorker>);
  return {
    ds, worker, source, disk: () => store.getSessionFresh(session.sessionId)!,
    fork: (opts?: Parameters<typeof pool.forkWorker>[3]) => {
      send.mockClear();
      worker.send = send;
      expect(pool.forkWorker(ds, 'Recall the codeword', { resume: true, turnId: 'cold-resume-turn' }, opts)).toBe(true);
      return send.mock.calls.map(([msg]) => msg).find(msg => msg.type === 'init');
    },
  };
}

describe('cold resume backend', () => {
  it('persists hc on the real fork path and keeps the native transcript across reattach', async () => {
    const { ds, worker, fork, disk, source } = fixture();
    expect(fork()).toMatchObject({ backendType: 'hc', resume: true, cliSessionId: NATIVE_ID });
    expect(disk()).toMatchObject({
      backendType: 'hc', cliSessionId: NATIVE_ID, coldResumePreviousTmux: source,
      persistentBackendTarget: { backendType: 'hc' },
    });
    const contract = ds.initConfig!.sessionContract!;
    await Promise.all(worker.listeners('message').map(listener => listener({
      type: 'ready', port: 0, sessionContract: {
        version: 2, session: contract.session, producer: contract.worker,
        eventId: `${contract.worker.workerId}:1`, sequence: 1, scope: {},
      },
    })));
    expect(disk().coldResumePreviousTmux).toBeUndefined();
    ds.worker = null;
    ds.session = disk();
    bot.config.backendType = 'tmux';
    expect(fork({ reattachLiveBackend: true })).toMatchObject({ backendType: 'hc', cliSessionId: NATIVE_ID });
    expect(disk().backendType).toBe('hc');
  });

  it.each(['disabled', 'live pane', 'unknown pane', 'reattach', 'live worker', 'missing hc'] as const)(
    'retains tmux for %s',
    condition => {
      const { ds, worker, fork, disk } = fixture();
      if (condition === 'disabled') delete bot.config.resumeFollowsBotBackend;
      if (condition === 'live pane') vi.mocked(TmuxBackend.probeSession).mockReturnValue('exists');
      if (condition === 'unknown pane') vi.mocked(TmuxBackend.probeSession).mockReturnValue('unknown');
      if (condition === 'live worker') ds.worker = worker as unknown as typeof ds.worker;
      if (condition === 'missing hc') vi.mocked(hcInstall.discoverHcBinary).mockReturnValue({ ok: false, reason: 'missing hc fixture' });
      expect(fork({ reattachLiveBackend: condition === 'reattach' }))
        .toMatchObject({ backendType: 'tmux', resume: true, cliSessionId: NATIVE_ID });
      expect(disk().backendType).toBe('tmux');
      if (condition === 'missing hc') expect(sessionReply).toHaveBeenCalledWith(
        expect.anything(), expect.stringContaining('missing hc fixture'), 'text', APP, 'cold-resume-turn',
      );
    },
  );

  it('uses Claude’s existing resume fallback when the row has no separate native ID', () => {
    const { ds, fork, disk } = fixture();
    ds.session.cliSessionId = undefined;
    store.updateSession(ds.session);
    expect(fork()).toMatchObject({ backendType: 'hc', resume: true, sessionId: ds.session.sessionId });
    expect(disk().cliSessionId).toBeUndefined();
  });

  it('restores the prior target if the hc worker exits before readiness without a pane', () => {
    const { ds, worker, fork, disk, source } = fixture();
    expect(fork()).toMatchObject({ backendType: 'hc' });
    worker.emit('exit', 1, null);
    expect(disk()).toMatchObject({ backendType: 'tmux', persistentBackendTarget: source, cliSessionId: NATIVE_ID });
    expect(disk().coldResumePreviousTmux).toBeUndefined();
    expect(ds.worker).toBeNull();
    expect(fork()).toMatchObject({ backendType: 'tmux', resume: true, cliSessionId: NATIVE_ID });
  });

  it('rolls back a daemon crash after the intent was persisted but before the pane was created', () => {
    const { ds, fork, disk, source } = fixture();
    expect(fork()).toMatchObject({ backendType: 'hc' });
    store.updateSessionPid(ds.session.sessionId, null);
    ds.worker = null;
    ds.initConfig = undefined;
    ds.session = disk();
    expect(fork()).toMatchObject({ backendType: 'tmux', cliSessionId: NATIVE_ID });
    expect(disk()).toMatchObject({ backendType: 'tmux', persistentBackendTarget: source });
    expect(disk().coldResumePreviousTmux).toBeUndefined();
  });

  it.each(['exists', 'unknown'] as const)('retains the hc launch stamp after death if its pane probe is %s', probe => {
    const { worker, fork, disk } = fixture();
    expect(fork()).toMatchObject({ backendType: 'hc' });
    vi.spyOn(hcCore, 'hcCoreAbsent').mockReturnValue(false);
    hcProbe.mockReturnValue(probe);
    worker.emit('exit', 1, null);
    expect(disk().backendType).toBe('hc');
    expect(disk().coldResumePreviousTmux).toBeDefined();
  });
});
