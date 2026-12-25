/**
 * Under progress-only group context (#5961), no turn source injects cached
 * history message bodies; turns receive only progress metadata/hints while
 * delegated turns still carry their sourceMessageId on delivery receipts.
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
  bindGroupContextWorkerGeneration, hasPreparedGroupContext,
  readGroupContextDeliveryBinding, readPreparedGroupContext,
} from '../src/services/group-context-delivery-store.js';
import { groupContextEpoch, commitGroupContextDispatchIntoPayload } from '../src/services/group-context-prompt.js';
import {
  prepareTurnGroupBackground, groupContextConversationForSession, turnGroupBackgroundRequest, freezeGroupContextForTurn,
} from '../src/services/group-context-runtime.js';
import { isNonBackgroundCommand } from '../src/services/group-context.js';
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

const followUp = (turnId: string, prompt: string) => buildFollowUpCliInput(prompt, SESSION, {
  larkAppId: APP, chatId: CHAT, turnId, cliId: 'codex',
});

describe('every turn source uses progress-only group background (#5961)', () => {
  it('an agents-bridge turn omits raw history bodies and emits only the progress hint', () => {
    say('om_answer', '不用，上游服务可以先不管', T0 + 1_000);
    const first = followUp('trg_receipt_1', 'worker 回执：元数据超限报告已结算');
    expect(first.content).not.toContain(UNAVAILABLE);
    expect(first.content).not.toContain('不用，上游服务可以先不管');
    expect(first.content).not.toContain('om_answer');
    expect(first.content).not.toContain('<shared_group_context trust="untrusted"');
    expect(first.content).toContain('<shared_group_context>');

    const second = followUp('trg_receipt_2', 'PR 合并通知');
    expect(second.content).not.toContain('不用，上游服务可以先不管');
    expect(second.content).not.toContain(UNAVAILABLE);
  });

  it('keeps both trigger and Feishu message turns free of cached bodies', async () => {
    say('om_answer', '不用，上游服务可以先不管', T0 + 1_000);
    const first = followUp('trg_receipt_1', '回执');
    expect(first.content).not.toContain('不用，上游服务');
    say('om_new', '另外看下看板', T0 + 3_000);
    const prepared = await prepareTurnGroupBackground({
      appId: APP, chatId: CHAT, turnId: 'om_next_at', query: '怎么样了', createTime: T0 + 4_000,
      conversation: { scope: 'main' }, session: { sessionId: SESSION, nativeSessionId: NATIVE, cliId: 'codex' },
    });
    expect(prepared?.progress).toBeDefined();
    expect(prepared?.includedSeqs).toEqual([]);
    expect(prepared?.body).not.toContain('另外看下看板');
    expect(prepared?.body).not.toContain('不用，上游服务');
    const native = followUp('om_next_at', '怎么样了');
    expect(native.content).not.toContain('另外看下看板');
    expect(native.content).not.toContain('不用，上游服务');
  });

  it('a trigger turn prepares and binds a progress snapshot without storing raw message bodies', async () => {
    say('om_answer', '先暂停发布', T0 + 1_000);
    const prepared = await prepareTurnGroupBackground({
      appId: APP, chatId: CHAT, turnId: 'trg_author_1', query: '任务回执', createTime: T0 + 2_000,
      conversation: { scope: 'main' }, session: { sessionId: SESSION, nativeSessionId: NATIVE, cliId: 'codex' },
    });
    expect(prepared?.progress).toBeDefined();
    expect(prepared?.includedSeqs).toEqual([]);
    expect(prepared?.body).not.toContain('先暂停发布');

    const first = followUp('trg_author_1', '任务回执');
    const epoch = groupContextEpoch(SESSION, NATIVE, 'codex', 'trg_author_1');
    const bound = readGroupContextDeliveryBinding(APP, CHAT, 'trg_author_1', dataDir, epoch);
    expect(bound?.sessionId).toBe(SESSION);
    bindGroupContextWorkerGeneration(bound!, 1, dataDir);
    const payload = { content: first.content };
    commitGroupContextDispatchIntoPayload(payload, { ...bound!, workerGeneration: 1 }, dataDir);
    expect(hasPreparedGroupContext(APP, CHAT, 'trg_author_1', dataDir)).toBe(true);
    const dispatchBody = readPreparedGroupContext(APP, CHAT, 'trg_author_1', dataDir, bound?.epoch)?.dispatch?.body;
    expect(dispatchBody).not.toContain('先暂停发布');
    expect(payload.content).not.toContain('先暂停发布');
  });

  it('admission prepares progress metadata while local history freezing is disabled', async () => {
    say('om_a', '先安排蒸汽火车', T0 + 1_000);
    say('om_b', '更正：取消蒸汽火车，保留瀑布', T0 + 2_000);
    const facts = {
      appId: APP, chatId: CHAT, query: '最终方案', createTime: T0 + 5_000, conversation: { scope: 'main' as const },
      session: { sessionId: SESSION, nativeSessionId: NATIVE, cliId: 'codex' },
    };
    const admitted = await prepareTurnGroupBackground({ ...facts, turnId: 'trg_admitted' });
    const frozen = freezeGroupContextForTurn(turnGroupBackgroundRequest({ ...facts, turnId: 'trg_frozen' }));
    expect(admitted?.progress).toBeDefined();
    expect(admitted?.includedSeqs).toEqual([]);
    expect(admitted?.body).not.toContain('蒸汽火车');
    expect(frozen).toBeUndefined();
  });

  it('a topic session does not inject raw topic or lobby bodies', () => {
    say('om_topic', 'TOPIC_STARTER', T0 + 1_000);
    say('om_reply', 'OWN_TOPIC', T0 + 2_000, { conversationScope: 'thread', rootId: 'om_topic', threadId: 'omt_topic' });
    say('om_lobby', 'LOBBY_PRIVATE', T0 + 3_000);
    saveSessionRow({ scope: 'thread', rootMessageId: 'om_topic', larkThreadId: 'omt_topic' });
    const built = followUp('trg_topic', '回执');
    expect(built.content).not.toContain(UNAVAILABLE);
    expect(built.content).not.toContain('OWN_TOPIC');
    expect(built.content).not.toContain('TOPIC_STARTER');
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

describe('slash commands in progress-only group background assembly', () => {
  it('classifies model-turn slash commands separately from control commands without injecting raw bodies', () => {
    expect(isNonBackgroundCommand('/resume-chat 请按最新进展继续', { cliId: 'codex' })).toBe(false);
    expect(isNonBackgroundCommand('/compact', { cliId: 'codex' })).toBe(true);
    expect(isNonBackgroundCommand('/context-sharing off', { cliId: 'codex' })).toBe(true);

    say('om_bg_slash', '架构组确认：主网迁移周五晚上切流', T0 + 1_000);
    const resumeTurn = followUp('om_resume_1', '/resume-chat 请按最新进展继续');
    expect(resumeTurn.content).not.toContain(UNAVAILABLE);
    expect(resumeTurn.content).not.toContain('架构组确认：主网迁移周五晚上切流');

    const compactTurn = followUp('om_compact_1', '/compact');
    expect(compactTurn.content).not.toContain('架构组确认：主网迁移周五晚上切流');

    const toggleTurn = followUp('om_toggle_1', '/context-sharing off');
    expect(toggleTurn.content).not.toContain('架构组确认：主网迁移周五晚上切流');
  });
});
