import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { __setLoopbackTransportForTests } from '../../src/core/loopback-fetch.js';
import {
  MANAGED_ORIGIN_PROOF_DOMAIN,
  writeManagedOriginAttestationProof,
} from '../../src/core/managed-origin-attestation.js';
import { findExecutableLinkRefs } from '../../src/services/link-ref-resolver.js';
import { enforceFinalLinkIntegrity } from '../../src/services/final-link-integrity.js';

// Opt-in file policies exercise the CLI's pre-read limit and the second limit
// after a file grows. Other fixture callers retain the actual fs behavior.
const forbiddenDiffRead = process.env.BOTMUX_TEST_FORBID_DIFF_READ;
if (forbiddenDiffRead) {
  const originalRead = fs.readFileSync.bind(fs);
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    if (String(path) === forbiddenDiffRead) throw new Error('large diff must not be read in full');
    return originalRead(path, options as never);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
}
const growingDiff = process.env.BOTMUX_TEST_GROW_DIFF_AFTER_STAT;
if (growingDiff || forbiddenDiffRead) {
  const watched = new Map<number, number>();
  const originalOpen = fs.openSync.bind(fs);
  const originalFstat = fs.fstatSync.bind(fs);
  const originalRead = fs.readSync.bind(fs);
  const originalClose = fs.closeSync.bind(fs);
  let grown = false;
  fs.openSync = ((...args: any[]) => {
    const fd = (originalOpen as (...args: any[]) => number)(...args);
    if (String(args[0]) === growingDiff || String(args[0]) === forbiddenDiffRead) watched.set(fd, 0);
    return fd;
  }) as typeof fs.openSync;
  fs.fstatSync = ((...args: any[]) => {
    const stat = (originalFstat as (...args: any[]) => fs.Stats)(...args);
    if (watched.has(args[0]) && growingDiff && !grown) {
      grown = true;
      fs.writeFileSync(growingDiff, '--- a/spec.md\n+++ b/spec.md\n@@ -0,0 +1 @@\n+' + 'x'.repeat(3 * 1024 * 1024) + '\n');
    }
    return stat;
  }) as typeof fs.fstatSync;
  fs.readSync = ((...args: any[]) => {
    const alreadyRead = watched.get(args[0]);
    if (alreadyRead !== undefined && args[3] > 2 * 1024 * 1024 + 1 - alreadyRead) {
      throw new Error('diff prefix read exceeded its byte budget');
    }
    const bytes = (originalRead as (...args: any[]) => number)(...args);
    if (alreadyRead !== undefined) watched.set(args[0], alreadyRead + bytes);
    return bytes;
  }) as typeof fs.readSync;
  fs.closeSync = ((fd: number) => { watched.delete(fd); return originalClose(fd); }) as typeof fs.closeSync;
  syncBuiltinESMExports();
}
if ((globalThis as { Bun?: unknown }).Bun && (forbiddenDiffRead || growingDiff)) {
  // Bun does not synchronize named fs imports with syncBuiltinESMExports.
  // Register the same opt-in fs surface using its actual module-mock API.
  const bunTestModule = 'bun:test';
  const { mock } = await import(bunTestModule);
  const mockedFs = { ...fs, default: fs };
  mock.module('node:fs', () => mockedFs);
}

// The >MAX_STRING_LENGTH regression uses a sparse attachment to prove the CLI
// never decodes it as UTF-8. Keep the later upload path lightweight: production
// uploadFile still asks fs for bytes, but this fixture only needs to exercise
// routing and captures the resulting file message rather than uploading 512MiB.
const stubbedLargeUpload = process.env.BOTMUX_TEST_STUB_LARGE_FILE_UPLOAD;
if (stubbedLargeUpload) {
  const originalReadFileSync = fs.readFileSync.bind(fs);
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    if (String(path) === stubbedLargeUpload && options === undefined) {
      return Buffer.from('fixture-upload');
    }
    return originalReadFileSync(path, options as never);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
}

const finalCrash = process.env.BOTMUX_TEST_FINAL_CRASH;
if (finalCrash) {
  const { TurnSendLedger } = await import('../../src/services/turn-send-ledger.js');
  const execute = TurnSendLedger.prototype.execute;
  TurnSendLedger.prototype.execute = async function (key, kind, content, dispatch, options) {
    if (kind !== 'final') return execute.call(this, key, kind, content, dispatch, options);
    const result = await execute.call(this, key, kind, content, async uuid => {
      const messageId = await dispatch(uuid);
      if (finalCrash === 'before-ledger') process.exit(86);
      return messageId;
    }, options);
    if (finalCrash === 'after-ledger') process.exit(87);
    return result;
  };
}

const topicLookups = new Map<string, number>();
let providerMessageSequence = 0;
let providerFileUploadSequence = 0;
let providerPatchSequence = 0;

(defaultHttpInstance as any).defaults.adapter = async (config: any) => {
  const url = new URL(config.url, 'https://open.feishu.cn');
  const method = String(config.method).toUpperCase();
  if (process.env.BOTMUX_TEST_CAPTURE_HTTP === '1') {
    const type = url.pathname.includes('/auth/') ? 'auth'
      : url.pathname.includes('/im/v1/files') ? 'file'
        : url.pathname.includes('/im/v1/images') ? 'image'
          : url.pathname.includes('/im/v1/messages') ? 'message'
            : url.pathname.includes('/cardkit/') ? 'card'
              : 'other';
    console.log('CAPTURE_HTTP=' + JSON.stringify({ method, path: url.pathname, type }));
  }
  let data;
  if (url.pathname.includes('/auth/')) {
    data = { code: 0, tenant_access_token: 'test-token', expire: 7200 };
  } else if (url.pathname.includes('/im/v1/files')) {
    providerFileUploadSequence += 1;
    const failedSequence = Number(process.env.BOTMUX_TEST_FAIL_FILE_UPLOAD_SEQUENCE);
    data = process.env.BOTMUX_TEST_FAIL_FILE_UPLOAD === '1'
      || (Number.isSafeInteger(failedSequence) && failedSequence > 0 && providerFileUploadSequence === failedSequence)
      ? { code: 99991400, msg: 'upload rejected by test' }
      : { code: 0, data: { file_key: 'file_test_upload' } };
  } else if (url.pathname.includes('/im/v1/images') && process.env.BOTMUX_TEST_ALLOW_IMAGE_UPLOAD === '1') {
    // `<appId>:<sessionId>:<status>`: another process flips that session row
    // while this send is still awaiting its image upload.
    const flip = process.env.BOTMUX_TEST_IMAGE_UPLOAD_SESSION_STATUS?.split(':');
    if (flip?.length === 3) {
      const { mutatePersistedSessionRow } = await import('../helpers/session-store-disk.js');
      mutatePersistedSessionRow(process.env.SESSION_DATA_DIR!, flip[0]!, flip[1]!, row => { row.status = flip[2]; });
    }
    data = { code: 0, data: { image_key: 'img_test_upload' } };
  } else if (url.pathname.includes('/im/v1/messages') && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
    const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
    // BOTMUX_TEST_UUID_STORE: a file standing in for Feishu's uuid
    // deduplication across processes (uuid → message_id). A repeated uuid
    // returns the first message and posts nothing.
    const uuid = method === 'POST' ? body?.uuid ?? url.searchParams.get('uuid') ?? undefined : undefined;
    const uuidStore = process.env.BOTMUX_TEST_UUID_STORE;
    const seen: Record<string, string> = uuidStore && fs.existsSync(uuidStore)
      ? JSON.parse(fs.readFileSync(uuidStore, 'utf8')) : {};
    const quoteParent = url.pathname.endsWith('/reply') ? url.pathname.split('/').at(-2) : undefined;
    const placement = quoteParent && process.env.BOTMUX_TEST_MESSAGE_PLACEMENTS
      ? JSON.parse(process.env.BOTMUX_TEST_MESSAGE_PLACEMENTS)[quoteParent] : undefined;
    if (uuid && seen[uuid]) {
      console.log('CAPTURE_DEDUPED=' + JSON.stringify({ uuid, messageId: seen[uuid] }));
      return { data: { code: 0, data: { message_id: seen[uuid], ...placement } }, status: 200, statusText: 'OK', headers: {}, config };
    }
    // BOTMUX_TEST_MESSAGE_FAULTS: a file holding a JSON list, one entry taken
    // per message POST: "reset" fails before Feishu accepts the message,
    // "landed-reset" accepts it and then loses the response, "ok" passes.
    const faultsPath = process.env.BOTMUX_TEST_MESSAGE_FAULTS;
    let fault: string | undefined;
    if (faultsPath && method === 'POST') {
      const faults = JSON.parse(fs.readFileSync(faultsPath, 'utf8')) as string[];
      fault = faults.shift();
      fs.writeFileSync(faultsPath, JSON.stringify(faults));
    }
    const connectionReset = () => Object.assign(new Error('read ECONNRESET'), {
      isAxiosError: true, name: 'AxiosError', code: 'ECONNRESET', config,
    });
    if (fault === 'reset') {
      console.log('CAPTURE_FAULT=' + JSON.stringify({ fault, uuid }));
      throw connectionReset();
    }
    console.log('CAPTURE_REPLY=' + JSON.stringify({ method, path: url.pathname, body }));
    if (method === 'PATCH' && process.env.BOTMUX_TEST_DROP_FIRST_PATCH === '1' && ++providerPatchSequence === 1) {
      // The captured body stands for a provider-side commit whose ACK was lost.
      throw Object.assign(new Error('socket hang up after the card commit'), { isAxiosError: true, name: 'AxiosError' });
    }
    const diagramFault = method === 'POST' && process.env.BOTMUX_TEST_DIAGRAM_FAULT;
    const limited = String(body.content).includes('bm_mermaid_');
    if (diagramFault === 'lose-first' || (diagramFault === 'lose-fallback' && !limited)) {
      throw Object.assign(new Error('lost diagram receipt'), { isAxiosError: true, name: 'AxiosError' });
    }
    const refusedPatch = method === 'PATCH' && Number(process.env.BOTMUX_TEST_REFUSE_PATCH_CODE);
    const oversize = process.env.BOTMUX_TEST_CARD_SIZE_LIMIT === '1' && body.msg_type === 'interactive'
      && Buffer.byteLength(String(body.content)) > 30_000;
    if (diagramFault && limited) data = { code: 230099, msg: 'ErrCode: 10002; img mode is not supported' };
    else if (refusedPatch) {
      data = { code: refusedPatch, msg: 'patch refused by test' };
    } else if (oversize) {
      data = { code: 230025, msg: 'message content too long' };
    } else {
      const messageId = uuidStore && uuid ? `om_u_${uuid.slice(-16)}`
        : process.env.BOTMUX_TEST_DISTINCT_MESSAGE_IDS === '1'
          ? `om_sent_${++providerMessageSequence}` : 'om_separate_message';
      if (uuid && uuidStore) fs.writeFileSync(uuidStore, JSON.stringify({ ...seen, [uuid]: messageId }));
      if (fault === 'landed-reset') {
        console.log('CAPTURE_FAULT=' + JSON.stringify({ fault, uuid }));
        throw connectionReset();
      }
      data = { code: 0, data: { message_id: messageId, ...placement,
        ...(process.env.BOTMUX_TEST_ECHO_SEND ? { chat_id: 'oc_test', body: { content: body.content } } : {}) } };
    }
  } else if (url.pathname.includes('/cardkit/') && process.env.BOTMUX_TEST_CARD_COMMAND === '1') {
    const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
    console.log('CAPTURE_CARD=' + JSON.stringify({ method, path: url.pathname, body }));
    data = method === 'POST' && body?.message_id
      ? { code: 0, data: { card_id: `card_${body.message_id}` } }
      : { code: 0, data: {} };
  } else if (url.pathname.includes('/im/v1/messages/') && method === 'DELETE'
    && process.env.BOTMUX_TEST_CARD_COMMAND === '1') {
    data = { code: 0, data: {} };
  } else if (url.pathname.includes('/im/v1/messages/') && method === 'GET'
    && process.env.BOTMUX_TEST_CARD_COMMAND === '1') {
    const messageId = url.pathname.split('/').at(-1)!;
    data = { code: 0, data: { items: [{ message_id: messageId, chat_id: 'oc_card', root_id: 'om_root',
      msg_type: 'interactive', deleted: false, sender: { sender_type: 'app', id: process.env.BOTMUX_LARK_APP_ID }, body: { content: '{}' } }] } };
  } else if (url.pathname.includes('/cardkit/v1/cards/') && method === 'PUT') {
    const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
    console.log('CAPTURE_REPLY=' + JSON.stringify({ method, path: url.pathname, body }));
    data = { code: 0, data: {} };
  } else if (url.pathname.includes('/im/v1/messages/') && method === 'PATCH' && process.env.BOTMUX_TEST_HOST_RECEIPTS === '1') {
    console.log('CAPTURE_REPLY=' + JSON.stringify({ method, path: url.pathname }));
    data = { code: 0, data: { update_time: '1700000000000' } };
  } else if (url.pathname.endsWith('/im/v1/messages/om_existing') && method === 'GET') {
    data = { code: 0, data: { items: [{ message_id: 'om_existing', chat_id: 'oc_test', root_id: 'om_root',
      msg_type: 'interactive', deleted: false, sender: { sender_type: 'app', id: 'cli_test' } }] } };
  } else if (url.pathname.includes('/im/v1/messages/') && process.env.BOTMUX_TEST_PATCH_CHAT_ID) {
    const chatId = process.env.BOTMUX_TEST_PATCH_CHAT_ID;
    data = { code: 0, data: { items: [{ message_id: 'om_patch', root_id: 'om_root', deleted: false, msg_type: 'interactive', sender: { sender_type: 'app', id: 'cli_test' },
      ...(chatId === '__missing__' ? {} : { chat_id: chatId }), body: { content: '{}' } }] } };
  } else if (url.pathname.includes('/im/v1/messages/') && process.env.BOTMUX_TEST_TOPIC_STATE) {
    const state = process.env.BOTMUX_TEST_TOPIC_STATE;
    data = { code: 0, data: { items: state === 'missing' ? [] : [{
      message_id: url.pathname.split('/').at(-1),
      ...(state === 'unknown' ? {} : { deleted: state === 'deleted' }),
      body: { content: '{"text":"hello"}' },
    }] } };
  } else if (url.pathname.includes('/im/v1/messages/') && process.env.BOTMUX_TEST_TOPIC_STATES) {
    const id = url.pathname.split('/').at(-1)!;
    const states = JSON.parse(process.env.BOTMUX_TEST_TOPIC_STATES);
    const count = (topicLookups.get(id) ?? 0) + 1;
    topicLookups.set(id, count);
    console.log('CAPTURE_TOPIC=' + JSON.stringify({ id, count }));
    const state = states[id] ?? 'live';
    if (state === 'error') throw new Error('topic lookup unavailable');
    if (state === 'reset') {
      throw Object.assign(new Error('read ECONNRESET'), { isAxiosError: true, name: 'AxiosError', code: 'ECONNRESET', config });
    }
    data = state === 'withdrawn-code' ? { code: 230011, msg: 'withdrawn' }
      : { code: 0, data: { items: state === 'missing' ? [] : [{ message_id: id, chat_id: 'oc_test',
        deleted: state === 'withdrawn' || (state === 'withdraw-after-preflight' && count > 1),
        body: { content: '{"text":"hello"}' } }] } };
  } else if (url.pathname === '/open-apis/im/v1/messages' && process.env.BOTMUX_TEST_HISTORY_CONTAINERS) {
    const containers = JSON.parse(process.env.BOTMUX_TEST_HISTORY_CONTAINERS);
    const params = config.params ?? Object.fromEntries(url.searchParams);
    const key = `${params.container_id_type}:${params.container_id}`;
    if (!(key in containers)) throw new Error(`Unexpected test history container: ${key}`);
    data = { code: 0, data: { items: containers[key].slice(0, Number(params.page_size)) } };
  } else if (url.pathname === '/open-apis/im/v1/messages' && process.env.BOTMUX_TEST_LIST_MESSAGES === '1') {
    // Env-gated list endpoint (message.list walks); defaults to an empty page
    // so read-only commands such as `botmux history` complete without extra
    // per-test fixture surface.
    data = { code: 0, data: { has_more: false, page_token: '', items: [] } };
  } else if (url.pathname.includes('/im/v1/messages/') && process.env.BOTMUX_TEST_MESSAGE_PLACEMENTS
    && JSON.parse(process.env.BOTMUX_TEST_MESSAGE_PLACEMENTS)[url.pathname.split('/').at(-1)!]) {
    // BOTMUX_TEST_MESSAGE_PLACEMENTS: JSON map message ID → {chat_id, thread_id?},
    // where a looked-up message lives (explicit --quote checks its chat and topic).
    const id = url.pathname.split('/').at(-1)!;
    const placement = JSON.parse(process.env.BOTMUX_TEST_MESSAGE_PLACEMENTS)[id];
    data = { code: 0, data: { items: [{ message_id: id, body: { content: '{"text":"hello"}' }, ...placement }] } };
  } else if (url.pathname.includes('/im/v1/messages/')) {
    // BOTMUX_TEST_THREAD_ID: the looked-up message now belongs to that topic.
    const threadId = process.env.BOTMUX_TEST_THREAD_ID;
    data = { code: 0, data: { items: [{ message_id: 'om_turn', body: { content: '{"text":"hello"}' },
      ...(threadId ? { thread_id: threadId } : {}) }] } };
  } else if (url.pathname.includes('/members/bots')) {
    // The synthetic chat has no live bot-membership rows; bot identity in the
    // send tests is seeded through bots-info / the app-scoped cross-ref file.
    data = { code: 0, data: { items: [] } };
  } else if (url.pathname.endsWith('/members') && url.pathname.includes('/im/v1/chats/') && process.env.BOTMUX_TEST_CHAT_MEMBERS) {
    // BOTMUX_TEST_CHAT_MEMBERS: JSON array of {member_id, name} (people only, as Feishu lists them);
    // the string "fail" makes the member list unreadable.
    console.log('CAPTURE_HTTP_MEMBERS=' + url.pathname);
    data = process.env.BOTMUX_TEST_CHAT_MEMBERS === 'fail'
      ? { code: 99991672, msg: 'no permission' }
      : { code: 0, data: { has_more: false, page_token: '', items: JSON.parse(process.env.BOTMUX_TEST_CHAT_MEMBERS) } };
  } else if (url.pathname.startsWith('/open-apis/contact/v3/users/') && process.env.BOTMUX_TEST_CONTACT_USERS) {
    // BOTMUX_TEST_CONTACT_USERS: JSON map open_id → {name, en_name, nickname}.
    const users = JSON.parse(process.env.BOTMUX_TEST_CONTACT_USERS);
    const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    data = users[id] ? { code: 0, data: { user: { open_id: id, ...users[id] } } } : { code: 41050, msg: 'no user' };
  } else if (url.pathname.includes('/im/v1/chats/')) {
    data = { code: 0, data: { chat_mode: 'group', chat_type: 'private' } };
  } else {
    throw new Error(`Unexpected test HTTP request: ${method} ${url.pathname}`);
  }
  return { data, status: 200, statusText: 'OK', headers: {}, config };
};
if (process.env.BOTMUX_TEST_DUTY_PUBLICATION_IPC === '1') {
  __setLoopbackTransportForTests(async (url, init) => {
    const target = new URL(url);
    if (!target.pathname.endsWith('/duty-publication')) throw new Error(`Unexpected duty IPC route: ${target.pathname}`);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    console.log('CAPTURE_DUTY_IPC=' + JSON.stringify({ path: target.pathname, body }));
    const session = {
      larkAppId: process.env.BOTMUX_LARK_APP_ID!, sessionId: process.env.BOTMUX_SESSION_ID!,
      cliId: 'claude-code', chatId: 'oc_test',
    } as any;
    const {
      recordAgentGuidancePublication,
      recordAgentGuidancePublicationAttempt,
    } = await import('../../src/services/private-guidance.js');
    if (body.op === 'begin') {
      const result = recordAgentGuidancePublicationAttempt(process.env.SESSION_DATA_DIR!, session, body.expectedTurnId, {
        uuid: body.uuid, textHash: body.textHash, source: 'agent',
      });
      return new Response(JSON.stringify(result.found ? { ok: true, published: result.published } : { ok: false, error: 'not_found' }), {
        status: result.found ? 200 : 404, headers: { 'content-type': 'application/json' },
      });
    }
    const recorded = recordAgentGuidancePublication(process.env.SESSION_DATA_DIR!, session, body.expectedTurnId, body.messageId, body.uuid);
    return new Response(JSON.stringify({ ok: recorded }), { status: recorded ? 200 : 404, headers: { 'content-type': 'application/json' } });
  });
}
if (process.env.BOTMUX_TEST_DURABLE_SEND === '1' || process.env.BOTMUX_TEST_LINK_REF_URL) {
  __setLoopbackTransportForTests(async (url, init) => {
    const target = new URL(url);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    if (target.pathname.endsWith('/api/session-origin/attest')
      && process.env.BOTMUX_TEST_MANAGED_ORIGIN === '1') {
      console.log('CAPTURE_ATTEST=' + JSON.stringify({ method: init.method, path: target.pathname, body }));
      writeManagedOriginAttestationProof({
        dataDir: process.env.SESSION_DATA_DIR!,
        proof: {
          domain: MANAGED_ORIGIN_PROOF_DOMAIN,
          version: 1,
          nonce: body.nonce,
          channelId: body.channelId,
          sessionId: body.sessionId,
          turnId: process.env.BOTMUX_TURN_ID!,
          ...(process.env.BOTMUX_TEST_ATTEST_LINK_REF_MODE === 'none'
            ? {}
            : { linkRefMode: 'enabled' as const }),
          requiresCodexAppLedger: false,
          issuedAtMs: Date.now(),
        },
      });
      return new Response(null, { status: 200 });
    }
    if (target.pathname.endsWith('/link-refs/resolve')) {
      console.log('CAPTURE_LINK_REF_RESOLVE=' + JSON.stringify({
        method: init.method,
        path: target.pathname,
        body,
      }));
      const exactUrl = process.env.BOTMUX_TEST_LINK_REF_URL;
      const acceptedRef = process.env.BOTMUX_TEST_LINK_REF_ID;
      const resolved = new Map(exactUrl && acceptedRef ? [[acceptedRef, exactUrl]] : []);
      const expand = (value: string): string => findExecutableLinkRefs(value).expand(resolved);
      const walk = (value: unknown): unknown => {
        if (typeof value === 'string') return expand(value);
        if (Array.isArray(value)) return value.map(walk);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, walk(entry)]));
      };
      try {
        const payload = body?.payload ?? {};
        const expanded = {
          ...(payload.text === undefined ? {} : { text: expand(payload.text) }),
          ...(payload.preparedText === undefined ? {} : { preparedText: expand(payload.preparedText) }),
          ...(payload.card === undefined ? {} : { card: walk(payload.card) }),
          ...(payload.completionProposal === undefined
            ? {}
            : { completionProposal: walk(payload.completionProposal) }),
          ...(payload.expectedLinks === undefined
            ? {}
            : { expectedLinks: payload.expectedLinks.map(expand) }),
        };
        enforceFinalLinkIntegrity({
          payload: expanded,
          responseKind: body?.responseKind,
          registeredUrls: exactUrl ? [exactUrl] : [],
        });
        return new Response(JSON.stringify({
          ok: true,
          payload: {
            ...expanded,
            refCount: 1,
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error
          ? String((error as { code: unknown }).code)
          : 'link_ref_unknown';
        return new Response(JSON.stringify({ ok: false, error: code }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    console.log('CAPTURE_DURABLE=' + JSON.stringify({
      method: init.method,
      path: target.pathname,
      body,
    }));
    return new Response(JSON.stringify({
      ok: true,
      kind: 'delivered',
      messageId: 'om_durable_message',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}
if (process.env.BOTMUX_TEST_REPLY_RENDER_SNAPSHOT) {
  __setLoopbackTransportForTests(async (url) => {
    const target = new URL(url);
    if (!target.pathname.endsWith('/reply-render-snapshot')) throw new Error(`Unexpected render test route: ${target.pathname}`);
    console.log('CAPTURE_RENDER_QUERY=' + target.search);
    return new Response(JSON.stringify({ snapshot: JSON.parse(process.env.BOTMUX_TEST_REPLY_RENDER_SNAPSHOT!) }), { status: 200 });
  });
}
if (process.env.BOTMUX_TEST_DEFERRED_TOPIC_DAEMON === '1') {
  // The real daemon claim handler behind the loopback route, with the session
  // the daemon would hold and a provider lookup that reports what this fixture
  // published (or BOTMUX_TEST_DEFERRED_ROOT_FACTS to simulate a forged root).
  const { DeferredTopicClaimRegistry, parseDeferredTopicClaimRequest } = await import('../../src/core/deferred-topic-claim.js');
  const { readDeferredTopicBinding, writeDeferredTopicBinding } = await import('../../src/core/deferred-topic-binding.js');
  const daemonDataDir = process.env.BOTMUX_TEST_DAEMON_DATA_DIR!;
  const ds = JSON.parse(process.env.BOTMUX_TEST_DEFERRED_DAEMON_SESSION!);
  const registry = new DeferredTopicClaimRegistry({
    readBinding: id => readDeferredTopicBinding(daemonDataDir, id),
    writeBinding: b => writeDeferredTopicBinding(daemonDataDir, b),
    lookupRoot: async () => JSON.parse(process.env.BOTMUX_TEST_DEFERRED_ROOT_FACTS ?? 'null')
      ?? { chatId: ds.chatId, senderAppId: ds.larkAppId, isReply: false, createdAtMs: Date.now() },
  });
  __setLoopbackTransportForTests(async (url, init) => {
    const target = new URL(url);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    console.log('CAPTURE_DAEMON=' + JSON.stringify({ method: init.method, path: target.pathname, body }));
    if (!target.pathname.endsWith('/deferred-topic')) throw new Error(`Unexpected daemon request ${target.pathname}`);
    const request = parseDeferredTopicClaimRequest(body ?? {});
    const result = request
      ? await registry.handle(ds, request)
      : { ok: false, status: 400, error: 'invalid_deferred_topic_request' };
    return new Response(JSON.stringify(result), {
      status: result.ok ? 200 : (result as { status: number }).status,
      headers: { 'content-type': 'application/json' },
    });
  });
}
if (process.env.BOTMUX_TEST_NATIVE_COT_BARRIER) {
  __setLoopbackTransportForTests(async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/api/plugin-events/host' && process.env.BOTMUX_TEST_HOST_RECEIPTS === '1') {
      const receipt = typeof init.body === 'string' ? JSON.parse(init.body) : {};
      if (receipt.op === 'delivery') console.log('CAPTURE_HOST_RECEIPT=' + JSON.stringify(receipt));
      return new Response(null, { status: 204 });
    }
    if (!path.endsWith('/reply-card-ready')) throw new Error(`Unexpected native CoT test route: ${path}`);
    console.log('CAPTURE_NATIVE_READY');
    // ready = live native thinking; ready-hidden = display failed/switched off;
    // ready-legacy = an older daemon that answers without visibility.
    const barrier = process.env.BOTMUX_TEST_NATIVE_COT_BARRIER ?? '';
    const ok = barrier.startsWith('ready');
    const body = barrier === 'ready-legacy' || !ok ? { ok } : { ok, nativeThinkingVisible: barrier === 'ready' };
    return new Response(JSON.stringify(body), { status: ok ? 200 : 409 });
  });
}
if (process.env.BOTMUX_TEST_CARD_ANSWERED) {
  __setLoopbackTransportForTests(async (url, init) => {
    const path = new URL(url).pathname;
    // Other routes stay unavailable, as with no daemon at all.
    if (!path.endsWith('/reply-card-answered')) return new Response('{}', { status: 503 });
    console.log('CAPTURE_CARD_ANSWERED=' + String(init.body));
    // The send's own record must already be on disk: a kill here loses nothing.
    console.log('CAPTURE_RECORD_WRITTEN=' + fs.existsSync(`${process.env.SESSION_DATA_DIR}/turn-sends/${process.env.BOTMUX_SESSION_ID}.jsonl`));
    if (process.env.BOTMUX_TEST_CARD_ANSWERED === 'throw') throw new Error('injected daemon failure');
    return new Response(JSON.stringify({ ok: true }), { status: process.env.BOTMUX_TEST_CARD_ANSWERED === '1' ? 200 : 404 });
  });
}
if (process.env.BOTMUX_TEST_FEEDBACK_LEASE_DAEMON) {
  // A read-isolated CLI: its Seatbelt policy denies the shared lease directory
  // (EPERM), so the send lease must come from the session's daemon. The
  // daemon side answers with BOTMUX_TEST_FEEDBACK_LEASE_DAEMON=ok|refuse.
  const originalMkdir = fs.mkdirSync.bind(fs);
  fs.mkdirSync = ((path: fs.PathLike, options?: unknown) => {
    if (String(path).endsWith('/feedback-send-leases')) {
      throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${String(path)}'`), { code: 'EPERM' });
    }
    return originalMkdir(path, options as never);
  }) as typeof fs.mkdirSync;
  syncBuiltinESMExports();
  if ((globalThis as { Bun?: unknown }).Bun) {
    const bunTestModule = 'bun:test';
    const { mock } = await import(bunTestModule);
    const mockedFs = { ...fs, default: fs };
    mock.module('node:fs', () => mockedFs);
  }
  __setLoopbackTransportForTests(async (url, init) => {
    const target = new URL(url);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    if (target.pathname.endsWith('/api/session-origin/attest')) {
      writeManagedOriginAttestationProof({
        dataDir: process.env.SESSION_DATA_DIR!,
        proof: {
          domain: MANAGED_ORIGIN_PROOF_DOMAIN, version: 1, nonce: body.nonce, channelId: body.channelId,
          sessionId: body.sessionId, turnId: process.env.BOTMUX_TURN_ID!, requiresCodexAppLedger: false, issuedAtMs: Date.now(),
        },
      });
      return new Response(null, { status: 200 });
    }
    if (!target.pathname.endsWith('/feedback-send-lease')) throw new Error(`Unexpected daemon request ${target.pathname}`);
    console.log('CAPTURE_LEASE=' + JSON.stringify({ path: target.pathname, body }));
    const refuse = process.env.BOTMUX_TEST_FEEDBACK_LEASE_DAEMON === 'refuse';
    const result = refuse
      ? { ok: false, error: 'feedback_storage_maintenance' }
      : body.action === 'acquire'
        ? { ok: true, lease: `${body.processId}-0123abcd.json`, releaseToken: 'synthetic-release-token' }
        : { ok: true };
    return new Response(JSON.stringify(result), { status: refuse ? 409 : 200, headers: { 'content-type': 'application/json' } });
  });
}
// Any non-SDK network request also fails closed; this fixture never contacts Feishu.
globalThis.fetch = async () => { throw new Error('Unexpected test fetch'); };
if (process.env.BOTMUX_TEST_PRUNE_AFTER_RESTORE === '1') {
  const { TurnSendLedger } = await import('../../src/services/turn-send-ledger.js');
  const restore = TurnSendLedger.prototype.restoreFinalReceipt;
  TurnSendLedger.prototype.restoreFinalReceipt = async function (key, content, receipt) {
    const result = await restore.call(this, key, content, receipt);
    // Model a legitimate maintenance run immediately after the restore lock ends.
    await this.pruneCompleted(Date.now());
    return result;
  };
}
process.argv = [process.execPath, './src/cli.ts', ...process.argv.slice(2)];
await import('../../src/cli.js');
