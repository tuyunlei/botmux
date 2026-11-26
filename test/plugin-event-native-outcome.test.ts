import './helpers/require-fenced-data-dir.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { EventV1 } from '../src/core/plugins/events/contract.js';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import { ProposalStore } from '../src/core/plugins/events/proposal-store.js';
import { canPropose, drainProposals, submitProposals, type ProposalHost } from '../src/core/plugins/events/proposals.js';
import { createEventObserverRuntime } from '../src/core/plugins/events/runtime.js';
import { proposalTurnId } from '../src/core/plugins/events/proposal-contract.js';

const app = 'cli_fixture';
const bot = 'ou_fixture_bot';
const chatId = 'oc_fixture';
const message = 'om_fixture';
const receive = 'im.message.receive_v1';
const edit = 'im.message.updated_v1';
const pluginId = 'listener';
const now = () => 1795555000000;
const observer: EventObserver = {
  pluginId, types: new Set([receive, edit]), proposeTypes: new Set([receive, edit]),
  grant: [{ events: [receive, edit], scope: { chats: [chatId] }, capabilities: ['observe', 'turn.start'] }],
};

const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function runtime() {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-native-outcome-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const journal = new EventJournal(':memory:');
  const delivered: EventV1[] = [];
  const deliver = vi.fn(async (_plugin: string, event: EventV1) => { delivered.push(event); return []; });
  const host: ProposalHost = { ready: () => true, canStart: () => true, start: vi.fn(), action: vi.fn() };
  const value = createEventObserverRuntime({
    appId: app, observers: () => [observer], deliver: deliver as never, report: vi.fn(), now,
    botOpenId: () => bot, openJournal: () => journal, closeJournal: () => {},
    proposals: { dataDir: dir, host },
  });
  cleanup.push(async () => { await value.close(); journal.close(); });
  return { value, journal, delivered };
}

const feishuMessage = (extra: Record<string, unknown> = {}) => ({
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_sender' } },
  message: {
    message_id: message, chat_id: chatId, chat_type: 'group', message_type: 'text', create_time: String(now() - 1000),
    content: JSON.stringify({ text: '@_user_1 can you check this, and does 小小涂 know?' }),
    mentions: [{ key: '@_user_1', name: 'Other', id: { open_id: 'ou_other' } }],
    ...extra,
  },
});

it('reports a declined message with its reason, the sender permission and addressing facts', async () => {
  const { value, journal, delivered } = runtime();
  journal.rememberSender(chatId, 'om_plugin_reply', { sessionId: 'session_fixture', turnId: proposalTurnId('p1') }, now());
  const disposition = value.native!.begin(message, chatId)!;
  value.tap(receive, feishuMessage({ parent_id: 'om_plugin_reply', root_id: 'om_plugin_reply' }));
  value.native!.decline(message, { reason: 'mentions_other', talk: 'denied' }, disposition.revision, now() - 1000);
  await value.tick();
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({
    nativeDisposition: 'eligible', nativeRevision: 0,
    native: { disposition: 'declined', reason: 'mentions_other', delegable: true, talk: 'denied', revision: 0 },
    addressing: {
      mentionsBot: false, mentionsAll: false,
      mentioned: [{ kind: 'unknown', openId: 'ou_other', name: 'Other' }],
      repliesTo: { messageId: 'om_plugin_reply', author: 'bot', pluginTurn: true },
    },
  });
});

it('keeps non-delegable declines out of proposals but still reports them', async () => {
  const { value, delivered } = runtime();
  const disposition = value.native!.begin(message, chatId)!;
  value.tap(receive, feishuMessage());
  value.native!.decline(message, { reason: 'command', talk: 'allowed' }, disposition.revision);
  await value.tick();
  expect(delivered[0]).toMatchObject({ nativeDisposition: 'prohibited',
    native: { disposition: 'declined', reason: 'command', delegable: false } });
});

it('lets the receive decide when an edit arrives first, and delivers the latest decision for both events', async () => {
  const { value, delivered } = runtime();
  const received = value.native!.begin(message, chatId)!;
  // The edit begins while the receive is still being decided: it does not take over.
  const edited = value.native!.begin(message, chatId, 'edit')!;
  expect(edited).toMatchObject({ owner: false, revision: 0 });
  value.native!.decline(message, { reason: 'not_addressed', talk: 'allowed' }, received.revision, now() - 1000);
  value.tap(receive, feishuMessage({ mentions: [] }));
  await value.tick();
  expect(delivered[0]).toMatchObject({ nativeDisposition: 'eligible', native: { reason: 'not_addressed', delegable: true } });
  // A later edit carries the decline forward under a new revision.
  const later = value.native!.begin(message, chatId, 'edit')!;
  expect(later).toMatchObject({ owner: true, revision: 1, previous: { state: 'eligible', reason: 'not_addressed' } });
  value.native!.decline(message, { reason: 'not_addressed', talk: 'allowed' }, later.revision, now());
  const stale = value.native!.begin(message, chatId);
  expect(stale?.revision).toBe(2);
  value.native!.decline(message, { reason: 'not_addressed' }, 1);
  expect(value.native!.blocked(message)).toBe(false);
});

it('records why a pending decision was lost in a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-native-restart-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ProposalStore(dir, app);
  cleanup.push(() => store.close());
  store.beginNative(message, chatId, now());
  store.recover();
  expect(store.native(message)).toMatchObject({ state: 'prohibited', reason: 'host_restart' });
});

const event: EventV1 = {
  schemaVersion: 1, id: 'a'.repeat(64), seq: 1, source: { kind: 'feishu', appId: app },
  scope: { kind: 'chat', id: chatId }, providerType: receive, kind: 'message.received',
  partition: chatId, receivedAt: now(), provenance: 'live',
  actor: { kind: 'app', appId: 'cli_other_bot' }, subject: { kind: 'message', id: message },
  nativeDisposition: 'eligible', nativeRevision: 0, data: { messageId: message },
};

it('never lets another bot answering a plugin-started reply start another plugin turn', () => {
  expect(canPropose(observer, event)).toBe(true);
  expect(canPropose(observer, { ...event, addressing: { mentionsBot: false, mentionsAll: false, mentioned: [],
    repliesTo: { messageId: 'om_reply', author: 'bot', pluginTurn: true } } })).toBe(false);
  // A person answering the same reply still may.
  expect(canPropose(observer, { ...event, actor: { kind: 'user', openId: 'ou_sender' }, addressing: {
    mentionsBot: false, mentionsAll: false, mentioned: [],
    repliesTo: { messageId: 'om_reply', author: 'bot', pluginTurn: true } } })).toBe(true);
});

it('checks the sender at start, without talk permission only when the grant says so', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-native-start-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ProposalStore(dir, app);
  cleanup.push(() => store.close());
  const run = async (letter: string, grant: EventObserver['grant']) => {
    const id = letter.repeat(64);
    const begun = store.beginNative(`${message}_${id.slice(0, 4)}`, chatId, now())!;
    const subject = `${message}_${id.slice(0, 4)}`;
    store.settleNative(subject, 'eligible', now(), begun.revision);
    const input = { ...event, id, subject: { kind: 'message', id: subject }, data: { messageId: subject } };
    const proposer = { ...observer, grant };
    store.permit(pluginId, input, now());
    submitProposals(store, pluginId, [{ eventId: id, proposal: { kind: 'start', key: 'start', target: {}, input: 'x' } }], now());
    const canStart = vi.fn(() => false);
    await drainProposals(store, { ready: () => true, canStart, start: vi.fn(), action: vi.fn() }, () => [proposer], now);
    return canStart.mock.calls[0]?.[1];
  };
  expect(await run('b', observer.grant)).toEqual({ untrusted: false });
  expect(await run('c', [...observer.grant, { events: [receive], scope: { chats: [chatId] }, capabilities: ['turn.start.untrusted'] }]))
    .toEqual({ untrusted: true });
});
