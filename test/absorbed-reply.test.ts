/**
 * Answers for inputs Claude absorbed into a running turn: the worker-side
 * route rules and prompts, the strict answer segment read from the transcript,
 * the daemon's route facts and member gate, and the `botmux send --quote`
 * member selection from the PID marker.
 */
import { describe, expect, it } from 'vitest';
import {
  SILENT_REPLY_ROUTE,
  absorbedReplyFollowUpPrompt,
  absorbedReplyNote,
  needsSeparateAbsorbedAnswer,
} from '../src/core/absorbed-reply-route.js';
import { allowsAbsorbedMemberReply, workerReplyRouteFor } from '../src/core/absorbed-reply-dispatch.js';
import { absorbedMemberForReply, type AncestorSessionContext } from '../src/core/session-marker.js';
import { recordTriggerFailureSuppression } from '../src/core/trigger-final-suppression.js';
import { strictAbsorbedReplyText, type TranscriptEvent } from '../src/services/claude-transcript.js';
import type { DaemonSession } from '../src/core/types.js';

const MEMBER = 'om_member_1';
const ROUTE = 'thread:om_root';

describe('needsSeparateAbsorbedAnswer', () => {
  const member = { replyRoute: ROUTE, needsReply: true as const };
  it('answers a human input on its own unless a loud host replies to the same place', () => {
    expect(needsSeparateAbsorbedAnswer(member, { replyRoute: ROUTE })).toBe(false);
    expect(needsSeparateAbsorbedAnswer(member, { replyRoute: SILENT_REPLY_ROUTE })).toBe(true);
    expect(needsSeparateAbsorbedAnswer(member, { replyRoute: 'thread:om_other' })).toBe(true);
    // A host this worker cannot vouch for never counts as answering.
    expect(needsSeparateAbsorbedAnswer(member, undefined)).toBe(true);
    expect(needsSeparateAbsorbedAnswer(member, {})).toBe(true);
  });
  it('never asks for an answer to an input nobody waits on', () => {
    expect(needsSeparateAbsorbedAnswer({ replyRoute: SILENT_REPLY_ROUTE }, { replyRoute: SILENT_REPLY_ROUTE })).toBe(false);
    expect(needsSeparateAbsorbedAnswer({ replyRoute: ROUTE }, { replyRoute: SILENT_REPLY_ROUTE })).toBe(false);
    expect(needsSeparateAbsorbedAnswer({ needsReply: true }, { replyRoute: SILENT_REPLY_ROUTE })).toBe(false);
    expect(needsSeparateAbsorbedAnswer(undefined, { replyRoute: SILENT_REPLY_ROUTE })).toBe(false);
  });
});

describe('absorbed reply prompts', () => {
  it('names only --quote with the input’s own message id', () => {
    const note = absorbedReplyNote(MEMBER)!;
    expect(note).toContain(`botmux send --quote ${MEMBER} --response-kind final`);
    expect(note).not.toContain('--reply-to');
    expect(note).toContain('even if the running task says not to use botmux send');
    expect(note.startsWith('<botmux_absorbed_reply>')).toBe(true);
    expect(note.endsWith('</botmux_absorbed_reply>')).toBe(true);
  });
  it('writes nothing for an id that is not a Lark message id', () => {
    expect(absorbedReplyNote('trg_internal')).toBeUndefined();
    expect(absorbedReplyNote('om_x" && rm -rf ~ "')).toBeUndefined();
    expect(absorbedReplyNote('')).toBeUndefined();
  });
  it('asks the follow-up turn to answer the input', () => {
    const prompt = absorbedReplyFollowUpPrompt(MEMBER);
    expect(prompt).toContain(MEMBER);
    expect(prompt).toContain('Answer it now');
    expect(prompt).not.toContain('\n');
  });
});

let clock = Date.now();
const at = () => new Date(clock += 10).toISOString();
const assistant = (uuid: string, blocks: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): TranscriptEvent =>
  ({ type: 'assistant', uuid, timestamp: at(), message: { role: 'assistant', content: blocks }, ...extra }) as TranscriptEvent;
const text = (uuid: string, value: string) => assistant(uuid, [{ type: 'text', text: value }]);
const thinking = (uuid: string) => assistant(uuid, [{ type: 'thinking', thinking: 'PRIVATE_REASONING', signature: 's' }]);
const tool = (uuid: string) => assistant(uuid, [{ type: 'tool_use', id: `tu-${uuid}`, name: 'Bash', input: {} }]);
const result = (uuid: string): TranscriptEvent =>
  ({ type: 'user', uuid, timestamp: at(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } }) as TranscriptEvent;
const fold = (uuid: string, prompt: string): TranscriptEvent => ({
  type: 'attachment', uuid, timestamp: at(), renderedRole: 'system',
  attachment: { type: 'queued_command', prompt, commandMode: 'prompt' },
}) as TranscriptEvent;
const duration = (uuid: string): TranscriptEvent =>
  ({ type: 'system', subtype: 'turn_duration', uuid, timestamp: at() }) as TranscriptEvent;

describe('strictAbsorbedReplyText', () => {
  it('takes the text right after the fold and stops at the next tool call', () => {
    const events = [tool('t0'), fold('f1', 'Q1'), thinking('k1'), text('a1', 'ANSWER'), tool('t1'), result('r1'),
      text('s1', 'INTERNAL_SUMMARY'), duration('d1')];
    const reply = strictAbsorbedReplyText(events, 'f1');
    expect(reply).toMatchObject({ text: 'ANSWER', lastUuid: 'a1', source: 'text' });
    expect(reply!.text).not.toContain('PRIVATE_REASONING');
  });
  it('shares one answer across inputs dequeued together', () => {
    const events = [tool('t0'), fold('f1', 'Q1'), fold('f2', 'Q2'), text('a1', 'ANSWER_FOR_BATCH'), tool('t1')];
    expect(strictAbsorbedReplyText(events, 'f1')?.text).toBe('ANSWER_FOR_BATCH');
    expect(strictAbsorbedReplyText(events, 'f2')?.text).toBe('ANSWER_FOR_BATCH');
  });
  it('does not take a later input’s answer once the model has spoken', () => {
    const events = [fold('f1', 'Q1'), tool('t1'), result('r1'), fold('f2', 'Q2'), text('a2', 'ANSWER_Q2')];
    expect(strictAbsorbedReplyText(events, 'f1')).toBeUndefined();
    expect(strictAbsorbedReplyText(events, 'f2')?.text).toBe('ANSWER_Q2');
  });
  it('finds no answer when the first action after the fold is a tool, or the turn ends', () => {
    expect(strictAbsorbedReplyText([fold('f1', 'Q1'), tool('t1'), result('r1'), text('s1', 'SUMMARY')], 'f1')).toBeUndefined();
    expect(strictAbsorbedReplyText([fold('f1', 'Q1'), duration('d1'), text('x1', 'NEXT_TURN')], 'f1')).toBeUndefined();
    expect(strictAbsorbedReplyText([text('a0', 'BEFORE')], 'f1')).toBeUndefined();
  });
  it('skips API errors and joins the text blocks of one segment', () => {
    const events = [fold('f1', 'Q1'),
      assistant('e1', [{ type: 'text', text: 'API Error: 500' }], { isApiErrorMessage: true }),
      text('a1', 'PART_ONE'), assistant('a2', [{ type: 'text', text: 'PART_TWO' }, { type: 'tool_use', id: 'tu', name: 'Bash', input: {} }])];
    expect(strictAbsorbedReplyText(events, 'f1')).toMatchObject({ text: 'PART_ONE\n\nPART_TWO', lastUuid: 'a2', uuids: ['a1', 'a2'] });
  });
});

function daemonSession(): DaemonSession {
  return {
    larkAppId: 'cli_app', chatId: 'oc_chat', scope: 'thread', chatType: 'group',
    session: {
      sessionId: 'sid_1', larkAppId: 'cli_app', chatId: 'oc_chat', rootMessageId: 'om_root', scope: 'thread',
      turnReplyContexts: {
        [MEMBER]: { target: { mode: 'thread', rootMessageId: 'om_root' }, sourceMessageId: MEMBER },
        om_elsewhere: { target: { mode: 'thread', rootMessageId: 'om_other_root' }, sourceMessageId: 'om_elsewhere' },
      },
    },
  } as unknown as DaemonSession;
}

describe('workerReplyRouteFor', () => {
  it('tells the worker where each turn’s final goes and which turns wait for an answer', () => {
    const ds = daemonSession();
    const member = workerReplyRouteFor(ds, MEMBER);
    expect(member).toEqual({ replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: MEMBER });
    expect(workerReplyRouteFor(ds, 'om_elsewhere').replyRoute).toBe('thread:om_other_root');
    // Single-turn model: any non-silent turn with a frozen visible reply route needs an answer.
    expect(workerReplyRouteFor(ds, 'trg_loud').needsReply).toBe(true);
    expect(workerReplyRouteFor(ds, undefined)).toEqual({});
  });
  it('treats Router proposals with sourceMessageId the same as native IM turns, unless silent', () => {
    const ds = daemonSession();
    ds.session.turnReplyContexts!['trg_router'] = {
      target: { mode: 'thread', rootMessageId: 'om_root' },
      sourceMessageId: 'om_router_src',
    };
    ds.session.turnReplyContexts!['trg_router_quiet'] = {
      target: { mode: 'thread', rootMessageId: 'om_root' },
      sourceMessageId: 'om_quiet_src',
    };
    recordTriggerFailureSuppression(ds, 'trg_router_quiet');
    expect(workerReplyRouteFor(ds, 'trg_router')).toEqual({
      replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_router_src',
    });
    expect(workerReplyRouteFor(ds, 'trg_router_quiet')).toEqual({ replyRoute: SILENT_REPLY_ROUTE });
    expect(allowsAbsorbedMemberReply(ds, {
      sessionId: 'sid_1', turnId: 'trg_router', absorbedHost: { turnId: 'trg_internal' },
    })).toBe(true);
    expect(allowsAbsorbedMemberReply(ds, {
      sessionId: 'sid_1', turnId: 'trg_router_quiet', absorbedHost: { turnId: 'trg_internal' },
    })).toBe(false);
  });
  it('marks silent hosts', () => {
    const ds = daemonSession();
    recordTriggerFailureSuppression(ds, 'trg_internal');
    expect(workerReplyRouteFor(ds, 'trg_internal').replyRoute).toBe(SILENT_REPLY_ROUTE);
    expect(workerReplyRouteFor(ds, 'trg_duty_check').replyRoute).toBe(SILENT_REPLY_ROUTE);
  });
});

describe('allowsAbsorbedMemberReply', () => {
  const output = (extra: Record<string, unknown> = {}) =>
    ({ sessionId: 'sid_1', turnId: MEMBER, absorbedHost: { turnId: 'trg_internal' }, ...extra });
  it('publishes any non-silent turn of this session with its own frozen reply context absorbed by another turn', () => {
    const ds = daemonSession();
    expect(allowsAbsorbedMemberReply(ds, output())).toBe(true);
    expect(allowsAbsorbedMemberReply(ds, output({ absorbedHost: undefined }))).toBe(false);
    expect(allowsAbsorbedMemberReply(ds, output({ absorbedHost: { turnId: MEMBER } }))).toBe(false);
    expect(allowsAbsorbedMemberReply(ds, output({ sessionId: 'sid_other' }))).toBe(false);
    // Turns without their own frozen reply context must never fall back to the session root.
    expect(allowsAbsorbedMemberReply(ds, output({ turnId: 'om_unbound' }))).toBe(false);
    expect(allowsAbsorbedMemberReply(ds, output({ turnId: 'trg_schedule' }))).toBe(false);
    // Once a non-IM turn has a frozen reply context, quoteability (`om_`) is not required.
    ds.session.turnReplyContexts!.trg_schedule = { target: { mode: 'thread', rootMessageId: 'om_root' } };
    expect(allowsAbsorbedMemberReply(ds, output({ turnId: 'trg_schedule' }))).toBe(true);
    // Silent turns are never published, even with a frozen reply context.
    ds.session.turnReplyContexts!.trg_schedule_silent = { target: { mode: 'thread', rootMessageId: 'om_root' } };
    recordTriggerFailureSuppression(ds, 'trg_schedule_silent');
    expect(allowsAbsorbedMemberReply(ds, output({ turnId: 'trg_schedule_silent' }))).toBe(false);
  });
});

describe('absorbedMemberForReply', () => {
  const marker = (queued: AncestorSessionContext['queuedTurns']): AncestorSessionContext =>
    ({ sessionId: 'sid_1', turnId: 'trg_host', dispatchAttempt: 2, queuedTurns: queued });
  const absorbed = { turnId: MEMBER, inputConsumed: true as const, absorbedIntoTurnId: 'trg_host', absorbedIntoDispatchAttempt: 2 };
  it('selects the input the send quotes when it folded into the running turn', () => {
    expect(absorbedMemberForReply(marker([absorbed]), MEMBER)).toEqual(absorbed);
  });
  it('leaves every other send with the running turn', () => {
    expect(absorbedMemberForReply(marker([absorbed]), undefined)).toBeUndefined();
    expect(absorbedMemberForReply(marker([absorbed]), 'om_someone_else')).toBeUndefined();
    expect(absorbedMemberForReply(marker([{ ...absorbed, inputConsumed: undefined }]), MEMBER)).toBeUndefined();
    expect(absorbedMemberForReply(marker([{ ...absorbed, absorbedIntoTurnId: 'trg_earlier' }]), MEMBER)).toBeUndefined();
    expect(absorbedMemberForReply(marker([{ ...absorbed, absorbedIntoDispatchAttempt: 1 }]), MEMBER)).toBeUndefined();
    expect(absorbedMemberForReply({ ...marker([absorbed]), turnId: MEMBER }, MEMBER)).toBeUndefined();
    expect(absorbedMemberForReply(undefined, MEMBER)).toBeUndefined();
  });
});
