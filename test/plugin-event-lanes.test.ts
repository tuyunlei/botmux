/**
 * A plugin asks which of its event lanes the host still owes it something on
 * (GET /api/plugins/events/v1/lanes). A lane not listed has every event the
 * journal held at `at` delivered and acknowledged.
 */
import './helpers/require-fenced-data-dir.js';
import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST_GAP_EVENT, type EventV1 } from '../src/core/plugins/events/contract.js';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import {
  handlePluginEventLanes, isPluginEventLanesRoute, PLUGIN_EVENT_LANES_ROUTE, type LanesApiDeps,
} from '../src/core/plugins/events/lanes-api.js';
import { createEventObserverRuntime } from '../src/core/plugins/events/runtime.js';
import { routeHasNarrowUntrustedAuth } from '../src/core/dashboard-ipc-server.js';
import { observeChats } from './helpers/plugin-grant.js';
import { sweep } from './helpers/plugin-events.js';

const appId = 'cli_fixture';
const receive = 'im.message.receive_v1';
const chats = ['oc_fixture_a', 'oc_fixture_b'];
const token = 'fixture-token';
const DAY = 24 * 60 * 60 * 1000;

const observer = (pluginId: string, types = [receive, HOST_GAP_EVENT]): EventObserver =>
  ({ pluginId, types: new Set(types), grant: observeChats(types, chats) });

const message = (id: string, chat = chats[0]!) => ({
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_fixture_sender' } },
  message: { message_id: id, chat_id: chat, chat_type: 'group', content: '{"text":"fixture"}', message_type: 'text' },
});

const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

function runtime(observers: EventObserver[], deliver: (plugin: string, event: EventV1) => Promise<void>,
  options: { now?: () => number } = {}) {
  const journal = new EventJournal(':memory:');
  const value = createEventObserverRuntime({
    appId, openJournal: () => journal, closeJournal: () => {}, observers: () => observers,
    deliver: deliver as never, report: vi.fn(), now: options.now,
  });
  cleanup.push(async () => { await value.close(); journal.close(); });
  return { value, journal };
}

const lanesOf = (journal: EventJournal, plugin: string) => journal.laneStatus(plugin).pending.map(lane => lane.partition);

const request = (headers: Record<string, string> = {}, method = 'GET') => ({
  method, url: PLUGIN_EVENT_LANES_ROUTE,
  headers: { authorization: `Bearer ${token}`, 'x-botmux-plugin': 'mirror', 'x-lark-app-id': appId, ...headers },
}) as unknown as IncomingMessage;

function deps(journal: EventJournal): LanesApiDeps {
  return {
    servesApp: id => id === appId,
    tokenMatches: (_plugin, candidate) => candidate === token,
    laneStatus: (_app, plugin) => journal.laneStatus(plugin),
    ingress: () => "state=connected; since=123; inbound=456",
  };
}

describe('who may ask', () => {
  it('matches only its own route', () => {
    expect(isPluginEventLanesRoute('GET', '/api/plugins/events/v1/lanes')).toBe(true);
    expect(isPluginEventLanesRoute('POST', '/api/plugins/events/v1/lanes')).toBe(false);
    expect(isPluginEventLanesRoute('GET', '/api/plugins/events/v1/lanes/x')).toBe(false);
    // The plugin token, not the host secret, authenticates it (like F3).
    expect(routeHasNarrowUntrustedAuth('GET', PLUGIN_EVENT_LANES_ROUTE)).toBe(true);
    expect(routeHasNarrowUntrustedAuth('POST', PLUGIN_EVENT_LANES_ROUTE)).toBe(false);
  });

  it.each([
    ['a wrong token', { authorization: 'Bearer nope' }, 'unauthenticated'],
    ['no plugin id', { 'x-botmux-plugin': '' }, 'unauthenticated'],
    ['a browser origin', { origin: 'http://evil.example' }, 'origin'],
    ['another app', { 'x-lark-app-id': 'cli_other' }, 'app'],
  ])('refuses %s', (_label, headers, reason) => {
    const journal = new EventJournal(':memory:');
    cleanup.push(() => journal.close());
    const result = handlePluginEventLanes(request(headers), deps(journal));
    expect(result.status).toBe(403);
    expect(result.headers['x-botmux-denied']).toBe(reason);
  });

  it('says the journal is unavailable instead of answering empty', () => {
    const result = handlePluginEventLanes(request(), {
      servesApp: () => true, tokenMatches: () => true, laneStatus: () => { throw new Error('locked'); }, ingress: () => '',
    });
    expect(result.status).toBe(503);
  });
});

describe('what is pending', () => {
  it('lists a lane whose delivery is in flight and drops it once acknowledged', async () => {
    const held = gate();
    let calls = 0;
    const { value, journal } = runtime([observer('mirror')], async () => { calls += 1; await held.promise; });
    value.start();
    value.tap(receive, message('om_one'));
    await vi.waitFor(() => expect(calls).toBe(1));
    const during = handlePluginEventLanes(request(), deps(journal));
    expect(during.status).toBe(200);
    const body = during.body as ReturnType<EventJournal['laneStatus']>;
    expect(body.pending).toHaveLength(1);
    expect(body.pending[0]).toMatchObject({ events: 1, gaps: 0, headSeq: 1 });
    expect(body.throughSeq).toBe(1);
    held.open();
    await value.settled();
    const after = journal.laneStatus('mirror');
    expect(after.pending).toEqual([]);
    expect(after.throughSeq).toBe(1);
  });

  it('shows only the calling plugin\'s lanes', async () => {
    const { value, journal } = runtime([observer('mirror'), observer('other')], async plugin => {
      if (plugin === 'other') throw new Error('event_service_unavailable');
    });
    value.start();
    value.tap(receive, message('om_one'));
    await value.settled();
    expect(lanesOf(journal, 'mirror')).toEqual([]);
    expect(lanesOf(journal, 'other')).toHaveLength(1);
    const body = handlePluginEventLanes(request(), deps(journal)).body as ReturnType<EventJournal['laneStatus']>;
    expect(body.pending).toEqual([]);
  });

  it('keeps one lane pending while another lane is drained', async () => {
    const { value, journal } = runtime([observer('mirror')], async (_plugin, event) => {
      if (event.subject?.id === 'om_stuck') throw new Error('event_service_unavailable');
    });
    value.start();
    value.tap(receive, message('om_free', chats[1]));
    value.tap(receive, message('om_stuck', chats[0]));
    await value.settled();
    const status = journal.laneStatus('mirror');
    expect(status.pending).toHaveLength(1);
    expect(status.pending[0]!.partition).toContain(chats[0]);
    expect(status.throughSeq).toBe(2);
  });

  it('lists a lane whose events retention replaced by a gap the plugin has not taken', async () => {
    let now = Date.now();
    let online = false;
    const { value, journal } = runtime([observer('mirror')], async () => {
      if (!online) throw new Error('event_service_unavailable');
    }, { now: () => now });
    value.tap(receive, message('om_old'));
    await value.settled();
    now += 7 * DAY + 1;
    await sweep(value);
    const gapped = journal.laneStatus('mirror');
    expect(gapped.pending).toHaveLength(1);
    expect(gapped.pending[0]).toMatchObject({ events: 0, gaps: 1 });
    online = true;
    await sweep(value);
    expect(journal.laneStatus('mirror').pending).toEqual([]);
  });

  it('reads `at`, the newest sequence and the lanes together: a later append is past `throughSeq`', async () => {
    const { value, journal } = runtime([observer('mirror')], async () => {});
    value.start();
    value.tap(receive, message('om_one'));
    await value.settled();
    const status = journal.laneStatus('mirror', () => 1234);
    expect(status).toEqual({ at: 1234, throughSeq: 1, pending: [] });
    value.tap(receive, message('om_two'));
    expect(journal.maxSeq()).toBe(2);
  });
});
