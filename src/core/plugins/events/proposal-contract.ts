import type { ProposalCapability } from '../grants.js';
import type { FeishuInputFragment } from '../../../services/feishu-input-fragments.js';

/** `append`: deliver the input into the target session's running turn, as a
 * message a person sends mid-turn is (type-ahead or steer, where the session's
 * CLI supports it). An empty target follows native routing. Requires `turn.append`. */
export type StartDelivery = 'append';

export class ProposalInputFilteredError extends Error {
  constructor(readonly reason: 'recalled' | 'filtered_empty') { super(reason); }
}

export type Proposal =
  | { kind: 'start'; key: string; target: { rootMessageId?: string; sessionId?: string }; input: string;
      inputFragments?: FeishuInputFragment[]; delivery?: StartDelivery }
  | { kind: 'action'; key: string; type: Exclude<ProposalCapability, 'turn.start'>;
      target: { messageId?: string }; args: { text?: string; emoji?: string; reactionId?: string; card?: string; revision?: string } };

export interface Submission { eventId: string; proposal: Proposal }
export type ProposalState = 'queued' | 'running' | 'accepted' | 'denied' | 'too_late' | 'unknown' | 'conflict';
export interface ProposalResult {
  state: ProposalState;
  id: string;
  details?: Record<string, string>;
}
export interface SubmissionResult extends ProposalResult { eventId: string; key: string }

export function parseSubmission(value: unknown): Submission {
  const invalid = () => new Error('event_proposal_invalid');
  const object = (input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
    return input as Record<string, unknown>;
  };
  const text = (input: unknown, limit: number, pattern?: RegExp) => {
    if (typeof input !== 'string' || !input.trim() || Buffer.byteLength(input) > limit
      || (pattern && !pattern.test(input))) throw invalid();
    return input;
  };
  const id = (input: unknown) => text(input, 256, /^[A-Za-z0-9_-]+$/);
  const message = (input: unknown) => text(input, 255, /^om_[A-Za-z0-9_-]{1,252}$/);
  const request = object(value);
  const eventId = text(request.eventId, 64, /^[a-f0-9]{64}$/);
  const command = object(request.proposal);
  const key = id(command.key);
  const target = object(command.target);
  let proposal: Proposal;
  switch (command.kind) {
    case 'start':
      if (Object.keys(target).some(key => key !== 'sessionId' && key !== 'rootMessageId')) throw invalid();
      proposal = { kind: 'start', key, target: {
        ...(target.sessionId === undefined ? {} : { sessionId: id(target.sessionId) }),
        ...(target.rootMessageId === undefined ? {} : { rootMessageId: message(target.rootMessageId) }),
      }, input: text(command.input, 92 * 1024),
      ...(command.delivery === undefined ? {} : { delivery: command.delivery as StartDelivery }) };
      if (proposal.target.rootMessageId && proposal.target.sessionId) throw invalid();
      if (command.delivery !== undefined && (command.delivery !== 'append' || !!proposal.target.rootMessageId)) throw invalid();
      if (command.inputFragments !== undefined) {
        if (!Array.isArray(command.inputFragments) || !command.inputFragments.length
          || command.inputFragments.length > 1024) throw invalid();
        const fragments: FeishuInputFragment[] = command.inputFragments.map(value => {
          const fragment = object(value);
          return {
            ...(fragment.messageId == null ? {} : { messageId: message(fragment.messageId) }),
            text: text(fragment.text, 92 * 1024),
          };
        });
        if (fragments.map(fragment => fragment.text).join('\n') !== proposal.input) throw invalid();
        proposal.inputFragments = fragments;
      }
      break;
    case 'action': {
      const args = object(command.args);
      const type = command.type as Extract<Proposal, { kind: 'action' }>['type'];
      if (type === 'message.send') {
        proposal = { kind: 'action', key, type, target: {}, args: { text: text(args.text, 16 * 1024) } };
        break;
      }
      const address = { messageId: message(target.messageId) };
      switch (type) {
        case 'message.reply':
          proposal = { kind: 'action', key, type, target: address, args: { text: text(args.text, 16 * 1024) } };
          break;
        case 'reaction.add':
          proposal = { kind: 'action', key, type, target: address, args: { emoji: id(args.emoji) } };
          break;
        case 'reaction.remove':
          proposal = { kind: 'action', key, type, target: address, args: { reactionId: id(args.reactionId) } };
          break;
        case 'card.update': {
          const card = text(args.card, 28 * 1024);
          object(JSON.parse(card));
          proposal = { kind: 'action', key, type, target: address, args: { card, revision: text(args.revision, 40, /^\d+$/) } };
          break;
        }
        default: throw invalid();
      }
      break;
    }
    default: throw invalid();
  }
  return { eventId, proposal };
}

/** Confirmed pre-write execution switch: the target turn changed before any
 *  input reached the worker, so the proposal must stay queued and recompute. */
export class ProposalExecutionChangedError extends Error {
  readonly code = 'event_proposal_execution_changed';
  readonly confirmedNotWritten = true;
  constructor(message = 'event_proposal_execution_changed') {
    super(message);
    this.name = 'ProposalExecutionChangedError';
  }
}

export interface ExpectedExecutionTuple {
  sessionId?: string;
  workerGeneration?: number;
  turnId?: string;
  dispatchAttempt?: number;
  executionKey?: string;
}

/**
 * How the host delivers an accepted start. An ordinary start (and an append
 * whose session is not running a turn any more) is its own turn, queued after
 * any running one. An append to a session that is running a turn goes in as a
 * message a person sends mid-turn: the worker types it ahead into the running
 * turn or steers it in where the CLI supports that, and otherwise runs it right
 * after. Neither `appended` nor `started` is claimed before native confirmation.
 */
export function startDeliveryPlan(
  delivery: StartDelivery | undefined,
  sessionExecution: boolean | {
    phase: 'idle' | 'waiting' | 'running';
    appendable: boolean;
    executionKey?: string;
    sessionId?: string;
    workerGeneration?: number;
    turnId?: string;
    dispatchAttempt?: number;
  } | undefined,
  target?: { sessionId?: string; rootMessageId?: string },
): { queueAfterActiveTurn: boolean; sourceAppend?: true; expectedExecutionKey?: string; expectedExecution?: ExpectedExecutionTuple } {
  if (delivery !== 'append') return { queueAfterActiveTurn: true };
  // Source-relative delivery follows the live worker through a turn boundary.
  // Only an explicit session append pins a particular host execution.
  if (target && !target.sessionId && !target.rootMessageId) return { queueAfterActiveTurn: false, sourceAppend: true };
  if (sessionExecution === undefined) return { queueAfterActiveTurn: true };
  if (typeof sessionExecution === 'boolean') {
    // Admission is separate from native consumption: never claim `appended`
    // or `started` before the worker confirms the native event.
    return sessionExecution
      ? { queueAfterActiveTurn: false }
      : { queueAfterActiveTurn: true };
  }
  if (sessionExecution.phase === 'running') {
    // Only request live append when the execution is appendable, binding the
    // plan to its execution tuple. Omit any delivery receipt until confirmed.
    if (!sessionExecution.appendable) return { queueAfterActiveTurn: true };
    const expectedExecution: ExpectedExecutionTuple = {
      ...(sessionExecution.sessionId ? { sessionId: sessionExecution.sessionId } : {}),
      ...(sessionExecution.workerGeneration !== undefined ? { workerGeneration: sessionExecution.workerGeneration } : {}),
      ...(sessionExecution.turnId ? { turnId: sessionExecution.turnId } : {}),
      ...(sessionExecution.dispatchAttempt !== undefined ? { dispatchAttempt: sessionExecution.dispatchAttempt } : {}),
      ...(sessionExecution.executionKey ? { executionKey: sessionExecution.executionKey } : {}),
    };
    return {
      queueAfterActiveTurn: false,
      ...(sessionExecution.executionKey ? { expectedExecutionKey: sessionExecution.executionKey } : {}),
      ...(Object.keys(expectedExecution).length > 0 ? { expectedExecution } : {}),
    };
  }
  return { queueAfterActiveTurn: true };
}

/** A turn the host started for an accepted proposal carries the proposal ID
 * in its turn ID. Receipts of that turn's replies then name the proposal, and
 * observers can keep the reply's sending turn and its origin. */
const PROPOSAL_TURN_PREFIX = 'trg_proposal_';
export const proposalTurnId = (proposalId: string): string => PROPOSAL_TURN_PREFIX + proposalId;
export const proposalIdFromTurnId = (turnId: string | undefined): string | undefined =>
  turnId?.startsWith(PROPOSAL_TURN_PREFIX) ? turnId.slice(PROPOSAL_TURN_PREFIX.length) || undefined : undefined;

export const proposalCapability = (proposal: Proposal): ProposalCapability =>
  proposal.kind === 'action' ? proposal.type : 'turn.start';
