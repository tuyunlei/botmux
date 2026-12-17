import './helpers/require-fenced-data-dir.js';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as botRegistry from '../src/bot-registry.js';
import * as larkConnection from '../src/im/lark/transport/connection.js';
import * as larkClient from '../src/im/lark/client.js';
import type { EventDispatcher } from '@larksuiteoapi/node-sdk';
import type { EventV1 } from '../src/core/plugins/events/contract.js';
import { HOST_DELIVERY_EVENT, HOST_TURN_EVENTS, WEBHOOK_EVENT } from '../src/core/plugins/events/contract.js';
import { publishDeliveryConfirmed, publishTurnLifecycle } from '../src/core/plugins/events/lifecycle.js';
import { claimEventJournal, openEventJournal, releaseEventJournal } from '../src/core/plugins/events/publisher.js';
import { publishTurnFinished } from '../src/core/turn-finished-event.js';
import { eventGranted } from '../src/core/plugins/events/grants.js';
import { createObserverServer } from '../examples/event-observer/service/server.js';
import { createLarkEventDispatcherRuntime, type EventHandlers, type LarkEventDispatcherRuntimeOptions } from '../src/im/lark/event-dispatcher.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { getOrCreatePluginCardActionToken } from '../src/core/plugins/card-actions/auth.js';
import { pluginServiceStatePath } from '../src/core/plugins/paths.js';
import { readPluginGrants } from '../src/core/plugins/grants.js';
import { isEventType } from '../src/core/plugins/events/contract.js';

const observeRule = (events: string[], chats: string[], extra: string[] = []) =>
  [{ events, scope: { chats }, capabilities: ['observe', ...extra] }];
import { parseBotmuxManifest } from '../src/core/plugins/manifest.js';
import { config } from '../src/config.js';
import { parseDurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import type { InboxClaim } from '../src/services/durable-coordination.js';
import { dueEventHeads } from './helpers/plugin-events.js';

const appId = 'cli_fixture';
const pluginId = 'event-observer-example';
const chatId = 'oc_fixture_chat';
const messageType = 'im.message.receive_v1';
const reactionType = 'im.message.reaction.created_v1';
const state = { config: {} as Record<string, unknown>, botOpenId: 'ou_fixture_bot' };
const capture = { dispatcher: undefined as EventDispatcher | undefined };
const readMessage = vi.fn();

beforeEach(() => {
  state.config = {};
  capture.dispatcher = undefined;
  readMessage.mockReset();
  vi.spyOn(botRegistry, 'getBot').mockImplementation(() => state as ReturnType<typeof botRegistry.getBot>);
  vi.spyOn(botRegistry, 'getBotOpenId').mockImplementation(() => state.botOpenId);
  vi.spyOn(larkConnection, 'startLarkConnection').mockImplementation((_app, _secret, dispatcher) => {
    capture.dispatcher = dispatcher;
    return {
      close: vi.fn(),
      getConnectionStatus: vi.fn(),
    } as ReturnType<typeof larkConnection.startLarkConnection>;
  });
  vi.spyOn(larkClient, 'getMessageDetail').mockImplementation(readMessage);
});

const message = {
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_fixture_sender' } },
  message: { message_id: 'om_fixture', chat_id: chatId, content: '{"text":"fixture"}', message_type: 'text' },
};
const reaction = {
  message_id: 'om_fixture', user_id: { open_id: 'ou_fixture_sender' },
  operator_type: 'user', reaction_type: { emoji_type: 'OK' },
};
function push(type: string, event: unknown, eventId: string) {
  return capture.dispatcher!.invoke({
    schema: '2.0',
    header: { event_type: type, event_id: eventId, app_id: appId, tenant_key: 'fixture-tenant', token: 'fixture-verification' },
    event,
  });
}

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  try {
    while (cleanup.length) await cleanup.pop()!();
  } finally {
    vi.restoreAllMocks();
  }
});

function tempDir() {
  const path = mkdtempSync(join(tmpdir(), 'botmux-plugin-events-'));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function launch(dataDir: string, options?: LarkEventDispatcherRuntimeOptions) {
  const original = config.session.dataDir;
  config.session.dataDir = dataDir;
  cleanup.push(() => { config.session.dataDir = original; });
  const captureHumanInput = vi.fn(() => true);
  const handleNewTopic = vi.fn();
  const runtime = createLarkEventDispatcherRuntime(appId, 'fixture', {
    captureHumanInput, handleNewTopic,
    handleThreadReply: vi.fn(),
    isSessionOwner: vi.fn(),
    handleCardAction: async () => ({ toast: { type: 'info', content: 'fixture' } }),
  } as unknown as EventHandlers, 'feishu', undefined, options);
  cleanup.push(() => runtime.close());
  runtime.connect();
  return { captureHumanInput, handleNewTopic, runtime };
}

describe('Feishu observe subscriptions', () => {
  it('delivers pre-filter messages and sparse reactions through the real SDK and example service', async () => {
    const fixture = tempDir();
    const source = resolve('examples/event-observer');
    writeFileSync(join(fixture, 'package.json'), readFileSync(join(source, 'package.json')));
    mkdirSync(join(fixture, 'dist'));
    cpSync(join(source, 'service'), join(fixture, 'dist/service'), { recursive: true });
    const installed = installLocalPlugin(fixture);
    expect(installed.record.contributions?.events?.[0]?.types).toEqual([messageType, reactionType]);

    const received = new Map<string, string>();
    const server = createObserverServer(getOrCreatePluginCardActionToken(pluginId),
      ({ id, kind }: { id: string; kind: string }) => received.set(id, kind));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
    writeFileSync(pluginServiceStatePath(pluginId), JSON.stringify({ pluginId, status: 'online', port: addr.port }));
    state.config = {
      plugins: [pluginId],
      pluginGrants: readPluginGrants({ [pluginId]: observeRule([messageType, reactionType], [chatId]) }, isEventType),
    };
    const native = launch(tempDir());
    await push(messageType, message, 'm1');
    expect(native.captureHumanInput).toHaveBeenCalledOnce();
    expect(native.handleNewTopic).not.toHaveBeenCalled();
    await push(messageType, message, 'm2'); // same message identity
    await push(reactionType, reaction, 'r1');
    await push(reactionType, reaction, 'r1');
    await push(reactionType, {
      message_id: 'om_fixture', operator_type: 'app', app_id: 'cli_fixture_peer',
      reaction_type: { emoji_type: 'OK' },
    }, 'r2');
    await push(messageType, { ...message, message: { ...message.message, chat_id: 'oc_other', message_id: 'om_other' } }, 'm3');
    await vi.waitFor(() => expect([...received.values()]).toEqual([
      'message.received', 'reaction.created', 'reaction.created',
    ]), { timeout: 4500 });
    native.runtime.close();

    const blocked = tempDir();
    writeFileSync(join(blocked, 'plugin-events'), 'fixture blocks journal creation');
    const nativeAfterFailure = launch(blocked);
    expect(await push(messageType, message, 'm4')).toBeUndefined();
    expect(nativeAfterFailure.captureHumanInput).toHaveBeenCalledOnce();
    nativeAfterFailure.runtime.close();

    const enqueuePrimary = vi.fn<NonNullable<LarkEventDispatcherRuntimeOptions['enqueuePrimary']>>(async () => {});
    const primary = launch(tempDir(), { enqueuePrimary });
    const recovered = { ...message, message: { ...message.message, message_id: 'om_recovery' } };
    await push(messageType, recovered, 'm5');
    expect(enqueuePrimary).toHaveBeenCalledOnce();
    expect(primary.captureHumanInput).not.toHaveBeenCalled();
    const input = enqueuePrimary.mock.calls[0]![0];
    const now = Date.now();
    const claim: InboxClaim = {
      attempts: 1, claimEpoch: 1, claimUntil: now + 5000, workerId: 'worker-fixture',
      event: {
        createdAt: now, visibleAt: now, eventId: input.eventId, partitionKey: input.partitionKey,
        payload: { version: 1, larkAppId: appId, type: 'lark.im.message.receive_v1',
          event: { ...recovered, __durableRecovery: { source: 'lark-history' } } },
      },
    };
    const durableMessage = parseDurableLarkMessageClaim(claim);
    await primary.runtime.processDurableMessage(durableMessage, {
      claim, signal: new AbortController().signal,
    } as Parameters<typeof primary.runtime.processDurableMessage>[1]);
    expect(primary.captureHumanInput).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect([...received.values()])
      .toEqual(['message.received', 'reaction.created', 'reaction.created', 'message.received']), { timeout: 2500 });
  });

  it('resolves unseen reaction targets under the receiving bot and checks the current chat grant', async () => {
    const fixture = tempDir();
    const source = resolve('examples/event-observer');
    writeFileSync(join(fixture, 'package.json'), readFileSync(join(source, 'package.json')));
    mkdirSync(join(fixture, 'dist'));
    cpSync(join(source, 'service'), join(fixture, 'dist/service'), { recursive: true });
    installLocalPlugin(fixture);
    state.config = {
      plugins: [pluginId],
      pluginGrants: readPluginGrants({ [pluginId]: observeRule([reactionType], [chatId]) }, isEventType),
    };
    readMessage.mockReset().mockImplementation(async (_app, id) => ({
      items: [{ message_id: id, chat_id: id === 'om_denied' ? 'oc_denied' : chatId,
        root_id: 'om_root', thread_id: 'omt_thread', sender: { id: appId, sender_type: 'app', id_type: 'app_id' } }],
    }));
    const dir = tempDir();
    const { captureHumanInput, handleNewTopic } = launch(dir);
    const journal = openEventJournal(dir, appId);
    cleanup.push(() => journal.close());
    // A delivery receipt can index the chat without the target author or thread.
    journal.rememberLocation('', 'om_fixture', { chatId, target: {} }, Date.now());
    await push(reactionType, { ...reaction, action_time: '1795667000000' }, 'r1');
    await push(reactionType, { ...reaction, message_id: 'om_denied', chat_id: chatId }, 'r2');
    await vi.waitFor(() => expect(readMessage).toHaveBeenCalledTimes(2));
    const [pending] = dueEventHeads(journal, Date.now(), 8);
    expect(pending?.event).toMatchObject({
      scope: { kind: 'chat', id: chatId, threadId: 'omt_thread' },
      actor: { kind: 'user', openId: 'ou_fixture_sender' },
      occurredAt: 1795667000000,
      data: { messageId: 'om_fixture', emoji: 'OK', target: { rootId: 'om_root', author: { appId } } },
    });
    expect(journal.locate('fixture-tenant', 'om_denied')).toBeUndefined();
    expect(readMessage).toHaveBeenCalledWith(appId, 'om_fixture', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(captureHumanInput).not.toHaveBeenCalled();
    expect(handleNewTopic).not.toHaveBeenCalled();
  });

  it('preserves native intake and callback ACKs without an installed and granted observer', async () => {
    state.config = {};
    const dir = tempDir();
    const native = launch(dir);
    expect(await push(messageType, message, 'm')).toBeUndefined();
    expect(await push(reactionType, reaction, 'r')).toBeUndefined();
    expect(await push('card.action.trigger', { context: { open_chat_id: chatId } }, 'c'))
      .toEqual({ toast: { type: 'info', content: 'fixture' } });
    expect(native.captureHumanInput).toHaveBeenCalledOnce();
    expect(native.handleNewTopic).not.toHaveBeenCalled();
    expect(readdirSync(dir)).not.toContain('plugin-events');
  });

  it('hydrates a chatless edit from the existing scoped readback before native mention filtering', async () => {
    const fixture = tempDir();
    const source = resolve('examples/event-observer');
    const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf-8'));
    const editingPlugin = 'edit-observer-fixture';
    const edit = 'im.message.updated_v1';
    pkg.botmux.id = editingPlugin;
    pkg.botmux.events[0].types = [edit];
    writeFileSync(join(fixture, 'package.json'), JSON.stringify(pkg));
    mkdirSync(join(fixture, 'dist'));
    cpSync(join(source, 'service'), join(fixture, 'dist/service'), { recursive: true });
    installLocalPlugin(fixture);
    const received: EventV1[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const event = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as EventV1;
      received.push(event);
      res.end(JSON.stringify({ schemaVersion: 1, acceptedEventId: event.id }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
    getOrCreatePluginCardActionToken(editingPlugin);
    writeFileSync(pluginServiceStatePath(editingPlugin), JSON.stringify({
      pluginId: editingPlugin, status: 'online', port: addr.port,
    }));
    state.config = {
      plugins: [editingPlugin],
      pluginGrants: readPluginGrants({ [editingPlugin]: observeRule([edit], [chatId], ['raw']) }, isEventType),
    };
    const createdAt = Date.now() - 3000;
    const updatedAt = createdAt + 1000;
    readMessage.mockReset().mockResolvedValueOnce({ items: [{
      message_id: 'om_edit_fixture', chat_id: chatId, msg_type: 'text',
      create_time: String(createdAt), update_time: String(updatedAt),
      sender: { id: 'ou_fixture_sender', id_type: 'open_id', sender_type: 'user' },
      body: { content: '{"text":"<p>Edited</p>"}' },
    }] });
    const native = launch(tempDir());
    expect(await push(edit, { message: { message_id: 'om_edit_fixture' } }, 'edit-1')).toBeUndefined();
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 2500 });
    expect(received[0]).toMatchObject({
      providerType: edit, scope: { kind: 'chat', id: chatId },
      data: { createdAt, updatedAt, presentation: { kind: 'content', text: 'Edited' } },
      raw: { message: { message_id: 'om_edit_fixture' } },
    });
    expect(received[0]?.raw).not.toHaveProperty('token');
    expect(readMessage).toHaveBeenCalledOnce();
    expect(native.handleNewTopic).not.toHaveBeenCalled();
  });

  it('declares proposal mode and rejects arbitrary URLs and wildcard types', () => {
    const subscription = { source: 'feishu', mode: 'observe', endpoint: '/botmux/events/v1', types: [messageType] };
    expect(parseBotmuxManifest({ id: pluginId, events: [{ ...subscription, mode: 'propose' }] })
      .events?.[0]?.mode).toBe('propose');
    for (const invalid of [
      { ...subscription, mode: 'mutate' }, { ...subscription, endpoint: '//localhost' }, { ...subscription, types: ['*'] },
    ]) expect(() => parseBotmuxManifest({ id: pluginId, events: [invalid] })).toThrow();
  });

  it('does not open an event journal for unconfigured host receipts', () => {
    state.config = {};
    const dir = tempDir();
    const before = config.session.dataDir;
    config.session.dataDir = dir;
    cleanup.push(() => { config.session.dataDir = before; });
    publishTurnLifecycle({ larkAppId: appId, chatId, session: { sessionId: 'fixture-session' } },
      'admitted', { turnId: 'om_source' });
    publishDeliveryConfirmed({ appId, chatId, operation: 'send', messageId: 'om_out' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('journals scoped lifecycle and outbound receipts in one lane and deduplicates terminals', () => {
    const fixture = tempDir();
    const dir = tempDir();
    const before = config.session.dataDir;
    config.session.dataDir = dir;
    cleanup.push(() => { config.session.dataDir = before; });
    // This test process plays the bot's daemon, the journal's single writer.
    claimEventJournal(appId, dir);
    cleanup.push(() => releaseEventJournal(appId));
    const source = resolve('examples/event-observer');
    const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
    const id = 'lifecycle-observer-fixture';
    const types = [...Object.values(HOST_TURN_EVENTS), HOST_DELIVERY_EVENT];
    pkg.botmux.id = id;
    pkg.botmux.events[0] = { ...pkg.botmux.events[0], source: 'host', types };
    writeFileSync(join(fixture, 'package.json'), JSON.stringify(pkg));
    mkdirSync(join(fixture, 'dist'));
    cpSync(join(source, 'service'), join(fixture, 'dist/service'), { recursive: true });
    installLocalPlugin(fixture);
    state.config = {
      plugins: [id], pluginGrants: readPluginGrants({ [id]: observeRule(types, [chatId]) }, isEventType),
    };
    const ds = { larkAppId: appId, chatId, session: { sessionId: 'lifecycle-fixture' } };
    const correlation = { sessionId: ds.session.sessionId, turnId: 'om_source', dispatchAttempt: 2 };
    publishTurnLifecycle(ds, 'admitted', correlation);
    publishTurnLifecycle(ds, 'committed', correlation);
    publishTurnLifecycle({ ...ds, chatId: 'oc_other' }, 'committed', { turnId: 'om_other' });
    publishTurnFinished(ds, { ...correlation, status: 'completed' });
    publishTurnFinished(ds, { ...correlation, status: 'failed' });
    publishDeliveryConfirmed({ appId, chatId, operation: 'send', messageId: 'om_out', correlation,
      needsAttentionFrom: 'ou_recipient', content: 'the final sent text', revision: '1234' });
    publishDeliveryConfirmed({ appId, operation: 'update', messageId: 'om_out', operationId: 'fixture-update',
      correlation, content: 'the updated text', revision: '1235' });
    const journal = openEventJournal(dir, appId);
    cleanup.push(() => journal.close());
    const events: EventV1[] = [];
    for (let next; (next = dueEventHeads(journal, Date.now(), 1)[0]); journal.advance(next)) events.push(next.event);
    expect(events.map(event => event.providerType)).toEqual(types.concat(HOST_DELIVERY_EVENT));
    expect(events.every(event => event.correlation?.turnId === correlation.turnId
      && event.scope.kind === 'chat' && event.scope.id === chatId)).toBe(true);
    expect(events[1]?.data).toEqual({ evidence: 'worker_queue_commit' });
    expect(events[2]?.data).toEqual({ status: 'completed' });
    expect(events[3]?.data).toMatchObject({ operation: 'send', needsAttentionFrom: 'ou_recipient',
      content: 'the final sent text', revision: '1234' });
    expect(events[4]?.data).toMatchObject({ operation: 'update', content: 'the updated text', revision: '1235' });
    expect(events[4]?.data).not.toHaveProperty('needsAttentionFrom');
  });

  it('requires both chat and connector grants for webhook observations', () => {
    const event = { source: { kind: 'webhook', connectorId: 'fixture-other', appId }, scope: { kind: 'chat', id: chatId },
      providerType: WEBHOOK_EVENT } as const;
    const rule = (scope: object) => [{ events: [WEBHOOK_EVENT], scope, capabilities: ['observe' as const] }];
    expect(eventGranted(rule({ chats: [chatId] }), event)).toBe(false);
    expect(eventGranted(rule({ chats: [chatId], connectors: ['fixture-other'] }), event)).toBe(true);
    expect(eventGranted(rule({ chats: ['oc_other'], connectors: ['fixture-other'] }), event)).toBe(false);
    // Excluding a chat removes it even from "all".
    expect(eventGranted(rule({ chats: 'all', exceptChats: [chatId], connectors: ['fixture-other'] }), event)).toBe(false);
  });
});
