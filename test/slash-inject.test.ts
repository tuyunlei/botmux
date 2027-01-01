import { describe, expect, it } from 'vitest';
import { validateSlashInjection } from '../src/core/slash-inject.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';

describe('validateSlashInjection', () => {
  it('无需白名单即可放行任意合法单行斜杠命令（含参数、命名空间、保留大小写）', () => {
    expect(validateSlashInjection('/compact')).toEqual({ ok: true, command: '/compact' });
    expect(validateSlashInjection('/model opus')).toEqual({ ok: true, command: '/model opus' });
    expect(validateSlashInjection('/Model opus')).toEqual({ ok: true, command: '/Model opus' });
    expect(validateSlashInjection('/logout')).toEqual({ ok: true, command: '/logout' });
    expect(validateSlashInjection('/plugin:skill --flag value')).toEqual({ ok: true, command: '/plugin:skill --flag value' });
    expect(validateSlashInjection('/mcp__srv__tool arg')).toEqual({ ok: true, command: '/mcp__srv__tool arg' });
    expect(validateSlashInjection('  /compact 保留上下文  ')).toEqual({ ok: true, command: '/compact 保留上下文' });
  });

  it('拒绝非斜杠开头 / 空串 / 非字符串', () => {
    expect(validateSlashInjection('rm -rf /')).toEqual({ ok: false, error: 'not_slash_command' });
    expect(validateSlashInjection('compact')).toEqual({ ok: false, error: 'not_slash_command' });
    expect(validateSlashInjection('')).toEqual({ ok: false, error: 'not_slash_command' });
    expect(validateSlashInjection('  ')).toEqual({ ok: false, error: 'not_slash_command' });
    expect(validateSlashInjection(undefined as any)).toEqual({ ok: false, error: 'not_slash_command' });
    expect(validateSlashInjection(123 as any)).toEqual({ ok: false, error: 'not_slash_command' });
  });

  it('拒绝多行输入（含 LF / CR / Unicode 行分隔符）', () => {
    expect(validateSlashInjection('/compact\n恶意第二行')).toEqual({ ok: false, error: 'multiline_rejected' });
    expect(validateSlashInjection('/compact\r/status')).toEqual({ ok: false, error: 'multiline_rejected' });
    expect(validateSlashInjection('/compact\r\n/status')).toEqual({ ok: false, error: 'multiline_rejected' });
    expect(validateSlashInjection('/compact\u2028/status')).toEqual({ ok: false, error: 'multiline_rejected' });
    expect(validateSlashInjection('/compact\u2029/status')).toEqual({ ok: false, error: 'multiline_rejected' });
  });

  it('拒绝内嵌控制字符（ESC / NUL / TAB / Ctrl-C / DEL）', () => {
    expect(validateSlashInjection('/model opus\x1b[A')).toEqual({ ok: false, error: 'invalid_control_chars' });
    expect(validateSlashInjection('/compact\x00')).toEqual({ ok: false, error: 'invalid_control_chars' });
    expect(validateSlashInjection('/model\topus')).toEqual({ ok: false, error: 'invalid_control_chars' });
    expect(validateSlashInjection('/compact\x03')).toEqual({ ok: false, error: 'invalid_control_chars' });
    expect(validateSlashInjection('/compact\x7f')).toEqual({ ok: false, error: 'invalid_control_chars' });
  });

  it('拒绝不合法的斜杠命令名格式（裸 /、路径、非法字符）', () => {
    expect(validateSlashInjection('/')).toEqual({ ok: false, error: 'invalid_slash_command' });
    expect(validateSlashInjection('/ foo')).toEqual({ ok: false, error: 'invalid_slash_command' });
    expect(validateSlashInjection('/etc/passwd')).toEqual({ ok: false, error: 'invalid_slash_command' });
    expect(validateSlashInjection('//comment')).toEqual({ ok: false, error: 'invalid_slash_command' });
    expect(validateSlashInjection('/bad!cmd')).toEqual({ ok: false, error: 'invalid_slash_command' });
    expect(validateSlashInjection('/-flag')).toEqual({ ok: false, error: 'invalid_slash_command' });
    expect(validateSlashInjection('/.hidden')).toEqual({ ok: false, error: 'invalid_slash_command' });
  });

  it('/cd 固定禁止（忽略大小写、无论是否带参数）', () => {
    expect(validateSlashInjection('/cd')).toEqual({ ok: false, error: 'command_forbidden' });
    expect(validateSlashInjection('/cd /tmp')).toEqual({ ok: false, error: 'command_forbidden' });
    expect(validateSlashInjection('/CD /tmp')).toEqual({ ok: false, error: 'command_forbidden' });
  });
});

describe('bots.json tuiSlashAllow 解析（向后兼容）', () => {
  it('存量配置含 tuiSlashAllow 时继续兼容解析且不报错', () => {
    const cfgs = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'cli_test', larkAppSecret: 's',
      tuiSlashAllow: ['compact', '/Model', '/compact', 'bad name!', 42],
    }]));
    expect(cfgs[0].tuiSlashAllow).toEqual(['/compact', '/model']);
  });
  it('缺省、空数组或非数组均不报错且解析为 undefined', () => {
    expect(parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'cli_test', larkAppSecret: 's' }]))[0].tuiSlashAllow).toBeUndefined();
    expect(parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'cli_test', larkAppSecret: 's', tuiSlashAllow: [] }]))[0].tuiSlashAllow).toBeUndefined();
    expect(parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'cli_test', larkAppSecret: 's', tuiSlashAllow: '/compact' }]))[0].tuiSlashAllow).toBeUndefined();
  });
});

describe('bots.json codexAuthSync 解析', () => {
  const base = { larkAppId: 'cli_codex', larkAppSecret: 's', cliId: 'codex' };

  it('缺省和未知值都保持升级兼容的 shared 行为', () => {
    expect(parseBotConfigsFromText(JSON.stringify([base]))[0].codexAuthSync).toBe('shared');
    expect(parseBotConfigsFromText(JSON.stringify([{ ...base, codexAuthSync: 'typo' }]))[0].codexAuthSync).toBe('shared');
  });

  it('保留显式 isolated 策略', () => {
    expect(parseBotConfigsFromText(JSON.stringify([{ ...base, codexAuthSync: 'isolated' }]))[0].codexAuthSync).toBe('isolated');
  });
});
