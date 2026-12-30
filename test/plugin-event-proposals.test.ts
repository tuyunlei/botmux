import './helpers/require-fenced-data-dir.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { ProposalStore } from '../src/core/plugins/events/proposal-store.js';
import { canPropose, drainProposals, reactionProposalTarget, submitProposals, supportsReactionAppend, verifiedProposalCaller, type ProposalHost } from '../src/core/plugins/events/proposals.js';
import type { EventV1 } from '../src/core/plugins/events/contract.js';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { REACTION_CREATED, REACTION_DELETED } from '../src/core/plugins/events/feishu.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import { buildHostEvent } from '../src/core/plugins/events/host-events.js';
import { createEventObserverRuntime } from '../src/core/plugins/events/runtime.js';
import { ProposalInputFilteredError, proposalTurnId } from '../src/core/plugins/events/proposal-contract.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { sweep } from './helpers/plugin-events.js';

const app = 'cli_fixture';
const chatId = 'oc_fixture';
const message = 'om_fixture';
const type = 'im.message.receive_v1';
const pluginId = 'fixture-observer';
const now = () => 1795555000000;
const event: EventV1 = {
  schemaVersion: 1, id: 'a'.repeat(64), seq: 1, source: { kind: 'feishu', appId: app },
  scope: { kind: 'chat', id: chatId }, providerType: type, kind: 'message.received',
  partition: chatId, receivedAt: now(), provenance: 'live',
  actor: { kind: 'user', openId: 'ou_fixture' }, subject: { kind: 'message', id: message },
  nativeDisposition: 'eligible', nativeRevision: 0, data: { messageId: message },
};
it.each([event, { ...event, kind: 'reaction.created', providerType: REACTION_CREATED }])(
  'binds a trusted proposal to the allowed provider actor for $kind', input => {
    const actor = { kind: 'user' as const, openId: 'ou_requester', unionId: 'on_requester' };
    const current = { ...input, actor };
    const permitted = vi.fn(() => true);
    expect(verifiedProposalCaller(current, app, true, permitted)).toEqual({
      senderType: 'user', requestLarkAppId: app, requestUserOpenId: actor.openId,
      requestUserUnionId: actor.unionId,
    });
    expect(permitted).toHaveBeenCalledWith(chatId, actor.openId, actor.unionId);
    expect(verifiedProposalCaller(current, app, true, () => false)).toBeUndefined();
    expect(verifiedProposalCaller(current, app, false, permitted)).toBeUndefined();
    expect(verifiedProposalCaller(current, 'cli_other', true, permitted)).toBeUndefined();
    expect(verifiedProposalCaller({ ...current, source: { kind: 'host', appId: app } }, app, true, permitted)).toBeUndefined();
  },
);

const proposer: EventObserver = {
  pluginId, types: new Set([type]), proposeTypes: new Set([type]),
  grant: [{ events: [type], scope: { chats: [chatId] }, capabilities: ['observe', 'turn.start', 'reaction.add'] }],
};
const start = { eventId: event.id, proposal: { kind: 'start', key: 'start', target: {}, input: 'test message' } };
function host() {
  return {
    ready: () => true, canStart: () => true, hasReactionTarget: vi.fn<NonNullable<ProposalHost['hasReactionTarget']>>(() => true),
    start: vi.fn<ProposalHost['start']>(async () => ({ turnId: 'trg_fixture', sessionId: 'session_fixture' })),
    action: vi.fn<ProposalHost['action']>(async () => ({ reactionId: 'reaction_fixture' })),
  } satisfies ProposalHost;
}

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-proposal-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const reopen = () => new ProposalStore(dir, app);
  let store = reopen();
  cleanup.push(() => store.close());
  store.beginNative(message, chatId, now());
  store.settleNative(message, 'eligible', now(), 0, now());
  store.permit(pluginId, event, now());
  return { store, dir, restart() {
    store.close();
    store = reopen();
    store.recover();
    return store;
  } };
}

it('denies an older proposal while native edit routing is pending or claimed', async () => {
  const { store } = fixture();
  const adapter = host();
  const [{ id }] = submitProposals(store, pluginId, [start], now());
  const revision = store.beginNative(message, chatId, now())?.revision;
  expect(revision).toBe(1);
  // The original receive completes late as eligible. It cannot reopen the slot.
  store.settleNative(message, 'eligible', now(), 0, now());
  expect(store.native(message)?.state).toBe('pending');
  expect(store.beginEffect(id, { message, chat: chatId, revision: revision! })).toBe(false);
  await drainProposals(store, adapter, () => [proposer], now);
  expect(store.claimNative(message, now())).toBe(true);
  expect(submitProposals(store, pluginId, [start], now())[0]?.state).toBe('denied');
  expect(store.native(message)?.state).toBe('claimed');
  expect(adapter.start).not.toHaveBeenCalled();
});

it('reserves one start before async dispatch and survives late native edits and replay', async () => {
  const { store, restart } = fixture();
  const adapter = host();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  adapter.start.mockImplementationOnce(async () => {
    expect(store.native(message)?.state).toBe('delegated');
    store.beginNative(message, chatId, now());
    expect(store.claimNative(message, now())).toBe(false);
    await blocked;
    return { turnId: 'trg_fixture' };
  });
  const [{ id }] = submitProposals(store, pluginId, [start], now());
  submitProposals(store, pluginId, [{ ...start, proposal: { ...start.proposal, key: 'second' } }], now());
  const draining = drainProposals(store, adapter, () => [proposer], now);
  expect(store.native(message)?.state).toBe('delegated');
  release();
  await draining;
  const reopened = restart();
  expect(submitProposals(reopened, pluginId, [start], now())[0]).toMatchObject({ id, state: 'accepted' });
  expect(submitProposals(reopened, pluginId, [{ ...start, proposal: { ...start.proposal, input: 'altered' } }],
    now())[0]).toMatchObject({ id, state: 'conflict' });
  expect(reopened.native(message)?.state).toBe('delegated');
  expect(adapter.start).toHaveBeenCalledOnce();
});

it('restarts queued work and preserves an ambiguous provider result without repeating a write', async () => {
  const fixtureStore = fixture();
  const command = { eventId: event.id, proposal: { kind: 'action', type: 'reaction.add', key: 'reaction',
    target: { messageId: message }, args: { emoji: 'OK' } } };
  submitProposals(fixtureStore.store, pluginId, [start], now());
  const [{ id }] = submitProposals(fixtureStore.store, pluginId, [command], now());
  expect(fixtureStore.store.beginEffect(id)).toBe(true);
  const reopened = fixtureStore.restart();
  const adapter = host();
  await drainProposals(reopened, adapter, () => [proposer], now);
  expect(adapter.start).toHaveBeenCalledOnce();
  expect(adapter.action).not.toHaveBeenCalled();
  expect(submitProposals(reopened, pluginId, [command], now())[0]?.state).toBe('unknown');
});

it('requires both declarations and live chat grants with one start proposer', async () => {
  const { store } = fixture();
  const adapter = host();
  expect(canPropose(proposer, { ...event, provenance: 'recovered' })).toBe(false);
  expect(canPropose(proposer, { ...event, correlation: { proposalId: 'own' } })).toBe(false);
  expect(canPropose({ ...proposer, proposeTypes: undefined }, event)).toBe(false);
  expect(canPropose(proposer, { ...event, scope: { kind: 'unresolved' } })).toBe(false);
  expect(submitProposals(store, 'different', [start], now())[0]?.state).toBe('denied');
  submitProposals(store, pluginId, [start], now());
  await drainProposals(store, adapter, () => [proposer, { ...proposer, pluginId: 'second' }], now);
  expect(submitProposals(store, pluginId, [start], now())[0]?.state).toBe('denied');
  expect(adapter.start).not.toHaveBeenCalled();
});

const reactionObserver = {
  ...proposer, types: new Set([type, REACTION_CREATED, REACTION_DELETED]), proposeTypes: new Set([type, REACTION_CREATED]),
  grant: [
    { events: [type, REACTION_CREATED, REACTION_DELETED], scope: { chats: [chatId] }, capabilities: ['observe' as const] },
    { events: [type], scope: { chats: [chatId] }, capabilities: ['turn.start' as const] },
    // Reaction starts are their own rule: observing reactions grants nothing more.
    { events: [REACTION_CREATED], scope: { chats: [chatId] }, capabilities: ['turn.start' as const] },
  ],
};

const reactionAppendObserver: EventObserver = { ...reactionObserver, grant: [...reactionObserver.grant,
  { events: [REACTION_CREATED], scope: { chats: [chatId] }, capabilities: ['turn.append'] }] };

it('requires an empty location target and admits one wake per reaction event', async () => {
  const { store } = fixture();
  const adapter = host();
  const journal = new EventJournal(':memory:');
  cleanup.push(() => journal.close());
  const observer = reactionObserver;
  const observeOnly = { ...observer, grant: observer.grant.slice(0, 2) };
  const add: EventV1 = {
    ...event, id: 'b'.repeat(64), providerType: REACTION_CREATED, kind: 'reaction.created',
    occurredAt: now(), reactionTargetMode: 'location', reactionStartEligible: true,
    correlation: { sessionId: 'sending_session' }, data: { messageId: message, emoji: 'OK' },
  };
  expect(canPropose(proposer, add)).toBe(false);
  expect(canPropose(observeOnly, add)).toBe(false);
  expect(canPropose(observer, {...add, scope: { kind: 'chat', id: 'oc_other' }})).toBe(false);
  expect(canPropose(observer, {...add, actor: { kind: 'app', appId: app }})).toBe(false);
  expect(canPropose(observer, add)).toBe(true);
  expect(canPropose(observer, { ...add, reactionTargetMode: undefined })).toBe(false);
  const submit = (input: EventV1, target: { sessionId?: string; rootMessageId?: string } = {}) => {
    store.permit(pluginId, input, now());
    journal.append(input, []);
    return submitProposals(store,pluginId,[{...start,eventId:input.id, proposal:{
      ...start.proposal,target,
    }}],now())[0]!;
  };
  submit(add);
  journal.append({...add, id:'c'.repeat(64), providerType:REACTION_DELETED, kind:'reaction.deleted', occurredAt:now()+1}, []);
  const later = {...add,id:'d'.repeat(64), occurredAt:now()+2};
  submit(later, { sessionId: 'sending_session' });
  submit({ ...later, id: '1'.repeat(64) }, { rootMessageId: 'om_redirect' });
  const legacy = { ...later, id: '2'.repeat(64), reactionTargetMode: undefined };
  const legacyTarget = { sessionId: 'sending_session' };
  expect(submit(legacy, legacyTarget).state).toBe('queued');
  const run = () => drainProposals(store,adapter,() => [observer],now,item => journal.reactionActive(item));
  journal.rememberLocation('', message, { chatId }, now());
  const stale = { ...later, id: '3'.repeat(64), occurredAt: now() + 3 };
  expect(submit(stale).state).toBe('queued');
  // The message became a topic opener while the Router judged the main-line permit.
  const topic = { chatId, threadId: 'omt_new', target: { rootId: message } };
  journal.rememberLocation('', message, topic, now() + 4);
  await run();
  expect(submit(stale).state).toBe('denied');
  expect(submit(legacy, legacyTarget).state).toBe('denied');
  expect(adapter.start).not.toHaveBeenCalled();
  const eligible: EventV1 = {
    ...later, id: 'e'.repeat(64), occurredAt: now() + 5, scope: { ...event.scope, threadId: topic.threadId },
    data: { messageId: message, emoji: 'OK', target: { rootId: message } },
  };
  submit(eligible);
  await run();
  expect(adapter.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({target:{}}),
    eligible, expect.any(String), pluginId, { quiet: false, trusted: false }, expect.any(Function));
  const replay = { ...start, eventId: eligible.id, proposal: { ...start.proposal, key: 'changed-key' } };
  expect(submit(eligible).state).toBe('accepted');
  submitProposals(store, pluginId, [replay], now());
  const done = { ...eligible, id: 'f'.repeat(64), occurredAt: now() + 6,
    data: { messageId: message, emoji: 'DONE', target: { rootId: message } } };
  submit(done);
  await run();
  expect(submitProposals(store, pluginId, [replay], now())[0]?.state).toBe('denied');
  expect(submit(done).state).toBe('accepted');
  expect(adapter.start.mock.calls.map(([, e]) => e.id)).toEqual([eligible.id, done.id]);
  expect(store.native(message)?.state).toBe('eligible');
});

const reaction = (id: string, emoji = 'OK'): EventV1 => ({
  ...event, id, kind: 'reaction.created', providerType: REACTION_CREATED, occurredAt: now(),
  reactionTargetMode: 'location', reactionStartEligible: true, data: { messageId: message, emoji, reactionId: id },
});

function beginClick(store: ProposalStore, click: EventV1, key: string) {
  store.permit(pluginId, click, now());
  const command = { eventId: click.id, proposal: { ...start.proposal, key } };
  const { id } = submitProposals(store, pluginId, [command], now())[0]!;
  const source = { chat: chatId, reactionEventId: click.id };
  return { claimed: store.beginEffect(id, source), id, source };
}

// Execute the baseline's positional inserts and state transitions through a
// real connection that stays open across the upgrade and can resume writing.
function legacyReactions() {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-legacy-reaction-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'plugin-proposals'));
  const file = join(dir, 'plugin-proposals', createHash('sha256').update(app).digest('hex') + '.sqlite');
  const db = openDatabaseSyncOrThrow(file);
  cleanup.push(() => db.close());
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE effects (id TEXT PRIMARY KEY, plugin TEXT, submission TEXT, event TEXT, state TEXT, details TEXT, created INTEGER);
    CREATE TABLE reaction_starts (chat TEXT, message TEXT, created INTEGER, PRIMARY KEY(chat,message));
  `);
  const claim = db.prepare('INSERT OR IGNORE INTO reaction_starts VALUES (?,?,?)');
  function legacyStart(click: EventV1, key: string, outcome = 'accepted') {
    const command = { eventId: click.id, proposal: { ...start.proposal, key } };
    const id = createHash('sha256').update(JSON.stringify([pluginId, click.id, key])).digest('hex');
    db.exec('BEGIN IMMEDIATE');
    db.prepare("INSERT INTO effects VALUES (?,?,?,?,'queued',NULL,?)")
      .run(id, pluginId, JSON.stringify(command), JSON.stringify(click), now());
    const claimed = !!claim.run(chatId, message, now()).changes;
    if (claimed) db.prepare("UPDATE effects SET state='running' WHERE id=?").run(id);
    db.prepare('UPDATE effects SET state=? WHERE id=?').run(claimed ? outcome : 'denied', id);
    db.exec('COMMIT');
    return claimed;
  }
  return { dir, legacyStart };
}

it.each(['accepted', 'running', 'in_flight', 'unknown'])('migrates the %s attempt without locking its denied batch sibling', state => {
  const { dir, legacyStart } = legacyReactions();
  const ok = reaction('b'.repeat(64));
  const done = reaction('c'.repeat(64), 'DONE');
  expect(legacyStart(ok, 'ok', state)).toBe(true);
  expect(legacyStart(done, 'done')).toBe(false);
  const store = new ProposalStore(dir, app);
  try {
    store.recover();
    expect(beginClick(store, ok, 'rekeyed').claimed).toBe(false);
    const next = beginClick(store, done, 'retry');
    expect(next.claimed).toBe(true);
    expect(store.requeue(next.id, next.source)).toBe(true);
    expect(store.beginEffect(next.id, next.source)).toBe(true);
  } finally { store.close(); }
  expect(legacyStart(ok, 'rollback')).toBe(false);
});

it('protects uncertain old and new clicks across overlapping connections and rollback', () => {
  const { dir, legacyStart } = legacyReactions();
  const ok = reaction('b'.repeat(64));
  const done = reaction('c'.repeat(64), 'DONE');
  const store = new ProposalStore(dir, app);
  try {
    expect(legacyStart(ok, 'old', 'unknown')).toBe(true);
    expect(beginClick(store, ok, 'new').claimed).toBe(false);
    const next = beginClick(store, done, 'new');
    expect(next.claimed).toBe(true);
    expect(store.requeue(next.id, next.source)).toBe(true);
    expect(legacyStart(ok, 'overlap')).toBe(false);
    expect(store.beginEffect(next.id, next.source)).toBe(true);
  } finally { store.close(); }
  const restored = new ProposalStore(dir, app);
  try {
    restored.recover();
    expect(beginClick(restored, done, 'unconfirmed').claimed).toBe(false);
  } finally { restored.close(); }
  expect(legacyStart(done, 'rollback')).toBe(false);
});

it('makes a new unconfirmed start visible to an already open older writer and to rollback', () => {
  const { dir, legacyStart } = legacyReactions();
  const ok = reaction('b'.repeat(64));
  const store = new ProposalStore(dir, app);
  try {
    const attempt = beginClick(store, ok, 'new');
    expect(attempt.claimed).toBe(true);
    expect(legacyStart(ok, 'overlap')).toBe(false);
    store.finish(attempt.id, 'unknown');
  } finally { store.close(); }
  expect(legacyStart(ok, 'rollback')).toBe(false);
});

it('retains ambiguous legacy locks when the batch has no positive attempt evidence', () => {
  const { dir, legacyStart } = legacyReactions();
  const ok = reaction('b'.repeat(64));
  expect(legacyStart(ok, 'denied', 'denied')).toBe(true);
  const store = new ProposalStore(dir, app);
  try { expect(beginClick(store, ok, 'replay').claimed).toBe(false); }
  finally { store.close(); }
});

it.each(['ADB', 'ABD', 'DAB', 'DBA', 'BAD', 'BDA'])('resolves same-ms clicks independently of arrival order %s', order => {
  const journal = new EventJournal(':memory:');
  cleanup.push(() => journal.close());
  const create = (id: string): EventV1 => ({ ...event, id, kind: 'reaction.created', providerType: REACTION_CREATED,
    occurredAt: now(), data: { messageId: message, emoji: 'OK', reactionId: id } });
  const a = create('A');
  const b = create('B');
  const remove = { ...a, id: 'D', kind: 'reaction.deleted', providerType: REACTION_DELETED };
  for (const id of order) journal.append(id === 'A' ? a : id === 'B' ? b : remove, []);
  expect(journal.reactionActive(a)).toBe(false);
  expect(journal.reactionActive(b)).toBe(true);
});

it('matches a removal by target, person, emoji and available reaction id even within one millisecond', () => {
  const journal = new EventJournal(':memory:');
  cleanup.push(() => journal.close());
  const add: EventV1 = { ...event, kind: 'reaction.created', providerType: REACTION_CREATED, occurredAt: now(),
    data: { messageId: message, emoji: 'OK', reactionId: 'A' } };
  journal.append(add, []);
  const remove = { ...add, kind: 'reaction.deleted', providerType: REACTION_DELETED };
  journal.append({ ...remove, id: 'other-user', actor: { kind: 'user', openId: 'ou_other' },
    data: { messageId: message, emoji: 'OK' } }, []);
  journal.append({ ...remove, id: 'other-emoji', data: { messageId: message, emoji: 'DONE' } }, []);
  expect(journal.reactionActive(add)).toBe(true);
  journal.append({ ...remove, id: 'remove-A' }, []);
  expect(journal.reactionActive(add)).toBe(false);
  const again = { ...add, id: 'again', data: { messageId: message, emoji: 'OK', reactionId: 'B' } };
  journal.append(again, []);
  journal.append({ ...remove, id: 'late-A', occurredAt: now() + 2 }, []);
  expect(journal.reactionActive(again)).toBe(true);
  journal.append({ ...remove, id: 'unknown', data: { messageId: message, emoji: 'OK' } }, []);
  expect(journal.reactionActive(again)).toBe(false);
});

it.each([
  ['claimed', 'started'], ['claimed', 'lost'], ['grant-removed', 'started'], ['revoked', 'started'], ['check-failed', 'started'],
])("does not settle another connection's running click from a stale queue (%s, %s)", async (race, receipt) => {
  const { store, dir } = fixture();
  const other = new ProposalStore(dir, app);
  cleanup.push(() => other.close());
  const first = reaction('b'.repeat(64));
  const second = { ...reaction('c'.repeat(64)), data: { messageId: 'om_second', emoji: 'OK', reactionId: 'second' } };
  const commands = [first, second].map(click => {
    store.permit(pluginId, click, now());
    return { ...start, eventId: click.id };
  });
  const query = () => submitProposals(store, pluginId, commands, now())[1]!;
  const { id } = query();
  const identity = { sessionId: 'other-session', hostTurnId: proposalTurnId(id), workerGeneration: '7', dispatchAttempt: '2' };
  const a = host();
  const b = host();
  const firstGate = Promise.withResolvers<void>();
  const secondGate = Promise.withResolvers<void>();
  a.start.mockImplementationOnce(async () => {
    await firstGate.promise;
    return { sessionId: 'first' };
  });
  b.start.mockImplementationOnce(async (_proposal, _event, claimed) => {
    other.recordExpectedExecution(claimed, { self: { ...identity, turnId: identity.hostTurnId } });
    await secondGate.promise;
    if (receipt === 'lost') throw new Error('ack lost');
    other.confirmDelivery(claimed, 'started', identity);
    return { sessionId: identity.sessionId, turnId: identity.hostTurnId };
  });
  let resumed = false;
  const stale = drainProposals(store, a, () => resumed && race === 'grant-removed' ? [] : [reactionObserver], now, () => {
    if (resumed && race === 'check-failed') throw new Error('journal unavailable');
    return !resumed || race !== 'revoked';
  });
  const owner = drainProposals(other, b, () => [reactionObserver], now, () => true);
  resumed = true;
  firstGate.resolve();
  await stale;
  const during = query().state;
  secondGate.resolve();
  await owner;
  expect(a.start.mock.calls.map(([, event]) => event.id)).toEqual([first.id]);
  expect(b.start.mock.calls.map(([, event]) => event.id)).toEqual([second.id]);
  expect(during).toBe('running');
  expect(query()).toMatchObject(receipt === 'lost' ? { state: 'unknown' }
    : { state: 'accepted', details: { delivery: 'started', ...identity } });
});

it.each(['recalled', 'reaction_revoked', 'append_revoked'] as const)('reports %s consistently before any write', async scenario => {
  const append = scenario === 'append_revoked';
  const reason = append ? 'reaction_revoked' : scenario;
  for (const timing of ['queued', 'returned', 'thrown', 'switch']) {
    const { store, restart } = fixture();
    const journal = new EventJournal(':memory:');
    cleanup.push(() => journal.close());
    const input = reason === 'recalled' ? event : reaction('d'.repeat(64));
    journal.append(input, []);
    store.permit(pluginId, input, now());
    const command = { ...start, eventId: input.id, proposal: append ? { ...start.proposal, delivery: 'append' } : start.proposal };
    submitProposals(store, pluginId, [command], now());
    const revoke = () => reason === 'recalled' ? store.recall(message, chatId, now())
      : journal.append({ ...input, id: 'e'.repeat(64), providerType: REACTION_DELETED, kind: 'reaction.deleted' }, []);
    const adapter = host();
    let writes = 0;
    if (timing === 'queued') revoke();
    adapter.start.mockImplementationOnce(async (_proposal, _event, _id, _plugin, _options, authorized) => {
      revoke();
      if (timing === 'switch') throw new Error('event_proposal_execution_changed');
      if (!authorized()) {
        if (timing === 'thrown') throw new Error('event_proposal_grant_revoked');
        return;
      }
      writes++;
      return { sessionId: 's' };
    });
    await drainProposals(store, adapter, () => [append ? reactionAppendObserver : reactionObserver], now, item => journal.reactionActive(item));
    expect(adapter.start, timing).toHaveBeenCalledTimes(timing === 'queued' ? 0 : 1);
    expect(writes, timing).toBe(0);
    expect(submitProposals(restart(), pluginId, [command], now())[0], timing)
      .toMatchObject({ state: 'denied', details: { reason } });
  }
});

it.each([true, false])('keeps delivery evidence across an ACK failure and late recall (confirmed=%s)', async confirmed => {
  const { store, restart } = fixture();
  const adapter = host();
  submitProposals(store, pluginId, [start], now());
  adapter.start.mockImplementationOnce(async (_proposal, _event, id, _plugin, _options, authorized) => {
    if (!authorized()) return;
    const hostTurnId = proposalTurnId(id);
    store.recordExpectedExecution(id, { self: { sessionId: 's', turnId: hostTurnId, workerGeneration: '2' } });
    if (confirmed) store.confirmDelivery(id, 'started', { sessionId: 's', workerGeneration: '2', hostTurnId });
    store.recall(message, chatId, now());
    throw new Error('transport lost');
  });
  await drainProposals(store, adapter, () => [proposer], now);
  expect(submitProposals(restart(), pluginId, [start], now())[0]).toMatchObject(confirmed
    ? { state: 'accepted', details: { delivery: 'started' } } : { state: 'unknown' });
});

it.each(['recalled', 'filtered_empty'] as const)('returns %s to the proposer after a preflight refusal', async reason => {
  const { store, restart } = fixture();
  const adapter = host();
  adapter.start.mockRejectedValueOnce(new ProposalInputFilteredError(reason));
  submitProposals(store, pluginId, [start], now());
  await drainProposals(store, adapter, () => [proposer], now);
  const receipt = submitProposals(restart(), pluginId, [start], now())[0];
  expect(receipt).toMatchObject({ state: 'denied', details: { reason } });
  expect(receipt?.details?.delivery).toBeUndefined();
});

it.each(['running', 'accepted'] as const)('settles an unwritten %s proposal once and fences late starts', state => {
  const { store } = fixture();
  const submit = () => submitProposals(store, pluginId, [start], now())[0]!;
  const { id } = submit();
  const identity = { sessionId: 's', workerGeneration: '2', hostTurnId: proposalTurnId(id) };
  store.beginEffect(id);
  store.recordExpectedExecution(id, { self: { sessionId: 's', workerGeneration: '2', turnId: identity.hostTurnId } });
  if (state === 'accepted') store.finish(id, 'accepted', { sessionId: 's', turnId: identity.hostTurnId });
  store.rejectDelivery(id, 'recalled', { ...identity, workerGeneration: '1' });
  expect(submit().state).toBe(state);
  store.rejectDelivery(id, 'filtered_empty', identity);
  store.finish(id, 'accepted', { sessionId: 's', turnId: identity.hostTurnId });
  store.confirmDelivery(id, 'started', identity);
  expect(submit()).toMatchObject({ state: 'denied', details: { reason: 'filtered_empty' } });
  expect(submit().details?.delivery).toBeUndefined();
});

it('keeps confirmed starts when cancellation races the queue acknowledgement', () => {
  const { store } = fixture();
  const submit = () => submitProposals(store, pluginId, [start], now())[0]!;
  const { id } = submit();
  const identity = { sessionId: 's', workerGeneration: '2', hostTurnId: proposalTurnId(id) };
  store.beginEffect(id);
  store.recordExpectedExecution(id, { self: { sessionId: 's', workerGeneration: '2', turnId: identity.hostTurnId } });
  store.confirmDelivery(id, 'started', identity);
  store.rejectDelivery(id, 'recalled', identity);
  store.finish(id, 'accepted', { sessionId: 's', turnId: identity.hostTurnId });
  store.rejectDelivery(id, 'recalled', identity);
  expect(submit()).toMatchObject({ state: 'accepted', details: { delivery: 'started' } });
});

it('chooses the session at the reacted location and preserves the topic on main fallback', () => {
  const root = 'om_topic_b';
  const session = (id: string, scope: 'chat' | 'thread', chat = chatId, appId = app) => ({
    scope, chatId: chat, larkAppId: appId, session: { sessionId: id, status: 'active' },
  }) as DaemonSession;
  const main = session('main', 'chat');
  const topic = session('topic_b', 'thread');
  const sender = session('sender_a', 'thread');
  const active = new Map([
    [sessionKey(chatId, app), main], [sessionKey(root, app), topic], [sessionKey('om_topic_a', app), sender],
  ]);
  const reacted: EventV1 = {
    ...event, reactionTargetMode: 'location', scope: { kind: 'chat', id: chatId, threadId: 'omt_topic_b' },
    data: { messageId: message, target: { rootId: root } },
  };
  expect(reactionProposalTarget(reacted, app, active)).toEqual({ session: topic, delegatedMessage: { messageId: message, replyRootId: root, quoteOnly: false } });
  expect(reactionProposalTarget({ ...reacted, correlation: { sessionId: 'sender_a' } }, app, active)?.session).toBe(topic);
  expect(reactionProposalTarget({ ...reacted, scope: event.scope }, app, active))
    .toEqual({ session: main, delegatedMessage: { messageId: message, replyRootId: message, quoteOnly: true } });
  active.set(sessionKey(root, app), session('wrong_chat', 'thread', 'oc_elsewhere'));
  active.set(sessionKey(root, 'cli_other'), session('wrong_bot', 'thread', chatId, 'cli_other'));
  expect(reactionProposalTarget(reacted, app, active)).toEqual({ session: main, delegatedMessage: { messageId: message, replyRootId: root, quoteOnly: false } });
  active.delete(sessionKey(chatId, app));
  expect(reactionProposalTarget(reacted, app, active)).toBeUndefined();
});

it('permits human reactions at a verified location and observes bot reactions without a permit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-reaction-eligibility-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const journal = new EventJournal(':memory:');
  const adapter = host();
  const observer: EventObserver = {
    ...proposer,
    types: new Set([REACTION_CREATED, REACTION_DELETED]),
    proposeTypes: new Set([REACTION_CREATED]),
    grant: [
      { events: [REACTION_CREATED, REACTION_DELETED], scope: { chats: [chatId] }, capabilities: ['observe'] },
      { events: [REACTION_CREATED], scope: { chats: [chatId] }, capabilities: ['turn.start'] },
    ],
  };
  const proposalId = 'f'.repeat(64);
  const sender = { sessionId: 'session_fixture', turnId: proposalTurnId(proposalId) };
  journal.rememberSender(chatId, message, sender, now());
  journal.rememberLocation('', message, { chatId, target: { author: { kind: 'app', appId: app } } }, now());
  const delivered: { event: EventV1; propose?: boolean }[] = [];
  const runtime = createEventObserverRuntime({
    appId: app, observers: () => [observer], openJournal: () => journal, report: vi.fn(), now,
    readMessageLocation: async id => journal.locate('', id),
    proposals: { dataDir: dir, host: adapter },
    exchange: vi.fn(async () => []),
    deliver: vi.fn(async (_plugin, projected, _signal, propose) => {
      delivered.push({ event: projected, propose });
      if (propose) return [{ ...start, eventId: projected.id }];
    }),
  });
  try {
    const reaction = { message_id: message, action_time: now(), reaction_type: { emoji_type: 'OK' } };
    for (const appId of [app, 'cli_peer']) {
      runtime.tap(REACTION_CREATED, {
        header: {}, event: { ...reaction, operator_type: 'app', app_id: appId },
      }, { stableId: appId });
    }
    const human = { ...reaction, operator_type: 'user', user_id: { open_id: 'ou_fixture' } };
    runtime.tap(REACTION_CREATED, human, { stableId: 'human' });
    runtime.tap(REACTION_DELETED, { ...human, action_time: now() - 1 }, { stableId: 'older-removal' });
    const into = 'om_into_topic';
    const root = 'om_destination';
    journal.rememberLocation('', into, {
      chatId, threadId: 'omt_destination', target: { rootId: root, author: { kind: 'app', appId: app } },
    }, now());
    runtime.tap(REACTION_CREATED, { ...human, message_id: into }, { stableId: 'into-confirmation' });
    const humanPost = 'om_human';
    journal.rememberLocation('', humanPost, { chatId, target: { author: { kind: 'user', openId: 'ou_author' } } }, now());
    runtime.tap(REACTION_CREATED, { ...human, message_id: humanPost }, { stableId: 'human-main' });
    adapter.hasReactionTarget.mockImplementation(event => (event.data as { messageId: string }).messageId !== 'om_no_session');
    const lonely = 'om_no_session';
    journal.rememberLocation('', lonely, { chatId, target: { author: { kind: 'user', openId: 'ou_author' } } }, now());
    runtime.tap(REACTION_CREATED, { ...human, message_id: lonely }, { stableId: 'no-session' });
    for (let i = 0; i < 9; i++) await sweep(runtime);

    expect(delivered).toHaveLength(7);
    for (const delivery of delivered) expect(delivery.event.reactionTargetMode).toBe('location');
    const appVotes = delivered.filter(({ event }) => event.actor?.kind === 'app');
    expect(appVotes.map(({ event, propose }) => [event.reactionStartEligible, !!propose]))
      .toEqual([[false, false], [false, false]]);
    const fixtureVotes = delivered.filter(({ event }) => event.subject?.id === message);
    for (const delivery of fixtureVotes) expect(delivery.event.correlation).toEqual({ ...sender, proposalId });
    expect(fixtureVotes.find(({ event }) => event.kind === 'reaction.deleted')?.propose).toBeFalsy();
    const intoVote = delivered.find(({ event }) => event.subject?.id === into)?.event;
    expect(intoVote).toMatchObject({
      scope: { id: chatId, threadId: 'omt_destination' }, data: { messageId: into, target: { rootId: root } },
      reactionStartEligible: true,
    });
    expect(intoVote?.correlation).toBeUndefined();
    expect(delivered.find(({ event }) => event.subject?.id === lonely)?.event.reactionStartEligible).toBe(false);
    expect(adapter.start.mock.calls.map(([intent, event]) => [intent.target, event.subject?.id]))
      .toEqual(expect.arrayContaining([[{}, message], [{}, into], [{}, humanPost]]));
    expect(adapter.start).toHaveBeenCalledTimes(3);
  } finally {
    await runtime.close();
  }
});

function splitReactionObservers() {
  const observer: EventObserver = {
    pluginId: 'observe-only', types: new Set([REACTION_CREATED]),
    grant: [{ events: [REACTION_CREATED], scope: { chats: [chatId] }, capabilities: ['observe'] }],
  };
  const wake: EventObserver = {
    ...observer, pluginId, types: new Set([REACTION_CREATED, REACTION_DELETED]),
    proposeTypes: new Set([REACTION_CREATED]),
    grant: [
      { events: [REACTION_CREATED, REACTION_DELETED], scope: { chats: [chatId] }, capabilities: ['observe'] },
      { events: [REACTION_CREATED], scope: { chats: [chatId] }, capabilities: ['turn.start'] },
    ],
  };
  return { observer, wake };
}

it.each([
  { indexedAuthor: true, receiptThread: undefined },
  { indexedAuthor: false, receiptThread: undefined },
  { indexedAuthor: false, receiptThread: 'omt_new' },
])('delivers an indexed reaction before verifying wake location (%j)', async ({ indexedAuthor, receiptThread }) => {
  const { dir } = fixture();
  const journal = new EventJournal(':memory:');
  const adapter = host();
  const { observer, wake } = splitReactionObservers();
  const author = { kind: 'user' as const, openId: 'ou_author' };
  const location = { chatId, target: { author } };
  if (receiptThread) {
    journal.index(buildHostEvent({
      op: 'delivery', appId: app, operation: 'send', messageId: message, chatId, threadId: receiptThread,
    }, () => undefined));
    expect(journal.locate('', message)).toMatchObject({ chatId, threadId: receiptThread, target: undefined });
  } else {
    journal.rememberLocation('', message, indexedAuthor ? location : { chatId }, now());
  }
  const newer = { ...location, threadId: 'omt_new', target: { author, rootId: message } };
  let resolveRead!: (value: typeof newer) => void;
  const held = new Promise<typeof newer>(resolve => { resolveRead = resolve; });
  const read = vi.fn(() => held);
  const deliver = vi.fn(async (_plugin: string, _event: EventV1, _signal: AbortSignal, _propose?: boolean) => {});
  const runtime = createEventObserverRuntime({
    appId: app, observers: () => [wake, observer], openJournal: () => journal, report: vi.fn(), now,
    readMessageLocation: read, deliver, proposals: { dataDir: dir, host: adapter }, exchange: vi.fn(async () => []),
  });
  const tap = (id = message) => runtime.tap(REACTION_CREATED, {
    message_id: id, action_time: now(), reaction_type: { emoji_type: 'OK' },
    operator_type: 'user', user_id: { open_id: 'ou_fixture' },
  }, { stableId: id });
  try {
    tap();
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(deliver.mock.calls[0]?.[0]).toBe(observer.pluginId);
    });
    const early = deliver.mock.calls[0]![1];
    expect(early.reactionStartEligible).toBe(false);
    expect(early.reactionRefreshRecipients).toBeUndefined();
    if (receiptThread) expect(early.scope).toMatchObject({ id: chatId, threadId: receiptThread });
    const next = 'om_ready';
    journal.rememberLocation('', next, { ...location, threadId: 'omt_ready' }, now());
    tap(next);
    await vi.waitFor(() => expect(deliver.mock.calls.some(([recipient, vote, , propose]) =>
      recipient === wake.pluginId && vote.subject?.id === next && propose)).toBe(true));
    resolveRead(newer);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(4));
    const [recipient, verified, , propose] = deliver.mock.calls[3]!;
    expect(recipient).toBe(wake.pluginId);
    expect(verified).toMatchObject({ id: early.id, scope: { threadId: newer.threadId },
      reactionStartEligible: true });
    expect(verified.seq).toBeGreaterThan(early.seq);
    expect(propose).toBe(true);
    expect(verified.reactionRefreshRecipients).toBeUndefined();
    tap();
    await sweep(runtime);
    expect(read).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(4);
    expect(deliver.mock.calls.filter(([, vote]) => vote.subject?.id === message)
      .map(([recipient, , , propose]) => [recipient, !!propose]))
      .toEqual([[observer.pluginId, false], [wake.pluginId, true]]);
  } finally {
    resolveRead?.(newer);
    await runtime.close();
  }
});

it('checks wake location at ingress even while an older plugin delivery is pending', async () => {
  const { dir } = fixture();
  const journal = new EventJournal(':memory:');
  const adapter = host();
  const { observer, wake } = splitReactionObservers();
  const author = { kind: 'user' as const, openId: 'ou_author' };
  const earlier = 'om_earlier';
  journal.rememberLocation('', earlier, { chatId, threadId: 'omt_earlier', target: { author } }, now());
  journal.rememberLocation('', message, { chatId, target: { author } }, now());
  const location = { chatId, threadId: 'omt_new', target: { author } };
  let online = true;
  const read = vi.fn(async () => {
    if (!online) throw new Error('fixture API outage');
    return location;
  });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const deliver = vi.fn(async (plugin: string, event: EventV1, _signal: AbortSignal, _propose?: boolean) => {
    if (plugin === wake.pluginId && event.subject?.id === earlier) await blocked;
  });
  const runtime = createEventObserverRuntime({
    appId: app, observers: () => [wake, observer], openJournal: () => journal, report: vi.fn(), now,
    readMessageLocation: read, deliver, proposals: { dataDir: dir, host: adapter }, exchange: vi.fn(async () => []),
  });
  const tap = (id: string) => runtime.tap(REACTION_CREATED, {
    message_id: id, action_time: now(), reaction_type: { emoji_type: 'OK' },
    operator_type: 'user', user_id: { open_id: 'ou_fixture' },
  }, { stableId: id });
  try {
    tap(earlier);
    await vi.waitFor(() => expect(deliver.mock.calls.some(([plugin, event]) =>
      plugin === wake.pluginId && event.subject?.id === earlier)).toBe(true));
    tap(message);
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
      expect(journal.pendingReactionRefreshes()).toHaveLength(0);
    });
    online = false;
    release();
    await vi.waitFor(() => expect(deliver.mock.calls.some(([plugin, event, , propose]) =>
      plugin === wake.pluginId && event.subject?.id === message && propose)).toBe(true));
    tap(message);
    await sweep(runtime);
    expect(read).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls.filter(([, event]) => event.subject?.id === message)).toHaveLength(2);
  } finally {
    release();
    await runtime.close();
  }
});

it('lets a duplicate rescue an in-flight wake read without duplicating observation', async () => {
  const { dir } = fixture();
  const journal = new EventJournal(':memory:');
  const adapter = host();
  const { observer, wake } = splitReactionObservers();
  const author = { kind: 'user' as const, openId: 'ou_author' };
  const location = { chatId, target: { author } };
  journal.rememberLocation('', message, location, now());
  let failFirst!: (error: Error) => void;
  const delayed = new Promise<typeof location>((_resolve, reject) => { failFirst = reject; });
  const read = vi.fn(async () => location).mockImplementationOnce(() => delayed);
  const deliver = vi.fn(async (_plugin: string, event: EventV1, _signal: AbortSignal, propose?: boolean) =>
    propose ? [{ ...start, eventId: event.id }] : undefined);
  const runtime = createEventObserverRuntime({
    appId: app, observers: () => [wake, observer], openJournal: () => journal, report: vi.fn(), now,
    readMessageLocation: read, deliver, proposals: { dataDir: dir, host: adapter }, exchange: vi.fn(async () => []),
  });
  const tap = () => runtime.tap(REACTION_CREATED, {
    message_id: message, action_time: now(), reaction_type: { emoji_type: 'OK' },
    operator_type: 'user', user_id: { open_id: 'ou_fixture' },
  }, { stableId: 'retry-staged' });
  try {
    tap();
    await vi.waitFor(() => expect(deliver.mock.calls.map(([id]) => id)).toEqual([observer.pluginId]));
    tap();
    await vi.waitFor(() => expect(adapter.start).toHaveBeenCalledTimes(1));
    failFirst(new Error('first lookup lost connection'));
    await sweep(runtime);
    expect(read).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls.map(([id]) => id)).toEqual([observer.pluginId, wake.pluginId]);
    expect(journal.pendingReactionRefreshes()).toHaveLength(0);
  } finally {
    failFirst(new Error('cleanup'));
    await runtime.close();
  }
});

it('does not split a duplicate already journaled by the lookup-limit fallback', async () => {
  const { dir } = fixture();
  const journal = new EventJournal(':memory:');
  const { observer, wake } = splitReactionObservers();
  const author = { kind: 'user' as const, openId: 'ou_author' };
  const location = { chatId, target: { author } };
  journal.rememberLocation('', message, location, now());
  const releases: Array<(value: undefined) => void> = [];
  const read = vi.fn(async (id: string) => id === message ? { ...location, threadId: 'omt_new' }
    : new Promise<undefined>(resolve => releases.push(resolve)));
  const deliver = vi.fn(async (_plugin: string, _event: EventV1, _signal: AbortSignal, _propose?: boolean) => {});
  const runtime = createEventObserverRuntime({
    appId: app, observers: () => [wake, observer], openJournal: () => journal, report: vi.fn(), now,
    readMessageLocation: read, deliver, proposals: { dataDir: dir, host: host() }, exchange: vi.fn(async () => []),
  });
  const tap = (id: string) => runtime.tap(REACTION_CREATED, {
    message_id: id, action_time: now(), reaction_type: { emoji_type: 'OK' },
    operator_type: 'user', user_id: { open_id: 'ou_fixture' },
  }, { stableId: id });
  try {
    for (let index = 0; index < 8; index++) tap(`om_lookup${index}`);
    await vi.waitFor(() => expect(releases).toHaveLength(8));
    tap(message);
    await vi.waitFor(() => expect(deliver.mock.calls).toHaveLength(2));
    expect(deliver.mock.calls.every(([, event, , propose]) =>
      event.subject?.id === message && event.reactionStartEligible === false && !propose)).toBe(true);
    for (const release of releases) release(undefined);
    await sweep(runtime);
    tap(message);
    await vi.waitFor(() => expect(journal.locate('', message)?.threadId).toBe('omt_new'));
    await sweep(runtime);
    expect(deliver.mock.calls.map(([plugin]) => plugin).sort()).toEqual([observer.pluginId, wake.pluginId].sort());
    expect(deliver.mock.calls[0]![1].id).toBe(deliver.mock.calls[1]![1].id);
  } finally {
    for (const release of releases) release(undefined);
    await runtime.close();
  }
});

it('resumes a staged reaction after host shutdown without redelivering the observer event', async () => {
  const { dir } = fixture();
  const journal = new EventJournal(':memory:');
  const { report, deliver } = { report: vi.fn(), deliver: vi.fn(async (_plugin: string, _event: EventV1) => {}) };
  const { observer, wake } = splitReactionObservers();
  const author = { kind: 'user' as const, openId: 'ou_author' };
  const location = { chatId, target: { author } };
  journal.rememberLocation('', message, location, now());
  const shared = { appId: app, observers: () => [wake, observer], openJournal: () => journal, report,
    now, deliver, proposals: { dataDir: dir, host: host() }, exchange: vi.fn(async () => []) };
  const first = createEventObserverRuntime({
    ...shared, closeJournal: () => {},
    readMessageLocation: (_id, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true });
    }),
  });
  try {
    first.tap(REACTION_CREATED, {
      message_id: message, action_time: now(), reaction_type: { emoji_type: 'OK' },
      operator_type: 'user', user_id: { open_id: 'ou_fixture' },
    }, { stableId: 'resume-staged' });
    await vi.waitFor(() => expect(deliver.mock.calls.map(([id]) => id)).toEqual([observer.pluginId]));
  } finally {
    await first.close();
  }
  expect(journal.pendingReactionRefreshes()).toHaveLength(1);
  const read = vi.fn(async () => location);
  const resumed = createEventObserverRuntime({ ...shared, readMessageLocation: read });
  try {
    await sweep(resumed);
    await vi.waitFor(() => expect(deliver.mock.calls.map(([id]) => id)).toEqual([observer.pluginId, wake.pluginId]));
    expect(read).toHaveBeenCalledTimes(1);
    expect(journal.pendingReactionRefreshes()).toHaveLength(0);
    expect(deliver.mock.calls[1]![1].id).toBe(deliver.mock.calls[0]![1].id);
  } finally {
    await resumed.close();
  }
});

it('refreshes a pre-topic position, holds unverified targets, and cancels an already delivered start on recall', async () => {
  const { store, dir } = fixture();
  const journal = new EventJournal(':memory:');
  const adapter = host();
  const observer: EventObserver = {
    ...proposer, types: new Set([REACTION_CREATED, REACTION_DELETED]), proposeTypes: new Set([REACTION_CREATED]),
    grant: [
      { events: [REACTION_CREATED, REACTION_DELETED], scope: { chats: [chatId] }, capabilities: ['observe'] },
      { events: [REACTION_CREATED], scope: { chats: [chatId] }, capabilities: ['turn.start'] },
    ],
  };
  const author = { kind: 'user' as const, openId: 'ou_author' };
  const readMessageLocation = vi.fn(async (id: string) => {
    if (id === message) return { chatId, threadId: 'omt_new', target: { author, rootId: message } };
    throw new Error('fixture location unavailable');
  });
  const delivered: EventV1[] = [];
  let pending: unknown[] = [];
  const runtime = createEventObserverRuntime({
    appId: app, observers: () => [observer], openJournal: () => journal, report: vi.fn(), now,
    readMessageLocation, proposals: { dataDir: dir, host: adapter },
    deliver: vi.fn(async (_plugin, projected) => { delivered.push(projected); }),
    exchange: vi.fn(async (_plugin, _bot, _signal, receipts) => receipts ? [] : pending),
  });
  try {
    journal.rememberLocation('', message, { chatId, target: { author } }, now());
    journal.rememberLocation('', 'om_stale', { chatId, target: { author } }, now());
    for (const id of [message, 'om_stale', 'om_missing']) {
      runtime.tap(REACTION_CREATED, { message_id: id, action_time: now(), reaction_type: { emoji_type: 'OK' },
        operator_type: 'user', user_id: { open_id: 'ou_fixture' } }, { stableId: id });
    }
    for (let i = 0; i < 6; i++) await sweep(runtime);
    expect(readMessageLocation).toHaveBeenCalledTimes(3);
    expect(delivered).toHaveLength(2);
    const projected = delivered.find(item => item.subject?.id === message)!;
    expect(projected).toMatchObject({ scope: { threadId: 'omt_new' }, reactionStartEligible: true });
    expect(delivered.find(item => item.subject?.id === 'om_stale')?.reactionStartEligible).toBe(false);

    runtime.tap('im.message.recalled_v1', { message_id: message, chat_id: chatId }, { stableId: 'recall' });
    pending = [{ ...start, eventId: projected.id }];
    await sweep(runtime);
    expect(journal.reactionActive(projected)).toBe(false);
    expect(adapter.start).not.toHaveBeenCalled();
    expect(submitProposals(store, pluginId, pending, now())[0]?.state).toBe('denied');
  } finally {
    await runtime.close();
  }
});

it('rejects the removed attach proposal kind', () => {
  const { store } = fixture();
  const attach = { eventId: event.id, proposal: { kind: 'attach', key: 'attach',
    target: { sessionId: 'fixture', turnId: 'next' }, parts: ['part'], ttl: 1500 } };
  expect(() => submitProposals(store, pluginId, [attach], now())).toThrow('event_proposal_invalid');
});

it('takes quiet and cross-thread starts from the rule covering the event', async () => {
  const { store } = fixture();
  const adapter = host();
  const quiet: EventObserver = { ...proposer, grant: [...proposer.grant,
    { events: [type], scope: { chats: [chatId] }, capabilities: ['turn.start.quiet'] }] };
  submitProposals(store, pluginId, [start], now());
  await drainProposals(store, adapter, () => [quiet], now);
  expect(adapter.start).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), expect.any(String),
    pluginId, { quiet: true, trusted: false }, expect.any(Function));
});

it.each([chatId, 'oc_other'])('requires matching owner trust at dispatch (grant chat %s)', async (grantedChat) => {
  const { store } = fixture();
  const adapter = host();
  const rule: EventObserver['grant'][number] = {
    events: [type], scope: { chats: [grantedChat] }, capabilities: ['turn.start.trusted'],
  };
  let observer: EventObserver = { ...proposer, grant: [...proposer.grant, rule] };
  const trusted = grantedChat === chatId;
  const checks: boolean[] = [];
  adapter.start.mockImplementationOnce(async (_intent, _event, _id, _plugin, _options, authorized) => {
    checks.push(authorized());
    observer = proposer;
    checks.push(authorized());
    return checks[1] ? { turnId: 'trg_fixture' } : undefined;
  });
  submitProposals(store, pluginId, [start], now());
  await drainProposals(store, adapter, () => [observer], now);
  expect(adapter.start).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), expect.any(String),
    pluginId, { quiet: false, trusted }, expect.any(Function));
  expect(checks).toEqual([true, !trusted]);
});

it('keeps a real mention on the native path when the proposal store cannot answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-proposal-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  // A directory where the store file belongs: the store exists but cannot open.
  mkdirSync(join(dir, 'plugin-proposals', createHash('sha256').update(app).digest('hex') + '.sqlite'), { recursive: true });
  const report = vi.fn();
  const runtime = createEventObserverRuntime({
    appId: app, observers: () => [proposer], deliver: vi.fn(), report, now,
    openJournal: () => { throw new Error('journal not used'); },
    proposals: { dataDir: dir, host: host() },
  });
  cleanup.push(() => { void runtime.close(); });
  expect(runtime.native!.blocked(message)).toBe(false);
  expect(runtime.native!.claim(message)).toBe(true);
  expect(report).toHaveBeenCalledWith(expect.stringMatching(/^coverage_gap reason=native_authority_unavailable total=1 error="/));
});

it('rechecks source append permission on every pull, including after a grant change', async () => {
  const { dir } = fixture();
  const exchange = vi.fn(async () => []);
  const observer: EventObserver = { ...proposer, grant: [...proposer.grant] };
  const runtime = createEventObserverRuntime({
    appId: app, observers: () => [observer], openJournal: () => new EventJournal(':memory:'),
    report: vi.fn(), now, deliver: vi.fn(), proposals: { dataDir: dir, host: host() }, exchange,
  });
  try {
    await sweep(runtime);
    observer.grant.push({ events: [type], scope: { chats: [chatId] }, capabilities: ['turn.append'] });
    await sweep(runtime);
    observer.grant.pop();
    await sweep(runtime);
    expect(exchange.mock.calls.map((args: unknown[]) => args[4])).toEqual([false, true, false]);
  } finally { await runtime.close(); }
});

it.each(['allowed', 'no grant', 'private', 'talk denied', 'redirect'] as const)(
  'checks reaction-only append at its original location (%s)', async mode => {
    const { store } = fixture();
    const click = reaction('f'.repeat(64), 'THUMBSUP');
    if (mode === 'private') click.data = { messageId: message, emoji: 'THUMBSUP', target: { chatType: 'p2p' } };
    store.permit(pluginId, click, now());
    const adapter = { ...host(), canStart: () => mode !== 'talk denied' };
    const observer = mode === 'no grant' ? reactionObserver : reactionAppendObserver;
    expect(supportsReactionAppend(observer, store, now())).toBe(mode !== 'no grant' && mode !== 'private');
    const target = mode === 'redirect' ? { sessionId: 'other' } : {};
    const command = { eventId: click.id, proposal: { ...start.proposal, target, delivery: 'append' } };
    submitProposals(store, pluginId, [command], now());
    await drainProposals(store, adapter, () => [observer], now, () => true);
    expect(adapter.start).toHaveBeenCalledTimes(mode === 'allowed' ? 1 : 0);
    if (mode === 'allowed') {
      expect(adapter.start.mock.calls[0]![0]).toMatchObject({ delivery: 'append', target: {} });
      expect(adapter.start.mock.calls[0]![1]).toMatchObject({ actor: click.actor, data: click.data });
    }
    expect(submitProposals(store, pluginId, [command], now())[0]?.state).toBe(mode === 'allowed' ? 'accepted' : 'denied');
  });
