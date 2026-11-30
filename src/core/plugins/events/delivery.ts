import type { DeliveryLane, EventJournal, LaneHead } from './journal.js';

/**
 * What became of one delivery, as far as scheduling the lane is concerned.
 *
 * - `done`: the head is settled (acknowledged, skipped or quarantined); the
 *   lane goes on with its next item at once.
 * - `retry`: the running service rejected it; the same head is due at `at`.
 * - `paused`: the service is not there; its lanes wait for the sweep's probe.
 * - `held`: a proposal plugin waits for the host's own decision on `message`;
 *   due when that decision settles, or at `until` at the latest.
 * - `stalled`: an unexpected error; the lane waits for the next sweep.
 */
export type DeliveryOutcome =
  | { kind: 'done' }
  | { kind: 'retry'; at: number }
  | { kind: 'paused' }
  | { kind: 'held'; message: string; until: number }
  | { kind: 'stalled' };

export interface LaneSchedulerOptions {
  journal: () => EventJournal;
  now: () => number;
  /** Lanes of one plugin with a delivery in flight at once. */
  maxLanesInFlight: number;
  deliver: (lane: DeliveryLane, head: LaneHead) => Promise<DeliveryOutcome>;
  onPause?: (pluginId: string) => void;
  onResume?: (pluginId: string) => void;
  onError?: (error: unknown) => void;
}

interface PluginLanes {
  /** Lanes with a delivery in flight. */
  active: Set<string>;
  /** Lanes to look at, in the order they were woken. */
  woken: Set<string>;
  /** The service was unavailable; only the sweep's probe may deliver. */
  paused: boolean;
  /** The sweep allowed one delivery to find out whether the service is back. */
  probe: boolean;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Push delivery of the plugin event journal.
 *
 * A lane is one plugin's ordered stream of one partition. A lane is woken when
 * the journal commits something for it, when its previous delivery settles,
 * when its retry time comes, when the host decides a message a proposal plugin
 * waits for, and by the periodic sweep. A woken lane delivers its head unless
 * a delivery of that lane is already in flight, the head is not due, or the
 * plugin is at its limit of lanes in flight. So a lane never has two
 * deliveries at once (ordered, at least once), and a slow plugin only fills
 * its own slots.
 */
export function createLaneScheduler(options: LaneSchedulerOptions) {
  const plugins = new Map<string, PluginLanes>();
  const timers = new Map<string, { at: number; handle: ReturnType<typeof setTimeout> }>();
  /** Message → lanes waiting for the host's decision on it, and back. */
  const held = new Map<string, Set<string>>();
  const holding = new Map<string, string>();
  const running = new Set<Promise<void>>();
  let draining = false;
  let closed = false;

  const key = (lane: DeliveryLane) => JSON.stringify([lane.pluginId, lane.partition]);
  const laneOf = (value: string): DeliveryLane => {
    const [pluginId, partition] = JSON.parse(value) as [string, string];
    return { pluginId, partition };
  };
  const stateOf = (pluginId: string) => {
    let state = plugins.get(pluginId);
    if (!state) plugins.set(pluginId, state = { active: new Set(), woken: new Set(), paused: false, probe: false });
    return state;
  };

  const scheduleDrain = () => {
    if (draining || closed) return;
    draining = true;
    // After the current call returns: the caller that appended (the Feishu
    // event handler, say) finishes its synchronous work first.
    queueMicrotask(drain);
  };

  const wake = (lane: DeliveryLane) => {
    if (closed) return;
    stateOf(lane.pluginId).woken.add(lane.partition);
    scheduleDrain();
  };

  const wakeAt = (lane: DeliveryLane, at: number) => {
    if (closed) return;
    const id = key(lane);
    const existing = timers.get(id);
    if (existing && existing.at <= at) return;
    if (existing) clearTimeout(existing.handle);
    const handle = setTimeout(() => {
      timers.delete(id);
      wake(lane);
    }, Math.min(MAX_TIMER_MS, Math.max(0, at - options.now())));
    handle.unref?.();
    timers.set(id, { at, handle });
  };

  const settle = (lane: DeliveryLane, state: PluginLanes, outcome: DeliveryOutcome) => {
    if (outcome.kind === 'paused') {
      if (!state.paused) {
        state.paused = true;
        options.onPause?.(lane.pluginId);
      }
      // Remember the lane; the sweep's probe finds out when to resume.
      state.woken.add(lane.partition);
      return;
    }
    if (state.paused && outcome.kind !== 'stalled') {
      // The service answered, so it is back: wake every lane it holds.
      state.paused = false;
      options.onResume?.(lane.pluginId);
      try {
        for (const other of options.journal().pendingLanes(lane.pluginId)) state.woken.add(other.partition);
      } catch (error) { options.onError?.(error); }
    }
    if (outcome.kind === 'done') state.woken.add(lane.partition);
    else if (outcome.kind === 'retry') wakeAt(lane, outcome.at);
    else if (outcome.kind === 'held') {
      const id = key(lane);
      const lanes = held.get(outcome.message) ?? new Set<string>();
      lanes.add(id);
      held.set(outcome.message, lanes);
      holding.set(id, outcome.message);
      wakeAt(lane, outcome.until);
    }
  };

  /** A lane waits for at most one message; forget it once the lane moves. */
  const release = (id: string) => {
    const message = holding.get(id);
    if (message === undefined) return;
    holding.delete(id);
    const lanes = held.get(message);
    lanes?.delete(id);
    if (!lanes?.size) held.delete(message);
  };

  const start = (lane: DeliveryLane, state: PluginLanes, head: LaneHead) => {
    release(key(lane));
    state.active.add(lane.partition);
    const task = (async () => {
      let outcome: DeliveryOutcome;
      try {
        outcome = await options.deliver(lane, head);
      } catch (error) {
        options.onError?.(error);
        outcome = { kind: 'stalled' };
      }
      state.active.delete(lane.partition);
      if (!closed) {
        settle(lane, state, outcome);
        scheduleDrain();
      }
    })();
    running.add(task);
    void task.finally(() => running.delete(task));
  };

  function drain() {
    draining = false;
    if (closed) return;
    let journal: EventJournal;
    try { journal = options.journal(); } catch (error) { options.onError?.(error); return; }
    const now = options.now();
    for (const [pluginId, state] of plugins) {
      for (const partition of state.woken) {
        const limit = state.paused ? (state.probe && !state.active.size ? 1 : 0) : options.maxLanesInFlight;
        if (state.active.size >= limit) break;
        state.woken.delete(partition);
        // A lane in flight is woken again when its delivery settles.
        if (state.active.has(partition)) continue;
        const lane = { pluginId, partition };
        let head: LaneHead | undefined;
        try { head = journal.head(lane); } catch (error) { options.onError?.(error); continue; }
        if (!head) continue;
        if (head.retryAt > now) {
          wakeAt(lane, head.retryAt);
          continue;
        }
        if (state.paused) state.probe = false;
        start(lane, state, head);
      }
    }
  }

  return {
    wake,
    /** The host settled its decision on a message; wake lanes waiting for it. */
    wakeHeld(message: string) {
      const lanes = held.get(message);
      if (!lanes) return;
      for (const id of [...lanes]) {
        release(id);
        wake(laneOf(id));
      }
    },
    /**
     * The periodic sweep: wake every lane with something undelivered (a
     * missed wake costs at most one sweep), and let each paused plugin try
     * one delivery to find out whether its service is back.
     */
    sweep(lanes: DeliveryLane[]) {
      for (const state of plugins.values()) if (state.paused) state.probe = true;
      for (const lane of lanes) {
        const state = stateOf(lane.pluginId);
        if (state.paused) state.probe = true;
        state.woken.add(lane.partition);
      }
      scheduleDrain();
    },
    inFlight(pluginId: string): number {
      return plugins.get(pluginId)?.active.size ?? 0;
    },
    paused(pluginId: string): boolean {
      return plugins.get(pluginId)?.paused === true;
    },
    /** Resolves once no delivery is in flight and none can start now. */
    async settled(): Promise<void> {
      for (;;) {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (!running.size && !draining) return;
        await Promise.allSettled([...running]);
      }
    },
    async close(): Promise<void> {
      closed = true;
      for (const { handle } of timers.values()) clearTimeout(handle);
      timers.clear();
      held.clear();
      holding.clear();
      await Promise.allSettled([...running]);
    },
  };
}

export type LaneScheduler = ReturnType<typeof createLaneScheduler>;
