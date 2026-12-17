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
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EventV1 } from '../src/core/plugins/events/contract.js';
import { HOST_DELIVERY_EVENT } from '../src/core/plugins/events/contract.js';
import { REACTION_CREATED, REACTION_DELETED } from '../src/core/plugins/events/feishu.js';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

import * as botRegistry from '../src/bot-registry.js';
import * as eventGrants from '../src/core/plugins/events/grants.js';
import { publishDeliveryConfirmed } from '../src/core/plugins/events/lifecycle.js';
import { acceptHostEventRequest, claimEventJournal, ownedEventJournal, releaseEventJournal } from '../src/core/plugins/events/publisher.js';
import { createEventObserverRuntime } from '../src/core/plugins/events/runtime.js';
import { dispatchPrimaryMessage, receiptOptionsForSend } from '../src/cli/send-dispatch.js';
import { replyMessage, sendMessage } from '../src/im/lark/client.js';

const appId = 'cli_fixture';
const chatId = 'oc_fixture_chat';
const day = 24 * 60 * 60 * 1000;
const correlation = { sessionId: 'fixture-session', turnId: 'om_source' };

const state = { config: {} as Record<string, unknown>, observers: [] as EventObserver[] };
const provider = { reply: vi.fn(), create: vi.fn() };

beforeEach(() => {
  state.config = {};
  state.observers = [];
  vi.spyOn(botRegistry, 'getBot').mockImplementation(() => ({ config: state.config }) as ReturnType<typeof botRegistry.getBot>);
  vi.spyOn(botRegistry, 'getBotClient').mockReturnValue({ im: { v1: { message: provider } } } as ReturnType<typeof botRegistry.getBotClient>);
  vi.spyOn(eventGrants, 'resolveEventObservers').mockImplementation(() => state.observers);
});

const cleanup: Array<() => void> = [];
afterEach(() => {
  try {
    while (cleanup.length) cleanup.pop()!();
  } finally {
    vi.restoreAllMocks();
  }
});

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
  const detour = { ...receipt(4, now + 3), correlation: undefined,
    data: { operation: 'send', publicationOrigin: { ...correlation, chatId } } };
  for (const event of [first, second, update, detour]) insert.run(event.id, event.partition, event.receivedAt, JSON.stringify(event));
  db.close();
  const journal = new EventJournal(path);
  cleanup.push(() => journal.close());
  expect(journal.confirmedSender(chatId, 'om_reply')).toEqual(correlation);
  expect(journal.confirmedSender(chatId, 'om_3')).toBeUndefined();
  expect(journal.confirmedSender(chatId, 'om_4')).toBeUndefined();
});

const other = 'oc_fixture_other';

function observePublications(dir: string) {
  claimEventJournal(appId, dir);
  cleanup.push(() => releaseEventJournal(appId));
  const observers = [chatId, other].map((chat, index) => {
    const grant: EventObserver['grant'] = [
      { events: [HOST_DELIVERY_EVENT, REACTION_CREATED], scope: { chats: [chat] }, capabilities: ['observe'] },
    ];
    return { pluginId: `fixture-observer-${index}`, grant, types: new Set([HOST_DELIVERY_EVENT, REACTION_CREATED]) };
  });
  state.config = { pluginGrants: Object.fromEntries(observers.map(({ pluginId, grant }) => [pluginId, grant])) };
  state.observers = observers;
  return observers;
}

it.each([
  { providerChat: chatId, providerThread: 'omt_provider', chat: chatId, thread: 'omt_provider', attributed: true },
  { providerChat: chatId, providerThread: undefined, chat: chatId, thread: 'omt_anchor', attributed: true },
  { providerChat: undefined, providerThread: 'omt_provider', chat: chatId, thread: 'omt_provider', attributed: true },
  { providerChat: other, providerThread: undefined, chat: other, thread: undefined, attributed: false },
])('uses the actual provider destination for a quoted topic send ($providerChat/$providerThread)', async fixture => {
  const dir = tempDir();
  const observers = observePublications(dir);
  const journal = ownedEventJournal(appId);
  journal.rememberLocation('', 'om_quote', { chatId, threadId: 'omt_anchor' }, Date.now());
  provider.reply.mockReset().mockResolvedValue({ code: 0, data: {
    message_id: 'om_detour', chat_id: fixture.providerChat, thread_id: fixture.providerThread,
  } });
  await expect(dispatchPrimaryMessage({ replyMessage, sendMessage }, {
    appId, targetChatId: chatId, quoteTargetId: 'om_quote', content: 'fixture', msgType: 'text',
    hookContext: {}, suppressHook: true, MessageWithdrawnError: class extends Error {},
    dispatch: vi.fn(async () => { throw new Error('unexpected fallback'); }),
    ...receiptOptionsForSend({
      originSessionId: correlation.sessionId, sessionId: correlation.sessionId, originTurnId: correlation.turnId,
      sessionChatId: chatId, overrideChatId: chatId, sendInto: 'om_thread_root',
    }),
  })).resolves.toMatchObject({ messageId: 'om_detour', primaryQuotedId: 'om_quote' });
  expect(provider.reply).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'om_quote' } }));
  const expectedObserver = observers[fixture.chat === chatId ? 0 : 1]!;
  expect(journal.pendingLanes()).toEqual([{
    pluginId: expectedObserver.pluginId, partition: JSON.stringify([appId, 'host', 'chat', fixture.chat]),
  }]);
  const head = journal.head(journal.pendingLanes()[0]!);
  if (head?.kind !== 'event') throw new Error('expected confirmed provider send');
  expect(head.pending.event.scope).toEqual({
    kind: 'chat', id: fixture.chat, ...(fixture.thread ? { threadId: fixture.thread } : {}),
  });
  expect(head.pending.event.data).toMatchObject({ parentId: 'om_quote' });
  expect((head.pending.event.data as Record<string, unknown>).publicationOrigin).toEqual(fixture.attributed
    ? { ...correlation, chatId, sourceMessageId: 'om_source' } : undefined);
  expect(head.pending.event.correlation).toBeUndefined();
  expect(journal.locate('', 'om_detour')).toMatchObject({ chatId: fixture.chat, threadId: fixture.thread });
  expect(journal.confirmedSender(fixture.chat, 'om_detour')).toBeUndefined();
});

it('uses the provider topic for an unquoted explicit reply with a mismatched chat argument', async () => {
  const observers = observePublications(tempDir());
  const journal = ownedEventJournal(appId);
  const origin = {
    originSessionId: correlation.sessionId, sessionId: correlation.sessionId, originTurnId: correlation.turnId,
    sessionChatId: chatId,
  };
  const topic = 'om_target_root';
  provider.reply.mockReset().mockResolvedValue({ code: 0, data: {
    message_id: 'om_topic_send', chat_id: chatId, thread_id: 'omt_destination',
  } });
  await replyMessage(appId, topic, 'fixture', 'text', true, undefined, undefined, {
    suppressHook: true, ...receiptOptionsForSend({ ...origin, overrideChatId: other, sendInto: topic }),
  });
  expect(provider.reply).toHaveBeenCalledWith(expect.objectContaining({
    path: { message_id: topic }, data: expect.objectContaining({ reply_in_thread: true }),
  }));
  const read = () => journal.head({ pluginId: observers[0]!.pluginId, partition: JSON.stringify([appId, 'host', 'chat', chatId]) });
  const topicEvent = read();
  if (topicEvent?.kind !== 'event') throw new Error('expected confirmed topic send');
  expect(topicEvent.pending.event).toMatchObject({ scope: { kind: 'chat', id: chatId, threadId: 'omt_destination' },
    data: { publicationOrigin: { ...correlation, chatId } } });
  expect(journal.confirmedSender(chatId, 'om_topic_send')).toBeUndefined();
  journal.advance(topicEvent.pending);

  provider.create.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_plain', chat_id: chatId } });
  await sendMessage(appId, chatId, 'fixture', 'text', undefined, undefined,
    { suppressHook: true, ...receiptOptionsForSend(origin) });
  expect(read()).toMatchObject({ kind: 'event', pending: { event: { correlation } } });
  expect(journal.confirmedSender(chatId, 'om_plain')).toMatchObject(correlation);
});

it('does not infer a topic send location from the originating session when Feishu omits the chat', async () => {
  observePublications(tempDir());
  const journal = ownedEventJournal(appId);
  provider.reply.mockReset().mockResolvedValue({ code: 0, data: {
    message_id: 'om_unlocated_topic_send', thread_id: 'omt_provider',
  } });
  await replyMessage(appId, 'om_unindexed_parent', 'fixture', 'text', true, undefined, undefined, {
    suppressHook: true, receiptPublicationOrigin: { ...correlation, chatId },
  });
  expect(journal.pendingLanes()).toEqual([]);
  expect(journal.locate('', 'om_unlocated_topic_send')).toBeUndefined();
  expect(journal.confirmedSender(chatId, 'om_unlocated_topic_send')).toBeUndefined();
});

it('keeps reactions on a detour observable once without a correlated sender after reopening', async () => {
  const dir = tempDir();
  const observers = observePublications(dir);
  const publicationOrigin = { ...correlation, chatId };
  const request = { op: 'delivery', operation: 'send', appId, chatId, messageId: 'om_detour',
    threadId: 'omt_topic', publicationOrigin };
  expect(acceptHostEventRequest(request).status).toBe(200);
  // A rollback-era daemon ignores the new top-level field. The compatible IPC
  // payload has no correlation to project and no sender to index.
  const { publicationOrigin: _, ...legacyRequest } = request;
  expect(acceptHostEventRequest({ ...legacyRequest, chatId: other, messageId: 'om_rollback' }).status).toBe(200);
  expect(acceptHostEventRequest({ ...request, correlation }).status).toBe(400);
  releaseEventJournal(appId);
  claimEventJournal(appId, dir);
  const journal = ownedEventJournal(appId);
  expect(journal.confirmedSender(chatId, 'om_detour')).toBeUndefined();
  expect(journal.confirmedSender(other, 'om_rollback')).toBeUndefined();

  const delivered: EventV1[] = [];
  const runtime = createEventObserverRuntime({
    appId, openJournal: () => journal, closeJournal: () => {}, observers: () => observers,
    deliver: (async (_plugin: string, event: EventV1) => { delivered.push(event); }) as never, report: vi.fn(),
    readMessageLocation: async () => ({ chatId, threadId: 'omt_topic', target: { author: { kind: 'app', appId } } }),
  });
  cleanup.push(() => runtime.close());
  runtime.start();
  const reaction = { message_id: 'om_detour', operator_type: 'user', user_id: { open_id: 'ou_fixture' },
    reaction_type: { emoji_type: 'OK' }, action_time: '1795667000000' };
  runtime.tap(REACTION_CREATED, reaction);
  await runtime.settled();
  runtime.tap(REACTION_CREATED, reaction);
  await runtime.settled();
  const reactions = delivered.filter(event => event.providerType === REACTION_CREATED);
  expect(reactions).toHaveLength(1);
  expect(reactions[0]?.scope).toEqual({ kind: 'chat', id: chatId, threadId: 'omt_topic' });
  expect(reactions[0]?.correlation).toBeUndefined();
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
    (await import('node:crypto')).createHash('sha256').update(appId).digest('hex') + '.sqlite'), { readOnly: true });
  try { expect(db.prepare('SELECT count(*) AS count FROM events').get()).toEqual({ count: 0 }); }
  finally { db.close(); }
});
