import type { SubstituteTrigger } from '../types.js';

// Ordinary turns share a single steering policy. Only an explicit substitute
// mention from a verified human may join a scoped substitute conversation.
interface SteerFacts {
  humanSender: boolean;
  adopted: boolean;
  isForeignBot: boolean;
  isBotSenderType: boolean;
  explicitBotSteer: boolean;
  allowForeignBotSteer?: boolean;
  substituteTrigger: boolean;
  codexAppSubstituteSteer?: boolean;
  codexAppMixedSubstituteSteer?: boolean;
  directGroupBotMention?: boolean;
  controlRewrite: boolean;
  messageListener: boolean;
  vcMeetingReceiver: boolean;
  vcMeetingImTurnOrigin: boolean;
  crossChatFollowUp: boolean;
}

export function computeCodexAppSteerable(facts: SteerFacts): boolean {
  return !facts.substituteTrigger && eligibleForSteering(facts);
}

function eligibleForSteering(facts: SteerFacts): boolean {
  return !facts.adopted
    && !facts.controlRewrite
    && !facts.messageListener
    && !facts.vcMeetingReceiver
    && !facts.vcMeetingImTurnOrigin
    && !facts.crossChatFollowUp;
}

export interface CodexAppSteerPolicy {
  codexAppSteerable?: true;
  codexAppReceiveSteer?: true;
  codexAppSubstituteKey?: string;
}

/** The runner is session-local. Only the authenticated sender and configured
 * target identify a substitute conversation within that session. */
export function codexAppAdmissionPolicy(
  facts: SteerFacts,
  sender?: string,
  trigger?: SubstituteTrigger,
): CodexAppSteerPolicy {
  // Both admission paths already exclude known peer bots from humanSender.
  const verifiedHuman = facts.humanSender && !facts.isBotSenderType;
  const mixed = facts.codexAppSubstituteSteer === true && facts.codexAppMixedSubstituteSteer === true
    && verifiedHuman && sender
    ? 'mixed:' + encodeURIComponent(sender) + ':' : undefined;
  if (!facts.substituteTrigger) {
    if (!computeCodexAppSteerable(facts)) return {};
    return mixed && facts.directGroupBotMention ? { codexAppSubstituteKey: mixed } : { codexAppSteerable: true };
  }
  if (!verifiedHuman) return {};
  if (facts.codexAppSubstituteSteer !== true || !trigger || !sender || !eligibleForSteering(facts)) return {};
  // The merge lane is scoped to inputs that actually mention the substitute
  // target, matching the documented "continuous @-mentions" contract. Mention-less
  // synthetic triggers (prefix-free personal DM or requireMention=false keyword
  // routes) are legitimate substitute turns but stay serial until that broader
  // scope is explicitly supported and documented.
  if (!hasExplicitMentionEvidence(trigger)) return {};
  const target = trigger.target;
  // App-only targets are legal substitute targets (bot/app identities carry no
  // human open_id/union_id/user_id); appId is part of the scoped key below.
  if (!target.appId && !target.openId && !target.unionId && !target.userId) return {};
  const key = JSON.stringify([sender, target.appId, target.openId, target.unionId, target.userId]);
  return { codexAppSubstituteKey: mixed ? mixed + key : key };
}

// A direct mention has the sender prefix only. A target-bearing key always
// ends in a JSON array. Only the direct side can match by prefix.
export function isMixedDirectKey(key?: string): boolean {
  return !!key && key.startsWith('mixed:') && key.endsWith(':');
}

export function matchesSteerScope(root?: string, next?: string): boolean {
  if (root === next) return true;
  // A mixed direct root may accept an authorized unscoped card answer. Once
  // that answer collapses the bound scope, no scoped direct sender may re-enter.
  if (!next) return isMixedDirectKey(root);
  if (!root) return false;
  return (isMixedDirectKey(root) && next.startsWith(root))
    || (isMixedDirectKey(next) && root.startsWith(next));
}

// Only accepted inputs bind the turn. A later direct mention cannot remove
// the first target, even if the turn itself began with a direct mention.
export function boundSteerKey(accepted: readonly { input: { codexAppSubstituteKey?: string } }[]): string | undefined {
  const root = accepted[0]?.input.codexAppSubstituteKey;
  if (!isMixedDirectKey(root)) return root;
  // Once an ordinary unscoped input participates, no target can join this turn.
  const binding = accepted.find(item => !isMixedDirectKey(item.input.codexAppSubstituteKey));
  return binding ? binding.input.codexAppSubstituteKey : root;
}

/** A real inbound mention (group or personal @) leaves observation evidence;
 *  synthetic DM / keyword triggers do not. */
export function hasExplicitMentionEvidence(trigger: SubstituteTrigger): boolean {
  return !!trigger.observedMention || trigger.personalEvidence?.targetMentioned === true;
}

/** Never downgrade a scoped grant to unrestricted steering. */
export function codexAppSteerFields(input: CodexAppSteerPolicy): CodexAppSteerPolicy {
  if (input.codexAppSubstituteKey) return { codexAppSubstituteKey: input.codexAppSubstituteKey };
  return input.codexAppReceiveSteer === true ? { codexAppReceiveSteer: true }
    : input.codexAppSteerable === true ? { codexAppSteerable: true } : {};
}

export function codexAppRootCanReceiveSteer(input?: CodexAppSteerPolicy): boolean {
  return !!input?.codexAppSubstituteKey || input?.codexAppSteerable === true || input?.codexAppReceiveSteer === true;
}
