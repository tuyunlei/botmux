import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { beginReplyTargetTurn, frozenReplyContextForTurn } from '../src/core/reply-target.js';
import type { DaemonSession } from '../src/core/types.js';
import { createLarkEventDispatcherRuntime, type RoutingContext } from '../src/im/lark/event-dispatcher.js';

const CHAT = 'oc_b709049ef0ddfc380ac0b022ad7ddddc';
const ROOT = 'om_x100b7d7c307db4bcc2c2b12eee5d81e';
const FIRST = 'om_x100b7d7cc15208b0b395fa818bb17cb';
const THREAD = 'omt_18410f22258edb80';
const USER = 'ou_fixture_owner';
let sequence = 0;
let cleanup = () => {};
afterEach(() => cleanup());

function fixture(options: {
  mode?: 'chat' | 'chat-topic'; mention?: 'always' | 'ambient' | 'never'; topicGroup?: boolean;
  position?: number | null; foreignRoot?: boolean; foreignChat?: boolean;
  storedThread?: boolean; liveThread?: boolean; allowed?: boolean; externalGate?: boolean;
} = {}) {
  const app = `cli_mainline_topic_${++sequence}`;
  const bot = registerBot({
    larkAppId: app, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: [USER],
    regularGroupReplyMode: options.mode ?? 'chat', regularGroupMentionMode: options.mention ?? 'ambient',
    soloGroupMentionBypass: false,
  });
  bot.botOpenId = 'ou_fixture_bot';
  const rows = new Map<string, object>();
  const request = vi.spyOn(bot.client!, 'request').mockImplementation(async ({ url }) => {
    const id = url.split('/').at(-1)!;
    if (url.includes('/chats/')) return { code: 0, data: { chat_mode: 'group', group_message_type: options.topicGroup ? 'thread' : 'chat' } };
    if (rows.has(id)) return { code: 0, data: { items: [rows.get(id)] } };
    return { code: 1, data: {} };
  });
  const session = { scope: 'chat', chatId: CHAT, session: { rootMessageId: CHAT } } as DaemonSession;
  const runChatTurn = vi.fn(async (data: unknown, ctx: RoutingContext) => {
    if (ctx.scope === 'chat') beginReplyTargetTurn(session, ctx.replyRootId, ctx.messageId, undefined, { inThread: !!ctx.replyRootId });
    if (ctx.ingressAdmission) ctx.ingressAdmission.admitted = true;
  });
  const authorize = vi.fn(async () => 'park' as const);
  const runtime = createLarkEventDispatcherRuntime(app, 'fixture', {
    handleThreadReply: runChatTurn, handleNewTopic: runChatTurn, handleCardAction: async () => {},
    isSessionOwner: anchor => anchor === CHAT || (!!options.liveThread && anchor === ROOT),
    hasStoredThreadSession: root => !!options.storedThread && root === ROOT,
    resolveDurableSession: () => session.session,
    resolveReplyThreadAlias: root => session.session.replyThreadAliases?.[root]
      ? { chatId: CHAT, sessionId: 'group-session' } : null,
    ...(options.externalGate ? { authorizeExternalActor: authorize } : {}),
  });
  cleanup = () => { runtime.close(); request.mockRestore(); __testOnly_resetBotRegistry(); };

  async function send(messageId = FIRST, rootId = ROOT, threadId: string | null = THREAD, text = '继续这个方案', mentionOther = false) {
    const message = {
      message_id: messageId, chat_id: CHAT, chat_type: 'group', message_type: 'text',
      root_id: rootId, parent_id: rootId, ...(threadId ? { thread_id: threadId } : {}),
      content: JSON.stringify({ text }),
      mentions: mentionOther ? [{ key: '@_user_1', id: { open_id: 'ou_other' }, name: 'Other' }] : [],
    };
    rows.set(messageId, { ...message, thread_message_position: options.position === undefined ? 0 : options.position });
    rows.set(rootId, {
      message_id: rootId, chat_id: options.foreignChat ? 'oc_other' : CHAT, msg_type: 'interactive',
      sender: { sender_type: 'app', id_type: 'app_id', id: options.foreignRoot ? 'cli_peer' : app },
    });
    const eventId = `im.message.receive_v1:${app}:${messageId}`;
    const partitionKey = `lark-message-routing:${app}:${CHAT}`;
    await runtime.processDurableMessage({
      eventType: 'lark.im.message.receive_v1', eventId, partitionKey, larkAppId: app, messageId, attempts: 1,
      data: { message, sender: { sender_type: 'user', sender_id: { open_id: options.allowed === false ? 'ou_stranger' : USER } } },
    }, {
      claim: { event: { eventId, partitionKey, payload: {}, visibleAt: 1, createdAt: 1 },
        workerId: 'fixture', claimEpoch: 1, claimUntil: Date.now() + 60_000, attempts: 1 },
      signal: new AbortController().signal, queuePostAdmissionOutput: () => undefined,
    });
    return message;
  }
  return { send, runChatTurn, session, request, authorize };
}

describe('ordinary group topics opened from the bot’s mainline message', () => {
  it('reuses the chat session, preserves the event, and registers the root for later topic replies', async () => {
    const { send, runChatTurn, session } = fixture();
    const original = await send();
    expect(runChatTurn.mock.calls[0]?.[0]).toMatchObject({ message: original });
    expect(runChatTurn.mock.calls[0]?.[1]).toMatchObject({ scope: 'chat', anchor: CHAT, replyRootId: ROOT });
    expect(session.session.replyThreadAliases?.[ROOT]).toBeDefined();
    await send('om_followup');
    expect(runChatTurn.mock.calls[1]?.[1]).toMatchObject({ scope: 'chat', anchor: CHAT, replyRootId: ROOT });
  });

  it('keeps a mainline quote flat', async () => {
    const { send, runChatTurn } = fixture();
    await send(FIRST, ROOT, null);
    expect(runChatTurn.mock.calls[0]?.[1]).toMatchObject({ scope: 'chat', anchor: CHAT, replyRootId: undefined });
  });

  it.each([
    { position: 1 }, { position: null }, { foreignRoot: true }, { foreignChat: true },
    { liveThread: true }, { storedThread: true }, { mode: 'chat-topic' }, { topicGroup: true },
  ] as const)('keeps independent routing for %j', async options => {
    const { send, runChatTurn } = fixture(options);
    await send();
    expect(runChatTurn.mock.calls[0]?.[1]).toMatchObject({ scope: 'thread', anchor: ROOT, replyRootId: undefined });
  });

  it('preserves /t', async () => {
    const { send, runChatTurn } = fixture();
    await send(FIRST, ROOT, THREAD, '/t 另开一个会话');
    expect(runChatTurn.mock.calls[0]?.[1]).toMatchObject({ scope: 'thread', replyRootId: undefined });
  });

  it('freezes two concurrent topic arrivals by turn', async () => {
    const { send, runChatTurn, session } = fixture();
    await Promise.all([send(), send('om_second', 'om_second_card', 'omt_second')]);
    expect(runChatTurn).toHaveBeenCalledTimes(2);
    expect(frozenReplyContextForTurn(session, FIRST).target).toEqual({ mode: 'thread', rootMessageId: ROOT });
    expect(frozenReplyContextForTurn(session, 'om_second').target).toEqual({ mode: 'thread', rootMessageId: 'om_second_card' });
    expect(Object.keys(session.session.replyThreadAliases ?? {})).toEqual([ROOT, 'om_second_card']);
  });

  it.each([{ mention: 'always' }, { allowed: false }] as const)('does not bypass admission for %j', async options => {
    const { send, runChatTurn, request } = fixture(options);
    await send();
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([input]) => input.url.endsWith(FIRST))).toBe(false);
  });

  it('does not fold a message naming another member even under never', async () => {
    const { send, runChatTurn } = fixture({ mention: 'never' });
    await send(FIRST, ROOT, THREAD, '@_user_1 看一下', true);
    expect(runChatTurn.mock.calls[0]?.[1]).toMatchObject({ scope: 'thread', anchor: ROOT });
  });

  it('still parks an externally gated actor before sending a turn to the session', async () => {
    const { send, runChatTurn, authorize } = fixture({ externalGate: true });
    await send();
    expect(authorize).toHaveBeenCalledOnce();
    expect(runChatTurn).not.toHaveBeenCalled();
  });
});
