import type { EventJournal, PendingEvent } from '../../src/core/plugins/events/journal.js';

/** One sweep of an event runtime, then every delivery it set going. */
export async function sweep(runtime: { tick(): Promise<void>; settled(): Promise<void> }): Promise<void> {
  await runtime.tick();
  await runtime.settled();
}

/** The due event at the head of each lane, oldest first. */
export function dueEventHeads(journal: EventJournal, now: number, limit = Infinity): PendingEvent[] {
  return journal.pendingLanes().flatMap(lane => {
    const head = journal.head(lane);
    return head?.kind === 'event' && head.retryAt <= now ? [head.pending] : [];
  }).sort((a, b) => a.event.seq - b.event.seq || a.pluginId.localeCompare(b.pluginId)).slice(0, limit);
}
