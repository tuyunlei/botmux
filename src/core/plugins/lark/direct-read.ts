/**
 * The host's own direct Feishu read on a plugin's behalf: the bot's client,
 * past the read router, through the host's rate gate, with Feishu's status,
 * headers and body kept as they came.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getBotClient } from '../../../bot-registry.js';
import { executeWithLarkGate, LarkCircuitOpenError, TRANSIENT_LARK_CODES } from '../../../im/lark/api-gate.js';
import { withUnroutedLarkRead, type LarkGet, type LarkReadBudget, type LarkResponse } from '../../../im/lark/transport/hooks.js';
import { pageTokenBinding, translatePageToken } from '../../../im/lark/transport/page-token.js';
import type { LedgerLine, RawRead } from './host-api.js';

/** How long a background read may wait for the rate gate before it is told to come back later. */
export const BACKGROUND_GATE_WAIT_MS = 100;
/** Call ledger file size at which it is rotated (one previous file kept). */
const LEDGER_MAX_BYTES = 8 * 1024 * 1024;

function plainHeaders(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const source = typeof (value as { toJSON?: unknown }).toJSON === 'function'
    ? (value as { toJSON(): Record<string, unknown> }).toJSON() : value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(source)
    .filter(([, item]) => typeof item === 'string' || typeof item === 'number')
    .map(([key, item]) => [key.toLowerCase(), String(item)]));
}

/** Thrown inside the gate so it counts an upstream 429/5xx/transient code
 * like any BotMux call does; carries the response for the plugin. */
class DeadlineExceeded extends Error {
  constructor() { super('lark_read_deadline'); }
}

class UpstreamTransient extends Error {
  readonly isAxiosError = true;
  readonly config = {};
  constructor(readonly response: { status: number; headers: Record<string, string>; data: unknown }, readonly read: LarkResponse) {
    super(`lark read status ${response.status}`);
  }
}

async function readOnce(
  request: LarkGet, options: { stream: boolean; waiting: boolean; budget?: LarkReadBudget },
): Promise<RawRead & { queueMs?: number }> {
  const queued = Date.now();
  let queueMs = 0;
  let status = 0;
  const budget = options.budget;
  const left = () => budget ? Math.floor(budget.deadlineAt - Date.now()) : Infinity;
  if (left() <= 0) return { kind: 'deadline', queueMs };
  // The absolute deadline holds in the gate's queue too, not only on the wire.
  const deadline = budget ? AbortSignal.timeout(Math.min(left(), 2 ** 31 - 1)) : undefined;
  try {
    const client = getBotClient(request.appId) as unknown as { request(config: object): Promise<{ data: unknown; headers: unknown }> };
    const signals = [budget?.signal, deadline, options.waiting ? undefined : AbortSignal.timeout(BACKGROUND_GATE_WAIT_MS)]
      .filter((item): item is AbortSignal => !!item);
    const result = await executeWithLarkGate(request.appId, 'pluginLarkRead', async () => {
      queueMs = Date.now() - queued;
      // The timeout is what is left now, after the queue.
      const remaining = left();
      if (remaining <= 0) throw new DeadlineExceeded();
      const timeout = Number.isFinite(remaining) ? remaining : undefined;
      const answer = await withUnroutedLarkRead(() => client.request({
        method: 'GET',
        url: request.path + (request.search ? `?${request.search}` : ''),
        params: {},
        headers: request.range ? { Range: request.range } : {},
        // Bytes as Feishu sent them; parsed separately for the scope check.
        responseType: options.stream ? 'stream' : 'text',
        ...(timeout ? { timeout } : {}),
        ...(budget?.signal ? { signal: budget.signal } : {}),
        validateStatus: (value: number) => { status = value; return true; },
        $return_headers: true,
      }));
      const headers = plainHeaders(answer.headers);
      if (options.stream) {
        const read: LarkResponse = { status, headers, body: answer.data };
        // Classified like JSON reads; the stream itself still goes to the plugin.
        if (status === 429 || status >= 500) throw new UpstreamTransient({ status, headers, data: undefined }, read);
        return read;
      }
      const raw = Buffer.from(typeof answer.data === 'string' ? answer.data : JSON.stringify(answer.data ?? null));
      let body: unknown;
      try { body = JSON.parse(raw.toString('utf8')); } catch { body = undefined; }
      const read: LarkResponse = { status, headers, body, raw };
      // The gate counts upstream trouble the same way for every BotMux call:
      // HTTP 429/5xx and transient business codes. The plugin still gets the answer.
      const code = (body as { code?: unknown } | undefined)?.code;
      if (status === 429 || status >= 500 || (typeof code === 'number' && TRANSIENT_LARK_CODES.has(code))) {
        throw new UpstreamTransient({ status, headers, data: body }, read);
      }
      return read;
    }, { retryMaxAttempts: 0, ...(signals.length ? { signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] } : {}) });
    return { kind: 'response', queueMs, response: result };
  } catch (error) {
    if (error instanceof UpstreamTransient) return { kind: 'response', queueMs, response: error.read };
    if (budget?.signal?.aborted) throw error;
    if (error instanceof DeadlineExceeded || deadline?.aborted) return { kind: 'deadline', queueMs };
    if (error instanceof LarkCircuitOpenError) return { kind: 'throttled', queueMs, retryAfterS: 30 };
    if ((error as Error)?.name === 'AbortError' && !status) return { kind: 'throttled', queueMs, retryAfterS: 1 };
    return { kind: 'unreachable', queueMs };
  }
}

/**
 * Read Feishu directly for a plugin. A read server's page token is turned
 * into Feishu reads within the same budget (it never reaches Feishu).
 */
export async function readFeishuDirect(
  request: LarkGet, options: { stream: boolean; waiting: boolean; budget?: LarkReadBudget },
): Promise<RawRead & { queueMs?: number }> {
  if (!pageTokenBinding(request)) return readOnce(request, options);
  let stopped: RawRead | undefined;
  const translated = await translatePageToken(request, async search => {
    // No page is started once the deadline has passed.
    const read = await readOnce({ ...request, search }, { ...options, stream: false });
    if (read.kind === 'response') return read.response;
    if (read.kind === 'throttled' || read.kind === 'deadline') stopped = read;
    return 'unreachable';
  });
  if (stopped) return stopped;
  if (translated === 'unreachable' || !translated) return { kind: 'unreachable' };
  return { kind: 'response', response: translated };
}

export async function chatOfMessageDirect(appId: string, messageId: string, budget?: LarkReadBudget): Promise<string | undefined> {
  const read = await readFeishuDirect({
    appId, path: `/open-apis/im/v1/messages/${messageId}`, query: {}, search: '',
  }, { stream: false, waiting: true, ...(budget ? { budget } : {}) });
  if (read.kind !== 'response' || read.response.status !== 200) return;
  const item = (read.response.body as { data?: { items?: Array<{ chat_id?: unknown }> } })?.data?.items?.[0];
  return typeof item?.chat_id === 'string' ? item.chat_id : undefined;
}

export function larkCallLedgerPath(dataDir: string, appId: string): string {
  return join(dataDir, 'lark-calls', `${createHash('sha256').update(appId).digest('hex')}.jsonl`);
}

/** One line per plugin read, rotated by size. Never throws. */
export function appendLarkCallLedger(dataDir: string, appId: string, line: LedgerLine): void {
  try {
    const file = larkCallLedgerPath(dataDir, appId);
    mkdirSync(join(dataDir, 'lark-calls'), { recursive: true, mode: 0o700 });
    try { if (statSync(file).size > LEDGER_MAX_BYTES) renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl')); } catch { /* new file */ }
    appendFileSync(file, JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch { /* accounting only */ }
}
