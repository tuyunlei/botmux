import { formatAgentTime } from '../utils/agent-time.js';
import { agentTimeZone } from '../services/agent-time-zone.js';
import { getQuotedMessageDetail, renderQuotedMessage, type ExpandMergeForwardFn, type ResolveMergedCardFn, type RenderedQuotedMessage } from './quoted-render.js';
import { mapHistoryReads } from './history-read.js';
import { withMessageReadContext } from '../im/lark/message-read-context.js';
import type { MergeForwardOptions } from '../im/lark/merge-forward.js';
import type { MessageResource } from '../im/lark/message-parser.js';
import type { LarkAttachment } from '../types.js';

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
  cardJson?: unknown;
  rawContent?: string;
  attachmentDownloadSkipped?: boolean;
};

export interface QuotedDetailAccessOptions {
  /** Remote / on-demand / assistant sessions may only read messages in their current chat. */
  currentChatId?: string;
  /** Authoritative per-chat policy check for the queried container (and non-merge-forward items). */
  isChatBlocked?: (chatId: string | undefined) => boolean | Promise<boolean>;
}

/** Whether a CLI message-read command (`botmux quoted` / `botmux history`) must
 *  lock container lookups and secondary sub-card refetches to the session chat. */
export function isSessionMessageReadChatLocked(input: {
  policy: 'normal' | 'on-demand' | 'strict';
  assistantOwnerOpenId?: string;
  remoteRunnerSessionTool?: boolean;
}): boolean {
  return input.policy === 'on-demand'
    || Boolean(input.remoteRunnerSessionTool)
    || Boolean(input.assistantOwnerOpenId);
}

/** Build the `MergeForwardOptions` secondary refetch guard aligned with
 *  `currentChatId` and `isChatBlocked`. */
export function buildMergeForwardRefetchOptions(
  options: QuotedDetailAccessOptions,
): MergeForwardOptions | undefined {
  if (options.currentChatId === undefined && !options.isChatBlocked) return undefined;
  return {
    canRefetchSubMessage: async (originChatId?: string) => {
      if (options.currentChatId !== undefined && originChatId !== options.currentChatId) return false;
      if (options.isChatBlocked && await options.isChatBlocked(originChatId)) return false;
      return true;
    },
  };
}

export async function assertMessageOriginsAllowed(
  items: unknown[], isChatBlocked?: (chatId: string | undefined) => boolean | Promise<boolean>,
) {
  if (!isChatBlocked) return;
  const origins = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('chat_id' in item) || typeof item.chat_id !== 'string' || !item.chat_id) {
      throw Object.assign(new Error('Context Sharing: 无法确认消息来源群，拒绝读取原文或附件。请用户补充必要信息。'), { exitCode: 1 });
    }
    origins.add(item.chat_id);
  }
  for (const chatId of origins) {
    if (await isChatBlocked(chatId)) {
      throw Object.assign(new Error('Context Sharing: 该消息所在群不允许读取原文或下载附件。请用户补充必要信息。'), { exitCode: 1 });
    }
  }
}

function assertMergeForwardDescendantTree(rootMessageId: string, descendants: unknown[]): void {
  const parentById = new Map<string, string>();
  const normalized: Array<{ messageId?: string; upperMessageId: string }> = [];
  for (const item of descendants) {
    if (!item || typeof item !== 'object') {
      throw Object.assign(new Error('无法确认转发消息来源'), { exitCode: 1 });
    }
    const record = item as { message_id?: unknown; upper_message_id?: unknown };
    const upperMessageId = typeof record.upper_message_id === 'string' ? record.upper_message_id : '';
    if (!upperMessageId) {
      throw Object.assign(new Error('无法确认转发消息来源'), { exitCode: 1 });
    }
    const messageId = typeof record.message_id === 'string' && record.message_id ? record.message_id : undefined;
    if (messageId) {
      if (messageId === rootMessageId || parentById.has(messageId)) {
        throw Object.assign(new Error('无法确认转发消息来源'), { exitCode: 1 });
      }
      parentById.set(messageId, upperMessageId);
    }
    normalized.push({ messageId, upperMessageId });
  }
  for (const entry of normalized) {
    let cursor: string | undefined = entry.upperMessageId;
    const visited = new Set<string>(entry.messageId ? [entry.messageId] : []);
    let reachedRoot = false;
    while (cursor) {
      if (cursor === rootMessageId) {
        reachedRoot = true;
        break;
      }
      if (visited.has(cursor)) break;
      visited.add(cursor);
      cursor = parentById.get(cursor);
    }
    if (!reachedRoot) {
      throw Object.assign(new Error('无法确认转发消息来源'), { exitCode: 1 });
    }
  }
}

/**
 * Authorize a `getMessageDetail` response before rendering, expansion, or
 * attachment download.
 *
 * - Fail-closed verifies `items[0]` exists and matches `messageId`.
 * - Enforces `currentChatId` and `isChatBlocked` on the container `items[0]`.
 * - For `merge_forward`, verifies every descendant in `items.slice(1)` links
 *   back to `messageId` via `upper_message_id` (rejecting orphans/cycles)
 *   without blocking on each descendant's historical source `chat_id` — once
 *   forwarded into an authorized chat, the container snapshot belongs to that
 *   chat's visibility boundary.
 * - For non-`merge_forward` responses, checks every item with `isChatBlocked`.
 */
export async function assertQuotedDetailAllowed(
  messageId: string,
  detail: { items?: any[] } | null | undefined,
  options: QuotedDetailAccessOptions = {},
): Promise<any> {
  const items = Array.isArray(detail?.items) ? detail.items : [];
  const rawMessage = items[0];
  if (!rawMessage || typeof rawMessage !== 'object') {
    throw new Error(`未找到消息 ${messageId}`);
  }
  if (rawMessage.message_id !== messageId) {
    throw Object.assign(new Error('无法确认转发消息来源'), { exitCode: 1 });
  }
  if (options.currentChatId !== undefined && rawMessage.chat_id !== options.currentChatId) {
    throw Object.assign(new Error('botmux quoted refused: message is outside the current session chat'), { exitCode: 2 });
  }
  if (rawMessage.msg_type === 'merge_forward') {
    await assertMessageOriginsAllowed([rawMessage], options.isChatBlocked);
    assertMergeForwardDescendantTree(messageId, items.slice(1));
  } else {
    await assertMessageOriginsAllowed(items, options.isChatBlocked);
  }
  return rawMessage;
}

export async function readQuotedMessages(
  appId: string,
  options: QuotedReadOptions,
  deps: {
    getMessageDetail: Parameters<typeof getQuotedMessageDetail>[2];
    expandMergeForward: ExpandMergeForwardFn;
    resolveMergedCard: ResolveMergedCardFn;
    downloadResources: (appId: string, messageId: string, resources: MessageResource[]) => Promise<{ attachments: LarkAttachment[]; needLogin?: boolean }>;
    decorate: (message: QuotedReadMessage) => Promise<unknown>;
    /** Authoritative per-chat policy check for the queried container (and
     *  secondary sub-card refetches). A missing/unprovable container chat id
     *  fails closed. */
    isChatBlocked?: (chatId: string | undefined) => boolean | Promise<boolean>;
  },
) {
  const timeZone = agentTimeZone(appId);
  return withMessageReadContext(async () => {
    const results = await mapHistoryReads(options.messageIds, async messageId => {
      try {
        const { detail, format } = await getQuotedMessageDetail(appId, messageId, deps.getMessageDetail);
        const detailAccess: QuotedDetailAccessOptions = {
          currentChatId: options.currentChatId,
          isChatBlocked: deps.isChatBlocked,
        };
        const rawMessage = await assertQuotedDetailAllowed(messageId, detail, detailAccess);
        const mergeForwardOptions = buildMergeForwardRefetchOptions(detailAccess);
        const message: QuotedReadMessage = await renderQuotedMessage(
          appId, rawMessage, deps.expandMergeForward, deps.resolveMergedCard, detail, undefined, format, mergeForwardOptions,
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
            const downloaded = await deps.downloadResources(appId, messageId, message.resources);
            message.attachments = downloaded.attachments;
            if (downloaded.needLogin) message.needLogin = true;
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
