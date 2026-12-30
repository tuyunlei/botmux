import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { withFileLock } from '../utils/file-lock.js';
import { sentReply } from './session-turns.js';

// CLI writes and daemon callbacks run in different processes. Never hold a
// SQLite transaction while waiting for the provider.
export function withReplyWrite<T>(dir: string, appId: string, messageId: string, run: () => Promise<T>) {
  const folder = join(dir, 'session-turns');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(JSON.stringify([appId, messageId])).digest('hex');
  return withFileLock(join(folder, key), run, { maxWaitMs: 15000 });
}

export function withFeedbackWrite<T>(dir: string, appId: string, messageId: string, run: (edited: boolean) => Promise<T>) {
  return withReplyWrite(dir, appId, messageId, async () => {
    const reply = sentReply(dir, appId, messageId);
    if (reply?.recalled) throw new Error('feedback_refresh_target_missing');
    return run(!!reply?.edited);
  });
}
