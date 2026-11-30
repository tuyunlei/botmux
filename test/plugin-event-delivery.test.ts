/**
 * Push delivery of plugin events. An event is delivered as soon as the
 * daemon commits it to the journal, lane by lane, each plugin with its own
 * limit of lanes in flight. The one-second sweep is no longer the delivery
 * path: it only handles what is timed (paused services, retention, the
 * proposal exchange) and catches a missed wake.
 */
import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST_GAP_EVENT, type DeliveryGapV1, type EventV1 } from '../src/core/plugins/events/contract.js';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import type { ProposalHost } from '../src/core/plugins/events/proposals.js';
import { createEventObserverRuntime } from '../src/core/plugins/events/runtime.js';
import { observeChats } from './helpers/plugin-grant.js';
import { sweep } from './helpers/plugin-events.js';

const appId = 'cli_fixture';
const receive = 'im.message.receive_v1';
const chats = ['oc_fixture_a', 'oc_fixture_b', 'oc_fixture_c'];
const DAY = 24 * 60 * 60 * 1000;

const observer = (pluginId: string, types = [receive], allChats = chats): EventObserver =>
  ({ pluginId, types: new Set(types), grant: observeChats(types, allChats) });

const message = (id: string, chat = chats[0]!) => ({
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_fixture_sender' } },
  message: { message_id: id, chat_id: chat, chat_type: 'group', content: '{"text":"fixture"}', message_type: 'text' },
});

const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

/** A promise the test settles by hand. */
function gate() {
  let open!: () => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => { open = resolve; fail = reject; });
  return { promise, open, fail };
}

type Deliver = (plugin: string, event: EventV1) => Promise<void>;

function runtime(observers: EventObserver[], deliver: Deliver, options: {
  now?: () => number; journal?: EventJournal; maxLanesInFlight?: number; report?: (line: string) => void;
  proposals?: { dataDir: string; host: ProposalHost };
} = {}) {
  const journal = options.journal ?? new EventJournal(':memory:');
  const value = createEventObserverRuntime({
    appId, openJournal: () => journal, closeJournal: () => {}, observers: () => observers,
    deliver: deliver as never, report: options.report ?? vi.fn(), now: options.now,
    maxLanesInFlight: options.maxLanesInFlight, proposals: options.proposals,
  });
  cleanup.push(async () => {
    await value.close();
    if (!options.journal) journal.close();
  });
  return { value, journal };
}

const ids = (events: EventV1[]) => events.map(event => event.subject?.id ?? `gap:${(event.data as DeliveryGapV1).reason}`);

describe('push delivery', () => {
  it('delivers a committed event without waiting for a sweep', async () => {
    const delivered: EventV1[] = [];
    const { value } = runtime([observer('fast')], async (_plugin, event) => { delivered.push(event); });
    value.start();
    value.tap(receive, message('om_one'));
    // No tick, no timer: the commit wakes the lane.
    await value.settled();
    expect(ids(delivered)).toEqual(['om_one']);
  });

  it('delivers what a previous run left as soon as it starts', async () => {
    const journal = new EventJournal(':memory:');
    cleanup.push(() => journal.close());
    const first = runtime([observer('late')], async () => { throw new Error('event_service_unavailable'); }, { journal });
    first.value.tap(receive, message('om_left'));
    await first.value.settled();
    await first.value.close();
    const delivered: EventV1[] = [];
    const second = runtime([observer('late')], async (_plugin, event) => { delivered.push(event); }, { journal });
    second.value.start();
    await second.value.settled();
    expect(ids(delivered)).toEqual(['om_left']);
  });

  it('pushes events another code path appends to the same journal', async () => {
    const delivered: EventV1[] = [];
    const { value, journal } = runtime([observer('fast', ['host.delivery.confirmed_v1'])],
      async (_plugin, event) => { delivered.push(event); });
    value.start();
    journal.append({
      schemaVersion: 1, id: 'h'.repeat(64), source: { kind: 'host', appId }, scope: { kind: 'chat', id: chats[0]! },
      kind: 'delivery.confirmed', providerType: 'host.delivery.confirmed_v1', partition: 'host-lane',
      receivedAt: Date.now(), provenance: 'live', subject: { kind: 'message', id: 'om_receipt' }, data: {},
    }, ['fast']);
    await value.settled();
    expect(ids(delivered)).toEqual(['om_receipt']);
  });

  it('keeps one delivery in flight per lane and delivers lanes side by side', async () => {
    const gates = new Map<string, ReturnType<typeof gate>>();
    const started: string[] = [];
    const { value } = runtime([observer('ordered')], async (_plugin, event) => {
      const id = event.subject!.id;
      started.push(id);
      const g = gate();
      gates.set(id, g);
      await g.promise;
    });
    value.tap(receive, message('om_a1', chats[0]));
    value.tap(receive, message('om_b1', chats[1]));
    await vi.waitFor(() => expect(started).toEqual(['om_a1', 'om_b1']));
    // A commit to a lane in flight neither repeats nor overtakes its head.
    value.tap(receive, message('om_a2', chats[0]));
    gates.get('om_b1')!.open();
    await new Promise(resolve => setTimeout(resolve, 20));
    // a2 waits for a1's acknowledgement even though its lane neighbour moved on.
    expect(started).toEqual(['om_a1', 'om_b1']);
    gates.get('om_a1')!.open();
    await vi.waitFor(() => expect(started).toEqual(['om_a1', 'om_b1', 'om_a2']));
    gates.get('om_a2')!.open();
    await value.settled();
  });

  it('limits lanes in flight per plugin, and a stuck plugin does not hold up another', async () => {
    const stuck = gate();
    const inFlight = { slow: 0, peak: 0 };
    const fast: string[] = [];
    const { value } = runtime([observer('slow'), observer('fast')], async (plugin, event) => {
      if (plugin === 'fast') { fast.push(event.subject!.id); return; }
      inFlight.slow++;
      inFlight.peak = Math.max(inFlight.peak, inFlight.slow);
      await stuck.promise;
      inFlight.slow--;
    }, { maxLanesInFlight: 2 });
    for (const chat of chats) value.tap(receive, message(`om_${chat}`, chat));
    await vi.waitFor(() => expect(fast).toHaveLength(3));
    expect(inFlight.peak).toBe(2);
    stuck.open();
    await value.settled();
    expect(inFlight.peak).toBe(2);
  });

  it('retries a rejected head when its time comes, without a sweep', async () => {
    const delivered: string[] = [];
    let reject = true;
    const journal = new EventJournal(':memory:', { maxAttempts: 5, retryBaseMs: 30 });
    cleanup.push(() => journal.close());
    const { value } = runtime([observer('picky')], async (_plugin, event) => {
      delivered.push(event.subject!.id);
      if (reject) { reject = false; throw new Error('event_delivery_unconfirmed'); }
    }, { journal });
    value.tap(receive, message('om_retry'));
    value.tap(receive, message('om_after'));
    await vi.waitFor(() => expect(delivered).toEqual(['om_retry', 'om_retry', 'om_after']), { timeout: 2000 });
  });

  it('pauses a stopped service without spending attempts, and resumes every lane after the sweep probe', async () => {
    let online = false;
    const report = vi.fn();
    const attempts: string[] = [];
    const delivered: string[] = [];
    const { value, journal } = runtime([observer('restarting')], async (_plugin, event) => {
      attempts.push(event.subject!.id);
      if (!online) throw new Error('event_service_unavailable');
      delivered.push(event.subject!.id);
    }, { report });
    for (const chat of chats) value.tap(receive, message(`om_${chat}`, chat));
    await value.settled();
    // New events of a paused plugin wait; they do not hammer the service.
    value.tap(receive, message('om_later', chats[0]));
    await value.settled();
    const whilePaused = attempts.length;
    expect(whilePaused).toBeLessThanOrEqual(chats.length);
    await sweep(value);
    // One probe per sweep while it stays down.
    expect(attempts.length).toBe(whilePaused + 1);
    online = true;
    await sweep(value);
    expect([...delivered].sort()).toEqual(['om_later', ...chats.map(chat => `om_${chat}`)].sort());
    expect(delivered.indexOf(`om_${chats[0]}`)).toBeLessThan(delivered.indexOf('om_later'));
    expect(journal.status()).toEqual([expect.objectContaining({ pluginId: 'restarting', lag: 0, quarantined: 0 })]);
    const lines = report.mock.calls.map(([line]) => String(line));
    expect(lines.filter(line => line.endsWith('paused reason=event_service_unavailable'))).toHaveLength(1);
    expect(lines.filter(line => line.endsWith('plugin=restarting resumed'))).toHaveLength(1);
  });
});

describe('proposal plugins', () => {
  const chat = chats[0]!;
  const proposer: EventObserver = {
    pluginId: 'router', types: new Set([receive]), proposeTypes: new Set([receive]),
    grant: [{ events: [receive], scope: { chats: [chat] }, capabilities: ['observe', 'turn.start'] }],
  };
  const host = (): ProposalHost => ({ ready: () => true, canStart: () => true, start: vi.fn(), action: vi.fn() });

  function proposals(clock: () => number) {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-push-proposals-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const delivered: EventV1[] = [];
    const { value } = runtime([proposer], async (_plugin, event) => { delivered.push(event); },
      { now: clock, proposals: { dataDir: dir, host: host() } });
    return { value, delivered };
  }

  it('holds a message until the host decides it, then delivers at once', async () => {
    const { value, delivered } = proposals(Date.now);
    value.native!.begin('om_wait', chat);
    value.tap(receive, message('om_wait', chat));
    await value.settled();
    expect(delivered).toEqual([]);
    value.native!.decline('om_wait', { reason: 'not_addressed', talk: 'allowed' }, 0);
    await value.settled();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ nativeDisposition: 'eligible', native: { reason: 'not_addressed' } });
  });

  it('delivers a message whose decision never settles once the proposal window has passed', async () => {
    let now = Date.now();
    const { value, delivered } = proposals(() => now);
    value.native!.begin('om_stuck', chat);
    value.tap(receive, message('om_stuck', chat));
    await value.settled();
    expect(delivered).toEqual([]);
    now += 31 * 60_000;
    await sweep(value);
    expect(delivered[0]).toMatchObject({ subject: { id: 'om_stuck' }, native: { reason: 'unclassified' } });
  });
});

describe('gaps in place', () => {
  const gapObserver = (pluginId: string) => observer(pluginId, [receive, HOST_GAP_EVENT]);

  it('replaces events retention removed with one gap at their place in the lane', async () => {
    let now = Date.now();
    let online = false;
    const delivered: EventV1[] = [];
    const { value, journal } = runtime([gapObserver('mirror')], async (_plugin, event) => {
      if (!online) throw new Error('event_service_unavailable');
      delivered.push(event);
    }, { now: () => now });
    value.tap(receive, message('om_old1'));
    value.tap(receive, message('om_old2'));
    await value.settled();
    now += 7 * DAY + 1;
    value.tap(receive, message('om_new'));
    await value.settled();
    expect(journal.ackedThrough('mirror')).toBe(0);
    online = true;
    await sweep(value);
    expect(ids(delivered)).toEqual(['gap:retention', 'om_new']);
    expect(delivered[0]).toMatchObject({
      providerType: HOST_GAP_EVENT, kind: 'delivery.gap', source: { kind: 'host', appId },
      scope: { kind: 'chat', id: chats[0] }, seq: 2, partition: delivered[1]!.partition,
      data: { reason: 'retention', lost: 2, fromSeq: 1, toSeq: 2 },
    });
    expect(journal.ackedThrough('mirror')).toBe(3);
  });

  it('keeps one growing gap while a stopped plugin keeps losing events', async () => {
    let now = Date.now();
    let online = false;
    const delivered: EventV1[] = [];
    const { value } = runtime([gapObserver('mirror')], async (_plugin, event) => {
      if (!online) throw new Error('event_service_unavailable');
      delivered.push(event);
    }, { now: () => now });
    for (const id of ['om_1', 'om_2']) value.tap(receive, message(id));
    now += 7 * DAY + 1;
    await sweep(value);
    for (const id of ['om_3', 'om_4']) value.tap(receive, message(id));
    now += 7 * DAY + 1;
    await sweep(value);
    online = true;
    await sweep(value);
    expect(ids(delivered)).toEqual(['gap:retention']);
    expect(delivered[0]?.data).toMatchObject({ lost: 4, fromSeq: 1, toSeq: 4 });
  });

  it('puts a quarantined event\'s gap before the rest of its lane', async () => {
    const delivered: EventV1[] = [];
    const journal = new EventJournal(':memory:', { maxAttempts: 2, retryBaseMs: 5 });
    cleanup.push(() => journal.close());
    const { value } = runtime([gapObserver('mirror')], async (_plugin, event) => {
      if (event.subject?.id === 'om_poison') throw new Error('event_delivery_unconfirmed');
      delivered.push(event);
    }, { journal });
    value.tap(receive, message('om_poison'));
    value.tap(receive, message('om_next'));
    await vi.waitFor(() => expect(ids(delivered)).toEqual(['gap:quarantine', 'om_next']), { timeout: 2000 });
    expect(delivered[0]?.data).toMatchObject({ reason: 'quarantine', lost: 1, fromSeq: 1, toSeq: 1,
      error: 'event_delivery_unconfirmed', eventId: expect.any(String) });
  });

  it('only logs the loss to a plugin that does not take gaps', async () => {
    let now = Date.now();
    let online = false;
    const report = vi.fn();
    const delivered: EventV1[] = [];
    const { value, journal } = runtime([observer('plain')], async (_plugin, event) => {
      if (!online) throw new Error('event_service_unavailable');
      delivered.push(event);
    }, { now: () => now, report });
    value.tap(receive, message('om_old'));
    now += 7 * DAY + 1;
    value.tap(receive, message('om_new'));
    online = true;
    await sweep(value);
    expect(ids(delivered)).toEqual(['om_new']);
    expect(report).toHaveBeenCalledWith(expect.stringContaining('coverage_gap reason=retention'));
    expect(journal.ackedThrough('plain')).toBe(2);
  });

  it('counts a plugin as caught up only once its gaps are acknowledged, across a restart', async () => {
    let now = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'botmux-push-gap-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'events.sqlite');
    let online = false;
    const delivered: EventV1[] = [];
    const deliver: Deliver = async (_plugin, event) => {
      if (!online) throw new Error('event_service_unavailable');
      delivered.push(event);
    };
    const firstJournal = new EventJournal(path);
    cleanup.push(() => firstJournal.close());
    const first = runtime([gapObserver('mirror')], deliver, { now: () => now, journal: firstJournal });
    first.value.tap(receive, message('om_lost'));
    now += 7 * DAY + 1;
    await sweep(first.value);
    expect(first.value.deliveryPosition.ackedThrough('mirror')).toBe(0);
    await first.value.close();

    online = true;
    const secondJournal = new EventJournal(path);
    cleanup.push(() => secondJournal.close());
    const second = runtime([gapObserver('mirror')], deliver, { now: () => now, journal: secondJournal });
    expect(second.value.deliveryPosition.ackedThrough('mirror')).toBe(0);
    await sweep(second.value);
    expect(ids(delivered)).toEqual(['gap:retention']);
    expect(second.value.deliveryPosition.ackedThrough('mirror')).toBe(1);
    expect(second.value.deliveryPosition.head()).toBe(1);
  });
});
