import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createClaudeInboxTransport } from '../src/adapters/cli/claude-inbox-transport.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { selectInputTransport, submitCliInput } from '../src/adapters/cli/input-transport.js';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';

const id = '89a74d1c-0a47-4ef2-829b-fa65b908df76';

describe('CLI input transport', () => {
  it('hands the launch nonce to the owning tmux pane', () => {
    expect(buildBotmuxEnvAssignments({ BOTMUX_INPUT_TRANSPORT_NONCE: 'this-launch' }))
      .toContain('BOTMUX_INPUT_TRANSPORT_NONCE=this-launch');
    expect(buildBotmuxEnvAssignments({}))
      .not.toContain('BOTMUX_INPUT_TRANSPORT_NONCE=this-launch');
  });
  it('opts in in launch settings only when the adapter supports the configured mode', () => {
    const adapter = createClaudeCodeAdapter('/bin/echo');
    const modes = { inbox: createClaudeInboxTransport };
    expect(selectInputTransport(undefined, modes, 'launch')).toBeUndefined();
    expect(selectInputTransport('tmux', modes, 'launch')).toBeUndefined();
    expect(selectInputTransport('inbox', undefined, 'launch')).toBeUndefined();
    const transport = selectInputTransport('inbox', modes, 'launch')!;
    for (const inputTransport of [undefined, transport.launch]) {
      const args = adapter.buildArgs({ sessionId: id, resume: false, inputTransport });
      const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
      expect(settings.crossSessionInbound).toBe(inputTransport ? 'accept' : undefined);
    }
  });

  it('falls back per item and never falls back after an ambiguous write', async () => {
    const transport = createClaudeInboxTransport('launch');
    const write = vi.spyOn(transport, 'write').mockResolvedValue('unknown');
    const terminal = vi.fn(async () => 'terminal');
    const receipt = vi.fn(async (result: string) => result);
    expect(await submitCliInput(transport, 'terminal-control', '/status', () => true, terminal, receipt)).toBe('terminal');
    expect(write).not.toHaveBeenCalled();
    expect(await submitCliInput(transport, 'prompt', 'hello', () => true, terminal, receipt)).toBe('unknown');
    expect(terminal).toHaveBeenCalledTimes(1);
    write.mockResolvedValue('untouched');
    expect(await submitCliInput(transport, 'prompt', 'hello', () => true, terminal, receipt)).toBe('terminal');
  });

  it.skipIf(process.platform === 'win32')('leaves the socket untouched when the foreground admission is revoked at connect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-in-'));
    const address = join(dir, 's');
    const received: Buffer[] = [];
    const server = createServer(socket => socket.on('data', chunk => received.push(chunk)));
    const terminal = vi.fn(async () => 'terminal');
    const receipt = vi.fn(async () => 'receipt');
    const revoked = new Error('Claude foreground changed');
    try {
      server.listen(address);
      await once(server, 'listening');
      const transport = createClaudeInboxTransport('launch');
      transport.register({ nonce: 'launch', nativeSessionId: id, address });
      await expect(submitCliInput(transport, 'prompt', 'fixture', () => true, terminal, receipt, () => {
        throw revoked;
      })).rejects.toBe(revoked);
      expect(terminal).not.toHaveBeenCalled();
      expect(receipt).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
    expect(received).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('writes a single addressed JSON frame with an image path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-in-'));
    const address = join(dir, 's');
    const received: Buffer[] = [];
    let drain!: () => void;
    const drained = new Promise<void>(resolve => { drain = resolve; });
    const server = createServer(socket => {
      socket.on('data', chunk => {
        expect(onWriteAttempt).toHaveBeenCalledOnce();
        received.push(chunk);
      });
      socket.on('end', drain);
    });
    const onWriteAttempt = vi.fn();
    try {
      server.listen(address);
      await once(server, 'listening');
      const transport = createClaudeInboxTransport('launch');
      transport.register({ nonce: 'stale', nativeSessionId: id, address });
      expect(await transport.write('ignored', () => true, onWriteAttempt)).toBe('untouched');
      expect(onWriteAttempt).not.toHaveBeenCalled();
      transport.register({ nonce: 'launch', nativeSessionId: id, address });
      const prompt = '照片\n<image path="/fixture/photo.png" />';
      expect(await transport.write(prompt, () => true, onWriteAttempt)).toBe('written');
      await drained;
      expect(Buffer.concat(received).toString()).toBe(JSON.stringify({
        type: 'user', message: { role: 'user', content: prompt }, session_id: id,
      }) + '\n');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
