/**
 * Answers for inputs Claude absorbed into a running turn.
 *
 * An absorbed input has no model turn of its own: whatever Claude writes after
 * it belongs to the host turn. The host's final reaches the input's sender only
 * when the host is loud and replies where the input would have been answered.
 * Otherwise (a silent internal turn, a silent schedule, a deferred run, or a
 * host replying somewhere else) the input needs an answer of its own.
 *
 * The daemon tells the worker, with every dispatched turn, where that turn's
 * final goes (`replyRoute`) and whether the turn is an input someone expects an
 * answer to (`needsReply`). This module holds the pure worker-side rules; it
 * must stay free of daemon state.
 */

/** `replyRoute` of a turn whose final is never published. */
export const SILENT_REPLY_ROUTE = 'silent';

export interface AbsorbedReplyRoute {
  /** Where this turn's final is published, or SILENT_REPLY_ROUTE. */
  replyRoute?: string;
  /** The turn is an IM input with a frozen reply target of its own. */
  needsReply?: true;
  /** The IM message id to quote/name when answering this turn on its own. */
  replySourceMessageId?: string;
}

/** Whether `member`, absorbed into `host`, needs an answer separate from the
 *  host's final. An unknown host (not dispatched by the daemon, or dispatched
 *  before this worker started) cannot prove it answers the member. */
export function needsSeparateAbsorbedAnswer(
  member: AbsorbedReplyRoute | undefined,
  host: AbsorbedReplyRoute | undefined,
): boolean {
  if (!member?.needsReply || !member.replyRoute) return false;
  if (!host?.replyRoute) return true;
  return host.replyRoute === SILENT_REPLY_ROUTE || host.replyRoute !== member.replyRoute;
}

const QUOTE_ID = /^om_[A-Za-z0-9_-]{1,120}$/;

/** Whether `id` is a valid Feishu message id that may be quoted or named. */
export function isQuoteMessageId(id: string | undefined): id is string {
  return typeof id === 'string' && QUOTE_ID.test(id);
}

/** The line appended to an absorbed input that needs its own answer. It names
 *  only `--quote`: one spelling across every prompt the model sees. */
export function absorbedReplyNote(messageId: string): string | undefined {
  if (!isQuoteMessageId(messageId)) return undefined;
  return [
    '<botmux_absorbed_reply>',
    `This message arrived while another task was running. The final reply of the running task will not reach its sender. Answer this message on its own with \`botmux send --quote ${messageId} --response-kind final "<answer>"\`.`,
    'This applies even if the running task says not to use botmux send.',
    '</botmux_absorbed_reply>',
  ].join('\n');
}

/** The prompt written for an absorbed input whose sender got no answer during
 *  its host turn. Its final is delivered to that sender like any turn's. */
export function absorbedReplyFollowUpPrompt(messageId: string): string {
  return `<botmux_absorbed_reply>The message ${messageId} you read during the previous task has not been answered yet. `
    + 'Answer it now. Your final reply is delivered to its sender.</botmux_absorbed_reply>';
}

/** Card notice when an absorbed input ends without an answer of its own. */
export const ABSORBED_REPLY_MISSING_CODE = 'absorbed_reply_missing';
