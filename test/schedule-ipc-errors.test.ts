import { describe, expect, it } from 'vitest';
import { scheduleIpcErrorMessage } from '../src/core/schedule-ipc-errors.js';

describe('schedule IPC error text for single-model sessions', () => {
  it.each([
    'schedule_working_dir_forbidden',
    'working_dir_forbidden',
    'schedule_mutation_scope_forbidden',
    'group_scope_required',
    'target_chat_forbidden',
    'target_root_forbidden',
    'private_recipient_forbidden',
    'outbound_forbidden',
    'external_delegation_cross_scope',
    'session_execution_stale',
    'session_generation_changed',
    'session_scope_changed',
    'installation_ambiguous',
    'tenant_mismatch',
    'origin_unproven',
    'schedule_run_as_invalid',
    'schedule_run_as_unresolved',
    'schedule_run_as_not_allowed',
    'schedule_task_id_conflict',
    'schedule_task_generation_changed',
    'schedule_task_disabled',
    'schedule_until_done_closed',
    'silent_message_listener',
  ])('maps %s to an actionable Chinese message', code => {
    const text = scheduleIpcErrorMessage(code);
    expect(text).toMatch(/[一-鿿]/);
    expect(text).not.toContain(code);
  });

  it.each([
    'schedule_direct_task_limit',
    'schedule_delegation_disabled',
    'schedule_delegation_missing',
    'schedule_mutation_current_human_required',
    'schedule_self_manage_denied',
    'schedule_talker_create_disabled',
    'schedule_talker_manage_denied',
    'schedule_talker_task_limit',
    'schedule_child_one_shot_disabled',
    'schedule_child_one_shot_parent_ineligible',
    'schedule_bot_turn_follow_up_disabled',
    'delegated_schedule_reauthorization_required',
  ])('reports deprecated tiered error %s as a version incompatibility', code => {
    const text = scheduleIpcErrorMessage(code);
    expect(text).toContain('已废弃');
    expect(text).toContain('版本不兼容');
    expect(text).toContain(code);
  });

  it('leaves unknown codes to the caller', () => {
    expect(scheduleIpcErrorMessage('schedule_delegation_origin_unproven')).toBeUndefined();
    expect(scheduleIpcErrorMessage(undefined)).toBeUndefined();
  });
});
