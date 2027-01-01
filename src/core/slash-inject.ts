import { SLASH_COMMAND_SHAPE } from './passthrough-commands.js';

/** 通用注入通道禁止的命令：改变 daemon 记录所描述状态的命令必须走专用路由（如 `botmux role switch` 的 cd 路由）。 */
const FORBIDDEN = new Set(['/cd']);

/**
 * 纯函数校验：能否把 `command` 作为一行斜杠命令注入到 TUI（inject_command）。
 * 规则：必须单行、不含控制字符、以合法 `/` 斜杠命令开头（符合 `SLASH_COMMAND_SHAPE`）、
 * 且命令名不在 FORBIDDEN 固定黑名单里（`/cd` 恒被拒，防止破坏 daemon 记录的工作目录状态）。
 * 不再受 `tuiSlashAllow` 白名单拦阻；不做副作用、不访问任何全局状态。
 */
export function validateSlashInjection(
  command: string,
): { ok: true; command: string } | { ok: false; error: string } {
  const cmd = typeof command === 'string' ? command.trim() : '';
  if (!cmd.startsWith('/')) return { ok: false, error: 'not_slash_command' };
  if (/[\r\n\u2028\u2029]/.test(cmd)) return { ok: false, error: 'multiline_rejected' };
  if (/[\x00-\x1f\x7f]/.test(cmd)) return { ok: false, error: 'invalid_control_chars' };
  const name = cmd.split(/\s+/)[0]!.toLowerCase();
  if (!SLASH_COMMAND_SHAPE.test(name)) return { ok: false, error: 'invalid_slash_command' };
  if (FORBIDDEN.has(name)) return { ok: false, error: 'command_forbidden' };
  return { ok: true, command: cmd };
}
