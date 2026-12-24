import { codexAppAdmissionPolicy, computeCodexAppSteerable, codexAppSteerFields } from '../utils/codex-app-steerable.js';
import { sameTrustedPrincipal } from './active-turn-authority.js';
import type { SubstituteTrigger, TrustedCaller } from '../types.js';
import { isCodexAppCliId } from '../adapters/cli/types.js';
import type { DaemonSession } from './types.js';
import { getBot } from '../bot-registry.js';
import type { GroupSerialInput } from './group-serial-input.js';

/** The inbound talk gate has already authenticated this caller. Configured
 * groups accept their input as a later turn, regardless of how the session began. */
export function isSerialGroupInput(ds: DaemonSession, _caller?: TrustedCaller): boolean {
  return getBot(ds.larkAppId).config.groupSerialInput?.[ds.chatId] === true;
}

/** The group queues only messages from someone other than the running turn's
 * sender. The daemon cannot see who owns the turn at the moment of delivery, so
 * it only marks the message; the worker compares principals. A foreign bot that
 * opened with `@steer` keeps its explicit lane. */
export function isOtherSenderSerialGroupInput(
  ds: DaemonSession,
  caller?: TrustedCaller,
  input: { foreignBotSender?: true; botSteerRequested?: true } = {},
): boolean {
  if (input.foreignBotSender && input.botSteerRequested) return false;
  return groupSerialInputFor(ds, caller) === 'others';
}

/** The daemon-side marker is only for ordinary deliveries that the existing
 * serial queues do not already own. */
export function shouldMarkQueueIfOtherSender(
  ds: DaemonSession,
  caller?: TrustedCaller,
  input: {
    foreignBotSender?: true;
    botSteerRequested?: true;
    dispatchAttempt?: number;
    explicitSerialInput?: boolean;
    activeTurnQueue?: boolean;
  } = {},
): boolean {
  return input.dispatchAttempt === undefined
    && input.explicitSerialInput !== true
    && input.activeTurnQueue !== true
    && isOtherSenderSerialGroupInput(ds, caller, input);
}

function groupSerialInputFor(ds: DaemonSession, caller?: TrustedCaller): GroupSerialInput {
  if (!caller || caller.requestLarkAppId !== ds.larkAppId
    || caller.source === 'schedule_creator' || ds.adoptedFrom
    || ds.chatType !== 'group') return false;
  return getBot(ds.larkAppId).config.groupSerialInput?.[ds.chatId] ?? false;
}

export function isCrossPrincipalSerialGroupInput(
  ds: DaemonSession,
  caller?: TrustedCaller,
  input: { foreignBotSender?: true; botSteerRequested?: true } = {},
): boolean {
  return isSerialGroupInput(ds, caller) || isOtherSenderSerialGroupInput(ds, caller, input);
}

export function shouldDivertCrossPrincipalInput(input: {
  enabled: boolean;
  active?: { caller: TrustedCaller; controller?: TrustedCaller };
  caller?: TrustedCaller;
  serialGroupInput: boolean;
}): boolean {
  return input.enabled && !!input.active && !input.serialGroupInput && !!input.caller
    && !sameTrustedPrincipal(input.active.caller, input.caller)
    && !sameTrustedPrincipal(input.active.controller, input.caller);
}

export function codexAppFollowUpModeState(ds: DaemonSession, effectiveCliId?: string):
  { mode: 'steer' | 'queue'; revision: number; groupLocked: boolean } | undefined {
  if (ds.adoptedFrom || ds.session.adoptedFrom || ds.initConfig?.adoptMode
    || ds.session.headless || ds.session.vcMeetingReceiver || ds.session.workflowNode
    || ds.session.messageListenerRun || ds.initConfig?.existingAppServerEndpoint
    || ds.session.existingAppServerEndpoint || ds.session.sharedThreadOpening
    || ds.initConfig?.backendType === 'remote-runner' || ds.session.backendType === 'remote-runner'
    || (ds.chatType !== 'group' && ds.chatType !== 'p2p')) return;
  const cliId = effectiveCliId ?? ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  let bot;
  try { bot = getBot(ds.larkAppId).config; } catch { return; }
  if (bot.apiOnly || !isCodexAppCliId(cliId ?? bot.cliId)) return;
  const groupLocked = ds.chatType === 'group' && bot.groupSerialInput?.[ds.chatId] === true;
  const preference = ds.session.codexAppFollowUpMode;
  return { mode: groupLocked || preference?.mode === 'queue' ? 'queue' : 'steer', revision: preference?.revision ?? 0, groupLocked };
}

/** Preserve the root's ability to receive steer independently of this input's
 * default delivery. Group policy still overrides even explicit steer. */
export function resolveThreadReplyCodexAppSteerPolicy(
  ds: DaemonSession | undefined,
  caller: TrustedCaller | undefined,
  facts: Parameters<typeof computeCodexAppSteerable>[0],
  trigger?: SubstituteTrigger,
): ReturnType<typeof codexAppSteerFields> {
  if (ds && isSerialGroupInput(ds, caller)) return {};
  const policy = codexAppAdmissionPolicy(facts, caller?.requestUserOpenId, trigger);
  if (!ds || codexAppFollowUpModeState(ds)?.mode !== 'queue') return policy;
  if (facts.isForeignBot && facts.explicitBotSteer) return policy;
  return computeCodexAppSteerable(facts) ? { codexAppReceiveSteer: true } : {};
}

/** Single-turn model: foreign bot messages share the exact same queue/steer
 *  admission as human messages. Retained as a false-returning compatibility export
 *  for existing callers while loop protection stays at the outer ingress gate. */
export function foreignBotInputWaitsForActiveTurn(
  _ds: DaemonSession,
  _input: { foreignBotSender?: true; botSteerRequested?: true },
): boolean {
  return false;
}

/** Explicit group FIFO is independent of the CLI's interactive steer channel.
 *  Durable delivery (`dispatchAttempt`) is already a serial head-of-line
 *  barrier with its own steer rule. */
export function shouldQueueAfterActiveTurn(
  ds: DaemonSession,
  input: {
    turnId?: string;
    dispatchAttempt?: number;
    codexAppSteerable?: true;
    caller?: TrustedCaller;
    foreignBotSender?: true;
    botSteerRequested?: true;
  },
): boolean {
  if (input.dispatchAttempt !== undefined) return false;
  return isSerialGroupInput(ds);
}

/** Derive the stable task controller from the session owner, never from
 * historical caller fields that may belong to a different principal. */
export function trustedSessionController(ds: DaemonSession): TrustedCaller | undefined {
  const ownerOpenId = ds.ownerOpenId ?? ds.session.ownerOpenId;
  const ownerUnionId = ds.session.ownerUnionId;
  if (!ownerOpenId && !ownerUnionId) return undefined;
  return {
    ...(ownerOpenId ? { requestUserOpenId: ownerOpenId } : {}),
    ...(ownerUnionId ? { requestUserUnionId: ownerUnionId } : {}),
    requestLarkAppId: ds.larkAppId,
    senderType: 'user',
  };
}
