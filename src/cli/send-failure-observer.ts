import { randomUUID } from 'node:crypto';
import { isRetryableLarkError, LarkCircuitOpenError } from '../im/lark/api-gate.js';
import { TopicSendError } from './topic-send-guard.js';
import { SEND_REQUEST_ID_ENV, SEND_REQUEST_ID_RE, sendRequestProviderCalls } from '../im/lark/send-request-scope.js';
import { noteSendDelivered, recordSendFailure, sendFailureEntry } from '../services/send-failure-ledger.js';
import type { TurnSendKind, TurnSendLedgerKey } from '../services/turn-send-ledger.js';

let activeObserver: SendFailureObserver | undefined;

/** An error that escaped `cmdSend` (outside its delivery try, e.g. a topic
 * lookup that hit a connection reset): let the installed observer judge it. */
export function noteEscapedSendFailure(error: unknown): void {
  activeObserver?.fail(error);
}

/** Marks the worker's retry of a recorded request: that run reports its
 * outcome to the worker, not to the failure ledger. */
export const SEND_RETRY_ENV = 'BOTMUX_SEND_RETRY';

export function resolveSendRequestId(env: NodeJS.ProcessEnv = process.env): { requestId: string; retry: boolean; error?: string } {
  const supplied = env[SEND_REQUEST_ID_ENV]?.trim();
  const retry = env[SEND_RETRY_ENV] === '1';
  if (supplied && SEND_REQUEST_ID_RE.test(supplied)) return { requestId: supplied, retry };
  return {
    requestId: `sr_${randomUUID().replace(/-/g, '')}`,
    retry: false,
    ...(supplied ? { error: `${SEND_REQUEST_ID_ENV} 无效（需 8–64 个字母、数字、下划线或连字符），已改用新的请求 ID` } : {}),
  };
}

const TRANSPORT_ERROR_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ECONNABORTED|EPIPE|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|socket hang up|network|timed? ?out|aborted/i;

function isTransportFailure(error: unknown): boolean {
  if (error instanceof LarkCircuitOpenError || isRetryableLarkError(error)) return true;
  const code = (error as { code?: unknown } | null)?.code;
  const text = `${typeof code === 'string' ? code : ''} ${error instanceof Error ? error.message : String(error)}`;
  return TRANSPORT_ERROR_RE.test(text);
}

/** `unknown` when the message may have landed or a retry may succeed;
 * `rejected` when the provider or BotMux refused it; `refused` for a topic
 * guard that stopped the send on purpose (withdrawn topic, unconfirmable
 * state), which the agent must not route around and a retry cannot change. A
 * topic check that failed only because the network did is `unknown`. */
export function classifySendFailure(error: unknown): 'unknown' | 'rejected' | 'refused' {
  if (error instanceof TopicSendError) {
    return error.code === 'TOPIC_SEND_CHECK_FAILED' && error.cause !== undefined && isTransportFailure(error.cause)
      ? 'unknown' : 'refused';
  }
  return isTransportFailure(error) ? 'unknown' : 'rejected';
}

export interface SendFailureObserverOptions {
  dataDir: string;
  key: TurnSendLedgerKey;
  requestId: string;
  argv: string[];
  cwd: string;
  stdin?: string;
  responseKind: () => TurnSendKind;
}

/**
 * Watches one `botmux send` process of a turn. On a non-zero exit after the
 * delivery stage was reached it records the request in the turn's failure
 * ledger; on success it lets that ledger know, so earlier failures to the same
 * chat count as handled. Runs in the process `exit` event, so everything here
 * is synchronous and best-effort: it never changes the command's outcome.
 */
export class SendFailureObserver {
  chatId?: string;
  content = '';
  replyMessageId?: string;
  private failure?: { error: unknown };

  constructor(private readonly options: SendFailureObserverOptions) {}

  install(): void {
    activeObserver = this;
    process.once('exit', code => this.onExit(code));
  }

  /** The delivery stage threw; the exit that follows records it. */
  fail(error: unknown): void {
    this.failure = { error };
  }

  onExit(code: number): void {
    const { dataDir, key, requestId } = this.options;
    try {
      if (code === 0) {
        noteSendDelivered(dataDir, key, { requestId, ...(this.chatId ? { chatId: this.chatId } : {}) });
        return;
      }
      // A refusal before any provider call (a guard, a bad argument) had no
      // effect and was already reported to the agent: not recorded. Transport
      // failures are, even before the first message call (a topic lookup that
      // hit a reset): the message was not sent and a retry may succeed.
      const providerCalls = sendRequestProviderCalls();
      if (!this.failure && providerCalls === 0) return;
      const error = this.failure?.error ?? new Error(`botmux send exited ${code} after a provider call`);
      const outcome = this.failure ? classifySendFailure(error) : 'unknown';
      if (outcome === 'refused' || (outcome === 'rejected' && providerCalls === 0)) return;
      recordSendFailure(dataDir, key, sendFailureEntry({
        requestId,
        outcome,
        error: error instanceof Error ? error.message : String(error),
        responseKind: this.options.responseKind(),
        ...(this.chatId ? { chatId: this.chatId } : {}),
        content: this.content,
        replay: {
          argv: this.options.argv,
          cwd: this.options.cwd,
          ...(this.options.stdin ? { stdin: this.options.stdin } : {}),
          ...(this.replyMessageId ? { replyMessageId: this.replyMessageId } : {}),
        },
      }));
      process.stderr.write(outcome === 'unknown'
        ? `botmux send: 未确认送达（request ${requestId}）。本轮结束时 BotMux 会用同一请求 ID 自动重试一次，仍未送达会通知你；`
          + `现在就要重试，请用 ${SEND_REQUEST_ID_ENV}=${requestId} 重新运行同一命令，已送达的不会重复。\n`
        : `botmux send: 未送达（request ${requestId}）。改正后重发即可；本轮结束时仍未送达，BotMux 会通知你。\n`);
    } catch (error) {
      process.stderr.write(`botmux send: 发送结果未能记入本轮发送记录：${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}
