import { createHash, randomUUID } from 'node:crypto';
import { meetingRefFromPush } from '../../../vc-agent/push-source.js';
import { normalizeGroupContextEvent } from '../../../services/group-context-ingest.js';
import { isGroupContextNoise, isUnavailableGroupContextCard, sanitizeGroupContextText } from '../../../services/group-context-content.js';
import { CARD_EVENT, type EventV1, type FeishuMessagePresentationV1 } from './contract.js';

const TYPES: Record<string, string> = {
  'im.message.receive_v1': 'message.received',
  'im.message.updated_v1': 'message.updated',
  'im.message.recalled_v1': 'message.recalled',
  'im.message.reaction.created_v1': 'reaction.created',
  'im.message.reaction.deleted_v1': 'reaction.deleted',
  'im.chat.member.bot.added_v1': 'member.bot.added',
  'im.chat.member.bot.deleted_v1': 'member.bot.deleted',
  'im.chat.member.user.added_v1': 'member.user.added',
  'im.chat.member.user.deleted_v1': 'member.user.deleted',
  'im.chat.member.user.withdrawn_v1': 'member.user.withdrawn',
  'im.chat.disbanded_v1': 'chat.disbanded',
  'im.chat.updated_v1': 'chat.updated',
  'im.chat.access_event.bot_p2p_chat_entered_v1': 'chat.p2p_entered',
  'drive.notice.comment_add_v1': 'document.comment.added',
  'vc.bot.meeting_invited_v1': 'meeting.invited',
  'vc.bot.meeting_activity_v1': 'meeting.activity',
  'vc.bot.meeting_ended_v1': 'meeting.ended',
  'vc.meeting.participant_meeting_joined_v1': 'meeting.participant.joined',
  [CARD_EVENT]: 'card.clicked',
};

export const MESSAGE_RECEIVED = 'im.message.receive_v1';
export const REACTION_CREATED = 'im.message.reaction.created_v1';
export const REACTION_DELETED = 'im.message.reaction.deleted_v1';
export const REACTION_EVENTS = new Set([
  REACTION_CREATED, REACTION_DELETED,
]);
export const SPARSE_MESSAGE_EVENTS = new Set([
  'im.message.updated_v1', 'im.message.recalled_v1',
  ...REACTION_EVENTS,
]);

function id(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) return;
  return n < 1e11 ? n * 1000 : n;
}

export function feishuMessageRevision(message: any): number | undefined {
  return timestamp(message?.update_time) ?? timestamp(message?.create_time);
}

const OMIT = /^(?:token|tokens|encrypt|encrypted|verification|verificationtoken|appsecret|clientsecret|secret|password|credentials?|authorization|cookies?|headers?|transportheaders|signature|nonce|appticket|encryptkey|apikey|privatekey|accesstoken|tenantaccesstoken|appaccesstoken|useraccesstoken|refreshtoken|durablerecovery|x(?:lark|feishu).*)$/i;

export function sanitizeProviderEvent(value: unknown, depth = 0): unknown {
  if (depth > 24) return null;
  if (Array.isArray(value)) return value.map(item => sanitizeProviderEvent(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !OMIT.test(key.replace(/[_-]/g, '')))
    .map(([key, child]) => [key, sanitizeProviderEvent(child, depth + 1)]));
}

function actor(value: any, actorType: unknown): EventV1['actor'] {
  const openId = id(value?.open_id);
  const userId = id(value?.user_id);
  const unionId = id(value?.union_id);
  const appId = id(value?.app_id);
  if (!openId && !userId && !unionId && !appId) return;
  const kind = actorType === 'app' || appId ? 'app'
    : actorType === 'user' || userId || unionId ? 'user' : 'unknown';
  return { kind, openId, userId, unionId, appId };
}

function messageResources(content: string | undefined): Array<{ kind: 'image' | 'file'; key: string }> {
  if (!content) return [];
  let parsed: any;
  try { parsed = JSON.parse(content); } catch { return []; }
  const resources = new Map<string, { kind: 'image' | 'file'; key: string }>();
  const visit = (node: any, depth: number) => {
    if (depth > 8 || !node || typeof node !== 'object' || resources.size >= 64) return;
    for (const [field, value] of Object.entries(node)) {
      if (resources.size >= 64) return;
      const key = id(value);
      const kind = field === 'image_key' ? 'image' : field === 'file_key' ? 'file' : undefined;
      if (key && kind) resources.set(`${kind}:${key}`, { kind, key });
      else visit(value, depth + 1);
    }
  };
  visit(parsed, 0);
  return [...resources.values()];
}

function meetingScopeId(event: any, meetingId: string | undefined): string | undefined {
  // Activity batches can contain multiple meetings. Delivering the whole
  // batch under the first meeting's grant would expose the other meetings.
  const items = event.meeting_activity_items ?? event.meeting_actitivty_items;
  if (Array.isArray(items) && items.some(item => {
    const candidate = id(item?.meeting?.id ?? item?.meeting?.meeting_id ?? item?.meeting_id);
    return !candidate || candidate !== meetingId;
  })) return;
  return meetingId;
}

export interface FeishuMessageLocation {
  chatId: string;
  threadId?: string;
  target?: {
    rootId?: string;
    chatType?: string;
    author?: EventV1["actor"];
  };
}

export function feishuEvent(
  appId: string, providerType: string, input: any, receivedAt: number,
  options: {
    botOpenId?: string;
    stableId?: string;
    provenance?: EventV1['provenance'];
    locateMessage?: (tenant: string, messageId: string) => FeishuMessageLocation | undefined;
    raw?: boolean;
    verifiedChatId?: string;
    messageSnapshot?: unknown;
  } = {},
): Omit<EventV1, 'seq'> | undefined {
  const ev = input?.event ?? input;
  const header = input?.header ?? input;
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;
  const claimedApp = id(header?.app_id);
  if (claimedApp && claimedApp !== appId) return;
  const tenantKey = id(header?.tenant_key) ?? id(ev.tenant_key);
  const source = { kind: 'feishu' as const, appId, tenantKey, botOpenId: options.botOpenId };
  const kind = TYPES[providerType] ?? 'provider.event';
  const snapshot = options.messageSnapshot as { message?: typeof ev; sender?: typeof ev } | undefined;
  const originalMessage = ev.message ?? ev;
  const message = snapshot?.message ?? originalMessage;
  const sender = snapshot?.sender ?? ev.sender;
  const isMessage = kind.startsWith('message.');
  const isReaction = kind.startsWith('reaction.');
  const isCard = providerType === CARD_EVENT;
  const messageId = id(isCard ? ev.context?.open_message_id ?? ev.open_message_id
    : isMessage || isReaction ? message.message_id : undefined);
  const location = messageId && SPARSE_MESSAGE_EVENTS.has(providerType)
    ? options.locateMessage?.(tenantKey ?? '', messageId) : undefined;
  const chatId = (isReaction ? location?.chatId : undefined) ?? options.verifiedChatId ?? id(isCard ? ev.context?.open_chat_id ?? ev.open_chat_id
    : isMessage || isReaction ? message.chat_id ?? ev.chat_id
      : kind.startsWith('member.') || kind.startsWith('chat.') ? ev.chat_id : undefined)
    ?? location?.chatId;
  let notice = ev.notice_meta ?? ev.noticeMeta;
  if (kind === 'document.comment.added' && typeof notice === 'string') {
    try { notice = JSON.parse(notice); } catch { notice = undefined; }
  }
  // The SDK flattens verification metadata into the event. A top-level
  // token can therefore be a verification secret, never a document ID.
  const docId = kind === 'document.comment.added'
    ? id(ev.file_token ?? ev.fileToken ?? ev.obj_token ?? notice?.file_token ?? notice?.obj_token ?? notice?.token)
    : undefined;
  const meeting = kind.startsWith('meeting.') ? meetingRefFromPush(input) : undefined;
  const meetingId = meetingScopeId(ev, id(meeting?.id));
  const threadId = isReaction ? location?.threadId : id(message.thread_id) ?? location?.threadId;
  const scope: EventV1['scope'] = chatId ? { kind: 'chat', id: chatId, threadId }
    : docId ? { kind: 'document', id: docId }
      : meetingId ? { kind: 'meeting', id: meetingId } : { kind: 'unresolved' };
  const reactionId = id(ev.reaction_id);
  const commentId = id(ev.reply_id ?? notice?.reply_id ?? ev.comment_id ?? notice?.comment_id);
  const subject = isReaction && reactionId ? { kind: 'reaction', id: reactionId }
    : messageId ? { kind: 'message', id: messageId }
      : commentId && docId ? { kind: 'comment', id: commentId }
        : meetingId ? { kind: 'meeting', id: meetingId }
          : chatId ? { kind: 'chat', id: chatId } : undefined;
  const principal = sender?.sender_id ?? ev.operator_id ?? ev.operator?.operator_id ?? ev.operator
    ?? ev.user_id ?? ev.inviter?.id ?? notice?.from_user_id ?? (isCard ? { open_id: ev.open_id } : undefined);
  const revision = id(ev.event_id ?? header?.event_id ?? ev.uuid ?? header?.uuid);
  const operationTime = timestamp(ev.action_time ?? ev.recall_time ?? originalMessage.update_time ?? ev.invite_time ?? ev.event_time);
  // The receiver's header app_id and the reacting app's body app_id have
  // different meanings. A flattened payload cannot distinguish them.
  const reactionAppId = isReaction && ev.operator_type === 'app' && input?.header ? id(ev.app_id) : undefined;
  const reactor = reactionAppId ? { kind: 'app' as const, appId: reactionAppId }
    : actor(principal, sender?.sender_type === 'bot' ? 'app' : sender?.sender_type ?? ev.operator_type);
  const emoji = id(ev.reaction_type?.emoji_type);
  const reactorId = reactor?.openId ?? reactor?.userId ?? reactor?.unionId ?? reactor?.appId;
  const identity = providerType === MESSAGE_RECEIVED && messageId ? ['message', messageId]
    : revision ? ['provider', providerType, revision]
      : options.stableId ? ['claim', providerType, options.stableId]
        : reactionId && isReaction ? [providerType, reactionId]
          : isReaction && messageId && operationTime && emoji && reactorId
            ? [providerType, messageId, operationTime, emoji, reactor]
            : messageId && operationTime && isMessage ? [providerType, messageId, operationTime] : [randomUUID()];
  const content = typeof message.content === 'string' ? message.content : undefined;
  const createdAt = timestamp(message.create_time);
  const updatedAt = timestamp(message.update_time);
  const presentation = isMessage && chatId && messageId && content !== undefined ? ((): FeishuMessagePresentationV1 => {
    const projected = normalizeGroupContextEvent(appId, {
      message: { ...message, message_id: messageId, chat_id: chatId }, sender,
    }, { observeCardRevision: false });
    if (!projected) return { kind: 'runtime' };
    const display = { ...projected, senderType: projected.senderType === 'app' ? 'bot' as const : projected.senderType };
    if (isGroupContextNoise(display) || isUnavailableGroupContextCard(display)) return { kind: 'runtime' };
    return {
      kind: 'content',
      text: sanitizeGroupContextText(projected.text),
      rawText: projected.rawText === undefined ? undefined : sanitizeGroupContextText(projected.rawText),
      mentions: projected.mentions,
      resources: projected.resourceRefs,
      cardProjected: projected.cardContentVersion !== undefined || undefined,
    };
  })() : undefined;
  const data = isMessage ? {
    messageId, type: id(message.message_type), parentId: id(message.parent_id), rootId: id(message.root_id),
    chatType: id(message.chat_type), createdAt, updatedAt, presentation,
    content, mentions: Array.isArray(message.mentions) ? message.mentions.map((mention: any) => ({
      key: id(mention?.key), name: id(mention?.name), actor: actor(mention?.id, mention?.id?.app_id ? 'app' : undefined),
    })) : undefined,
    resources: messageResources(content),
    sparse: content === undefined,
  } : isReaction ? {
    messageId, reactionId, emoji, target: location?.target, operation: kind.split('.')[1],
    sparse: !chatId || !emoji || (!reactionId && !reactorId),
  } : isCard ? { messageId, tag: id(ev.action?.tag) }
    : meeting ? { ...(meetingId ? { meeting } : { sparse: true }) }
      : kind.startsWith('member.') ? {
        members: Array.isArray(ev.users) ? ev.users.map((user: any) => actor(user?.user_id ?? user, 'user')) : undefined,
      } : kind === 'document.comment.added' ? {
        documentId: docId, commentId: id(ev.comment_id ?? notice?.comment_id),
        replyId: id(ev.reply_id ?? notice?.reply_id), fileType: id(ev.file_type ?? notice?.file_type ?? notice?.obj_type),
      } : kind === 'chat.disbanded' ? {} : sanitizeProviderEvent(ev);
  return {
    schemaVersion: 1,
    // History responses omit tenant_key. Message IDs identify the same
    // Feishu resource from either transport within the receiving app.
    id: createHash('sha256').update(JSON.stringify([appId, ...identity])).digest('hex'),
    source, scope, kind, providerType,
    occurredAt: operationTime ?? timestamp(providerType === 'im.message.updated_v1'
      ? header?.create_time : message.create_time ?? header?.create_time),
    receivedAt, provenance: options.provenance ?? 'live',
    partition: JSON.stringify([appId, scope.kind, 'id' in scope ? scope.id : tenantKey]),
    actor: reactor,
    subject, data,
    ...(options.raw ? { raw: isCard ? { context: sanitizeProviderEvent(ev.context), operator: sanitizeProviderEvent(ev.operator),
      action: { tag: id(ev.action?.tag) } } : sanitizeProviderEvent(ev) } : {}),
  };
}
