import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {}, WSClient: class {} }));

import { registerBot } from '../src/bot-registry.js';
import { __testOnly_setupWorkerHandlers, initWorkerPool, restoreUsageLimitRuntimeState } from '../src/core/worker-pool.js';
import type { DaemonSession } from '../src/core/types.js';
import * as sessionStore from '../src/services/session-store.js';
import type { ScheduledTask, WorkerToDaemon } from '../src/types.js';

it('owns a Claude quota across replacement and releases scheduling only after explicit recovery', async () => {
  vi.useFakeTimers();
  try {
    const app = 'claude-quota-daemon-test';
    const taskId = 'a1b2c3d4';
    const turnId = `schedule:${taskId}:aaaaaaaa-1234-1234-1234-123456789abc`;
    const task = { id: taskId, larkAppId: app, enabled: true, lastRunId: 'run-1' } as ScheduledTask;
    sessionStore.init(app);
    registerBot({ larkAppId: app, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_fixture'], disableStreamingCard: true });
    const reply = vi.fn(async () => 'om_fixture_reply');
    initWorkerPool({
      sessionReply: reply, loadScheduledTaskForInput: () => task,
      getSessionWorkingDir: () => process.cwd(), getActiveCount: () => 1, closeSession: vi.fn(),
    });
    const session = sessionStore.createSession('oc_fixture', 'om_fixture', 'fixture', 'group', 'chat');
    session.scheduledRuns = { [turnId]: { taskId, runId: 'run-1', turnId, trigger: 'scheduler', silent: true } };
    const attach = (row: typeof session, generation: number) => {
      row.workerGeneration = generation;
      const worker = Object.assign(new EventEmitter(), {
        killed: false, send: vi.fn(), kill: vi.fn(), pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter(),
      });
      const ds = { larkAppId: app, chatId: 'oc_fixture', scope: 'chat', workerPort: 9999,
        worker, workerGeneration: generation, session: row, usageLimit: row.usageLimit } as unknown as DaemonSession;
      restoreUsageLimitRuntimeState(ds);
      __testOnly_setupWorkerHandlers(ds, worker as any, undefined, generation);
      return {
        ds, worker,
        async receive(msg: WorkerToDaemon) {
          for (const listener of worker.listeners('message')) await listener(msg);
        },
      };
    };
    const first = attach(session, 1);
    const observedAt = Date.now();
    await first.receive({ type: 'claude_quota', signal: { kind: 'refused', refusal: {
      id: 'refusal', nativeId: 'native', at: observedAt,
      limit: { limited: true, kind: 'usage', retryAtMs: observedAt + 10_000, retryLabel: 'later', retryReady: false },
    } }, turnId });
    expect(reply).toHaveBeenCalledTimes(1);
    await first.receive({ type: 'admit_scheduled_input', requestId: 'still-spent', turnId });
    expect(first.worker.send).toHaveBeenLastCalledWith({ type: 'scheduled_input_admitted', requestId: 'still-spent', decision: 'retain' });
    expect(sessionStore.getSessionFresh(session.sessionId)?.claudeQuotaRecovery?.active?.login).toBeUndefined();
    await first.receive({ type: 'claude_quota', signal: { kind: 'refusal-login', episodeId: 'refusal', login: 'account-a' } });
    expect(sessionStore.getSessionFresh(session.sessionId)?.claudeQuotaRecovery?.active?.login).toBe('account-a');

    const request = { kind: 'menu', episodeId: 'refusal', requestId: 'permit', inputTurnId: 'om_human',
      canEscape: true, login: 'account-b', runtime: 'worker-1:1' } as const;
    await first.receive({ type: 'claude_quota', signal: request });
    expect(sessionStore.getSessionFresh(session.sessionId)?.claudeQuotaRecovery?.active?.claim?.id).toBe('permit');
    if (first.ds.usageLimitRetryTimer) clearTimeout(first.ds.usageLimitRetryTimer);
    first.worker.killed = true;
    first.ds.workerGeneration = 2;
    const restored = attach(sessionStore.getSessionFresh(session.sessionId)!, 2);
    await restored.receive({ type: 'claude_quota', signal: { ...request, requestId: 'duplicate-escape' } });
    expect(restored.ds.session.claudeQuotaRecovery?.active?.claim?.id).toBe('permit');
    // The replacement worker's first observation returns the unused grant.
    await restored.receive({ type: 'claude_quota', signal: { kind: 'observe', runtime: 'worker-2:1' } });
    const returned = sessionStore.getSessionFresh(session.sessionId)?.claudeQuotaRecovery?.active;
    expect(returned?.claim).toBeUndefined();
    expect(returned && 'claim' in returned).toBe(false);
    await restored.receive({ type: 'claude_quota', signal: { ...request, requestId: 'permit-2', runtime: 'worker-2:1' } });
    expect(restored.ds.session.claudeQuotaRecovery?.active?.claim?.id).toBe('permit-2');
    await restored.receive({ type: 'screen_update', status: 'working', content: 'startup repaint' });
    expect(restored.ds.usageLimit?.kind).toBe('usage');
    // The new login is a reason to try, not recovery: scheduling stays held.
    await restored.receive({ type: 'claude_quota', signal: { kind: 'login-recovered', episodeId: 'refusal', claimId: 'permit-2', at: Date.now() + 1 } });
    await restored.receive({ type: 'admit_scheduled_input', requestId: 'switched', turnId });
    expect(restored.worker.send).toHaveBeenLastCalledWith({ type: 'scheduled_input_admitted', requestId: 'switched', decision: 'retain' });
    await vi.advanceTimersByTimeAsync(2);
    await restored.receive({ type: 'claude_quota', signal: { kind: 'answered', nativeId: 'native', at: Date.now() } });
    expect(restored.ds.session.claudeQuotaRecovery?.active?.claim?.id).toBe('permit-2');
    await restored.receive({ type: 'claude_quota', signal: { kind: 'attempted', episodeId: 'refusal', claimId: 'permit-2',
      turnId: 'om_human', at: Date.now() } });
    await vi.advanceTimersByTimeAsync(2);
    await restored.receive({ type: 'claude_quota', signal: { kind: 'answered', nativeId: 'native', at: Date.now() } });
    expect(sessionStore.getSessionFresh(session.sessionId)?.claudeQuotaRecovery).toEqual({ retiredBefore: Date.now() });
    expect(restored.ds.usageLimit).toBeUndefined();
    await restored.receive({ type: 'admit_scheduled_input', requestId: 'recovered', turnId });
    expect(restored.worker.send).toHaveBeenLastCalledWith({ type: 'scheduled_input_admitted', requestId: 'recovered', decision: 'allow' });
    await vi.advanceTimersByTimeAsync(1);
    await restored.receive({ type: 'claude_quota', signal: { kind: 'answered', nativeId: 'native', at: Date.now() } });
    const durable = sessionStore.getSessionFresh(session.sessionId);
    expect(durable?.claudeQuotaRecovery).toBeUndefined();
    expect(durable?.usageLimit).toBeUndefined();
    expect(restored.ds.usageLimitRetryTimer).toBeUndefined();
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it('lets the scheduled head make one attempt after the reset and tells a silent schedule why it waits', async () => {
  vi.useFakeTimers();
  try {
    const app = 'claude-quota-daemon-reset';
    const taskId = 'b1b2c3d4';
    const turnId = `schedule:${taskId}:bbbbbbbb-1234-1234-1234-123456789abc`;
    const task = { id: taskId, larkAppId: app, enabled: true, lastRunId: 'run-1' } as ScheduledTask;
    sessionStore.init(app);
    registerBot({ larkAppId: app, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_fixture'], disableStreamingCard: true });
    const reply = vi.fn(async (..._args: unknown[]) => 'om_fixture_reply');
    initWorkerPool({
      sessionReply: reply, loadScheduledTaskForInput: () => task,
      getSessionWorkingDir: () => process.cwd(), getActiveCount: () => 1, closeSession: vi.fn(),
    });
    const session = sessionStore.createSession('oc_fixture', 'om_fixture', 'fixture', 'group', 'chat');
    session.scheduledRuns = { [turnId]: { taskId, runId: 'run-1', turnId, trigger: 'scheduler', silent: true } };
    session.workerGeneration = 1;
    const worker = Object.assign(new EventEmitter(), {
      killed: false, send: vi.fn(), kill: vi.fn(), pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    const ds = { larkAppId: app, chatId: 'oc_fixture', scope: 'chat', workerPort: 9999,
      worker, workerGeneration: 1, session } as unknown as DaemonSession;
    __testOnly_setupWorkerHandlers(ds, worker as any, undefined, 1);
    const receive = async (msg: WorkerToDaemon) => { for (const listener of worker.listeners('message')) await listener(msg); };
    const at = Date.now();
    await receive({ type: 'claude_quota', signal: { kind: 'refused', refusal: {
      id: 'silent-refusal', nativeId: 'native', at,
      limit: { limited: true, kind: 'rate', retryAtMs: at + 5_000, retryLabel: '5pm', retryReady: false },
    } }, turnId });
    // The silent run opens its route for this blocking notice only.
    expect(reply).toHaveBeenCalledTimes(1);
    expect(String(reply.mock.calls[0]![1])).toContain('5pm');
    const automatic = { kind: 'menu', episodeId: 'silent-refusal', requestId: 'auto', inputTurnId: turnId,
      automatic: true, canEscape: true, runtime: 'w:1' } as const;
    await receive({ type: 'claude_quota', signal: automatic });
    expect(session.claudeQuotaRecovery?.active?.claim).toBeUndefined();
    await receive({ type: 'admit_scheduled_input', requestId: 'early', turnId });
    expect(worker.send).toHaveBeenLastCalledWith({ type: 'scheduled_input_admitted', requestId: 'early', decision: 'retain' });
    // The reset timer pushes the episode to the worker without new input.
    worker.send.mockClear();
    await vi.advanceTimersByTimeAsync(5_100);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude_quota_state' }));
    await receive({ type: 'claude_quota', signal: automatic });
    expect(session.claudeQuotaRecovery?.active?.claim).toMatchObject({ id: 'auto', automatic: true, turnId });
    await receive({ type: 'admit_scheduled_input', requestId: 'granted', turnId });
    expect(worker.send).toHaveBeenLastCalledWith({ type: 'scheduled_input_admitted', requestId: 'granted', decision: 'allow' });
    await receive({ type: 'claude_quota', signal: { kind: 'attempted', episodeId: 'silent-refusal', claimId: 'auto', turnId, at: Date.now() } });
    // Once written, the grant cannot admit the head again.
    await receive({ type: 'admit_scheduled_input', requestId: 'again', turnId });
    expect(worker.send).toHaveBeenLastCalledWith({ type: 'scheduled_input_admitted', requestId: 'again', decision: 'retain' });
    // A restart cuts the attempt off: the new worker takes the claim back,
    // the spent chance stays spent, and the silent run is told once.
    await receive({ type: 'claude_quota', signal: { kind: 'observe', runtime: 'w:2' } });
    expect(session.claudeQuotaRecovery?.active).toMatchObject({ automaticAttempted: true });
    expect(session.claudeQuotaRecovery?.active?.claim).toBeUndefined();
    const stalled = { kind: 'stalled', episodeId: 'silent-refusal', inputTurnId: turnId } as const;
    await receive({ type: 'claude_quota', signal: stalled });
    await receive({ type: 'claude_quota', signal: stalled });
    expect(reply).toHaveBeenCalledTimes(2);
    expect(String(reply.mock.calls[1]![1])).toContain('定时任务先暂停');
    expect(session.claudeQuotaRecovery?.active?.stalledNotified).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await receive({ type: 'claude_quota', signal: { kind: 'answered', nativeId: 'native', at: Date.now() } });
    expect(session.claudeQuotaRecovery?.active).toBeUndefined();
    expect(reply).toHaveBeenCalledTimes(2);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it('tells the owner at once when the spent attempt left nothing queued and no turn to answer', async () => {
  vi.useFakeTimers();
  try {
    const app = 'claude-quota-daemon-empty-stall';
    const taskId = 'c1b2c3d4';
    const turnId = `schedule:${taskId}:cccccccc-1234-1234-1234-123456789abc`;
    const task = { id: taskId, larkAppId: app, enabled: true, lastRunId: 'run-1' } as ScheduledTask;
    sessionStore.init(app);
    registerBot({ larkAppId: app, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_fixture'], disableStreamingCard: true });
    const reply = vi.fn(async (..._args: unknown[]) => 'om_fixture_reply');
    initWorkerPool({
      sessionReply: reply, loadScheduledTaskForInput: () => task,
      getSessionWorkingDir: () => process.cwd(), getActiveCount: () => 1, closeSession: vi.fn(),
    });
    const session = sessionStore.createSession('oc_fixture', 'om_fixture', 'fixture', 'group', 'chat');
    session.scheduledRuns = { [turnId]: { taskId, runId: 'run-1', turnId, trigger: 'scheduler' } };
    session.workerGeneration = 1;
    const worker = Object.assign(new EventEmitter(), {
      killed: false, send: vi.fn(), kill: vi.fn(), pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    const ds = { larkAppId: app, chatId: 'oc_fixture', scope: 'chat', workerPort: 9999,
      worker, workerGeneration: 1, session } as unknown as DaemonSession;
    __testOnly_setupWorkerHandlers(ds, worker as any, undefined, 1);
    const receive = async (msg: WorkerToDaemon) => { for (const listener of worker.listeners('message')) await listener(msg); };
    const at = Date.now();
    await receive({ type: 'claude_quota', signal: { kind: 'refused', refusal: {
      id: 'empty-refusal', nativeId: 'native', at,
      limit: { limited: true, kind: 'rate', retryAtMs: at + 5_000, retryLabel: '5pm', retryReady: false },
    } }, turnId });
    expect(reply).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_100);
    await receive({ type: 'claude_quota', signal: { kind: 'menu', episodeId: 'empty-refusal', requestId: 'auto',
      inputTurnId: turnId, automatic: true, canEscape: true, runtime: 'w:1' } });
    await receive({ type: 'claude_quota', signal: { kind: 'attempted', episodeId: 'empty-refusal', claimId: 'auto', turnId, at: Date.now() } });
    await receive({ type: 'claude_quota', signal: { kind: 'observe', runtime: 'w:2' } });
    // The interrupted run was dropped: the new worker has neither a queue head
    // nor a turn to name, and the notice still goes out, to the session thread.
    await receive({ type: 'claude_quota', signal: { kind: 'stalled', episodeId: 'empty-refusal' } });
    await receive({ type: 'claude_quota', signal: { kind: 'stalled', episodeId: 'empty-refusal' } });
    expect(reply).toHaveBeenCalledTimes(2);
    expect(String(reply.mock.calls[1]![1])).toContain('定时任务先暂停');
    expect(session.claudeQuotaRecovery?.active?.stalledNotified).toBe(true);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it('keeps an ordinary limited frame from becoming a Claude quota episode', async () => {
  const app = 'claude-quota-daemon-ordinary';
  sessionStore.init(app);
  registerBot({ larkAppId: app, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_fixture'], disableStreamingCard: true });
  initWorkerPool({
    sessionReply: vi.fn(async () => 'om_fixture_reply'),
    getSessionWorkingDir: () => process.cwd(), getActiveCount: () => 1, closeSession: vi.fn(),
  });
  const session = sessionStore.createSession('oc_fixture', 'om_fixture', 'fixture', 'group', 'chat');
  session.workerGeneration = 1;
  const worker = Object.assign(new EventEmitter(), {
    killed: false, send: vi.fn(), kill: vi.fn(), pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const ds = { larkAppId: app, chatId: 'oc_fixture', scope: 'chat', workerPort: 9999, worker, workerGeneration: 1, session,
    usageLimit: { limited: true, kind: 'rate', retryAtMs: Date.now() + 300_000, retryLabel: '5-10 min', retryReady: false },
  } as unknown as DaemonSession;
  __testOnly_setupWorkerHandlers(ds, worker as any, undefined, 1);
  for (const listener of worker.listeners('message')) await listener({ type: 'claude_quota', signal: { kind: 'observe', runtime: 'w:1' } });
  expect(sessionStore.getSessionFresh(session.sessionId)?.claudeQuotaRecovery).toBeUndefined();
});
