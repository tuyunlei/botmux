import { getBotOpenId } from '../../../bot-registry.js';
import { addReaction, getMessageDetail, isCurrentBotInChat, removeReaction, replyMessage, sendMessage, updateMessage } from '../../../im/lark/client.js';
import type { EventV1 } from './contract.js';
import type { Proposal } from './proposal-contract.js';
import type { ProposalHost } from './proposals.js';

export function feishuProposalAction(appId: string): ProposalHost['action'] {
  return async (command: Extract<Proposal, { kind: 'action' }>, event: EventV1, id: string,
    authorized: () => boolean): Promise<Record<string, string> | undefined> => {
    if (event.scope.kind !== 'chat' || !await isCurrentBotInChat(appId, event.scope.id) || !authorized()) return;
    const chatId = event.scope.id;
    const threadId = event.scope.threadId;
    const data = event.data as { rootId?: string };
    const root = threadId ? data?.rootId ?? event.subject?.id : undefined;
    const correlation = { proposalId: id, sourceMessageId: event.subject?.kind === 'message' ? event.subject.id : undefined };
    const beforeWrite = () => {
      if (!authorized()) throw new Error('event_proposal_grant_revoked');
    };
    const { messageId } = command.target;
    if (command.type === 'message.send') {
      if (threadId) return;
      return { messageId: await sendMessage(appId, chatId, command.args.text!, 'text', id.slice(0, 48), undefined,
        { beforeWrite: async () => beforeWrite(), receiptCorrelation: correlation }) };
    }
    if (!messageId) return;
    const detail = async () => {
      const got = await getMessageDetail(appId, messageId, { userCardContent: false });
      const row = got?.items?.[0] ?? got?.message;
      if (row?.message_id !== messageId || row?.chat_id !== chatId || row?.deleted
        || (threadId ? row.thread_id !== threadId && messageId !== root : !!row.thread_id)) return;
      return row;
    };
    if (!await detail() || !authorized()) return;
    switch (command.type) {
      case 'message.reply':
        return { messageId: await replyMessage(appId, messageId, command.args.text!, 'text', !!threadId,
          id.slice(0, 48), undefined, { beforeWrite: async () => beforeWrite(), receiptCorrelation: correlation }) };
      case 'reaction.add': {
        const reactionId = await addReaction(appId, messageId, command.args.emoji!, beforeWrite);
        if (!reactionId) throw new Error('event_proposal_reaction_unconfirmed');
        return { messageId, reactionId };
      }
      case 'reaction.remove':
        await removeReaction(appId, messageId, command.args.reactionId!, beforeWrite);
        return { messageId, reactionId: command.args.reactionId! };
      case 'card.update': {
        const checkCard = async () => {
          const row = await detail();
          return row?.msg_type === 'interactive' && row?.sender?.sender_type === 'app'
            && [appId, getBotOpenId(appId)].filter(Boolean).includes(row.sender.id)
            && String(row.update_time) === command.args.revision;
        };
        if (!await checkCard()) return;
        const ack = await updateMessage(appId, messageId, command.args.card!, { returnAcknowledgement: true,
          receiptCorrelation: correlation, retry: false,
          beforeWrite: async () => {
            if (!await checkCard()) throw new Error('event_proposal_stale_card');
            beforeWrite();
          },
        });
        return { messageId, ...(ack?.update_time ? { revision: String(ack.update_time) } : {}) };
      }
    }
  };
}
