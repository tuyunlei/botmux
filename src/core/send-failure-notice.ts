import type { TriggerRequest } from '../services/trigger-types.js';
import type { UndeliveredSendNotice } from '../services/send-failure-ledger.js';

export const SEND_FAILURE_NOTICE_CONNECTOR = 'send-delivery';

export const SEND_FAILURE_NOTICE_INSTRUCTION = [
  'BotMux could not deliver one or more messages you sent with `botmux send` in your previous turn.',
  'The event lists each one: the start of its text, the error, and whether BotMux already retried it once',
  '(a retry reuses the request id, so nothing that landed was posted twice). The person has not received them.',
  'Decide for each whether it is still needed. If it is, send it again now with `botmux send`',
  '(an outdated progress note can be dropped or folded into one current message). If not, do nothing.',
  'Do not repeat messages that were delivered, and if sending keeps failing, stop instead of retrying in a loop.',
].join(' ');

/** The session's next input after its turn ended with undelivered sends. An
 * ordinary, quiet follow-up turn of the same session (like a plugin wake): it
 * may `botmux send` as any turn may, shows no topic seed or thinking bubble,
 * forwards no automatic final (the agent resends explicitly), and is admitted
 * at most once per ended turn (Lark turn idempotency). */
export function sendFailureNoticeRequest(
  report: { sessionId: string; turnId: string; dispatchAttempt?: number; failures: UndeliveredSendNotice[] },
): TriggerRequest {
  const key = `send-undelivered:${report.turnId}${report.dispatchAttempt !== undefined ? `:${report.dispatchAttempt}` : ''}`;
  return {
    source: { type: 'ui', connectorId: SEND_FAILURE_NOTICE_CONNECTOR, requestId: key.slice(0, 200) },
    target: { kind: 'turn', sessionId: report.sessionId },
    envelope: {
      format: 'json',
      sourceName: 'BotMux send delivery',
      trusted: false,
      payload: { event: 'message_not_delivered', turnId: report.turnId, undelivered: report.failures },
    },
    instruction: SEND_FAILURE_NOTICE_INSTRUCTION,
    presentation: { topicMessage: null, thinking: 'hidden' },
    options: {
      turnIdempotencyKey: key.slice(0, 200),
      suppressFinalOutput: true,
    },
  };
}

/** Notice turns this daemon started, so a failure inside one does not start
 * another (a resend that keeps failing would otherwise loop). In memory: a
 * restart forgets them, which bounds a loop by restarts, not by time. */
export class SendFailureNoticeTurns {
  private readonly turns: string[] = [];
  constructor(private readonly limit = 500) {}
  add(turnId: string): void {
    this.turns.push(turnId);
    if (this.turns.length > this.limit) this.turns.splice(0, this.turns.length - this.limit);
  }
  has(turnId: string): boolean {
    return this.turns.includes(turnId);
  }
}
