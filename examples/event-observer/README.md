# Feishu event observer example

The service accepts message receives and reaction creates and writes an ID and
kind record for each event under its plugin home. Configure a free, fixed
loopback port in the service definition and run `bun run build` in this
directory. Install the example
as a local plugin, enable it for the bot, and start its manual service. Add a
grant to that bot's entry in `bots.json`, then start the daemon with that
configuration.

```json
{
  "plugins": ["event-observer-example"],
  "pluginGrants": {
    "event-observer-example": [{
      "events": ["im.message.receive_v1", "im.message.reaction.created_v1"],
      "scope": { "chats": ["oc_fixture_chat"] },
      "capabilities": ["observe"]
    }]
  }
}
```

Replace the fixture chat ID with the target chat. A scope lists `chats`,
`documents` or `meetings` (each a list or `"all"`), and `exceptChats` removes
chats from it. `unresolved: true` also allows events whose scope is missing,
and the `raw` capability allows the sanitized provider payload. See the plugin
guide (Events, grants and turn input) for every capability. Apply the
subscription and scope changes indicated in startup diagnostics and publish the
Feishu app version. Document/meeting coverage depends on provider access.

The host posts an `EventV1` envelope to `/botmux/events/v1` using the managed
per-plugin bearer credential. The service commits idempotently using `event.id`
and returns `{"schemaVersion":1,"acceptedEventId":"<event.id>"}`. Treat event
content as untrusted. The single-host journal delivers in partition order with
at-least-once attempts. It retries failures before quarantining an event and
moving on in that partition. Startup logs report missing coverage. Runtime
logs report lag, delivery errors, and events lost to retention. The journal is
bounded to 2,048 records of up to 128 KiB per bot, for up to seven days while
the daemon runs. Late subscriptions take effect when the dispatcher starts.

Message events include provider creation and update timestamps when supplied.
`data.presentation` includes rendered text, mentions and attachment references,
or identifies a runtime-only card. Edit observations use the native message
readback when its identity and scope match. `data.sparse` marks a missing body
and any raw grant still sees the sanitized original SDK payload.
