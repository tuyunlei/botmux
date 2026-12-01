/**
 * The host's own direct Feishu read on a plugin's behalf: the bot's client,
 * past the read router, through the host's rate gate, with Feishu's status,
 * headers and body kept as they came.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getBotClient } from '../../../bot-registry.js';
import { executeWithLarkGate, LarkCircuitOpenError } from '../../../im/lark/api-gate.js';
import { withUnroutedLarkRead, type LarkGet } from '../../../im/lark/transport/hooks.js';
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

export async function readFeishuDirect(
  request: LarkGet, options: { stream: boolean; waiting: boolean; timeoutMs?: number },
): Promise<RawRead & { queueMs?: number }> {
  const queued = Date.now();
  let queueMs = 0;
  let status = 0;
  try {
    const client = getBotClient(request.appId) as unknown as { request(config: object): Promise<{ data: unknown; headers: unknown }> };
    const result = await executeWithLarkGate(request.appId, 'pluginLarkRead', () => {
      queueMs = Date.now() - queued;
      return withUnroutedLarkRead(() => client.request({
        method: 'GET',
        url: request.path + (request.search ? `?${request.search}` : ''),
        params: {},
        headers: request.range ? { Range: request.range } : {},
        ...(options.stream ? { responseType: 'stream' } : {}),
        ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
        validateStatus: (value: number) => { status = value; return true; },
        $return_headers: true,
      }));
    }, { retryMaxAttempts: 0, ...(options.waiting ? {} : { signal: AbortSignal.timeout(BACKGROUND_GATE_WAIT_MS) }) });
    return { kind: 'response', queueMs, response: { status, headers: plainHeaders(result.headers), body: result.data } };
  } catch (error) {
    if (error instanceof LarkCircuitOpenError) return { kind: 'throttled', queueMs, retryAfterS: 30 };
    if ((error as Error)?.name === 'AbortError' && !status) return { kind: 'throttled', queueMs, retryAfterS: 1 };
    return { kind: 'unreachable', queueMs };
  }
}

export async function chatOfMessageDirect(appId: string, messageId: string): Promise<string | undefined> {
  const read = await readFeishuDirect({
    appId, path: `/open-apis/im/v1/messages/${messageId}`, query: {}, search: '',
  }, { stream: false, waiting: true });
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
