import { LARK_READ_ROUTES } from '../../../im/lark/transport/hooks.js';

/**
 * Manifest `larkReads`: the plugin answers these host reads in Feishu's own
 * shape at `<service><basePath><Feishu path>`. Each route must be on the
 * host's read list; the host routes a read there only when the operator
 * granted the plugin `lark.read.serve` for the chat.
 */
export interface LarkReadsContribution {
  schemaVersion: 1;
  basePath: string;
  routes: string[];
}

export function readLarkReadsContribution(raw: unknown): LarkReadsContribution | undefined {
  if (raw === undefined) return;
  const value = raw as Partial<LarkReadsContribution> | null;
  if (value?.schemaVersion !== 1 || typeof value.basePath !== 'string'
    || !/^(?:\/[A-Za-z0-9_.-]+)+$/.test(value.basePath) || value.basePath.split('/').some(part => part === '..' || part === '.')
    || value.basePath.length > 128 || !Array.isArray(value.routes) || !value.routes.length
    || value.routes.length > LARK_READ_ROUTES.length
    || !value.routes.every(route => (LARK_READ_ROUTES as readonly string[]).includes(route as string))
    || new Set(value.routes).size !== value.routes.length) {
    throw new Error('invalid_plugin_lark_reads');
  }
  return { schemaVersion: 1, basePath: value.basePath, routes: [...value.routes] };
}
