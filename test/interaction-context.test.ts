import { describe, expect, it, vi } from 'vitest';
import { observeInteractionContext, type InteractionSession } from '../src/core/interaction-context.js';
import { parseInteractionContextCommand } from '../src/cli/interaction-context.js';
const session: InteractionSession = { sessionId: 's1', larkAppId: 'app1', status: 'active', chatId: 'oc_chat',
  scope: 'thread', rootMessageId: 'om_root', ownerOpenId: 'ou_owner', chatType: 'group' };
const request = { trustedHost: true, daemonAppId: 'app1', sessionId: 's1', body: { larkAppId: 'app1', actorOpenId: 'ou_owner' } };
describe('current host interaction context', () => {
  it('reads authoritative identity and current native talk decision without exposing data paths', () => {
    const talk = vi.fn(() => true);
    const result = observeInteractionContext({ ...request, body: { ...request.body, chatId: 'oc_forged', ownerOpenId: 'ou_forged' } },
      { findActive: () => ({ ...session, workingDir: '/private', token: 'secret' } as InteractionSession), canTalk: talk });
    expect(result.status).toBe(200);
    expect(result.body.context).toMatchObject({ chatId: 'oc_chat', ownerOpenId: 'ou_owner', rootMessageId: 'om_root', canTalk: true });
    expect(JSON.stringify(result)).not.toMatch(/private|secret|forged/);
    expect(talk).toHaveBeenCalledWith('app1', 'oc_chat', 'ou_owner', 'group');
  });
  it.each([
    { chatId: 'doc:doc_token', scope: 'chat', rootMessageId: 'doc:doc_token' },
    { chatId: 'doc:doc_token', scope: 'chat', rootMessageId: 'om_doc_anchor' },
    ...['http_async_fixture', 'http_wait_fixture', 'headless_fixture'].map(chatId => ({ chatId, scope: 'chat' })),
  ])('rejects virtual origins with a valid owner before asking canTalk: %j', origin => {
    const canTalk = vi.fn(() => true);
    expect(observeInteractionContext(request, { findActive: () => ({ ...session, ...origin }), canTalk }).status).toBe(409);
    expect(canTalk).not.toHaveBeenCalled();
  });
  it.each(['chat', 'thread'])('preserves ordinary group %s queries', scope => {
    expect(observeInteractionContext(request, { findActive: () => ({ ...session, scope }), canTalk: () => true }).status).toBe(200);
  });
  it('does not let a snapshot grant future access', () => {
    let allowed = true; const deps = { findActive: () => session, canTalk: () => allowed };
    expect(observeInteractionContext(request, deps).body.context).toMatchObject({ canTalk: true });
    allowed = false;
    expect(observeInteractionContext(request, deps).body.context).toMatchObject({ canTalk: false });
  });
  it('requires host authority before lookup or access checks', () => {
    const findActive = vi.fn(); const canTalk = vi.fn();
    expect(observeInteractionContext({ ...request, trustedHost: false }, { findActive, canTalk }).status).toBe(403);
    expect(findActive).not.toHaveBeenCalled(); expect(canTalk).not.toHaveBeenCalled();
  });
  it.each([undefined, { ...session, status: 'closed' }, { ...session, larkAppId: 'other' }, { ...session, sessionId: 'other' }])('rejects missing, closed or misrouted sessions', value => {
    expect(observeInteractionContext(request, { findActive: () => value, canTalk: () => true }).status).toBe(404);
  });
  it.each([{ ...session, ownerOpenId: '', chatType: 'p2p' }, { ...session, scope: undefined }, { ...session, rootMessageId: '' },
    { ...session, vcMeetingReceiver: {} }, { ...session, chatType: 'unknown' }])('does not invent missing origins', value => {
    expect(observeInteractionContext(request, { findActive: () => value, canTalk: () => true }).status).toBe(409);
  });
  it.each(['owner', 'on_other', ''])('rejects non-open-id actors', actorOpenId => {
    const findActive = vi.fn();
    expect(observeInteractionContext({ ...request, body: { ...request.body, actorOpenId } }, { findActive, canTalk: () => true }).status).toBe(400);
    expect(findActive).not.toHaveBeenCalled();
  });
  it('defaults to the authoritative owner only when no actor was supplied', () => {
    const talk = vi.fn(() => true);
    const result = observeInteractionContext({ ...request, body: { larkAppId: 'app1' } }, { findActive: () => session, canTalk: talk });
    expect(result.body.context).toMatchObject({ actorOpenId: 'ou_owner' });
    expect(talk).toHaveBeenCalledWith('app1', 'oc_chat', 'ou_owner', 'group');
  });
  it('keeps chat scope root null and uses its p2p policy', () => {
    const talk = vi.fn(() => false);
    const result = observeInteractionContext(request, { findActive: () => ({ ...session, scope: 'chat', chatType: 'p2p' }), canTalk: talk });
    expect(result.body.context).toMatchObject({ rootMessageId: null, canTalk: false });
    expect(talk).toHaveBeenCalledWith('app1', 'oc_chat', 'ou_owner', 'p2p');
  });
  it('requires explicit CLI identities and encodes paths', () => {
    const cmd = parseInteractionContextCommand(['--bot', 'app1', '--session', 'a/b', '--actor', 'ou_owner']);
    expect(cmd.path).toBe('/api/sessions/a%2Fb/interaction-context');
    expect(JSON.parse(cmd.init.body)).toEqual({ larkAppId: 'app1', actorOpenId: 'ou_owner' });
    for (const args of [[], ['--bot', 'app1'], ['--bot', 'app1', '--bot', 'app2'], ['--bot', '--session']]) expect(() => parseInteractionContextCommand(args)).toThrow();
  });
});

it('checks explicit actors without assigning ownership or granting absent actors', () => {
  const group = { ...session, scope: 'chat', rootMessageId: '', ownerOpenId: undefined };
  let allowed = true;
  const canTalk = vi.fn(() => allowed);
  const deps = { findActive: () => group, canTalk };
  expect(observeInteractionContext({ ...request, body: { larkAppId: 'app1' } }, deps).body.context).toMatchObject({ actorOpenId: null, canTalk: false });
  expect(canTalk).not.toHaveBeenCalled();
  expect(observeInteractionContext(request, deps).body.context).toMatchObject({
    ownerOpenId: null, actorOpenId: 'ou_owner', rootMessageId: null, canTalk: true,
  });
  expect(canTalk).toHaveBeenCalledWith('app1', 'oc_chat', 'ou_owner', 'group');
  expect(group.ownerOpenId).toBeUndefined();
  allowed = false;
  expect(observeInteractionContext(request, deps).body.context).toMatchObject({ canTalk: false });
  expect(observeInteractionContext(request, { ...deps, findActive: () => ({ ...group, chatType: 'p2p' }) }).status).toBe(409);
});

it.each(['chat', 'thread'])('observes admitted %s regardless of owner or turn source', scope => {
  for (const ownerOpenId of [undefined, '', 'ou_previous']) {
    const canTalk = vi.fn(() => false);
    const deps = { findActive: () => ({ ...session, scope, ownerOpenId }), canTalk };
    const root = scope === 'chat' ? null : 'om_root';
    const cmd = parseInteractionContextCommand(['--bot', 'app1', '--session', 's1', '--reply-root', root ?? 'none']);
    const body = JSON.parse(cmd.init.body);
    expect(body.replyRootMessageId).toBe(root);
    expect(observeInteractionContext({ ...request, body }, deps).body.context)
      .toMatchObject({ actorOpenId: null, canTalk: false, rootMessageId: root });
    expect(canTalk).not.toHaveBeenCalled();
    expect(observeInteractionContext({ ...request, body: { ...body, actorOpenId: 'ou_new' } }, deps).body.context)
      .toMatchObject({ actorOpenId: 'ou_new', canTalk: false });
    expect(canTalk).toHaveBeenCalledWith('app1', 'oc_chat', 'ou_new', 'group');
  }
});
it('rejects another receiver, invalid group and a missing or foreign thread root', () => {
  const deps = { findActive: () => session, canTalk: () => true };
  for (const replyRootMessageId of [null, 'om_other', 'bad']) {
    expect(observeInteractionContext({ ...request, body: { ...request.body, replyRootMessageId } }, deps).status).toBeGreaterThanOrEqual(400);
  }
  expect(observeInteractionContext({ ...request, daemonAppId: 'other' }, deps).status).toBe(409);
  expect(observeInteractionContext(request, { ...deps, findActive: () => ({ ...session, chatId: 'invalid' }) }).status).toBe(409);
});
