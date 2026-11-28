import { PROPOSAL_CAPABILITIES } from '../grants.js';
import type { EventV1 } from './contract.js';
import { eventAllows, type EventObserver } from './grants.js';
import type { PluginGrant } from '../grants.js';
import { parseSubmission, proposalCapability, type Proposal, type SubmissionResult } from './proposal-contract.js';
import { ProposalStore, type NativeDisposition, type NativeRow } from './proposal-store.js';
import { proposalTtl } from './policy.js';
import { MESSAGE_RECEIVED, REACTION_CREATED, REACTION_DELETED } from './feishu-event-types.js';

export interface ProposalHost {
  ready(): boolean;
  start(input: Extract<Proposal, { kind: 'start' }>, event: EventV1, id: string,
    plugin: string, options: { quiet: boolean; trusted: boolean }, authorized: () => boolean): Promise<Record<string, string> | undefined>;
  /** Whether the person who acted may start a turn. With `untrusted`,
   * the operator also granted starts for people without talk permission. */
  canStart(event: EventV1, options?: { untrusted?: boolean }): boolean;
  action(input: Extract<Proposal, { kind: 'action' }>, event: EventV1, id: string, authorized: () => boolean):
    Promise<Record<string, string> | undefined>;
}

const chatEvent = (type: string, chat: string) => ({
  providerType: type, scope: { kind: 'chat' as const, id: chat }, source: { kind: 'feishu' as const, appId: '' },
});

/** Whether this plugin may answer this event with some proposal. */
export function canPropose(observer: EventObserver, event: Omit<EventV1, 'seq'>): boolean {
  const reaction = event.providerType === REACTION_CREATED;
  const human = event.actor?.kind === 'user' && !!event.actor.openId;
  // Preserve the action guard for bot-to-bot replies. Starts require a human
  // regardless of the parent message's origin.
  if (event.actor?.kind === 'app' && event.addressing?.repliesTo?.pluginTurn) return false;
  if (event.provenance !== 'live' || (!reaction && event.correlation?.proposalId) || event.scope.kind !== 'chat'
    || observer.proposeTypes?.has(event.providerType) !== true || !eventAllows(observer.grant, 'observe', event)
    || !PROPOSAL_CAPABILITIES.some(capability => (capability !== 'turn.start' || human)
      && eventAllows(observer.grant, capability, event))) return false;
  // A reaction may only start a turn, in the session that sent the reacted
  // message, for a real user, and only while the plugin also sees removals.
  if (!reaction) return true;
  return human && !!event.occurredAt && !!event.correlation?.sessionId
    && event.reactionStartEligible !== false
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
  if (native?.state !== 'eligible' || event.actor?.kind !== 'user' || !event.actor.openId
    || native.talk === 'blocked') return false;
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
    && eventAllows(observer.grant, 'turn.start', chatEvent(REACTION_CREATED, chat))
    && eventAllows(observer.grant, 'observe', chatEvent(REACTION_DELETED, chat)));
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
    try {
      const grant = findGrant();
      const reaction = event.providerType === REACTION_CREATED;
      // How fresh a reaction must be is the plugin's policy; the host only
      // requires that the reaction is still there.
      const currentReaction = () => !reaction || reactionActive?.(event) === true;
      const appending = proposal.kind === 'start' && proposal.delivery === 'append';
      if (!grant || event.scope.kind !== 'chat' || event.receivedAt + proposalTtl() <= now()
        || !currentReaction() || (reaction && proposal.kind !== 'start')
        // Joining a running turn is its own operator decision, off unless granted.
        || (appending && (reaction || !eventAllows(grant.grant, 'turn.append', event)))) {
        store.finish(id, 'denied');
        continue;
      }
      if (proposal.kind === 'start') {
        const { messageId } = event.data as { messageId?: string };
        const currentProposers = (chat: string) => reaction
          ? reactionStartProposers(observers(), chat) : startProposers(observers(), chat);
        const isExclusive = (chat: string) => {
          const eligible = currentProposers(chat);
          return eligible.length === 1 && eligible[0]?.pluginId === plugin;
        };
        const source = reaction
          ? messageId && proposal.target.sessionId === event.correlation?.sessionId && isExclusive(event.scope.id)
            ? { reactionMessage: messageId, chat: event.scope.id } : undefined
          : startSource({ id, plugin, proposal, event }, observers(), grant, store);
        const untrusted = !reaction && eventAllows(grant.grant, 'turn.start.untrusted', event);
        if (!source || !host.canStart(event, { untrusted }) || !store.beginEffect(id, source)) {
          store.finish(id, 'denied');
          continue;
        }
        const flags = startFlags(grant);
        const options = {
          quiet: eventAllows(grant.grant, 'turn.start.quiet', event),
          trusted: eventAllows(grant.grant, 'turn.start.trusted', event),
        };
        const result = await host.start(proposal, event, id, plugin, options, () => {
          const current = findGrant();
          return host.ready() && !!current && startFlags(current) === flags
            && (!appending || eventAllows(current.grant, 'turn.append', event))
            && event.scope.kind === 'chat' && isExclusive(event.scope.id)
            && currentReaction()
            && host.canStart(event, { untrusted }) && event.receivedAt + proposalTtl() > now();
        });
        store.finish(id, result ? 'accepted' : 'denied', result);
      } else {
        // Execute sequentially across this bot's write targets. Recheck the
        // current declaration and operator scope after asynchronous lookups.
        if (!store.beginEffect(id)) continue;
        const result = await host.action(proposal, event, id, () => host.ready() && !!findGrant()
          && event.receivedAt + proposalTtl() > now());
        store.finish(id, result ? 'accepted' : 'denied', result);
      }
    } catch {
      // Any exception after execution began may indicate a lost provider ACK.
      store.finish(id, 'unknown');
    }
  }
}

function startSource(
  job: Job, observers: EventObserver[], grant: EventObserver, store: ProposalStore,
) {
  const { plugin, event, proposal } = job;
  if (event.scope.kind !== 'chat' || event.source.kind !== 'feishu' || event.subject?.kind !== 'message'
    || ![MESSAGE_RECEIVED, 'im.message.updated_v1'].includes(event.providerType)
    || event.nativeDisposition !== 'eligible' || proposal.kind !== 'start'
    || event.actor?.kind !== 'user' || !event.actor.openId) return;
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
