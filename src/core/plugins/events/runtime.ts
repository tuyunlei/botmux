import { getBot, getBotOpenId } from '../../../bot-registry.js';
import { readGlobalConfig } from '../../../global-config.js';
import { readPluginRegistryReadOnly } from '../../../services/plugin-registry-store.js';
import { logger } from '../../../utils/logger.js';
import { eventSourceForType, isDelegableReason, type EventV1, type MessageAddressingV1 } from './contract.js';
import { claimEventJournal, errorSummary, ownedEventJournal } from './publisher.js';
import { feishuEvent, MESSAGE_RECEIVED, REACTION_CREATED, REACTION_EVENTS, SPARSE_MESSAGE_EVENTS, type FeishuMessageLocation } from './feishu.js';
import { grantHasCapability, grantReachesChats, PROPOSAL_CAPABILITIES } from '../grants.js';
import { eventAllows, eventGranted, resolveEventObservers, type EventObserver } from './grants.js';
import { EventJournal, type PendingEvent } from './journal.js';
import { deliverPluginEvent, exchangePluginProposals } from './service.js';
import { canPropose, delegableFor, deliveryDisposition, drainProposals, reactionStartProposers, startProposers, submitProposals, type ProposalHost } from './proposals.js';
import { hasProposalStore, ProposalStore, type NativeFacts } from './proposal-store.js';
import { proposalTtl } from './policy.js';
import { proposalIdFromTurnId } from './proposal-contract.js';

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
  let gaps = 0;
  let proposalCursor = 0;
  const paused = new Set<string>();
  const coverageGap = (reason: string, count = 1, error?: unknown) => {
    gaps += count;
    if (now() - lastGapLog < 60_000) return;
    lastGapLog = now();
    options.report(`coverage_gap reason=${reason} total=${gaps}${error === undefined ? '' : ` error=${errorSummary(error)}`}`);
  };
  const open = () => journal ??= options.openJournal();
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
  const tap = (
    type: string, data: unknown,
    metadata?: { stableId?: string; provenance?: EventV1['provenance']; receivedAt?: number;
      verifiedChatId?: string; messageSnapshot?: unknown },
    resolved?: FeishuMessageLocation,
  ) => {
    if (abort.signal.aborted || eventSourceForType(type) !== 'feishu') return;
    try {
      const observers = options.observers();
      const eligible = observers.filter(observer => observer.types.has(type));
      const index = type === MESSAGE_RECEIVED
        ? observers.filter(observer => [...observer.types].some(t => SPARSE_MESSAGE_EVENTS.has(t)))
        : [];
      if (!eligible.length && !index.length) return;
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
        if (!messageId || !/^om_[a-zA-Z0-9_-]{1,252}$/.test(messageId)) return;
        const tenant = event.source.tenantKey ?? '';
        const known = resolved ?? store.locate(tenant, messageId);
        const grants = eligible.filter(({ grant }) => known
          ? eventGranted(grant, { ...event, scope: { kind: 'chat', id: known.chatId } })
          : grantReachesChats(grant, 'observe', type));
        if (!grants.length) return;
        if (!known?.target?.author && options.readMessageLocation) {
          if (lookups.size >= 8) { coverageGap('reaction_lookup_limit'); return; }
          const read = options.readMessageLocation;
          const lookup = Promise.resolve()
            .then(() => read(messageId, abort.signal))
            .then(location => {
              if (!location?.target || (known && known.chatId !== location.chatId)) {
                coverageGap('reaction_location_unavailable');
                return;
              }
              tap(type, data, { ...metadata, receivedAt }, location);
            })
            .catch(() => { if (!abort.signal.aborted) coverageGap('reaction_lookup_failed'); })
            .finally(() => lookups.delete(lookup));
          lookups.add(lookup);
          return;
        }
        if (!known) return;
        if (resolved) store.rememberLocation(tenant, messageId, resolved, receivedAt);
        const author = known.target?.author;
        let startEligible = false;
        if (author?.kind === 'app' && (author.appId === options.appId
          || (!!author.openId && author.openId === projection.botOpenId))) {
          const sender = store.confirmedSender(known.chatId, messageId);
          if (sender?.sessionId) {
            const proposalId = sender.proposalId ?? proposalIdFromTurnId(sender.turnId);
            event.correlation = proposalId ? { ...sender, proposalId } : sender;
            const [proposer, competing] = reactionStartProposers(observers, known.chatId);
            // Removals use the same classification to cancel a pending batch.
            if (options.proposals && proposer && !competing) {
              startEligible = canPropose(proposer, { ...event, providerType: REACTION_CREATED });
            }
          }
        }
        event.reactionStartEligible = startEligible;
      }
      if (options.proposals && isMessageEvent(type)) {
        const addressing = messageAddressing(event, options.appId, projection.botOpenId,
          (chat, message) => store.confirmedSender(chat, message), (tenant, message) => store.locate(tenant, message));
        if (addressing) event.addressing = addressing;
      }
      if (index.some(observer => [...observer.types].some(t => SPARSE_MESSAGE_EVENTS.has(t)
        && eventGranted(observer.grant, { ...event, providerType: t })))) store.index(event);
      const recipients = eligible.filter(observer => eventGranted(observer.grant, event));
      if (!recipients.length) return;
      const boundedRecipients = recipients.slice(0, 64);
      if (boundedRecipients.length < recipients.length) {
        coverageGap('recipient_limit', recipients.length - boundedRecipients.length);
      }
      const { raw, ...normalized } = event;
      const proposalRecipients = options.proposals && (!reaction || type === REACTION_CREATED) ? boundedRecipients.filter(observer => canPropose(observer, event))
        .map(observer => observer.pluginId) : [];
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

  const send = async (store: EventJournal, pending: PendingEvent, observers: EventObserver[]) => {
    const { pluginId, event } = pending;
    const observer = observers.find(o => o.pluginId === pluginId);
    if (!observer?.types.has(event.providerType) || !eventGranted(observer.grant, event)) {
      store.advance(pending);
      return;
    }
    const { raw, proposalRecipients, ...envelope } = event;
    const propose = !!options.proposals && proposalRecipients?.includes(pluginId) === true && canPropose(observer, envelope);
    let payload = raw !== undefined && eventAllows(observer.grant, 'raw', event) ? { ...envelope, raw } : envelope;
    try {
      if (propose) {
        const effects = proposalStore(true)!;
        if (isMessageEvent(event.providerType) && event.subject?.kind === 'message') {
          // Receive and edit events of one message carry the same, latest
          // decision. The revision binds a start to it: a newer decision
          // (an edit the host acts on) makes that start fail at commit.
          const disposition = effects.native(event.subject.id);
          if (disposition?.state === 'pending' && disposition.modified + proposalTtl() > now()) return;
          // The decline reason is a fact for every plugin; whether it is
          // delegable to this one depends on its grant (delegableFor).
          const shared = deliveryDisposition(disposition?.state) ?? 'prohibited';
          const legacy = shared === 'eligible' && !delegableFor(observer.grant, envelope, disposition) ? 'prohibited' : shared;
          const reason = disposition?.state === 'pending' ? 'unclassified'
            : disposition?.state === 'recalled' ? undefined : disposition?.reason ?? undefined;
          payload = { ...payload,
            nativeDisposition: legacy,
            nativeRevision: disposition?.revision,
            native: legacy === 'claimed'
              ? { disposition: 'claimed', delegable: false, revision: disposition?.revision ?? 0 }
              : { disposition: 'declined', ...(reason ? { reason } : {}), delegable: legacy === 'eligible',
                ...(disposition?.talk ? { talk: disposition.talk } : {}), revision: disposition?.revision ?? 0 },
          };
        }
        const actor = event.actor;
        const self = actor?.kind === 'app' && (actor.appId === options.appId
          || (!!actor.openId && actor.openId === options.botOpenId?.()));
        if (!self) {
          effects.permit(pluginId, payload, now());
        }
      }
      const intents = propose
        ? await options.deliver(pluginId, payload, abort.signal, true)
        : await options.deliver(pluginId, payload, abort.signal);
      if (propose && intents?.length) submitProposals(proposalStore(true)!, pluginId, intents, now());
    } catch (error) {
      if (abort.signal.aborted) return;
      const reason = error instanceof Error && /^event_[a-z_]+$/.test(error.message)
        ? error.message : 'event_delivery_failed';
      if (reason === 'event_service_unavailable') {
        // The service is stopped or restarting; the event is not at fault.
        // Hold the lane (later events wait behind its head) and keep the
        // attempt count, so only events the service rejects are quarantined.
        store.defer(pending, now(), reason);
        if (!paused.has(pluginId)) {
          paused.add(pluginId);
          options.report(`plugin=${pluginId} paused reason=${reason}`);
        }
        return;
      }
      const quarantined = store.fail(pending, now(), reason);
      options.report(`plugin=${pluginId} seq=${event.seq} error=${reason} attempt=${pending.attempts + 1} quarantined=${quarantined}`);
      return;
    }
    if (abort.signal.aborted) return;
    store.advance(pending);
    if (paused.delete(pluginId)) options.report(`plugin=${pluginId} resumed`);
  };

  const sweep = async () => {
    if (abort.signal.aborted) return;
    try {
      const observers = options.observers();
      if (!journal && !observers.length) return;
      const store = open();
      const lost = store.prune(now());
      if (lost) coverageGap('retention', lost);
      const results = await Promise.allSettled(store.heads(now(), 8).map(pending => send(store, pending, observers)));
      if (results.some(result => result.status === 'rejected')) coverageGap('cursor_write_failed');
      const effects = proposalStore();
      if (effects && options.proposals?.host.ready()) {
        const proposers = observers.filter(observer => observer.proposeTypes?.size
          && PROPOSAL_CAPABILITIES.some(capability => grantHasCapability(observer.grant, capability)));
        const exchange = options.exchange ?? exchangePluginProposals;
        const batch = Array.from({ length: Math.min(proposers.length, 8) },
          (_, index) => proposers[(proposalCursor + index) % proposers.length]!);
        if (proposers.length) proposalCursor = (proposalCursor + batch.length) % proposers.length;
        const receipts = await Promise.allSettled(batch.map(async observer => {
          const values = await exchange(observer.pluginId, options.appId, abort.signal);
          if (!values.length) return;
          const receipts = submitProposals(effects, observer.pluginId, values, now());
          await exchange(observer.pluginId, options.appId, abort.signal, receipts);
        }));
        const failed = receipts.filter(result => result.status === 'rejected').length;
        if (failed && !abort.signal.aborted) coverageGap('proposal_exchange_failed', failed);
        const host = options.proposals.host;
        await drainProposals(effects, { ...host, ready: () => !abort.signal.aborted && host.ready() }, options.observers, now,
          event => store.reactionActive(event));
        effects.prune(now());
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
      },
      recall(message: unknown, chat: unknown) {
        if (typeof message !== 'string' || typeof chat !== 'string' || !message || !chat) return;
        try {
          const watched = startProposers(options.observers(), chat).length !== 0;
          const store = proposalStore(watched);
          if (store && (watched || store.native(message))) store.recall(message, chat, now());
        } catch (error) { coverageGap('native_authority_unavailable', 1, error); }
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
      },
      settle(message: string | undefined, state: 'claimed' | 'eligible' | 'prohibited', revision?: number, providerAt?: number) {
        if (!message) return;
        try { proposalStore()?.settleNative(message, state, now(), revision, providerAt); }
        catch (error) { coverageGap('native_authority_unavailable', 1, error); }
      },
    } : undefined,
    start() {
      if (timer || abort.signal.aborted) return;
      // One-second cadence, like upstream's worker pollers (publishCliInputBacklog).
      timer = setInterval(() => { void tick(); }, 1000);
      timer.unref();
    },
    async close() {
      abort.abort();
      if (timer) clearInterval(timer);
      await Promise.all([running, ...lookups]);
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
