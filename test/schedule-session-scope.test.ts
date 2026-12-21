import { describe, expect, it } from 'vitest';
import {
  assertCreateScope,
  assertTaskScope,
  assertUpdateScope,
  assertWorkingDirContainment,
  type SessionScope,
  type TaskScope,
} from '../src/core/schedule-session-scope.js';

const chatSession: SessionScope = {
  installationKey: 'inst-1',
  tenantKey: 'tenant-1',
  appId: 'cli_a',
  sessionId: 'sess-chat',
  scopeKind: 'chat',
  chatId: 'oc_1',
  rootMessageId: null,
  spaceKey: 'default:inst-1:cli_a:oc_1',
};

const threadSession: SessionScope = {
  ...chatSession,
  sessionId: 'sess-thread',
  scopeKind: 'thread',
  rootMessageId: 'om_root_1',
};

const baseTask: TaskScope = {
  taskId: 't-1',
  installationKey: 'inst-1',
  tenantKey: 'tenant-1',
  appId: 'cli_a',
  spaceKey: 'default:inst-1:cli_a:oc_1',
  targetChatId: 'oc_1',
  executionPosition: 'top-level',
  targetRootMessageId: null,
  workingDirCheck: 'allowed',
};

describe('schedule-session-scope', () => {
  it('enforces chat vs thread creation and rejects group upgrade from thread', () => {
    expect(assertCreateScope(chatSession, { targetChatId: 'oc_1', executionPosition: 'top-level', workingDirCheck: 'allowed' }).ok).toBe(true);
    expect(assertCreateScope(threadSession, { targetChatId: 'oc_1', executionPosition: 'topic', targetRootMessageId: 'om_root_1' }).ok).toBe(true);

    expect(assertCreateScope(threadSession, { targetChatId: 'oc_1', executionPosition: 'top-level' }))
      .toMatchObject({ ok: false, status: 403, code: 'group_scope_required' });
    expect(assertCreateScope(threadSession, { targetChatId: 'oc_1', executionPosition: 'topic', targetRootMessageId: 'om_other' }))
      .toMatchObject({ ok: false, status: 403, code: 'target_root_forbidden' });
    expect(assertCreateScope(threadSession, { targetChatId: 'oc_1', executionPosition: 'topic', targetRootMessageId: 'om_root_1', explicitGroupUpgrade: true }))
      .toMatchObject({ ok: false, status: 403, code: 'group_scope_required' });
  });

  it('hides cross-installation, cross-tenant, cross-app, cross-space, and foreign-thread tasks with 404', () => {
    expect(assertTaskScope(chatSession, baseTask, 'remove').ok).toBe(true);
    expect(assertTaskScope(chatSession, { ...baseTask, installationKey: 'inst-2' }, 'read')).toMatchObject({ ok: false, status: 404 });
    expect(assertTaskScope(chatSession, { ...baseTask, installationKey: undefined }, 'read')).toMatchObject({ ok: false, status: 404 });
    expect(assertTaskScope(chatSession, { ...baseTask, tenantKey: 'tenant-2' }, 'read')).toMatchObject({ ok: false, status: 404 });
    expect(assertTaskScope(chatSession, { ...baseTask, appId: 'cli_b' }, 'read')).toMatchObject({ ok: false, status: 404 });
    expect(assertTaskScope(chatSession, { ...baseTask, spaceKey: 'lane:other' }, 'read')).toMatchObject({ ok: false, status: 404 });
    expect(assertTaskScope(chatSession, { ...baseTask, targetChatId: 'oc_2' }, 'read')).toMatchObject({ ok: false, status: 404 });

    expect(assertTaskScope(chatSession, {
      ...baseTask,
      executionPosition: 'topic',
      targetRootMessageId: 'om_foreign',
      threadRootOwnership: 'foreign',
    }, 'pause')).toMatchObject({ ok: false, status: 404 });
    expect(assertTaskScope(chatSession, {
      ...baseTask,
      executionPosition: 'topic',
      targetRootMessageId: 'om_owned',
      threadRootOwnership: 'owned',
    }, 'pause').ok).toBe(true);
  });

  it('grants thread access only to its own root or its single activeRunAnchor, never sibling tasks', () => {
    const ownTopic: TaskScope = { ...baseTask, executionPosition: 'topic', targetRootMessageId: 'om_root_1' };
    const siblingGroup: TaskScope = { ...baseTask, taskId: 't-sibling', executionPosition: 'follow-active' };
    const anchoredGroup: TaskScope = {
      ...baseTask,
      taskId: 't-anchored',
      executionPosition: 'follow-active',
      activeRunAnchor: {
        installationKey: 'inst-1',
        appId: 'cli_a',
        chatId: 'oc_1',
        taskId: 't-anchored',
        spaceKey: chatSession.spaceKey,
        rootMessageId: 'om_root_1',
        active: true,
      },
    };
    expect(assertTaskScope(threadSession, ownTopic, 'update').ok).toBe(true);
    expect(assertTaskScope(threadSession, siblingGroup, 'read')).toMatchObject({ ok: false, status: 404 });
    expect(assertTaskScope(threadSession, anchoredGroup, 'pause').ok).toBe(true);
  });

  it('checks all effective chats, private recipients, outbound forbids, and before/after updates', () => {
    expect(assertCreateScope(chatSession, {
      targetChatId: 'oc_1',
      executionPosition: 'top-level',
      resultDelivery: { users: [], chats: ['oc_1', 'oc_other'] },
    })).toMatchObject({ ok: false, status: 403, code: 'target_chat_forbidden' });

    expect(assertCreateScope(chatSession, {
      targetChatId: 'oc_1',
      executionPosition: 'top-level',
      resultDelivery: { users: ['ou_unapproved'], chats: [] },
    })).toMatchObject({ ok: false, status: 403, code: 'private_recipient_forbidden' });

    expect(assertCreateScope(
      { ...chatSession, approvedPrivateRecipients: ['ou_ok'] },
      { targetChatId: 'oc_1', executionPosition: 'top-level', resultDelivery: { users: ['ou_ok'], chats: [] } },
    ).ok).toBe(true);

    expect(assertCreateScope(
      { ...chatSession, forbidOutbound: true },
      { targetChatId: 'oc_1', executionPosition: 'top-level', requireOutbound: true },
    )).toMatchObject({ ok: false, status: 403, code: 'outbound_forbidden' });

    expect(assertUpdateScope(
      chatSession,
      baseTask,
      { ...baseTask, targetChatId: 'oc_2' },
    )).toMatchObject({ ok: false, status: 403 });

    expect(assertUpdateScope(
      chatSession,
      { ...baseTask, externalDelegationCrossScope: true },
      { ...baseTask, externalDelegationCrossScope: false },
    )).toMatchObject({ ok: false, status: 403, code: 'external_delegation_cross_scope' });

    expect(assertUpdateScope(
      chatSession,
      { ...baseTask, targetChatId: 'oc_2' },
      baseTask,
    )).toMatchObject({ ok: false, status: 404 });
  });

  it('enforces private virtual provenance without sharing a bare constant and handles missing workdir safely', () => {
    const privSession: SessionScope = {
      ...chatSession,
      scopeKind: 'private_virtual',
      chatId: 'schedule-private:t-priv-a',
      spaceKey: 'private-virtual:inst-1:cli_a:schedule-private:t-priv-a',
    };
    const privA: TaskScope = {
      ...baseTask,
      taskId: 't-priv-a',
      targetChatId: 'schedule-private:t-priv-a',
      spaceKey: privSession.spaceKey,
    };
    const privB: TaskScope = {
      ...baseTask,
      taskId: 't-priv-b',
      targetChatId: 'schedule-private:t-priv-b',
      spaceKey: 'private-virtual:inst-1:cli_a:schedule-private:t-priv-b',
    };
    expect(assertTaskScope(privSession, privA, 'pause').ok).toBe(true);
    expect(assertTaskScope(privSession, privB, 'pause')).toMatchObject({ ok: false, status: 404 });

    expect(assertTaskScope(chatSession, { ...baseTask, workingDirCheck: 'missing_safe' }, 'pause').ok).toBe(true);
    expect(assertTaskScope(chatSession, { ...baseTask, workingDirCheck: 'missing_safe' }, 'remove').ok).toBe(true);
    expect(assertTaskScope(chatSession, { ...baseTask, workingDirCheck: 'missing_safe' }, 'run'))
      .toMatchObject({ ok: false, status: 403, code: 'working_dir_forbidden' });

    expect(assertWorkingDirContainment({
      requestedDir: '/work/repo/sub',
      sessionDir: '/work/repo',
      isAssistant: false,
      appId: 'cli_a',
      realpath: (p) => p,
    })).toEqual({ ok: true, resolvedPath: '/work/repo/sub' });

    expect(assertWorkingDirContainment({
      requestedDir: '/work/repo/escape',
      sessionDir: '/work/repo',
      isAssistant: false,
      appId: 'cli_a',
      realpath: (p) => (p === '/work/repo/escape' ? '/etc/passwd' : p),
    })).toEqual({ ok: false, code: 'working_dir_forbidden' });

    expect(assertWorkingDirContainment({
      requestedDir: '/roles/other',
      sessionDir: '/work/assistant',
      isAssistant: true,
      appId: 'cli_a',
      realpath: (p) => p,
      validateRoleLibrary: () => ({ ok: true, resolvedPath: '/roles/other' }),
    })).toEqual({ ok: false, code: 'working_dir_forbidden' });
  });
});
