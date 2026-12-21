import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { sessionKey } from '../src/core/types.js';
import { assertTaskScope } from '../src/core/schedule-session-scope.js';
import { isSchedulePrivateDelivery } from '../src/core/schedule-result-targets.js';
import {
  ScheduleTaskGenerationConflictError,
  scheduleTaskRevisionFingerprint,
} from '../src/core/schedule-task-generation.js';
import type { ScheduledTask } from '../src/types.js';

const APP = 'cli_schedule_command_auth';
const CHAT = 'oc_target';
const CREATOR = { openId: 'ou_creator', unionId: 'on_creator' };

// 源码结构护栏(K4)：handleScheduleCommand 未独立导出，沿用真实函数抽取验证单模型 slash 作用域与 CAS 行为。
const source = ts.createSourceFile(
  'command-handler.ts',
  readFileSync('src/core/command-handler.ts', 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
const handler = source.statements.find(
  node => ts.isFunctionDeclaration(node) && node.name?.text === 'handleScheduleCommand',
)!;
const code = ts.transpileModule(handler.getText(source) + '\n return handleScheduleCommand;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task1',
    name: 'test',
    schedule: 'every hour',
    parsed: {} as ScheduledTask['parsed'],
    prompt: 'test',
    workingDir: process.cwd(),
    chatId: CHAT,
    larkAppId: APP,
    ownerOpenId: CREATOR.openId,
    ownerUnionId: CREATOR.unionId,
    enabled: true,
    scope: 'chat',
    executionPosition: 'top-level',
    createdAt: '2026-12-13T00:00:00.000Z',
    ...overrides,
  } as ScheduledTask;
}

interface HarnessOptions {
  task?: ScheduledTask | null;
  appId?: string;
  rootId?: string;
  chatId?: string;
  sessionScope?: 'chat' | 'thread';
  chatType?: 'group' | 'p2p';
  senderOpenId?: string;
  senderUnionId?: string;
  botSender?: { openId?: string; unionId?: string; appId?: string };
  removeThrowsConflict?: boolean;
  existingDir?: boolean;
}

function runCommand(args: string, options: HarnessOptions = {}) {
  const reply = vi.fn(async () => undefined);
  const appId = options.appId ?? APP;
  const rootId = options.rootId ?? 'om_root';
  const chatId = options.chatId ?? CHAT;
  const resolvedTask = options.task === undefined ? task() : options.task;
  const scheduler = {
    getRuntimeTask: vi.fn((id: string, requestedAppId?: string) => {
      if (!resolvedTask || resolvedTask.id !== id) return undefined;
      if (requestedAppId && resolvedTask.larkAppId && resolvedTask.larkAppId !== requestedAppId) return undefined;
      return resolvedTask;
    }),
    removeTask: vi.fn((id: string) => {
      if (options.removeThrowsConflict) throw new ScheduleTaskGenerationConflictError(id);
      return true;
    }),
    enableTask: vi.fn(() => true),
    disableTask: vi.fn(() => true),
    runTaskNow: vi.fn(() => true),
  };
  const activeSessions = new Map<string, unknown>();
  if (appId) {
    activeSessions.set(sessionKey(rootId, appId), {
      session: { sessionId: 's-slash', chatId, rootMessageId: rootId, scope: options.sessionScope ?? 'chat' },
      larkAppId: appId,
      chatId,
      chatType: options.chatType ?? 'group',
      scope: options.sessionScope ?? 'chat',
    });
  }
  const scope = {
    scheduler,
    sessionKey,
    assertTaskScope,
    isSchedulePrivateDelivery,
    existsSync: options.existingDir === undefined ? existsSync : () => options.existingDir!,
    scheduleTaskRevisionFingerprint,
    ScheduleTaskGenerationConflictError,
    t: (key: string) => key,
    localeForBot: () => 'zh',
    scheduleTimeZone: () => 'Asia/Shanghai',
    getBot: () => ({ config: {} }),
    commandSessionKey: (_deps: unknown, rootId: string, appId: string) => `${appId}:${rootId}`,
  };
  const handlerFactory = new Function('scope', `with(scope){${code}}`) as (
    scope: Record<string, unknown>,
  ) => (
    args: string,
    rootId: string,
    chatId: string,
    deps: unknown,
    appId?: string,
    openId?: string,
    unionId?: string,
    managementBot?: { openId?: string; unionId?: string; appId?: string },
  ) => Promise<void>;
  const handlerFn = handlerFactory(scope);
  const promise = handlerFn(
    args,
    rootId,
    chatId,
    { activeSessions, sessionReply: reply },
    appId,
    options.senderOpenId,
    options.senderUnionId,
    options.botSender,
  );
  return { promise, reply, scheduler, scope };
}

describe('handleScheduleCommand single-turn scope gate', () => {
  it.each([
    ['remove task1', 'removeTask'],
    ['删除 task1', 'removeTask'],
    ['enable task1', 'enableTask'],
    ['启用 task1', 'enableTask'],
    ['disable task1', 'disableTask'],
    ['禁用 task1', 'disableTask'],
    ['run task1', 'runTaskNow'],
    ['执行 task1', 'runTaskNow'],
  ] as const)('allows same-scope %s regardless of sender identity', async (args, method) => {
    const h = runCommand(args, { senderOpenId: 'ou_other', senderUnionId: 'on_other' });
    await h.promise;
    expect(h.scheduler[method]).toHaveBeenCalledOnce();
    expect(h.scheduler[method]).toHaveBeenCalledWith('task1', expect.stringMatching(/^rev1:/));
    expect(h.reply).toHaveBeenCalledOnce();
  });

  it('allows same-scope management when sender identity is absent or a bot', async () => {
    const hNoSender = runCommand('remove task1', { senderOpenId: undefined, senderUnionId: undefined });
    await hNoSender.promise;
    expect(hNoSender.scheduler.removeTask).toHaveBeenCalledOnce();

    const hBot = runCommand('disable task1', {
      senderOpenId: undefined,
      senderUnionId: undefined,
      botSender: { openId: 'ou_peer_bot', unionId: 'on_peer_bot', appId: 'cli_peer' },
    });
    await hBot.promise;
    expect(hBot.scheduler.disableTask).toHaveBeenCalledOnce();
  });

  it('allows a thread session to manage its own topic task and hides other topics', async () => {
    const ownTopic = task({ scope: 'thread', executionPosition: 'topic', rootMessageId: 'om_root' });
    const hOwn = runCommand('remove task1', { sessionScope: 'thread', rootId: 'om_root', task: ownTopic });
    await hOwn.promise;
    expect(hOwn.scheduler.removeTask).toHaveBeenCalledOnce();

    const otherTopic = task({ scope: 'thread', executionPosition: 'topic', rootMessageId: 'om_other_root' });
    const hOther = runCommand('remove task1', { sessionScope: 'thread', rootId: 'om_root', task: otherTopic });
    await hOther.promise;
    expect(hOther.scheduler.removeTask).not.toHaveBeenCalled();
    expect(hOther.reply).toHaveBeenCalledWith('om_root', 'schedule.not_found', undefined, APP);
  });

  it.each([
    ['remove task1'],
    ['enable task1'],
    ['disable task1'],
    ['run task1'],
  ])('blocks cross-chat access for %s before touching the scheduler', async command => {
    const h = runCommand(command, { task: task({ chatId: 'oc_other_chat' }) });
    await h.promise;
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.scheduler.enableTask).not.toHaveBeenCalled();
    expect(h.scheduler.disableTask).not.toHaveBeenCalled();
    expect(h.scheduler.runTaskNow).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.not_found', undefined, APP);
  });

  it('blocks cross-app tasks before touching the scheduler', async () => {
    const h = runCommand('remove task1', { task: task({ larkAppId: 'cli_other_app' }) });
    await h.promise;
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.not_found', undefined, APP);
  });

  it('returns not found when the task has already disappeared', async () => {
    const h = runCommand('remove missing', { task: null });
    await h.promise;
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.not_found', undefined, APP);
  });

  it('fails closed when larkAppId is missing', async () => {
    const h = runCommand('remove task1', { appId: '' });
    await h.promise;
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.management_forbidden', undefined, '');
  });

  it('allows safe cleanup when workingDir is missing but denies run', async () => {
    const missingTask = task({ workingDir: '/nonexistent/dir' });
    const hRemove = runCommand('remove task1', { task: missingTask, existingDir: false });
    await hRemove.promise;
    expect(hRemove.scheduler.removeTask).toHaveBeenCalledOnce();

    const hPause = runCommand('disable task1', { task: missingTask, existingDir: false });
    await hPause.promise;
    expect(hPause.scheduler.disableTask).toHaveBeenCalledOnce();

    const hRun = runCommand('run task1', { task: missingTask, existingDir: false });
    await hRun.promise;
    expect(hRun.scheduler.runTaskNow).not.toHaveBeenCalled();
    expect(hRun.reply).toHaveBeenCalledWith('om_root', 'schedule.management_forbidden', undefined, APP);
  });

  it('denies cross-chat result delivery targets before mutating', async () => {
    const leaky = task({ resultDelivery: { users: [], chats: ['oc_foreign'] } });
    const h = runCommand('disable task1', { task: leaky });
    await h.promise;
    expect(h.scheduler.disableTask).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.not_found', undefined, APP);
  });

  it('replies with the conflict message when the CAS mutator rejects the generation', async () => {
    const h = runCommand('remove task1', { removeThrowsConflict: true });
    await h.promise;
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.management_conflict', undefined, APP);
  });
});
