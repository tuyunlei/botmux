/** Actionable CLI text for schedule IPC refusals under the single-turn model.
 *  Unknown codes fall through unchanged so existing callers keep raw-code behavior. */
const SCHEDULE_IPC_ERROR_TEXT: Record<string, string> = {
  schedule_working_dir_forbidden:
    '会话只能把定时任务钉在当前工作目录（含其子目录）或本 bot 角色库 ~/botmux-roles/<appId>/ 子树内；'
    + '请改用这些目录下的 --workdir，或到宿主终端操作。',
  working_dir_forbidden:
    '会话只能把定时任务钉在当前工作目录（含其子目录）或本 bot 角色库 ~/botmux-roles/<appId>/ 子树内；'
    + '请改用这些目录下的 --workdir，或到宿主终端操作。',
  schedule_mutation_scope_forbidden:
    '会话只能管理本会话作用域内的定时任务；请到任务所在会话操作，或到宿主终端操作。',
  group_scope_required:
    '独立话题会话默认只能创建或管理本话题任务；如需群顶层、新话题或跟随话题任务，请到群级会话或宿主终端操作。',
  target_chat_forbidden: '目标群超出当前会话作用域；定时任务未修改。',
  target_root_forbidden: '目标话题超出当前会话作用域；定时任务未修改。',
  private_recipient_forbidden: '私信收件人缺少当前空间已核准的独立外发绑定；定时任务未修改。',
  outbound_forbidden: '当前会话禁止自动外发；定时任务未修改。',
  external_delegation_cross_scope: '该历史外部委托绑定了跨域目标，不能在当前会话改写为本地任务。',
  session_execution_stale: '当前执行凭据已失效或被轮换；请重试当前命令。',
  session_generation_changed: '当前会话 worker 已换代；请重试当前命令。',
  session_scope_changed: '当前会话作用域已变更；请重试当前命令。',
  installation_ambiguous: '多租户应用缺少明确的 installation 绑定；请求已拒绝。',
  tenant_mismatch: '租户或 installation 绑定不匹配；请求已拒绝。',
  origin_unproven: '缺少当前活会话的执行证明；请求已拒绝。',
  schedule_message_trigger_chat_mismatch: '--trigger-chat-id 必须是任务自己执行的群；未执行任何修改。',
  schedule_message_trigger_group_only: '消息触发只支持群聊任务；未执行任何修改。',
  schedule_message_trigger_lifecycle_unsupported:
    '消息触发只支持长期重复执行的任务；一次性、限定执行次数和直到完成（--until-done）的任务不能设置，'
    + '因为每次执行都会计入它们的定时次数或计划。请改用重复任务（如 "每天9点" 后暂停）再设置；未执行任何修改。',
  invalid_message_trigger_senders: '--on-message-from 需要 1–20 个机器人 id（ou_ / on_ / cli_ 开头）；未执行任何修改。',
  invalid_message_trigger_chat: '--trigger-chat-id 需要一个群 id（oc_ 开头）；未执行任何修改。',
  invalid_message_trigger_max_per_hour: '--max-per-hour 超出允许范围；未执行任何修改。',
  invalid_message_trigger_max_per_day: '--max-per-day 超出允许范围；未执行任何修改。',
  invalid_message_trigger_keywords: '--trigger-include / --trigger-exclude 需要 1–20 个非空关键词（每个最多 100 字）；未执行任何修改。',
  schedule_run_in_flight: '任务这次执行还没结束，频率暂时不能改；等这次执行完再改。未执行任何修改。',
  schedule_in_past: '新的一次性执行时间已经过去；请换一个将来的时间。未执行任何修改。',
  calendar_once_unsupported:
    '绑定了工作日历的任务不能改成一次性执行；请改用循环频率，或同时加 --calendar none 解绑日历。未执行任何修改。',
  schedule_precondition_update_failed:
    '保存修改时出错，已全部回滚，未执行任何修改；请稍后重试，仍失败请查看 daemon 日志。',
  schedule_run_as_invalid: '--run-as 需要本 bot 应用下的 open_id（ou_ 开头）或飞书邮箱。',
  schedule_run_as_unresolved: '无法解析 --run-as 用户的 union_id；确认 open_id 属于本 bot 应用，或邮箱对本 bot 可见。',
  schedule_run_as_not_allowed: '--run-as 用户当前不能操作本 bot（不在允许名单内），定时任务未创建。',
  schedule_task_id_conflict: '相同任务 ID 已存在但定义不同，或该任务 ID 已被删除。',
  schedule_task_generation_changed: '任务在提交前已被其他操作修改；请重新读取后重试。',
  schedule_task_disabled: '任务已暂停；请先恢复任务再手动执行。',
  schedule_until_done_closed: '该 until-done 任务已经结束，不能再恢复。',
  silent_message_listener:
    '来源群已设置静默执行，不能把定时任务投到来源群；任务需要定时发往其他群时请显式指定 --chat-id。定时任务未创建。',
};

const DEPRECATED_TIERED_CODES = new Set([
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
]);

export function scheduleIpcErrorMessage(code: string | undefined): string | undefined {
  if (!code) return undefined;
  if (DEPRECATED_TIERED_CODES.has(code)) {
    return `daemon 返回了已废弃的旧分级错误码（${code}），版本不兼容；请升级 owning daemon 后重试。`;
  }
  return SCHEDULE_IPC_ERROR_TEXT[code];
}
