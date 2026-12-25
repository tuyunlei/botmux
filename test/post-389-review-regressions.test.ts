import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) fn();
});

let seq = 0;
async function setupOverCapHarness(maxLiveWorkers = 1) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-overcap-p1-'));
  const previousDataDir = process.env.SESSION_DATA_DIR;
  const previousHome = process.env.HOME;
  process.env.SESSION_DATA_DIR = join(root, 'data');
  process.env.HOME = join(root, 'home');

  const app = `overcap_p1_${++seq}`;
  const { registerBot } = await import('../src/bot-registry.js');
  const sessionStore = await import('../src/services/session-store.js');
  const workerPool = await import('../src/core/worker-pool.js');
  const { activeSessionKey } = await import('../src/core/types.js');
  const { __testOnly_resetBotTurnMutationGates } = await import('../src/core/bot-turn-mutation-gate.js');

  registerBot({
    larkAppId: app,
    larkAppSecret: 'secret',
    cliId: 'antigravity',
    maxLiveWorkers,
    allowedUsers: ['ou_owner'],
    disableStreamingCard: true,
  } as never);
  sessionStore.init(app);
  workerPool.__testOnly_resetAuxNoticeState();
  workerPool.__testOnly_clearRespawnExitBarriers();

  let spawnCount = 0;
  workerPool.__testOnly_setWorkerSpawner(() => {
    spawnCount += 1;
    const child = Object.assign(new EventEmitter(), {
      killed: false,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      pid: 7000 + spawnCount,
      send: vi.fn(() => true),
      kill: vi.fn(() => true),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    return child as any;
  });

  workerPool.initWorkerPool({
    sessionReply: async () => 'om_reply',
    getSessionWorkingDir: () => root,
    getActiveCount: () => maxLiveWorkers,
    closeSession: () => {},
  } as never);

  const registry = new Map<string, any>();
  for (let i = 0; i < maxLiveWorkers; i++) {
    const liveSession = sessionStore.createSession('oc_live', `om_live_${i}`, `live ${i}`, 'group', 'chat');
    liveSession.workingDir = root;
    sessionStore.updateSession(liveSession);
    const liveDs = {
      session: liveSession,
      larkAppId: app,
      chatId: 'oc_live',
      chatType: 'group',
      scope: 'chat',
      worker: { killed: false, send: vi.fn(), kill: vi.fn() },
      workerReady: true,
      cliReady: true,
      spawnedAt: Date.now(),
    };
    registry.set(activeSessionKey(liveDs as never), liveDs);
  }
  const makeTarget = (name: string) => {
    const session = sessionStore.createSession('oc_target', `om_root_${name}`, name, 'group', 'chat');
    session.ownerOpenId = 'ou_owner';
    session.workingDir = root;
    sessionStore.updateSession(session);
    const ds = {
      session,
      larkAppId: app,
      chatId: 'oc_target',
      chatType: 'group',
      scope: 'chat',
      worker: null,
      hasHistory: true,
      spawnedAt: 0,
    };
    registry.set(activeSessionKey(ds as never), ds);
    return ds;
  };
  workerPool.setActiveSessionsRegistry(registry);

  cleanups.push(() => {
    workerPool.__testOnly_setWorkerSpawner(undefined);
    workerPool.__testOnly_resetAuxNoticeState();
    workerPool.__testOnly_clearRespawnExitBarriers();
    workerPool.setActiveSessionsRegistry(new Map());
    __testOnly_resetBotTurnMutationGates();
    if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = previousDataDir;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  return { app, root, workerPool, sessionStore, makeTarget, getSpawnCount: () => spawnCount };
}

describe('P1-1 over-cap cold fork durability and control-restart exemption', () => {
  it('stages ordinary over-cap cold forks durably before deferring, skips cancelled replay, and rejects unidentifiable prompts', async () => {
    vi.useFakeTimers();
    const h = await setupOverCapHarness(1);

    // Exhaust the 4-slot burst window with empty control wakes.
    for (let i = 0; i < 4; i++) {
      const ds = h.makeTarget(`warm-${i}`);
      expect(h.workerPool.forkWorker(ds as never, '', { resume: true })).toBe(true);
    }
    expect(h.getSpawnCount()).toBe(4);

    // 5th cold fork with non-empty prompt but no turnId must reject rather than sit in memory.
    const noId = h.makeTarget('no-id');
    expect(h.workerPool.forkWorker(noId as never, 'untracked prompt', { resume: true })).toBe(false);
    expect(h.getSpawnCount()).toBe(4);

    // 5th cold fork with durable turnId stages to SQLite BEFORE returning deferred.
    const staged = h.makeTarget('staged');
    const accepted = h.workerPool.forkWorker(staged as never, 'keep me safe', {
      resume: true,
      turnId: 'om_turn_5',
    });
    expect(accepted).toBe(true);
    expect(h.getSpawnCount()).toBe(4);
    const persisted = h.sessionStore.getSessionFresh(staged.session.sessionId);
    expect(persisted?.queuedActivationPending).toBe(true);
    expect(persisted?.queuedActivationTurnId).toBe('om_turn_5');

    // Control restart (restartAttemptId set) bypasses the burst limiter immediately.
    const restartTarget = h.makeTarget('restart-now');
    expect(h.workerPool.forkWorker(restartTarget as never, '', {
      resume: true,
      restartAttemptId: 'attempt-9',
    })).toBe(true);
    expect(h.getSpawnCount()).toBe(5);

    // If the staged entry is cancelled before the timer fires, the replay does not spawn.
    staged.session.queuedActivationPending = undefined;
    staged.session.queuedActivationTurnId = undefined;
    staged.session.queuedActivationInput = undefined;
    h.sessionStore.updateSession(staged.session);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(h.getSpawnCount()).toBe(5);
  });

  it('keeps durablePrimaryWorkerAdmission waiting until staggered over-cap replay settles', async () => {
    vi.useFakeTimers();
    const h = await setupOverCapHarness(1);
    const { __testOnly_durablePrimaryWorkerAdmission } = await import('../src/daemon.js');

    // Exhaust the 4-slot burst window first.
    for (let i = 0; i < 4; i++) {
      const ds = h.makeTarget(`dp-warm-${i}`);
      expect(h.workerPool.forkWorker(ds as never, '', { resume: true })).toBe(true);
    }
    expect(h.getSpawnCount()).toBe(4);

    const ds = h.makeTarget('dp-target');
    const admission = __testOnly_durablePrimaryWorkerAdmission(
      { queuePostAdmissionOutput: vi.fn() } as never,
      ds as never,
      'om_dp_5',
    )!;
    const ok = h.workerPool.forkWorker(
      ds as never,
      'durable prompt',
      { resume: true, turnId: 'om_dp_5', durablePrimaryInbox: true },
      admission.options,
    );
    expect(ok).toBe(true);
    expect(admission.options.overCapWakeDeferred).toBe(true);
    admission.markForkReturned();

    let waitSettled = false;
    const waitPromise = admission.waitIfMarginal().then(() => { waitSettled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(waitSettled).toBe(false);
    expect(h.getSpawnCount()).toBe(4);

    await vi.advanceTimersByTimeAsync(30_000);
    await waitPromise;
    expect(waitSettled).toBe(true);
    expect(h.getSpawnCount()).toBe(5);
  });
});
