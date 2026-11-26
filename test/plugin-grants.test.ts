import { expect, it } from 'vitest';
import { isEventType } from '../src/core/plugins/events/contract.js';
import { REACTION_CREATED, REACTION_DELETED } from '../src/core/plugins/events/feishu.js';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { reactionStartProposers, startProposers } from '../src/core/plugins/events/proposals.js';
import { grantAllows, readPluginGrants, type GrantProblem } from '../src/core/plugins/grants.js';

const message = 'im.message.receive_v1';
const chat = (id: string) => ({ scope: { kind: 'chat' as const, id } });

it('grants all chats except a deny list, including chats joined later', () => {
  const grant = readPluginGrants({ router: [
    { events: [message], scope: { chats: 'all', exceptChats: ['oc_denied'] }, capabilities: ['observe', 'turn.start'] },
  ] }, isEventType)!.router;
  expect(grantAllows(grant, 'turn.start', { type: message, ...chat('oc_joined_later') })).toBe(true);
  expect(grantAllows(grant, 'turn.start', { type: message, ...chat('oc_denied') })).toBe(false);
  expect(grantAllows(grant, 'turn.start', { type: REACTION_CREATED, ...chat('oc_joined_later') })).toBe(false);
  const observer: EventObserver = { pluginId: 'router', types: new Set([message]), proposeTypes: new Set([message]), grant };
  expect(startProposers([observer], 'oc_joined_later')).toEqual([observer]);
  expect(startProposers([observer], 'oc_denied')).toEqual([]);
});

it('keeps capabilities independent: a narrower rule never narrows observation', () => {
  const grant = readPluginGrants({ router: [
    { events: [message, REACTION_CREATED, REACTION_DELETED], scope: { chats: 'all' }, capabilities: ['observe'] },
    { events: [REACTION_CREATED], scope: { chats: ['oc_test'] }, capabilities: ['turn.start'] },
  ] }, isEventType)!.router;
  // Reactions are observed everywhere the first rule says…
  expect(grantAllows(grant, 'observe', { type: REACTION_CREATED, ...chat('oc_other') })).toBe(true);
  // …and may start turns only where the second rule says.
  expect(grantAllows(grant, 'turn.start', { type: REACTION_CREATED, ...chat('oc_other') })).toBe(false);
  const observer: EventObserver = {
    pluginId: 'router', grant, types: new Set([message, REACTION_CREATED, REACTION_DELETED]),
    proposeTypes: new Set([REACTION_CREATED]),
  };
  expect(reactionStartProposers([observer], 'oc_test')).toEqual([observer]);
  expect(reactionStartProposers([observer], 'oc_other')).toEqual([]);
});

it('ties turn-input capabilities to chats, not events', () => {
  const grant = readPluginGrants({ recall: [{ scope: { chats: ['oc_a'] }, capabilities: ['turn.input'] }] }, isEventType)!.recall;
  expect(grantAllows(grant, 'turn.input', chat('oc_a'))).toBe(true);
  expect(grantAllows(grant, 'turn.input', chat('oc_b'))).toBe(false);
  expect(grantAllows(grant, 'turn.input.externalize', chat('oc_a'))).toBe(false);
});

it('drops a malformed rule whole and reports it', () => {
  const problems: GrantProblem[] = [];
  const grants = readPluginGrants({
    router: [
      { events: [message], scope: { chats: ['oc_ok'] }, capabilities: ['observe'] },
      { events: [message], scope: { chats: ['oc_ok'], extra: true }, capabilities: ['observe'] },
      { events: ['not an event'], scope: { chats: 'all' }, capabilities: ['observe'] },
      { events: [message], scope: { chats: 'all' }, capabilities: ['observe', 'everything'] },
    ],
    'Bad Id': [{ events: [message], scope: { chats: 'all' }, capabilities: ['observe'] }],
  }, isEventType, problems);
  expect(grants).toEqual({ router: [{ events: [message], scope: { chats: ['oc_ok'] }, capabilities: ['observe'] }] });
  expect(problems).toEqual([
    { pluginId: 'router', rule: 1 }, { pluginId: 'router', rule: 2 }, { pluginId: 'router', rule: 3 }, { pluginId: 'Bad Id' },
  ]);
});
