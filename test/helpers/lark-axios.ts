import { Readable } from 'node:stream';
import * as Lark from '@larksuiteoapi/node-sdk';

export interface FakeFeishuReply {
  status: number;
  /** A JSON body (sent as its bytes), a string, or a stream. */
  data?: unknown;
  headers?: Record<string, string>;
  /** Fail like a reset connection instead of answering. */
  network?: boolean;
  /** Wait this long first (honours the request's signal). */
  delayMs?: number;
}

/**
 * A real axios instance made like the SDK's own (same request/response
 * interceptors as the SDK's shared instance), whose transport is a fake
 * Feishu. Requests go through axios's real settle, transforms and
 * interceptors, so callers see exactly what the SDK would give them.
 */
export function sdkAxios(feishu: (config: any) => FakeFeishuReply | Promise<FakeFeishuReply>) {
  const shared = (Lark as unknown as { defaultHttpInstance: any }).defaultHttpInstance;
  const calls: any[] = [];
  const instance = shared.create({ timeout: 15_000 });
  for (const handler of shared.interceptors.request.handlers ?? []) {
    if (handler) instance.interceptors.request.use(handler.fulfilled, handler.rejected, { synchronous: handler.synchronous });
  }
  for (const handler of shared.interceptors.response.handlers ?? []) {
    if (handler) instance.interceptors.response.use(handler.fulfilled, handler.rejected);
  }
  instance.defaults.adapter = async (config: any) => {
    calls.push(config);
    const reply = await feishu(config);
    if (reply.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, reply.delayMs);
        config.signal?.addEventListener?.('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' })); });
      });
    }
    if (reply.network) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', isAxiosError: true, config });
    const raw = typeof reply.data === 'string' || reply.data instanceof Readable ? reply.data
      : Buffer.from(JSON.stringify(reply.data ?? null));
    let data: unknown = raw;
    if (config.responseType === 'stream') data = raw instanceof Readable ? raw : Readable.from([raw]);
    else if (raw instanceof Readable) data = raw;
    else data = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
    const response = {
      data, status: reply.status, statusText: '', config, request: {},
      headers: config.headers.constructor.from({ 'content-type': 'application/json; charset=utf-8', ...reply.headers }),
    };
    const validate = config.validateStatus;
    if (!validate || validate(reply.status)) return response;
    // What axios's own settle does for a non-2xx answer.
    const AxiosError = (await probeAxiosError(instance));
    throw new AxiosError(`Request failed with status code ${reply.status}`, 'ERR_BAD_REQUEST', config, {}, response);
  };
  return { instance, calls };
}

let ErrorClass: any;
/** axios's AxiosError, the parent of the CanceledError a pre-cancelled request rejects with. */
export async function probeAxiosError(instance: any): Promise<any> {
  if (ErrorClass) return ErrorClass;
  try {
    await instance.request({ url: 'http://probe.invalid/', signal: AbortSignal.abort(), adapter: async () => ({}) });
  } catch (error) { ErrorClass = Object.getPrototypeOf((error as { constructor: { prototype: object } }).constructor.prototype).constructor; }
  return ErrorClass;
}
