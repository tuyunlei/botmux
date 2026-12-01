# Lark read server example

A plugin that answers BotMux's own Feishu reads in Feishu's shape, from
memory, and reads through the host for everything it does not have. Used by
`test/plugin-lark-read-router.test.ts` and by the plugin guide
(`docs-site/docs/*/plugins.md`, "Answering Feishu reads").

What it shows:

- the manifest's `larkReads` (`basePath`, the routes it answers);
- the events a read server needs: Feishu messages, the host's own exchanges
  (`host.lark.exchange_v1`) and delivery gaps (`host.delivery.gap_v1`);
- trigger messages: a chat list is answered from memory only when the plugin
  has every message in `X-Botmux-Seen`;
- reading through the host (`GET <X-Botmux-Host>/api/plugins/lark/v1/open-apis/…`)
  and passing `502 X-Mirror-Upstream: unreachable` back when Feishu is out of
  reach, so the host does not read again.

It keeps nothing on disk and claims no coverage beyond "every message since
start". A real read server does much more.

Grants for one chat (`bots.json` → `pluginGrants`):

```json
"lark-read-server-example": [
  { "events": ["im.message.receive_v1", "host.lark.exchange_v1", "host.delivery.gap_v1"],
    "scope": { "chats": ["oc_…"] }, "capabilities": ["observe"] },
  { "scope": { "chats": ["oc_…"] }, "capabilities": ["lark.read", "lark.read.serve"] }
]
```
