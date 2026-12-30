import { getBot, getBotOpenId } from '../../../bot-registry.js';
import { isFeishuSourceMessageId } from '../../../services/feishu-input-fragments.js';
import { readGlobalConfig } from '../../../global-config.js';
import { readPluginRegistryReadOnly } from '../../../services/plugin-registry-store.js';
import { logger } from '../../../utils/logger.js';
import { eventSourceForType, HOST_GAP_EVENT, isDelegableReason, type DeliveryGapV1, type EventV1, type MessageAddressingV1 } from './contract.js';
import { claimEventJournal, drainOwnedExchangeSpool, errorSummary, ownedEventJournal } from './publisher.js';
import { feishuEvent, MESSAGE_RECEIVED, REACTION_CREATED, REACTION_DELETED, REACTION_EVENTS, SPARSE_MESSAGE_EVENTS, type FeishuMessageLocation } from './feishu.js';
import { grantHasCapability, grantReachesChats, PROPOSAL_CAPABILITIES } from '../grants.js';
import { eventAllows, eventGranted, resolveEventObservers, type EventObserver } from './grants.js';
import { EventJournal, type DeliveryLane, type PendingEvent, type PendingGap } from './journal.js';
import { createLaneScheduler, type DeliveryOutcome } from './delivery.js';
import { eventId } from './host-events.js';
import { deliverPluginEvent, exchangePluginProposals } from './service.js';
import { canPropose, delegableFor, deliveryDisposition, drainProposals, reactionStartProposers, startProposers, submitProposals, supportsReactionAppend, supportsSourceAppend, type ProposalHost } from './proposals.js';
import { hasProposalStore, ProposalStore, type NativeFacts } from './proposal-store.js';
import { MAX_LANES_IN_FLIGHT, proposalTtl } from './policy.js';
import { proposalIdFromTurnId } from './proposal-contract.js';
import { withUnroutedLarkRead } from '../../../im/lark/transport/hooks.js';
import { exchangeObserved } from './lark-exchange.js';

export function eventObserversForBot(larkAppId: string): EventObserver[] {
  let bot;
  try { bot = getBot(larkAppId)?.config; } catch { return []; }
  if (!bot?.pluginGrants) return [];
  const observers = resolveEventObservers(bot, readGlobalConfig(), readPluginRegistryReadOnly());
  if (!bot.apiOnly) return observers;
  return observers.flatMap(observer => {
    const types = new Set([...observer.types].filter(type => eventSourceForType(type) !== 'feishu'));
    return types.size ? [{ ...observer, types }] : [];
  });
}

type ReadMessageLocation = (messageId: string, signal: AbortSignal) => Promise<FeishuMessageLocation | undefined>;
const APP_NATIVE_OUTCOME_WAIT_MS = 3_000;

interface RuntimeOptions {
  appId: string;
  openJournal: () => EventJournal;
  /** Defaults to closing the connection. The daemon keeps its owned journal
   * open for the life of the process. */
  closeJournal?: (journal: EventJournal) => void;
  observers: () => EventObserver[];
  deliver: typeof deliverPluginEvent;
  report: (message: string) => void;
  botOpenId?: () => string | undefined;
  now?: () => number;
  readMessageLocation?: ReadMessageLocation;
  proposals?: { dataDir: string; host: ProposalHost };
  exchange?: typeof exchangePluginProposals;
  /** Lanes of one plugin in flight at once; defaults to MAX_LANES_IN_FLIGHT. */
  maxLanesInFlight?: number;
}

/** Per-plugin delivery figures, reported once a minute when there were any. */
class DeliveryStats {
  private readonly plugins = new Map<string, { latencies: number[]; acked: number; retries: number; gaps: number; peak: number }>();
  private entry(pluginId: string) {
    let entry = this.plugins.get(pluginId);
    if (!entry) this.plugins.set(pluginId, entry = { latencies: [], acked: 0, retries: 0, gaps: 0, peak: 0 });
    return entry;
  }
  acked(pluginId: string, latency: number, inFlight: number) {
    const entry = this.entry(pluginId);
    entry.acked++;
    if (entry.latencies.length < 4096) entry.latencies.push(Math.max(0, latency));
    entry.peak = Math.max(entry.peak, inFlight);
  }
  retried(pluginId: string) { this.entry(pluginId).retries++; }
  gap(pluginId: string) { this.entry(pluginId).gaps++; }
  /** One line per plugin since the last call, then reset. */
  drain(): string[] {
    const lines: string[] = [];
    for (const [pluginId, { latencies, acked, retries, gaps, peak }] of this.plugins) {
      const sorted = latencies.sort((a, b) => a - b);
      const at = (q: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
      lines.push(`delivery plugin=${pluginId} acked=${acked} received_to_ack_ms=p50:${at(0.5)},p90:${at(0.9)},max:${sorted.at(-1) ?? 0}`
        + ` lanes_in_flight_peak=${peak} retries=${retries} gaps=${gaps}`);
    }
    this.plugins.clear();
    return lines;
  }
}


const MESSAGE_UPDATED = 'im.message.updated_v1';
const isMessageEvent = (type: string) => type === MESSAGE_RECEIVED || type === MESSAGE_UPDATED;

/**
 * Addressing facts of a message: whom it mentions and what it replies to.
 * Mentions come from the provider's mention list; the replied-to author from
 * this bot's confirmed sends and the journal's message locations.
 */
export function messageAddressing(
  event: Omit<EventV1, 'seq'>, appId: string, botOpenId: string | undefined,
  confirmedSender: (chat: string, message: string) => EventV1['correlation'] | undefined,
  locate: (tenant: string, message: string) => FeishuMessageLocation | undefined,
): MessageAddressingV1 | undefined {
  if (!isMessageEvent(event.providerType) || event.scope.kind !== 'chat') return;
  const data = event.data as { sparse?: boolean; parentId?: string;
    mentions?: Array<{ name?: string; actor?: EventV1['actor'] }> };
  if (data.sparse) return;
  const isBot = (actor: EventV1['actor'] | undefined) => !!actor && (actor.appId === appId
    || (!!botOpenId && actor.openId === botOpenId));
  let mentionsBot = false;
  let mentionsAll = false;
  const mentioned: MessageAddressingV1['mentioned'] = [];
  for (const mention of data.mentions ?? []) {
    const actor = mention.actor;
    if (actor?.openId === 'all' || actor?.userId === 'all') { mentionsAll = true; continue; }
    if (isBot(actor)) { mentionsBot = true; continue; }
    if (mentioned.length >= 32) continue;
    mentioned.push({ kind: actor?.kind ?? 'unknown', ...(actor?.openId ? { openId: actor.openId } : {}),
      ...(actor?.appId ? { appId: actor.appId } : {}), ...(mention.name ? { name: mention.name } : {}) });
  }
  const addressing: MessageAddressingV1 = { mentionsBot, mentionsAll, mentioned };
  if (data.parentId) {
    const sender = confirmedSender(event.scope.id, data.parentId);
    if (sender) {
      addressing.repliesTo = { messageId: data.parentId, author: 'bot',
        ...(sender.proposalId || proposalIdFromTurnId(sender.turnId) ? { pluginTurn: true } : {}) };
    } else {
      const author = locate(event.source.tenantKey ?? '', data.parentId)?.target?.author;
      addressing.repliesTo = { messageId: data.parentId, author: !author ? 'unknown' : isBot(author) ? 'bot' : 'other' };
    }
  }
  return addressing;
}

export function createEventObserverRuntime(options: RuntimeOptions) {
  const abort = new AbortController();
  const now = options.now ?? Date.now;
  let journal: EventJournal | undefined;
  let proposals: ProposalStore | undefined;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastStatus = '';
  let lastStatusLog = -Infinity;
  let lastGapLog = -Infinity;
  let lastDeliveryLog = now();
  let gaps = 0;
  let proposalCursor = 0;
  let unsubscribe: (() => void) | undefined;
  const stats = new DeliveryStats();
  const coverageGap = (reason: string, count = 1, error?: unknown) => {
    gaps += count;
    if (now() - lastGapLog < 60_000) return;
    lastGapLog = now();
    options.report(`coverage_gap reason=${reason} total=${gaps}${error === undefined ? '' : ` error=${errorSummary(error)}`}`);
  };
  const open = () => {
    if (journal) return journal;
    const opened = options.openJournal();
    // The journal's single writer reports every commit: deliver at once.
    unsubscribe = opened.onAppend(lanes => { for (const lane of lanes) scheduler.wake(lane); });
    return journal = opened;
  };
  const proposalStore = (create = false) => {
    if (!options.proposals) return;
    const { dataDir } = options.proposals;
    if (!proposals && (create || hasProposalStore(dataDir, options.appId))) {
      const store = new ProposalStore(dataDir, options.appId);
      try { store.recover(); } catch (error) { store.close(); throw error; }
      proposals = store;
    }
    return proposals;
  };

  const lookups = new Set<Promise<void>>();
  const reactionRefreshes = new Map<Promise<void>, string>();

  function classifyReaction(store: EventJournal, event: Omit<EventV1, 'seq'>, location: FeishuMessageLocation,
    observers: EventObserver[], verified: boolean) {
    const { messageId } = event.data as { messageId: string };
    const author = location.target?.author;
    if (author?.kind === 'app' && (author.appId === options.appId
      || (!!author.openId && event.source.kind === 'feishu' && author.openId === event.source.botOpenId))) {
      const sender = store.confirmedSender(location.chatId, messageId);
      if (sender?.sessionId) {
        const proposalId = sender.proposalId ?? proposalIdFromTurnId(sender.turnId);
        event.correlation = proposalId ? { ...sender, proposalId } : sender;
      }
    }
    event.reactionTargetMode = 'location';
    const [proposer, competing] = reactionStartProposers(observers, location.chatId);
    const host = options.proposals?.host;
    // Removals carry the same classification so the plugin can cancel its batch.
    const candidate = { ...event, providerType: REACTION_CREATED, reactionStartEligible: true };
    event.reactionStartEligible = verified && !!author && !!host && !!proposer && !competing
      && canPropose(proposer, candidate) && host.hasReactionTarget?.(event) === true
      && host.canStart(event, { untrusted: false });
  }

  function finishReactionRefresh(store: EventJournal, event: Omit<EventV1, 'seq'>, location?: FeishuMessageLocation) {
    const { reactionRefreshRecipients: waiting, ...verified } = event;
    if (!waiting || abort.signal.aborted) return;
    const observers = options.observers();
    if (location) {
      const { messageId } = event.data as { messageId: string };
      store.rememberLocation(event.source.tenantKey ?? '', messageId, location, event.receivedAt);
      verified.scope = { kind: 'chat', id: location.chatId, threadId: location.threadId };
      verified.data = { ...event.data as object, target: location.target };
      delete verified.correlation;
      classifyReaction(store, verified, location, observers, true);
    }
    const recipients = observers.filter(observer => waiting.includes(observer.pluginId)
      && observer.types.has(event.providerType) && eventGranted(observer.grant, verified));
    const proposalRecipients = recipients.filter(observer => canPropose(observer, verified)).map(o => o.pluginId);
    if (proposalRecipients.length) verified.proposalRecipients = proposalRecipients;
    const lost = store.finishReactionRefresh(verified, recipients.map(o => o.pluginId));
    if (lost) coverageGap('retention', lost);
  }

  function startReactionRefresh(store: EventJournal, event: Omit<EventV1, 'seq'>) {
    const read = options.readMessageLocation;
    if (!read || event.scope.kind !== 'chat') return;
    if (lookups.size + reactionRefreshes.size >= 8) {
      coverageGap('reaction_lookup_limit');
      finishReactionRefresh(store, event);
      return;
    }
    const chatId = event.scope.id;
    const { messageId } = event.data as { messageId: string };
    const refresh = Promise.resolve()
      .then(async () => {
        let location: FeishuMessageLocation | undefined;
        try {
          location = await withUnroutedLarkRead(() => read(messageId, abort.signal));
          if (!location?.target || location.chatId !== chatId) {
            location = undefined;
            if (!abort.signal.aborted) coverageGap('reaction_location_unavailable');
          }
        } catch {
          if (!abort.signal.aborted) coverageGap('reaction_lookup_failed');
        }
        finishReactionRefresh(store, event, location);
      })
      .catch(error => coverageGap('append_failed', 1, error))
      .finally(() => reactionRefreshes.delete(refresh));
    reactionRefreshes.set(refresh, event.id);
  }

  const tap = (
    type: string, data: unknown,
    metadata?: { stableId?: string; provenance?: EventV1['provenance']; receivedAt?: number;
      verifiedChatId?: string; messageSnapshot?: unknown },
    resolved?: FeishuMessageLocation,
    lookupFailed = false,
  ) => {
    if (abort.signal.aborted || eventSourceForType(type) !== 'feishu') return;
    try {
      const observers = options.observers();
      const eligible = observers.filter(observer => observer.types.has(type));
      const index = type === MESSAGE_RECEIVED
        ? observers.filter(observer => [...observer.types].some(t => SPARSE_MESSAGE_EVENTS.has(t)))
        : [];
      const recall = type === 'im.message.recalled_v1' && !!options.proposals;
      if (!eligible.length && !index.length && !recall) return;
      const store = open();
      const projection = {
        ...metadata,
        botOpenId: options.botOpenId?.(),
        locateMessage: (tenant: string, messageId: string) => resolved ?? store.locate(tenant, messageId),
        raw: eligible.some(observer => grantHasCapability(observer.grant, 'raw')),
      };
      const receivedAt = metadata?.receivedAt ?? now();
      const event = feishuEvent(options.appId, type, data, receivedAt, projection);
      if (!event) { coverageGap('invalid_provider_event'); return; }
      const reaction = REACTION_EVENTS.has(type);
      if (reaction) {
        const { messageId } = event.data as { messageId?: string };
        if (!isFeishuSourceMessageId(messageId)) return;
        const tenant = event.source.tenantKey ?? '';
        const known = resolved ?? store.locate(tenant, messageId);
        const grants = eligible.filter(({ grant }) => known
          ? eventGranted(grant, { ...event, scope: { kind: 'chat', id: known.chatId } })
          : grantReachesChats(grant, 'observe', type));
        if (!grants.length) return;
        const hasWakeConsumer = !!known && !!options.proposals && event.actor?.kind === 'user'
          && reactionStartProposers(observers, known.chatId).length !== 0;
        // An indexed main-line message may since have become a topic opener.
        const refreshMain = hasWakeConsumer && !known?.threadId;
        const staged = type === REACTION_CREATED ? store.reactionObservation(event.id) : undefined;
        if (staged?.reactionRefreshRecipients) {
          // The observation is already durable. Duplicate provider deliveries can
          // still compete to fill the wake row, as on the unsplit path.
          const retry = { ...staged, receivedAt };
          if (!resolved && !lookupFailed) startReactionRefresh(store, retry);
          else finishReactionRefresh(store, retry, staged.scope.kind === 'chat' && resolved?.chatId === staged.scope.id
            ? resolved : undefined);
          return;
        }
        if (!resolved && !lookupFailed && (!known?.target?.author || refreshMain) && options.readMessageLocation) {
          // The indexed chat is sufficient for creation-only observers, even
          // when a topic send still needs author evidence for the wake.
          if (!staged && type === REACTION_CREATED && hasWakeConsumer && known
            && lookups.size + reactionRefreshes.size < 8) {
            const bounded = grants.slice(0, 64);
            const early = bounded.filter(observer => !observer.types.has(REACTION_DELETED)
              && !observer.proposeTypes?.has(type));
            if (early.length && early.length < bounded.length) {
              const waiting = bounded.filter(observer => !early.includes(observer)).map(o => o.pluginId);
              classifyReaction(store, event, known, observers, false);
              const { raw, ...normalized } = event;
              const staged = { ...(bounded.some(observer => eventAllows(observer.grant, 'raw', event)) ? event : normalized),
                reactionRefreshRecipients: waiting };
              const lost = store.appendReactionObservation(staged, early.map(o => o.pluginId));
              if (lost !== undefined) {
                if (grants.length > bounded.length) coverageGap('recipient_limit', grants.length - bounded.length);
                if (lost) coverageGap('retention', lost);
                startReactionRefresh(store, staged);
                return;
              }
              // Keep the legacy read, which may update the location index even
              // though the canonical row prevents a second delivery.
            }
          }
          if (lookups.size + reactionRefreshes.size >= 8) {
            coverageGap('reaction_lookup_limit');
            tap(type, data, { ...metadata, receivedAt }, undefined, true);
            return;
          }
          const read = options.readMessageLocation;
          const lookup = Promise.resolve()
            // The runtime's own read never goes to a read server (it may be the plugin that is waiting).
            .then(() => withUnroutedLarkRead(() => read(messageId, abort.signal)))
            .then(location => {
              if (!location?.target || (known && known.chatId !== location.chatId)) {
                coverageGap('reaction_location_unavailable');
                tap(type, data, { ...metadata, receivedAt }, undefined, true);
                return;
              }
              tap(type, data, { ...metadata, receivedAt }, location);
            })
            .catch(() => {
              if (abort.signal.aborted) return;
              coverageGap('reaction_lookup_failed');
              tap(type, data, { ...metadata, receivedAt }, undefined, true);
            })
            .finally(() => lookups.delete(lookup));
          lookups.add(lookup);
          return;
        }
        if (!known) return;
        if (resolved) store.rememberLocation(tenant, messageId, resolved, receivedAt);
        classifyReaction(store, event, known, observers, !lookupFailed && (!refreshMain || !!resolved));
      }
      if (options.proposals && isMessageEvent(type)) {
        const addressing = messageAddressing(event, options.appId, projection.botOpenId,
          (chat, message) => store.confirmedSender(chat, message), (tenant, message) => store.locate(tenant, message));
        if (addressing) event.addressing = addressing;
      }
      if (index.some(observer => [...observer.types].some(t => SPARSE_MESSAGE_EVENTS.has(t)
        && eventGranted(observer.grant, { ...event, providerType: t })))) store.index(event);
      const recipients = eligible.filter(observer => eventGranted(observer.grant, event));
      // Retain the recall for reaction dispatch even without a recall observer.
      if (!recipients.length && !(recall && event.scope.kind === 'chat'
        && reactionStartProposers(observers, event.scope.id).length)) return;
      const boundedRecipients = recipients.slice(0, 64);
      if (boundedRecipients.length < recipients.length) {
        coverageGap('recipient_limit', recipients.length - boundedRecipients.length);
      }
      const { raw, ...normalized } = event;
      const selfEvent = event.actor?.kind === 'app'
        && (event.actor.appId === options.appId
          || (!!event.actor.openId && event.actor.openId === projection.botOpenId));
      const proposalRecipients = options.proposals && !selfEvent && (!reaction || type === REACTION_CREATED)
        ? boundedRecipients.filter(observer => canPropose(observer, event)).map(observer => observer.pluginId)
        : [];
      const stored = {
        ...(boundedRecipients.some(observer => eventAllows(observer.grant, 'raw', event)) ? event : normalized),
        ...(proposalRecipients.length ? { proposalRecipients } : {}),
      };
      const lost = store.append(stored, boundedRecipients.map(o => o.pluginId));
      if (lost) coverageGap('retention', lost);
    } catch (error) {
      // The summary names the journal error class; never the event body.
      coverageGap('append_failed', 1, error);
    }
  };

  /** Deliver a lane's head event. Journal writes settle it; the outcome says
   * when the lane may go on. */
  const send = async (store: EventJournal, pending: PendingEvent): Promise<DeliveryOutcome> => {
    const { pluginId, event } = pending;
    const observer = options.observers().find(o => o.pluginId === pluginId);
    if (!observer?.types.has(event.providerType) || !eventGranted(observer.grant, event)) {
      store.advance(pending);
      return { kind: 'done' };
    }
    const { raw, proposalRecipients, reactionRefreshRecipients: _refresh, ...envelope } = event;
    const actor = event.actor;
    const self = actor?.kind === 'app' && (actor.appId === options.appId
      || (!!actor.openId && actor.openId === options.botOpenId?.()));
    const propose = !self && !!options.proposals
      && proposalRecipients?.includes(pluginId) === true
      && canPropose(observer, envelope);
    // A message router can judge another app's unclaimed message without
    // gaining a permit to start a turn from it.
    const observeAppOutcome = !self && !!options.proposals && actor?.kind === 'app'
      && event.provenance === 'live' && observer.proposeTypes?.has(event.providerType) === true
      && eventAllows(observer.grant, 'turn.start', envelope);
    let payload = raw !== undefined && eventAllows(observer.grant, 'raw', event) ? { ...envelope, raw } : envelope;
    let submitted = false;
    let unsettledPending = false;
    let settledDelegable = true;
    try {
      if ((propose || observeAppOutcome) && isMessageEvent(event.providerType) && event.subject?.kind === 'message') {
        const effects = proposalStore(true)!;
        // Receive and edit events of one message carry the same, latest
        // decision. The revision binds a start to it: a newer decision
        // (an edit the host acts on) makes that start fail at commit.
        const disposition = effects.native(event.subject.id);
        if (disposition?.state === 'pending') {
          // Separate short native-outcome wait from the 30-minute proposal TTL
          // so an unsettled app message never stalls the whole chat lane.
          const wait = (actor?.kind === 'app' || !propose) ? APP_NATIVE_OUTCOME_WAIT_MS : proposalTtl();
          const until = disposition.modified + wait;
          if (until > now()) return { kind: 'held', message: event.subject.id, until };
          unsettledPending = true;
        }
        // The decline reason is a fact for every plugin; whether it is
        // delegable to this one depends on its grant (delegableFor).
        const shared = deliveryDisposition(disposition?.state) ?? 'prohibited';
        const delegable = delegableFor(observer.grant, envelope, disposition);
        settledDelegable = delegable;
        const legacy = shared === 'eligible' && !observeAppOutcome && !delegable ? 'prohibited' : shared;
        const reason = disposition?.state === 'pending' ? 'unclassified'
          : disposition?.state === 'recalled' ? undefined : disposition?.reason ?? undefined;
        payload = { ...payload,
          nativeDisposition: legacy,
          nativeRevision: disposition?.revision,
          native: legacy === 'claimed'
            ? { disposition: 'claimed', delegable: false, revision: disposition?.revision ?? 0 }
            : { disposition: 'declined', ...(reason ? { reason } : {}), delegable,
              ...(disposition?.talk ? { talk: disposition.talk } : {}), revision: disposition?.revision ?? 0 },
        };
      }
      const allowPropose = propose && !self && !unsettledPending
        && (actor?.kind !== 'app' || !isMessageEvent(event.providerType) || settledDelegable);
      if (allowPropose) {
        proposalStore(true)!.permit(pluginId, payload, now());
      }
      const intents = allowPropose
        ? await options.deliver(pluginId, payload, abort.signal, true)
        : await options.deliver(pluginId, payload, abort.signal);
      if (allowPropose && intents?.length) {
        submitProposals(proposalStore(true)!, pluginId, intents, now());
        submitted = true;
      }
    } catch (error) {
      if (abort.signal.aborted) return { kind: 'stalled' };
      const reason = error instanceof Error && /^event_[a-z_]+$/.test(error.message)
        ? error.message : 'event_delivery_failed';
      if (reason === 'event_service_unavailable') {
        // The service is stopped or restarting; the event is not at fault.
        // Hold the lane (later events wait behind its head) and keep the
        // attempt count, so only events the service rejects are quarantined.
        store.defer(pending, now(), reason);
        return { kind: 'paused' };
      }
      const failed = store.fail(pending, now(), reason);
      options.report(`plugin=${pluginId} seq=${event.seq} error=${reason} attempt=${pending.attempts + 1} quarantined=${failed === 'quarantined'}`);
      if (typeof failed === 'object') {
        stats.retried(pluginId);
        return { kind: 'retry', at: failed.retryAt };
      }
      return { kind: 'done' };
    }
    if (abort.signal.aborted) return { kind: 'stalled' };
    store.advance(pending);
    stats.acked(pluginId, now() - event.receivedAt, scheduler.inFlight(pluginId));
    if (submitted) void runProposals(false);
    return { kind: 'done' };
  };

  /** Deliver a gap in its place in the lane, to a plugin that receives gaps. */
  const sendGap = async (store: EventJournal, gap: PendingGap): Promise<DeliveryOutcome> => {
    const event: EventV1 = {
      schemaVersion: 1, id: eventId(options.appId, HOST_GAP_EVENT, gap.pluginId, gap.partition, gap.id, gap.toSeq, gap.lost),
      source: { kind: 'host', appId: options.appId }, scope: gap.scope, kind: 'delivery.gap', providerType: HOST_GAP_EVENT,
      receivedAt: gap.created, partition: gap.partition, seq: gap.toSeq, provenance: 'live',
      data: {
        reason: gap.reason, lost: gap.lost, fromSeq: gap.fromSeq, toSeq: gap.toSeq,
        firstReceivedAt: gap.firstReceivedAt, lastReceivedAt: gap.lastReceivedAt,
        ...(gap.eventId ? { eventId: gap.eventId } : {}), ...(gap.error ? { error: gap.error } : {}),
      } satisfies DeliveryGapV1,
    };
    const observer = options.observers().find(o => o.pluginId === gap.pluginId);
    if (!observer?.types.has(HOST_GAP_EVENT) || !eventGranted(observer.grant, event)) {
      // The loss was logged as a coverage gap when it happened.
      store.settleGap(gap);
      return { kind: 'done' };
    }
    try {
      await options.deliver(gap.pluginId, event, abort.signal);
    } catch (error) {
      if (abort.signal.aborted) return { kind: 'stalled' };
      const reason = error instanceof Error && /^event_[a-z_]+$/.test(error.message)
        ? error.message : 'event_delivery_failed';
      if (reason === 'event_service_unavailable') {
        store.deferGap(gap, now(), reason);
        return { kind: 'paused' };
      }
      const failed = store.failGap(gap, now(), reason);
      if (failed === 'stale') return { kind: 'retry', at: now() };
      // A gap is never dropped: the lane stays behind it until the plugin takes it.
      if (failed.undeliverable) coverageGap('gap_undeliverable');
      options.report(`plugin=${gap.pluginId} gap=${gap.fromSeq}-${gap.toSeq} error=${reason} attempt=${gap.attempts + 1} lane_blocked=${!!failed.undeliverable}`);
      return { kind: 'retry', at: failed.retryAt };
    }
    if (abort.signal.aborted) return { kind: 'stalled' };
    store.settleGap(gap);
    stats.gap(gap.pluginId);
    return { kind: 'done' };
  };

  const scheduler = createLaneScheduler({
    journal: open,
    now,
    maxLanesInFlight: options.maxLanesInFlight ?? MAX_LANES_IN_FLIGHT,
    deliver: (_lane: DeliveryLane, head) => head.kind === 'event' ? send(open(), head.pending) : sendGap(open(), head.gap),
    onPause: pluginId => options.report(`plugin=${pluginId} paused reason=event_service_unavailable`),
    onResume: pluginId => options.report(`plugin=${pluginId} resumed`),
    onError: error => coverageGap('cursor_write_failed', 1, error),
  });

  // Proposal work is serial: the sweep's exchange with plugins, and executing
  // proposals that arrived with an event acknowledgement.
  let proposalWork: Promise<void> = Promise.resolve();
  const runProposals = (exchange: boolean): Promise<void> => {
    const step = async () => {
      const effects = proposalStore();
      if (!effects || !options.proposals?.host.ready() || abort.signal.aborted) return;
      const observers = options.observers();
      if (exchange) {
        const proposers = observers.filter(observer => observer.proposeTypes?.size
          && PROPOSAL_CAPABILITIES.some(capability => grantHasCapability(observer.grant, capability)));
        const exchangeWith = options.exchange ?? exchangePluginProposals;
        const batch = Array.from({ length: Math.min(proposers.length, 8) },
          (_, index) => proposers[(proposalCursor + index) % proposers.length]!);
        if (proposers.length) proposalCursor = (proposalCursor + batch.length) % proposers.length;
        const receipts = await Promise.allSettled(batch.map(async observer => {
          const values = await exchangeWith(observer.pluginId, options.appId, abort.signal, undefined,
            supportsSourceAppend(observer, effects, now()), supportsReactionAppend(observer, effects, now()));
          if (!values.length) return;
          const receipts = submitProposals(effects, observer.pluginId, values, now());
          await exchangeWith(observer.pluginId, options.appId, abort.signal, receipts);
        }));
        const failed = receipts.filter(result => result.status === 'rejected').length;
        if (failed && !abort.signal.aborted) coverageGap('proposal_exchange_failed', failed);
      }
      const host = options.proposals.host;
      const store = open();
      await drainProposals(effects, { ...host, ready: () => !abort.signal.aborted && host.ready() }, options.observers, now,
        event => store.reactionActive(event));
      if (exchange) effects.prune(now());
    };
    const next = proposalWork.then(step);
    proposalWork = next.catch(error => coverageGap('journal_unavailable', 1, error));
    return next;
  };

  /**
   * The one-second sweep, for what is timed rather than pushed: retention,
   * probing paused services, waking any lane a missed wake left behind, the
   * proposal exchange, and the status log. Delivery itself does not wait for
   * it, and it does not wait for delivery.
   */
  const sweep = async () => {
    if (abort.signal.aborted) return;
    try {
      const observers = options.observers();
      if (!journal && !observers.length) return;
      const store = open();
      const lost = store.prune(now());
      if (lost) coverageGap('retention', lost);
      if (options.readMessageLocation && options.proposals) {
        const active = new Set(reactionRefreshes.values());
        for (const pending of store.pendingReactionRefreshes()) {
          if (lookups.size + reactionRefreshes.size >= 8) break;
          if (!active.has(pending.id)) startReactionRefresh(store, pending);
        }
      }
      scheduler.sweep(store.pendingLanes());
      await runProposals(true);
      if (now() - lastDeliveryLog >= 60_000) {
        lastDeliveryLog = now();
        for (const line of stats.drain()) options.report(line);
      }
      const status = JSON.stringify({ plugins: store.status(), coverageGaps: gaps });
      if (status !== lastStatus && now() - lastStatusLog >= 30_000) {
        lastStatus = status;
        lastStatusLog = now();
        options.report(`status=${status}`);
      }
    } catch (error) {
      coverageGap('journal_unavailable', 1, error);
    }
  };

  const tick = () => running ??= sweep().finally(() => { running = undefined; });
  return {
    tap,
    tick,
    /** Resolves once no delivery is in flight and none can start now. */
    settled: () => scheduler.settled(),
    // Native handling is the host's own behaviour; delegation is an optional
    // plugin path layered on it. When the proposal store cannot answer, the
    // message stays native: a delegation can only be committed through the
    // same store, so failing open cannot hand one message to both paths.
    native: options.proposals ? {
      blocked(message: string) {
        if (!message) return false;
        try { return proposalStore()?.native(message)?.state === 'delegated'; }
        catch (error) { coverageGap('native_authority_unavailable', 1, error); return false; }
      },
      claim(message: string) {
        try { return proposalStore()?.claimNative(message, now()) ?? true; }
        catch (error) { coverageGap('native_authority_unavailable', 1, error); return true; }
        finally { scheduler.wakeHeld(message); }
      },
      recall(message: unknown, chat: unknown) {
        if (typeof message !== 'string' || typeof chat !== 'string' || !message || !chat) return;
        try {
          const watched = startProposers(options.observers(), chat).length !== 0;
          const store = proposalStore(watched);
          if (store && (watched || store.native(message))) store.recall(message, chat, now());
        } catch (error) { coverageGap('native_authority_unavailable', 1, error); }
        scheduler.wakeHeld(message);
      },
      begin(message: string | undefined, chat: string | undefined, kind: 'receive' | 'edit' = 'receive') {
        if (!message) return;
        try {
          const old = proposalStore()?.native(message);
          const scope = old?.chat ?? chat;
          if (scope && (old || startProposers(options.observers(), scope).length)) {
            return proposalStore(true)!.beginNative(message, scope, now(), kind);
          }
        } catch (error) { coverageGap('native_authority_unavailable', 1, error); }
      },
      /** Settle a decline: delegable reasons become `eligible`, the rest `prohibited`. */
      decline(message: string | undefined, facts: NativeFacts, revision?: number, providerAt?: number) {
        if (!message) return;
        try {
          proposalStore()?.settleNative(message, isDelegableReason(facts.reason) ? 'eligible' : 'prohibited',
            now(), revision, providerAt, facts);
        } catch (error) { coverageGap('native_authority_unavailable', 1, error); }
        scheduler.wakeHeld(message);
      },
      settle(message: string | undefined, state: 'claimed' | 'eligible' | 'prohibited', revision?: number, providerAt?: number) {
        if (!message) return;
        try { proposalStore()?.settleNative(message, state, now(), revision, providerAt); }
        catch (error) { coverageGap('native_authority_unavailable', 1, error); }
        scheduler.wakeHeld(message);
      },
    } : undefined,
    start() {
      if (timer || abort.signal.aborted) return;
      // Subscribe to the journal now, and deliver what a previous run left.
      try { scheduler.sweep(open().pendingLanes()); } catch { /* the sweep retries and reports */ }
      // One-second cadence, like upstream's worker pollers (publishCliInputBacklog).
      timer = setInterval(() => { void tick(); }, 1000);
      timer.unref();
    },
    async close() {
      abort.abort();
      if (timer) clearInterval(timer);
      await Promise.all([running, scheduler.close(), proposalWork, ...lookups, ...reactionRefreshes.keys()]);
      unsubscribe?.();
      unsubscribe = undefined;
      if (journal) (options.closeJournal ?? (value => value.close()))(journal);
      journal = undefined;
      proposals?.close();
      proposals = undefined;
    },
  };
}

export function startBotEventObservers(appId: string, dataDir: string, proposalHost?: ProposalHost,
  readMessageLocation?: ReadMessageLocation) {
  const report = (message: string) => logger.warn(`[plugin-events] app=${appId} ${message}`);
  // This daemon serves the bot, so it is the journal's single writer.
  claimEventJournal(appId, dataDir);
  // What CLI processes spooled while no daemon took it goes in first. A bot
  // nobody observes exchanges of has no spool to look at.
  if (exchangeObserved(appId)) drainOwnedExchangeSpool(appId);
  let initial: EventObserver[];
  try { initial = eventObserversForBot(appId); } catch {
    report('coverage_gap reason=observer_configuration_unavailable');
    return;
  }
  if (!initial.length && !(proposalHost && hasProposalStore(dataDir, appId))) return;
  const observer = createEventObserverRuntime({
    appId,
    observers: () => eventObserversForBot(appId),
    botOpenId: () => getBotOpenId(appId),
    openJournal: () => ownedEventJournal(appId),
    closeJournal: () => {},
    deliver: deliverPluginEvent,
    readMessageLocation,
    ...(proposalHost ? { proposals: { dataDir, host: proposalHost } } : {}),
    report,
  });
  observer.start();
  return { ...observer, types: new Set(initial.flatMap(entry => [...entry.types].filter(type => eventSourceForType(type) === 'feishu'))) };
}
