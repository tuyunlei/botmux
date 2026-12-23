import { LarkTurnRecall } from '../../../services/lark-turn-recall.js';
import { emptyFeishuPacket, feishuFragmentSources, isFeishuSourceMessageId, redactFeishuInputFragments } from '../../../services/feishu-input-fragments.js';
import { readGlobalConfig } from '../../../global-config.js';
import { readPluginRegistryReadOnly } from '../../../services/plugin-registry-store.js';
import { escapeXmlAttr, escapeXmlText } from '../../../utils/xml.js';
import { logger } from '../../../utils/logger.js';
import { loopbackFetch } from '../../loopback-fetch.js';
import { readPluginCardActionToken } from '../card-actions/auth.js';
import { resolveEffectivePluginIds } from '../effective.js';
import { grantAllows, type PluginCapability } from '../grants.js';
import { turnInputConfigured, type TurnInputBot } from './config.js';
export { turnInputConfigured, turnInputGranted } from './config.js';
import { capturePluginServiceProcess, readPluginServiceState, recoverUnresponsivePluginService } from '../service-manager.js';
import {
  TURN_INPUT_BUDGET, TURN_INPUT_DEFAULT_TIMEOUT_MS, TURN_INPUT_ENDPOINT, TURN_INPUT_UNAVAILABLE,
  TURN_INPUT_PROGRESS_IDLE_MS, TURN_INPUT_PROGRESS_TYPE,
  readTurnInputContribution, type TurnInputRequestV1, type TurnInputResult, type TurnInputSectionV1,
  type TurnInputSegmentKind,
} from './contract.js';
import { invalidateTurnMessageFile, renderTurnInputFileReference, writeTurnInputFile } from './files.js';
import { freezeTurnHook, readTurnHook, validTurnHookIdentity, type TurnHookIdentity } from './store.js';

type HookBot = TurnInputBot;

const chatTarget = (chatId: string) => ({ scope: { kind: 'chat' as const, id: chatId } });

export interface TurnInputProviderGrant { id: string; sections: boolean; externalize: boolean; timeoutMs?: number; waitForResponse?: true }
type Provider = TurnInputProviderGrant;

function providers(bot: HookBot, chatId: string): Provider[] {
  const registry = readPluginRegistryReadOnly();
  const allowed = (id: string, capability: PluginCapability) =>
    grantAllows(bot.pluginGrants?.[id], capability, chatTarget(chatId));
  return resolveEffectivePluginIds(bot, readGlobalConfig()).flatMap(id => {
    const entry = registry.plugins[id]?.contributions;
    const declared = entry?.service ? readTurnInputContribution(entry.turnInput) : undefined;
    if (!declared) return [];
    const sections = allowed(id, 'turn.input');
    const externalize = allowed(id, 'turn.input.externalize');
    return sections || externalize ? [{ id, sections, externalize, timeoutMs: declared.timeoutMs,
      waitForResponse: declared.waitForResponse }] : [];
  }).slice(0, 16);
}

export type TurnInputProvider = (plugin: string, request: TurnInputRequestV1, signal: AbortSignal,
  waitForResponse?: true, onDelivery?: (ack: () => void) => void) => Promise<unknown>;

async function readResponse(response: Response): Promise<unknown> {
  await requireSuccess(response);
  if (!response.body || Number(response.headers.get('content-length')) > 16_384) {
    await response.body?.cancel();
    throw new Error('plugin_turn_input_bad_response');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) throw new Error('plugin_turn_input_response_too_large');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function requireSuccess(response: Response): Promise<void> {
  if (response.ok) return;
  await response.body?.cancel();
  throw new Error(`plugin_turn_input_http_${response.status}`);
}

async function readProgressResponse(response: Response, onProgress: (phase: string) => void):
  Promise<{ value: unknown; recallReceipt?: unknown }> {
  await requireSuccess(response);
  if (!response.body || response.headers.get('content-type') !== TURN_INPUT_PROGRESS_TYPE) {
    await response.body?.cancel();
    throw new Error('plugin_turn_input_progress_protocol_unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('plugin_turn_input_progress_ended');
      pending += decoder.decode(value, { stream: true });
      const frames = pending.split('\n');
      pending = frames.pop()!;
      if (Buffer.byteLength(pending) > 16_384) throw new Error('plugin_turn_input_response_too_large');
      for (const frame of frames) {
        if (Buffer.byteLength(frame) > 16_384) throw new Error('plugin_turn_input_response_too_large');
        const message = JSON.parse(frame);
        if (message?.type === 'result') return message;
        if (message?.type !== 'progress') throw new Error('plugin_turn_input_invalid_progress');
        onProgress(typeof message.phase === 'string' ? message.phase.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 32) : 'progress');
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const callService: TurnInputProvider = async (plugin, request, signal, waitForResponse, onDelivery) => {
  const service = readPluginServiceState(plugin);
  const port = service?.port;
  if (service?.pluginId !== plugin || service.status !== 'online'
    || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('plugin_turn_input_service_unavailable');
  }
  const endpoint = `http://127.0.0.1:${port}${TURN_INPUT_ENDPOINT}`;
  const init = {
    method: 'POST',
    headers: { authorization: `Bearer ${readPluginCardActionToken(plugin)}`, 'content-type': 'application/json' },
    signal, body: JSON.stringify(request),
  };
  if (!waitForResponse) return readResponse(await loopbackFetch(endpoint, init));
  let serviceProcess: ReturnType<typeof capturePluginServiceProcess>;
  try { serviceProcess = capturePluginServiceProcess(plugin, port); }
  catch { logger.warn(`[turn-input] plugin=${plugin} progress recovery identity unavailable`); }
  const idle = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let immediate: ReturnType<typeof setImmediate> | undefined;
  const disarm = () => { clearTimeout(timer); clearImmediate(immediate); };
  const arm = (phase: string) => {
    disarm();
    const due = performance.now() + TURN_INPUT_PROGRESS_IDLE_MS;
    timer = setTimeout(() => {
      // A delayed host timer cannot establish that the peer failed. Let
      // queued reads run first, then allow a fresh pulse after host lag.
      const lagged = performance.now() - due > 250;
      immediate = setImmediate(() => {
        timer = setTimeout(() => {
          if (lagged) arm(phase);
          else idle.abort(new Error(`plugin_turn_input_heartbeat_lost:${phase}`));
        }, 0);
      });
    }, TURN_INPUT_PROGRESS_IDLE_MS);
  };
  arm('connecting');
  const startedAt = performance.now();
  const observation = setInterval(() => {
    const minutes = Math.floor((performance.now() - startedAt) / 60_000);
    logger.warn(`[turn-input] plugin=${plugin} turn=${request.turnId.slice(0, 16)} 已等待 ${minutes} 分钟`);
  }, 60_000);
  observation.unref?.();
  try {
    const response = await loopbackFetch(endpoint, { ...init,
      headers: { ...init.headers, accept: TURN_INPUT_PROGRESS_TYPE },
      signal: AbortSignal.any([signal, idle.signal]),
    });
    const { value, recallReceipt } = await readProgressResponse(response, arm);
    if (typeof recallReceipt === 'string' && /^[a-f0-9]{32}$/.test(recallReceipt)) {
      onDelivery?.(() => {
        void loopbackFetch(endpoint, { ...init, signal: AbortSignal.timeout(1000),
          body: JSON.stringify({ recallReceipt }) }).then(reply => reply.body?.cancel()).catch(() => undefined);
      });
    }
    return value;
  } catch (error) {
    if (!idle.signal.aborted || signal.aborted) throw error;
    if (serviceProcess) void recoverUnresponsivePluginService(plugin, serviceProcess).then(recovered => {
      logger.warn(`[turn-input] plugin=${plugin} heartbeat recovery=${recovered ? 'supervisor_restart' : 'skipped'}`);
    }).catch(() => logger.warn(`[turn-input] plugin=${plugin} heartbeat recovery failed`));
    throw idle.signal.reason;
  } finally {
    disarm();
    clearInterval(observation);
  }
};

interface ProviderAnswer { sections: TurnInputSectionV1[]; externalize: string[]; busy?: true }

function readAnswer(value: unknown, request: TurnInputRequestV1, provider: Provider): ProviderAnswer {
  const body = value as { schemaVersion?: unknown; sections?: unknown; externalize?: unknown; status?: unknown } | null;
  if (body?.schemaVersion !== 1 || (body.sections !== undefined && (!Array.isArray(body.sections) || body.sections.length > 32))
    || (body.externalize !== undefined && (!Array.isArray(body.externalize) || body.externalize.length > 8))) {
    throw new Error('plugin_turn_input_invalid_response');
  }
  const allowedIds = new Set([...request.sourceMessageIds, ...request.nativeMessageIds]);
  const allowedResources = new Set(request.resources?.map(resource => resource.handle));
  const segmentIds = new Set(request.segments?.map(segment => segment.id));
  const sections = provider.sections ? (body.sections as unknown[] ?? []).map(raw => {
    const section = raw as Partial<TurnInputSectionV1> | null;
    if (typeof section?.label !== 'string' || !section.label.trim() || section.label.length > 96
      || /[\u0000-\u001f\u007f]/.test(section.label)
      || typeof section.text !== 'string' || (section.messageIds !== undefined
        && (!Array.isArray(section.messageIds) || section.messageIds.length > 32
          || !section.messageIds.every(id => allowedIds.has(id))))
      || (section.resourceHandles !== undefined && (!Array.isArray(section.resourceHandles)
        || section.resourceHandles.length > 32 || !section.resourceHandles.every(id => allowedResources.has(id))))) {
      throw new Error('plugin_turn_input_invalid_section');
    }
    // Each recall is independent. A malformed sibling must not discard
    // the valid notices, even when this section is clipped from the prompt.
    const feishuSources = provider.id === 'group-router-events' && Array.isArray(section.feishuSourceMessageIds)
      && section.feishuSourceMessageIds.length <= 32
      ? section.feishuSourceMessageIds.filter(isFeishuSourceMessageId) : undefined;
    return { label: section.label, text: section.text, messageIds: section.messageIds, resourceHandles: section.resourceHandles,
      feishuSourceMessageIds: feishuSources, feishuRecall: !!feishuSources?.length && section.feishuRecall === true };

  }) : [];
  const externalize = provider.externalize ? (body.externalize as unknown[] ?? [])
    .filter((id): id is string => typeof id === 'string' && segmentIds.has(id)) : [];
  return { sections, externalize, ...(body.status === 'scope-busy' ? { busy: true } : {}) };
}

function renderSections(
  plugins: readonly Provider[], answers: Array<ProviderAnswer | undefined>, request: TurnInputRequestV1,
  delivered?: (index: number) => void,
): string {
  const opening = '<plugin_context trust="untrusted">';
  const closing = '</plugin_context>';
  const budgetMarker = '<omitted reason="budget"/>';
  const limit = Math.min(request.maxBytes, TURN_INPUT_BUDGET);
  if (Buffer.byteLength(opening + closing + budgetMarker) > limit) return '';
  let result = opening;
  let clipped = false;
  const add = (value: string) => {
    if (Buffer.byteLength(result + value + budgetMarker + closing) > limit) {
      clipped = true;
      return false;
    }
    result += value;
    return true;
  };
  plugins.forEach((provider, index) => {
    if (!provider.sections) return;
    const plugin = escapeXmlAttr(provider.id);
    const answer = answers[index];
    if (!answer) add(`<omitted provider="${plugin}" reason="unavailable"/>`);
    if (answer?.busy) add(`<omitted provider="${plugin}" reason="scope-busy"/>`);
    for (const section of answer?.sections ?? []) {
      const sources = section.messageIds?.length ? ` sources="${escapeXmlAttr(section.messageIds.join(' '))}"` : '';
      const text = escapeXmlText(section.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' '));
      const resources = (section.resourceHandles ?? []).map(handle => {
        const resource = request.resources!.find(candidate => candidate.handle === handle)!;
        return `<resource_ref message_id="${escapeXmlAttr(resource.messageId)}" type="${escapeXmlAttr(resource.type)}"/>`;
      }).join('');
      const provenance = section.feishuSourceMessageIds?.length
        ? ` feishu_sources="${section.feishuSourceMessageIds.join(' ')}"` : '';
      const recall = section.feishuRecall ? ' feishu_recall="true"' : '';
      if (add(`<section provider="${plugin}" label="${escapeXmlAttr(section.label)}"${sources}${provenance}${recall}>${text}${resources}</section>`)) delivered?.(index);
    }
  });
  return result === opening && !clipped ? '' : result + (clipped ? budgetMarker : '') + closing;
}

/** A turn segment the host may move to a file, with its exact inline text. */
export interface TurnInputSegmentText { id: string; kind: TurnInputSegmentKind; text: string; feishuSourceMessageIds?: string[] }

/** Ask the granted plugins and build the result. Never throws for a plugin
 * fault: an unavailable provider is marked in the context block. */
export async function collectTurnInput(
  dataDir: string, turn: TurnHookIdentity, plugins: readonly Provider[], request: TurnInputRequestV1,
  segments: readonly TurnInputSegmentText[], provider: TurnInputProvider = callService,
  signal?: AbortSignal, onDelivery?: (ack: () => void) => void,
  skipRecall?: AbortSignal,
): Promise<TurnInputResult> {
  if (!plugins.length && !segments.some(segment => segment.kind === 'message' && segment.text.includes('<botmux_feishu_input>'))) {
    return { context: '', replacements: [] };
  }
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  try {
    const acknowledgements = new Map<number, () => void>();
    const answers = await Promise.all(plugins.map(async (entry, index) => {
      const scoped: TurnInputRequestV1 = entry.externalize ? request : { ...request, segments: undefined };
      const controller = new AbortController();
      // Progress proves liveness but optional workspace recall has a total budget.
      const recall = entry.id === 'workspace-recall';
      const deadline = recall ? Math.min(entry.timeoutMs ?? 5_000, 5_000)
        : entry.timeoutMs ?? TURN_INPUT_DEFAULT_TIMEOUT_MS;
      const expired = entry.waitForResponse && !recall ? undefined : new Promise<'timeout'>(resolve => {
        timers.push(setTimeout(() => { controller.abort(); resolve('timeout'); }, deadline));
      });
      const signals = [controller.signal];
      if (signal) signals.push(signal);
      if (skipRecall && entry.id === 'workspace-recall') signals.push(skipRecall);
      const requestSignal = AbortSignal.any(signals);
      const work = Promise.resolve().then(() => provider(entry.id, scoped, requestSignal, entry.waitForResponse,
        ack => acknowledgements.set(index, ack)))
        .then(value => readAnswer(value, scoped, entry))
        .catch((error: unknown) => error instanceof Error ? error.message.slice(0, 80) : 'error');
      const answer = await (expired ? Promise.race([work, expired]) : work);
      if (typeof answer === 'string') {
        logger.warn(`[turn-input] plugin=${entry.id} turn=${request.turnId.slice(0, 16)} skipped `
          + `reason=${answer === 'timeout' ? `timeout after ${deadline}ms` : answer}`);
        return undefined;
      }
      return answer;
    }));
    signal?.throwIfAborted();
    // readAnswer validates these notices only for the granted Router. They
    // are source state even when the presentation budget omits the section.
    const recalls = [...new Set(answers.flatMap(answer => answer?.sections.flatMap(section =>
      section.feishuRecall ? section.feishuSourceMessageIds ?? [] : []) ?? []))];
    const ledger = new LarkTurnRecall(dataDir, turn.appId);
    ledger.recallMany(request.chatId, recalls);
    const chosen = new Set(answers.flatMap(answer => answer?.externalize ?? []));
    const replacements = segments.flatMap(segment => {
      let text = segment.text;
      let sources = segment.feishuSourceMessageIds;
      if (segment.kind === 'message' && text.includes('<botmux_feishu_input>')) {
        sources = feishuFragmentSources(text);
        const { recalled, omitUnknown } = ledger.packetRecalls(request.chatId, sources);
        text = redactFeishuInputFragments(text, recalled, omitUnknown);
        if (emptyFeishuPacket(text) || (!chosen.has(segment.id) && text !== segment.text)) {
          invalidateTurnMessageFile(dataDir, turn);
          return [];
        }
      }
      if (!chosen.has(segment.id)) return [];
      // Leave affected history inline for the worker's per-message redaction.
      if (segment.kind === 'group_history' && sources?.some(id => recalls.includes(id))) return [];
      try {
        const file = writeTurnInputFile(dataDir, turn, segment.id, text);
        return [{ original: segment.text, replacement: renderTurnInputFileReference(segment.kind, file),
          ...(sources ? { feishuSourceMessageIds: sources } : {}) }];
      } catch {
        // A failed rewrite must not leave an earlier unfiltered file behind.
        if (text !== segment.text) invalidateTurnMessageFile(dataDir, turn);
        return [];
      }
    });
    const notices = recalls.length ? { feishuRecallMessageIds: recalls } : {};
    const context = renderSections(plugins, answers, request, index => {
      const ack = acknowledgements.get(index);
      if (ack) { acknowledgements.delete(index); onDelivery?.(ack); }
    });
    return { context, replacements, ...notices };
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}

const pending = new Map<string, { owner?: object; controller: AbortController; signal: AbortSignal; work: Promise<string> }>();

/** Turn input for one attempt, computed once and frozen. Returns the frozen
 * result as JSON (see `parseTurnInputResult`). */
export async function turnInputForTurn(
  dataDir: string, bot: HookBot, turn: TurnHookIdentity, request: TurnInputRequestV1,
  segments: readonly TurnInputSegmentText[],
  owner?: object, signal?: AbortSignal,
  skipRecall?: AbortSignal,
  beforeFreeze?: (input: TurnInputResult) => TurnInputResult,
): Promise<string> {
  if (!validTurnHookIdentity(turn)) return JSON.stringify({ context: '', replacements: [] });
  const frozen = readTurnHook(dataDir, turn, 'input');
  if (frozen !== undefined) return frozen;
  const key = JSON.stringify([dataDir, turn.appId, turn.sessionId, turn.turnId, turn.dispatchAttempt ?? null]);
  const current = pending.get(key);
  if (current && current.owner === owner && !current.signal.aborted && !signal?.aborted) return current.work;
  current?.controller.abort();
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const acknowledgements: Array<() => void> = [];
  const work = (async () => {
    let value: TurnInputResult;
    try {
      const enabled = turnInputConfigured(bot, request.chatId) ? providers(bot, request.chatId) : [];
      // Externalizing needs a transport budget and files the session can read.
      const transport = request.transport;
      const usable = transport?.files === true && transport.inlineBudgetMs !== undefined
        && transport.estimatedInputMs !== undefined ? segments : [];
      // Keep the packet for stale-file cleanup even if this retry cannot
      // externalize. Only advertised segment IDs can be selected.
      const collected = usable.length ? usable : segments.filter(segment => segment.kind === 'message');
      value = await collectTurnInput(dataDir, turn, enabled, {
        ...request, segments: usable.length ? usable.map(segment => ({
          id: segment.id, kind: segment.kind, bytes: Buffer.byteLength(segment.text), lines: segment.text.split('\n').length,
        })) : undefined,
      }, collected, callService, requestSignal, ack => acknowledgements.push(ack), skipRecall);
    } catch { value = { context: TURN_INPUT_UNAVAILABLE, replacements: [] }; }
    if (requestSignal.aborted) return JSON.stringify({ context: TURN_INPUT_UNAVAILABLE, replacements: [] });
    const prepared = beforeFreeze?.(value) ?? value;
    const encoded = JSON.stringify(prepared);
    const result = freezeTurnHook(dataDir, turn, 'input', encoded);
    if (result === encoded && prepared.context !== TURN_INPUT_UNAVAILABLE) acknowledgements.forEach(ack => ack());
    return result;
  })().finally(() => { if (pending.get(key)?.controller === controller) pending.delete(key); });
  pending.set(key, { owner, controller, signal: requestSignal, work });
  return work;
}
