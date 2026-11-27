import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  __testOnly_resetSendRequestScope,
  enterSendRequestScope,
  sendRequestProviderCalls,
  sendRequestScopedUuid,
} from '../src/im/lark/send-request-scope.js';
import {
  noteSendDelivered,
  planSendFailureSettlement,
  pruneSendFailures,
  readSendFailures,
  recordSendFailure,
  resolveSendFailureRecoveryMode,
  SEND_FAILURE_RETRY_WINDOW_MS,
  sendFailureEntry,
  sendFailurePath,
  settleSendFailures,
  undeliveredSendNotice,
  type SendFailureInput,
} from '../src/services/send-failure-ledger.js';
import { classifySendFailure, resolveSendRequestId } from '../src/cli/send-failure-observer.js';
import { TopicSendError } from '../src/cli/topic-send-guard.js';
import { SendFailureNoticeTurns, sendFailureNoticeRequest } from '../src/core/send-failure-notice.js';
import { validateTriggerRequest } from '../src/services/trigger-types.js';

const key = { larkAppId: 'cli_test', sessionId: 'sid_send_failure', turnId: 'om_turn' };
const dirs: string[] = [];
function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-send-failure-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  __testOnly_resetSendRequestScope();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function input(overrides: Partial<SendFailureInput> = {}): SendFailureInput {
  return {
    requestId: 'sr_first_request',
    outcome: 'unknown',
    error: 'read ECONNRESET',
    responseKind: 'progress',
    chatId: 'oc_chat',
    content: '进度：已经完成第一步',
    replay: { argv: ['--no-mention', '进度：已经完成第一步'], cwd: '/tmp' },
    ...overrides,
  };
}

describe('send request scope', () => {
  it('derives the same uuid for the same request, call and target, and distinct ones otherwise', () => {
    expect(sendRequestScopedUuid('message.create', 'oc_chat')).toBeUndefined();
    enterSendRequestScope('sr_request_a');
    const first = [sendRequestScopedUuid('message.create', 'oc_chat'), sendRequestScopedUuid('message.create', 'oc_chat'),
      sendRequestScopedUuid('message.reply', 'om_x')];
    expect(sendRequestProviderCalls()).toBe(3);
    enterSendRequestScope('sr_request_a');
    const again = [sendRequestScopedUuid('message.create', 'oc_chat'), sendRequestScopedUuid('message.create', 'oc_chat'),
      sendRequestScopedUuid('message.reply', 'om_x')];
    expect(again).toEqual(first);
    expect(new Set(first).size).toBe(3);
    for (const uuid of first) expect(uuid!.length).toBeLessThanOrEqual(50);
    enterSendRequestScope('sr_request_b');
    expect(sendRequestScopedUuid('message.create', 'oc_chat')).not.toBe(first[0]);
  });

  it('takes a valid request id from the environment and replaces an invalid one', () => {
    expect(resolveSendRequestId({ BOTMUX_SEND_REQUEST_ID: 'sr_given_1234', BOTMUX_SEND_RETRY: '1' }))
      .toEqual({ requestId: 'sr_given_1234', retry: true });
    const generated = resolveSendRequestId({});
    expect(generated.retry).toBe(false);
    expect(generated.requestId).toMatch(/^sr_[a-f0-9]{32}$/);
    const invalid = resolveSendRequestId({ BOTMUX_SEND_REQUEST_ID: 'bad id', BOTMUX_SEND_RETRY: '1' });
    expect(invalid.retry).toBe(false);
    expect(invalid.error).toContain('BOTMUX_SEND_REQUEST_ID');
  });
});

describe('send failure classification', () => {
  it('treats transport failures as unknown and provider refusals as rejected', () => {
    expect(classifySendFailure(Object.assign(new Error('read ECONNRESET'), { isAxiosError: true, code: 'ECONNRESET', config: {} }))).toBe('unknown');
    expect(classifySendFailure(new Error('socket hang up'))).toBe('unknown');
    expect(classifySendFailure(Object.assign(new Error('withdrawn'), { code: 230011 }))).toBe('rejected');
    expect(classifySendFailure(new Error('message content audit failed'))).toBe('rejected');
    const reset = Object.assign(new Error('read ECONNRESET'), { isAxiosError: true, code: 'ECONNRESET', config: {} });
    expect(classifySendFailure(new TopicSendError('TOPIC_SEND_CHECK_FAILED', 'lookup failed', { cause: reset }))).toBe('unknown');
    expect(classifySendFailure(new TopicSendError('TOPIC_SEND_CHECK_FAILED', 'state unknown'))).toBe('refused');
    expect(classifySendFailure(new TopicSendError('TOPIC_SEND_BLOCKED', 'withdrawn', { cause: reset }))).toBe('refused');
  });
});

describe('send failure ledger', () => {
  it('records a failure per request and supersedes earlier failures to the same chat', () => {
    const dir = dataDir();
    recordSendFailure(dir, key, sendFailureEntry(input()));
    recordSendFailure(dir, key, sendFailureEntry(input({ requestId: 'sr_other_chat_1', chatId: 'oc_other' })));
    noteSendDelivered(dir, key, { requestId: 'sr_later_request', chatId: 'oc_chat' });
    const file = readSendFailures(dir, key)!;
    expect(file.entries.map(e => [e.requestId, e.state, e.supersededBy])).toEqual([
      ['sr_first_request', 'superseded', 'sr_later_request'],
      ['sr_other_chat_1', 'pending', undefined],
    ]);
    expect(file.entries[0]!.replay).toEqual({ argv: ['--no-mention', '进度：已经完成第一步'], cwd: '/tmp' });
  });

  it('does not create a file when a turn without failures delivers', () => {
    const dir = dataDir();
    noteSendDelivered(dir, key, { requestId: 'sr_ok_request', chatId: 'oc_chat' });
    expect(readSendFailures(dir, key)).toBeUndefined();
  });

  it('keeps a body too large to replay out of the record but still notifies', () => {
    const entry = sendFailureEntry(input({ replay: { argv: [], cwd: '/tmp', stdin: 'x'.repeat(300 * 1024) } }));
    expect(entry.replay).toBeUndefined();
    expect(planSendFailureSettlement(entry, { mode: 'retry', hostRetryAllowed: true, nowMs: entry.failedAtMs }))
      .toEqual({ action: 'notify', reason: 'not_replayable' });
  });

  it.each([
    [{ outcome: 'rejected' as const }, { mode: 'retry' as const, hostRetryAllowed: true }, 'rejected'],
    [{}, { mode: 'notify' as const, hostRetryAllowed: true }, 'retry_disabled'],
    [{}, { mode: 'retry' as const, hostRetryAllowed: false }, 'host_retry_unavailable'],
  ])('does not retry %j under %j', (overrides, context, reason) => {
    const entry = sendFailureEntry(input(overrides));
    expect(planSendFailureSettlement(entry, { ...context, nowMs: entry.failedAtMs })).toEqual({ action: 'notify', reason });
  });

  it('does not retry once the provider deduplication window is nearly over', () => {
    const entry = sendFailureEntry(input());
    expect(planSendFailureSettlement(entry, { mode: 'retry', hostRetryAllowed: true, nowMs: entry.failedAtMs + 1_000 }))
      .toEqual({ action: 'retry' });
    expect(planSendFailureSettlement(entry, { mode: 'retry', hostRetryAllowed: true, nowMs: entry.failedAtMs + SEND_FAILURE_RETRY_WINDOW_MS }))
      .toEqual({ action: 'notify', reason: 'retry_window_expired' });
  });

  it('retries each pending failure once and returns what is still undelivered', async () => {
    const dir = dataDir();
    recordSendFailure(dir, key, sendFailureEntry(input()));
    recordSendFailure(dir, key, sendFailureEntry(input({ requestId: 'sr_second_req', chatId: 'oc_other' })));
    recordSendFailure(dir, key, sendFailureEntry(input({ requestId: 'sr_rejected_r', chatId: 'oc_third', outcome: 'rejected', error: 'code 230011' })));
    const retried: string[] = [];
    const undelivered = await settleSendFailures({
      dataDir: dir, key, mode: 'retry', hostRetryAllowed: true,
      retry: async entry => {
        retried.push(entry.requestId);
        return entry.requestId === 'sr_first_request'
          ? { outcome: 'delivered', messageId: 'om_landed' }
          : { outcome: 'unknown', error: 'read ECONNRESET' };
      },
    });
    expect(retried).toEqual(['sr_first_request', 'sr_second_req']);
    expect(undelivered.map(e => e.requestId)).toEqual(['sr_second_req', 'sr_rejected_r']);
    const file = readSendFailures(dir, key)!;
    expect(file.entries.map(e => e.state)).toEqual(['retried_delivered', 'undelivered', 'undelivered']);
    expect(file.entries[0]!.settlement).toMatchObject({ retried: true, outcome: 'delivered', messageId: 'om_landed' });
    expect(undeliveredSendNotice(undelivered[0]!)).toMatchObject({
      requestId: 'sr_second_req', retried: true, retryOutcome: 'unknown', retryError: 'read ECONNRESET', chatId: 'oc_other',
    });
    expect(undeliveredSendNotice(undelivered[1]!)).toMatchObject({ retried: false, notRetriedReason: 'rejected' });

    // A second settlement of the same turn finds nothing to do.
    const again = await settleSendFailures({ dataDir: dir, key, mode: 'retry', hostRetryAllowed: true,
      retry: async () => { throw new Error('must not retry twice'); } });
    expect(again).toEqual([]);
  });

  it('records nothing and settles nothing when recovery is off', async () => {
    const dir = dataDir();
    recordSendFailure(dir, key, sendFailureEntry(input()));
    expect(await settleSendFailures({ dataDir: dir, key, mode: 'off', hostRetryAllowed: true,
      retry: async () => { throw new Error('off'); } })).toEqual([]);
    expect(resolveSendFailureRecoveryMode(undefined)).toBe('retry');
    expect(resolveSendFailureRecoveryMode('bogus')).toBe('retry');
    expect(resolveSendFailureRecoveryMode('off')).toBe('off');
  });

  it('prunes records past retention', () => {
    const dir = dataDir();
    recordSendFailure(dir, key, sendFailureEntry(input()));
    const path = sendFailurePath(dir, key);
    expect(pruneSendFailures(dir, key.sessionId)).toBe(0);
    const old = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    utimesSync(path, old, old);
    expect(pruneSendFailures(dir, key.sessionId)).toBe(1);
    expect(readSendFailures(dir, key)).toBeUndefined();
  });
});

describe('send failure notice', () => {
  it('is a quiet, idempotent follow-up turn of the same session', () => {
    const entry = { ...sendFailureEntry(input()), state: 'undelivered' as const,
      settlement: { atMs: 1, retried: true, outcome: 'unknown' as const, error: 'read ECONNRESET' } };
    const request = sendFailureNoticeRequest({ sessionId: key.sessionId, turnId: 'om_turn', failures: [undeliveredSendNotice(entry)] });
    expect(validateTriggerRequest(request as unknown as Record<string, unknown>).ok).toBe(true);
    expect(request).toMatchObject({
      target: { kind: 'turn', sessionId: key.sessionId },
      envelope: { trusted: false, payload: { event: 'message_not_delivered', turnId: 'om_turn' } },
      presentation: { topicMessage: null, thinking: 'hidden' },
      options: { turnIdempotencyKey: 'send-undelivered:om_turn', suppressFinalOutput: true },
    });
    expect(request.instruction).toContain('botmux send');
    expect(request.options).not.toHaveProperty('asyncReturnSessionId');
    expect(sendFailureNoticeRequest({ sessionId: 's', turnId: 't', dispatchAttempt: 2, failures: [] }).options)
      .toMatchObject({ turnIdempotencyKey: 'send-undelivered:t:2' });
    const turns = new SendFailureNoticeTurns(2);
    turns.add('a'); turns.add('b'); turns.add('c');
    expect([turns.has('a'), turns.has('b'), turns.has('c')]).toEqual([false, true, true]);
  });
});
