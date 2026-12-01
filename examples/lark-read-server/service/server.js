/**
 * A plugin that answers the host's Feishu reads in Feishu's own shape, from
 * memory. It learns messages from `im.message.receive_v1` events and from the
 * host's own sends (`host.lark.exchange_v1`), and answers:
 *
 * - `GET …/open-apis/im/v1/messages/{message_id}` from memory when it has the
 *   message, else through the host (`GET <X-Botmux-Host>/api/plugins/lark/v1/…`).
 * - `GET …/open-apis/im/v1/messages` (a chat list) from memory only when it
 *   holds every trigger message the host sent (`X-Botmux-Seen`) and no gap
 *   was reported for the chat; else through the host.
 *
 * It is a teaching aid and a test fixture, not a cache: no persistence, no
 * time windows, no coverage beyond "every message since the service started".
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE = '/botmux/lark/v1';

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req, limit = 128 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error('body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Feishu's REST shape of a message from a receive event. */
function fromEvent(data) {
  return {
    message_id: data.messageId, chat_id: undefined, msg_type: data.type, create_time: String(data.createdAt ?? 0),
    update_time: String(data.updatedAt ?? data.createdAt ?? 0), deleted: false, updated: false,
    body: { content: data.content ?? '' }, ...(data.parentId ? { parent_id: data.parentId } : {}),
    ...(data.rootId ? { root_id: data.rootId } : {}),
  };
}

export function createLarkReadServer({ token, appId, fetchImpl = fetch }) {
  if (!token) throw new Error('A service token is required');
  const expected = Buffer.from(`Bearer ${token}`);
  /** message_id → Feishu-shaped message */
  const messages = new Map();
  /** chats with a reported gap: never answered locally again */
  const gapped = new Set();
  let host;
  const authorized = req => {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };

  const readThroughHost = async (path, search, req) => {
    const base = req.headers['x-botmux-host'] ?? host;
    if (!base) return { status: 502, headers: { 'x-mirror-upstream': 'host-unreachable' }, body: { code: -1, msg: 'no host' } };
    let response;
    try {
      response = await fetchImpl(`${base}/api/plugins/lark/v1${path}${search}`, {
        headers: {
          authorization: `Bearer ${token}`, 'x-botmux-plugin': 'lark-read-server-example', 'x-lark-app-id': req.headers['x-lark-app-id'] ?? appId,
          'x-botmux-read-reason': 'waiting',
          ...(req.headers['x-botmux-seen'] ? { 'x-botmux-seen': req.headers['x-botmux-seen'] } : {}),
        },
        signal: AbortSignal.timeout(Math.max(1, Number(req.headers['x-botmux-deadline-ms']) || 5000)),
      });
    } catch {
      return { status: 502, headers: { 'x-mirror-upstream': 'host-unreachable' }, body: { code: -1, msg: 'host unreachable' } };
    }
    if (response.status === 502 && response.headers.get('x-botmux-upstream') === 'unreachable') {
      return { status: 502, headers: { 'x-mirror-upstream': 'unreachable' }, body: { code: -1, msg: 'feishu unreachable' } };
    }
    const body = await response.json();
    for (const item of body?.data?.items ?? []) if (item?.message_id) messages.set(item.message_id, item);
    return { status: response.status, headers: { 'x-mirror-served': 'live' }, body };
  };

  const server = createServer(async (req, res) => {
    if (req.headers.origin !== undefined || !authorized(req)) { res.writeHead(401).end(); return; }
    host = req.headers['x-botmux-host'] ?? host;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/botmux/events/v1') {
      let event;
      try { event = await readJson(req); } catch { res.writeHead(400).end(); return; }
      if (event.providerType === 'im.message.receive_v1' && event.data?.messageId) {
        messages.set(event.data.messageId, { ...fromEvent(event.data), chat_id: event.scope?.id });
      } else if (event.providerType === 'host.lark.exchange_v1' && ['send', 'reply'].includes(event.data?.operation)) {
        const sent = event.data.response?.data;
        if (sent?.message_id) messages.set(sent.message_id, sent);
      } else if (event.providerType === 'host.delivery.gap_v1' && event.scope?.kind === 'chat') {
        gapped.add(event.scope.id);
      }
      json(res, 200, { schemaVersion: 1, acceptedEventId: event.id });
      return;
    }
    if (req.method !== 'GET' || !url.pathname.startsWith(`${BASE}/open-apis/`)) { res.writeHead(404).end(); return; }
    const path = url.pathname.slice(BASE.length);
    const one = /^\/open-apis\/im\/v1\/messages\/(om_[A-Za-z0-9_-]+)$/.exec(path);
    if (one) {
      const message = messages.get(one[1]);
      if (message) { json(res, 200, { code: 0, msg: 'success', data: { items: [message] } }, { 'x-mirror-served': 'local' }); return; }
    } else if (path === '/open-apis/im/v1/messages' && url.searchParams.get('container_id_type') === 'chat'
      && !url.searchParams.get('page_token') && !url.searchParams.get('start_time') && !url.searchParams.get('end_time')) {
      const chat = url.searchParams.get('container_id');
      const seen = String(req.headers['x-botmux-seen'] ?? '').split(',').filter(Boolean);
      // A trigger message it does not have may be in this chat: a miss. One it
      // has in another chat says nothing about this one.
      const known = seen.every(id => messages.has(id));
      if (known && !gapped.has(chat)) {
        const asc = url.searchParams.get('sort_type') === 'ByCreateTimeAsc';
        const size = Math.min(50, Number(url.searchParams.get('page_size')) || 20);
        const items = [...messages.values()].filter(item => item.chat_id === chat)
          .sort((a, b) => (Number(a.create_time) - Number(b.create_time)) * (asc ? 1 : -1)).slice(0, size);
        json(res, 200, { code: 0, msg: 'success', data: { has_more: false, items } }, { 'x-mirror-served': 'local' });
        return;
      }
    }
    const answer = await readThroughHost(path, url.search, req);
    json(res, answer.status, answer.body, answer.headers);
  });
  return Object.assign(server, { messages, gapped });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const server = createLarkReadServer({
    token: process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN,
    appId: process.env.BOTMUX_LARK_APP_ID ?? '',
  });
  server.listen(Number(process.env.PORT), '127.0.0.1');
}
