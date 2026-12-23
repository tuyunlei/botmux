import type { FeishuMessagePresentationV1 } from '../core/plugins/events/contract.js';
import { isTopicHeader, parseTopicHeader } from '../core/topic-header.js';
import { parseSlashCommandInvocation } from '../core/command-router.js';
import { DAEMON_COMMANDS, ROUTE_SPECIAL_COMMANDS, isBuiltinSlashCommandName } from '../core/command-schema.js';
import { PASSTHROUGH_COMMANDS } from '../core/passthrough-commands.js';

/** Whether `content` is a daemon control, raw CLI passthrough command, or
 *  shell bang (`!`) command that does NOT open a normal prompt-wrapped model
 *  turn. Skill/workflow slash turns such as `/resume-chat` or `/plan` return
 *  `false` so they receive shared group background like any other turn. */
export function isNonBackgroundCommand(
  content: string,
  options?: { cliId?: string; passthroughCommands?: ReadonlySet<string> },
): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('!')) return true;
  if (!trimmed.startsWith('/')) return false;
  const invocation = parseSlashCommandInvocation(trimmed, options?.cliId);
  if (!invocation) return false;
  const { cmd } = invocation;
  return DAEMON_COMMANDS.has(cmd)
    || ROUTE_SPECIAL_COMMANDS.has(cmd)
    || isBuiltinSlashCommandName(cmd)
    || PASSTHROUGH_COMMANDS.has(cmd)
    || (options?.passthroughCommands?.has(cmd) ?? false);
}

/** Reuse the canonical topic parser; this selects background, never routes tasks. */
export function groupContextQuery(
  content: string,
  options?: {
    configuredTrigger?: boolean;
    renderedPrompt?: string;
    cliId?: string;
    passthroughCommands?: ReadonlySet<string>;
  },
): string | undefined {
  if (options?.configuredTrigger) return (options.renderedPrompt ?? content).trim() || undefined;
  const header = parseTopicHeader(content);
  if (header !== null) return isTopicHeader(header) ? header.prompt.trim() || undefined : undefined;
  const query = content.trim();
  // A bare @mention (nothing left after stripping mentions) asks the bot to
  // look at the conversation above: background is the whole point, so prepare
  // it with an empty query. Only daemon/raw-passthrough/bang controls skip
  // preparation; skill/workflow slash turns (e.g. `/resume-chat`) open a normal
  // model turn and receive shared group background like any other turn.
  return isNonBackgroundCommand(query, options) ? undefined : query;
}


/** Provider evidence for the body carried by a Router message proposal.
 * Native admission counters and local history revision numbers are unrelated. */
export interface ProposalMessageVersion {
  messageId: string;
  type?: string;
  createdAt?: number;
  updatedAt?: number;
  presentation?: FeishuMessagePresentationV1;
}

export interface GroupContextTurnRequest {
  appId: string;
  chatId: string;
  turnId: string;
  query: string;
  createTime: number;
  rootId?: string;
  /** Physical conversation boundary, distinct from session reply-mode. */
  scope?: 'main' | 'thread' | 'all';
  threadId?: string;
  sessionId?: string;
  epoch?: string;
  proposalMessage?: ProposalMessageVersion;
}

export async function bounded<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('history_timeout'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}
