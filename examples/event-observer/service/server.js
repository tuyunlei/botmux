import { timingSafeEqual, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function createObserverServer(token, commit) {
  if (!token) throw new Error('An observer service token is required');
  const expected = Buffer.from(`Bearer ${token}`);
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/botmux/events/v1') {
      res.writeHead(404).end();
      return;
    }
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(401).end();
      return;
    }
    let event;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 128 * 1024) throw new Error('body too large');
        chunks.push(chunk);
      }
      event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (event?.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(event.id)
        || !['im.message.receive_v1', 'im.message.reaction.created_v1'].includes(event.providerType)) {
        throw new Error('invalid event');
      }
    } catch {
      res.writeHead(400).end();
      return;
    }
    try {
      await commit({ id: event.id, kind: event.kind });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ schemaVersion: 1, acceptedEventId: event.id }));
    } catch {
      res.writeHead(503).end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = resolve(process.env.BOTMUX_PLUGIN_HOME, 'observations');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const server = createObserverServer(process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN, async record => {
    const draft = resolve(dir, randomUUID());
    try {
      await writeFile(draft, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
      await rename(draft, resolve(dir, `${record.id}.json`));
    } finally {
      await rm(draft, { force: true });
    }
  });
  server.listen(Number(process.env.PORT), '127.0.0.1');
}
