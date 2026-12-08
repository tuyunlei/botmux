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
    expect(reply).not.toHaveBeenCalled();
    await first.receive({ type: 'admit_scheduled_input', requestId: 'still-spent', turnId });
    expect(first.worker.send).toHaveBeenLastCalledWith({ type: 'scheduled_input_admitted', requestId: 'still-spent', decision: 'retain' });
    expect(sessionStore.getSessionFresh(session.sessionId)?.claudeQuotaRecovery?.active?.login).toBeUndefined();
    await first.receive({ type: 'claude_quota', signal: { kind: 'refusal-login', episodeId: 'refusal', login: 'account-a' } });
    expect(sessionStore.getSessionFresh(session.sessionId)?.claudeQuotaRecovery?.active?.login).toBe('account-a');

    const request = { kind: 'menu', episodeId: 'refusal', requestId: 'permit', humanTurnId: 'om_human',
      canEscape: true, login: 'account-b' } as const;
    await first.receive({ type: 'claude_quota', signal: request });
    expect(sessionStore.getSessionFresh(session.sessionId)?.claudeQuotaRecovery?.active?.claim?.id).toBe('permit');
    if (first.ds.usageLimitRetryTimer) clearTimeout(first.ds.usageLimitRetryTimer);
    first.worker.killed = true;
    first.ds.workerGeneration = 2;
    const restored = attach(sessionStore.getSessionFresh(session.sessionId)!, 2);
    await restored.receive({ type: 'claude_quota', signal: { ...request, requestId: 'duplicate-escape' } });
    expect(restored.ds.session.claudeQuotaRecovery?.active?.claim?.id).toBe('permit');
    await restored.receive({ type: 'screen_update', status: 'working', content: 'startup repaint' });
    expect(restored.ds.usageLimit?.kind).toBe('usage');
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
