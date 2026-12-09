import { createHash } from 'node:crypto';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { getBot, loadBotConfigsCached, type BotConfig } from '../../../bot-registry.js';
import { readGlobalConfig } from '../../../global-config.js';
import { readPluginRegistryReadOnly } from '../../../services/plugin-registry-store.js';
import { findOnlineDaemon } from '../../../utils/daemon-discovery.js';
import { logger } from '../../../utils/logger.js';
import { fetchDaemonIpc } from '../../daemon-ipc-auth.js';
import { grantedTypes } from '../grants.js';
import { eventGranted, resolveEventObservers } from './grants.js';
import type { EventV1 } from './contract.js';
import { EventJournal } from './journal.js';
import { pluginEventPolicy } from './policy.js';
import { buildHostEvent, hostEventType, parseHostEventRequest, type HostEventRequest, type HostReceipt } from './host-events.js';
import { canPropose } from './proposals.js';
import { appendLarkExchange, defaultDataDir, drainLarkExchangeSpool, exchangeObservers, exchangeSpoolPending } from './lark-exchange.js';

/** Daemon IPC route through which other processes hand host events to the
 * daemon that owns the bot's journal. */
export const HOST_EVENT_ROUTE = '/api/plugin-events/host';
/** The bound upstream BotMux's CLI puts on its daemon IPC calls (cli.ts). */
const FORWARD_TIMEOUT_MS = 15_000;

export { eventId } from './host-events.js';

export function openEventJournal(dataDir: string, appId: string): EventJournal {
  const dir = join(dataDir, 'plugin-events');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${createHash('sha256').update(appId).digest('hex')}.sqlite`);
  closeSync(openSync(file, 'a', 0o600));
  const { maxAttempts, retryBaseMs } = pluginEventPolicy();
  return new EventJournal(file, { maxAttempts, retryBaseMs });
}

/**
 * The daemon that serves a bot is the only process that writes its journal.
 * It claims the journal once at startup and keeps one connection open for the
 * life of the process. Every other process (`botmux send`, the dashboard)
 * forwards its host events to that daemon over IPC instead of opening the file.
 */
const owned = new Map<string, { dataDir: string; journal?: EventJournal }>();

export function claimEventJournal(appId: string, dataDir: string): void {
  if (owned.get(appId)?.dataDir === dataDir) return;
  releaseEventJournal(appId);
  owned.set(appId, { dataDir });
}

export function ownsEventJournal(appId: string): boolean {
  return owned.has(appId);
}

/** The owning process's long-lived journal connection, opened on first use. */
export function ownedEventJournal(appId: string): EventJournal {
  const entry = owned.get(appId);
  if (!entry) throw new Error('event_journal_not_owned');
  return entry.journal ??= openEventJournal(entry.dataDir, appId);
}

export function releaseEventJournal(appId: string): void {
  owned.get(appId)?.journal?.close();
  owned.delete(appId);
}

type Draft = Omit<EventV1, 'seq'>;
const gaps = new Map<string, { last: number; total: number }>();

/** Rate-limited coverage-gap log. The error summary carries the SQLite or
 * transport reason (for example `SQLITE_BUSY`), never an event body. */
function gap(appId: string, reason: string, count = 1, error?: unknown): void {
  const now = Date.now();
  const entry = gaps.get(appId) ?? { last: -Infinity, total: 0 };
  entry.total += count;
  gaps.set(appId, entry);
  if (now - entry.last < 60_000) return;
  entry.last = now;
  const cause = error === undefined ? '' : ` error=${errorSummary(error)}`;
  logger.warn(`[plugin-events] app=${appId} coverage_gap reason=${reason} total=${entry.total}${cause}`);
}

/**
 * A loggable cause. Only messages known to carry no provider data are kept:
 * SQLite's own errors and this module's `event_*` codes. Anything else (a JSON
 * parse error quotes its input, for one) is reduced to its name and code.
 */
export function errorSummary(error: unknown): string {
  if (!(error instanceof Error)) return '"unknown"';
  const raw = (error as { code?: unknown }).code;
  const code = typeof raw === 'string' ? raw : undefined;
  const message = error.message.split('\n')[0]!.slice(0, 120);
  const safe = /^event_[a-z_]+( status=\d{3})?$/.test(message) || /SQLITE/.test(code ?? error.name);
  const text = safe
    ? (code && !message.includes(code) ? `${code}: ${message}` : message)
    : [error.name, code].filter(Boolean).join(' ');
  return JSON.stringify(text);
}

function recipients(appId: string, event: Draft, bot: BotConfig) {
  if (!bot.pluginGrants) return [];
  const all = resolveEventObservers(bot, readGlobalConfig(), readPluginRegistryReadOnly())
    .filter(observer => observer.types.has(event.providerType) && eventGranted(observer.grant, event));
  if (all.length > 64) gap(appId, 'recipient_limit', all.length - 64);
  return all.slice(0, 64).map(observer => observer.pluginId);
}

function observes(bot: BotConfig, type: string): boolean {
  return !!bot.pluginGrants && Object.values(bot.pluginGrants)
    .some(grant => grantedTypes(grant, 'observe').has(type));
}

function indexesSender(request: HostReceipt): boolean {
  return request.op === 'delivery' && request.operation === 'send' && !!request.correlation?.sessionId;
}

/** Append a host event in the owning daemon. Throws on journal errors. */
function appendHostEvent(request: HostReceipt): void {
  const { appId } = request;
  const type = hostEventType(request);
  const index = request.op === 'delivery' && request.operation === 'send';
  const senderIndex = indexesSender(request);
  let bot;
  try { bot = getBot(appId)?.config; } catch { return; }
  if (!bot) return;
  const observers = observes(bot, type)
    ? resolveEventObservers(bot, readGlobalConfig(), readPluginRegistryReadOnly())
      .filter(observer => observer.types.has(type))
    : [];
  if (!observers.length && !senderIndex) return;
  const journal = ownedEventJournal(appId);
  const event = buildHostEvent(request, (tenant, message) => journal.locate(tenant, message));
  const eligible = observers.filter(observer => eventGranted(observer.grant, event));
  // Store the sending session independently of the grants in effect at send
  // time. Only entitled observers receive the delivery event itself.
  const sender = senderIndex && event.scope.kind === 'chat' && event.subject?.kind === 'message'
    && event.correlation?.sessionId
    ? { chat: event.scope.id, message: event.subject.id, correlation: event.correlation } : undefined;
  if (!eligible.length && !sender) return;
  if (sender) journal.rememberSender(sender.chat, sender.message, sender.correlation, event.receivedAt);
  if (eligible.length) {
    if (eligible.length > 64) gap(appId, 'recipient_limit', eligible.length - 64);
    const bounded = eligible.slice(0, 64);
    const proposalRecipients = bounded.filter(observer => canPropose(observer, event)).map(observer => observer.pluginId);
    const lost = journal.append(proposalRecipients.length ? { ...event, proposalRecipients } : event,
      bounded.map(observer => observer.pluginId));
    if (lost) gap(appId, 'retention', lost);
  }
  if (index) journal.index(event);
}

/**
 * Record a host event. In the daemon that owns the journal this appends
 * synchronously; elsewhere it forwards the request to that daemon. The promise
 * never rejects: a lost receipt is logged as a coverage gap with its cause.
 */
export function publishHostEvent(request: HostReceipt): Promise<void> {
  const { appId } = request;
  if (ownsEventJournal(appId)) {
    try { appendHostEvent(request); }
    catch (error) { gap(appId, 'host_append_failed', 1, error); }
    return Promise.resolve();
  }
  let bot;
  try { bot = getBot(appId)?.config; } catch { return Promise.resolve(); }
  if (!bot || (!indexesSender(request) && !observes(bot, hostEventType(request)))) return Promise.resolve();
  return forwardHostEvent(request).catch(error => gap(appId, 'host_forward_failed', 1, error));
}

async function forwardHostEvent(request: HostReceipt): Promise<void> {
  const daemon = findOnlineDaemon(request.appId);
  if (!daemon) throw new Error('event_journal_owner_offline');
  const response = await fetchDaemonIpc(daemon.ipcPort, HOST_EVENT_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`event_journal_owner_rejected status=${response.status}`);
  }
  await response.body?.cancel();
}

export type HostEventIpcResult = { status: number; body: Record<string, unknown> };

export type TurnSourceMessageResolver = (sessionId: string, turnId: string) => string | undefined;

function enrichDeliverySourceMessageId(
  request: HostReceipt,
  resolveSourceMessageId?: TurnSourceMessageResolver,
): HostReceipt {
  if (request.op !== 'delivery' || !resolveSourceMessageId) return request;
  let correlation = request.correlation;
  if (correlation?.sessionId && correlation.turnId && !correlation.sourceMessageId) {
    const resolved = resolveSourceMessageId(correlation.sessionId, correlation.turnId);
    if (resolved?.startsWith('om_')) correlation = { ...correlation, sourceMessageId: resolved };
  }
  let publicationOrigin = request.publicationOrigin;
  if (publicationOrigin?.sessionId && publicationOrigin.turnId && !publicationOrigin.sourceMessageId) {
    const resolved = resolveSourceMessageId(publicationOrigin.sessionId, publicationOrigin.turnId);
    if (resolved?.startsWith('om_')) publicationOrigin = { ...publicationOrigin, sourceMessageId: resolved };
  }
  if (correlation === request.correlation && publicationOrigin === request.publicationOrigin) return request;
  return { ...request, ...(correlation ? { correlation } : {}), ...(publicationOrigin ? { publicationOrigin } : {}) };
}

/** Daemon side of {@link HOST_EVENT_ROUTE}. Only the owning daemon accepts. */
export function acceptHostEventRequest(
  raw: unknown,
  resolveSourceMessageId?: TurnSourceMessageResolver,
): HostEventIpcResult {
  const request = parseHostEventRequest(raw);
  if (!request) return { status: 400, body: { ok: false, error: 'invalid_host_event' } };
  if (!ownsEventJournal(request.appId)) return { status: 409, body: { ok: false, error: 'event_journal_not_owned' } };
  try {
    if (request.op === 'exchange') {
      // Newer exchanges wait behind an older tail the journal could not take.
      if (!drainOwnedExchangeSpool(request.appId)) {
        return { status: 503, body: { ok: false, error: 'exchange_spool_pending' } };
      }
      const lost = appendLarkExchange(ownedEventJournal(request.appId), request.appId,
        exchangeObservers(request.appId), request.exchange);
      if (lost) gap(request.appId, 'retention', lost);
      return { status: 200, body: { ok: true } };
    }
    if (request.op === 'webhook') {
      return { status: 200, body: { ok: true, accepted: appendWebhookEventLocally(request.event, request.fingerprint) } };
    }
    appendHostEvent(enrichDeliverySourceMessageId(request, resolveSourceMessageId));
    return { status: 200, body: { ok: true } };
  } catch (error) {
    if (error instanceof Error && error.message === 'event_body_too_large') {
      return { status: 413, body: { ok: false, error: 'event_body_too_large' } };
    }
    gap(request.appId, request.op === 'webhook' ? 'webhook_append_failed' : 'host_append_failed', 1, error);
    return { status: 503, body: { ok: false, error: 'event_journal_unavailable' } };
  }
}

function appendWebhookEventLocally(event: Draft, fingerprint: string): boolean {
  const appId = event.source.appId;
  const bot = loadBotConfigsCached().find(bot => bot.larkAppId === appId);
  if (!bot) throw new Error('event_bot_unavailable');
  const plugins = recipients(appId, event, bot);
  const { conflict, lost } = ownedEventJournal(appId).appendWebhook(event, fingerprint, plugins);
  if (lost) gap(appId, 'retention', lost);
  return !conflict;
}

type ProxyToDaemon = (appId: string, route: string, init: RequestInit) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * Commit a webhook ingress event through the daemon that owns the bot's
 * journal. Resolves to false for an idempotency conflict and throws when the
 * event was not committed, so the caller can answer with a retryable error.
 */
export async function appendWebhookEvent(event: Draft, fingerprint: string, proxyToDaemon: ProxyToDaemon): Promise<boolean> {
  const request: HostEventRequest = { op: 'webhook', appId: event.source.appId, event, fingerprint };
  const response = await proxyToDaemon(request.appId, HOST_EVENT_ROUTE, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
  });
  let body: { accepted?: unknown; error?: unknown } | undefined;
  try { body = JSON.parse(await response.text()); } catch { /* reported below */ }
  if (response.status === 413) throw new Error('event_body_too_large');
  if (response.status !== 200 || typeof body?.accepted !== 'boolean') {
    throw new Error(`event_journal_unavailable status=${response.status}`);
  }
  return body.accepted;
}

const drainedThrough = new Map<string, number>();

/**
 * Append exchanges spooled while this daemon could not take them, before
 * anything newer of this bot is appended or any read is routed. Returns
 * whether the spool is empty now (false: appending failed or the spool cannot
 * be read; the rest waits, and newer exchanges must queue behind it).
 */
export function drainOwnedExchangeSpool(appId: string, dataDir = defaultDataDir()): boolean {
  if (!ownsEventJournal(appId)) return true;
  const pending = exchangeSpoolPending(dataDir, appId);
  if (pending === 'unreadable') { gap(appId, 'exchange_spool_unreadable'); return false; }
  if (!pending) return true;
  try {
    const journal = ownedEventJournal(appId);
    const count = drainLarkExchangeSpool(dataDir, appId, exchange => {
      const lost = appendLarkExchange(journal, appId, exchangeObservers(appId), exchange);
      if (lost) gap(appId, 'retention', lost);
    });
    if (count) {
      drainedThrough.set(appId, journal.maxSeq());
      logger.info(`[plugin-events] app=${appId} appended ${count} spooled exchange(s)`);
    }
    return true;
  } catch (error) {
    gap(appId, 'exchange_spool_unappended', 1, error);
    return false;
  }
}

/** The newest journal position that late (spooled) exchanges reached. */
export function lateExchangesThrough(appId: string): number {
  return drainedThrough.get(appId) ?? 0;
}
