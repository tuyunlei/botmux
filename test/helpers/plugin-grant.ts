import type { GrantScope, PluginCapability, PluginGrant } from '../../src/core/plugins/grants.js';

/** One rule granting `capabilities` (default: observe) for these event types in `scope`. */
export function grantRule(events: string[], scope: GrantScope, capabilities: PluginCapability[] = ['observe']) {
  return { events, scope, capabilities };
}

/** The common case: observe these event types in these chats. */
export function observeChats(events: string[], chats: string[], extra: PluginCapability[] = []): PluginGrant {
  return [grantRule(events, { chats }, ['observe', ...extra])];
}
