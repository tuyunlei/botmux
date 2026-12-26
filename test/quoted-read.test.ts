import { describe, it, expect, vi } from 'vitest';
import {
  assertQuotedDetailAllowed,
  buildMergeForwardRefetchOptions,
  isSessionMessageReadChatLocked,
  readQuotedMessages,
} from '../src/cli/quoted-read.js';
import { createContextLookupGuard } from '../src/services/context-lookup-guard.js';

function deps() {
  return {
    getMessageDetail: vi.fn(async (_app: string, id: string) => ({ items: [{ message_id: id, msg_type: 'image', create_time: '1700000000000', chat_id: 'oc_current', sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: '{"image_key":"image_key"}' } }] })),
    expandMergeForward: vi.fn(async () => ({ extraResources: [] })),
    resolveMergedCard: vi.fn(async () => null),
    downloadResources: vi.fn(async () => ({ attachments: [{ type: 'image' as const, path: '/attachments/img.jpg', name: 'img.jpg' }], needLogin: true })),
    decorate: vi.fn(async message => message),
  };
}

describe('quoted read execution', () => {
  it('retains normal single-message attachment downloads and raw body', async () => {
    const d = deps();
    const result = await readQuotedMessages('app', { messageIds: ['om_img'], batch: false, raw: true, download: true }, d);
    expect(result.messages[0]).toHaveProperty('createTime', expect.stringMatching(/T[0-9]{2}:[0-9]{2}:[0-9]{2}[+-][0-9]{2}:[0-9]{2}$/));
    expect(result.messages[0]).toMatchObject({ messageId: 'om_img', attachments: [{ path: '/attachments/img.jpg' }], needLogin: true, rawContent: '{"image_key":"image_key"}' });
    expect(d.downloadResources).toHaveBeenCalledTimes(1);
  });
  it('reads resources without downloading any bytes when requested', async () => {
    const d = deps();
    const result = await readQuotedMessages('app', { messageIds: ['om_img'], batch: false, raw: false, download: false }, d);
    expect(result.messages[0]).toMatchObject({ resources: [{ key: 'image_key' }], attachmentDownloadSkipped: true });
    expect(result.messages[0]).not.toHaveProperty('attachments');
    expect(d.downloadResources).not.toHaveBeenCalled();
  });
  it('keeps successful batch messages and returns failures by requested id', async () => {
    const d = deps();
    d.getMessageDetail.mockImplementation(async (_app, id) => {
      if (id === 'om_missing') return { items: [] };
      if (id === 'om_denied') throw new Error('permission denied');
      return { items: [{ message_id: id, msg_type: 'text', create_time: '1700000000000', chat_id: 'oc_current', sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: '{"text":"ok"}' } }] };
    });
    const result = await readQuotedMessages('app', { messageIds: ['om_ok', 'om_denied', 'om_missing'], batch: true, raw: false, download: false }, d);
    expect(result.messages).toHaveLength(1);
    expect(result.errors.map(error => error.messageId)).toEqual(['om_denied', 'om_missing']);
  });
  it('propagates single-message failures without converting them to empty success', async () => {
    const d = deps();
    d.getMessageDetail.mockRejectedValue(new Error('permission denied'));
    await expect(readQuotedMessages('app', { messageIds: ['om_denied'], batch: false, raw: false, download: false }, d)).rejects.toThrow('permission denied');
  });
  it('checks remote chat boundaries before rendering, downloading or decorating', async () => {
    const d = deps();
    await expect(readQuotedMessages('app', { messageIds: ['om_other'], batch: false, raw: true, download: true, currentChatId: 'oc_other' }, d)).rejects.toMatchObject({ exitCode: 2 });
    expect(d.downloadResources).not.toHaveBeenCalled();
    expect(d.decorate).not.toHaveBeenCalled();
  });
  it('enforces the progress policy on the message real chat, not the selected session', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValue({ items: [{ message_id: 'om_progress', msg_type: 'text', create_time: '1700000000000', chat_id: 'oc_progress', sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: '{"text":"PRIVATE_PROGRESS"}' } }] });
    const isChatBlocked = vi.fn(async (chatId?: string) => chatId === 'oc_progress');
    // The caller selected a non-blocked sibling session; the message still lives
    // in the progress group and must be refused before render/download.
    await expect(readQuotedMessages('app', { messageIds: ['om_progress'], batch: false, raw: true, download: true }, { ...d, isChatBlocked })).rejects.toMatchObject({ exitCode: 1 });
    expect(isChatBlocked).toHaveBeenCalledWith('oc_progress');
    expect(d.downloadResources).not.toHaveBeenCalled();
    expect(d.decorate).not.toHaveBeenCalled();
  });
  it('records a blocked real-chat message as a batch error without returning content', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValue({ items: [{ message_id: 'om_progress', msg_type: 'text', create_time: '1700000000000', chat_id: 'oc_progress', sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: '{"text":"PRIVATE_PROGRESS"}' } }] });
    const result = await readQuotedMessages('app', { messageIds: ['om_progress'], batch: true, raw: true, download: false }, { ...d, isChatBlocked: () => true });
    expect(result.messages).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
  });
  it('allows cross-chat merge-forward descendants linked to an authorized container under on-demand policy', async () => {
    const d = deps();
    const detail = { items: [
      { message_id: 'om_parent', msg_type: 'merge_forward', create_time: '1700000000000', chat_id: 'oc_current', body: { content: '{}' } },
      { message_id: 'om_nested', upper_message_id: 'om_parent', msg_type: 'merge_forward', create_time: '1700000000001', chat_id: 'oc_progress', body: { content: '{}' } },
      { message_id: 'om_child', upper_message_id: 'om_nested', msg_type: 'text', create_time: '1700000000002', chat_id: 'oc_other_progress', body: { content: '{"text":"CROSS_CHAT_FORWARD"}' } },
      { upper_message_id: 'om_parent', msg_type: 'text', create_time: '1700000000003', chat_id: 'oc_progress', body: { content: '{"text":"NO_ID_LEAF"}' } },
    ] };
    d.getMessageDetail.mockResolvedValue(detail);
    const guard = createContextLookupGuard({
      chatId: 'oc_current',
      readState: () => ({ policy: 'on-demand', generation: 'g1' }),
    });
    const result = await readQuotedMessages(
      'app',
      { messageIds: ['om_parent'], batch: false, raw: true, download: false, currentChatId: 'oc_current' },
      { ...d, isChatBlocked: guard.isChatBlocked },
    );
    expect(result.messages).toHaveLength(1);
    expect(d.expandMergeForward).toHaveBeenCalledTimes(1);
    expect(d.decorate).toHaveBeenCalledTimes(1);

    // The merge-forward secondary card refetch guard blocks restricted origin chats
    // while still permitting same-chat refetches.
    const mergeForwardOptions = d.expandMergeForward.mock.calls[0]?.[6];
    expect(mergeForwardOptions?.canRefetchSubMessage).toBeTypeOf('function');
    expect(await mergeForwardOptions!.canRefetchSubMessage!('oc_current')).toBe(true);
    expect(await mergeForwardOptions!.canRefetchSubMessage!('oc_progress')).toBe(false);
    expect(await mergeForwardOptions!.canRefetchSubMessage!(undefined)).toBe(false);
  });

  it('rejects orphan, cyclic, or mismatched-root items inside a merge-forward detail', async () => {
    const isChatBlocked = vi.fn(async () => false);
    const baseRoot = { message_id: 'om_parent', msg_type: 'merge_forward', create_time: '1700000000000', chat_id: 'oc_open', body: { content: '{}' } };
    for (const badDetail of [
      // Orphan without upper_message_id
      { items: [baseRoot, { message_id: 'om_orphan', msg_type: 'text', chat_id: 'oc_progress', body: { content: '{"text":"ORPHAN"}' } }] },
      // Orphan pointing to an unrelated parent outside the container tree
      { items: [baseRoot, { message_id: 'om_orphan', upper_message_id: 'om_foreign', msg_type: 'text', chat_id: 'oc_progress', body: { content: '{"text":"ORPHAN"}' } }] },
      // Cycle disconnected from root
      { items: [
        baseRoot,
        { message_id: 'om_a', upper_message_id: 'om_b', msg_type: 'merge_forward', chat_id: 'oc_progress', body: { content: '{}' } },
        { message_id: 'om_b', upper_message_id: 'om_a', msg_type: 'merge_forward', chat_id: 'oc_progress', body: { content: '{}' } },
      ] },
      // Mismatched root message_id
      { items: [{ ...baseRoot, message_id: 'om_other_root' }] },
    ]) {
      const d = deps();
      d.getMessageDetail.mockResolvedValue(badDetail);
      await expect(readQuotedMessages(
        'app',
        { messageIds: ['om_parent'], batch: false, raw: true, download: false },
        { ...d, isChatBlocked },
      )).rejects.toMatchObject({ exitCode: 1 });
      expect(d.expandMergeForward).not.toHaveBeenCalled();
      expect(d.decorate).not.toHaveBeenCalled();
    }
  });

  it('still rejects direct quoted lookup of a merge-forward container living in a blocked or foreign chat', async () => {
    const detail = { items: [
      { message_id: 'om_foreign_mf', msg_type: 'merge_forward', create_time: '1700000000000', chat_id: 'oc_other', body: { content: '{}' } },
      { message_id: 'om_child', upper_message_id: 'om_foreign_mf', msg_type: 'text', create_time: '1700000000001', chat_id: 'oc_current', body: { content: '{"text":"CHILD"}' } },
    ] };
    await expect(assertQuotedDetailAllowed('om_foreign_mf', detail, {
      currentChatId: 'oc_current',
      isChatBlocked: chatId => chatId !== 'oc_current',
    })).rejects.toMatchObject({ exitCode: 2 });
    await expect(assertQuotedDetailAllowed('om_foreign_mf', detail, {
      isChatBlocked: chatId => chatId === 'oc_other',
    })).rejects.toMatchObject({ exitCode: 1 });
  });

  it('locks personal assistant sessions to the current chat even under normal policy for both history and quoted', async () => {
    expect(isSessionMessageReadChatLocked({ policy: 'normal' })).toBe(false);
    expect(isSessionMessageReadChatLocked({ policy: 'on-demand' })).toBe(true);
    expect(isSessionMessageReadChatLocked({ policy: 'normal', remoteRunnerSessionTool: true })).toBe(true);
    expect(isSessionMessageReadChatLocked({ policy: 'normal', assistantOwnerOpenId: 'ou_owner' })).toBe(true);

    const guard = createContextLookupGuard({
      chatId: 'oc_assistant_dm',
      readState: () => ({ policy: 'normal' }),
    });
    const chatLocked = isSessionMessageReadChatLocked({
      policy: guard.policy,
      assistantOwnerOpenId: 'ou_owner',
    });
    const access = {
      currentChatId: chatLocked ? 'oc_assistant_dm' : undefined,
      isChatBlocked: guard.isChatBlocked,
    };

    // Container inside the assistant's own chat with a cross-chat forwarded card is allowed,
    // while secondary sub-card refetch against another user's DM is blocked.
    const forwardedFromOtherDm = {
      items: [
        { message_id: 'om_mf', msg_type: 'merge_forward', chat_id: 'oc_assistant_dm', body: { content: '{}' } },
        { message_id: 'om_sub_card', upper_message_id: 'om_mf', msg_type: 'interactive', chat_id: 'oc_other_user_dm', body: { content: '{}' } },
      ],
    };
    await expect(assertQuotedDetailAllowed('om_mf', forwardedFromOtherDm, access)).resolves.toMatchObject({ message_id: 'om_mf' });
    const refetchOptions = buildMergeForwardRefetchOptions(access);
    expect(await refetchOptions!.canRefetchSubMessage!('oc_assistant_dm')).toBe(true);
    expect(await refetchOptions!.canRefetchSubMessage!('oc_other_user_dm')).toBe(false);
    expect(await refetchOptions!.canRefetchSubMessage!(undefined)).toBe(false);

    // Direct container in another user's DM is refused with exitCode 2 even when policy is normal.
    const foreignContainer = {
      items: [{ message_id: 'om_other_mf', msg_type: 'merge_forward', chat_id: 'oc_other_user_dm', body: { content: '{}' } }],
    };
    await expect(assertQuotedDetailAllowed('om_other_mf', foreignContainer, access)).rejects.toMatchObject({ exitCode: 2 });
  });

  it('fails closed when policy is installed but the detail lacks a real chat id', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValue({ items: [{ message_id: 'om_missing_chat', msg_type: 'text', create_time: '1700000000000', body: { content: '{"text":"MISSING_CHAT_PRIVATE"}' } }] });
    await expect(readQuotedMessages('app', { messageIds: ['om_missing_chat'], batch: false, raw: true, download: false }, { ...d, isChatBlocked: async () => false }))
      .rejects.toMatchObject({ exitCode: 1 });
    expect(d.decorate).not.toHaveBeenCalled();
  });
});
