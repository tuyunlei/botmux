import { describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';

import {
  armTriggerFinalSuppression,
  disarmTriggerFinalSuppression,
  inheritActiveTurnFinalSuppression,
  isTriggerFinalSuppressed,
  isTriggerFailureSuppressed,
  isTriggerOutputSuppressed,
  recordTriggerFailureSuppression,
} from '../src/core/trigger-final-suppression.js';
import type { DaemonSession } from '../src/core/types.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import type { WorkerToDaemon } from '../src/types.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';

function session(): DaemonSession {
  return {} as DaemonSession;
}

describe('trigger final-output suppression', () => {
  it('arms and reads back suppression by exact turn id', () => {
    const ds = session();
    armTriggerFinalSuppression(ds, 'trg_1');
    expect(isTriggerFinalSuppressed(ds, 'trg_1')).toBe(true);
    // A different turn on the same session is untouched.
    expect(isTriggerFinalSuppressed(ds, 'trg_other')).toBe(false);
    // No turn id (a plain human turn) is never suppressed.
    expect(isTriggerFinalSuppressed(ds, undefined)).toBe(false);
  });

  it('keeps the failure decision for the exact trigger after restoring the session', () => {
    const initial = { session: {} } as DaemonSession;
    recordTriggerFailureSuppression(initial, 'trg_private');
    const restored = { session: structuredClone(initial.session) } as DaemonSession;
    expect(isTriggerFailureSuppressed(restored, 'trg_private')).toBe(true);
    expect(isTriggerFailureSuppressed(restored, 'om_neighbor')).toBe(false);
  });

  it('disarm clears the entry and empties the map', () => {
    const ds = session();
    armTriggerFinalSuppression(ds, 'trg_1');
    disarmTriggerFinalSuppression(ds, 'trg_1');
    expect(isTriggerFinalSuppressed(ds, 'trg_1')).toBe(false);
    expect(ds.suppressedTriggerFinalTurns).toBeUndefined();
  });

  it('expires entries past the 24h TTL and self-prunes the map', () => {
    const ds = session();
    const armedAt = 1_000_000;
    armTriggerFinalSuppression(ds, 'trg_1', armedAt);
    const afterTtl = armedAt + 24 * 60 * 60 * 1000 + 1;
    expect(isTriggerFinalSuppressed(ds, 'trg_1', afterTtl)).toBe(false);
    expect(ds.suppressedTriggerFinalTurns).toBeUndefined();
  });

  it('bounds the map at 256 entries — best-effort, evicting the oldest under a storm', () => {
    const ds = session();
    const now = 2_000_000;
    // Arm 300 distinct turns well within TTL. Each arm prunes down to the cap, so
    // the oldest turns are evicted even though they are not yet TTL-expired.
    for (let i = 0; i < 300; i++) armTriggerFinalSuppression(ds, `trg_${i}`, now + i);
    expect(ds.suppressedTriggerFinalTurns!.size).toBeLessThanOrEqual(256);
    // The earliest turns lost their suppression (final would fire) — the tradeoff
    // is documented as best-effort, not a strong guarantee.
    expect(isTriggerFinalSuppressed(ds, 'trg_0', now + 300)).toBe(false);
    // The most recent turns are still suppressed.
    expect(isTriggerFinalSuppressed(ds, 'trg_299', now + 300)).toBe(true);
  });
});

describe('internal output at the worker delivery boundary', () => {
  function restoredWorker() {
    const initial = { session: { sessionId: 'session-recovered' } } as DaemonSession;
    recordTriggerFailureSuppression(initial, 'trg_internal');
    const worker = { send: vi.fn() };
    const ds = {
      larkAppId: 'cli_fixture', session: structuredClone(initial.session), worker,
      initConfig: { finalOutputHandoff: { token: 'receipt-token' } },
    } as unknown as DaemonSession;
    const ingest = vi.fn(() => ({ kind: 'reject', reason: 'execution_scope_unproven' }));
    const reportUndeliveredFinal = vi.fn();
    const persist = vi.fn();
    const handle = loadWorkerPoolClosure<(event: WorkerToDaemon) => Promise<void>>('handleWorkerMessage', {
      ds, worker, contractWorker: {}, sessionController: { ingest },
      reportUndeliveredFinal, finalOutputPersistAck: () => persist, outputSnapshot,
      t: 'sid_rec', logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    return { ds, worker, handle, ingest, reportUndeliveredFinal, persist };
  }

  it('does not check execution scope or open an alert for a restored internal final', async () => {
    const h = restoredWorker();
    const output = { type: 'final_output', sessionId: h.ds.session.sessionId,
      turnId: 'trg_internal', lastUuid: 'native-final', content: 'internal receipt' } as const;
    await h.handle(output);
    expect(h.persist).toHaveBeenCalledWith(true);
    expect(h.ingest).not.toHaveBeenCalled();
    expect(h.reportUndeliveredFinal).not.toHaveBeenCalled();

    const publicOutput = { ...output, turnId: 'om_unrelated' };
    await h.handle(publicOutput);
    expect(h.ingest).toHaveBeenCalledOnce();
    expect(h.reportUndeliveredFinal).toHaveBeenCalledWith(publicOutput, 'execution_scope_unproven');
  });

  it('acknowledges only the authenticated output claim without checking origin', async () => {
    const h = restoredWorker();
    const output = { type: 'final_output', sessionId: h.ds.session.sessionId,
      turnId: 'trg_internal', lastUuid: 'native-final', content: 'internal receipt' } as const;
    const { id, fingerprint } = outputSnapshot(h.ds.larkAppId, output);
    const claim = { version: 2, id, fingerprint, token: 'receipt-token' } as const;
    await h.handle({ ...output, handoff: { ...claim, fingerprint: 'wrong' } });
    expect(h.worker.send).not.toHaveBeenCalled();
    await h.handle({ ...output, handoff: claim });
    expect(h.worker.send).toHaveBeenCalledExactlyOnceWith({ type: 'final_output_settled', id, fingerprint, token: claim.token });
    expect(h.ingest).not.toHaveBeenCalled();
    expect(h.reportUndeliveredFinal).not.toHaveBeenCalled();
  });

  it('suppresses the internal input as a folded member and as the host of a final', async () => {
    const h = restoredWorker();
    await h.handle({ type: 'absorbed_reply', turnId: 'trg_internal', answer: 'private folded answer',
      replyUuid: 'folded-reply', source: 'text', turnReply: true });
    await h.handle({ type: 'final_output', sessionId: h.ds.session.sessionId,
      turnId: 'trg_internal', lastUuid: 'host-final', content: 'host summary' });
    expect(h.ingest).not.toHaveBeenCalled();
    expect(h.reportUndeliveredFinal).not.toHaveBeenCalled();

    expect(isTriggerOutputSuppressed(h.ds, { turnId: 'late-recovery-uuid', replyTurnId: 'trg_internal' })).toBe(true);
    expect(isTriggerOutputSuppressed(h.ds, { turnId: 'om_visible_member' })).toBe(false);
  });

  it('suppresses progress and backgroundProgress absorbed_reply for suppressFinalOutput triggers and stops 5s retries', async () => {
    const h = restoredWorker();
    await h.handle({
      type: 'absorbed_reply',
      turnId: 'trg_internal',
      dispatchAttempt: 3,
      answer: 'Continuing silent wait for scheduled wakeup.',
      replyUuid: 'transcript.jsonl:999',
      source: 'text',
      progress: true,
      backgroundProgress: true,
    });
    expect(h.ingest).not.toHaveBeenCalled();
    expect(h.reportUndeliveredFinal).not.toHaveBeenCalled();
    expect(h.worker.send).toHaveBeenCalledExactlyOnceWith({
      type: 'absorbed_reply_suppressed',
      turnId: 'trg_internal',
      dispatchAttempt: 3,
      replyUuid: 'transcript.jsonl:999',
    });

    // Non-suppressed public turns with backgroundProgress still pass through to admission.
    await h.handle({
      type: 'absorbed_reply',
      turnId: 'om_public',
      answer: 'Public background status',
      replyUuid: 'transcript.jsonl:1000',
      source: 'text',
      progress: true,
      backgroundProgress: true,
    });
    expect(h.ingest).toHaveBeenCalledOnce();
  });
});

describe('internal task interrupted by ordinary IM input', () => {
  it.each(['same-caller', 'cross-caller'] as const)('keeps receipts internal through %s interruptions and restores later chat', mode => {
    const ds = session();
    const authority = new ActiveTurnAuthority((previous, next) => {
      inheritActiveTurnFinalSuppression(ds, previous, next);
    });
    const caller = { requestUserOpenId: 'ou_owner', requestLarkAppId: 'cli_test', senderType: 'user' as const };
    const internal = { turnId: 'trg_background', caller };
    armTriggerFinalSuppression(ds, internal.turnId);
    authority.reserve(internal);
    authority.markStarted(internal);

    for (const turnId of ['om_updated_input', 'om_followup']) {
      const steer = { turnId, caller: mode === 'same-caller' ? caller : { ...caller, requestUserOpenId: 'ou_other' } };
      if (mode === 'cross-caller') authority.adoptEnvelopePreservingPrincipal(steer);
      else authority.reserve(steer);
      authority.markStarted(steer);
      expect(authority.identity().turnId).toBe(turnId);
      expect(isTriggerFinalSuppressed(ds, turnId)).toBe(true);
    }
    authority.releaseExact({ turnId: 'om_followup' });
    // A terminal may precede its trailing bridge final.
    expect(isTriggerFinalSuppressed(ds, 'om_followup')).toBe(true);
    expect(isTriggerFinalSuppressed(ds, internal.turnId)).toBe(true);
    authority.reserve({ turnId: 'om_new_question' });
    authority.markStarted({ turnId: 'om_new_question' });
    expect(isTriggerFinalSuppressed(ds, 'om_new_question')).toBe(false);
  });

  it('retains isolation across consecutive adoptions before submission', () => {
    const ds = session();
    const authority = new ActiveTurnAuthority((previous, next) => inheritActiveTurnFinalSuppression(ds, previous, next));
    armTriggerFinalSuppression(ds, 'trg_task');
    authority.reserve({ turnId: 'trg_task' });
    authority.markStarted({ turnId: 'trg_task' });
    authority.adoptEnvelopePreservingPrincipal({ turnId: 'om_one' });
    authority.adoptEnvelopePreservingPrincipal({ turnId: 'om_two' });
    authority.markStarted({ turnId: 'om_two' });
    expect(isTriggerFinalSuppressed(ds, 'om_two')).toBe(true);
  });

  it('does not pass isolation from unstarted reservations or completed tasks', () => {
    const ds = session();
    const authority = new ActiveTurnAuthority((previous, next) => inheritActiveTurnFinalSuppression(ds, previous, next));
    armTriggerFinalSuppression(ds, 'trg_reserved');
    authority.reserve({ turnId: 'trg_reserved' });
    authority.markStarted({ turnId: 'om_first' });
    expect(isTriggerFinalSuppressed(ds, 'om_first')).toBe(false);
    authority.clear();
    authority.reserve({ turnId: 'om_next' });
    authority.markStarted({ turnId: 'om_next' });
    expect(isTriggerFinalSuppressed(ds, 'om_next')).toBe(false);
  });

  it('does not inherit into an input queued until the active task finishes', () => {
    const ds = session();
    const authority = new ActiveTurnAuthority((previous, next) => inheritActiveTurnFinalSuppression(ds, previous, next));
    armTriggerFinalSuppression(ds, 'trg_task');
    authority.reserve({ turnId: 'trg_task' });
    authority.markStarted({ turnId: 'trg_task' });
    const queued = { turnId: 'om_queued', queueAfterActiveTurn: true as const };
    expect(authority.reserve(queued)).toBe(false);
    expect(authority.markStarted(queued)).toBe(false);
    authority.releaseExact({ turnId: 'trg_task' });
    expect(authority.reserve(queued)).toBe(true);
    expect(authority.markStarted(queued)).toBe(true);
    expect(isTriggerFinalSuppressed(ds, 'om_queued')).toBe(false);
  });

  it('keeps ordinary interrupted chat visible', () => {
    const ds = session();
    const authority = new ActiveTurnAuthority((previous, next) => inheritActiveTurnFinalSuppression(ds, previous, next));
    authority.reserve({ turnId: 'om_chat' });
    authority.markStarted({ turnId: 'om_chat' });
    authority.adoptEnvelopePreservingPrincipal({ turnId: 'om_correction' });
    expect(isTriggerFinalSuppressed(ds, 'om_correction')).toBe(false);
  });
});
