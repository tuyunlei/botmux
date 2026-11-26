import type { Brand } from '../im/lark/lark-hosts.js';
import { CARD_EVENT, eventSourceForType } from '../core/plugins/events/contract.js';
import { MESSAGE_RECEIVED, SPARSE_MESSAGE_EVENTS } from '../core/plugins/events/feishu.js';
import type { EventObserver } from '../core/plugins/events/grants.js';
import { logger } from '../utils/logger.js';
import { LONG_CONNECTION_EVENT_MODE, probeAppEventSubscriptions } from './open-platform-automation.js';

const READ_SCOPES: Record<string, string[]> = {
  'im.message.receive_v1': ['im:message.p2p_msg:readonly', 'im:message.group_msg.include_bot:read'],
  'im.message.updated_v1': ['im:message:readonly'],
  'im.message.recalled_v1': ['im:message:readonly'],
  'im.message.reaction.created_v1': ['im:message.reactions:read'],
  'im.message.reaction.deleted_v1': ['im:message.reactions:read'],
  'im.chat.member.bot.added_v1': ['im:chat:read'],
  'im.chat.member.bot.deleted_v1': ['im:chat:read'],
  'im.chat.member.user.added_v1': ['im:chat.members:read'],
  'im.chat.member.user.deleted_v1': ['im:chat.members:read'],
  'im.chat.disbanded_v1': ['im:chat:read'],
  'drive.notice.comment_add_v1': ['docs:document.subscription'],
  'vc.bot.meeting_invited_v1': ['vc:meeting.meetingevent:read'],
  'vc.bot.meeting_activity_v1': ['vc:meeting.meetingevent:read'],
  'vc.bot.meeting_ended_v1': ['vc:meeting.meetingevent:read'],
  'vc.meeting.participant_meeting_joined_v1': ['vc:meeting.meetingevent:read'],
};

function requiredEventTypes(observers: EventObserver[]): Set<string> {
  const types = new Set(observers.flatMap(observer => [...observer.types].filter(type => eventSourceForType(type) === 'feishu')));
  if ([...types].some(type => SPARSE_MESSAGE_EVENTS.has(type))) types.add(MESSAGE_RECEIVED);
  return types;
}

export function reportPluginEventScopes(appId: string, observers: EventObserver[], granted: Set<string>): void {
  const missing = new Set([...requiredEventTypes(observers)].flatMap(type => READ_SCOPES[type] ?? [])
    .filter(scope => {
      if (granted.has(scope)) return false;
      if (scope === 'im:message.reactions:read' && granted.has('im:message:readonly')) return false;
      if (['im:message:readonly', 'im:message.reactions:read', 'im:message.p2p_msg:readonly'].includes(scope)
        && granted.has('im:message')) return false;
      return true;
    }));
  if (missing.size) logger.warn(`[plugin-events] app=${appId} missing coverage scopes=${[...missing].join(',')}`);
}

export async function checkPluginEventSubscriptions(appId: string, brand: Brand, observers: EventObserver[]): Promise<void> {
  const types = requiredEventTypes(observers);
  if (!types.size) return;
  const callbacks = types.delete(CARD_EVENT);
  if (brand !== 'feishu') {
    logger.warn(`[plugin-events] app=${appId} subscription check unavailable for ${brand}; verify events=${[...types].join(',')} cardCallback=${callbacks} and publish in the console`);
    return;
  }
  const probe = await probeAppEventSubscriptions(appId, [...types], { readCallbacks: callbacks, readPublication: true });
  if (!probe.ok) {
    logger.warn(`[plugin-events] app=${appId} subscription check inconclusive (${probe.reason}); verify events=${[...types].join(',')} cardCallback=${callbacks} and publish in the console`);
    return;
  }
  const callback = !callbacks ? 'unused' : !probe.callbackState ? 'unknown'
    : probe.callbackState.callbackMode === LONG_CONNECTION_EVENT_MODE && probe.callbackState.callbacks.includes(CARD_EVENT)
      ? 'configured' : 'missing_or_wrong_mode';
  logger.info(`[plugin-events] app=${appId} missingEvents=${probe.missingEvents.join(',') || 'none'} longConnection=${probe.eventModeReady} cardCallback=${callback} appVersion=${probe.publication}; verify enabled subscriptions on the published version`);
}
