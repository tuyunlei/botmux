// Feishu event type names the plugin event modules share. A leaf module: the
// proposal path sits under the Lark client's own imports (client → lifecycle →
// publisher → proposals), so it must not pull feishu.ts and its message
// parsing graph back into every importer of the client.
export const MESSAGE_RECEIVED = 'im.message.receive_v1';
export const REACTION_CREATED = 'im.message.reaction.created_v1';
export const REACTION_DELETED = 'im.message.reaction.deleted_v1';
export const REACTION_EVENTS = new Set([
  REACTION_CREATED, REACTION_DELETED,
]);
export const SPARSE_MESSAGE_EVENTS = new Set([
  'im.message.updated_v1', 'im.message.recalled_v1',
  ...REACTION_EVENTS,
]);
