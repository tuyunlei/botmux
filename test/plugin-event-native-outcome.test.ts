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
import { sweep } from './helpers/plugin-events.js';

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

/** The same plugin with the opt-ins for messages that @ others and for
 * senders without talk permission. */
const widened: EventObserver = { ...observer, grant: [...observer.grant,
  { events: [receive, edit], scope: { chats: [chatId] }, capabilities: ['turn.start.mentions_other', 'turn.start.untrusted'] }] };
const optIn = (capability: 'turn.start.mentions_other' | 'turn.start.untrusted'): EventObserver['grant'] =>
  [...observer.grant, { events: [receive, edit], scope: { chats: [chatId] }, capabilities: [capability] }];

const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function runtime(listener: EventObserver = observer, clock = now, persistentDir?: string) {
  const dir = persistentDir ?? mkdtempSync(join(tmpdir(), 'botmux-native-outcome-'));
  if (!persistentDir) cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const journal = new EventJournal(persistentDir ? join(dir, 'journal.sqlite') : ':memory:');
  const delivered: EventV1[] = [];
  const deliver = vi.fn(async (_plugin: string, event: EventV1, _signal: AbortSignal, _propose?: boolean) => {
    delivered.push(event);
    return [];
  });
  const host: ProposalHost = { ready: () => true, canStart: () => true, start: vi.fn(), action: vi.fn() };
  const value = createEventObserverRuntime({
    appId: app, observers: () => [listener], deliver: deliver as never, report: vi.fn(), now: clock,
    botOpenId: () => bot, openJournal: () => journal, closeJournal: () => {},
    proposals: { dataDir: dir, host },
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await value.close();
    journal.close();
  };
  cleanup.push(close);
  return { value, journal, delivered, deliver, dir, host, close };
}

const feishuMessage = (extra: Record<string, unknown> = {}) => ({
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_sender' } },
  message: {
    message_id: message, chat_id: chatId, chat_type: 'group', message_type: 'text', create_time: String(now() - 1000),
    content: JSON.stringify({ text: '@_user_1 can you check this, and does 张三 know?' }),
    mentions: [{ key: '@_user_1', name: 'Other', id: { open_id: 'ou_other' } }],
    ...extra,
  },
});

const appMessage = (openId = 'ou_other_bot', extra: Record<string, unknown> = {}) => ({
  ...feishuMessage({ mentions: [], ...extra }),
  sender: { sender_type: 'app', sender_id: { open_id: openId } },
});

it.each([
  ['eligible', 'eligible', 'declined', true, true],
  ['claimed', 'claimed', 'claimed', false, false],
  ['prohibited', 'prohibited', 'declined', false, false],
] as const)('separates observation, proposal eligibility, and start gating for a peer app message (%s)', async (state, expected, outcome, delegable, mayPropose) => {
  const { value, delivered, deliver, dir, host } = runtime();
  const disposition = value.native!.begin(message, chatId)!;
  value.tap(receive, appMessage());
  await sweep(value);
  expect(delivered).toHaveLength(0);
  value.native!.settle(message, state, disposition.revision);
  await sweep(value);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({
    actor: { kind: 'app', openId: 'ou_other_bot' },
    nativeDisposition: expected, nativeRevision: 0,
    native: { disposition: outcome, delegable, revision: 0 },
  });
  expect(deliver.mock.calls[0]?.[3]).toBe(mayPropose ? true : undefined);
  const store = new ProposalStore(dir, app);
  try {
    const result = submitProposals(store, pluginId, [{
      eventId: delivered[0]!.id, proposal: { kind: 'start', key: 'app-start', target: {}, input: 'app input' },
    }], now());
    expect(result[0]?.state).toBe(mayPropose ? 'queued' : 'denied');
    // Host start gate still governs whether the peer app may actually start a turn.
    const gatedHost: ProposalHost = { ...host, canStart: () => false };
    await drainProposals(store, gatedHost, () => [observer], now);
    expect(gatedHost.start).not.toHaveBeenCalled();
  } finally {
    store.close();
  }
});

it('quickly releases the lane when an observed app message never gets a native decision', async () => {
  let at = now();
  const { value, delivered } = runtime(observer, () => at);
  value.native!.begin(message, chatId);
  value.tap(receive, appMessage());
  const human = 'om_human';
  value.native!.begin(human, chatId);
  value.tap(receive, feishuMessage({ message_id: human, mentions: [] }));
  value.native!.settle(human, 'eligible');
  await sweep(value);
  expect(delivered).toEqual([]);
  at += 3_001;
  await sweep(value);
  expect(delivered).toMatchObject([
    { subject: { id: message }, nativeDisposition: 'prohibited', native: { reason: 'unclassified', delegable: false } },
    { subject: { id: human }, nativeDisposition: 'eligible' },
  ]);
});

it('reopens a persisted pending app message without blocking either chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-native-restart-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const otherChat = 'oc_other';
  const listener = { ...observer, grant: observer.grant.map(grant =>
    ({ ...grant, scope: { chats: [chatId, otherChat] } })) };
  const before = runtime(listener, now, dir);
  before.value.native!.begin(message, chatId);
  before.value.tap(receive, appMessage());
  for (const [id, chat] of [['om_human', chatId], ['om_other', otherChat]] as const) {
    before.value.native!.begin(id, chat);
    before.value.tap(receive, feishuMessage({ message_id: id, chat_id: chat, mentions: [] }));
    before.value.native!.settle(id, 'eligible');
  }
  await before.close();
  const after = runtime(listener, () => now() + 100, dir);
  await sweep(after.value);
  expect(after.delivered.map(event => event.subject?.id).sort()).toEqual([message, 'om_human', 'om_other']);
  expect(after.delivered.find(event => event.subject?.id === message)).toMatchObject({
    nativeDisposition: 'prohibited', native: { reason: 'host_restart', delegable: false },
  });
  expect(after.delivered.findIndex(event => event.subject?.id === message))
    .toBeLessThan(after.delivered.findIndex(event => event.subject?.id === 'om_human'));
});

it('does not offer the bot its own app message for judgment', async () => {
  const { value, delivered, deliver } = runtime();
  value.native!.begin(message, chatId);
  value.tap(receive, appMessage(bot));
  value.native!.settle(message, 'eligible');
  await sweep(value);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]?.nativeDisposition).toBeUndefined();
  expect(deliver.mock.calls[0]?.[3]).toBeUndefined();
});

it('reports another app replying to a plugin turn without granting actions on the reply', async () => {
  const listener: EventObserver = { ...observer, grant: observer.grant.map(grant =>
    ({ ...grant, capabilities: [...grant.capabilities, 'reaction.add'] })) };
  const { value, journal, delivered, deliver } = runtime(listener);
  const parent = 'om_plugin_reply';
  journal.rememberSender(chatId, parent, { sessionId: 'session_fixture', turnId: proposalTurnId('p1') }, now());
  value.native!.begin(message, chatId);
  value.tap(receive, appMessage('ou_other_bot', { parent_id: parent, root_id: parent }));
  value.native!.settle(message, 'eligible');
  await sweep(value);
  expect(delivered[0]).toMatchObject({
    nativeDisposition: 'eligible', native: { delegable: false },
    addressing: { repliesTo: { messageId: parent, author: 'bot', pluginTurn: true } },
  });
  expect(deliver.mock.calls[0]?.[3]).toBeUndefined();
});

it('reports the reason, the sender permission and addressing to an old grant without offering a cc as delegable', async () => {
  const { value, delivered } = runtime();
  const disposition = value.native!.begin(message, chatId)!;
  value.tap(receive, feishuMessage());
  value.native!.decline(message, { reason: 'mentions_other', talk: 'allowed' }, disposition.revision, now() - 1000);
  await sweep(value);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({
    nativeDisposition: 'prohibited', nativeRevision: 0,
    native: { disposition: 'declined', reason: 'mentions_other', delegable: false, talk: 'allowed', revision: 0 },
    addressing: { mentionsBot: false, mentioned: [{ openId: 'ou_other' }] },
  });
});

it('reports a declined message with its reason, the sender permission and addressing facts', async () => {
  const { value, journal, delivered } = runtime(widened);
  journal.rememberSender(chatId, 'om_plugin_reply', { sessionId: 'session_fixture', turnId: proposalTurnId('p1') }, now());
  const disposition = value.native!.begin(message, chatId)!;
  value.tap(receive, feishuMessage({ parent_id: 'om_plugin_reply', root_id: 'om_plugin_reply' }));
  value.native!.decline(message, { reason: 'mentions_other', talk: 'denied' }, disposition.revision, now() - 1000);
  await sweep(value);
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
  await sweep(value);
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
  await sweep(value);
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

it('allows admitted peer apps to propose while blocking self messages and plugin-turn reply loops', () => {
  expect(canPropose(observer, event)).toBe(true);
  expect(canPropose(observer, { ...event, actor: { kind: 'app', appId: app } })).toBe(false);
  expect(canPropose(observer, { ...event, addressing: { mentionsBot: false, mentionsAll: false, mentioned: [],
    repliesTo: { messageId: 'om_reply', author: 'bot', pluginTurn: true } } })).toBe(false);
  // A person answering the same reply still may.
  expect(canPropose(observer, { ...event, actor: { kind: 'user', openId: 'ou_sender' }, addressing: {
    mentionsBot: false, mentionsAll: false, mentioned: [],
    repliesTo: { messageId: 'om_reply', author: 'bot', pluginTurn: true } } })).toBe(true);
});

const startStore = () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-native-start-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ProposalStore(dir, app);
  cleanup.push(() => store.close());
  return store;
};

/** Settle a decline, let the plugin propose a start, and report what the host did. */
async function propose(store: ProposalStore, letter: string /* one hex digit */, grant: EventObserver['grant'],
  facts: { reason: 'not_addressed' | 'mentions_other' | 'sender_not_allowed'; talk: 'allowed' | 'denied' },
  actor: EventV1['actor'] = { kind: 'user', openId: 'ou_sender' }) {
  const id = letter.repeat(64);
  const subject = `${message}_${letter}`;
  const begun = store.beginNative(subject, chatId, now())!;
  store.settleNative(subject, 'eligible', now(), begun.revision, undefined, facts);
  const proposer = { ...observer, grant };
  const input = { ...event, id, actor, subject: { kind: 'message' as const, id: subject }, data: { messageId: subject } };
  store.permit(pluginId, input, now());
  submitProposals(store, pluginId, [{ eventId: id, proposal: { kind: 'start', key: 'start', target: {}, input: 'x' } }], now());
  const canStart = vi.fn(() => true);
  const start = vi.fn(async () => ({ turnId: 't' }));
  await drainProposals(store, { ready: () => true, canStart, start, action: vi.fn() }, () => [proposer], now);
  return { started: start.mock.calls.length === 1, untrusted: (canStart.mock.calls[0] as unknown[] | undefined)?.[1] };
}

it('checks the sender at start, keeping untrusted opt-in strictly for human senders', async () => {
  const store = startStore();
  const bot = { kind: 'app' as const, appId: 'cli_other_bot' };
  // Peer app is admitted with `untrusted: false` even when `turn.start.untrusted` is granted.
  expect(await propose(store, 'b', observer.grant, { reason: 'not_addressed', talk: 'allowed' }, bot))
    .toEqual({ started: true, untrusted: { untrusted: false } });
  expect(await propose(store, 'c', optIn('turn.start.untrusted'), { reason: 'not_addressed', talk: 'allowed' }, bot))
    .toEqual({ started: true, untrusted: { untrusted: false } });
  // A person allowed to talk who addressed nobody: delegable to every grant.
  expect(await propose(store, 'd', observer.grant, { reason: 'not_addressed', talk: 'allowed' }))
    .toEqual({ started: true, untrusted: { untrusted: false } });
});

it('keeps the old delegable set for an old grant and widens it only with the opt-ins', async () => {
  const runtimeFor = async (listener: EventObserver, facts: { reason: 'mentions_other' | 'sender_not_allowed'; talk: 'allowed' | 'denied' }) => {
    const { value, delivered } = runtime(listener);
    const disposition = value.native!.begin(message, chatId)!;
    value.tap(receive, feishuMessage(facts.reason === 'mentions_other' ? {} : { mentions: [] }));
    value.native!.decline(message, facts, disposition.revision, now() - 1000);
    await sweep(value);
    return { legacy: delivered[0]?.nativeDisposition, delegable: delivered[0]?.native?.delegable, reason: delivered[0]?.native?.reason };
  };
  const cc = { reason: 'mentions_other' as const, talk: 'allowed' as const };
  const ccDenied = { reason: 'mentions_other' as const, talk: 'denied' as const };
  const notAllowed = { reason: 'sender_not_allowed' as const, talk: 'denied' as const };
  const legacy = { legacy: 'prohibited', delegable: false };
  const wide = { legacy: 'eligible', delegable: true };
  // The reason is reported either way; only what is delegable differs.
  expect(await runtimeFor(observer, cc)).toEqual({ ...legacy, reason: 'mentions_other' });
  expect(await runtimeFor({ ...observer, grant: optIn('turn.start.mentions_other') }, cc)).toEqual({ ...wide, reason: 'mentions_other' });
  expect(await runtimeFor({ ...observer, grant: optIn('turn.start.untrusted') }, cc)).toEqual({ ...legacy, reason: 'mentions_other' });
  expect(await runtimeFor({ ...observer, grant: optIn('turn.start.mentions_other') }, ccDenied)).toEqual({ ...legacy, reason: 'mentions_other' });
  expect(await runtimeFor(widened, ccDenied)).toEqual({ ...wide, reason: 'mentions_other' });
  expect(await runtimeFor(observer, notAllowed)).toEqual({ ...legacy, reason: 'sender_not_allowed' });
  expect(await runtimeFor({ ...observer, grant: optIn('turn.start.untrusted') }, notAllowed)).toEqual({ ...wide, reason: 'sender_not_allowed' });
});

it('refuses or accepts a start for a cc to match what was delegable', async () => {
  const store = startStore();
  const cc = { reason: 'mentions_other' as const, talk: 'allowed' as const };
  expect((await propose(store, 'e', observer.grant, cc)).started).toBe(false);
  expect((await propose(store, 'f', optIn('turn.start.untrusted'), cc)).started).toBe(false);
  expect((await propose(store, '1', optIn('turn.start.mentions_other'), cc)).started).toBe(true);
  // A cc from a sender without talk permission needs both opt-ins.
  const ccDenied = { reason: 'mentions_other' as const, talk: 'denied' as const };
  expect((await propose(store, '2', optIn('turn.start.mentions_other'), ccDenied)).started).toBe(false);
  expect((await propose(store, '3', widened.grant, ccDenied)).started).toBe(true);
  expect((await propose(store, '4', observer.grant, { reason: 'sender_not_allowed', talk: 'denied' })).started).toBe(false);
  expect((await propose(store, '5', optIn('turn.start.untrusted'), { reason: 'sender_not_allowed', talk: 'denied' })).started).toBe(true);
});
