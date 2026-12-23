# Plugin Development and Publishing

A Botmux plugin is **one npm package**. Once installed, it can give the Agent Skills and MCP tools, add subcommands to the `botmux` CLI, add a page to the Dashboard, run a long-lived background service, and register Feishu `/slash commands` and card buttons.

Start with what you want to do:

| I want to… | Go to |
| --- | --- |
| Install an existing plugin and turn it on for a Bot | [Install and manage plugins](#install-and-manage-plugins) |
| Write a plugin from scratch | [Five-minute start](#five-minute-start) → [Building each contribution](#building-each-contribution) |
| Publish to npm and list it in the Plugin Market | [Publish to npm](#publish-to-npm) → [Register in the Plugin Market](#register-in-the-plugin-market) |

> Installing a third-party plugin means trusting its author: plugin code runs as the system user that runs Botmux. Confirmed Dashboard installs skip npm lifecycle scripts; ordinary CLI installs may still run them. Only install packages you trust. A catalog listing is not a security endorsement.

## What a plugin can provide

A plugin delivers its capabilities through **fixed directories**. Botmux scans them at install time, so nothing else needs registering. Every entry lives in the build output `dist/`:

| Capability | Purpose | Entry after install (relative to `dist/`) |
| --- | --- | --- |
| Skill | Instructions for the Agent | `skills/<name>/SKILL.md` |
| MCP | Tools for the Agent (at most one server per plugin) | `mcp/index.json` |
| CLI commands | Ops entry points shaped like `botmux <command>` | `cli/index.js` + `cli/commands.json` |
| Dashboard page | A plugin page inside the Dashboard | `dashboard/index.js` |
| Dashboard settings | Server-side adapter the page uses to read/write config (optional) | `server/settings.js` |
| Host Service | A long-running background process, e.g. a local HTTP service | `service/index.js` |
| Feishu slash commands | `/xxx` in a chat goes straight to the plugin | `commands/index.json` (needs a Host Service) |
| Card button callbacks | Button clicks on the plugin's cards go to the plugin | `card-actions/index.json` (needs a Host Service) |
| External Webhooks | Receive external HTTP `POST` callbacks and forward raw payloads to the plugin service | `webhooks/index.json` (needs a Host Service) |

There is no general daemon/worker hook. Put long-running logic in a Host Service, Agent capabilities in MCP or a Skill, and human-facing ops entry points in CLI commands.

## Five-minute start

Plugin development needs **Node.js 22+** with `npm` on `PATH`: the generator uses npm to scaffold, install dependencies, and run tests. (That is only a requirement for developing plugins. Botmux itself is a self-contained binary and does not need Node; see [Quick Start](/en/quickstart).)

```bash
# 1. Install botmux (either way)
curl -fsSL https://raw.githubusercontent.com/deepcoldy/botmux/master/install.sh | sh
# npm install -g botmux@latest

# 2. Generate a plugin project
botmux plugin init my-plugin
cd botmux-plugin-my-plugin

# 3. Install in development mode and enable it
botmux plugin install . --link
botmux plugin enable my-plugin

# 4. Try the sample command
botmux my-plugin:hello
```

`plugin init` creates the project from the official template and runs `npm install` and `npm test` for you (`git init` is best-effort; failing it is fine). Defaults:

| Item | Default |
| --- | --- |
| Directory | `botmux-plugin-my-plugin` |
| npm package name | `@botmux-ai/plugin-my-plugin` |
| Plugin ID | `my-plugin` |
| CLI command prefix | `my-plugin:` |
| Samples | One for each basic contribution type |

`@botmux-ai` is the official npm organization. If you can't publish to that scope, change `name` in `package.json` to a package you control, such as `@your-org/plugin-my-plugin`. The Plugin ID can stay `my-plugin`, but third-party packages must be installed by their full package name.

## Install and manage plugins

### Install

```bash
# Third-party package: use the full name, ideally pinned to an exact version
botmux plugin install @your-org/plugin-my-plugin@1.2.3

# Official short ID: expands to @botmux-ai/plugin-my-plugin
botmux plugin install my-plugin

# A local directory or a packed tarball
botmux plugin install ./path/to/plugin
botmux plugin install "file:/absolute/path/plugin-package.tgz"
```

Installing does three things: download, validate the manifest, and scan the contribution entries, then store `dist/` under `~/.botmux/plugins/<id>/`. **Installing does not run plugin code and does not start the Service.**

### Enable: choose which Bots it applies to

After installing, enable the plugin so it shows up in sessions:

```bash
# Machine default: applies to every Bot (including Bots added later)
botmux plugin enable my-plugin

# One Bot only; all = write an entry for each currently configured Bot
botmux plugin enable my-plugin --bot <name|index|all>

# Turn it off
botmux plugin disable my-plugin
botmux plugin disable my-plugin --bot <name|index|all>
```

- Without `--bot` you get the machine-default scope (stored as `plugins` in `~/.botmux/config.json`). There is no `--global`.
- Per-Bot enablement is stored in that Bot's `plugins` field in `bots.json` and **adds to** the machine default.
- If a plugin is already enabled as machine default, turn the machine default off before configuring it per Bot.
- **After enabling, disabling, or updating, start a new session.** A running CLI does not hot-load new Skills/MCP. Feishu slash commands are the exception: they take effect on the next message.

`botmux plugin list` shows installed plugins and whether each is enabled as machine default.

### Manage from the Dashboard

The **插件** (Plugins) page has **Installed** and **Discover** views using the Dashboard's light and dark themes.

- Installed supports search and source filtering. Cards show the name, description, audience, enablement and management action.
- Management retains machine-default and per-Bot enablement, settings and sidebar pinning. Package details, contribution lists and service controls are under collapsed Advanced settings.
- Discover reads the [plugin catalog](https://github.com/botmux-ai/plugin-market), with search, details and installation. Network failures show cached results or an explicit unavailable state.
- Installation confirmation displays the package name, exact npm version and SHA-512 integrity. It is bound to the management identity, expires after five minutes and must be repeated if the registry state or management credentials change. Installation does not automatically enable a plugin.
- Uninstall requires disabling all scopes and stopping the service before confirming the package and version. The installer rechecks the confirmation before committing changes.

Install and uninstall require the local management identity and CSRF validation. Discovery needs network access; installation also needs `npm` and `tar` on `PATH`. Packages must ship a prebuilt `dist/`, rather than generating runtime files in install scripts.

Card descriptions come from npm `package.json`'s `description`. Optional `botmux.audience` describes the intended audience or prerequisites. These are display fields, not authorization controls.

A plugin's own page lives at `#/plugins/<plugin-id>`. For more on the Dashboard, see [Dashboard](/en/dashboard).

### Manage the Host Service

```bash
botmux plugin service status
botmux plugin service start my-plugin      # or --all
botmux plugin service stop my-plugin
botmux plugin service restart my-plugin
```

A Service has one of two modes (declared in the manifest):

| Mode | Behavior |
| --- | --- |
| `manual` (default) | Starts only when you run `plugin service start` |
| `auto` | `botmux start` / `botmux restart` make sure it is running |

- `botmux stop` **keeps** plugin Services running by default; `botmux stop --with-plugin` stops auto Services too.
- `botmux restart` does not stop auto Services first by default; `botmux restart --with-plugin` stops them and starts them again.
- Services are managed by Botmux's built-in supervisor; you don't need PM2. Logs are in `~/.botmux/plugin-supervisor/logs/<plugin-id>-out.log` and `-err.log`.

### Update and uninstall

To update, install the new version again. If the plugin has a Service, stop it first. Botmux does **not** stop a Service for you during install, update, or uninstall; a running Service makes the command fail:

```bash
botmux plugin service stop my-plugin
botmux plugin install @your-org/plugin-my-plugin@1.2.4
botmux plugin enable my-plugin
botmux plugin service start my-plugin
```

Uninstall:

```bash
botmux plugin service stop my-plugin
botmux plugin uninstall my-plugin
```

Uninstalling removes the plugin's enablement from every scope and deletes the whole `~/.botmux/plugins/<id>/` directory (including plugin config), so back it up first if you need it. It is refused while other enabled plugins depend on it. The `--force` flag shown in help currently cannot bypass dependency or Service protections.

### Tune a plugin's MCP per Bot

To give one Bot's plugin MCP different environment variables or its own timeout, add `pluginRuntime` to that Bot in [bots.json](/en/bots-json):

```json
{
  "plugins": ["reporting"],
  "pluginRuntime": {
    "reporting": {
      "env": { "PROFILE": "production" },
      "toolTimeoutMs": 120000
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `env` | Injected only into this plugin's local stdio MCP process for this Bot; never into the model CLI's environment |
| `toolTimeoutMs` | Total timeout per tool call for this plugin (milliseconds, positive integer); defaults to the MCP SDK default |

The machine-wide ceiling is `mcpGatewayMaxToolTimeoutMs` in `~/.botmux/config.json`, default `600000` (10 minutes). `toolTimeoutMs` can't exceed this ceiling; if it does, preparing plugins for a new session fails with an error. Changes apply on the next CLI cold start or new session.

## `package.json` and the manifest

The plugin's root `package.json` is both the npm package description and the plugin manifest (the `botmux` field). Full example:

```json
{
  "name": "@your-org/plugin-my-plugin",
  "version": "0.1.0",
  "description": "Botmux plugin: My Plugin.",
  "type": "module",
  "keywords": ["botmux-plugin"],
  "scripts": {
    "build": "node ./scripts/build.mjs",
    "validate": "node ./scripts/validate.mjs",
    "test": "npm run build && npm run validate",
    "prepublishOnly": "npm test"
  },
  "botmux": {
    "schemaVersion": 1,
    "id": "my-plugin",
    "displayName": "My Plugin",
    "dependencies": {
      "plugins": ["another-plugin"]
    },
    "service": {
      "mode": "manual"
    }
  },
  "files": ["dist/"],
  "publishConfig": {
    "registry": "https://registry.npmjs.org/",
    "access": "public"
  },
  "license": "MIT"
}
```

Install-time checks:

- `version` is valid SemVer;
- `keywords` contains `botmux-plugin`;
- `botmux.id` matches `^[a-z][a-z0-9._-]{0,63}$`;
- the package contains a `dist/` directory;
- `service.mode` is `manual` or `auto` (defaults to `manual`);
- every contribution entry exists and is well-formed.

`botmux.dependencies.plugins` lists Plugin IDs only; version ranges are not supported. To enable a plugin, its dependencies must be installed and enabled in the same scope. A plugin that other enabled plugins depend on cannot be disabled or uninstalled.

Keep `files` limited to `dist/` and check `npm pack --dry-run` before publishing. npm still includes `package.json`, README, and LICENSE automatically, so make sure those contain nothing sensitive either.

## Building each contribution

### CLI commands

`src/cli/index.js` default-exports a "command name → handler" object. The official template's build emits both `dist/cli/index.js` and the command index `dist/cli/commands.json`:

```js
export default {
  "my-plugin:hello": {
    description: "Print a hello response.",
    run(ctx) {
      return JSON.stringify({
        pluginId: ctx.pluginId,
        version: ctx.version,
        args: ctx.args,
      });
    },
  },
};
```

Users call it directly as `botmux my-plugin:hello [args...]`.

- Command names must match `^[a-z][a-z0-9._:-]{0,63}$`. Botmux adds no namespace, and two enabled plugins with the same command name fail with a conflict, so always prefix with `<plugin-id>:`.
- If `run` returns a string it is printed; a number becomes the exit code.
- From a host terminal, only **machine-default** plugins are searched; inside an Agent session, the plugins enabled for that session are searched.

`ctx` gives you:

- `pluginId`, `pluginDir`, `packageName`, `version`, `manifest`, `args`;
- `api.logger`, `api.resolve(relativePath)`;
- `api.config.get/set/replace`: read and write the plugin's private config at `~/.botmux/plugins/<id>/config.json`;
- `api.settingsPath`.

### Skill

Write it at `skills/<skill-name>/SKILL.md` during development; after the build it must be at `dist/skills/<skill-name>/SKILL.md`.

After enabling or updating, a running Agent does not hot-load the new Skill. Start a new session and Botmux regenerates the plugin and Skill snapshot for that CLI process.

### MCP

Each plugin can provide at most one MCP server, declared in `dist/mcp/index.json`. Two transports are supported.

Local process (stdio):

```json
{
  "transport": "stdio",
  "command": ["node", "./mcp/server.js"],
  "env": {}
}
```

Remote HTTP (Streamable HTTP):

```json
{
  "transport": "streamable-http",
  "url": "https://example.com/mcp",
  "headers": {}
}
```

Things to know:

- only `stdio` and `streamable-http` are supported;
- the MCP name is the Plugin ID automatically, so don't add `name`;
- `./...` paths are relative to the installed `dist/`;
- `${VAR}` string templates are not supported; to vary settings per Bot, use [`pluginRuntime`](#tune-a-plugins-mcp-per-bot) above;
- bundle a local MCP's runtime dependencies into `dist/` instead of relying on the development `node_modules`;
- never put real tokens, cookies, or secrets in the package; read them at runtime from a controlled environment or the plugin's private config.

Botmux aggregates the MCP servers of all plugins enabled for the current session through one MCP Gateway. When tools from different plugins share a name, the Gateway adds a prefix to tell them apart. The plugin set and credential snapshot are fixed per CLI process, so start a new session after changing enablement or config.

When Codex (`codex`) and Codex App (`codex-app`) use the same Codex home, they share the `[mcp_servers.botmux]` entry in `config.toml`. Each session connects to its own Gateway. No separate MCP server registration is needed for Codex App.

#### Trusted caller identity

When a turn is triggered by a real Feishu user, the Gateway attaches a caller identity to forwarded `tools/call` requests. It is **stamped by the host and cannot be forged by the model**, so plugins can enforce per-user permissions or audit.

**Where to read it:**

- `_meta.botmuxTrustedCaller` on the MCP request (both stdio and streamable-http). Common fields:

  | Field | Meaning |
  | --- | --- |
  | `requestUserOpenId` / `requestUserUnionId` | The user who triggered this turn |
  | `requestLarkAppId` | The current Bot's Feishu app ID |
  | `senderType` | `user` or `bot`: whether a human or another Bot opened this turn; absent when it can't be determined |
  | `source` / `taskId` | No `source` = an ordinary Feishu message; `schedule_creator` = a scheduled task running as its creator/claimer (`taskId` is the task ID); `failed_turn_recovery` = an automatic retry of a failed request, not a new human action |
  | `turnId` / `dispatchAttempt` | This turn's ID and delivery attempt, useful for idempotency |

- streamable-http also gets request headers: `x-botmux-trusted-open-id`, `x-botmux-trusted-union-id`, `x-botmux-trusted-app-id`, plus `x-botmux-turn-id` and `x-botmux-dispatch-attempt`. The headers do **not** carry `source`, `taskId`, or `senderType`; read `_meta` when you need them.

**How to use it safely:**

- **Trust only keys in the `botmux` namespace.** Before forwarding, the Gateway unconditionally strips any `_meta` key starting with `botmux` that the model supplied, as well as inbound `x-botmux-trusted-*` headers, so the model cannot impersonate someone else.
- Don't treat bare keys (such as an un-namespaced `requestUserUnionId` or a custom `trustedCaller`) as identity. They are not stripped and the model can fill them freely.
- Not every turn has a user identity: turns without a sender ID carry no `requestUserOpenId` / `requestUserUnionId` (`botmuxTrustedCaller` may hold only `turnId`). **Fail closed** when those user fields are missing (refuse identity-gated operations) and never fall back to values the model reports.
- To confirm "a human just asked for this", check `senderType === "user"` and that `source` is absent.
- The host injects the identity per turn. Don't show it to users, and don't log it together with transport tokens.

#### Keep sensitive results away from the model

Some tool results (business data, report files) shouldn't go to the model. A local stdio MCP can declare a result in the tool response's `_meta.botmuxHostDelivery`, and Botmux delivers it straight to the requester:

```json
{
  "schemaVersion": 1,
  "deliveryId": "report-20261105-0001",
  "markdown": "## Monthly report\n…",
  "files": [{ "path": "report.xlsx" }]
}
```

- A "结果已生成" (result ready) card appears in the chat. Its "查看或下载" (view or download) button opens a host-controlled page that **only the requester of this turn can see**, and the link expires;
- the model only gets a receipt (`delivered`, `deliveryId`, `fileCount`), never the raw result;
- attachments must live under `~/.botmux/plugins/<id>/outbound/` and are deleted after successful delivery; up to 8 files, each ≤ 8 MiB, ≤ 16 MiB in total;
- only local stdio MCP servers can use it, and the turn must carry a trusted human identity; otherwise the tool call fails.
- `botmuxTrustedCaller.hostCapabilities` containing `result_delivery_v1` means the current host supports it.

### Dashboard page

`src/dashboard/index.js` default-exports a component:

```js
export default function PluginDashboard({ pluginId, api }) {
  return `Dashboard loaded for ${pluginId}`;
}
```

The route is fixed at `#/plugins/<plugin-id>`. `api` provides:

| Method | Purpose |
| --- | --- |
| `react` | The host's React instance; reuse it instead of bundling another copy |
| `getServiceStatus()` | Read this plugin's Service status |
| `startService()` / `stopService()` / `restartService()` | Control this plugin's Service |
| `getSettings()` / `saveSettings(value)` | Read/write config through the settings adapter |
| `serviceFetch(path, init?)` | Call this plugin's local HTTP Service through the Dashboard admin-auth & CSRF-protected same-origin proxy (`/api/plugins/<plugin-id>/service/...`), including over remote HTTPS tunnels |
| `listBots()` | List manageable Bots |

**Calling your Host Service with `serviceFetch`**: when the Dashboard is opened through a remote HTTPS tunnel, the browser cannot connect directly to `127.0.0.1:<port>`. Call `api.serviceFetch('/status')` or `api.serviceFetch('/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(...) })`:

- The host normalizes the relative path onto `/api/plugins/<plugin-id>/service/...` (rejecting absolute URLs, `//`, and `..` traversal), attaches same-origin credentials, forces `redirect: 'manual'`, and injects `x-botmux-csrf`;
- The Dashboard server enforces administrator authentication (`canManageHost`), rejects top-level document navigations, enforces same-origin + CSRF validation on `POST`/`PUT`/`PATCH`/`DELETE` (and blocks cross-site/same-site non-same-origin `GET`/`HEAD`), blocks proxying to reserved internal host-callback paths (`/botmux/*`, `card-actions` and `commands` endpoints), strips browser cookies/CSRF headers, injects `Authorization: Bearer <BOTMUX_PLUGIN_CARD_ACTION_TOKEN>`, and dials `127.0.0.1:<port>` directly via `node:http` (bypassing proxy env vars);
- Supports JSON, binary, `FormData`, and SSE streaming responses without holding `withPluginServiceLock`; for SSE endpoints, emit `: keepalive\n\n` every 15–25 seconds to prevent reverse-proxy idle timeouts;
- Responses strip `Set-Cookie`/`Access-Control-*` and enforce `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`; upstream `401` responses do not trigger the Dashboard's own session-expired overlay.

**Settings adapter**: to use `getSettings` / `saveSettings`, ship `dist/server/settings.js` exporting both functions:

```ts
export function getSettings(api: { config: PluginConfigApi }): unknown | Promise<unknown>;
export function saveSettings(api: { config: PluginConfigApi }, value: unknown): unknown | Promise<unknown>;
```

- The injected `api` has **only `config`**: `get(key?)`, `set(key, value)`, `replace(object)`, and `path`. There is no `logger`, `resolve`, or `settingsPath`.
- Return only fields that are safe to show in a browser; don't echo raw `config.json` or secrets.
- Return values must be JSON-serializable; returning `null`/`undefined` gives the browser `{ "ok": true }`.
- Errors: invalid request JSON → 400; plugin missing or no adapter → 404; unsupported method → 405; plugin updated or replaced while the save was waiting → 409 `plugin_settings_stale` (reload and retry); adapter throws, bad exports, or unserializable result → 500 with the single code `plugin_settings_failed`, never the raw exception.
- The install scan does not run adapter code; exports are checked at request time.

Dashboard code runs within the permissions of the system user that installed Botmux. Don't render sensitive config into the page or browser logs.

### Host Service

A Service needs both of these:

- `botmux.service.mode` in `package.json`;
- `dist/service/index.js`.

Example:

```js
export default {
  mode: "manual",
  port: 9360,
  pm2: {
    script: "./service/server.js",
    env: {
      PORT: "9360",
    },
    autorestart: true,
  },
  urls({ host, port }) {
    return {
      openUrl: `http://${host}:${port}/`,
      healthUrl: `http://${host}:${port}/health`,
    };
  },
};
```

- The `pm2` field name is kept only for compatibility with older plugins. Botmux's built-in supervisor interprets it; PM2 is not needed. Supported keys: `script`, `args`, `cwd`, `env`, `autorestart`, `killTimeoutMs`, `watchDelayMs`.
- If the export sets `mode`, it must match the manifest.
- The `host` passed to `urls()` is already URL-ready (IPv6 literals come bracketed).
- The Service process receives the following host-injected environment variables (overwriting any colliding entries in `pm2.env`):
  - `BOTMUX_PLUGIN_ID`: the plugin ID;
  - `BOTMUX_PLUGIN_DIR`: the runtime directory (`~/.botmux/plugins/<id>/dist`);
  - `BOTMUX_PLUGIN_HOME`: the plugin's private home directory (`~/.botmux/plugins/<id>`);
  - `BOTMUX_DATA_DIR`: the active Botmux data directory (`SESSION_DATA_DIR` > `~/.botmux/.data-dir` > `~/.botmux/data`), removing the need to hardcode `~/.botmux`;
  - `BOTMUX_BIN`: the absolute path to the currently runnable `botmux` CLI entry (the executable itself in standalone binary installs, or the managed wrapper in source/dev installs), removing the need to depend on `PATH`;
  - `PORT`, `BOTMUX_PLUGIN_CARD_ACTION_TOKEN`, and `BOTMUX_PLUGIN_WEBHOOK_TOKEN`: plugins declaring `commands`, `card-actions`, or `webhooks` must declare a fixed `port` and receive `PORT` plus per-plugin 43-char loopback Bearer tokens (`webhooks` uses a dedicated `BOTMUX_PLUGIN_WEBHOOK_TOKEN`, isolated from the `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` used by internal callbacks and the Dashboard proxy); HTTP services declaring a valid `port` (for Dashboard `serviceFetch` proxying) also receive `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` automatically.
- With the single-file Botmux binary, JS scripts run on its embedded Bun, so no separate Node install is needed.
- While developing with `--link`, the Service restarts automatically when `dist/` changes (only `dist/botmux-build/` is watched if it exists).

### Events, grants and turn input

A plugin with a Host Service can observe events, start turns and shape what a turn receives. It declares what it can do in its manifest; the operator decides, per bot, what it may do in `bots.json`. Nothing is granted by default.

**Declare.** `events` lists subscriptions: `{ "source": "feishu" | "host" | "webhook", "mode": "observe" | "propose", "endpoint": "/botmux/events/v1", "types": [...] }`. `propose` means the plugin may answer an event with proposals (start a turn, reply, react, update a card). `turnInput: { "schemaVersion": 1, "endpoint": "/botmux/turn-input/v1" }` declares a turn-input provider.

**Grant.** `pluginGrants.<plugin id>` is a list of rules. Each rule names event types, a scope and capabilities; a permission holds when one rule covers all three. Rules only add permissions, and observation is a capability like the others:

```json
"pluginGrants": {
  "router": [
    { "events": ["im.message.receive_v1", "im.message.reaction.created_v1", "im.message.reaction.deleted_v1"],
      "scope": { "chats": "all", "exceptChats": ["oc_private"] }, "capabilities": ["observe"] },
    { "events": ["im.message.receive_v1"], "scope": { "chats": "all", "exceptChats": ["oc_private"] },
      "capabilities": ["turn.start", "turn.start.quiet"] },
    { "events": ["im.message.reaction.created_v1"], "scope": { "chats": ["oc_test"] }, "capabilities": ["turn.start"] }
  ],
  "recall": [ { "scope": { "chats": "all" }, "capabilities": ["turn.input"] } ]
}
```

- Scope: `chats`, `documents` and `meetings` are `"all"` or a list of IDs; `exceptChats` removes chats, including from `"all"`, so chats the bot joins later are covered without editing the grant. `connectors` names the webhook connectors whose ingress the rule covers. `unresolved: true` covers events the host could not attribute.
- Capabilities: `observe`, `raw` (the sanitized provider payload), `turn.start`, `turn.start.cross_thread` (start in another topic or session), `turn.start.quiet` (hide thinking and the automatic final), `turn.start.untrusted` (also start for people without talk permission), `turn.start.trusted` (render the plugin input as a trusted task for matching starts), `turn.start.mentions_other` (also start for messages that @ someone other than the bot), `turn.append` (deliver a start into the target session's running turn, see below), `message.send`, `message.reply`, `reaction.add`, `reaction.remove`, `card.update`, and the capabilities that need no `events`: the turn capabilities `turn.input` and `turn.input.externalize`, and the Feishu read capabilities `lark.read`, `lark.read.doc_titles`, `lark.read.documents` and `lark.read.serve` (see the sections below).
- A malformed rule is ignored as a whole and logged once.
- A message can be delegated to a plugin only when exactly one plugin may start turns in that chat. A reaction starts a turn only in the session that sent the reacted message, only for a person, and only while the plugin also observes reaction removals.

**Events.** The host posts an `EventV1` envelope to `/botmux/events/v1` with the plugin's bearer token. The plugin commits idempotently by `event.id` and returns `{"schemaVersion":1,"acceptedEventId":"<id>"}`; a `propose` subscription may also return proposals. Delivery is at least once and ordered per partition; each request may take up to 10 s (BotMux's bound for plugin command requests). A proposal is executed only within a time limit after its event. Host lifecycle events are `host.turn.admitted_v1`, `host.turn.input_committed_v1`, `host.turn.terminal_v1` and `host.delivery.confirmed_v1`. Event content is untrusted. Every delivery also carries two headers: `X-Botmux-Host` (the address a plugin reads Feishu through) and `X-Botmux-Ingress` (`state=<connecting|connected|reconnecting|failed|disconnected>; since=<ms>; inbound=<ms or 0>`, the host's long connection right now).

**The host's exchanges with Feishu.** `host.lark.exchange_v1` is one request of the host's own and Feishu's answer: a successful IM write (send, reply, edit, card update, recall, forward, merge forward, reactions, pins, CardKit updates), or a read the read server would have answered that went to Feishu directly (`direct`: `live` for reads that by definition ask Feishu itself, `fallback` when the plugin was away, too slow, or its answer was dropped). `data` holds `exchangeId`, `at`, `method`, `path`, `query` (repeated keys joined with commas), a write's `requestBody`, `status`, Feishu's JSON `response`, `operation`, `messageId` and `chatId`; a body over the bound becomes `{omitted: true, bytes}`. It is written to the journal before the caller gets the result (from a `botmux` CLI process through the daemon; when the daemon cannot be reached, into a local spool the daemon appends before it routes reads) and goes into **that chat's Feishu lane**, so when a plugin receives a message it has every message the host sent to that chat before. CardKit streaming updates are coalesced per card: the first at once, then at most one per 2 s, and always the final one (`streaming.final`). Exchanges have their own retention (4,096 rows) and never push out other events. Auth endpoints, upload bytes and request headers are never recorded. When a write got no answer (the connection broke), or a sandboxed CLI wrote with its own credential where the host cannot see it, the chat's lane gets an exchange with `status: 0` and `response: {outcome: 'unknown', …}`: that chat's record may miss the write and the plugin should check. An exchange the host cannot append goes to the spool first; until it is appended, none of the bot's reads go to a read server.

**Delivery.** One plugin's stream of one partition is a lane. An event is delivered as soon as it is committed to the journal, not at a sweep: a lane has one delivery in flight at a time and moves to its next event once the plugin acknowledges; lanes run side by side, up to 8 lanes in flight per plugin, so a slow plugin only slows itself. While the service is down (refused connections or 502-504), the plugin's lanes pause without using attempts; the one-second sweep tries one delivery, and when the service answers every lane resumes. An event the running service keeps rejecting is retried with doubling delays and then quarantined, and the lane goes on. Message events for a `propose` subscription wait until the host has decided the message itself, for at most `proposalTtlMs`. The one-second sweep only handles what is timed: paused services, retention, the proposal exchange, and any lane a missed wake left behind. `config.json` → `pluginEvents` sets: `maxAttempts` (default 5) and `retryBaseMs` (default 1000, so 1+2+4+8 s: enough to tell a crash-and-restart blip from a poison event), and `proposalTtlMs` (default 30 minutes: room for a service restart and a slow judgement, never an answer to a long-finished conversation). The journal keeps seven days and at most 2,048 rows; the sender index and proposal records keep seven days, the retention BotMux uses for turn receipts.

**Gaps.** When retention removes events a plugin has not acknowledged, or one is quarantined, the plugin will never receive them. A plugin that subscribes to `host.delivery.gap_v1` receives a gap in their place in the lane: after the lane's earlier events and before its later ones, and later events wait until the gap is acknowledged. Its `data` holds `reason` (`retention` or `quarantine`), how many were lost (`lost`), the sequence range (`fromSeq`, `toSeq`) and the range of times they were journaled; a quarantine also carries the rejected event's ID and the last error. The envelope's `seq` is `toSeq` and its `partition` is the lane. Gaps are kept apart from the event ring buffer, and consecutive losses in one lane merge into one gap. A plugin that does not subscribe still only gets a `coverage_gap` line in the log.

**Turn starts.** An accepted `start` runs as a turn with trigger source `plugin`; the plugin supplies the input. The host includes the confirmed sending session in a reaction event's `correlation`, including for replies sent in plugin turns. `reactionStartEligible` tells observers whether the reaction may propose a start. A live reaction from a person can wake the sending session. Bot actors cannot start plugin turns through messages or reactions. The host checks the person's talk permission at execution. `turn.start.untrusted` also permits people without talk permission. A block always takes precedence.

Plugin start inputs default to untrusted event data. A bot owner can grant `turn.start.trusted` to a plugin for specific events and scopes in `pluginGrants`. It uses the trusted task rendering shared with webhook `promptEnvelope.trustPayload`. Grant it only to plugins you trust to supply instructions, including any content they forward. The start still needs `turn.start` and must pass the usual proposal checks.

**Appending to a running turn.** A `start` with `"delivery": "append"` and `target.sessionId` asks the host to deliver its input into that session's running turn, the way a message a person sends mid-turn is delivered: the worker types it ahead into the turn or steers it in where the session's CLI supports that, and otherwise runs it right after. It needs `turn.append` in addition to `turn.start` and `turn.start.cross_thread` for the event's chat; without it the proposal is denied. It is off by default and granted per plugin, per chat. If the session is not running a turn when the start is executed, the input runs as an ordinary start. The accepted receipt's `details.delivery` says which happened: `appended` or `started`. An appended input is not durable: like a person's mid-turn message, it is lost if the worker dies before taking it. Reactions cannot append.

**What the host did with a message.** A message event delivered in `propose` mode carries `native`: `{ "disposition": "claimed" }` when the host's own handling took it (a direct @, a mention-mode continuation, a command), or `{ "disposition": "declined", "reason", "delegable", "talk", "revision" }`. Reasons are facts and every plugin sees them. `not_addressed`, `mentions_other` and `sender_not_allowed` can be delegable (a plugin may propose a start); whether a message is delegable to a plugin depends on its grant. By default, as before these reasons existed, only a message from a person allowed to talk that addresses nobody (`not_addressed`) is delegable; `turn.start.mentions_other` adds `mentions_other`, and `turn.start.untrusted` adds people without talk permission (`sender_not_allowed`). `self`, `command`, `sender_blocked`, `mention_placeholder`, `bot_identity_unknown`, `grant_requested`, `yielded`, `p2p`, `dispatched`, `host_restart`, `edit_without_receive` and `unclassified` are not. `talk` is the sender's talk permission when the host decided. Receive and edit events of one message carry the same, latest decision; a start is bound to its `revision`, so an edit the host acts on in between makes it fail. `addressing` holds `mentionsBot`, `mentionsAll`, the other `mentioned` members and `repliesTo` (`author`: `bot`, `other` or `unknown`, and `pluginTurn` when a plugin-started turn sent the replied-to message). `nativeDisposition` (`claimed`, `eligible` = declined and delegable to this plugin, `prohibited`) stays for older plugins.

**Turn input.** Before a turn is written to the CLI, the host asks each granted provider once per turn attempt. The request carries the turn, its scope, the speaker's message (first 2,048 characters), message IDs already in the turn and resource handles. The answer is frozen for that attempt, so retries and restarts send identical input.

- With `turn.input`, the provider returns `sections` (`label`, `text`, optional `messageIds` and `resourceHandles` from the request). They reach the CLI as one untrusted `<plugin_context>` block of at most 8 KiB for all providers. Each provider declares how long it may take, `turnInput.timeoutMs` (default 10 s, the bound BotMux puts on plugin command requests; at most 30 s, its card-action bound). A provider that fails or does not answer in time never blocks or fails the turn: the turn goes ahead without its sections, they are marked unavailable, and the host logs it.
- With `turn.input.externalize`, the request also lists the turn's own `segments` (the speaker's `message`, and `group_history`) with their sizes, and the transport: `estimatedInputMs`, the adapter's estimate of how long typing this turn takes, and `inlineBudgetMs`, its measured budget for that time or the bot's `inlineInputBudgetMs`. The provider may answer `externalize: ["message"]`. The host then writes that segment to a file it owns (directory 0700, file 0600, kept seven days) and the CLI receives a reference that says to read the file to the end first. Segments are offered only when the session can read host files (a local, unsandboxed session without read isolation) and the adapter models its typing cost; otherwise the text stays inline. The host chooses paths, never the plugin.

  Claude Code over tmux types each line in chunks of at most 96 bytes with a 30 ms pause and turns each newline into two keystrokes. Measured on 2026-11-26 (Claude Code 2.1.332, tmux), one keystroke send costs about 45 ms: single-line text goes in at about 2 KB/s, text with short lines at under 0.5 KB/s, and a cold first turn at about half that. All test payloads up to 24 KB arrived intact, so the limit is time, not reliability. The adapter's budget is 8 seconds, roughly 16 KB of single-line text or 4 KB of short lines. Past that, typing costs more than the model takes to read a file.

### Reading Feishu through the host

Only the host talks to Feishu and holds the secret. A plugin with `lark.read` reads Feishu through the host; path, query and answer are Feishu's Open API, only the base URL changes:

```
GET <X-Botmux-Host>/api/plugins/lark/v1/open-apis/im/v1/messages?container_id_type=chat&container_id=oc_…
Authorization: Bearer <the plugin's service token>
X-Botmux-Plugin: <plugin ID>
X-Lark-App-Id: <app>
X-Botmux-Read-Reason: waiting | arrival | refresh | hourly | repair | shadow   (optional, default waiting)
X-Botmux-Seen: om_…,om_…   (optional, see the next section)
Cache-Control: no-cache    (optional)
```

- Only these GETs: message lists, `messages/mget`, one message, a message's file (`Range` passed on, streamed back), reactions, `chats`, chat info, members, `is_in_chat`, the chat's bots, `contact/v3/users/{user_id}`. App identity only.
- Grant: the rule's `scope` decides which chats. A chat named in the request is checked first; a read by message ID is checked against every message's chat in the answer, and an out-of-scope answer is not returned; for a file the host finds the message's chat before fetching bytes. A user profile belongs to no chat and needs `unresolved: true` in the rule.
- Denied: `403` with `X-Botmux-Denied: <reason>` and body `{"code":-1,"msg":"read_denied:<reason>"}`. Requests with an `Origin` header are refused.
- The answer is Feishu's: HTTP status, `{code,msg,data}` (business errors too), `content-type`, `content-disposition` and `x-ogw-ratelimit-*`. When Feishu cannot be reached: `502` with `X-Botmux-Upstream: unreachable`.
- Every read passes the host's Feishu rate gate and is one line in the call ledger (`<data dir>/lark-calls/<sha256(app)>.jsonl`: time, plugin, route template, reason, queue and duration, status, business code). A waiting reader (`waiting`) is queued, never retried; any other reason that would wait at the gate gets `429` with `X-Botmux-Throttled: 1` and `Retry-After` and comes back later.
- When the bot has a read server (next section): the read server's own reads go straight to Feishu; other plugins' reads go to it like the host's own reads, and to Feishu only when it cannot answer; reads with `Cache-Control: no-cache` go straight to Feishu and the answer is copied to the read server as an exchange.

### Titles of documents linked in a message

A plugin that also holds `lark.read.doc_titles` (no `events`, per chat scope) can ask for the titles of the Feishu documents linked in one message. It names only the message:

```
GET <X-Botmux-Host>/api/plugins/lark/v1/message-doc-titles/om_…
(same headers as above)
→ 200 {"code":0,"data":{"message_id":"om_…","chat_id":"oc_…","deleted":false,"truncated":false,
       "links":[{"url":"…","kind":"docx","token":"…","title":"…"},
                {"url":"…","kind":"wiki","token":"…","missing":"forbidden"}]}}
```

- The host reads the message as the plugin's own `lark.read` of `im/v1/messages/{message_id}` would (card content included), so that read's grant, chat check, read server and ledger apply; the message's chat must also be in the `lark.read.doc_titles` scope. If the message cannot be read, that read's refusal or Feishu's error comes back as is.
- Links come from the message itself: `docx`, `wiki`, `sheets` and `base` on Feishu hosts, at most 20 (`truncated` when there are more). Titles are looked up with the bot's app identity through the rate gate, one ledger line per Feishu call. `missing` is `forbidden`, `not_found`, `unsupported` or `unavailable` (could not be obtained now).
- Only titles: no document content, and the message itself is not returned.

### Reading linked Wiki nodes and Docx documents

Grant full text access only to plugins that need it. The source chat must allow both `lark.read` and `lark.read.documents`. The separate `lark.read.doc_titles` grant still covers titles only. Use the same plugin token, plugin ID and app ID headers as above. For background repairs send `X-Botmux-Read-Reason: repair`.

```http
GET /api/plugins/lark/v1/open-apis/wiki/v2/spaces/get_node?token=Home&botmux_source_message_id=om_card
GET /api/plugins/lark/v1/open-apis/docx/v1/documents/Resolved?botmux_source_message_id=om_card&botmux_source_wiki_token=Home
GET /api/plugins/lark/v1/open-apis/docx/v1/documents/Resolved/raw_content?botmux_source_message_id=om_card&botmux_source_wiki_token=Home
GET /api/plugins/lark/v1/open-apis/docx/v1/documents/Plan/raw_content?botmux_source_message_id=om_post
```

Every GET requires `botmux_source_message_id`. For a direct Docx link this is the only parameter on both document GETs. For a Wiki link, first look up the node by `token`. Use the resolved Docx ID in both document paths and include the original node token as `botmux_source_wiki_token` on each. Include the source parameters in any request coalescing key. The host strips them before calling Feishu.

The host reads the source directly with the selected app, checks the actual chat and live link, and verifies any Wiki to Docx mapping. Missing or recalled sources, mismatched links, extra or duplicate parameters and `Range` requests are denied. Plugins cannot serve these reads. The `raw_content` response contains the full text. Callers can truncate it for an excerpt.

### Asking what the host still owes a plugin

A quiet lane receives nothing, so a plugin cannot tell "nothing queued" from "not delivered yet". A plugin with a service token can ask:

```
GET <X-Botmux-Host>/api/plugins/events/v1/lanes
Authorization: Bearer <the plugin's service token>
X-Botmux-Plugin: <plugin id>
X-Lark-App-Id: <app>
→ 200 {"at": <ms>, "throughSeq": <n>, "pending": [{"partition": "…", "events": <n>, "gaps": <n>, "headSeq": <n>, "oldestReceivedAt": <ms>}]}
```

Every event the journal held for this plugin at `at` (sequence numbers up to `throughSeq`) on a lane not listed in `pending` has been delivered and acknowledged, or replaced by a gap the plugin acknowledged; a delivery in flight and a gap not yet taken list their lane. `at` and the list are read in one journal transaction. Only the calling plugin's lanes are shown. Authentication and refusals as in the previous section (`X-Botmux-Denied`, body `lanes_denied:<reason>`); `503` when the journal cannot be read. Older hosts have no such route (404).

### Answering the host's Feishu reads

A plugin can answer the host's own reads (the history before a turn, `botmux history` / `quoted`, chat info, members…) in Feishu's shape, a local mirror for example. The host passes the read on as it is and does **not** wait for the plugin to catch up on anything; when the plugin cannot answer, the host reads Feishu directly and the caller sees what a direct read gives.

**Declare.** Add `larkReads` to the manifest:

```json
"larkReads": { "schemaVersion": 1, "basePath": "/botmux/lark/v1",
  "routes": ["GET /open-apis/im/v1/messages", "GET /open-apis/im/v1/messages/{message_id}"] }
```

`routes` must come from the read list above. See `examples/lark-read-server/`.

**Grant.** `lark.read.serve`, like `turn.input` without `events`, per chat scope. One chat of one bot has at most one read server; with several, the host enables none and logs why. A read server must observe `host.delivery.gap_v1` for the same chats it serves, so it learns of events it will never get; otherwise the host does not enable it. The host resolves which chat a read concerns before sending it: a read whose chat the host cannot name (a message by ID it has not seen, a thread list) goes only to a plugin holding `lark.read.serve` and the gap grant for every chat (`chats: "all"` without `exceptChats`). It will usually also observe the chats' Feishu message events and `host.lark.exchange_v1`, and hold `lark.read` to read through the host on a miss.

**The read the host sends.** `GET <service><basePath><Feishu path>?<Feishu query>` with `Authorization: Bearer <service token>`, `X-Lark-App-Id`, `X-Botmux-Host`, `X-Botmux-Ingress`, `X-Botmux-Deadline-Ms` (the time the plugin has; the host has already kept back time for one direct read, `config.json` → `pluginEvents.readDirectReserveMs`, 5 s by default, at most half), `X-Mirror-Consumer` (who read, for accounting: `botmux:daemon`, `cli:history`, `plugin:<id>`…), `Range` (files) and an optional `X-Botmux-Seen`. No Feishu token is ever sent.

**Trigger messages.** A list read caused by a message (the history before a turn, and `botmux history` with the current turn's message) carries `X-Botmux-Seen: <message ID>`: the reader has seen it, so the answer must not be older. A plugin that does not have that message treats the read as a miss; a message of another chat counts as absent. The host writes a message event to the journal before it handles it, and a chat's events and the host's exchanges share one lane delivered in order, so a plugin that has the trigger message has every message of that chat the host received or sent before it; a stretch lost in delivery reaches it as a gap.

**The answer.** It must look like Feishu: status, `{code,msg,data}` JSON (or a file stream), and every chat in it within the grant. `X-Mirror-Served: local | live | joined | shadow` may be added; the host only counts it. A Feishu business error is passed to the caller as it is.

| Case | What the host does |
|---|---|
| No plugin holds `lark.read.serve` | As before: the same Feishu requests |
| User-token reads, writes, routes not in `routes`, the plugin runtime's own reads | Direct |
| Reads whose purpose is to find changes no event carried (read-back after an edit, late-mention re-check, message-listener polling, reconnect recovery) | Direct; the answer is copied to the plugin as an exchange (`direct: live`) |
| Plugin offline, too slow, answer not Feishu-shaped (including `code: 0` without the `data` the route needs) or naming a chat outside its grant | Drop the answer; read directly with the time kept back (`direct: fallback`) |
| The caller gave up | Cancelled; not a plugin failure, no direct read |
| `502` with `X-Mirror-Upstream: unreachable` (Feishu was out of reach when the plugin read through the host) | The caller gets the network error; no second read |
| `502` with `X-Mirror-Upstream: host-unreachable` | Direct |
| 5 failures in a row (no connection, timeout, dropped answer) | Direct for 30 s, then try again |

**Continuation tokens.** A list page the plugin answered itself uses `page_token` = `bmx1.` + base64url (no padding) of `{v:1, ct:'chat'|'thread', cid, sort, t, g, st, et, ps}`. `t` is the `create_time` (ms) of the last item given, `g` the IDs of given items whose `create_time` is exactly `t`, `st`/`et` the request's time window (seconds), `ps` the page size. The continuation is the items after `t` in sort order within the window, plus those at `t` not in `g`. When the plugin is gone mid-pagination, the host turns it into Feishu reads: a chat container with a time window from `t`, a thread container (no time window in Feishu) listed again from its start; either way skipping what was given, asking Feishu only for the rows still missing, paging until it has `ps` items or the list ends, and returning Feishu's own `page_token`. A thread relist that hits its page limit before reaching the position answers 503 (retryable), never an empty page that looks like the end. A token is bound to its list (container, sort); used on another list it answers 400. Every direct path (no read server, a live read, a CLI without its daemon) translates it; `bmx1.` never reaches Feishu. A token without `bmx1.` is Feishu's.

**CLI.** Reads in a CLI process (`botmux history`, `quoted`, …) go through the daemon (trusted local IPC) when the bot has a read server, carrying the current turn's message ID when a message opened the turn. Without a daemon, or in a read-isolated session, the CLI reads Feishu directly as before.

### Feishu slash commands

A plugin can register its own Feishu commands. For example, `/work-bind status` in a chat does not go to the CLI; it goes straight to the plugin's Host Service, and Botmux posts the plugin's text or card reply back to the chat.

**Declare**: ship `dist/commands/index.json`; the plugin must have a Host Service:

```json
{
  "schemaVersion": 1,
  "endpoint": "/botmux/commands/v1",
  "commands": [
    { "name": "/work-bind", "description": "Bind or view this chat's work item" }
  ]
}
```

- `name` must be a lowercase `/xxx` (letters, digits, `:` `_` `-`), 1–16 per plugin, no duplicates;
- it can't reuse a Botmux built-in or CLI passthrough command (such as `/help`, `/close`, `/compact`); that is rejected at install time;
- `description` is optional, up to 120 characters, and is listed in the "🧩 Plugin commands" section at the end of `/help`;
- `endpoint` is a relative path. Botmux builds `http://127.0.0.1:<port><endpoint>` itself, so the Service definition **must set a fixed `port`**.

**What users see:**

- the sender must be allowed to talk to this Bot; no session is created, nothing goes to the CLI, and no quota is used;
- in a regular group that requires @-mentioning the Bot (see [Mention mode](/en/mention-mode)), plugin commands need the @ too;
- if two enabled plugins declare the same command, it is disabled and the Bot replies that multiple plugins declared it;
- if the Bot's `customPassthroughCommands` has the same name, passthrough wins;
- if the plugin service is offline, times out (10 seconds), or returns something invalid, the Bot replies that the plugin command is unavailable; it never falls back to sending the message to the CLI;
- enabling or disabling a plugin takes effect on the next message, no restart needed.

**Request and response**: Botmux sends a `POST` to the endpoint with `Authorization: Bearer <token>` (the token is in the Service's `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` environment variable, shared with card callbacks). It is sent once, with no retry:

```json
{
  "schemaVersion": 1,
  "eventId": "om_xxx",
  "larkAppId": "cli_xxx",
  "command": "/work-bind",
  "args": "status",
  "chat": { "chatId": "oc_xxx", "chatType": "group", "anchor": "om_xxx" },
  "sender": { "openId": "ou_xxx", "unionId": "on_xxx" },
  "privileges": { "canOperate": true, "canTalk": true },
  "locale": "zh"
}
```

- `eventId` is the triggering message ID; use it for idempotency;
- `args` already has the command name stripped;
- `privileges` is computed by the host on the spot: `canOperate` means the sender can manage this Bot, `canTalk` means they can talk to it. **Use only this for authorization**; never infer identity or permissions from `args`.

The plugin replies:

```json
{ "schemaVersion": 1, "reply": { "text": "Bound" } }
```

`reply` can be `{ "text": "…" }` (up to 4000 characters), `{ "card": { … } }`, or omitted (no reply). Button callbacks in the card may only use actions this plugin declared in `card-actions`.

### Card button callbacks

Buttons on cards the plugin sends can be handled by the plugin when clicked.

**Declare**: ship `dist/card-actions/index.json`; it also needs a Host Service with a fixed `port`:

```json
{
  "schemaVersion": 1,
  "endpoint": "/botmux/card-actions/v1",
  "actions": ["my-plugin.confirm"],
  "actionPrefixes": ["my-plugin."]
}
```

- Provide at least one of `actions` (exact match), `actionPrefixes` (prefix match), or `"microFeedback": true`; selectors must not overlap Botmux's own button actions or the reserved `botmux.micro_feedback.` namespace;
- A proactive plugin that only needs the standard accept / snooze / dismiss / correct feedback can declare just `"microFeedback": true` with no custom selector; clicks route back to it by card-sender provenance, so several such plugins can coexist on one Bot;
- a button's action name comes from its `value.action`, falling back to the button's `name`;
- to send a card with plugin buttons from a session: `botmux send --plugin-card-action my-plugin --card-file card.json` (only together with `--card-file` / `--card-json`).

On click, Botmux `POST`s the operator, card context, button value, and form values to the endpoint (same Bearer token), along with host-computed `privileges`. The plugin can reply:

```json
{
  "schemaVersion": 1,
  "ack": {
    "toast": { "type": "success", "content": "Confirmed" },
    "card": { "schema": "2.0", "body": {} }
  }
}
```

`toast` is a short notice after the click (`success` / `info` / `warning` / `error`); `card` updates the card in place. Both are optional. The plugin must still check `privileges` on every click; permission at send time is not authorization at click time.

### Webhooks

A plugin can declare external webhook routes to receive HTTP `POST` callbacks directly through the Dashboard's existing HTTPS tunnel or public endpoint and have them forwarded to its local Host Service.

**Declare**: ship `dist/webhooks/index.json`; the plugin must have a Host Service with a fixed `port` (plugins without this file expose no webhook routes by default):

```json
{
  "schemaVersion": 1,
  "maxBodyBytes": 1048576,
  "routes": [
    { "path": "/events" },
    { "path": "/hooks", "prefix": true, "endpoint": "/internal/hooks", "maxBodyBytes": 524288 }
  ]
}
```

- `routes` accepts 1–32 entries; each `path` must start with `/`, contain no trailing `/`, `//`, `\`, whitespace, or `.`/`..` segments, and be unique;
- `prefix: true` (optional) matches exact `path` or any segment-bounded `path/*` subpath (exact matches take precedence, followed by longest prefix); omit for exact match only;
- `endpoint` (optional) maps the upstream path on the plugin's loopback server; when omitted, the matched request path is preserved (prefix routes append the matched suffix and raw query string); prefix routes cannot map `endpoint` to `/`, and no webhook route may overlap `/botmux/*`, `commands.endpoint`, or `card-actions.endpoint`;
- `maxBodyBytes` (optional) sets the payload byte limit at contribution or per-route level; defaults to `1048576` (1 MiB) with a hard ceiling of 5 MiB; oversized payloads return `413`.

**Endpoint and forwarding contract**: external senders `POST` to `/webhook/plugin/<plugin-id><path>` (mounted before Dashboard authentication):

- Only `POST` is allowed (other methods return `405`); uninstalled plugins or undeclared routes return `404`; stopped services or missing loopback tokens fail closed with `503`; path traversal or invalid framing returns `400`; rate-limited bursts return `429`;
- **Byte-exact raw body fidelity**: the host never JSON-parses/re-serializes the payload and never decompresses `Content-Encoding`, forwarding the exact raw request bytes and external headers (including signature headers) directly to `127.0.0.1:<port>` over `node:http`;
- The host strips external `Cookie`, `x-botmux-*`, and hop-by-hop headers, injects the dedicated webhook loopback token `Authorization: Bearer <BOTMUX_PLUGIN_WEBHOOK_TOKEN>` (preserving any incoming `Authorization` header in `x-botmux-webhook-forwarded-authorization`), and adds `x-botmux-webhook-plugin-id`, `x-botmux-webhook-route`, and `x-botmux-webhook-original-path`;
- **Security boundary**: Botmux core stays vendor-neutral and does not implement third-party signature schemes. The plugin service must verify both: (1) `Authorization: Bearer <BOTMUX_PLUGIN_WEBHOOK_TOKEN>` to confirm host origin (isolated from `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` used by internal callbacks and the Dashboard proxy), and (2) the external webhook signature (e.g. constant-time HMAC-SHA256 over the raw body bytes) and replay protection.

## Local build and acceptance

During development:

```bash
npm install
npm test

botmux plugin install . --link
botmux plugin enable my-plugin
botmux my-plugin:hello
```

`--link` is for local directories only; it links the plugin runtime directory to your project's `dist/`. You still need to rebuild after editing source. After adding or removing contribution entries, run `plugin install` again so Botmux rescans.

Before publishing, verify again with a real tarball:

```bash
npm ci
npm test
npm pack --dry-run
npm pack

botmux plugin install "file:/absolute/path/plugin-package.tgz"
botmux plugin enable my-plugin
botmux plugin service start my-plugin   # skip if there is no Service
botmux plugin service status
```

The point is not "it runs inside the repo" but that the extracted `dist/` works on its own, without the source tree or `node_modules`.

## Publish to npm

1. Fill in repository metadata and confirm the package name is in an npm scope you control:

   ```json
   {
     "repository": {
       "type": "git",
       "url": "git+https://github.com/your-org/botmux-plugin-my-plugin.git"
     },
     "homepage": "https://github.com/your-org/botmux-plugin-my-plugin#readme",
     "bugs": {
       "url": "https://github.com/your-org/botmux-plugin-my-plugin/issues"
     }
   }
   ```

2. Check that you are logged in (for an existing package you can also confirm owners with `npm owner ls <package>`; before the first publish the package doesn't exist yet and that returns 404, so skip it):

   ```bash
   npm whoami --registry=https://registry.npmjs.org/
   ```

3. Publish the scoped public package:

   ```bash
   npm publish --access public --registry=https://registry.npmjs.org/
   ```

   Publishing must satisfy the account or package 2FA policy. For long-running CI, prefer npm Trusted Publishing (OIDC) over storing long-lived write tokens. If your account uses a security key/passkey and an older npm CLI only asks for an OTP, use a current CLI temporarily; it prints a browser confirmation link:

   ```bash
   npx --yes npm@latest publish --access public --registry=https://registry.npmjs.org/
   ```

4. Verify after publishing:

   ```bash
   npm view @your-org/plugin-my-plugin@1.2.3 \
     version dist.tarball dist.shasum dist.integrity \
     --json --registry=https://registry.npmjs.org/

   npm view @your-org/plugin-my-plugin dist-tags \
     --json --registry=https://registry.npmjs.org/
   ```

Published npm versions can't be overwritten; every fix needs a new version number.

## Register in the Plugin Market

### The Market and npm are separate

The Botmux Plugin Market (`https://github.com/botmux-ai/plugin-market`) is a standalone static repository. It only stores discovery metadata, hosts no code, and is not a security endorsement.

- Publishing to npm does **not** register the plugin in the Market;
- Botmux currently does **not** read the Market index when installing: `botmux plugin install <short-id>` just expands to `@botmux-ai/plugin-<short-id>` by convention, so registered third-party plugins still need their full package name;
- `botmux plugin search`, `info`, `register`, and `publish` are not implemented yet;
- `compatibility.botmux` in a Market entry is metadata only; the installer doesn't check it.

### Submit an entry

Make sure the npm package is publicly readable first. External contributors fork the Market repository:

```bash
gh repo fork botmux-ai/plugin-market --clone
cd plugin-market
git switch -c register-my-plugin
```

Add `plugins/my-plugin.json`:

```json
{
  "id": "my-plugin",
  "package": "@your-org/plugin-my-plugin",
  "displayName": "My Plugin",
  "description": "One sentence on what problem the plugin solves.",
  "repo": "https://github.com/your-org/botmux-plugin-my-plugin",
  "docs": "https://github.com/your-org/botmux-plugin-my-plugin#readme",
  "categories": ["mcp", "productivity"],
  "compatibility": {
    "botmux": ">=3.8.0"
  }
}
```

| Field | Rule |
| --- | --- |
| `id`, `package`, `displayName`, `description`, `repo`, `categories`, `compatibility.botmux` | Required |
| `docs` | Optional |
| `repo`, `docs` | Must be HTTPS URLs |
| `categories` | Each matches `^[a-z][a-z0-9-]{0,31}$`, no duplicates |
| `package` | With the official scope it must be exactly `@botmux-ai/plugin-<id>` |

`>=3.8.0` is only a placeholder. Fill in the minimum version based on the Botmux capabilities your plugin uses and the versions you tested.

Build the index, validate, and open a PR:

```bash
npm install
npm run build
npm test

git add plugins/my-plugin.json index.json
git commit -m "feat: register my-plugin"
git push -u origin register-my-plugin
gh pr create \
  --repo botmux-ai/plugin-market \
  --head YOUR_GITHUB_USER:register-my-plugin
```

Replace `YOUR_GITHUB_USER` with your GitHub username. The PR must include **both** the entry file and the regenerated `index.json`; running only `npm test` without `npm run build` fails validation when the index is stale.

## Security and release checklist

Installing a plugin means trusting its code:

- npm installs may run package lifecycle scripts;
- CLI, MCP, Dashboard, and Service code all run with the permissions of the system user running Botmux;
- in production, install only packages from trusted publishers, pin exact versions, and verify registry integrity;
- never pack tokens, cookies, private keys, browser profiles, logs, or user data into `dist/`;
- don't let `dist/` depend on repo source, the development directory, or undeclared global packages;
- Market registration is a discovery channel, not a substitute for code review.

Before publishing, confirm:

- [ ] `npm ci && npm test` passes;
- [ ] `dist/` is self-contained and runs without the source tree or `node_modules`;
- [ ] `npm pack --dry-run` contains no sensitive files;
- [ ] the manifest and every contribution entry pass validation;
- [ ] the Service export's `mode` matches the manifest; a fixed `port` is set if you use slash commands, card callbacks, or webhooks;
- [ ] both the local directory and the real tarball were installed and checked;
- [ ] after publishing, version, dist-tag, and integrity were verified;
- [ ] the Market entry passed `npm run build && npm test`, and the PR includes both the entry file and `index.json`.

## References

- [Botmux source](https://github.com/deepcoldy/botmux)
- [Official plugin template](https://github.com/botmux-ai/botmux-plugin-template)
- [Botmux Plugin Market](https://github.com/botmux-ai/plugin-market)
- [Agent Chrome plugin example](https://github.com/botmux-ai/botmux-plugin-agent-chrome): a complete example that packs MCP, Skill, and Service into one plugin with per-session isolation
- [npm: Creating and publishing scoped public packages](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages/)
- [npm: Trusted publishing](https://docs.npmjs.com/trusted-publishers/)
