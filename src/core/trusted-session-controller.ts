import type { TrustedCaller } from '../types.js';
import type { DaemonSession } from './types.js';
import { getBot } from '../bot-registry.js';


/** The inbound talk gate has already authenticated this caller. Configured
 * groups accept their input as a later turn, regardless of how the session began. */
export function isSerialGroupInput(ds: DaemonSession, _caller?: TrustedCaller): boolean {
  if (ds.adoptedFrom || ds.chatType !== 'group') return false;
  return getBot(ds.larkAppId).config.groupSerialInput?.[ds.chatId] === true;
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
