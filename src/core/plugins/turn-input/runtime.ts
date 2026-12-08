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
import { renderTurnInputFileReference, writeTurnInputFile } from './files.js';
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
  waitForResponse?: true) => Promise<unknown>;

async function readResponse(response: Response): Promise<unknown> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > 16_384) {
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

async function readProgressResponse(response: Response, onProgress: (phase: string) => void): Promise<unknown> {
  if (!response.ok || !response.body || response.headers.get('content-type') !== TURN_INPUT_PROGRESS_TYPE) {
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
        if (message?.type === 'result') return message.value;
        if (message?.type !== 'progress' || !['received', 'context', 'rank', 'jev', 'render'].includes(message.phase)) {
          throw new Error('plugin_turn_input_invalid_progress');
        }
        onProgress(message.phase);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const callService: TurnInputProvider = async (plugin, request, signal, waitForResponse) => {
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
  const arm = (phase: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(new Error(`plugin_turn_input_heartbeat_lost:${phase}`)), TURN_INPUT_PROGRESS_IDLE_MS);
  };
  arm('connecting');
  try {
    const response = await loopbackFetch(endpoint, { ...init,
      headers: { ...init.headers, accept: TURN_INPUT_PROGRESS_TYPE },
      signal: AbortSignal.any([signal, idle.signal]),
    });
    return await readProgressResponse(response, arm);
  } catch (error) {
    if (!idle.signal.aborted) throw error;
    if (serviceProcess) void recoverUnresponsivePluginService(plugin, serviceProcess).then(recovered => {
      logger.warn(`[turn-input] plugin=${plugin} heartbeat recovery=${recovered ? 'supervisor_restart' : 'skipped'}`);
    }).catch(() => logger.warn(`[turn-input] plugin=${plugin} heartbeat recovery failed`));
    throw idle.signal.reason;
  } finally {
    clearTimeout(timer);
  }
};

interface ProviderAnswer { sections: TurnInputSectionV1[]; externalize: string[] }

function readAnswer(value: unknown, request: TurnInputRequestV1, provider: Provider): ProviderAnswer {
  const body = value as { schemaVersion?: unknown; sections?: unknown; externalize?: unknown } | null;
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
    return { label: section.label, text: section.text, messageIds: section.messageIds, resourceHandles: section.resourceHandles };
  }) : [];
  const externalize = provider.externalize ? (body.externalize as unknown[] ?? [])
    .filter((id): id is string => typeof id === 'string' && segmentIds.has(id)) : [];
  return { sections, externalize };
}

function renderSections(
  plugins: readonly Provider[], answers: Array<ProviderAnswer | undefined>, request: TurnInputRequestV1,
): string {
  const opening = '<plugin_context trust="untrusted">';
  const closing = '</plugin_context>';
  const budgetMarker = '<omitted reason="budget"/>';
  const limit = Math.min(request.maxBytes, TURN_INPUT_BUDGET);
  if (Buffer.byteLength(opening + closing + budgetMarker) > limit) return '';
  let result = opening;
  let clipped = false;
  const add = (value: string) => {
    if (Buffer.byteLength(result + value + budgetMarker + closing) > limit) clipped = true;
    else result += value;
  };
  plugins.forEach((provider, index) => {
    if (!provider.sections) return;
    const plugin = escapeXmlAttr(provider.id);
    const answer = answers[index];
    if (!answer) add(`<omitted provider="${plugin}" reason="unavailable"/>`);
    for (const section of answer?.sections ?? []) {
      const sources = section.messageIds?.length ? ` sources="${escapeXmlAttr(section.messageIds.join(' '))}"` : '';
      const text = escapeXmlText(section.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' '));
      const resources = (section.resourceHandles ?? []).map(handle => {
        const resource = request.resources!.find(candidate => candidate.handle === handle)!;
        return `<resource_ref message_id="${escapeXmlAttr(resource.messageId)}" type="${escapeXmlAttr(resource.type)}"/>`;
      }).join('');
      add(`<section provider="${plugin}" label="${escapeXmlAttr(section.label)}"${sources}>${text}${resources}</section>`);
    }
  });
  return result === opening && !clipped ? '' : result + (clipped ? budgetMarker : '') + closing;
}

/** A turn segment the host may move to a file, with its exact inline text. */
export interface TurnInputSegmentText { id: string; kind: TurnInputSegmentKind; text: string }

/** Ask the granted plugins and build the result. Never throws for a plugin
 * fault: an unavailable provider is marked in the context block. */
export async function collectTurnInput(
  dataDir: string, turn: TurnHookIdentity, plugins: readonly Provider[], request: TurnInputRequestV1,
  segments: readonly TurnInputSegmentText[], provider: TurnInputProvider = callService,
): Promise<TurnInputResult> {
  if (!plugins.length) return { context: '', replacements: [] };
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  try {
    const answers = await Promise.all(plugins.map(async entry => {
      const scoped: TurnInputRequestV1 = entry.externalize ? request : { ...request, segments: undefined };
      const controller = new AbortController();
      const deadline = entry.timeoutMs ?? TURN_INPUT_DEFAULT_TIMEOUT_MS;
      const expired = entry.waitForResponse ? undefined : new Promise<'timeout'>(resolve => {
        timers.push(setTimeout(() => { controller.abort(); resolve('timeout'); }, deadline));
      });
      const work = Promise.resolve().then(() => provider(entry.id, scoped, controller.signal, entry.waitForResponse))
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
    const chosen = new Set(answers.flatMap(answer => answer?.externalize ?? []));
    const replacements = segments.filter(segment => chosen.has(segment.id)).flatMap(segment => {
      try {
        const file = writeTurnInputFile(dataDir, turn, segment.id, segment.text);
        return [{ original: segment.text, replacement: renderTurnInputFileReference(segment.kind, file) }];
      } catch {
        // The text stays inline: still correct, only slower to type.
        return [];
      }
    });
    return { context: renderSections(plugins, answers, request), replacements };
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}

const pending = new Map<string, Promise<string>>();

/** Turn input for one attempt, computed once and frozen. Returns the frozen
 * result as JSON (see `parseTurnInputResult`). */
export async function turnInputForTurn(
  dataDir: string, bot: HookBot, turn: TurnHookIdentity, request: TurnInputRequestV1,
  segments: readonly TurnInputSegmentText[],
): Promise<string> {
  if (!validTurnHookIdentity(turn)) return JSON.stringify({ context: '', replacements: [] });
  const frozen = readTurnHook(dataDir, turn, 'input');
  if (frozen !== undefined) return frozen;
  const key = JSON.stringify([dataDir, turn.appId, turn.sessionId, turn.turnId, turn.dispatchAttempt ?? null]);
  const current = pending.get(key);
  if (current) return current;
  const work = (async () => {
    let value: TurnInputResult;
    try {
      const enabled = turnInputConfigured(bot, request.chatId) ? providers(bot, request.chatId) : [];
      // Externalizing needs a transport budget and files the session can read.
      const transport = request.transport;
      const usable = transport?.files === true && transport.inlineBudgetMs !== undefined
        && transport.estimatedInputMs !== undefined ? segments : [];
      value = await collectTurnInput(dataDir, turn, enabled, {
        ...request, segments: usable.length ? usable.map(segment => ({
          id: segment.id, kind: segment.kind, bytes: Buffer.byteLength(segment.text), lines: segment.text.split('\n').length,
        })) : undefined,
      }, usable);
    } catch { value = { context: TURN_INPUT_UNAVAILABLE, replacements: [] }; }
    return freezeTurnHook(dataDir, turn, 'input', JSON.stringify(value));
  })().finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}
