import type { TrustedCaller } from '../../../types.js';
import { sessionKey, type DaemonSession } from '../../types.js';
import { grantHasCapability, PROPOSAL_CAPABILITIES } from '../grants.js';
import type { EventV1 } from './contract.js';
import { eventAllows, type EventObserver } from './grants.js';
import type { PluginGrant } from '../grants.js';
import { parseSubmission, proposalCapability, ProposalExecutionChangedError, ProposalInputFilteredError, type Proposal, type SubmissionResult } from './proposal-contract.js';
import { ProposalStore, type EffectSource, type NativeDisposition, type NativeRow } from './proposal-store.js';
import { proposalTtl } from './policy.js';
import { MESSAGE_RECEIVED, REACTION_CREATED, REACTION_DELETED } from './feishu-event-types.js';

export interface ProposalHost {
  ready(): boolean;
  hasReactionTarget?(event: Omit<EventV1, 'seq'>): boolean;
  start(input: Extract<Proposal, { kind: 'start' }>, event: EventV1, id: string,
    plugin: string, options: { quiet: boolean; trusted: boolean }, authorized: () => boolean): Promise<Record<string, string> | undefined>;
  /** Whether the person who acted may start a turn. With `untrusted`,
   * the operator also granted starts for people without talk permission. */
  canStart(event: Omit<EventV1, 'seq'>, options?: { untrusted?: boolean }): boolean;
  action(input: Extract<Proposal, { kind: 'action' }>, event: EventV1, id: string, authorized: () => boolean):
    Promise<Record<string, string> | undefined>;
}

const chatEvent = (type: string, chat: string) => ({
  providerType: type, scope: { kind: 'chat' as const, id: chat }, source: { kind: 'feishu' as const, appId: '' },
});

export function supportsSourceAppend(observer: EventObserver, store: ProposalStore, now: number): boolean {
  if (!grantHasCapability(observer.grant, 'turn.append')) return false;
  const scopes = store.pendingMessageScopes(observer.pluginId, now);
  return scopes.length > 0 && scopes.every(({ type, chat }) => {
    const event = chatEvent(type, chat);
    return (type === MESSAGE_RECEIVED || type === 'im.message.updated_v1')
      && observer.proposeTypes?.has(type) && eventAllows(observer.grant, 'observe', event)
      && eventAllows(observer.grant, 'turn.start', event) && eventAllows(observer.grant, 'turn.append', event);
  });
}

// Older hosts advertise source append for messages only. Negotiate reactions
// separately so a mixed pull cannot grant one event type the other's rights.
export function supportsReactionAppend(observer: EventObserver, store: ProposalStore, now: number): boolean {
  if (!observer.proposeTypes?.has(REACTION_CREATED) || !grantHasCapability(observer.grant, 'turn.append')) return false;
  const chats = store.pendingReactionChats(observer.pluginId, now);
  return chats.length > 0 && chats.every(chat => reactionStartProposers([observer], chat).length === 1
    && eventAllows(observer.grant, 'turn.append', chatEvent(REACTION_CREATED, chat)));
}

/** Whether this plugin may answer this event with some proposal. */
export function canPropose(observer: EventObserver, event: Omit<EventV1, 'seq'>): boolean {
  const reaction = event.providerType === REACTION_CREATED;
  const selfApp = event.source?.kind === 'feishu'
    && event.actor?.kind === 'app'
    && !!event.actor.appId
    && event.actor.appId === event.source.appId;
  if (selfApp) return false;
  const human = event.actor?.kind === 'user' && !!event.actor.openId;
  const admittedApp = event.actor?.kind === 'app'
    && !!(event.actor.appId || event.actor.openId)
    && !event.addressing?.repliesTo?.pluginTurn;
  const eligibleActor = human || admittedApp;
  // Preserve the action guard for bot-to-bot replies to plugin turns.
  if (event.actor?.kind === 'app' && event.addressing?.repliesTo?.pluginTurn) return false;
  if (event.provenance !== 'live' || (!reaction && event.correlation?.proposalId) || event.scope.kind !== 'chat'
    || observer.proposeTypes?.has(event.providerType) !== true || !eventAllows(observer.grant, 'observe', event)
    || !PROPOSAL_CAPABILITIES.some(capability => (capability !== 'turn.start' || eligibleActor)
      && eventAllows(observer.grant, capability, event))) return false;
  // Reaction starts still require a live human, a host-selected location and
  // continued permission to observe removals.
  if (!reaction) return true;
  return human && !!event.occurredAt && event.reactionTargetMode === 'location'
    && event.reactionStartEligible === true && observer.types.has(REACTION_DELETED)
    && eventAllows(observer.grant, 'turn.start', event)
    && eventAllows(observer.grant, 'observe', { ...event, providerType: REACTION_DELETED });
}

/**
 * Whether a message the host declined is delegable to this plugin.
 *
 * Why the host declined is a fact, the same for every plugin. What a plugin
 * may answer with a start depends on its grant. By default it is what it was
 * before the host reported reasons: a person allowed to talk to the bot, who
 * addressed nobody. `turn.start.mentions_other` adds messages that @ someone
 * else. `turn.start.untrusted` adds human senders without talk permission.
 */
export function delegableFor(
  grant: PluginGrant, event: Omit<EventV1, 'seq'>, native: Pick<NativeRow, 'state' | 'reason' | 'talk'> | undefined,
): boolean {
  const hasActor = (event.actor?.kind === 'user' && !!event.actor.openId)
    || (event.actor?.kind === 'app' && !!(event.actor.appId || event.actor.openId));
  if (native?.state !== 'eligible' || !hasActor || native.talk === 'blocked') return false;
  if (event.actor?.kind === 'app' && event.addressing?.repliesTo?.pluginTurn) return false;
  if (native.reason === 'mentions_other' && !eventAllows(grant, 'turn.start.mentions_other', event)) return false;
  const trusted = native.reason !== 'sender_not_allowed' && native.talk !== 'denied';
  return trusted || eventAllows(grant, 'turn.start.untrusted', event);
}

/** Plugins that may start a turn from a message in this chat. Delegation
 * requires exactly one, so two plugins never race for the same message. */
export function startProposers(observers: EventObserver[], chat: string): EventObserver[] {
  return observers.filter(observer => observer.proposeTypes?.has(MESSAGE_RECEIVED)
    && eventAllows(observer.grant, 'turn.start', chatEvent(MESSAGE_RECEIVED, chat)));
}

export function reactionStartProposers(observers: EventObserver[], chat: string): EventObserver[] {
  return observers.filter(observer => observer.proposeTypes?.has(REACTION_CREATED)
    && observer.types.has(REACTION_CREATED) && observer.types.has(REACTION_DELETED)
    && eventAllows(observer.grant, 'observe', chatEvent(REACTION_CREATED, chat))
    && eventAllows(observer.grant, 'turn.start', chatEvent(REACTION_CREATED, chat))
    && eventAllows(observer.grant, 'observe', chatEvent(REACTION_DELETED, chat)));
}

/** Use the provider actor of an admitted proposal, including a reaction. */
export function verifiedProposalCaller(
  event: EventV1, appId: string, trusted: boolean,
  canTalk: (chatId: string, openId: string, unionId?: string) => boolean,
): TrustedCaller | undefined {
  const actor = event.actor;
  if (!trusted || event.provenance !== 'live' || event.source.kind !== 'feishu'
    || event.source.appId !== appId || event.scope.kind !== 'chat'
    || actor?.kind !== 'user' || !actor.openId || !canTalk(event.scope.id, actor.openId, actor.unionId)) return;
  return { senderType: 'user', requestLarkAppId: appId, requestUserOpenId: actor.openId,
    ...(actor.unionId ? { requestUserUnionId: actor.unionId } : {}) };
}

/** Select an existing same-bot session and keep the reacted topic as the reply location. */
export function reactionProposalTarget(
  event: Omit<EventV1, 'seq'>, appId: string, sessions: ReadonlyMap<string, DaemonSession>,
) {
  if (event.reactionTargetMode !== 'location' || event.scope.kind !== 'chat' || event.source.appId !== appId) return;
  const { messageId, target } = event.data as { messageId?: string; target?: { rootId?: string } };
  if (!messageId) return;
  const chat = event.scope.id;
  const root = event.scope.threadId ? target?.rootId ?? messageId : undefined;
  const find = (anchor: string, scope: 'chat' | 'thread') => {
    const ds = sessions.get(sessionKey(anchor, appId));
    return ds?.scope === scope && ds.chatId === chat && ds.larkAppId === appId && ds.session.status === 'active'
      && !ds.session.vcMeetingReceiver ? ds : undefined;
  };
  const session = (root ? find(root, 'thread') : undefined) ?? find(chat, 'chat');
  if (session) return { session, delegatedMessage: { messageId, replyRootId: root ?? messageId, quoteOnly: !root } };
}

export function submitProposals(store: ProposalStore, plugin: string, values: unknown[], now: number): SubmissionResult[] {
  // Validate the entire response before mutating the outbox.
  if (values.length > 4) throw new Error('event_proposal_batch_too_large');
  return values.map(parseSubmission).map(command => ({
    eventId: command.eventId, key: command.proposal.key, ...store.enqueue(plugin, command, now),
  }));
}

type Job = ReturnType<ProposalStore['pending']>[number];

export async function drainProposals(
  store: ProposalStore, host: ProposalHost, observers: () => EventObserver[], now: () => number,
  reactionActive?: (event: EventV1) => boolean,
): Promise<void> {
  if (!host.ready()) return;
  for (const { id, plugin, proposal, event } of store.pending(8)) {
    if (!host.ready()) return;
    const findGrant = () => observers().find(observer => observer.pluginId === plugin && canPropose(observer, event)
      && eventAllows(observer.grant, proposalCapability(proposal), event));
    const startFlags = (observer: EventObserver | undefined) => observer ? [
      eventAllows(observer.grant, 'turn.start.cross_thread', event), eventAllows(observer.grant, 'turn.start.quiet', event),
      eventAllows(observer.grant, 'turn.start.untrusted', event), eventAllows(observer.grant, 'turn.start.mentions_other', event),
      eventAllows(observer.grant, 'turn.start.trusted', event),
    ].join() : undefined;
    let claimed = false;
    let activeSource: EffectSource | undefined;
    const reaction = event.providerType === REACTION_CREATED;
    // Record what the pre-write check observed. A later cancellation cannot
    // establish whether an unrelated transport failure happened before a write.
    const sourceRefusal = () => {
      if (proposal.kind !== 'start' || event.scope.kind !== 'chat') return;
      const message = reaction ? (event.data as { messageId?: string }).messageId : event.subject?.id;
      if (message && store.isRecalled(message, event.scope.id)) return { reason: 'recalled' };
      if (reaction && reactionActive?.(event) !== true) return { reason: 'reaction_revoked' };
    };
    let refusal: ReturnType<typeof sourceRefusal>;
    try {
      const grant = findGrant();
      const data = event.data as { chatType?: string; target?: { chatType?: string } };
      const appending = proposal.kind === 'start' && proposal.delivery === 'append';
      if (!grant || event.scope.kind !== 'chat' || event.receivedAt + proposalTtl() <= now()
        || (reaction && proposal.kind !== 'start')
        // Joining a running turn is its own operator decision, off unless granted.
        || (appending && (!eventAllows(grant.grant, 'turn.append', event)
          || (!proposal.target.sessionId && (reaction ? data?.target?.chatType : data?.chatType) === 'p2p')))) {
        store.denyQueued(id);
        continue;
      }
      if (proposal.kind === 'start') {
        refusal = sourceRefusal();
        if (refusal) {
          store.denyQueued(id, refusal);
          continue;
        }
        const { messageId } = event.data as { messageId?: string };
        const currentProposers = (chat: string) => reaction
          ? reactionStartProposers(observers(), chat) : startProposers(observers(), chat);
        const isExclusive = (chat: string) => {
          const eligible = currentProposers(chat);
          return eligible.length === 1 && eligible[0]?.pluginId === plugin;
        };
        const source = reaction
          ? messageId && Object.keys(proposal.target).length === 0 && isExclusive(event.scope.id)
            ? { reactionEventId: event.id, chat: event.scope.id } : undefined
          : startSource({ id, plugin, proposal, event }, observers(), grant, store);
        const untrusted = !reaction && event.actor?.kind === 'user'
          && eventAllows(grant.grant, 'turn.start.untrusted', event);
        if (!source || !host.canStart(event, { untrusted }) || !store.beginEffect(id, source)) {
          store.denyQueued(id, sourceRefusal());
          continue;
        }
        claimed = true;
        activeSource = source;
        const flags = startFlags(grant);
        const options = {
          quiet: eventAllows(grant.grant, 'turn.start.quiet', event),
          trusted: eventAllows(grant.grant, 'turn.start.trusted', event),
        };
        const authorized = () => {
          refusal = sourceRefusal();
          if (refusal) return false;
          const current = findGrant();
          return host.ready() && !!current && startFlags(current) === flags
            && (!appending || eventAllows(current.grant, 'turn.append', event))
            && event.scope.kind === 'chat' && isExclusive(event.scope.id)
            && (!('message' in source) || !store.delegationRevoked(source))
            && host.canStart(event, { untrusted }) && event.receivedAt + proposalTtl() > now();
        };
        const result = await host.start(proposal, event, id, plugin, options, authorized);
        store.finish(id, result ? 'accepted' : 'denied', result ?? refusal);
      } else {
        // Execute sequentially across this bot's write targets. Recheck the
        // current declaration and operator scope after asynchronous lookups.
        if (!store.beginEffect(id)) continue;
        claimed = true;
        const result = await host.action(proposal, event, id, () => host.ready() && !!findGrant()
          && event.receivedAt + proposalTtl() > now());
        store.finish(id, result ? 'accepted' : 'denied', result);
      }
    } catch (error) {
      if (!claimed) {
        store.denyQueued(id);
        continue;
      }
      if (error instanceof ProposalInputFilteredError) {
        store.finish(id, 'denied', { reason: error.reason });
        continue;
      }
      const confirmedPreWriteSwitch = error instanceof ProposalExecutionChangedError
        || (error instanceof Error && error.message === 'event_proposal_execution_changed')
        || (typeof error === 'object' && error !== null
          && (error as { confirmedNotWritten?: unknown }).confirmedNotWritten === true);
      if (activeSource && error instanceof Error && error.message === 'event_proposal_grant_revoked') {
        store.finish(id, 'denied', refusal ?? sourceRefusal());
        continue;
      }
      if (confirmedPreWriteSwitch) {
        if (activeSource && (refusal ??= sourceRefusal())) {
          store.finish(id, 'denied', refusal);
          continue;
        }
        // Execution switched before any input reached the worker: keep the
        // proposal queued and release native delegation so the next drain
        // recomputes against the fresh active execution. Recalled sources are
        // terminated inside requeue instead of returning to the queue.
        store.requeue(id, activeSource);
        continue;
      }
      // Any exception after execution began may indicate a lost provider ACK.
      store.finish(id, 'unknown');
    }
  }
}

function startSource(
  job: Job, observers: EventObserver[], grant: EventObserver, store: ProposalStore,
) {
  const { plugin, event, proposal } = job;
  const hasActor = (event.actor?.kind === 'user' && !!event.actor.openId)
    || (event.actor?.kind === 'app' && !!(event.actor.appId || event.actor.openId)
      && !event.addressing?.repliesTo?.pluginTurn);
  if (event.scope.kind !== 'chat' || event.source.kind !== 'feishu' || event.subject?.kind !== 'message'
    || ![MESSAGE_RECEIVED, 'im.message.updated_v1'].includes(event.providerType)
    || event.nativeDisposition !== 'eligible' || proposal.kind !== 'start'
    || !hasActor) return;
  const chat = event.scope.id;
  const proposers = startProposers(observers, chat);
  if (proposers.length !== 1 || proposers[0]?.pluginId !== plugin) return;
  const message = event.subject.id;
  const root = (event.data as { rootId?: string }).rootId ?? message;
  if ((proposal.target.sessionId || (proposal.target.rootMessageId && proposal.target.rootMessageId !== root))
    && !eventAllows(grant.grant, 'turn.start.cross_thread', event)) return;
  const authority = store.native(message);
  if (authority?.state !== 'eligible' || authority.chat !== chat || authority.revision !== event.nativeRevision
    || !delegableFor(grant.grant, event, authority)) return;
  return { message, chat, revision: authority.revision };
}

export function deliveryDisposition(state: NativeDisposition | undefined): EventV1['nativeDisposition'] {
  if (state === 'pending') return;
  if (state === 'delegated') return 'claimed';
  return state === 'recalled' ? 'prohibited' : state ?? 'prohibited';
}
