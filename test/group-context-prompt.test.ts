import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setGroupContextSettings } from '../src/services/group-context-settings-store.js';
import { readPreparedGroupContext, writePreparedGroupContext, getDeliveredGroupContextSeqs, readGroupContextDeliveryBinding } from '../src/services/group-context-delivery-store.js';
import { commitGroupContextDispatchIntoPayload, groupContextEpoch, groupContextForPrompt } from '../src/services/group-context-prompt.js';

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'group-context-prompt-')); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });
const input = { appId: 'cli_a', chatId: 'oc_room', turnId: 'om_now', sessionId: 'sess', epoch: 'native:one' };

describe('group background input lookup', () => {
  it('keeps disabled, no-injection, and non-IM inputs empty', async () => {
    expect(groupContextForPrompt(input, dataDir)).toBeUndefined();
    await setGroupContextSettings('cli_a', 'oc_room', { enabled: true }, dataDir);
    expect(groupContextForPrompt({ ...input, promptInjection: 'none' }, dataDir)).toBeUndefined();
    expect(groupContextForPrompt({ ...input, chatId: 'http_async_1' }, dataDir)).toBeUndefined();
    expect(groupContextForPrompt({ ...input, turnId: undefined }, dataDir)).toBeUndefined();
  });

  it('binds frozen context without claiming the model received it', async () => {
    await setGroupContextSettings('cli_a', 'oc_room', { enabled: true }, dataDir);
    writePreparedGroupContext({ ...input, progress: { scope: 'main', base: null, time: Date.now(), generation: '', advance: false }, createdAt: Date.now(), body: '<shared_group_context>source</shared_group_context>', includedSeqs: [], throughSeq: 0, incomplete: true }, dataDir);
    const result = groupContextForPrompt(input, dataDir);
    expect(result?.body).toContain('source');
    expect(readGroupContextDeliveryBinding('cli_a', 'oc_room', 'om_now', dataDir)).toEqual(input);
    expect(getDeliveredGroupContextSeqs('cli_a', 'oc_room', 'sess', 'native:one', dataDir)).toEqual([]);
  });

  it('never borrows another app’s prepared messages and reports the gap', async () => {
    await setGroupContextSettings('cli_a', 'oc_room', { enabled: true }, dataDir);
    await setGroupContextSettings('cli_b', 'oc_room', { enabled: true }, dataDir);
    writePreparedGroupContext({ ...input, progress: { scope: 'main', base: null, time: Date.now(), generation: '', advance: false }, createdAt: Date.now(), body: 'APP A PRIVATE OBSERVATION', includedSeqs: [], throughSeq: 0, incomplete: false }, dataDir);
    const result = groupContextForPrompt({ ...input, appId: 'cli_b' }, dataDir);
    expect(result?.body).not.toContain('APP A PRIVATE OBSERVATION');
    expect(result?.incomplete).toBe(true);
  });


  it('renders old frozen metadata at dispatch and leaves the stored replay intact', async () => {
    await setGroupContextSettings('cli_a', 'oc_room', { enabled: true }, dataDir);
    const epoch = '1796734231098';
    const body = '<shared_group_context>\n<message seq="4" create_time="' + epoch
      + '"><quote>Reference number ' + epoch + '</quote></message>\n</shared_group_context>';
    writePreparedGroupContext({ ...input, progress: { scope: 'main', base: null, time: Date.now(), generation: '', advance: false }, createdAt: Date.now(), body, includedSeqs: [4], throughSeq: 4, incomplete: false }, dataDir);
    expect(groupContextForPrompt(input, dataDir)?.body).toMatch(/create_time="\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d[+-]\d\d:\d\d"/);
    const payload = { content: body };
    expect(commitGroupContextDispatchIntoPayload(payload, input, dataDir)?.dispatched.includedSeqs).toEqual([4]);
    expect(payload.content).not.toContain('create_time="' + epoch + '"');
    expect(payload.content).toContain('Reference number ' + epoch);
    expect(readPreparedGroupContext(input.appId, input.chatId, input.turnId, dataDir, input.epoch)?.body).toBe(body);
  });

  it('fresh native context does not inherit another native conversation’s coverage', () => {
    expect(groupContextEpoch('session', 'native_a', 'claude-code', 'turn_a'))
      .not.toBe(groupContextEpoch('session', 'native_b', 'claude-code', 'turn_a'));
    expect(groupContextEpoch('session', undefined, 'opencode', 'turn_a'))
      .not.toBe(groupContextEpoch('session', undefined, 'opencode', 'turn_b'));
  });
});
