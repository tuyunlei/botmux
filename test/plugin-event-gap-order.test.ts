/**
 * Delivery gaps keep their place: a loss is never delivered after an event
 * that came later in the lane, a gap that grew is not settled or failed by a
 * stale attempt, and a gap the plugin keeps rejecting holds its lane.
 */
import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it } from 'vitest';
import { feishuEvent } from '../src/core/plugins/events/feishu.js';
import { EventJournal, type LaneHead } from '../src/core/plugins/events/journal.js';

const appId = 'cli_fixture';
const chat = 'oc_fixture_chat';
const DAY = 24 * 60 * 60 * 1000;
const lane = { pluginId: 'mirror', partition: JSON.stringify([appId, 'chat', chat]) };

const cleanup: Array<() => unknown> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function journal(maxAttempts = 3) {
  const value = new EventJournal(':memory:', { maxAttempts, retryBaseMs: 10 });
  cleanup.push(() => value.close());
  return value;
}

const event = (id: string, receivedAt: number) => feishuEvent(appId, 'im.message.receive_v1', {
  message: { message_id: id, chat_id: chat, chat_type: 'group', content: '{"text":"x"}', message_type: 'text' },
}, receivedAt)!;

const describeHead = (head: LaneHead | undefined) => !head ? 'none'
  : head.kind === 'gap' ? `gap:${head.gap.fromSeq}-${head.gap.toSeq}` : `event:${head.pending.event.subject?.id}`;

/** Deliver the lane head by head, acknowledging each. */
function drain(store: EventJournal): string[] {
  const order: string[] = [];
  for (let head = store.head(lane); head; head = store.head(lane)) {
    order.push(describeHead(head));
    if (head.kind === 'gap') store.settleGap(head.gap);
    else store.advance(head.pending);
  }
  return order;
}

describe('retention gaps', () => {
  it('split at an event that survives between lost ones', () => {
    const store = journal();
    const now = 100 * DAY;
    store.append(event('om_old_1', 1), ['mirror']);
    store.append(event('om_trigger', now), ['mirror']);
    store.append(event('om_old_2', 1), ['mirror']);
    store.prune(now);
    // The trigger arrives after the loss before it and before the loss after it.
    expect(drain(store)).toEqual(['gap:1-1', 'event:om_trigger', 'gap:3-3']);
  });

  it('a stale failure neither drops nor rewinds a gap that grew meanwhile', () => {
    const store = journal(2);
    const now = 100 * DAY;
    store.append(event('om_a', 1), ['mirror']);
    store.prune(now);
    const first = store.head(lane);
    expect(first?.kind).toBe('gap');
    // Another loss extends the same gap while the first delivery is in flight.
    store.append(event('om_b', 2), ['mirror']);
    store.prune(now);
    expect(store.failGap((first as Extract<LaneHead, { kind: 'gap' }>).gap, now, 'event_delivery_unconfirmed')).toBe('stale');
    expect(describeHead(store.head(lane))).toBe('gap:1-2');
  });

  it('a gap the plugin keeps rejecting stays at the head of its lane', () => {
    const store = journal(2);
    const now = 100 * DAY;
    store.append(event('om_lost', 1), ['mirror']);
    store.prune(now);
    store.append(event('om_after', now), ['mirror']);
    for (let attempt = 0; attempt < 5; attempt++) {
      const head = store.head(lane);
      expect(head?.kind).toBe('gap');
      const result = store.failGap((head as Extract<LaneHead, { kind: 'gap' }>).gap, now, 'event_delivery_unconfirmed');
      expect(result).not.toBe('stale');
      if (attempt >= 1) expect(result).toMatchObject({ undeliverable: true });
    }
    expect(describeHead(store.head(lane))).toBe('gap:1-1');
  });
});

describe('merging a new loss into an older gap', () => {
  it('does not merge across a quarantine gap in between', () => {
    const store = journal(1);
    const now = 100 * DAY;
    store.append(event('om_old_1', 1), ['mirror']);
    store.prune(now);
    store.append(event('om_rejected', now), ['mirror']);
    // The service rejects om_rejected for good (one attempt): a quarantine gap at seq 2.
    const rejected = { pluginId: 'mirror', attempts: 0, event: { ...event('om_rejected', now), seq: 2 } };
    expect(store.fail(rejected, now, 'event_delivery_unconfirmed')).toBe('quarantined');
    store.append(event('om_old_3', 1), ['mirror']);
    store.prune(now);
    expect(drain(store)).toEqual(['gap:1-1', 'gap:2-2', 'gap:3-3']);
  });
});
