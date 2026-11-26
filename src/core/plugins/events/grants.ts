import type { BotConfig } from '../../../bot-registry.js';
import type { GlobalConfig } from '../../../global-config.js';
import { resolveEffectivePluginIds } from '../effective.js';
import { grantAllows, grantedTypes, type PluginCapability, type PluginGrant } from '../grants.js';
import type { PluginRegistryFile } from '../types.js';
import { readEventSubscriptions, type EventV1 } from './contract.js';

export interface EventObserver {
  pluginId: string;
  /** Declared by the plugin and granted `observe` somewhere. */
  types: Set<string>;
  grant: PluginGrant;
  /** Observed types the plugin declared in `propose` mode. */
  proposeTypes?: Set<string>;
}

export function resolveEventObservers(
  bot: Pick<BotConfig, 'plugins' | 'pluginGrants'>,
  global: Pick<GlobalConfig, 'plugins'>,
  registry: PluginRegistryFile,
): EventObserver[] {
  if (!bot.pluginGrants) return [];
  return resolveEffectivePluginIds(bot, global).flatMap(pluginId => {
    const grant = bot.pluginGrants?.[pluginId];
    const record = registry.plugins[pluginId];
    if (!grant || !record?.contributions?.service) return [];
    const declared = readEventSubscriptions(record.contributions.events) ?? [];
    const observable = grantedTypes(grant, 'observe');
    const types = new Set(declared.flatMap(entry => entry.types).filter(type => observable.has(type)));
    const proposeTypes = new Set(declared.filter(entry => entry.mode === 'propose')
      .flatMap(entry => entry.types).filter(type => types.has(type)));
    return types.size ? [{ pluginId, types, grant, ...(proposeTypes.size ? { proposeTypes } : {}) }] : [];
  });
}

type GrantEvent = Pick<EventV1, 'scope' | 'source' | 'providerType'>;

/** Whether `capability` holds for this event under the plugin's grant. */
export function eventAllows(grant: PluginGrant, capability: PluginCapability, event: GrantEvent): boolean {
  return grantAllows(grant, capability, {
    type: event.providerType,
    scope: event.scope.kind === 'chat' ? { kind: 'chat', id: event.scope.id } : event.scope,
    ...(event.source.kind === 'webhook' ? { connectorId: event.source.connectorId } : {}),
  });
}

export function eventGranted(grant: PluginGrant, event: GrantEvent): boolean {
  return eventAllows(grant, 'observe', event);
}
