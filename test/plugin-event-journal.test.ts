import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { observeChats } from './helpers/plugin-grant.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import { createEventObserverRuntime } from '../src/core/plugins/events/runtime.js';
import { feishuEvent } from '../src/core/plugins/events/feishu.js';
import { postPluginEvent } from '../src/core/plugins/events/service.js';
import { sweep } from './helpers/plugin-events.js';

const appId = 'cli_fixture';
const pluginId = 'event-observer-example';
const chatId = 'oc_fixture_chat';
const messageType = 'im.message.receive_v1';
const reactionType = 'im.message.reaction.created_v1';

const message = {
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_fixture_sender' } },
  message: { message_id: 'om_fixture', chat_id: chatId, content: '{"text":"fixture"}', message_type: 'text' },
};
const reaction = {
  message_id: 'om_fixture', user_id: { open_id: 'ou_fixture_sender' },
  operator_type: 'user', reaction_type: { emoji_type: 'OK' },
};

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function tempDir() {
  const path = mkdtempSync(join(tmpdir(), 'botmux-plugin-events-'));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

describe('observer journal and ACK', () => {
  const types = new Set([messageType, reactionType]);
  const observer: EventObserver = { pluginId, types, grant: observeChats([...types], [chatId], ['raw']) };

  it('follows the configured retry policy', async () => {
    const db = join(tempDir(), 'events.sqlite');
    let now = Date.now();
    const attempts: string[] = [];
    const report = vi.fn();
    const runtime = createEventObserverRuntime({
      appId, openJournal: () => new EventJournal(db, { maxAttempts: 2, retryBaseMs: 60_000 }), observers: () => [observer],
      deliver: async (_plugin, event) => { attempts.push(event.kind); throw new Error('event_ack_mismatch'); },
      report, now: () => now,
    });
    cleanup.push(runtime.close);
    runtime.tap(messageType, message);
    await sweep(runtime);
    now += 59_000;
    await sweep(runtime);
    expect(attempts).toHaveLength(1);
    now += 1000;
    await sweep(runtime);
    expect(attempts).toHaveLength(2);
    expect(report).toHaveBeenCalledWith(expect.stringContaining('quarantined=true'));
  });

  it('retries an exact lane head across reopen, quarantines it and advances to the next event', async () => {
    const db = join(tempDir(), 'events.sqlite');
    let now = Date.now();
    const attempts: string[] = [];
    const report = vi.fn();
    const deliver = async (_plugin: string, event: ReturnType<EventJournal['heads']>[number]['event']) => {
      attempts.push(event.kind);
      if (event.kind === 'message.received') throw new Error('event_ack_mismatch');
    };
    const build = () => createEventObserverRuntime({
      appId, openJournal: () => new EventJournal(db), observers: () => [observer],
      deliver, report, now: () => now,
    });
    let runtime = build();
    runtime.tap(messageType, message);
    runtime.tap(reactionType, { ...reaction, event_id: 'r1' });
    await sweep(runtime);
    await sweep(runtime);
    expect(attempts).toEqual(['message.received']);
    await runtime.close();
    runtime = build();
    cleanup.push(runtime.close);
    for (const delay of [1000, 2000, 4000]) {
      now += delay;
      await sweep(runtime);
    }
    expect(attempts).toEqual(Array(4).fill('message.received'));
    now += 8000;
    await sweep(runtime);
    expect(report).toHaveBeenCalledWith(expect.stringContaining('quarantined=true'));
    // The lane goes on at once, and only once.
    expect(attempts).toEqual([...Array(5).fill('message.received'), 'reaction.created']);
    await sweep(runtime);
    expect(attempts.slice(5)).toEqual(['reaction.created']);
  });

  it('rechecks revocation and raw grants before delivery, and reports append failure', async () => {
    let current = [observer];
    const deliver = vi.fn<typeof import('../src/core/plugins/events/service.js').deliverPluginEvent>(async () => {});
    const report = vi.fn();
    const runtime = createEventObserverRuntime({
      appId, openJournal: () => new EventJournal(':memory:'), observers: () => current,
      deliver, report,
    });
    cleanup.push(runtime.close);
    runtime.tap(messageType, { ...message, header: { token: 'fixture-verification' } });
    current = [{ ...observer, grant: observeChats([...types], [chatId]) }];
    await sweep(runtime);
    expect(deliver.mock.calls[0]?.[1]).not.toHaveProperty('raw');
    runtime.tap(reactionType, { ...reaction, event_id: 'r1' });
    current = [];
    await sweep(runtime);
    expect(deliver).toHaveBeenCalledOnce();

    const failed = createEventObserverRuntime({
      appId, openJournal() { throw new Error('disk unavailable'); }, observers: () => [observer],
      deliver, report,
    });
    cleanup.push(failed.close);
    expect(() => failed.tap(messageType, message)).not.toThrow();
    expect(report).toHaveBeenCalledWith(expect.stringContaining('coverage_gap reason=append_failed'));
  });

  it('redacts verification fields, shares live/history identity and rejects wrong ACK IDs', async () => {
    const pushed = feishuEvent(appId, messageType, {
      header: { tenant_key: 'fixture-tenant', token: 'x' }, event: { ...message, app_secret: 'x', headers: { authorization: 'x' } },
    }, 100, { raw: true })!;
    const polled = feishuEvent(appId, messageType, message, 101, { provenance: 'polled' })!;
    expect(pushed.id).toBe(polled.id);
    expect(pushed.partition).toBe(polled.partition);
    expect(pushed.raw).toEqual(message);
    const server = createServer((_, res) => res.end(JSON.stringify({ schemaVersion: 1, acceptedEventId: 'wrong' })));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
    await expect(postPluginEvent(addr.port, 'fixture', { ...pushed, seq: 1 }, new AbortController().signal))
      .rejects.toThrow('event_ack_mismatch');
  });

  it('keeps replicated meeting activity out of a single-meeting grant', () => {
    const event = feishuEvent(appId, 'vc.bot.meeting_activity_v1', {
      meeting_activity_items: [{ meeting: { id: 'meeting-a' } }, { meeting: { id: 'meeting-b' } }],
    }, Date.now(), { raw: true });
    expect(event?.scope).toEqual({ kind: 'unresolved' });
  });

  it('attributes reaction changes to the body app without mistaking the receiver for the actor', () => {
    const header = { app_id: appId };
    const body = { message_id: 'om_fixture', chat_id: chatId, operator_type: 'app',
      app_id: 'cli_fixture_peer', reaction_type: { emoji_type: 'OK' }, action_time: '1795570000000' };
    const created = feishuEvent(appId, reactionType, { header, event: body }, Date.now());
    const deleted = feishuEvent(appId, 'im.message.reaction.deleted_v1', { header, event: body }, Date.now());
    expect(created).toMatchObject({ actor: { kind: 'app', appId: 'cli_fixture_peer' }, data: { sparse: false } });
    expect(deleted?.actor).toEqual(created?.actor);
    expect(deleted?.id).not.toEqual(created?.id);
    const flattened = feishuEvent(appId, reactionType, { ...body, app_id: appId }, Date.now());
    expect(flattened?.actor).toBeUndefined();
    expect(flattened?.data).toMatchObject({ sparse: true });
    expect(feishuEvent(appId, reactionType, { header: { app_id: 'cli_other' }, event: body }, Date.now())).toBeUndefined();
  });

  it('never projects the flattened SDK verification token as a document ID', () => {
    const event = feishuEvent(appId, 'drive.notice.comment_add_v1', {
      token: 'fixture-verification',
      notice_meta: '{"obj_token":"fixture-document"}',
    }, Date.now(), { raw: true });
    expect(event?.scope).toEqual({ kind: 'document', id: 'fixture-document' });
    expect(JSON.stringify(event)).not.toContain('fixture-verification');
  });

  it('reports a gap when retention overtakes an unacknowledged lane', async () => {
    let now = Date.now();
    const report = vi.fn();
    const deliver = vi.fn(async () => {});
    const runtime = createEventObserverRuntime({
      appId, openJournal: () => new EventJournal(':memory:'), observers: () => [observer],
      report, deliver, now: () => now,
    });
    cleanup.push(runtime.close);
    runtime.tap(messageType, message);
    now += 8 * 24 * 60 * 60 * 1000;
    await sweep(runtime);
    expect(report).toHaveBeenCalledWith(expect.stringContaining('coverage_gap reason=retention total=1'));
    expect(deliver).not.toHaveBeenCalled();
  });
});

it('retains the full canonical event window when reactions have early observation rows', () => {
  const journal = new EventJournal(':memory:');
  const timestamps = 1795555000000;
  const event = (index: number) => {
    const data = { ...reaction, action_time: timestamps + index };
    return feishuEvent(appId, reactionType, data, timestamps + index, {
      stableId: `reaction-${index}`, locateMessage: () => ({ chatId }),
    })!;
  };
  try {
    for (let index = 0; index < 2048; index++) {
      const item = event(index);
      expect(journal.appendReactionObservation({ ...item, reactionRefreshRecipients: ['wake'] }, ['early'])).toBe(0);
      expect(journal.finishReactionRefresh(item, ['wake'])).toBe(0);
    }
    const oldest = event(0);
    expect(journal.reactionObservation(oldest.id)?.id).toBe(oldest.id);
    const next = event(2048);
    expect(journal.appendReactionObservation({ ...next, reactionRefreshRecipients: ['wake'] }, ['early'])).toBe(0);
    expect(journal.finishReactionRefresh(next, ['wake'])).toBe(2);
    expect(journal.reactionObservation(oldest.id)).toBeUndefined();
    expect(journal.reactionObservation(event(1).id)).toBeDefined();
  } finally {
    journal.close();
  }
});
