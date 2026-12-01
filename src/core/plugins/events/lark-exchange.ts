/**
 * `host.lark.exchange_v1`: the host's own requests to Feishu, as events.
 *
 * The transport hands each exchange (a successful IM write, or a read a read
 * server would have answered that went to Feishu directly) to
 * `recordLarkExchange` before the caller gets the result:
 *
 * - In the daemon that owns the bot's journal it is appended synchronously.
 * - Elsewhere (the CLI) it is forwarded over the daemon IPC and awaited, like a
 *   delivery receipt. When the daemon cannot be reached it goes to a spool
 *   file next to the journal; the daemon appends spooled exchanges before it
 *   routes any read (`drainLarkExchangeSpool`).
 *
 * The event goes into the chat's Feishu lane (the partition `feishu.ts` uses
 * for that chat's Feishu events), so a plugin receives the host's sends in
 * order with the chat's messages. Nothing is recorded for a bot unless some
 * plugin is granted to observe this type.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getBot, type BotConfig } from '../../../bot-registry.js';
import { config } from '../../../config.js';
import { readGlobalConfig } from '../../../global-config.js';
import { readPluginRegistryReadOnly } from '../../../services/plugin-registry-store.js';
import { findOnlineDaemon } from '../../../utils/daemon-discovery.js';
import { logger } from '../../../utils/logger.js';
import { fetchDaemonIpc } from '../../daemon-ipc-auth.js';
import { grantedTypes } from '../grants.js';
import { HOST_EXCHANGE_EVENT, type EventV1, type LarkExchangeV1 } from './contract.js';
import type { FeishuMessageLocation } from './feishu.js';
import { eventGranted, resolveEventObservers, type EventObserver } from './grants.js';
import { chatScope, eventId, parseLarkExchange } from './host-events.js';
import { MAX_EVENT_BYTES, type EventJournal } from './journal.js';

type Draft = Omit<EventV1, 'seq'>;

/** Body bound inside an event, leaving room for the envelope. */
const MAX_BODY_BYTES = 96 * 1024;
/** CardKit streaming updates of one card: at most one per this interval, plus the final one. */
export const STREAMING_INTERVAL_MS = 2000;
const FORWARD_TIMEOUT_MS = 15_000;

function bounded(value: unknown): unknown {
  if (value === undefined) return undefined;
  const bytes = Buffer.byteLength(JSON.stringify(value) ?? '');
  return bytes > MAX_BODY_BYTES ? { omitted: true, bytes } : value;
}

/** The lane a chat's Feishu events use; the unresolved lane without a chat. */
export function feishuLane(appId: string, chatId: string | undefined): string {
  return chatId ? JSON.stringify([appId, 'chat', chatId]) : JSON.stringify([appId, 'unresolved', null]);
}

export function buildExchangeEvent(
  appId: string, exchange: LarkExchangeV1,
  locate: (tenant: string, message: string) => FeishuMessageLocation | undefined = () => undefined,
): Draft {
  const chatId = exchange.chatId ?? (exchange.messageId ? locate('', exchange.messageId)?.chatId : undefined);
  const scope = chatScope(chatId);
  const data: LarkExchangeV1 = {
    ...exchange,
    ...(chatId ? { chatId } : {}),
    ...(exchange.requestBody !== undefined ? { requestBody: bounded(exchange.requestBody) } : {}),
    response: bounded(exchange.response),
  };
  const event: Draft = {
    schemaVersion: 1, id: eventId(appId, HOST_EXCHANGE_EVENT, exchange.exchangeId),
    source: { kind: 'host', appId }, scope, kind: 'lark.exchange', providerType: HOST_EXCHANGE_EVENT,
    occurredAt: exchange.at, receivedAt: Date.now(), provenance: 'live',
    partition: feishuLane(appId, scope.kind === 'chat' ? scope.id : undefined),
    ...(exchange.messageId ? { subject: { kind: 'message', id: exchange.messageId } } : {}),
    data,
  };
  // The envelope repeats nothing large; a body near the bound still fits.
  if (Buffer.byteLength(JSON.stringify(event)) > MAX_EVENT_BYTES) {
    data.response = { omitted: true, bytes: Buffer.byteLength(JSON.stringify(exchange.response) ?? '') };
    delete data.requestBody;
  }
  return event;
}

/**
 * Coalesce CardKit streaming updates: the first of a card at once, then at
 * most one per `STREAMING_INTERVAL_MS`, and always the final one.
 */
export function createStreamingCoalescer(now: () => number = Date.now) {
  const last = new Map<string, number>();
  return (exchange: LarkExchangeV1): boolean => {
    if (exchange.operation !== 'cardkit_update' || !exchange.cardId || !exchange.streaming) return true;
    const key = exchange.cardId;
    if (exchange.streaming.final) { last.delete(key); return true; }
    const at = now();
    const previous = last.get(key);
    if (previous !== undefined && at - previous < STREAMING_INTERVAL_MS) return false;
    last.delete(key);
    last.set(key, at);
    if (last.size > 4096) last.delete(last.keys().next().value!);
    return true;
  };
}

/** Append an exchange to the journal for the observers granted it. Returns
 * the number of undelivered events retention removed (0 normally). */
export function appendLarkExchange(
  journal: EventJournal, appId: string, observers: EventObserver[], exchange: LarkExchangeV1,
): number {
  const watching = observers.filter(observer => observer.types.has(HOST_EXCHANGE_EVENT));
  if (!watching.length) return 0;
  const event = buildExchangeEvent(appId, exchange, (tenant, message) => journal.locate(tenant, message));
  // Remember where the host's own messages are, so later edits, recalls and
  // reactions on them land in their chat's lane after a restart too.
  if (event.scope.kind === 'chat' && exchange.messageId && exchange.operation !== 'read') {
    journal.rememberLocation('', exchange.messageId, { chatId: event.scope.id }, event.receivedAt);
  }
  if (event.scope.kind !== 'chat' && exchange.messageId) {
    // The change goes to the unresolved lane: only a plugin granted
    // `unresolved` sees it. Say so where the operator looks.
    warn(appId, `coverage_gap reason=exchange_chat_unknown operation=${exchange.operation ?? 'unknown'}`);
  }
  const recipients = watching.filter(observer => eventGranted(observer.grant, event)).slice(0, 64);
  if (!recipients.length) return 0;
  return journal.append(event, recipients.map(observer => observer.pluginId));
}

/** Whether any plugin of this bot is granted to observe exchanges at all. */
export function exchangeObserved(appId: string): boolean {
  let bot: BotConfig | undefined;
  try { bot = getBot(appId)?.config; } catch { return false; }
  return !!bot?.pluginGrants && Object.values(bot.pluginGrants)
    .some(grant => grantedTypes(grant, 'observe').has(HOST_EXCHANGE_EVENT));
}

export function exchangeObservers(appId: string): EventObserver[] {
  const bot = getBot(appId)?.config;
  if (!bot?.pluginGrants) return [];
  return resolveEventObservers(bot, readGlobalConfig(), readPluginRegistryReadOnly());
}

const logged = new Map<string, number>();
function warn(appId: string, reason: string, error?: unknown): void {
  const key = `${appId}:${reason}`;
  if (Date.now() - (logged.get(key) ?? -Infinity) < 60_000) return;
  logged.set(key, Date.now());
  const cause = error instanceof Error ? ` error=${JSON.stringify(error.name + (error.message.startsWith('event_') ? `: ${error.message}` : ''))}` : '';
  logger.warn(`[plugin-events] app=${appId} ${reason}${cause}`);
}

export function exchangeSpoolPath(dataDir: string, appId: string): string {
  return join(dataDir, 'plugin-events', `${createHash('sha256').update(appId).digest('hex')}.exchanges.jsonl`);
}

function spool(dataDir: string, appId: string, exchange: LarkExchangeV1): void {
  const file = exchangeSpoolPath(dataDir, appId);
  mkdirSync(join(dataDir, 'plugin-events'), { recursive: true, mode: 0o700 });
  // One line per write with O_APPEND; concurrent CLI processes do not interleave.
  appendFileSync(file, JSON.stringify({ appId, exchange }) + '\n', { mode: 0o600 });
}

/** Whether exchanges wait in the spool (or a batch a crash left half done). */
export function exchangeSpoolPending(dataDir: string, appId: string): boolean {
  const file = exchangeSpoolPath(dataDir, appId);
  try {
    if (existsSync(file) && statSync(file).size > 0) return true;
    const dir = dirname(file);
    const prefix = `${basename(file)}.`;
    return readdirSync(dir).some(name => name.startsWith(prefix) && name.endsWith('.draining'));
  } catch {
    return false;
  }
}

/**
 * Append what was spooled while the daemon could not take it. Batches a crash
 * left behind (`*.draining`) go first, then the spool. A line that cannot be
 * appended stops the drain: it and every line after it go back to the spool,
 * in order, and the error is thrown. Lines that do not parse are dropped.
 * Cheap when there is nothing to do (one stat).
 */
export function drainLarkExchangeSpool(
  dataDir: string, appId: string, append: (exchange: LarkExchangeV1) => void,
): number {
  if (!exchangeSpoolPending(dataDir, appId)) return 0;
  const file = exchangeSpoolPath(dataDir, appId);
  const prefix = `${basename(file)}.`;
  const batches = readdirSync(dirname(file))
    .filter(name => name.startsWith(prefix) && name.endsWith('.draining')).sort()
    .map(name => join(dirname(file), name));
  try {
    if (existsSync(file) && statSync(file).size > 0) {
      const taken = `${file}.${Date.now().toString().padStart(15, '0')}-${process.pid}.draining`;
      renameSync(file, taken);
      batches.push(taken);
    }
  } catch { /* drained by the batches alone */ }
  let count = 0;
  for (const batch of batches) {
    const lines = readFileSync(batch, 'utf8').split('\n').filter(line => line.trim());
    for (let index = 0; index < lines.length; index++) {
      let entry: { appId?: unknown; exchange?: unknown };
      try { entry = JSON.parse(lines[index]!); } catch { continue; }
      if (entry.appId !== appId || !parseLarkExchange(entry.exchange)) continue;
      try {
        append(entry.exchange);
      } catch (error) {
        // Keep the unappended tail, including later batches, for the next drain.
        const rest = [...lines.slice(index), ...batches.slice(batches.indexOf(batch) + 1)
          .flatMap(next => readFileSync(next, 'utf8').split('\n').filter(line => line.trim()))];
        appendFileSync(file, rest.map(line => line + '\n').join(''), { mode: 0o600 });
        for (const done of batches.slice(batches.indexOf(batch))) { try { unlinkSync(done); } catch { /* gone */ } }
        throw error;
      }
      count++;
    }
    try { unlinkSync(batch); } catch { /* already gone */ }
  }
  return count;
}

export interface ExchangeRecorder {
  /** The daemon owns this bot's journal. */
  owns(appId: string): boolean;
  appendLocally(appId: string, exchange: LarkExchangeV1): void;
  forward(appId: string, exchange: LarkExchangeV1): Promise<void>;
  dataDir(): string;
}

/** The recorder the transport listener calls. Never rejects. */
export function createExchangeRecorder(deps: ExchangeRecorder, now: () => number = Date.now) {
  const coalesce = createStreamingCoalescer(now);
  return async (appId: string, exchange: LarkExchangeV1): Promise<void> => {
    if (!coalesce(exchange)) return;
    if (deps.owns(appId)) {
      try { deps.appendLocally(appId, exchange); return; } catch (error) {
        // Keep it durable: the spool is appended before any read is routed,
        // and while it waits no read is routed for this bot.
        warn(appId, 'exchange_spooled reason=append_failed', error);
      }
    } else {
      try {
        await deps.forward(appId, exchange);
        return;
      } catch (error) {
        warn(appId, 'exchange_spooled', error);
      }
    }
    try { spool(deps.dataDir(), appId, exchange); } catch (spoolError) {
      warn(appId, 'coverage_gap reason=exchange_spool_failed', spoolError);
    }
  };
}

export async function forwardLarkExchange(appId: string, exchange: LarkExchangeV1, route: string): Promise<void> {
  const daemon = findOnlineDaemon(appId);
  if (!daemon) throw new Error('event_journal_owner_offline');
  const response = await fetchDaemonIpc(daemon.ipcPort, route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'exchange', appId, exchange }),
    signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`event_journal_owner_rejected status=${response.status}`);
}

export const defaultDataDir = (): string => config.session.dataDir;
