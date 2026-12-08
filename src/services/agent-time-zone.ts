import { getBot } from '../bot-registry.js';

/** Host renderers use the same per-bot TZ as its CLI processes. */
export function agentTimeZone(appId: string): string | undefined {
  try {
    return getBot(appId).config.env?.TZ?.trim() || undefined;
  } catch {
    // Credential-only tools can use their inherited TZ.
    return undefined;
  }
}
