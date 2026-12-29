import { formatAgentTime } from '../utils/agent-time.js';
import { agentTimeZone } from '../services/agent-time-zone.js';
import { getQuotedMessageDetail, renderQuotedMessage, type ExpandMergeForwardFn, type ResolveMergedCardFn, type RenderedQuotedMessage } from './quoted-render.js';
import { mapHistoryReads } from './history-read.js';
import { withMessageReadContext } from '../im/lark/message-read-context.js';
import type { MessageResource } from '../im/lark/message-parser.js';
import type { ResourceDownloadRefusal } from '../core/session-manager.js';
import type { LarkAttachment } from '../types.js';

export interface QuotedDownloadSender {
  senderType?: string;
  senderId?: string;
  senderAppId?: string;
}

interface QuotedReadOptions {
  messageIds: string[];
  batch: boolean;
  raw: boolean;
  download: boolean;
  /** Remote session tools may only read messages in their current chat. */
  currentChatId?: string;
}

export type QuotedReadMessage = RenderedQuotedMessage & {
  attachments?: LarkAttachment[];
  needLogin?: boolean;
  attachmentRefusals?: ResourceDownloadRefusal[];
  cardJson?: unknown;
  rawContent?: string;
  attachmentDownloadSkipped?: boolean;
};

export async function assertMessageOriginsAllowed(
  items: unknown[], isChatBlocked?: (chatId: string | undefined) => boolean | Promise<boolean>,
) {
  if (!isChatBlocked) return;
  const origins = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('chat_id' in item) || typeof item.chat_id !== 'string' || !item.chat_id) {
      throw Object.assign(new Error('BotMux 本地读取规则限制 (Context Sharing): 无法确认消息来源群，拒绝读取原文或附件。请用户补充必要信息。'), { exitCode: 1 });
    }
    origins.add(item.chat_id);
  }
  for (const chatId of origins) {
    if (await isChatBlocked(chatId)) {
      throw Object.assign(new Error('BotMux 本地读取规则限制 (Context Sharing): 该消息所在群不允许读取原文或下载附件。请用户补充必要信息。'), { exitCode: 1 });
    }
  }
}

export function currentChatOriginBlocker(
  currentChatId: string | undefined,
  fallback?: (chatId: string | undefined) => boolean | Promise<boolean>,
): ((chatId: string | undefined) => boolean | Promise<boolean>) | undefined {
  if (currentChatId === undefined) return fallback;
  return async chatId => chatId !== currentChatId || await fallback?.(chatId) === true;
}

// Only a single GET can vouch for an embedded copy. Never apply this
// exception to a history page, a batch of requested IDs or an unrelated root.
export async function authorizeDetail(
  items: any[], requested: string, chat: string | undefined,
  block: Parameters<typeof assertMessageOriginsAllowed>[1],
  blockCopy = block,
) {
  const root = items[0];
  const invalid = () => Object.assign(new Error('BotMux 本地读取规则限制：无法核实合并转发来源。'), { exitCode: 1 });
  if (root?.message_id !== requested) throw invalid();
  if (root.msg_type !== 'merge_forward') {
    await assertMessageOriginsAllowed(items, block);
    return;
  }
  // Preserve direct policy diagnostics before rejecting an unscoped tree.
  if (!chat || root.chat_id !== chat) await assertMessageOriginsAllowed(items, block);
  else await assertMessageOriginsAllowed([root], block);
  if (root.upper_message_id || root.deleted) throw invalid();
  const byId = new Map<string, any>();
  for (const row of items) {
    if (typeof row?.message_id !== 'string' || !row.message_id.trim() || byId.has(row.message_id)
      || typeof row.chat_id !== 'string' || !row.chat_id.trim() || row.deleted) throw invalid();
    byId.set(row.message_id, row);
  }
  const verified = new Set([requested]);
  for (const id of byId.keys()) {
    const path = new Set<string>();
    let cursor = id;
    while (!verified.has(cursor)) {
      if (path.has(cursor)) throw invalid();
      path.add(cursor);
      cursor = byId.get(cursor).upper_message_id;
      if (byId.get(cursor)?.msg_type !== 'merge_forward') throw invalid();
    }
    for (const key of path) verified.add(key);
  }
  if (chat && root.chat_id === chat) await assertMessageOriginsAllowed(items.slice(1), blockCopy);
}

export async function readQuotedMessages(
  appId: string,
  options: QuotedReadOptions,
  deps: {
    getMessageDetail: Parameters<typeof getQuotedMessageDetail>[2];
    expandMergeForward: ExpandMergeForwardFn;
    resolveMergedCard: ResolveMergedCardFn;
    downloadResources: (
      appId: string,
      messageId: string,
      resources: MessageResource[],
      sender?: QuotedDownloadSender,
    ) => Promise<{ attachments: LarkAttachment[]; needLogin?: boolean; refusals?: ResourceDownloadRefusal[] }>;
    decorate: (message: QuotedReadMessage) => Promise<unknown>;
    /** Authoritative per-chat policy check. When installed, every message and
     *  every merge-forward descendant must be allowed; a missing/unprovable
     *  real chat id fails closed. */
    isCopyBlocked?: (chatId: string | undefined) => boolean;
    isChatBlocked?: (chatId: string | undefined) => boolean | Promise<boolean>;
  },
) {
  const timeZone = agentTimeZone(appId);
  return withMessageReadContext(async () => {
    const results = await mapHistoryReads(options.messageIds, async messageId => {
      try {
        const { detail, format } = await getQuotedMessageDetail(appId, messageId, deps.getMessageDetail);
        const rawMessage = detail?.items?.[0];
        if (!rawMessage) throw new Error(`未找到消息 ${messageId}`);
        if (options.currentChatId !== undefined && rawMessage.chat_id !== options.currentChatId) {
          throw Object.assign(new Error('BotMux 本地读取规则限制: botmux quoted refused: message is outside the current session chat'), { exitCode: 2 });
        }
        await authorizeDetail(detail.items, messageId, options.currentChatId,
          currentChatOriginBlocker(options.currentChatId, deps.isChatBlocked),
          deps.isCopyBlocked ?? deps.isChatBlocked ?? (() => false));
        const message: QuotedReadMessage = await renderQuotedMessage(
          appId, rawMessage, deps.expandMergeForward, deps.resolveMergedCard, detail, undefined, format,
        );
        message.createTime = formatAgentTime(message.createTime, timeZone) ?? '';
        if (options.raw) {
          if (message.mergedStructuredContent !== undefined) {
            try { message.cardJson = JSON.parse(message.mergedStructuredContent); }
            catch { message.cardJson = message.mergedStructuredContent; }
          } else message.rawContent = rawMessage.body?.content ?? '';
        }
        delete message.mergedStructuredContent;
        if (message.resources.length) {
          if (options.download) {
            // Use the raw platform sender_type, not the display parser's
            // 'unknown' sentinel: a missing type must stay "unknown identity"
            // so resource policy keeps the human fallback (an absent type is
            // not proof of a non-human sender).
            const rawSenderType = rawMessage.sender?.sender_type ?? rawMessage.sender_type;
            const downloaded = await deps.downloadResources(appId, messageId, message.resources, {
              senderType: rawSenderType,
              senderId: message.senderId,
              senderAppId: rawMessage.sender?.app_id
                ?? (rawMessage.sender?.id_type === 'app_id' ? rawMessage.sender?.id : undefined)
                ?? rawMessage.sender_id?.app_id,
            });
            message.attachments = downloaded.attachments;
            if (downloaded.needLogin) message.needLogin = true;
            if (downloaded.refusals?.length) message.attachmentRefusals = downloaded.refusals;
          } else message.attachmentDownloadSkipped = true;
        }
        return { messageId, message: await deps.decorate(message) };
      } catch (error: any) {
        if (!options.batch) throw error;
        return { messageId, error: error.message ?? 'Message read failed' };
      }
    });
    return {
      messages: results.filter(result => result.error === undefined).map(result => result.message),
      errors: results.filter(result => result.error !== undefined).map(result => ({ messageId: result.messageId, error: result.error! })),
    };
  });
}
