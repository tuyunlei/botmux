import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as hc from '../src/adapters/backend/hc/cli-ops.js';
import * as hcCore from '../src/adapters/backend/hc/core.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import * as bots from '../src/bot-registry.js';
import { COLD_RESUME_WORKER_EXIT_TIMEOUT_MS, probeColdResumeTmuxSources } from '../src/core/cold-resume-backend.js';
import * as workerIdentity from '../src/core/session-worker-identity.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { config } from '../src/config.js';
import * as selfSpawn from '../src/core/self-spawn.js';
import * as workerBudget from '../src/core/worker-budget.js';
import * as pool from '../src/core/worker-pool.js';
import * as store from '../src/services/session-store.js';
import * as hcInstall from '../src/setup/ensure-hc.js';

const APP = 'cli_cold_resume_fixture';
const recordedWorkerInspection = workerIdentity.inspectRecordedSessionWorker;
const tmuxProbe = TmuxBackend.probeSession;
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
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function fixture() {
  const session = store.createSession('oc_fixture', 'om_fixture_root', 'Cold resume', 'group', 'thread', { source: 'external' });
  const source = { backendType: 'tmux' as const, sessionName: TmuxBackend.sessionName(session.sessionId), socketName: 'fixture' };
  Object.assign(session, {
    cliId: 'claude-code', backendType: 'tmux', persistentBackendTarget: source, cliSessionId: NATIVE_ID,
    workingDir: dataDir, suspendedColdResume: true, coldResumeBackendOptIn: true,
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
    expect(disk().coldResumeBackendOptIn).toBeUndefined();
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
    delete bot.config.resumeFollowsBotBackend;
    expect(fork({ reattachLiveBackend: true })).toMatchObject({ backendType: 'hc', cliSessionId: NATIVE_ID });
    ds.worker = null;
    ds.initConfig = undefined;
    ds.session = disk();
    store.updateSessionPid(ds.session.sessionId, null);
    ds.session.suspendedColdResume = true;
    store.updateSession(ds.session);
    expect(fork()).toMatchObject({ backendType: 'hc', resume: true, cliSessionId: NATIVE_ID });
    expect(disk().backendType).toBe('hc');
  });

  it.each(['disabled', 'unmarked', 'live pane', 'unknown pane', 'reattach', 'live worker', 'missing hc'] as const)(
    'retains tmux for %s',
    condition => {
      const { ds, worker, fork, disk } = fixture();
      if (condition === 'disabled') delete bot.config.resumeFollowsBotBackend;
      if (condition === 'unmarked') {
        delete ds.session.coldResumeBackendOptIn;
        store.updateSession(ds.session);
      }
      if (condition === 'live pane') vi.mocked(TmuxBackend.probeSession).mockReturnValue('exists');
      if (condition === 'unknown pane') vi.mocked(TmuxBackend.probeSession).mockReturnValue('unknown');
      if (condition === 'live worker') ds.worker = worker as unknown as typeof ds.worker;
      if (condition === 'missing hc') vi.mocked(hcInstall.discoverHcBinary).mockReturnValue({ ok: false, reason: 'missing hc fixture' });
      expect(fork({ reattachLiveBackend: condition === 'reattach' }))
        .toMatchObject({ backendType: 'tmux', resume: true, cliSessionId: NATIVE_ID });
      expect(disk().backendType).toBe('tmux');
      if (condition === 'missing hc') {
        // The topic gets the short reason; detail such as a binary path stays in the log.
        expect(sessionReply).toHaveBeenCalledTimes(1);
        expect(sessionReply).toHaveBeenCalledWith(
          expect.anything(), expect.stringMatching(/hc 当前不可用|hc is unavailable/), 'text', APP, 'cold-resume-turn',
        );
        expect(sessionReply.mock.calls[0]![1]).not.toContain('missing hc fixture');
      }
      // A declined switch uses up the mark. Gates before the decision keep it.
      expect(disk().coldResumeBackendOptIn)
        .toBe(['disabled', 'reattach', 'live worker'].includes(condition) ? true : undefined);
    },
  );

  it('tells the topic once and does not retry the switch after a declined mark', () => {
    const { ds, fork, disk } = fixture();
    vi.mocked(hcInstall.discoverHcBinary).mockReturnValue({ ok: false, reason: 'missing hc fixture' });
    expect(fork()).toMatchObject({ backendType: 'tmux' });
    ds.worker = null;
    ds.initConfig = undefined;
    ds.session = disk();
    ds.session.suspendedColdResume = true;
    store.updateSession(ds.session);
    vi.mocked(hcInstall.discoverHcBinary).mockReturnValue({ ok: true, bin: 'hc', version: 'hc test' });
    expect(fork()).toMatchObject({ backendType: 'tmux' });
    expect(disk().backendType).toBe('tmux');
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it('keeps the decline notice out of owner-only turns', () => {
    const { fork, disk } = fixture();
    vi.mocked(hcInstall.discoverHcBinary).mockReturnValue({ ok: false, reason: 'missing hc fixture' });
    expect(fork({ memoryNoticeAudience: 'owner-only' })).toMatchObject({ backendType: 'tmux' });
    expect(disk().coldResumeBackendOptIn).toBeUndefined();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('does not migrate when the saved socket is empty but the normal preferred socket still holds the pane', () => {
    vi.stubEnv('BOTMUX_TMUX_SOCKET', 'fixture-current');
    const { fork, disk, source } = fixture();
    vi.mocked(TmuxBackend.probeSession).mockImplementation((_name, label) =>
      label === 'fixture-current' ? 'exists' : 'missing');
    expect(fork()).toMatchObject({ backendType: 'tmux' });
    expect(disk().persistentBackendTarget).toEqual(source);
    expect(TmuxBackend.probeSession).toHaveBeenCalledWith(source.sessionName, 'fixture-current', expect.any(String));
  });

  it('checks the saved root and the legacy root of strict-environment workers', () => {
    const current = join(dataDir, 'current');
    const saved = join(dataDir, 'saved');
    mkdirSync(current);
    mkdirSync(saved);
    vi.stubEnv('TMUX_TMPDIR', current);
    vi.stubEnv('BOTMUX_TMUX_SOCKET', 'fixture-current');
    bot.config.envPolicy = { mode: 'strict' };
    const { ds, fork, disk, source } = fixture();
    ds.session.persistentBackendTarget = { ...source, socketRoot: saved };
    store.updateSession(ds.session);
    vi.mocked(TmuxBackend.probeSession).mockImplementation((_name, label, root) =>
      label === 'fixture-current' && root === '/tmp' ? 'exists' : 'missing');
    expect(fork()).toMatchObject({ backendType: 'tmux' });
    expect(disk().backendType).toBe('tmux');
    expect(TmuxBackend.probeSession).toHaveBeenCalledWith(source.sessionName, source.socketName, saved);
    expect(TmuxBackend.probeSession).toHaveBeenCalledWith(source.sessionName, 'fixture-current', '/tmp');
  });

  it.runIf(process.platform === 'darwin')('replies with a refusal when macOS cannot prove an ENOENT socket gone', () => {
    vi.stubEnv('TMUX_TMPDIR', dataDir);
    vi.stubEnv('BOTMUX_TMUX_SOCKET', 'fixture');
    const { fork, disk, source } = fixture();
    vi.mocked(TmuxBackend.probeSession).mockImplementation(tmuxProbe);
    // Private fixture directory. Nothing created a server here.
    expect(tmuxProbe(source.sessionName, 'fixture', dataDir)).toBe('unknown');
    expect(fork()).toMatchObject({ backendType: 'tmux' });
    expect(disk().backendType).toBe('tmux');
    expect(sessionReply).toHaveBeenCalledWith(
      expect.anything(), expect.stringMatching(/无法确认|could not prove/), 'text', APP, 'cold-resume-turn',
    );
  });

  it('retains a SIGTERMed launch identity until it exits and reattaches a late hc pane', () => {
    const { ds, fork, disk } = fixture();
    expect(fork()).toMatchObject({ backendType: 'hc' });
    const pid = 42042;
    const birth = 'fixture:42';
    store.updateSessionPid(ds.session.sessionId, pid, birth);
    ds.worker = null;
    ds.initConfig = undefined;
    ds.session = disk();

    let alive = true;
    const runtime = {
      kill: vi.fn(),
      readIdentity: () => alive ? birth : undefined,
      readCommandLine: () => '/opt/botmux __worker',
      readSystemdUnit: () => undefined,
      pidExists: () => alive,
    };
    vi.spyOn(workerIdentity, 'inspectRecordedSessionWorker').mockImplementation((session, override) =>
      recordedWorkerInspection(session, override ?? runtime));
    expect(pool.sweepStaleSessionWorkerPids([ds.session], undefined, runtime)).toEqual({ signalled: 1, cleared: 0 });
    expect(runtime.kill).toHaveBeenCalledWith(-pid, 'SIGTERM');
    expect(disk()).toMatchObject({ backendType: 'hc', pid, pidProcStart: birth });
    const onAdmission = vi.fn();
    expect(fork({ onAdmission })).toBeUndefined();
    expect(onAdmission).toHaveBeenCalledWith('rejected');

    // The old worker completes the open during SIGTERM, then actually exits.
    vi.spyOn(hcCore, 'hcCoreAbsent').mockReturnValue(false);
    hcProbe.mockReturnValue('exists');
    alive = false;
    expect(fork()).toMatchObject({ backendType: 'hc', cliSessionId: NATIVE_ID });
    expect(disk().backendType).toBe('hc');
  });

  function interruptedLaunch(processStart: string | undefined) {
    const f = fixture();
    expect(f.fork()).toMatchObject({ backendType: 'hc' });
    const pid = 42043;
    store.updateSessionPid(f.ds.session.sessionId, pid, processStart);
    f.ds.worker = null;
    f.ds.initConfig = undefined;
    f.ds.session = f.disk();
    const state = { alive: true };
    const runtime = {
      kill: vi.fn(),
      readIdentity: () => state.alive ? 'fixture:43' : undefined,
      readCommandLine: () => '/opt/botmux __worker',
      readSystemdUnit: () => undefined,
      pidExists: () => state.alive,
    };
    vi.spyOn(workerIdentity, 'inspectRecordedSessionWorker').mockImplementation((session, override) =>
      recordedWorkerInspection(session, override ?? runtime));
    // SIGTERM is ignored by the stuck worker; SIGKILL ends it.
    const kill = vi.spyOn(workerIdentity, 'signalRecordedSessionWorker').mockImplementation((_target, signal) => {
      if (signal === 'SIGKILL') state.alive = false;
      return true;
    });
    return { ...f, pid, state, runtime, kill };
  }

  it('gives up the switch after the wait for an exact worker, kills it and resumes on tmux once', () => {
    const { ds, fork, disk, source, pid, runtime, kill } = interruptedLaunch('fixture:43');
    expect(pool.sweepStaleSessionWorkerPids([ds.session], undefined, runtime)).toEqual({ signalled: 1, cleared: 0 });
    // Inside the grace period the turn is refused, the worker is not killed.
    expect(fork()).toBeUndefined();
    expect(sessionReply).toHaveBeenLastCalledWith(expect.anything(), expect.stringMatching(/尚未确认退出|still exiting/),
      'text', APP, 'cold-resume-turn', expect.anything());
    expect(kill).not.toHaveBeenCalledWith(expect.anything(), 'SIGKILL', expect.anything());
    vi.advanceTimersByTime(COLD_RESUME_WORKER_EXIT_TIMEOUT_MS + 1);
    sessionReply.mockClear();
    expect(fork()).toMatchObject({ backendType: 'tmux', resume: true, cliSessionId: NATIVE_ID });
    expect(kill).toHaveBeenCalledWith(expect.objectContaining({ pid }), 'SIGKILL', { processGroup: true });
    expect(disk()).toMatchObject({ backendType: 'tmux', persistentBackendTarget: source });
    expect(disk().coldResumePreviousTmux).toBeUndefined();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/超时未退出|did not exit in time/),
      'text', APP, 'cold-resume-turn', expect.anything());
    // Later turns are ordinary tmux resumes without another notice.
    ds.worker = null;
    ds.initConfig = undefined;
    ds.session = disk();
    sessionReply.mockClear();
    expect(fork()).toMatchObject({ backendType: 'tmux' });
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('keeps hc and asks for an operator when an unproven worker outlives the wait with an hc pane present', () => {
    const { fork, disk, kill } = interruptedLaunch(undefined);
    vi.spyOn(hcCore, 'hcCoreAbsent').mockReturnValue(false);
    hcProbe.mockReturnValue('exists');
    expect(fork()).toBeUndefined();
    vi.advanceTimersByTime(COLD_RESUME_WORKER_EXIT_TIMEOUT_MS + 1);
    expect(fork()).toBeUndefined();
    expect(kill).not.toHaveBeenCalled();
    expect(disk().backendType).toBe('hc');
    expect(disk().coldResumePreviousTmux).toBeDefined();
    expect(sessionReply).toHaveBeenLastCalledWith(expect.anything(), expect.stringMatching(/42043/),
      'text', APP, 'cold-resume-turn', expect.anything());
  });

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

  it.each([
    ['terminal (no record)', undefined, 'hc'],
    ['terminal (recorded)', 'terminal', 'hc'],
    ['ACP', 'acp', 'tmux'],
    ['an unreadable record', 'bogus', 'tmux'],
  ] as const)('moves an Antigravity session over %s to %s with its conversation ID', (_name, transport, backendType) => {
    const { ds, fork, disk } = fixture();
    ds.session.cliId = 'antigravity';
    store.updateSession(ds.session);
    if (transport) {
      mkdirSync(join(dataDir, 'antigravity-transport'), { recursive: true });
      writeFileSync(join(dataDir, 'antigravity-transport', `${ds.session.sessionId}.txt`), transport + '\n');
    }
    expect(fork()).toMatchObject({ backendType, resume: true, cliId: 'antigravity', cliSessionId: NATIVE_ID });
    expect(disk().backendType).toBe(backendType);
    // An ineligible transport never reaches the decision, so its mark stays.
    expect(disk().coldResumeBackendOptIn).toBe(backendType === 'tmux' ? true : undefined);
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


describe('worker cold resume spawn boundary', () => {
  it.each(['source returned', 'source unknown', 'hc appeared', 'hc unknown', 'hc core changed', 'all missing'] as const)(
    'allows the backend open only with both sides verified: %s',
    scenario => {
      const source = { backendType: 'tmux' as const, sessionName: 'fixture', socketName: 'recorded' };
      const preferred = { ...source, socketName: 'preferred' };
      const target = { backendType: 'hc' as const, sessionName: 'fixture', hcSession: 'test-core', socket: '/test/core.sock' };
      const ownProbe = vi.fn((candidate: typeof source) => {
        if (candidate.socketName === 'preferred' && scenario === 'source returned') return 'exists';
        if (candidate.socketName === 'preferred' && scenario === 'source unknown') return 'unknown';
        return 'missing';
      });
      const spawn = vi.fn();
      const checkedSpawn = loadWorkerFunction('spawnWithColdResumeCheck', {
        probeColdResumeTmuxSources: (targets: typeof source[]) => probeColdResumeTmuxSources(targets, ownProbe),
        probeHcTerminal: () => scenario === 'hc appeared' ? 'exists' : scenario === 'hc unknown' ? 'unknown' : 'missing',
        t: (key: string) => key,
      });
      const actual = scenario === 'hc core changed' ? { ...target, socket: '/test/different.sock' } : target;
      const open = () => checkedSpawn({ spawn }, 'cli', ['--resume', NATIVE_ID], {}, {
        sources: [source, preferred], reserved: target, selected: actual,
      });
      if (scenario === 'all missing') {
        open();
        expect(spawn).toHaveBeenCalledWith('cli', ['--resume', NATIVE_ID], {});
      } else {
        expect(open).toThrow(scenario.startsWith('source') ? 'worker.cold_resume_tmux_unverified' : 'worker.cold_resume_hc_unverified');
        expect(spawn).not.toHaveBeenCalled();
      }
      expect(ownProbe).toHaveBeenCalledWith(preferred);
    },
  );
});
