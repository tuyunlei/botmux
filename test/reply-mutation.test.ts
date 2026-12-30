import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMessageCommand } from '../src/cli/message.js';
import { mutateReply } from '../src/im/lark/reply-mutation.js';
import { noteLarkDeliveryTarget, rememberReply, takeLarkDeliveryTarget } from '../src/im/lark/delivery-target.js';
import { createReplyCard } from '../src/im/lark/md-card.js';
import { buildFeedbackElement, handleSkillFeedbackCardAction } from '../src/im/lark/skill-feedback-card.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import { getSkillFeedbackStore, __testOnly_closeSkillFeedbackStores } from '../src/services/skill-feedback-store.js';
import { withFeedbackWrite } from '../src/services/reply-mutation.js';
import { sentReply, stageSessionTurnInbound, recordSessionTurnInput, recordSessionTurnReplies, readSessionTurns } from '../src/services/session-turns.js';
import { getBot, registerBot } from '../src/bot-registry.js';
import { recallMessage, updateReplyBody } from '../src/im/lark/client.js';

let dir: string;
const origin = { sessionId: 'session', appId: 'cli_test', chatId: 'oc_chat', messageId: 'om_msg' };
const { appId, messageId, sessionId, chatId } = origin;
const turnId = 'om_turn';
const edit = { action: 'edit', text: '**replacement**' } as const;
const recall = { action: 'recall' } as const;
const patch = { action: 'patch', card: '{}' } as const;
const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'everyone' });
const card = (feedback = false) => createReplyCard([{ tag: 'markdown', content: 'original' },
  ...(feedback ? [buildFeedbackElement(policy)] : [])]);

// Shape observed in user_card_content for the isolated chat's ordinary reply.
function readback() {
  return { schema: '2.0', config: { enable_forward_interaction: false, streaming_mode: false, width_mode: 'fill' },
    body: { elements: [{ tag: 'markdown', element_id: '_2', content: 'original' }] as Record<string, any>[] } };
}

function feedbackReadback() {
  const live = readback();
  const row = buildFeedbackElement(policy) as Record<string, any>;
  let id = 3;
  for (const column of row.columns) {
    column.element_id = '_' + id++;
    for (const button of column.elements) {
      button.element_id = '_' + id++;
      delete button.behaviors;
    }
  }
  live.body.elements.push(row, { tag: 'hr', element_id: '_' + id },
    { tag: 'markdown', element_id: 'botmux_reply_footer', content: 'footer' });
  return live;
}

function fixture(overrides: Partial<Parameters<typeof rememberReply>[1]> = {}) {
  const input = { ...origin, turnId, sentAt: Date.now(), kind: 'final' as const, format: 'card' as const,
    custom: false, feedback: false, live: false, ...overrides };
  noteLarkDeliveryTarget(appId, messageId, { mode: 'thread', chatId, rootMessageId: 'om_root' });
  rememberReply(dir, { ...input, target: takeLarkDeliveryTarget(appId, messageId) });
  const item = { message_id: messageId, chat_id: chatId, root_id: 'om_root', deleted: false,
    sender: { sender_type: 'app', id: appId }, msg_type: input.format === 'card' ? 'interactive' : input.format,
    body: { content: JSON.stringify(card(input.feedback)) } };
  const api = { getMessageDetail: vi.fn(async () => ({ items: [item] })),
    updateMessage: vi.fn().mockResolvedValue(undefined), updateReplyBody: vi.fn().mockResolvedValue(undefined),
    recallMessage: vi.fn().mockResolvedValue('recalled') };
  return { api, item, run: (req: Parameters<typeof mutateReply>[2]) => mutateReply(dir, origin, req, api) };
}

async function withFeedback() {
  const store = await getSkillFeedbackStore(dir);
  await store.recordTurnDelivery({ botAppId: appId, platformAppId: appId, platform: 'lark',
    platformMessageId: messageId, sessionId, turnId, chatId, cardMode: 'feedback', status: 'delivered',
    content: 'original', baseCard: card(true), policy });
  return store;
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'reply-mutation-')); });
afterEach(async () => { await __testOnly_closeSkillFeedbackStores(); rmSync(dir, { recursive: true, force: true }); });

describe('message command', () => {
  it('edits and recalls an owned shared card when GET omits update_multi and assigns IDs', async () => {
    const { item, api, run } = fixture({ kind: 'auxiliary' });
    item.body.content = JSON.stringify(readback());
    expect(await run(edit)).toBe('edited');
    const patched = JSON.parse(api.updateMessage.mock.calls[0][2]);
    expect(patched.config.update_multi).toBe(true);
    expect(patched.body.elements[0].content).toContain('replacement');
    expect(await run(recall)).toBe('recalled');
    expect(api.recallMessage).toHaveBeenCalledOnce();
  });
  it.each([
    { config: { update_multi: false } },
    { body: { elements: [{ tag: 'button', element_id: '_2' }] } },
    { body: { elements: [{ tag: 'markdown', element_id: '_2x' }] } },
    { body: { elements: [{ tag: 'collapsible_panel', element_id: '_3', elements: [{ tag: 'form' }] }] } },
    { body: { elements: [{ tag: 'markdown', element_id: 'botmux_feedback_status' }] } },
  ])('refuses unsafe readback for both mutations %j', async change => {
    const { item, api, run } = fixture();
    item.body.content = JSON.stringify({ ...readback(), ...change });
    for (const req of [edit, recall]) await expect(run(req)).rejects.toThrow();
    expect(api.updateMessage).not.toHaveBeenCalled();
    expect(api.recallMessage).not.toHaveBeenCalled();
  });
  it('rebuilds callbacks from frozen feedback and keeps the final footer despite generated IDs', async () => {
    const { item, api, run } = fixture({ feedback: true });
    await withFeedback();
    const live = feedbackReadback();
    item.body.content = JSON.stringify(live);
    await run(edit);
    const patched = JSON.parse(api.updateMessage.mock.calls[0][2]);
    expect(patched.config.update_multi).toBe(true);
    expect(patched.body.elements).toContainEqual(buildFeedbackElement(policy));
    expect(patched.body.elements.at(-1)).toEqual(live.body.elements.at(-1));
    await run(recall);
    expect(api.recallMessage).toHaveBeenCalledOnce();
  });
  it('rejects a foreign control even with the same feedback column count and generated ID', async () => {
    const { item, api, run } = fixture({ feedback: true });
    await withFeedback();
    const live = feedbackReadback();
    live.body.elements[1].columns[0].elements[0].tag = 'select_static';
    item.body.content = JSON.stringify(live);
    for (const req of [edit, recall]) await expect(run(req)).rejects.toThrow();
    expect(api.updateMessage).not.toHaveBeenCalled();
    expect(api.recallMessage).not.toHaveBeenCalled();
  });
  it('requires an explicit id and rejects routing overrides', async () => {
    for (const args of [['edit','body'], ['recall','--message-id',messageId,'body'],
      ['edit','--message-id',messageId,'--session-id','other'], ['edit','--message-id',messageId,'--bot','other']]) {
      await expect(parseMessageCommand(args)).rejects.toThrow();
    }
    writeFileSync(join(dir,'body'), edit.text);
    for (const args of [[edit.text], ['--content-file',join(dir,'body')]]) {
      expect(await parseMessageCommand(['edit','--message-id',messageId,...args])).toEqual({ ...edit, messageId });
    }
  });
  it('promotes the same live id only for its owner and keeps the final event after recall', async () => {
    const { run, api } = fixture({ live: true, kind: 'progress' });
    fixture({ sessionId: 'other' });
    await expect(run(edit)).rejects.toThrow();
    fixture();
    stageSessionTurnInbound(dir, sessionId, turnId, { messageId: turnId, text: 'question', via: 'lark', placement: { kind: 'chat' } });
    recordSessionTurnInput({ dataDir: dir, sessionId, turnId, input: 'question', cliId: 'codex' });
    recordSessionTurnReplies(dir, sessionId, turnId, [{ responseKind: 'final', messageId, at: Date.now(), text: 'original' }]);
    await run(edit);
    const history = () => readSessionTurns(dir, sessionId, 0, 1).turns[0].replies;
    expect(history()[0].text).toEqual(edit.text);
    const json = api.updateMessage.mock.calls[0][2];
    expect(JSON.parse(json).config.update_multi).toBe(true);
    expect(json).toContain('replacement');
    expect(json).not.toContain('original');
    await run(recall);
    fixture();
    expect(await run(recall)).toBe('already_recalled');
    expect(api.recallMessage).toHaveBeenCalledTimes(1);
    expect(history()).toMatchObject([{ messageId, responseKind: 'final' }]);
    expect(history()[0].text).not.toEqual(edit.text);
  });
  it.each(['text','post'] as const)('retains %s and sends PUT', async format => {
    const { run, api } = fixture({ format });
    await run(edit);
    expect(api.updateMessage).not.toHaveBeenCalled();
    expect(api.updateReplyBody.mock.calls[0].slice(0,3)).toEqual([appId,messageId,format]);
    const body = api.updateReplyBody.mock.calls[0][3];
    if (format === 'post') expect(JSON.stringify(JSON.parse(body))).toContain('replacement');
    else expect(body).toBe(edit.text);
  });
  it('rejects untracked management cards, foreign sessions and whole-card overwrites', async () => {
    const { api, run } = fixture();
    for (const req of [patch, edit, recall]) {
      for (const change of [{ sessionId: 'other' }, { messageId: 'om_admin' }, { appId: 'other' }]) {
        await expect(mutateReply(dir, { ...origin,...change }, req, api)).rejects.toThrow();
      }
    }
    await expect(run(patch)).rejects.toThrow();
    expect(api.getMessageDetail).not.toHaveBeenCalled();
  });
  it('only allows patch for a tracked custom card', async () => {
    const { api, run } = fixture({ custom: true, kind: 'progress' });
    await expect(run(edit)).rejects.toThrow();
    await run(patch);
    expect(api.updateMessage).toHaveBeenCalledTimes(1);
  });
  it.each([{ chat_id: 'other' }, { root_id: 'other' }, { sender: { id: 'other', sender_type: 'app' } },
    { msg_type: 'text' }, { message_id: 'om_other' }, { deleted: undefined }])('rejects readback mismatch %j', async change => {
    const { item, api, run } = fixture();
    Object.assign(item, change);
    await expect(run(recall)).rejects.toThrow();
    expect(api.recallMessage).not.toHaveBeenCalled();
  });
  it('uses the acknowledged topic root when it differs from the quoted parent', async () => {
    const target = { mode: 'quote' as const, chatId, rootMessageId: 'om_parent', providerRootId: 'om_actual' };
    rememberReply(dir, { ...origin, turnId, sentAt: Date.now(), target, live: false, custom: false,
      feedback: false, kind: 'final', format: 'card' });
    expect(sentReply(dir, appId, messageId)?.rootId).toBe('om_actual');
  });
  it('rejects feedback cards whose controls are incomplete and preserves the sent state', async () => {
    const { item, api, run } = fixture({ feedback: true });
    await withFeedback();
    item.body.content = JSON.stringify(card(false));
    await expect(run(edit)).rejects.toThrow();
    await expect(run(recall)).rejects.toThrow();
    expect(api.updateMessage).not.toHaveBeenCalled();
    expect(api.recallMessage).not.toHaveBeenCalled();
    expect(sentReply(dir, appId, messageId)?.recalled).toBe(0);
  });
  it('treats a provider tombstone as authoritative without issuing another DELETE', async () => {
    const { item, api, run } = fixture();
    item.deleted = true;
    expect(await run(recall)).toBe('already_recalled');
    expect(api.recallMessage).not.toHaveBeenCalled();
    expect(sentReply(dir, appId, messageId)?.recalled).toBe(1);
  });
  it('preserves feedback identity and refuses any reviewer rating', async () => {
    const { api, run } = fixture({ feedback: true });
    await expect(run(edit)).rejects.toThrow();
    const store = await withFeedback();
    const delivery = await store.findDeliveryByPlatformMessage('lark',appId,messageId);
    await run(edit);
    const result = JSON.parse(api.updateMessage.mock.calls[0][2]);
    expect(result.body.elements.at(-1)).toEqual(buildFeedbackElement(policy));
    expect(await store.findDeliveryByPlatformMessage('lark',appId,messageId)).toEqual(delivery);
    await store.recordFeedback({ platform: 'lark', platformAppId: appId, platformMessageId: messageId,
      operatorSubjectId: 'ou_other', result: policy.buttons[0].key, callbackKey: 'rating' });
    await expect(run(edit)).rejects.toThrow();
    await expect(run(recall)).rejects.toThrow();
    expect(api.recallMessage).not.toHaveBeenCalled();
    expect(api.updateMessage).toHaveBeenCalledTimes(1);
  });
  it('serializes provider writes and blocks late refresh and clicks after recall', async () => {
    const { api, run } = fixture({ feedback: true });
    const store = await withFeedback();
    let release!: () => void;
    api.recallMessage.mockImplementation(() => new Promise(resolve => { release = () => resolve('recalled'); }));
    const first = run(recall);
    await vi.waitFor(() => expect(api.recallMessage).toHaveBeenCalled());
    const second = expect(run(edit)).rejects.toThrow();
    const refresh = vi.fn();
    const queued = expect(withFeedbackWrite(dir,appId,messageId,refresh)).rejects.toThrow();
    const click = handleSkillFeedbackCardAction({ context: { open_message_id: messageId }, operator: { open_id: 'ou_x' },
      action: { value: { action: 'feedback_submit', result: policy.buttons[0].key } } }, appId,
      { store, binding: { dataDir: dir, answerMessageId: messageId } });
    release();
    await Promise.all([first, second, queued]);
    expect((await click).toast.type).toBe('error');
    expect(refresh).not.toHaveBeenCalled();
    expect(api.getMessageDetail).toHaveBeenCalledTimes(1);
  });
  it.each(['unknown','expired'])('keeps local state on %s recall', async status => {
    const { api, run } = fixture();
    api.recallMessage.mockResolvedValue(status);
    await expect(run(recall)).rejects.toThrow();
    expect(sentReply(dir,appId,messageId)?.recalled).toBe(0);
  });
});

describe('Lark writes', () => {
  it('uses SDK PUT with serialized text and post and distinguishes DELETE outcomes', async () => {
    const id = 'cli_write_test';
    registerBot({ larkAppId: id, larkAppSecret: 'fixture', cliId: 'claude-code' });
    const update = vi.fn().mockResolvedValue({ code: 0 });
    const remove = vi.fn();
    getBot(id).client = { im: { v1: { message: { update, delete: remove } } } } as any;
    for (const type of ['text','post'] as const) {
      await updateReplyBody(id,messageId,type,type === 'text' ? 'hello' : '{}',chatId,'');
      expect(update).toHaveBeenLastCalledWith({ path: { message_id: messageId }, data: {
        msg_type: type, content: type === 'text' ? '{"text":"hello"}' : '{}',
      } });
    }
    for (const [code,status] of [[0,'recalled'],[230011,'already_recalled'],[230009,'expired'],[undefined,'unknown']]) {
      remove.mockResolvedValueOnce({ code });
      expect(await recallMessage(id,messageId)).toBe(status);
    }
    remove.mockRejectedValueOnce(new Error('timeout'));
    expect(await recallMessage(id,messageId)).toBe('unknown');
  });
});
