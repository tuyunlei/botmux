/**
 * Group background is prepared the same way for every turn source, and
 * delegated turns carry their sourceMessageId on delivery receipts.
 *
 * A turn started by an agents-bridge/trigger delivery, a dispatch receipt or a
 * scheduled fire used to receive "Group history is unavailable" because only a
 * Feishu message turn prepared a bundle. Input assembly now freezes the
 * background from the journal for any turn not prepared at admission, with the
 * same renderer, window, budget and delivered coverage, so a message that was
 * only recorded (not addressed to the bot) reaches the next turn exactly once,
 * whichever source starts that turn.
 *
 * Run: bun x vitest run --project unit test/group-context-all-sources.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/im/lark/client.js', () => ({
  listChatMessagesUntil: vi.fn(async () => []),
  listThreadMessagesWithContext: vi.fn(async () => ({ messages: [], verifiedThread: false })),
  listMessagesByThreadId: vi.fn(async () => []),
  downloadMessageResource: vi.fn(async () => {}),
}));

import { config } from '../src/config.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import { setGroupContextSettings } from '../src/services/group-context-settings-store.js';
import { upsertGroupContextMessage, _resetGroupContextStoreForTest } from '../src/services/group-context-store.js';
import {
  bindGroupContextWorkerGeneration, confirmGroupContextNativeInput, hasPreparedGroupContext,
  readGroupContextDeliveryBinding, readPreparedGroupContext, getDeliveredGroupContextSeqs,
} from '../src/services/group-context-delivery-store.js';
import { groupContextEpoch, commitGroupContextDispatchIntoPayload } from '../src/services/group-context-prompt.js';
import {
  prepareTurnGroupBackground, groupContextConversationForSession, turnGroupBackgroundRequest, freezeGroupContextForTurn,
} from '../src/services/group-context-runtime.js';
import { readGroupContextAuthorOrigin, observeAcknowledgedGroupPublication } from '../src/services/group-context-publication.js';
import { createLocalGroupContextFreezer, type GroupContextPreparationDeps } from '../src/services/group-context.js';
import { buildFollowUpCliInput, buildGroupContextBridgeInput } from '../src/core/session-manager.js';
import { receiptOptionsForSend } from '../src/cli/send-dispatch.js';
import {
  acceptHostEventRequest, claimEventJournal, ownedEventJournal, releaseEventJournal,
} from '../src/core/plugins/events/publisher.js';

const APP = 'cli_a';
const CHAT = 'oc_room';
let SESSION = 'sess';
const NATIVE = 'native_one';
const T0 = Date.now() - 600_000;
const UNAVAILABLE = 'Group history is unavailable';
let dataDir: string;
let prevDataDir: string;
let prevEnvDataDir: string | undefined;

function saveSessionRow(overrides: { scope: 'chat' | 'thread'; rootMessageId: string; larkThreadId?: string }) {
  const row = sessionStore.createSession(CHAT, overrides.rootMessageId, 'fixture', 'group');
  row.larkAppId = APP;
  row.scope = overrides.scope;
  row.larkThreadId = overrides.larkThreadId;
  row.cliSessionId = NATIVE;
  row.workerGeneration = 1;
  sessionStore.updateSession(row);
  SESSION = row.sessionId;
  return row;
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'group-context-all-sources-'));
  prevDataDir = config.session.dataDir;
  prevEnvDataDir = process.env.SESSION_DATA_DIR;
  config.session.dataDir = dataDir;
  process.env.SESSION_DATA_DIR = dataDir;
  __testOnly_resetBotRegistry();
  _resetGroupContextStoreForTest();
  sessionStore.init(APP);
  await setGroupContextSettings(APP, CHAT, { enabled: true }, dataDir);
  saveSessionRow({ scope: 'chat', rootMessageId: 'om_first' });
});
afterEach(() => {
  releaseEventJournal(APP);
  __testOnly_resetBotRegistry();
  _resetGroupContextStoreForTest();
  config.session.dataDir = prevDataDir;
  if (prevEnvDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevEnvDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

function say(messageId: string, text: string, createTime: number, routing: { conversationScope?: 'main' | 'thread'; rootId?: string; threadId?: string } = { conversationScope: 'main' }) {
  return upsertGroupContextMessage(APP, { messageId, chatId: CHAT, senderId: 'ou_user', senderType: 'user', senderName: 'Alice', msgType: 'text', text, createTime, resourceRefs: [], sourceAppId: APP, ...routing });
}

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

/** What the worker pool does at the real delivery boundary, then the native
 * input receipt for that exact turn. */
function deliver(turnId: string, content: string): string {
  const epoch = groupContextEpoch(SESSION, NATIVE, 'codex', turnId);
  const bound = readGroupContextDeliveryBinding(APP, CHAT, turnId, dataDir, epoch);
  expect(bound).toBeDefined();
  const reserved = bindGroupContextWorkerGeneration(bound!, 1, dataDir)!;
  const payload = { content };
  commitGroupContextDispatchIntoPayload(payload, { ...reserved, workerGeneration: 1 }, dataDir);
  expect(confirmGroupContextNativeInput(reserved, { kind: 'codex_history_match' }, dataDir)).toBe(true);
  return payload.content;
}

const followUp = (turnId: string, prompt: string) => buildFollowUpCliInput(prompt, SESSION, {
  larkAppId: APP, chatId: CHAT, turnId, cliId: 'codex',
});

describe('every turn source assembles the same group background', () => {
  it('an agents-bridge turn carries a recorded-only human message exactly once, and never again', () => {
    const answer = say('om_answer', '不用，上游服务可以先不管', T0 + 1_000);
    const first = followUp('trg_receipt_1', 'worker 回执：元数据超限报告已结算');
    expect(first.content).not.toContain(UNAVAILABLE);
    expect(occurrences(first.content, '不用，上游服务可以先不管')).toBe(1);
    expect(first.content).toContain('om_answer');
    // The history block precedes the turn's own task and is marked untrusted background.
    expect(first.content).toMatch(/<shared_group_context trust="untrusted"[\s\S]*不用，上游服务可以先不管[\s\S]*<\/shared_group_context>/);
    const sent = deliver('trg_receipt_1', first.content);
    expect(occurrences(sent, '不用，上游服务可以先不管')).toBe(1);
    expect(getDeliveredGroupContextSeqs(APP, CHAT, SESSION, groupContextEpoch(SESSION, NATIVE, 'codex', 'trg_receipt_1'), dataDir)).toContain(answer.seq);

    const second = followUp('trg_receipt_2', 'PR 合并通知');
    expect(second.content).not.toContain('不用，上游服务可以先不管');
    expect(second.content).not.toContain(UNAVAILABLE);
  });

  it('coverage is shared across sources: a later Feishu message turn does not repeat what a trigger turn delivered', async () => {
    say('om_answer', '不用，上游服务可以先不管', T0 + 1_000);
    deliver('trg_receipt_1', followUp('trg_receipt_1', '回执').content);
    say('om_new', '另外看下看板', T0 + 3_000);
    const prepared = await prepareTurnGroupBackground({
      appId: APP, chatId: CHAT, turnId: 'om_next_at', query: '怎么样了', createTime: T0 + 4_000,
      conversation: { scope: 'main' }, session: { sessionId: SESSION, nativeSessionId: NATIVE, cliId: 'codex' },
    });
    expect(prepared?.body).toContain('另外看下看板');
    expect(prepared?.body).not.toContain('不用，上游服务');
    const native = followUp('om_next_at', '怎么样了');
    expect(occurrences(native.content, '另外看下看板')).toBe(1);
    expect(native.content).not.toContain('不用，上游服务');
  });

  it('a trigger turn binds delivery for author coverage and plugin turn-input group_history', async () => {
    say('om_answer', '先暂停发布', T0 + 1_000);
    const first = followUp('trg_author_1', '任务回执');
    deliver('trg_author_1', first.content);

    // Plugin turn-input reads the committed dispatch body via the same delivery binding.
    expect(hasPreparedGroupContext(APP, CHAT, 'trg_author_1', dataDir)).toBe(true);
    const binding = readGroupContextDeliveryBinding(APP, CHAT, 'trg_author_1', dataDir);
    expect(binding?.sessionId).toBe(SESSION);
    const dispatchBody = readPreparedGroupContext(APP, CHAT, 'trg_author_1', dataDir, binding?.epoch)?.dispatch?.body;
    expect(dispatchBody).toContain('先暂停发布');

    // A reply published during that trigger turn records native author coverage,
    // so the next turn does not re-inject the session's own reply as foreign history.
    const authorOrigin = readGroupContextAuthorOrigin({
      appId: APP, chatId: CHAT, sessionId: SESSION, turnId: 'trg_author_1',
      nativeSessionId: NATIVE, cliId: 'codex', workerGeneration: 1,
    }, dataDir);
    expect(authorOrigin).toBeDefined();
    await observeAcknowledgedGroupPublication(APP, {
      message_id: 'om_bot_reply_1', chat_id: CHAT, msg_type: 'text',
      body: { content: JSON.stringify({ text: '好的，已暂停发布。' }) },
      sender: { id: APP, sender_type: 'app' },
      create_time: String(T0 + 2_000),
    }, authorOrigin);

    const next = followUp('trg_author_2', '后续回执');
    expect(next.content).not.toContain('好的，已暂停发布。');
    expect(next.content).not.toContain('先暂停发布');
  });

  it('a trigger turn prepared at admission and one frozen at assembly carry the same window', async () => {
    say('om_a', '先安排蒸汽火车', T0 + 1_000);
    say('om_b', '更正：取消蒸汽火车，保留瀑布', T0 + 2_000);
    const facts = {
      appId: APP, chatId: CHAT, query: '最终方案', createTime: T0 + 5_000, conversation: { scope: 'main' as const },
      session: { sessionId: SESSION, nativeSessionId: NATIVE, cliId: 'codex' },
    };
    const admitted = await prepareTurnGroupBackground({ ...facts, turnId: 'trg_admitted' });
    const frozen = freezeGroupContextForTurn(turnGroupBackgroundRequest({ ...facts, turnId: 'trg_frozen' }));
    expect(frozen?.includedSeqs).toEqual(admitted?.includedSeqs);
    // The admitted one re-checked Feishu in this process, so the frozen one
    // adds no journal gap of its own; both report the same health gaps.
    expect(frozen?.incomplete).toBe(admitted?.incomplete);
    expect(frozen?.body).not.toContain('history_not_rechecked');
    expect(frozen?.body.replace(/trg_frozen/g, '')).toBe(admitted?.body.replace(/trg_admitted/g, ''));
  });

  it('a topic session freezes only its own topic', () => {
    say('om_topic', 'TOPIC_STARTER', T0 + 1_000);
    say('om_reply', 'OWN_TOPIC', T0 + 2_000, { conversationScope: 'thread', rootId: 'om_topic', threadId: 'omt_topic' });
    say('om_lobby', 'LOBBY_PRIVATE', T0 + 3_000);
    saveSessionRow({ scope: 'thread', rootMessageId: 'om_topic', larkThreadId: 'omt_topic' });
    const built = followUp('trg_topic', '回执');
    expect(built.content).toContain('OWN_TOPIC');
    expect(built.content).toContain('TOPIC_STARTER');
    expect(built.content).not.toContain('LOBBY_PRIVATE');
  });

  it('zero injection, raw commands and API-only chats stay unchanged', async () => {
    say('om_answer', '不用', T0 + 1_000);
    const none = buildFollowUpCliInput('raw', SESSION, { larkAppId: APP, chatId: CHAT, turnId: 'trg_none', cliId: 'codex', promptInjection: 'none' });
    expect(none.content).toBe('raw');
    expect(buildGroupContextBridgeInput('/compact', SESSION, { larkAppId: APP, chatId: CHAT, turnId: 'trg_cmd', cliId: 'codex' })).toBe('/compact');
    const api = buildFollowUpCliInput('raw', SESSION, { larkAppId: APP, chatId: 'http_async_x', turnId: 'trg_api', cliId: 'codex' });
    expect(api.content).not.toContain('shared_group_context');
    await setGroupContextSettings(APP, CHAT, { enabled: false }, dataDir);
    expect(followUp('trg_off', '回执').content).not.toContain('shared_group_context');
  });
});

describe('delivery receipt sourceMessageId is consistent across turn sources', () => {
  it('receiptOptionsForSend carries delegated sourceMessageId for non-om turns', () => {
    const delegated = receiptOptionsForSend({
      originSessionId: SESSION, sessionId: SESSION,
      originTurnId: 'trg_proposal_1', originSourceMessageId: 'om_user_question',
      sessionChatId: CHAT,
    });
    expect(delegated.receiptCorrelation).toEqual({
      sessionId: SESSION, turnId: 'trg_proposal_1', sourceMessageId: 'om_user_question',
    });

    const into = receiptOptionsForSend({
      originSessionId: SESSION, sessionId: SESSION,
      originTurnId: 'trg_proposal_1', originSourceMessageId: 'om_user_question',
      sessionChatId: CHAT, sendInto: 'om_topic_root',
    });
    expect(into.receiptPublicationOrigin).toEqual({
      sessionId: SESSION, turnId: 'trg_proposal_1', sourceMessageId: 'om_user_question', chatId: CHAT,
    });

    const plain = receiptOptionsForSend({
      originSessionId: SESSION, sessionId: SESSION,
      originTurnId: 'trg_plain_1', sessionChatId: CHAT,
    });
    expect(plain.receiptCorrelation).toEqual({ sessionId: SESSION, turnId: 'trg_plain_1' });
  });

  it('host-side acceptHostEventRequest fills missing sourceMessageId on delivery receipts', () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'secret', pluginGrants: {} });
    claimEventJournal(APP, dataDir);
    const res = acceptHostEventRequest({
      op: 'delivery',
      appId: APP,
      operation: 'send',
      messageId: 'om_sent_reply',
      chatId: CHAT,
      messageType: 'interactive',
      correlation: { sessionId: SESSION, turnId: 'trg_proposal_2' },
    }, (sid, tid) => (sid === SESSION && tid === 'trg_proposal_2' ? 'om_delegated_src' : undefined));
    expect(res.status).toBe(200);
    const sender = ownedEventJournal(APP).confirmedSender(CHAT, 'om_sent_reply');
    expect(sender?.sourceMessageId).toBe('om_delegated_src');
    expect(sender?.turnId).toBe('trg_proposal_2');
  });
});

describe('session conversation', () => {
  it('maps chat-scope sessions to the main chat and topic sessions to their topic', () => {
    expect(groupContextConversationForSession({ scope: 'chat', rootMessageId: 'om_first' })).toEqual({ scope: 'main' });
    expect(groupContextConversationForSession({ scope: 'thread', rootMessageId: 'om_t', larkThreadId: 'omt_t' })).toEqual({ scope: 'thread', rootId: 'om_t', threadId: 'omt_t' });
    // Legacy rows without a scope are topic sessions.
    expect(groupContextConversationForSession({ rootMessageId: 'om_t' })).toEqual({ scope: 'thread', rootId: 'om_t' });
  });
});

describe('local freezer', () => {
  const row = (messageId: string, text: string, seq: number) => ({
    messageId, text, seq, createTime: '100', chatId: 'oc_room', senderId: 'ou_user',
    senderType: 'user' as const, msgType: 'text', conversationScope: 'main' as const,
  });
  function fixture(overrides: Partial<GroupContextPreparationDeps> & { journalGap?: () => string | undefined } = {}) {
    let prepared: any;
    const writes: any[] = [];
    const freeze = createLocalGroupContextFreezer({
      settings: () => ({ enabled: true, maxContextChars: 12_000 }),
      readPrepared: () => prepared,
      writePrepared: value => { writes.push(value); return (prepared ??= value); },
      readLocal: () => ({ messages: [row('om_1', 'covered', 1), row('om_2', 'fresh', 2)], incomplete: false }),
      deliveredSeqs: () => [1],
      now: () => 250,
      ...overrides,
    });
    return { freeze, writes, setPrepared: (value: any) => { prepared = value; } };
  }
  const request = { appId: 'cli_a', chatId: 'oc_room', turnId: 'trg_1', query: '', createTime: 200, scope: 'main' as const, sessionId: 's', epoch: 'e' };

  it('renders only what this conversation was not yet given', () => {
    const { freeze } = fixture();
    const result = freeze(request);
    expect(result?.body).toContain('fresh');
    expect(result?.body).not.toContain('covered');
    expect(result?.includedSeqs).toEqual([2]);
    expect(result?.incomplete).toBe(false);
  });

  it('reuses a bundle prepared at admission and writes nothing', () => {
    const { freeze, writes, setPrepared } = fixture();
    setPrepared({ ...request, body: 'ADMITTED', includedSeqs: [], throughSeq: 0, incomplete: false, createdAt: 1 });
    expect(freeze(request)?.body).toBe('ADMITTED');
    expect(writes).toEqual([]);
  });

  it('marks a journal that may lag the chat as incomplete instead of hiding it', () => {
    const { freeze } = fixture({ journalGap: () => 'history_not_rechecked' });
    const result = freeze(request);
    expect(result?.incomplete).toBe(true);
    expect(result?.body).toContain('history_not_rechecked');
    expect(result?.body).toContain('fresh');
  });

  it('does nothing when sharing is off or the chat is not a group', () => {
    expect(fixture({ settings: () => ({ enabled: false, maxContextChars: 1 }) }).freeze(request)).toBeUndefined();
    expect(fixture().freeze({ ...request, chatId: 'http_async_1' })).toBeUndefined();
  });
});

describe('slash commands in local group background assembly', () => {
  it('freezes group background for model-turn slash commands like /resume-chat while skipping control commands', () => {
    say('om_bg_slash', '架构组确认：主网迁移周五晚上切流', T0 + 1_000);
    const resumeTurn = followUp('om_resume_1', '/resume-chat 请按最新进展继续');
    expect(resumeTurn.content).not.toContain(UNAVAILABLE);
    expect(resumeTurn.content).toContain('架构组确认：主网迁移周五晚上切流');

    const compactTurn = followUp('om_compact_1', '/compact');
    expect(compactTurn.content).not.toContain('架构组确认：主网迁移周五晚上切流');

    const toggleTurn = followUp('om_toggle_1', '/context-sharing off');
    expect(toggleTurn.content).not.toContain('架构组确认：主网迁移周五晚上切流');
  });
});
