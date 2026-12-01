import { getLarkConnectionHealth } from '../../../im/lark/transport/connection-health.js';

/** Base URL a plugin uses to read Feishu through this host, or undefined
 * outside a daemon. */
export function pluginHostBaseUrl(): string | undefined {
  const port = Number(process.env.BOTMUX_DAEMON_IPC_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? `http://127.0.0.1:${port}` : undefined;
}

/** `state=…; since=…; inbound=…` from the bot's long connection, one memory read. */
export function larkIngressHeader(appId: string): string {
  const health = getLarkConnectionHealth(appId);
  if (!health) return 'state=disconnected; since=0; inbound=0';
  return `state=${health.state}; since=${health.since}; inbound=${health.lastInboundAt ?? 0}`;
}

/** Headers the host puts on every call to a plugin service on behalf of a bot. */
export function pluginHostHeaders(appId: string): Record<string, string> {
  const host = pluginHostBaseUrl();
  return {
    ...(host ? { 'x-botmux-host': host } : {}),
    'x-botmux-ingress': larkIngressHeader(appId),
  };
}
