import type { ScheduleExecutionPosition } from '../types.js';
import type { SessionScopeKind } from './session-authority.js';

export type ScheduleScopeAction =
  | 'list'
  | 'read'
  | 'update'
  | 'pause'
  | 'resume'
  | 'remove'
  | 'run'
  | 'done';

export interface ProjectedResultDeliveryScope {
  readonly users: readonly string[];
  readonly chats: readonly string[];
  readonly position?: 'top-level' | 'new-topic' | 'task';
}

export interface ActiveRunAnchorScope {
  readonly installationKey: string;
  readonly appId: string;
  readonly chatId: string;
  readonly taskId: string;
  readonly spaceKey: string;
  readonly rootMessageId: string | null;
  readonly active: boolean;
}

export interface SessionScope {
  readonly installationKey: string;
  readonly tenantKey: string;
  readonly appId: string;
  readonly sessionId: string;
  readonly scopeKind: SessionScopeKind;
  readonly chatId: string;
  readonly rootMessageId: string | null;
  readonly spaceKey: string;
  readonly isAssistant?: boolean;
  readonly forbidOutbound?: boolean;
  readonly approvedPrivateRecipients?: readonly string[];
  readonly approvedExternalChats?: readonly string[];
}

export interface TaskScope {
  readonly taskId: string;
  readonly installationKey: string | undefined;
  readonly tenantKey: string | undefined;
  readonly appId: string;
  readonly spaceKey: string | undefined;
  readonly targetChatId: string;
  readonly executionPosition?: ScheduleExecutionPosition;
  readonly targetRootMessageId?: string | null;
  readonly threadRootOwnership?: 'owned' | 'foreign' | 'unknown';
  readonly activeRunAnchor?: ActiveRunAnchorScope;
  readonly resultDelivery?: ProjectedResultDeliveryScope;
  readonly triggerChatIds?: readonly string[];
  readonly notificationChatIds?: readonly string[];
  readonly notificationUsers?: readonly string[];
  readonly workingDirCheck?: 'allowed' | 'denied' | 'missing_safe';
  readonly creatorAppId?: string;
  readonly creatorChatId?: string;
  readonly creatorRootMessageId?: string | null;
  readonly externalDelegationCrossScope?: boolean;
}

export interface CreateScopeInput {
  readonly targetChatId: string;
  readonly executionPosition?: ScheduleExecutionPosition;
  readonly targetRootMessageId?: string | null;
  readonly explicitGroupUpgrade?: boolean;
  readonly resultDelivery?: ProjectedResultDeliveryScope;
  readonly triggerChatIds?: readonly string[];
  readonly notificationChatIds?: readonly string[];
  readonly notificationUsers?: readonly string[];
  readonly workingDirCheck?: 'allowed' | 'denied';
  readonly requireOutbound?: boolean;
}

export type ScheduleScopeDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 400 | 403 | 404; readonly code: string; readonly reason: string };

const OK: ScheduleScopeDecision = Object.freeze({ ok: true });

function deny(status: 400 | 403 | 404, code: string, reason: string): ScheduleScopeDecision {
  return Object.freeze({ ok: false, status, code, reason });
}

function notFound(): ScheduleScopeDecision {
  return deny(404, 'task_not_found', 'not found');
}

function checkOutboundTargets(
  session: SessionScope,
  targets: {
    readonly resultDelivery?: ProjectedResultDeliveryScope;
    readonly triggerChatIds?: readonly string[];
    readonly notificationChatIds?: readonly string[];
    readonly notificationUsers?: readonly string[];
    readonly requireOutbound?: boolean;
  },
  statusOnCrossScope: 403 | 404,
): ScheduleScopeDecision {
  const approvedChats = new Set(session.approvedExternalChats ?? []);
  const approvedUsers = new Set(session.approvedPrivateRecipients ?? []);
  const deliveryChats = targets.resultDelivery?.chats ?? [];
  const deliveryUsers = targets.resultDelivery?.users ?? [];
  const triggerChats = targets.triggerChatIds ?? [];
  const notifyChats = targets.notificationChatIds ?? [];
  const notifyUsers = targets.notificationUsers ?? [];

  if (session.forbidOutbound) {
    if (targets.requireOutbound || deliveryChats.length > 0 || deliveryUsers.length > 0
      || notifyChats.length > 0 || notifyUsers.length > 0) {
      return deny(403, 'outbound_forbidden', 'session is forbidden from outbound delivery');
    }
  }

  // Every effective chat target must stay inside this session's chat unless explicitly approved.
  for (const chatId of [...deliveryChats, ...triggerChats, ...notifyChats]) {
    if (chatId !== session.chatId && !approvedChats.has(chatId)) {
      return statusOnCrossScope === 404
        ? notFound()
        : deny(403, 'target_chat_forbidden', 'target chat is outside session scope');
    }
  }

  // Private recipients require an explicit outbound binding for this space.
  for (const userId of [...deliveryUsers, ...notifyUsers]) {
    if (!approvedUsers.has(userId)) {
      return statusOnCrossScope === 404
        ? notFound()
        : deny(403, 'private_recipient_forbidden', 'private recipient lacks explicit outbound binding');
    }
  }

  return OK;
}

function matchesActiveRunAnchor(session: SessionScope, task: TaskScope): boolean {
  const anchor = task.activeRunAnchor;
  if (!anchor || !anchor.active) return false;
  if (anchor.installationKey !== session.installationKey) return false;
  if (anchor.appId !== session.appId) return false;
  if (anchor.taskId !== task.taskId) return false;
  if (anchor.chatId !== session.chatId) return false;
  if (anchor.spaceKey !== session.spaceKey) return false;
  if (session.scopeKind === 'thread') {
    return Boolean(session.rootMessageId && anchor.rootMessageId === session.rootMessageId);
  }
  return true;
}

function isGroupLevelPosition(position: ScheduleExecutionPosition | undefined): boolean {
  return position === undefined || position === 'top-level' || position === 'new-topic' || position === 'follow-active';
}

function checkWorkingDir(
  workingDirCheck: 'allowed' | 'denied' | 'missing_safe' | undefined,
  action: 'create' | ScheduleScopeAction,
): ScheduleScopeDecision {
  if (workingDirCheck === undefined) return OK;
  if (workingDirCheck === 'allowed') return OK;
  if (workingDirCheck === 'missing_safe' && (action === 'pause' || action === 'remove' || action === 'done' || action === 'list' || action === 'read')) {
    return OK;
  }
  return deny(403, 'working_dir_forbidden', 'working directory is outside allowed containment');
}

function matchesPrivateVirtualScope(session: SessionScope, task: TaskScope): boolean {
  if (!task.spaceKey || task.spaceKey !== session.spaceKey) return false;
  if (task.creatorAppId && task.creatorAppId !== session.appId) return false;
  if (task.targetChatId === session.chatId) return true;
  if (task.creatorChatId && task.creatorChatId === session.chatId
    && (!session.rootMessageId || task.creatorRootMessageId === session.rootMessageId)) {
    return true;
  }
  return matchesActiveRunAnchor(session, task);
}

export function assertCreateScope(session: SessionScope, input: CreateScopeInput): ScheduleScopeDecision {
  if (!session.installationKey || !session.tenantKey || !session.appId || !session.spaceKey || !session.chatId) {
    return deny(403, 'scope_unproven', 'session scope is incomplete');
  }
  if (input.targetChatId !== session.chatId) {
    return deny(403, 'target_chat_forbidden', 'cannot create task for another chat');
  }
  if (session.scopeKind === 'thread') {
    if (input.explicitGroupUpgrade) {
      return deny(403, 'group_scope_required', 'thread session cannot upgrade task to group scope');
    }
    const pos = input.executionPosition ?? 'topic';
    if (pos !== 'topic') {
      return deny(403, 'group_scope_required', 'thread session can only create topic-scoped tasks');
    }
    if (!session.rootMessageId || input.targetRootMessageId !== session.rootMessageId) {
      return deny(403, 'target_root_forbidden', 'thread session must target its own root message');
    }
  } else if (session.scopeKind === 'chat') {
    if (input.executionPosition === 'topic' && !input.targetRootMessageId) {
      return deny(400, 'invalid_target_root', 'topic task requires a root message id');
    }
  } else if (session.scopeKind === 'private_virtual') {
    if (!input.targetChatId.startsWith('schedule-private:')) {
      return deny(403, 'scope_mismatch', 'private virtual session cannot target ordinary chat');
    }
  }

  const outbound = checkOutboundTargets(session, input, 403);
  if (!outbound.ok) return outbound;
  return checkWorkingDir(input.workingDirCheck, 'create');
}

export function assertTaskScope(
  session: SessionScope,
  task: TaskScope,
  action: ScheduleScopeAction,
): ScheduleScopeDecision {
  if (!session.installationKey || !session.tenantKey || !session.appId || !session.spaceKey) {
    return deny(403, 'scope_unproven', 'session scope is incomplete');
  }
  // Never leak existence or metadata of cross-tenant, cross-app, or cross-space tasks.
  if (!task.installationKey || task.installationKey !== session.installationKey) return notFound();
  if (!task.tenantKey || task.tenantKey !== session.tenantKey) return notFound();
  if (task.appId !== session.appId) return notFound();
  if (!task.spaceKey || task.spaceKey !== session.spaceKey) return notFound();

  if (task.externalDelegationCrossScope) {
    return action === 'update'
      ? deny(403, 'external_delegation_cross_scope', 'cross-scope delegated task cannot be rewritten locally')
      : notFound();
  }

  const anchorMatch = matchesActiveRunAnchor(session, task);

  if (session.scopeKind === 'private_virtual') {
    if (!matchesPrivateVirtualScope(session, task)) return notFound();
  } else if (session.scopeKind === 'p2p' || session.scopeKind === 'private_lane' || session.scopeKind === 'assistant' || session.scopeKind === 'receiver') {
    if (task.targetChatId !== session.chatId && !anchorMatch) return notFound();
    if (session.rootMessageId && task.executionPosition === 'topic'
      && task.targetRootMessageId !== session.rootMessageId && !anchorMatch) {
      return notFound();
    }
  } else if (session.scopeKind === 'thread') {
    if (task.targetChatId !== session.chatId) return notFound();
    const sameFixedRoot = task.executionPosition === 'topic'
      && Boolean(session.rootMessageId)
      && task.targetRootMessageId === session.rootMessageId;
    if (!sameFixedRoot && !anchorMatch) return notFound();
  } else {
    // Chat/shared session scope.
    if (task.targetChatId !== session.chatId) return notFound();
    if (task.executionPosition === 'topic') {
      if (task.threadRootOwnership === 'foreign' || task.threadRootOwnership === 'unknown') {
        if (!anchorMatch) return notFound();
      } else if (task.threadRootOwnership !== 'owned' && !anchorMatch) {
        return notFound();
      }
    } else if (!isGroupLevelPosition(task.executionPosition) && !anchorMatch) {
      return notFound();
    }
  }

  // Re-check all effective outbound/trigger/notification targets on the task itself.
  const outboundStatus = action === 'update' ? 403 : 404;
  const outbound = checkOutboundTargets(session, task, outboundStatus);
  if (!outbound.ok) return outbound;

  return checkWorkingDir(task.workingDirCheck, action);
}

export function assertUpdateScope(
  session: SessionScope,
  currentTask: TaskScope,
  nextTask: TaskScope,
): ScheduleScopeDecision {
  if (currentTask.taskId !== nextTask.taskId || currentTask.appId !== nextTask.appId) {
    return deny(400, 'task_identity_changed', 'update cannot change task id or app');
  }
  const before = assertTaskScope(session, currentTask, 'update');
  if (!before.ok) return before;
  if (session.scopeKind === 'thread' && isGroupLevelPosition(nextTask.executionPosition)
    && !isGroupLevelPosition(currentTask.executionPosition)) {
    return deny(403, 'group_scope_required', 'thread session cannot promote task to group scope');
  }
  if (nextTask.targetChatId !== session.chatId && nextTask.targetChatId !== currentTask.targetChatId) {
    return deny(403, 'target_chat_forbidden', 'cannot retarget task to another chat');
  }
  const after = assertTaskScope(session, nextTask, 'update');
  if (!after.ok) return after;
  return OK;
}

export function assertWorkingDirContainment(input: {
  readonly requestedDir: string;
  readonly sessionDir?: string;
  readonly isAssistant: boolean;
  readonly appId: string;
  readonly realpath: (path: string) => string;
  readonly validateRoleLibrary?: (
    path: string,
    appId: string,
  ) => { readonly ok: true; readonly resolvedPath: string } | { readonly ok: false };
}): { readonly ok: true; readonly resolvedPath: string } | { readonly ok: false; readonly code: 'working_dir_forbidden' } {
  if (input.sessionDir) {
    try {
      const ownReal = input.realpath(input.sessionDir);
      const real = input.realpath(input.requestedDir);
      if (real === ownReal || real.startsWith(`${ownReal}/`)) {
        return { ok: true, resolvedPath: real };
      }
    } catch {
      // Missing path falls through to role-library check (unless assistant).
    }
  }
  if (input.isAssistant || !input.validateRoleLibrary) {
    return { ok: false, code: 'working_dir_forbidden' };
  }
  const roleCheck = input.validateRoleLibrary(input.requestedDir, input.appId);
  return roleCheck.ok
    ? { ok: true, resolvedPath: roleCheck.resolvedPath }
    : { ok: false, code: 'working_dir_forbidden' };
}
