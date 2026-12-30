import './helpers/require-fenced-data-dir.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProposalStore } from '../src/core/plugins/events/proposal-store.js';
import { drainProposals, submitProposals, supportsSourceAppend, type ProposalHost } from '../src/core/plugins/events/proposals.js';
import { parseSubmission, startDeliveryPlan } from '../src/core/plugins/events/proposal-contract.js';
import type { EventV1 } from '../src/core/plugins/events/contract.js';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { readGrantRule } from '../src/core/plugins/grants.js';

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
const startRule = { events: [type], scope: { chats: [chatId] },
  capabilities: ['observe' as const, 'turn.start' as const, 'turn.start.cross_thread' as const] };
const observer = (extra: EventObserver['grant'] = []): EventObserver => ({
  pluginId, types: new Set([type]), proposeTypes: new Set([type]), grant: [startRule, ...extra],
});
const appendRule = { events: [type], scope: { chats: [chatId] }, capabilities: ['turn.append' as const] };
const append = { eventId: event.id, proposal: { kind: 'start', key: 'append', target: { sessionId: 'session_fixture' },
  input: 'same matter, one more detail', delivery: 'append' } };

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-append-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const value = new ProposalStore(dir, app);
  cleanup.push(() => value.close());
  value.beginNative(message, chatId, now());
  value.settleNative(message, 'eligible', now(), 0, now());
  value.permit(pluginId, event, now());
  return value;
}

function host() {
  return {
    ready: () => true, canStart: () => true,
    start: vi.fn<ProposalHost['start']>(async () => ({ turnId: 'trg_fixture', sessionId: 'session_fixture', delivery: 'appended' })),
    action: vi.fn<ProposalHost['action']>(async () => undefined),
  } satisfies ProposalHost;
}

it('accepts native routing and explicit sessions but never a root override', () => {
  expect(parseSubmission(append).proposal).toMatchObject({ kind: 'start', delivery: 'append',
    target: { sessionId: 'session_fixture' } });
  expect(parseSubmission({ ...append, proposal: { ...append.proposal, target: {} } }).proposal).toMatchObject({ target: {}, delivery: 'append' });
  expect(() => parseSubmission({ ...append, proposal: { ...append.proposal, target: { rootMessageId: message } } }))
    .toThrow('event_proposal_invalid');
  expect(() => parseSubmission({ ...append, proposal: { ...append.proposal, delivery: 'steer' } })).toThrow('event_proposal_invalid');
  const plain = parseSubmission({ ...append, proposal: { kind: 'start', key: 'plain', target: {}, input: 'x' } }).proposal;
  expect(plain).not.toHaveProperty('delivery');
});

it('is off unless the plugin is granted turn.append for that chat', async () => {
  const proposals = store();
  const adapter = host();
  submitProposals(proposals, pluginId, [append], now());
  await drainProposals(proposals, adapter, () => [observer()], now);
  expect(adapter.start).not.toHaveBeenCalled();
  expect(submitProposals(proposals, pluginId, [append], now())[0]?.state).toBe('denied');
});

it('a granted append reaches the host with its delivery and keeps the receipt', async () => {
  const proposals = store();
  const adapter = host();
  submitProposals(proposals, pluginId, [append], now());
  await drainProposals(proposals, adapter, () => [observer([appendRule])], now);
  expect(adapter.start).toHaveBeenCalledOnce();
  expect(adapter.start.mock.calls[0]![0]).toMatchObject({ delivery: 'append', target: { sessionId: 'session_fixture' } });
  expect(submitProposals(proposals, pluginId, [append], now())[0]).toMatchObject({
    state: 'accepted', details: { delivery: 'appended' } });
});

it('rechecks the append grant before dispatch', async () => {
  const proposals = store();
  const adapter = host();
  let grants = [observer([appendRule])];
  adapter.start.mockImplementationOnce(async (_intent, _event, _id, _plugin, _quiet, authorized) => {
    grants = [observer()];
    return authorized() ? { turnId: 'trg_fixture' } : undefined;
  });
  submitProposals(proposals, pluginId, [append], now());
  await drainProposals(proposals, adapter, () => grants, now);
  expect(submitProposals(proposals, pluginId, [append], now())[0]?.state).toBe('denied');
});

it('plans delivery: an append joins a running turn without claiming native confirmation early, otherwise it is an ordinary queued start', () => {
  expect(startDeliveryPlan(undefined, true)).toEqual({ queueAfterActiveTurn: true });
  expect(startDeliveryPlan(undefined, false)).toEqual({ queueAfterActiveTurn: true });
  expect(startDeliveryPlan('append', true)).toEqual({ queueAfterActiveTurn: false });
  expect(startDeliveryPlan('append', { phase: 'running', appendable: true, executionKey: 'turn-1#2' }))
    .toEqual({ queueAfterActiveTurn: false, expectedExecutionKey: 'turn-1#2', expectedExecution: { executionKey: 'turn-1#2' } });
  expect(startDeliveryPlan('append', { phase: 'running', appendable: false, executionKey: 'turn-1#2' }))
    .toEqual({ queueAfterActiveTurn: true });
  expect(startDeliveryPlan('append', { phase: 'waiting', appendable: false, executionKey: 'turn-1#2' }))
    .toEqual({ queueAfterActiveTurn: true });
  expect(startDeliveryPlan('append', false)).toEqual({ queueAfterActiveTurn: true });
});

it('accepts turn.append in an operator grant', () => {
  expect(readGrantRule(appendRule, value => value === type)).toEqual(appendRule);
});

it('allows source append without cross-thread rights and denies an explicit session', async () => {
  const grants: EventObserver = { ...observer(), grant: [{ ...startRule, capabilities: ['observe', 'turn.start'] }, appendRule] };
  const proposals = store();
  const adapter = host();
  const local = { ...append, proposal: { ...append.proposal, target: {}, key: 'source' } };
  submitProposals(proposals, pluginId, [append, local], now());
  await drainProposals(proposals, adapter, () => [grants], now);
  expect(adapter.start).toHaveBeenCalledOnce();
  expect(adapter.start.mock.calls[0]![0]).toMatchObject({ target: {}, key: 'source', delivery: 'append' });
  expect(submitProposals(proposals, pluginId, [append], now())[0]?.state).toBe('denied');
});

it('does not pin a source append to a running turn that may end during dispatch', () => {
  for (const execution of [undefined, { phase: 'running' as const, appendable: true, turnId: 'old' },
    { phase: 'waiting' as const, appendable: false, turnId: 'old' }]) {
    expect(startDeliveryPlan('append', execution, {})).toEqual({ queueAfterActiveTurn: false, sourceAppend: true });
  }
});

it('advertises only for live message permits covered by the current chat grant', () => {
  const proposals = store();
  expect(supportsSourceAppend(observer(), proposals, now())).toBe(false);
  expect(supportsSourceAppend(observer([{ ...appendRule, scope: { chats: ['other'] } }]), proposals, now())).toBe(false);
  expect(supportsSourceAppend(observer([appendRule]), proposals, now())).toBe(true);
  const reaction = { ...observer([appendRule]), pluginId: 'reaction' };
  proposals.permit('reaction', { ...event, providerType: 'im.message.reaction.created_v1', kind: 'reaction.created' }, now());
  expect(supportsSourceAppend(reaction, proposals, now())).toBe(false);
});

it.each(['early', 'late'])('binds %s native absorption to the source dispatch generation', async timing => {
  const proposals = store();
  const adapter = host();
  const local = { ...append, proposal: { ...append.proposal, target: {} } };
  const status = () => submitProposals(proposals, pluginId, [local], now())[0]!;
  const { id } = status();
  const receipt = { sessionId: 'session', workerGeneration: '4', hostTurnId: 'om_live' };
  adapter.start.mockImplementationOnce(async () => {
    proposals.recordExpectedExecution(id, { self: { ...receipt, turnId: 'trg_proposal_' + id } });
    proposals.confirmDelivery(id, 'appended', { ...receipt, workerGeneration: '3' });
    proposals.confirmDelivery(id, 'appended', { ...receipt, sessionId: 'other' });
    if (timing === 'early') proposals.confirmDelivery(id, 'appended', receipt);
    return { sessionId: 'session', turnId: 'trg_proposal_' + id };
  });
  await drainProposals(proposals, adapter, () => [observer([appendRule])], now);
  if (timing === 'late') {
    expect(status().details?.delivery).toBeUndefined();
    proposals.confirmDelivery(id, 'appended', receipt);
  }
  expect(status().details).toMatchObject({ ...receipt, delivery: 'appended' });
  expect(supportsSourceAppend(observer([appendRule]), proposals, now())).toBe(true);
});
