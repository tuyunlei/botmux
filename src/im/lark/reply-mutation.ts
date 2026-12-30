import { isDeepStrictEqual } from 'node:util';
import { withLiveLarkRead } from './transport/hooks.js';
import { sentReply, correctSentReply } from '../../services/session-turns.js';
import { withReplyWrite } from '../../services/reply-mutation.js';
import { buildImageCardElements, createReplyCard } from './md-card.js';
import { buildPostMessageContent } from './send-format.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from './turn-reply-card-size.js';
import { getSkillFeedbackStore } from '../../services/skill-feedback-store.js';
import { getMessageDetail, observeConfirmedRecall, recallMessage, updateMessage, updateReplyBody } from './client.js';

type Origin = { appId: string; sessionId: string; chatId: string; messageId: string };
type Request = { action: 'edit'; text: string } | { action: 'recall' } | { action: 'patch'; card: string };
type Card = Record<string, any>;
const transport = { getMessageDetail, recallMessage, updateMessage, updateReplyBody };

// Lark assigns IDs to anonymous elements. An ID alone never identifies a safe tag.
function anonymous(element: Card): boolean {
  return element.element_id === undefined
    || (typeof element.element_id === 'string' && /^_\d+$/.test(element.element_id));
}

function displayOnly(element: Card): boolean {
  return ['markdown','hr','table','code_block','collapsible_panel','plain_text'].includes(element?.tag)
    && !element.behaviors?.length
    && (element.elements === undefined || (Array.isArray(element.elements) && element.elements.every(displayOnly)));
}

function matchesFeedback(live: Card, frozen: Card): boolean {
  return live.tag === 'column_set' && frozen.tag === 'column_set'
    && Array.isArray(live.columns) && Array.isArray(frozen.columns)
    && live.columns.length === frozen.columns.length && live.columns.length > 0
    && live.columns.every((column: Card, i: number) => {
      const original = frozen.columns[i];
      if (column?.tag !== 'column' || !anonymous(column) || original?.tag !== 'column'
        || !anonymous(original) || !Array.isArray(column.elements) || !Array.isArray(original.elements)
        || !column.elements.length || column.elements.length !== original.elements.length) return false;
      return column.elements.every((button: Card, j: number) => {
        const expected = original.elements[j];
        return button?.tag === 'button' && anonymous(button) && expected?.tag === 'button'
          && button.text?.content === expected.text?.content && !button.disabled
          && (!button.behaviors?.length || isDeepStrictEqual(button.behaviors, expected.behaviors));
      });
    });
}

async function replacementCard(dir: string, origin: Origin, row: NonNullable<ReturnType<typeof sentReply>>,
  content: string, text?: string) {
  const unsupported = () => new Error('无法完整保留原卡控件，请另发更正');
  let live: Card;
  try { live = JSON.parse(content); } catch { throw unsupported(); }
  const elements: Card[] = live?.body?.elements;
  // Only reached for an owned, editable, non-custom sent_replies card. The
  // shared reply builder sets update_multi, but user_card_content can omit it.
  if (live?.schema !== '2.0' || !live.config || typeof live.config !== 'object' || Array.isArray(live.config)
    || (live.config.update_multi !== undefined && live.config.update_multi !== true) || !Array.isArray(elements)) {
    throw new Error('无法验证共享卡片格式');
  }
  const feedback = elements.filter(e => e.element_id === 'botmux_feedback');
  if (elements.some(e => e.element_id === 'botmux_feedback_status')) throw new Error('已有用户评价，不能编辑或撤回');
  if (feedback.length !== row.feedback || live.header) throw unsupported();
  const body = text ? buildImageCardElements(text, [], process.cwd(), 'disabled') : [];
  const card = createReplyCard(body);
  // Readback omits callback behaviors. Restore feedback from the frozen
  // delivery, never accept control definitions from the replacement body.
  for (const e of elements) {
    if (e.element_id === 'botmux_feedback') {
      body.push(e);
      continue;
    }
    if (e.element_id === 'botmux_turn_status') body.unshift(e);
    else if (['botmux_reply_footer', 'botmux_turn_process', 'botmux_turn_usage'].includes(e.element_id)) {
      body.push({ tag: 'hr' }, e);
    } else if (!anonymous(e) && !/^botmux_md_h[12]_\d+$/.test(e.element_id)) throw unsupported();
    if (!displayOnly(e)) throw unsupported();
  }
  if (!row.feedback) return card;
  const store = await getSkillFeedbackStore(dir);
  const delivery = await store.findDeliveryByPlatformMessage('lark', origin.appId, origin.messageId);
  if (!delivery?.policy || !delivery.baseCard || delivery.sessionId !== origin.sessionId || delivery.turnId !== row.turnId
    || delivery.chatId !== origin.chatId || delivery.cardMode !== 'feedback') throw unsupported();
  // Existing Supabase RPC deployments expose the event list only.
  const rated = store.hasFeedbackForDelivery ? await store.hasFeedbackForDelivery(delivery.deliveryId)
    : (await store.listFeedbackEvents()).some(e => e.type === 'feedback.revised' && e.data.deliveryId === delivery.deliveryId);
  if (rated) {
    throw new Error('已有用户评价，不能编辑或撤回');
  }
  const template = delivery.baseCard as Card;
  const control = template.body?.elements?.[0];
  if (control?.element_id !== 'botmux_feedback' || !matchesFeedback(feedback[0], control)) throw unsupported();
  body[body.indexOf(feedback[0])] = control;
  const { renderFeedbackCard } = await import('./skill-feedback-card.js');
  return renderFeedbackCard(card, delivery.policy);
}

export async function mutateReply(dir: string, origin: Origin, request: Request, api = transport) {
  const { appId, messageId, sessionId, chatId } = origin;
  if (request.action === 'edit' && !request.text.trim()) throw new Error('编辑正文不能为空');
  return withReplyWrite(dir, appId, messageId, () => withLiveLarkRead(async () => {
    const row = sentReply(dir, appId, messageId);
    if (!row || row.sessionId !== sessionId || row.chatId !== chatId) throw new Error('没有本会话的可信发送记录');
    if (row.recalled) {
      if (request.action === 'recall') return 'already_recalled';
      throw new Error('消息已撤回');
    }
    if (request.action === 'patch' ? !row.custom || row.feedback || row.format !== 'card' : !row.editable || row.custom) {
      throw new Error('不允许修改此类消息或仍在写入的卡片');
    }
    const detail = await api.getMessageDetail(appId, messageId, { signal: AbortSignal.timeout(10000) });
    const item = detail?.items?.length === 1 ? detail.items[0] : undefined;
    if (item?.message_id !== messageId || item.chat_id !== chatId || item.sender?.id !== appId
      || !['app', 'bot'].includes(item.sender.sender_type)
      || (item.sender.id_type && item.sender.id_type !== 'app_id')
      || (item.root_id === messageId ? '' : item.root_id || '') !== row.rootId
      || item.msg_type !== (row.format === 'card' ? 'interactive' : row.format)) throw new Error('飞书消息归属、话题或类型不符');
    if (item.deleted === true) {
      await observeConfirmedRecall(appId, messageId);
      correctSentReply(dir, appId, messageId, null);
      if (request.action === 'recall') return 'already_recalled';
      throw new Error('消息已撤回');
    }
    if (item.deleted !== false) throw new Error('无法确认消息状态');
    if (request.action === 'patch') {
      await api.updateMessage(appId, messageId, request.card, { retry: false });
      return 'patched';
    }
    const card = row.format === 'card'
      ? await replacementCard(dir, origin, row, item.body?.content, request.action === 'edit' ? request.text : undefined)
      : undefined;
    if (request.action === 'recall') {
      const result = await api.recallMessage(appId, messageId);
      if (result === 'expired') throw new Error('撤回已过期');
      if (result === 'unknown') throw new Error('撤回结果未知，请先回读消息');
      correctSentReply(dir, appId, messageId, null);
      return result;
    }
    if (row.format === 'card') {
      const json = JSON.stringify(card);
      if (turnReplyCardRequestBytes(json, chatId) > TURN_REPLY_CARD_MAX_BYTES) throw new Error('卡片超过飞书限制');
      await api.updateMessage(appId, messageId, json, { retry: false });
    } else {
      await api.updateReplyBody(appId, messageId, row.format,
        row.format === 'post' ? buildPostMessageContent(request.text) : request.text, chatId, row.rootId);
    }
    correctSentReply(dir, appId, messageId, request.text);
    return 'edited';
  }));
}
