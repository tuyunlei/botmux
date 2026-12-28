/**
 * A plugin service that is stopped or restarting must not cost events. Before
 * this, "service unavailable" counted as a failed delivery attempt: five
 * attempts with 1+2+4+8 s backoff quarantined the lane head for good after
 * roughly 15-30 s offline, then the next event, and so on for every restart
 * that ran long. Quarantine is for events the service rejects.
 */
import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { observeChats } from './helpers/plugin-grant.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import { createEventObserverRuntime } from '../src/core/plugins/events/runtime.js';
import { postPluginEvent, postPluginProposalExchange } from '../src/core/plugins/events/service.js';
import type { EventV1 } from '../src/core/plugins/events/contract.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { sweep } from './helpers/plugin-events.js';

const appId = 'cli_fixture';
const pluginId = 'event-observer-example';
const chatId = 'oc_fixture_chat';
const messageType = 'im.message.receive_v1';
const observer: EventObserver = { pluginId, types: new Set([messageType]), grant: observeChats([messageType], [chatId]) };
const message = (id: string) => ({
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_fixture_sender' } },
  message: { message_id: id, chat_id: chatId, content: '{"text":"fixture"}', message_type: 'text' },
});

const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function tempDir() {
  const path = mkdtempSync(join(tmpdir(), 'botmux-service-restart-'));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
  return addr.port;
}

it('pauses the lane through a long service outage and delivers everything in order afterwards', async () => {
  const db = join(tempDir(), 'events.sqlite');
  let now = Date.now();
  let online = false;
  const delivered: string[] = [];
  const report = vi.fn();
  const deliver = vi.fn(async (_plugin: string, event: EventV1) => {
    if (!online) throw new Error('event_service_unavailable');
    delivered.push(event.subject!.id);
  });
  const runtime = createEventObserverRuntime({
    appId, openJournal: () => new EventJournal(db), observers: () => [observer], deliver, report, now: () => now,
  });
  cleanup.push(runtime.close);
  for (const id of ['om_a', 'om_b', 'om_c']) runtime.tap(messageType, message(id));
  // Ten minutes offline, swept every second like the daemon does.
  for (let second = 0; second < 600; second++) {
    await sweep(runtime);
    now += 1000;
  }
  expect(delivered).toEqual([]);
  // Only the lane head was tried, at most once per sweep.
  expect(new Set(deliver.mock.calls.map(([, event]) => event.subject!.id))).toEqual(new Set(['om_a']));
  expect(deliver.mock.calls.length).toBeLessThanOrEqual(600);
  const store = openDatabaseSyncOrThrow(db);
  cleanup.push(() => store.close());
  expect(store.prepare('SELECT max(attempts) AS attempts FROM recipients').get()).toEqual({ attempts: 0 });

  online = true;
  for (let i = 0; i < 6; i++) {
    await sweep(runtime);
    now += 1000;
  }
  expect(delivered).toEqual(['om_a', 'om_b', 'om_c']);
  const lines = report.mock.calls.map(([line]) => String(line));
  expect(lines.filter(line => line.includes('paused reason=event_service_unavailable'))).toHaveLength(1);
  expect(lines.filter(line => line.endsWith(`plugin=${pluginId} resumed`))).toHaveLength(1);
  expect(lines.some(line => line.includes('quarantined=true'))).toBe(false);
});

it('still quarantines an event the running service keeps rejecting', async () => {
  let now = Date.now();
  const report = vi.fn();
  const deliver = vi.fn(async (_plugin: string, event: EventV1) => {
    if (event.subject!.id === 'om_poison') throw new Error('event_delivery_unconfirmed');
  });
  const runtime = createEventObserverRuntime({
    appId, openJournal: () => new EventJournal(':memory:'), observers: () => [observer], deliver, report, now: () => now,
  });
  cleanup.push(runtime.close);
  runtime.tap(messageType, message('om_poison'));
  runtime.tap(messageType, message('om_next'));
  for (let second = 0; second < 40; second++) {
    await sweep(runtime);
    now += 1000;
  }
  expect(report).toHaveBeenCalledWith(expect.stringContaining('quarantined=true'));
  expect(deliver.mock.calls.map(([, event]) => event.subject!.id).filter(id => id === 'om_next')).toHaveLength(1);
});

it('classifies a refused connection and 502-504 as unavailable, and other failures as delivery errors', async () => {
  const event = { schemaVersion: 1, id: 'e'.repeat(64), seq: 1 } as EventV1;
  const signal = new AbortController().signal;

  const closed = createServer();
  const closedPort = await listen(closed);
  await new Promise<void>(resolve => closed.close(() => resolve()));
  await expect(postPluginEvent(closedPort, 'fixture', event, signal)).rejects.toThrow('event_service_unavailable');

  let status = 503;
  const server = createServer((_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end('{}'); });
  const port = await listen(server);
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  for (status of [502, 503, 504]) {
    await expect(postPluginEvent(port, 'fixture', event, signal)).rejects.toThrow('event_service_unavailable');
  }
  for (status of [400, 401, 500]) {
    await expect(postPluginEvent(port, 'fixture', event, signal)).rejects.toThrow('event_delivery_unconfirmed');
  }
  status = 200;
  await expect(postPluginEvent(port, 'fixture', event, signal)).rejects.toThrow('event_ack_mismatch');
});

it('places the source append capability at the top level of authorized pulls only', async () => {
  const bodies: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    res.end(JSON.stringify({ schemaVersion: 1, proposals: [] }));
  });
  const port = await listen(server);
  try {
    const signal = new AbortController().signal;
    await postPluginProposalExchange(port, 'fixture', appId, signal, undefined, true);
    await postPluginProposalExchange(port, 'fixture', appId, signal, undefined, false);
    await postPluginProposalExchange(port, 'fixture', appId, signal, [], true);
    expect(bodies).toEqual([
      { schemaVersion: 1, appId, supportsSourceAppend: true },
      { schemaVersion: 1, appId },
      { schemaVersion: 1, appId, results: [] },
    ]);
  } finally { server.close(); }
});
