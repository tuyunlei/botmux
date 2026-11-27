import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { botmuxCliInvocation } from '../adapters/backend/sandbox.js';
import { SEND_REQUEST_ID_ENV } from '../im/lark/send-request-scope.js';
import { classifyRemoteRunnerOutboundHostResult } from './remote-runner-outbound-send.js';
import type { SendFailureEntry, SendFailureRetryResult } from './send-failure-ledger.js';

const MAX_CAPTURE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

export interface SendFailureRetryContext {
  sessionId: string;
  turnId: string;
  dispatchAttempt?: number;
  /** The worker's own child environment (bot, chat, reply style, config). */
  env: NodeJS.ProcessEnv;
  cliPath?: string;
  timeoutMs?: number;
  /** Test seam: the process to run instead of this BotMux build. */
  invocation?: { command: string; args: string[] };
}

/**
 * Run a recorded `botmux send` request again, once, from the session's worker.
 *
 * It re-enters this BotMux build as a host relay child of the worker, which is
 * how the CLI authenticates the session and the ended turn without the
 * agent's process tree (the same path Remote Runner output takes). The child
 * carries the original request id, so every provider call reuses the uuid of
 * the first attempt and a message that did land is returned, not posted again;
 * the turn's final keeps its own ledger fence. Only the worker calls this, and
 * only for sessions that run unsandboxed on the host.
 */
export async function retryRecordedSend(
  entry: SendFailureEntry,
  context: SendFailureRetryContext,
): Promise<SendFailureRetryResult> {
  const replay = entry.replay;
  if (!replay) return { outcome: 'rejected', error: 'request is not replayable' };
  const invocation = context.invocation ?? botmuxCliInvocation(context.cliPath);
  const env: NodeJS.ProcessEnv = { ...context.env };
  for (const key of ['BOTMUX_SEND_RELAY', 'BOTMUX_ORIGIN_CHANNEL_ID', 'BOTMUX_CARD_PREPARED_CONTENT_FILE',
    'BOTMUX_HOST_RELAY_REQUIRES_CODEX_APP_LEDGER', 'BOTMUX_REPLY_MESSAGE_ID', 'BOTMUX_DISPATCH_ATTEMPT']) delete env[key];
  env.BOTMUX_HOST_RELAY_AUTHORIZED = '1';
  env.BOTMUX_SESSION_ID = context.sessionId;
  env.BOTMUX_TURN_ID = context.turnId;
  if (context.dispatchAttempt !== undefined) env.BOTMUX_DISPATCH_ATTEMPT = String(context.dispatchAttempt);
  if (replay.replyMessageId) env.BOTMUX_REPLY_MESSAGE_ID = replay.replyMessageId;
  env[SEND_REQUEST_ID_ENV] = entry.requestId;
  env.BOTMUX_SEND_RETRY = '1';
  const cwd = existsSync(replay.cwd) ? replay.cwd : undefined;

  return new Promise<SendFailureRetryResult>(resolve => {
    const child = spawn(invocation.command, [...invocation.args, 'send', ...replay.argv], {
      env,
      ...(cwd ? { cwd } : {}),
      stdio: [replay.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let overflow = false;
    const append = (current: string, chunk: Buffer | string): string => {
      const next = current + String(chunk);
      if (Buffer.byteLength(next, 'utf8') <= MAX_CAPTURE_BYTES) return next;
      overflow = true;
      return next.slice(-MAX_CAPTURE_BYTES);
    };
    child.stdout?.on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', chunk => { stderr = append(stderr, chunk); });
    if (replay.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* the child exited before reading its body */ });
      child.stdin.end(replay.stdin);
    }
    const timeout = setTimeout(() => child.kill('SIGTERM'), context.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timeout.unref?.();
    child.on('error', error => {
      clearTimeout(timeout);
      resolve({ outcome: 'unknown', error: `retry could not start: ${error.message}` });
    });
    child.on('close', code => {
      clearTimeout(timeout);
      const result = classifyRemoteRunnerOutboundHostResult(code, stdout, overflow ? '' : stderr);
      if (result.outcome === 'delivered') {
        resolve({ outcome: 'delivered', messageId: result.messageId });
        return;
      }
      resolve({ outcome: result.outcome, error: result.message });
    });
  });
}
