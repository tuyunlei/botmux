import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { parseTurnInputResult } from '../src/core/plugins/turn-input/contract.js';
import { readTurnHook } from '../src/core/plugins/turn-input/store.js';

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-flush-watchdog-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('worker prepareWorkerTurnInput timeout and flush watchdog', () => {
  it('times out stalled turn_input_request, cleans pending state, logs WARN, and ignores late replies', async () => {
    vi.useFakeTimers();
    const dir = scratch();
    const pendingTurnInput = new Map<string, (result: string) => void>();
    const logs: string[] = [];
    const sent: unknown[] = [];
    const originalConnected = Object.getOwnPropertyDescriptor(process, 'connected');
    Object.defineProperty(process, 'connected', { value: true, configurable: true });
    const baseDisconnectListeners = process.listenerCount('disconnect');

    try {
      const scope: Record<string, unknown> = {
        config: { session: { dataDir: dir } },
        randomBytes,
        readTurnHook,
        parseTurnInputResult,
        EMPTY_TURN_INPUT: { context: '', replacements: [] },
        TURN_INPUT_UNAVAILABLE: 'unavailable',
        TURN_INPUT_PREPARE_TIMEOUT_MS: 30_000,
        pendingTurnInput,
        cliAdapter: undefined,
        backend: undefined,
        turnInputFilesReadable: () => true,
        send: (msg: unknown) => { sent.push(msg); },
        log: (line: string) => { logs.push(line); },
      };
      const prepare = loadWorkerFunction<
        (cfg: Record<string, unknown>, turnId: string, dispatchAttempt: number | undefined, writeText: string) => Promise<{ context: string; replacements: unknown[] }>
      >('prepareWorkerTurnInput', scope);

      const promise = prepare(
        { pluginTurnContext: 'prepare', larkAppId: 'cli_test', sessionId: 's-timeout', chatId: 'oc_test' },
        'turn-1',
        undefined,
        'hello',
      );

      expect(pendingTurnInput.size).toBe(1);
      expect(sent).toHaveLength(1);
      expect(process.listenerCount('disconnect')).toBe(baseDisconnectListeners + 1);
      const lateFinish = [...pendingTurnInput.values()][0]!;

      await vi.advanceTimersByTimeAsync(29_999);
      expect(pendingTurnInput.size).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      const result = await promise;
      expect(result).toEqual({ context: 'unavailable', replacements: [] });
      expect(pendingTurnInput.size).toBe(0);
      expect(process.listenerCount('disconnect')).toBe(baseDisconnectListeners);
      expect(logs.some(line => line.includes('WARN') && line.includes('turn-1'))).toBe(true);

      // Late IPC reply after timeout is safely ignored.
      expect(() => lateFinish(JSON.stringify({ context: 'late', replacements: [] }))).not.toThrow();
    } finally {
      if (originalConnected) Object.defineProperty(process, 'connected', originalConnected);
    }
  });

  it('cancels the timeout timer when a turn_input_response arrives promptly', async () => {
    vi.useFakeTimers();
    const dir = scratch();
    const pendingTurnInput = new Map<string, (result: string) => void>();
    const logs: string[] = [];
    const originalConnected = Object.getOwnPropertyDescriptor(process, 'connected');
    Object.defineProperty(process, 'connected', { value: true, configurable: true });

    try {
      const scope: Record<string, unknown> = {
        config: { session: { dataDir: dir } },
        randomBytes,
        readTurnHook,
        parseTurnInputResult,
        EMPTY_TURN_INPUT: { context: '', replacements: [] },
        TURN_INPUT_UNAVAILABLE: 'unavailable',
        TURN_INPUT_PREPARE_TIMEOUT_MS: 30_000,
        pendingTurnInput,
        cliAdapter: undefined,
        backend: undefined,
        turnInputFilesReadable: () => true,
        send: () => {
          const finish = [...pendingTurnInput.values()][0];
          finish?.(JSON.stringify({ context: 'plugin-ctx', replacements: [] }));
        },
        log: (line: string) => { logs.push(line); },
      };
      const prepare = loadWorkerFunction<
        (cfg: Record<string, unknown>, turnId: string, dispatchAttempt: number | undefined, writeText: string) => Promise<{ context: string; replacements: unknown[] }>
      >('prepareWorkerTurnInput', scope);

      const result = await prepare(
        { pluginTurnContext: 'prepare', larkAppId: 'cli_test', sessionId: 's-ok', chatId: 'oc_test' },
        'turn-ok',
        undefined,
        'hello',
      );
      expect(result).toEqual({ context: 'plugin-ctx', replacements: [] });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(logs).toEqual([]);
      expect(pendingTurnInput.size).toBe(0);
    } finally {
      if (originalConnected) Object.defineProperty(process, 'connected', originalConnected);
    }
  });

  it('reports stalled flush phase and headTurnId via watchdog log and IPC, then clears on exit', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const sent: unknown[] = [];
    const scope: Record<string, unknown> = {
      isFlushing: true,
      FLUSH_WATCHDOG_MS: 30_000,
      flushPhase: 'idle',
      flushHeadTurnId: '-',
      flushStartedAtMs: undefined,
      flushWatchdogTimer: undefined,
      flushWatchdogReported: false,
      pendingMessages: [{ turnId: 't-head' }, { turnId: 't-next' }],
      log: (line: string) => { logs.push(line); },
      send: (msg: unknown) => { sent.push(msg); },
    };

    const start = loadWorkerFunction<(headTurnIdValue: string) => void>('startFlushWatchdog', scope);
    const notePhase = loadWorkerFunction<(phase: string, headTurnIdValue?: string) => void>('noteFlushPhase', scope);
    const stop = loadWorkerFunction<() => void>('stopFlushWatchdog', scope);

    // Healthy flush cleared before deadline emits no WARN and no IPC.
    start('t-fast');
    await vi.advanceTimersByTimeAsync(10_000);
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(logs).toEqual([]);
    expect(sent).toEqual([]);

    // Stalled flush emits WARN + worker_flush_watchdog(stalled:true) and clears on stop.
    start('t-head');
    notePhase('prepare-turn-input', 't-head');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('prepare-turn-input');
    expect(logs[0]).toContain('t-head');
    expect(sent).toEqual([
      expect.objectContaining({
        type: 'worker_flush_watchdog',
        stalled: true,
        phase: 'prepare-turn-input',
        headTurnId: 't-head',
      }),
    ]);

    stop();
    expect(sent[1]).toEqual({ type: 'worker_flush_watchdog', stalled: false });
  });
});
