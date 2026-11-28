/**
 * Reaction wake asks "which session sent this bot message?". The answer used
 * to come from scanning delivery receipts in the event journal, a ring buffer
 * of 2,048 rows shared by every event kind, so how far back a reaction could
 * still wake a session depended on traffic. The sender index has its own
 * table and a fixed retention.
 */
import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { EventV1 } from '../src/core/plugins/events/contract.js';
import { HOST_DELIVERY_EVENT } from '../src/core/plugins/events/contract.js';
import { REACTION_CREATED, REACTION_DELETED } from '../src/core/plugins/events/feishu.js';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const { state } = vi.hoisted(() => ({ state: { config: {} as Record<string, unknown>, observers: [] as unknown[] } }));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/bot-registry.js')>(),
  getBot: () => ({ config: state.config }),
}));
vi.mock('../src/core/plugins/events/grants.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/plugins/events/grants.js')>(),
  resolveEventObservers: () => state.observers,
}));

import { publishDeliveryConfirmed } from '../src/core/plugins/events/lifecycle.js';
import { claimEventJournal, ownedEventJournal, releaseEventJournal } from '../src/core/plugins/events/publisher.js';

const appId = 'cli_fixture';
const chatId = 'oc_fixture_chat';
const day = 24 * 60 * 60 * 1000;
const correlation = { sessionId: 'fixture-session', turnId: 'om_source' };

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-sender-index-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function receipt(index: number, receivedAt: number): Omit<EventV1, 'seq'> {
  return {
    schemaVersion: 1, id: `receipt-${index}`, source: { kind: 'host', appId }, scope: { kind: 'chat', id: chatId },
    kind: 'delivery.confirmed', providerType: HOST_DELIVERY_EVENT, partition: 'lane', receivedAt, provenance: 'live',
    subject: { kind: 'message', id: `om_${index}` }, correlation, data: { operation: 'send' },
  };
}

it('keeps a sender beyond the event ring buffer and drops it after its own retention', () => {
  const journal = new EventJournal(join(tempDir(), 'events.sqlite'));
  cleanup.push(() => journal.close());
  const start = Date.now();
  journal.rememberSender(chatId, 'om_reply', { sessionId: 'older-session' }, start);
  journal.rememberSender(chatId, 'om_reply', correlation, start);
  // Far more unrelated traffic than the 2,048-row event buffer holds.
  for (let i = 0; i < 2600; i++) journal.append(receipt(i, start), ['fixture-plugin']);
  journal.prune(start + 6 * day);
  expect(journal.confirmedSender(chatId, 'om_reply')).toEqual(correlation);
  expect(journal.confirmedSender('oc_other', 'om_reply')).toBeUndefined();
  journal.prune(start + 7 * day + 1);
  expect(journal.confirmedSender(chatId, 'om_reply')).toBeUndefined();
});

it('carries senders over from a journal written before the index existed', () => {
  const path = join(tempDir(), 'events.sqlite');
  const db = openDatabaseSyncOrThrow(path);
  db.exec(`CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
    partition TEXT NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL)`);
  const insert = db.prepare('INSERT INTO events(id, partition, received, body) VALUES (?, ?, ?, ?)');
  const now = Date.now();
  const first = { ...receipt(1, now), subject: { kind: 'message', id: 'om_reply' }, correlation: { sessionId: 'older-session' } };
  const second = { ...receipt(2, now + 1), subject: { kind: 'message', id: 'om_reply' } };
  const update = { ...receipt(3, now + 2), data: { operation: 'update' } };
  for (const event of [first, second, update]) insert.run(event.id, event.partition, event.receivedAt, JSON.stringify(event));
  db.close();
  const journal = new EventJournal(path);
  cleanup.push(() => journal.close());
  expect(journal.confirmedSender(chatId, 'om_reply')).toEqual(correlation);
  expect(journal.confirmedSender(chatId, 'om_3')).toBeUndefined();
});

it('indexes the sender of a confirmed send without journaling an unobserved receipt', async () => {
  const dir = tempDir();
  claimEventJournal(appId, dir);
  cleanup.push(() => releaseEventJournal(appId));
  const grant: EventObserver['grant'] = [
    { events: [REACTION_CREATED, REACTION_DELETED], scope: { chats: [chatId] }, capabilities: ['observe'] },
    { events: [REACTION_CREATED], scope: { chats: [chatId] }, capabilities: ['turn.start'] },
  ];
  state.config = { pluginGrants: { 'fixture-router': grant } };
  state.observers = [{
    pluginId: 'fixture-router', grant,
    types: new Set([REACTION_CREATED, REACTION_DELETED]), proposeTypes: new Set([REACTION_CREATED]),
  } satisfies EventObserver];
  await publishDeliveryConfirmed({ appId, chatId, operation: 'send', messageId: 'om_reply', correlation });
  await publishDeliveryConfirmed({ appId, chatId, operation: 'send', messageId: 'om_unattributed' });
  state.config = {};
  state.observers = [];
  await publishDeliveryConfirmed({ appId, chatId, operation: 'send', messageId: 'om_before_grant', correlation });
  const journal = ownedEventJournal(appId);
  expect(journal.confirmedSender(chatId, 'om_reply')).toEqual(correlation);
  expect(journal.confirmedSender(chatId, 'om_unattributed')).toBeUndefined();
  expect(journal.confirmedSender(chatId, 'om_before_grant')).toEqual(correlation);
  const db = openDatabaseSyncOrThrow(join(dir, 'plugin-events',
    (await import('node:crypto')).createHash('sha256').update(appId).digest('hex') + '.sqlite'));
  try { expect(db.prepare('SELECT count(*) AS count FROM events').get()).toEqual({ count: 0 }); }
  finally { db.close(); }
});
