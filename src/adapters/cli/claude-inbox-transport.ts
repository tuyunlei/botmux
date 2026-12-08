import { lstatSync } from 'node:fs';
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';
import type { InputTransport, InputTransportRegistration } from './input-transport.js';

function socketIdentity(path: string): string | undefined {
  if (!isAbsolute(path) || path.includes('\0')) return undefined;
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSocket() && stat.uid === BigInt(process.getuid!())) {
      return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    }
  } catch { /* missing or inaccessible endpoint */ }
  return undefined;
}

export function createClaudeInboxTransport(nonce: string): InputTransport {
  let endpoint: (InputTransportRegistration & { identity: string }) | undefined;
  return {
    launch: { id: 'inbox', nonce, settings: { crossSessionInbound: 'accept' } },
    supports: kind => kind === 'prompt',
    register(candidate, expectedIdentity) {
      if (candidate.nonce !== nonce) return undefined;
      if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(candidate.nativeSessionId)) return;
      const identity = socketIdentity(candidate.address);
      if (!identity || (expectedIdentity && identity !== expectedIdentity)) return undefined;
      endpoint = { ...candidate, identity };
      return identity;
    },
    async write(prompt, isCurrent, onWriteAttempt, submitAtBoundary) {
      const target = endpoint;
      if (!target || !isCurrent() || socketIdentity(target.address) !== target.identity) return 'untouched';
      const frame = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: prompt },
        session_id: target.nativeSessionId,
      }) + '\n';
      return new Promise((resolve, reject) => {
        const socket = createConnection(target.address);
        let attempted = false;
        const finish = (result: 'written' | 'unknown' | 'untouched') => {
          socket.destroy();
          resolve(result);
        };
        const interrupted = () => finish(attempted ? 'unknown' : 'untouched');
        socket.setTimeout(3000, interrupted);
        socket.once('error', interrupted);
        socket.once('close', interrupted);
        socket.once('connect', () => {
          if (!isCurrent() || endpoint !== target || socketIdentity(target.address) !== target.identity) {
            finish('untouched');
            return;
          }
          try {
            onWriteAttempt?.();
            const write = () => {
              attempted = true;
              socket.end(frame, () => finish('written'));
            };
            if (submitAtBoundary) submitAtBoundary(write);
            else write();
          } catch (error) {
            socket.destroy();
            reject(error);
            return;
          }
        });
      });
    },
  };
}
