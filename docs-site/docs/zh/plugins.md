# 插件（Plugin）开发与发布

Botmux 插件就是**一个 npm 包**。装上之后，它可以给 Agent 加 Skill 和 MCP 工具，给 `botmux` 命令行加子命令，给 Dashboard 加页面，跑一个常驻的后台服务，还能注册飞书里的 `/斜杠指令` 和卡片按钮。

先看你要做什么：

| 我想… | 看这里 |
| --- | --- |
| 装一个现成的插件、给某个 Bot 开启 | [安装和管理插件](#安装和管理插件) |
| 从零写一个插件 | [五分钟上手](#五分钟上手) → [开发各类扩展](#开发各类扩展) |
| 把插件发到 npm、登记到插件市场 | [发布到 npm](#发布到-npm) → [登记插件市场](#登记插件市场) |

> 安装第三方插件就等于信任它的作者：插件代码以运行 Botmux 的系统用户身份执行。Dashboard 的确认安装会跳过 npm 生命周期脚本；普通 CLI 安装仍可能运行这些脚本。只装你信得过的包，目录收录不代表安全背书。

## 插件能提供什么

插件按**固定目录**交付能力，Botmux 安装时自动扫描，不需要额外注册。所有入口都在构建产物 `dist/` 里：

| 能力 | 用途 | 安装后入口（相对 `dist/`） |
| --- | --- | --- |
| Skill | 给 Agent 的操作说明 | `skills/<name>/SKILL.md` |
| MCP | 给 Agent 的工具（每个插件最多一个 server） | `mcp/index.json` |
| CLI 命令 | `botmux <命令>` 形式的运维入口 | `cli/index.js` + `cli/commands.json` |
| Dashboard 页面 | Dashboard 里的插件专属页 | `dashboard/index.js` |
| Dashboard 设置 | 插件页读写配置的服务端适配器（可选） | `server/settings.js` |
| Host Service | 常驻后台进程，比如本地 HTTP 服务 | `service/index.js` |
| 飞书斜杠指令 | 群里发 `/xxx` 直接交给插件处理 | `commands/index.json`（需要 Host Service） |
| 卡片按钮回调 | 插件发的卡片，按钮点击交给插件处理 | `card-actions/index.json`（需要 Host Service） |
| 外部 Webhook | 接收外部系统的 HTTP `POST` 回调并原样转发给插件服务 | `webhooks/index.json`（需要 Host Service） |

没有通用的 daemon/worker 钩子。长期运行的逻辑放进 Host Service，给 Agent 的能力放进 MCP 或 Skill，给人用的运维入口放进 CLI 命令。

## 五分钟上手

开发插件需要 **Node.js 22+**，并且 `npm` 在 `PATH` 里：生成器会用 npm 搭脚手架、装依赖、跑测试。（这只是开发插件的要求，Botmux 本身是自包含二进制，不需要 Node，见 [快速接入](/quickstart)。）

```bash
# 1. 装好 botmux（任选一种）
curl -fsSL https://raw.githubusercontent.com/deepcoldy/botmux/master/install.sh | sh
# npm install -g botmux@latest

# 2. 生成插件项目
botmux plugin init my-plugin
cd botmux-plugin-my-plugin

# 3. 以开发模式安装并启用
botmux plugin install . --link
botmux plugin enable my-plugin

# 4. 试一下示例命令
botmux my-plugin:hello
```

`plugin init` 会基于官方模板生成项目，并自动跑完 `npm install`、`npm test`（`git init` 尽力而为，失败不影响）。默认得到：

| 项 | 默认值 |
| --- | --- |
| 目录名 | `botmux-plugin-my-plugin` |
| npm 包名 | `@botmux-ai/plugin-my-plugin` |
| Plugin ID | `my-plugin` |
| CLI 命令前缀 | `my-plugin:` |
| 示例 | 每种基础扩展各一个 |

`@botmux-ai` 是官方 npm 组织。你没有这个 scope 的发布权限时，把 `package.json` 的 `name` 改成你自己的包名，比如 `@your-org/plugin-my-plugin`。Plugin ID 可以保持 `my-plugin`，但安装第三方包时要写完整包名。

## 安装和管理插件

### 安装

```bash
# 第三方包：写完整包名，建议固定精确版本
botmux plugin install @your-org/plugin-my-plugin@1.2.3

# 官方短 ID：自动展开为 @botmux-ai/plugin-my-plugin
botmux plugin install my-plugin

# 本地目录或打好的 tarball
botmux plugin install ./path/to/plugin
botmux plugin install "file:/absolute/path/plugin-package.tgz"
```

安装只做三件事：下载、校验 manifest、扫描扩展入口并把 `dist/` 存到 `~/.botmux/plugins/<id>/`。**安装不会执行插件代码，也不会启动 Service**。

### 启用：选择对哪些 Bot 生效

安装后还要启用，插件才会出现在会话里：

```bash
# 机器默认：对所有 Bot 生效（包括以后新加的 Bot）
botmux plugin enable my-plugin

# 只对某个 Bot 生效；all = 给当前所有 Bot 各写一份
botmux plugin enable my-plugin --bot <name|index|all>

# 关闭
botmux plugin disable my-plugin
botmux plugin disable my-plugin --bot <name|index|all>
```

- 不带 `--bot` 就是机器默认作用域（写在 `~/.botmux/config.json` 的 `plugins`），不需要 `--global`。
- 按 Bot 启用写在 `bots.json` 对应 Bot 的 `plugins` 字段，和机器默认是**叠加**关系。
- 已经在机器默认启用的插件，要先关掉机器默认，才能按 Bot 单独配置。
- **启用、禁用或更新后，请新开一个会话**。已在运行的 CLI 不会热加载新的 Skill/MCP。飞书斜杠指令例外：下一条消息就生效。

`botmux plugin list` 查看已安装插件和机器默认是否启用。

### 在 Dashboard 里管理

Dashboard 侧栏的「插件」页有「已安装」和「发现」两个视图，沿用 Dashboard 的深浅主题。

- 「已安装」支持搜索和来源筛选，默认显示名称、介绍、适用范围、启用状态和管理入口。
- 「管理」保留机器默认、按 Bot 启用、插件设置与侧栏固定；技术能力、包信息和后台服务控制收进默认折叠的「高级设置」。
- 「发现」读取 [插件目录](https://github.com/botmux-ai/plugin-market)，支持搜索、详情和安装。目录暂不可达时显示缓存或明确的不可用状态。
- 安装前展示 npm 包名、精确版本和 SHA-512 完整性。确认只对当前管理身份有效，五分钟过期；期间插件记录改变、被替换或管理凭证失效，需要重新确认。安装不会自动启用插件。
- 卸载前必须关闭全部启用范围并停止后台服务，再确认所卸载的软件包与版本。确认后的检查还会在实际落盘前重做。

安装和卸载只开放给本机管理身份，并校验 CSRF。目录浏览与安装依赖网络，安装还要求 `npm` 和 `tar` 在 `PATH` 中。插件包必须预先构建 `dist/`，不能依赖安装脚本生成运行时文件。

插件卡片的介绍来自 npm `package.json` 的 `description`；可选的 `botmux.audience` 用于显示适用人群或前提条件。这些字段只是展示信息，不能代替插件自身的鉴权检查。

插件自带的页面在 `#/plugins/<plugin-id>`。更多 Dashboard 说明见 [Dashboard](/dashboard)。

### 管理 Host Service

```bash
botmux plugin service status
botmux plugin service start my-plugin      # 或 --all
botmux plugin service stop my-plugin
botmux plugin service restart my-plugin
```

Service 有两种模式（在 manifest 里声明）：

| 模式 | 行为 |
| --- | --- |
| `manual`（默认） | 只在你显式 `plugin service start` 时启动 |
| `auto` | `botmux start` / `botmux restart` 时自动确保在线 |

- `botmux stop` 默认**保留**插件 Service；`botmux stop --with-plugin` 才会一起停掉 auto Service。
- `botmux restart` 默认不先停 auto Service，`botmux restart --with-plugin` 会先停再启动。
- Service 由 Botmux 内置的 supervisor 托管，不需要另装 PM2。日志在 `~/.botmux/plugin-supervisor/logs/<plugin-id>-out.log` 和 `-err.log`。

### 更新和卸载

更新就是重新 install 一个新版本。插件有 Service 时要先停掉，Botmux **不会**在安装、更新、卸载时帮你隐式停止 Service，Service 还在跑会直接报错：

```bash
botmux plugin service stop my-plugin
botmux plugin install @your-org/plugin-my-plugin@1.2.4
botmux plugin enable my-plugin
botmux plugin service start my-plugin
```

卸载：

```bash
botmux plugin service stop my-plugin
botmux plugin uninstall my-plugin
```

卸载会清掉所有作用域的启用记录，并删除整个 `~/.botmux/plugins/<id>/`（包括插件配置），需要保留请先备份。还有其他已启用插件依赖它时，卸载会被拒绝。帮助里的 `--force` 目前绕不过依赖检查和 Service 保护。

### 按 Bot 调整插件 MCP 的运行参数

想给某个 Bot 的插件 MCP 换一套环境变量或单独设超时，在 [bots.json](/bots-json) 里给这个 Bot 加 `pluginRuntime`：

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

| 字段 | 说明 |
| --- | --- |
| `env` | 只注入这个 Bot 下该插件的本地 stdio MCP 进程，不会进入模型 CLI 的环境 |
| `toolTimeoutMs` | 这个插件每次工具调用的总超时（毫秒，正整数）；不填用 MCP SDK 默认值 |

机器级上限在 `~/.botmux/config.json` 的 `mcpGatewayMaxToolTimeoutMs`，默认 `600000`（10 分钟）。`toolTimeoutMs` 不能超过这个上限，超过时新会话准备插件环境会报错。改完后在下一次 CLI 冷启动或新会话里生效。

## `package.json` 与 manifest

插件根目录的 `package.json` 既是 npm 包描述，也是插件 manifest（`botmux` 字段）。完整示例：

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

安装时会校验：

- `version` 是合法 SemVer；
- `keywords` 里有 `botmux-plugin`；
- `botmux.id` 符合 `^[a-z][a-z0-9._-]{0,63}$`；
- 包里有 `dist/` 目录；
- `service.mode` 只能是 `manual` 或 `auto`（不写默认 `manual`）；
- 每个扩展入口都存在且格式正确。

`botmux.dependencies.plugins` 只写 Plugin ID，不支持版本范围。启用插件时，它依赖的插件必须已安装，并且在同一作用域已启用；还被别的已启用插件依赖的插件，不能禁用或卸载。

建议把 `files` 限制为 `dist/`，发布前用 `npm pack --dry-run` 检查。npm 仍会自动带上 `package.json`、README 和 LICENSE，这些文件也要确认没有敏感信息。

## 开发各类扩展

### CLI 命令

`src/cli/index.js` 默认导出一个「命令名 → handler」的对象。官方模板构建时会同时生成 `dist/cli/index.js` 和命令索引 `dist/cli/commands.json`：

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

用户直接 `botmux my-plugin:hello [参数...]` 调用。

- 命令名要符合 `^[a-z][a-z0-9._:-]{0,63}$`。Botmux 不会自动加命名空间，两个已启用插件有同名命令时会直接报冲突，所以统一用 `<plugin-id>:` 做前缀。
- `run` 返回字符串会打印出来，返回数字会作为退出码。
- 在宿主终端里运行时，只查找**机器默认**启用的插件；在 Agent 会话里运行时，按当前会话启用的插件查找。

`ctx` 里可以用：

- `pluginId`、`pluginDir`、`packageName`、`version`、`manifest`、`args`；
- `api.logger`、`api.resolve(relativePath)`；
- `api.config.get/set/replace`：读写插件私有配置 `~/.botmux/plugins/<id>/config.json`；
- `api.settingsPath`。

### Skill

开发时写在 `skills/<skill-name>/SKILL.md`，构建后必须在 `dist/skills/<skill-name>/SKILL.md`。

启用或更新后，已经在跑的 Agent 不会热加载新 Skill。新开一个会话，Botmux 会为这个 CLI 进程重新生成插件和 Skill 快照。

### MCP

每个插件最多提供一个 MCP server，在 `dist/mcp/index.json` 里声明。支持两种传输方式。

本地进程（stdio）：

```json
{
  "transport": "stdio",
  "command": ["node", "./mcp/server.js"],
  "env": {}
}
```

远程 HTTP（Streamable HTTP）：

```json
{
  "transport": "streamable-http",
  "url": "https://example.com/mcp",
  "headers": {}
}
```

注意事项：

- 只支持 `stdio` 和 `streamable-http`；
- MCP 名字自动用 Plugin ID，不用另写 `name`；
- `./...` 路径相对安装后的 `dist/`；
- 不支持 `${VAR}` 这类字符串模板；需要按 Bot 换参数时用上面的 [`pluginRuntime`](#按-bot-调整插件-mcp-的运行参数)；
- 本地 MCP 的运行依赖要打包进 `dist/`，不要依赖开发目录的 `node_modules`；
- 不要把真实 token、Cookie 或密钥写进包里，运行时从受控环境或插件私有配置读取。

Botmux 通过统一的 MCP Gateway 把当前会话启用的所有插件 MCP 聚合给 Agent。不同插件的工具重名时，Gateway 会自动加前缀区分。插件集合和凭证快照按 CLI 进程固定，改了启用状态或配置要新开会话。

Codex（`codex`）和 Codex App（`codex-app`）使用同一个 Codex 目录时，共用 `config.toml` 中的 `[mcp_servers.botmux]` 入口。每个会话通过自己的 Gateway 连接调用插件，无需为 Codex App 单独注册 MCP 服务器。

#### 可信调用身份

当一轮对话由真实飞书用户触发时，Gateway 在转发 `tools/call` 时会附上一份**由宿主盖章、模型伪造不了**的调用身份，方便插件按人做权限控制或审计。

**在哪里读：**

- MCP 请求的 `_meta.botmuxTrustedCaller`（stdio 和 streamable-http 都有）。常用字段：

  | 字段 | 含义 |
  | --- | --- |
  | `requestUserOpenId` / `requestUserUnionId` | 触发这一轮的用户 |
  | `requestLarkAppId` | 当前 Bot 的飞书应用 ID |
  | `senderType` | `user` 或 `bot`：这一轮是真人还是另一个 Bot 发起的；判断不出来时不带 |
  | `source` / `taskId` | 不带 `source` = 普通的飞书消息；`schedule_creator` = 定时任务以其创建者/认领人身份运行（`taskId` 是任务 ID）；`failed_turn_recovery` = 自动重试一轮失败的请求，不代表有新的人工操作 |
  | `turnId` / `dispatchAttempt` | 这一轮的标识和投递次数，可用于幂等 |

- streamable-http 还会带请求头：`x-botmux-trusted-open-id`、`x-botmux-trusted-union-id`、`x-botmux-trusted-app-id`，以及 `x-botmux-turn-id`、`x-botmux-dispatch-attempt`。请求头里**没有** `source`、`taskId`、`senderType`，需要这些信息时读 `_meta`。

**怎么用才安全：**

- **只信带 `botmux` 命名空间的键。** Gateway 转发前会无条件删掉模型自己塞进 `_meta` 的、以 `botmux` 开头的键，以及传入的 `x-botmux-trusted-*` 头，所以模型冒充不了别人。
- 不要读裸键（比如没有命名空间的 `requestUserUnionId` 或自定义的 `trustedCaller`）当身份，这些键不在清理范围，模型可以随便填。
- 不是每一轮都有用户身份：拿不到发送者 ID 的轮次不会带 `requestUserOpenId` / `requestUserUnionId`（`botmuxTrustedCaller` 里可能只有 `turnId`）。对「没有这些用户字段」要 **fail-closed**（拒绝需要身份的操作），不要退回去用模型自报的值。
- 要确认「这是真人刚刚发起的」，就检查 `senderType === "user"` 并且没有 `source`。
- 身份由宿主按轮注入。不要把它展示给用户，也不要和传输 token 一起写进日志。

#### 敏感结果不经过模型

有些工具结果（比如业务数据、报表文件）不适合交给模型。本地 stdio MCP 可以在工具返回的 `_meta.botmuxHostDelivery` 里声明一份结果，由 Botmux 直接交付给发起人：

```json
{
  "schemaVersion": 1,
  "deliveryId": "report-20261105-0001",
  "markdown": "## 本月报表\n…",
  "files": [{ "path": "report.xlsx" }]
}
```

- 群里会出现一张「结果已生成」卡片，点「查看或下载」进入宿主提供的受控页面，**只有这次请求的发起人能看**，入口有有效期；
- 模型只拿到一个回执（`delivered`、`deliveryId`、`fileCount`），看不到原始结果；
- 附件必须放在 `~/.botmux/plugins/<id>/outbound/` 下，交付成功后源文件会被删除；最多 8 个文件，单个 ≤ 8 MiB、总计 ≤ 16 MiB；
- 只对本地 stdio MCP 开放，并且这一轮必须带有真人的可信身份；条件不满足时工具调用直接报错。
- `botmuxTrustedCaller.hostCapabilities` 包含 `result_delivery_v1` 时表示当前宿主支持这个能力。

### Dashboard 页面

`src/dashboard/index.js` 默认导出一个组件：

```js
export default function PluginDashboard({ pluginId, api }) {
  return `Dashboard loaded for ${pluginId}`;
}
```

页面路由固定为 `#/plugins/<plugin-id>`。`api` 提供：

| 方法 | 作用 |
| --- | --- |
| `react` | 宿主的 React 实例，请复用它，不要再打包一份 React |
| `getServiceStatus()` | 查看本插件 Service 的状态 |
| `startService()` / `stopService()` / `restartService()` | 控制本插件 Service |
| `getSettings()` / `saveSettings(value)` | 通过设置适配器读写配置 |
| `serviceFetch(path, init?)` | 经 Dashboard 管理员鉴权与 CSRF 校验的同源代理请求本插件本地 HTTP Service（`/api/plugins/<plugin-id>/service/...`），远程 HTTPS 隧道下也能直接调用 |
| `listBots()` | 列出可管理的 Bot |

**通过 `serviceFetch` 调用本地 Host Service**：当用户通过远程 HTTPS 隧道打开 Dashboard 时，浏览器无法直连 `127.0.0.1:<port>`。插件前端调用 `api.serviceFetch('/status')` 或 `api.serviceFetch('/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(...) })`：

- 宿主自动把相对路径归一化到 `/api/plugins/<plugin-id>/service/...`（拒绝绝对 URL、`//` 与 `..` 路径穿越），携带同源会话凭证、`redirect: 'manual'` 与 `x-botmux-csrf`；
- Dashboard 服务端校验管理员身份（`canManageHost`）、阻断顶层文档导航、对 `POST`/`PUT`/`PATCH`/`DELETE` 强制同源 + CSRF 校验（对 `GET`/`HEAD` 同样拦截跨站/同站非同源请求），并禁止代理访问内部宿主回调路径（`/botmux/*`、`card-actions` 与 `commands` 的 `endpoint`），再经 `node:http` 直连 `127.0.0.1:<port>`（绕过环境代理），剥离浏览器 Cookie/CSRF 头并自动注入 `Authorization: Bearer <BOTMUX_PLUGIN_CARD_ACTION_TOKEN>`；
- 支持 JSON、二进制、`FormData` 与 SSE 流式响应，且不占用 `withPluginServiceLock`；上游若使用 SSE，请每 15–25 秒发送 `: keepalive\n\n` 心跳以防反代空闲超时；
- 响应头会自动清除 `Set-Cookie`/`Access-Control-*` 并附加 `Content-Security-Policy: default-src 'none'; sandbox`、`X-Content-Type-Options: nosniff`；上游返回 `401` 时不会触发 Dashboard 自身的重登弹窗。

**设置适配器**：要用 `getSettings` / `saveSettings`，插件需要提供 `dist/server/settings.js`，同时导出两个函数：

```ts
export function getSettings(api: { config: PluginConfigApi }): unknown | Promise<unknown>;
export function saveSettings(api: { config: PluginConfigApi }, value: unknown): unknown | Promise<unknown>;
```

- 注入的 `api` **只有 `config`**：`get(key?)`、`set(key, value)`、`replace(object)` 和 `path`。没有 `logger`、`resolve`、`settingsPath`。
- 只挑能在浏览器里展示的字段返回，不要原样回传 `config.json` 或敏感信息。
- 返回值要能 JSON 序列化；返回 `null`/`undefined` 时浏览器收到 `{ "ok": true }`。
- 错误码：请求 JSON 不合法 → 400；插件不存在或没有适配器 → 404；方法不支持 → 405；保存时插件刚被更新或替换 → 409 `plugin_settings_stale`，刷新后重试；适配器抛错、导出不对或结果无法序列化 → 500，错误码统一为 `plugin_settings_failed`，不会暴露原始异常。
- 安装扫描时不会执行适配器代码，导出是否正确在请求时才检查。

Dashboard 代码运行在安装 Botmux 的系统用户权限范围内。不要把敏感配置渲染进页面或打到浏览器日志里。

### Host Service

要提供 Service，下面两条缺一不可：

- `package.json` 里有 `botmux.service.mode`；
- `dist/service/index.js` 存在。

示例：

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

- `pm2` 这个字段名只是为了兼容老插件保留的，实际由 Botmux 内置 supervisor 解析，不需要装 PM2。支持 `script`、`args`、`cwd`、`env`、`autorestart`、`killTimeoutMs`、`watchDelayMs`。
- 导出里的 `mode` 如果写了，必须和 manifest 一致。
- `urls()` 拿到的 `host` 已经是能直接拼进 URL 的格式（IPv6 自带方括号）。
- Service 进程会拿到以下宿主环境变量（由宿主强制覆盖，无法通过 `pm2.env` 伪造）：
  - `BOTMUX_PLUGIN_ID`：插件 ID；
  - `BOTMUX_PLUGIN_DIR`：运行时目录（`~/.botmux/plugins/<id>/dist`）；
  - `BOTMUX_PLUGIN_HOME`：插件私有主目录（`~/.botmux/plugins/<id>`）；
  - `BOTMUX_DATA_DIR`：当前实际生效的 Botmux 数据目录（按 `SESSION_DATA_DIR` > `~/.botmux/.data-dir` > `~/.botmux/data` 解析），无需硬编码 `~/.botmux`；
  - `BOTMUX_BIN`：当前可直接执行的 `botmux` CLI 入口绝对路径（独立二进制版指向二进制本身，源码/开发态指向当前 wrapper），无需依赖 `PATH`；
  - `PORT`、`BOTMUX_PLUGIN_CARD_ACTION_TOKEN` 与 `BOTMUX_PLUGIN_WEBHOOK_TOKEN`：当插件声明了 `commands`、`card-actions` 或 `webhooks` 时必须提供固定 `port`，宿主自动注入 `PORT` 与每插件独立的 43 字符回环 Bearer Token（其中 `webhooks` 使用独立的 `BOTMUX_PLUGIN_WEBHOOK_TOKEN`，与内部宿主回调/Dashboard 代理使用的 `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` 隔离）；仅声明了有效 `port`（供 Dashboard `serviceFetch` 代理）的 HTTP 服务同样会自动获得 `BOTMUX_PLUGIN_CARD_ACTION_TOKEN`。
- 用单文件版 Botmux 时，JS 脚本由它内嵌的 Bun 执行，不需要另装 Node。
- 用 `--link` 开发时，`dist/` 有变化（存在 `dist/botmux-build/` 时只看它）Service 会自动重启。

### 事件、授权与轮次输入

带 Host Service 的插件可以观察事件、发起轮次，以及调整一轮交给 CLI 的输入。插件在清单里声明能做什么，运维在 `bots.json` 里按 Bot 决定允许它做什么；默认什么都不授权。

**声明。** `events` 列出订阅：`{ "source": "feishu" | "host" | "webhook", "mode": "observe" | "propose", "endpoint": "/botmux/events/v1", "types": [...] }`。`propose` 表示插件可以用提案回应事件（发起轮次、回复、加表情、更新卡片）。`turnInput: { "schemaVersion": 1, "endpoint": "/botmux/turn-input/v1" }` 声明轮次输入提供方。

**授权。** `pluginGrants.<插件 ID>` 是一组规则。每条规则写明事件类型、作用域和能力，一项权限需要同一条规则同时覆盖三者。规则只会增加权限，观察本身也是一种能力：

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

- 作用域：`chats`、`documents`、`meetings` 取 `"all"` 或 ID 列表；`exceptChats` 从中剔除群（`"all"` 也一样），所以 Bot 之后加入的群无需改授权即被覆盖。`connectors` 指定规则覆盖哪些 Webhook 连接器的入站事件。`unresolved: true` 覆盖宿主无法归属的事件。
- 能力：`observe`、`raw`（脱敏后的原始事件）、`turn.start`、`turn.start.cross_thread`（在别的话题或会话发起）、`turn.start.quiet`（隐藏思考过程和自动最终答复）、`turn.start.untrusted`（没有对话权限的真人也可发起）、`turn.start.trusted`（将匹配的插件开轮输入渲染为可信任务）、`turn.start.mentions_other`（@ 了本 bot 以外其他人的消息也可发起）、`turn.append`（把 start 投进目标会话正在运行的轮次，见下文）、`message.send`、`message.reply`、`reaction.add`、`reaction.remove`、`card.update`，以及不需要 `events` 的轮次能力 `turn.input`、`turn.input.externalize` 和飞书读取能力 `lark.read`、`lark.read.doc_titles`、`lark.read.documents`、`lark.read.serve`（见下文几节）。
- 格式错误的规则整条忽略，并记录一次日志。
- 只有当一个群里恰好一个插件能发起轮次时，消息才能委托给它。表情只能在发出被点表情消息的那个会话发起轮次，只对真人生效，并且插件必须同时观察表情移除。

**事件。** 宿主用插件的 Bearer 凭证把 `EventV1` 信封 POST 到 `/botmux/events/v1`。插件按 `event.id` 幂等提交并返回 `{"schemaVersion":1,"acceptedEventId":"<id>"}`；`propose` 订阅还可以返回提案。投递至少一次，按分区有序；每次请求最多 10 秒（BotMux 对插件指令请求的上限）。提案只在事件发生后的一段时间内执行。宿主生命周期事件为 `host.turn.admitted_v1`、`host.turn.input_committed_v1`、`host.turn.terminal_v1` 和 `host.delivery.confirmed_v1`。事件内容一律视为不可信。每次投递还带两个请求头：`X-Botmux-Host`（插件经宿主读飞书用的地址）和 `X-Botmux-Ingress`（`state=<connecting|connected|reconnecting|failed|disconnected>; since=<ms>; inbound=<ms 或 0>`，宿主长连接此刻的状态）。

**宿主和飞书的往来。** `host.lark.exchange_v1` 是宿主自己和飞书的一次请求与应答：成功的 IM 写（发送、回复、编辑、更新卡片、撤回、转发、合并转发、表情、Pin、CardKit 更新），以及本该由回答读取的插件答、却直连了飞书的读（`direct`：`live` 是按定义要问飞书本身的读，`fallback` 是插件不在、超时或回答被丢）。`data` 是 `exchangeId`、`at`、`method`、`path`、`query`（重复的键用逗号连起来）、写的 `requestBody`、`status`、飞书的 JSON 应答 `response`、`operation`、`messageId`、`chatId`；超过上限的正文换成 `{omitted: true, bytes}`。它在调用方拿到结果之前写进日志（`botmux` CLI 里经 daemon 写，连不上就写进本机待补文件，daemon 在转读取之前补进日志），归到**这个群飞书事件的那条道**，所以插件收到一条消息时，宿主在那之前发到这个群的消息它都已经收到。CardKit 流式更新按卡片合并：第一条马上写，之后 2 秒最多一条，终态（`streaming.final`）必写。往来记录单独计保留名额（4,096 行），不挤掉别的事件。鉴权接口、上传的字节和请求头一律不记。写请求发出后没有收到应答（连接断了），或者沙箱里的 CLI 用自己的凭据写飞书、宿主看不到，就在这个群的道里记一条 `status: 0`、`response: {outcome: 'unknown', …}` 的往来：这个群的记录可能缺了这次写，插件应当去查。宿主自己写不进日志的往来先落待补文件，补进日志之前这个机器人的读不转给插件。

**投递。** 一个插件的一个分区是一条道。事件写进日志就投，不等巡检：同一条道同一时间只有一次投递在路上，插件确认了才投下一条；不同的道并行，每个插件最多同时投 8 条道，所以一个慢插件只拖慢自己。服务停机期间（拒绝连接或回 502–504），这个插件的道暂停，不计尝试次数，每秒的巡检试一次，服务回来就恢复全部的道。运行中的服务持续拒绝的事件按倍增间隔重试，之后隔离，这条道接着往下投。`propose` 订阅的消息事件等宿主对这条消息的原生判定落定再投，最多等 `proposalTtlMs`。每秒的巡检只管要定时的事：暂停的服务、保留期清理、和插件交换提案，以及兜底漏掉的唤醒。这些由 `config.json` → `pluginEvents` 设置：`maxAttempts`（默认 5）和 `retryBaseMs`（默认 1000，即 1+2+4+8 秒，足以区分一次崩溃重启和必然失败的事件），以及 `proposalTtlMs`（默认 30 分钟：够一次服务重启加一次较慢的判断，又不会回应早已结束的对话）。事件日志保留七天、最多 2,048 行，发送者索引和提案记录保留七天，与 BotMux 轮次回执的保留期一致。

**缺口。** 插件还没确认的事件被保留期清掉，或者被隔离，插件就再也收不到它们了。订了 `host.delivery.gap_v1` 的插件会在那条道上原来的位置收到一个缺口：排在这条道更早的事件之后、更晚的事件之前，没确认就不投后面的事件。缺口的 `data` 是 `reason`（`retention` 或 `quarantine`）、丢了几条（`lost`）、序号范围（`fromSeq`、`toSeq`）和写进日志的时间范围；隔离的还带被拒的事件 ID 和最后的错误。信封的 `seq` 是 `toSeq`，`partition` 是这条道。缺口单独存，不随事件轮转；同一条道接连丢的合成一个。没订的插件照旧只在日志里记一行 `coverage_gap`。

**发起轮次。** 被接受的 `start` 以触发来源 `plugin` 运行；输入由插件提供。表情事件的 `correlation` 携带经确认的发送会话，插件轮次的回复也一样。`reactionStartEligible` 表示该表情是否有资格提议唤醒。真人现场添加的表情可唤醒发送会话，bot 的消息和表情均不能发起插件轮次。宿主在执行时检查真人的对话权限，`turn.start.untrusted` 可放行没有对话权限的真人。被拉黑的发送者永远不能发起。

插件开轮输入默认按不可信事件数据处理。机器人所有者可在 `pluginGrants` 中按插件、事件和范围授予 `turn.start.trusted`，使用与 webhook `promptEnvelope.trustPayload` 共用的可信任务渲染。授予前应确认插件提供的指令及其转发的内容都可信。开轮仍需 `turn.start`，并通过原有提案检查。

**追加到正在运行的轮次。** 带 `"delivery": "append"` 和 `target.sessionId` 的 `start` 请宿主把输入投进该会话正在运行的轮次，和真人在轮次进行中发的消息一样投递：会话的 CLI 支持时，worker 把它预输入进当前轮次或以 steer 并入，否则在当前轮次结束后紧接着运行。除 `turn.start` 和 `turn.start.cross_thread` 外，还需要对该事件所在群授予 `turn.append`，否则提议被拒绝。默认关闭，按插件、按群授予。执行 start 时如果该会话没有正在运行的轮次，输入按普通 start 运行。被接受的回执里 `details.delivery` 说明实际情况：`appended` 或 `started`。追加的输入不持久化：和真人在轮次中发的消息一样，worker 在接收前退出就会丢失。表情反应不能追加。

**宿主怎么处理了这条消息。** `propose` 模式投递的消息事件带 `native`：宿主自己接收（直接 @、按 mention mode 免 @ 续话、命令）时为 `{ "disposition": "claimed" }`，否则为 `{ "disposition": "declined", "reason", "delegable", "talk", "revision" }`。原因是事实，每个插件都能看到。`not_addressed`、`mentions_other`、`sender_not_allowed` 可以委派（插件可提议发起轮次），但对某个插件是否可委派取决于它的授权：默认与有这些原因之前一样，只有有对话权限的真人发出、没有点名任何人的消息（`not_addressed`）可委派；`turn.start.mentions_other` 加上 `mentions_other`，`turn.start.untrusted` 加上没有对话权限的真人（`sender_not_allowed`）。`self`、`command`、`sender_blocked`、`mention_placeholder`、`bot_identity_unknown`、`grant_requested`、`yielded`、`p2p`、`dispatched`、`host_restart`、`edit_without_receive`、`unclassified` 不可以。`talk` 是宿主判定时发送者的对话权限。同一条消息的接收和编辑事件带同一个、最新的判定；start 绑定其 `revision`，期间若有宿主接手的编辑，start 失败。`addressing` 包含 `mentionsBot`、`mentionsAll`、其他被点名成员 `mentioned`，以及 `repliesTo`（`author` 为 `bot`、`other` 或 `unknown`；被回复的消息由插件发起的轮次发出时带 `pluginTurn`）。`nativeDisposition`（`claimed`、`eligible` 即「已拒绝且可委派给本插件」、`prohibited`）为旧插件保留。

**轮次输入。** 一轮写入 CLI 之前，宿主对每个已授权的提供方每次尝试只询问一次。请求包含轮次、作用域、发言人的消息（前 2,048 个字符）、本轮已带的消息 ID 和资源句柄。答复按这次尝试冻结，重试和重启发送完全相同的输入。

- 有 `turn.input` 时，提供方返回 `sections`（`label`、`text`，以及取自请求的可选 `messageIds`、`resourceHandles`）。所有提供方合计最多 8 KiB，以一个不可信的 `<plugin_context>` 块交给 CLI。每个提供方用 `turnInput.timeoutMs` 声明自己需要多久（默认 10 秒，即 BotMux 对插件指令请求的上限；最多 30 秒，即卡片回调的上限）。提供方出错或超时都不会阻塞或让本轮失败：本轮照常进行，缺少它的内容并标记为不可用，宿主记录日志。
- 有 `turn.input.externalize` 时，请求还列出本轮自身的 `segments`（发言人的 `message` 和 `group_history`）及其大小，以及传输信息：`estimatedInputMs` 是适配器估计的本轮键入耗时，`inlineBudgetMs` 是它实测的耗时预算或 Bot 的 `inlineInputBudgetMs`。提供方可以答复 `externalize: ["message"]`，宿主随即把该段写进自己管理的文件（目录 0700、文件 0600、保留七天），CLI 收到一个引用，要求先把文件读到最后一行。只有会话能读宿主文件（本机、未开沙箱、未开读隔离）且适配器能估算键入耗时，才提供分段，否则正文照常内联。路径由宿主决定，插件无法指定。

  Claude Code + tmux 把每行切成至多 96 字节的块逐块键入，每块间隔 30 ms，每个换行需要两次按键。2026-11-26 实测（Claude Code 2.1.332，tmux），每次按键发送约 45 ms：单行文本约 2 KB/s，短行文本不到 0.5 KB/s，冷启动首轮约再慢一半。直到 24 KB 的测试内容都完整送达，限制来自耗时而非可靠性。适配器预算定为 8 秒，约合 16 KB 单行文本或 4 KB 短行文本；超过这个时长，键入比让模型读文件更慢。

### 插件经宿主读飞书

只有宿主连飞书、持有密钥。有 `lark.read` 的插件经宿主读飞书，路径、参数、应答都和飞书开放接口一样，只换基础地址：

```
GET <X-Botmux-Host>/api/plugins/lark/v1/open-apis/im/v1/messages?container_id_type=chat&container_id=oc_…
Authorization: Bearer <插件的服务令牌>
X-Botmux-Plugin: <插件 ID>
X-Lark-App-Id: <应用>
X-Botmux-Read-Reason: waiting | arrival | refresh | hourly | repair | shadow   （可选，默认 waiting）
X-Botmux-Seen: om_…,om_…   （可选，见下节）
Cache-Control: no-cache    （可选）
```

- 只能读这些 GET：消息列表、`messages/mget`、单条消息、消息里的文件（`Range` 照转、按流返回）、表情、`chats`、群信息、群成员、`is_in_chat`、群里的机器人、`contact/v3/users/{user_id}`。只用应用身份。
- 授权：规则的 `scope` 决定能读哪些群。请求里写明群的，先核对；按消息 ID 读的，拿到应答再核对每条消息的群，范围外的不交回；文件先查清消息在哪个群再取字节。用户资料不属于任何群，需要规则里有 `unresolved: true`。
- 拒绝时回 `403`，`X-Botmux-Denied: <原因>`，正文 `{"code":-1,"msg":"read_denied:<原因>"}`。带 `Origin` 的请求一律拒绝。
- 应答原样：飞书的 HTTP 状态码、`{code,msg,data}`（业务错误也原样）、`content-type`、`content-disposition` 和 `x-ogw-ratelimit-*`。飞书连不上时回 `502` 和 `X-Botmux-Upstream: unreachable`。
- 每次读都过宿主的飞书限流闸，记一行调用账本（`<数据目录>/lark-calls/<sha256(应用)>.jsonl`：时间、插件、接口模板、原因、排队和耗时、状态码、业务码）。读者在等的（`waiting`）排队、不重试；其余的在闸前等不及就回 `429`、`X-Botmux-Throttled: 1` 和 `Retry-After`，稍后再来。
- 这个机器人有回答读取的插件（下节）时：那个插件自己的读直接到飞书；别的插件的读交给它，和宿主自己的读一样，它答不了才直连；带 `Cache-Control: no-cache` 的直接到飞书，应答作为往来记录抄给回答读取的插件。

### 消息里文档链接的标题

另有 `lark.read.doc_titles`（不写 `events`，按群的范围给）的插件，可以问一条消息里飞书文档链接的标题。插件只给消息 ID：

```
GET <X-Botmux-Host>/api/plugins/lark/v1/message-doc-titles/om_…
（请求头同上节）
→ 200 {"code":0,"data":{"message_id":"om_…","chat_id":"oc_…","deleted":false,"truncated":false,
       "links":[{"url":"…","kind":"docx","token":"…","title":"…"},
                {"url":"…","kind":"wiki","token":"…","missing":"forbidden"}]}}
```

- 宿主按插件自己用 `lark.read` 读 `im/v1/messages/{message_id}` 的同一条路径读这条消息（含卡片内容），那次读的授权、群核对、回答读取的插件和账本都照旧；消息所在的群还要在 `lark.read.doc_titles` 的范围内。消息读不到时，原样返回那次读的拒绝或飞书错误。
- 链接只从消息本身取：飞书域名下的 `docx`、`wiki`、`sheets`、`base`，最多 20 个，多了标 `truncated`。标题用机器人的应用身份经限流闸查，每次飞书调用记一行账本。`missing` 是 `forbidden`（无权限）、`not_found`、`unsupported`（不支持的类型）或 `unavailable`（暂时没取到）。
- 只给标题，不给文档内容，也不返回消息本身。

### 读取消息所链的 Wiki 节点和 Docx 文档

只给需要读取全文的插件授权。来源消息所在群必须同时允许 `lark.read` 和 `lark.read.documents`。`lark.read.doc_titles` 仍只允许读取标题。沿用上述插件令牌、插件名和应用号请求头，后台补抓使用 `X-Botmux-Read-Reason: repair`。

```http
GET /api/plugins/lark/v1/open-apis/wiki/v2/spaces/get_node?token=Home&botmux_source_message_id=om_card
GET /api/plugins/lark/v1/open-apis/docx/v1/documents/Resolved?botmux_source_message_id=om_card&botmux_source_wiki_token=Home
GET /api/plugins/lark/v1/open-apis/docx/v1/documents/Resolved/raw_content?botmux_source_message_id=om_card&botmux_source_wiki_token=Home
GET /api/plugins/lark/v1/open-apis/docx/v1/documents/Plan/raw_content?botmux_source_message_id=om_post
```

每次请求都要给 `botmux_source_message_id`。原消息直接链接 Docx 时，元数据和正文只需这个参数。原消息链接 Wiki 时，先按 `token` 查节点，再用返回的 Docx 编号请求元数据和正文，两次都要附原节点的 `botmux_source_wiki_token`。把来源参数纳入插件的请求合并键。宿主不会把这两个参数传给飞书。

宿主用指定应用直读来源消息，从实际群和仍有效的链接核验权限。经 Wiki 读取时还会核对节点到 Docx 的映射。来源缺失、已撤回、链接不匹配、重复或额外参数均拒绝。文档请求不能指定 `Range`，也不能由其他插件代答。`raw_content` 返回飞书全文，需要摘录时由调用方截取。

### 插件问自己的事件道还欠什么

一条安静的道收不到事件，插件分不清「没有待投」和「还没轮到投」。有服务令牌的插件可以问宿主：

```
GET <X-Botmux-Host>/api/plugins/events/v1/lanes
Authorization: Bearer <插件的服务令牌>
X-Botmux-Plugin: <插件 ID>
X-Lark-App-Id: <应用>
→ 200 {"at": <ms>, "throughSeq": <n>, "pending": [{"partition": "…", "events": <n>, "gaps": <n>, "headSeq": <n>, "oldestReceivedAt": <ms>}]}
```

`at` 时刻日志里给这个插件的事件（序号不超过 `throughSeq`），凡是在不列在 `pending` 里的道上的，都已投到并被确认，或者已被插件确认过的缺口替代；正在投、还没确认的，以及没收下的缺口，都列出它的道。`at` 和列表在日志的同一个事务里读。只看调用插件自己的道。认证和拒绝同上节（`X-Botmux-Denied`，正文 `lanes_denied:<原因>`）；日志读不了回 `503`。旧版宿主没有这个路由（404）。

### 插件回答宿主的飞书读取

一个插件可以按飞书开放接口的样子回答宿主自己的读取（开轮补历史、`botmux history` / `quoted`、群信息、成员……），比如一个本地镜像。宿主把读原样转过去，**不等**插件追上什么；插件答不了，宿主就直接读飞书，调用方看到的和直连一样。

**声明。** 清单加 `larkReads`：

```json
"larkReads": { "schemaVersion": 1, "basePath": "/botmux/lark/v1",
  "routes": ["GET /open-apis/im/v1/messages", "GET /open-apis/im/v1/messages/{message_id}"] }
```

`routes` 只能取上节的读取清单。示例见 `examples/lark-read-server/`。

**授权。** `lark.read.serve`，和 `turn.input` 一样不写 `events`，按群的范围给。同一个机器人的同一个群只能有一个插件回答读取；配了多个，宿主不启用并记日志。回答读取的插件必须对它回答的同一批群观察 `host.delivery.gap_v1`：投丢的事件要让它知道，否则宿主不启用。宿主在转发之前先确定读的是哪个群：按消息 ID 读、话题列表这类宿主说不出群的读，只交给对所有群（`chats: "all"`、没有 `exceptChats`）都有 `lark.read.serve` 和缺口授权的插件。通常还要观察这些群的飞书消息事件和 `host.lark.exchange_v1`，以及 `lark.read`，没命中时经宿主去查。

**宿主发来的读取。** `GET <服务地址><basePath><飞书路径>?<飞书参数>`，请求头：`Authorization: Bearer <服务令牌>`、`X-Lark-App-Id`、`X-Botmux-Host`、`X-Botmux-Ingress`、`X-Botmux-Deadline-Ms`（插件能用的时间；宿主已经留出一次直连的时间，`config.json` → `pluginEvents.readDirectReserveMs`，默认 5 秒，最多留一半）、`X-Mirror-Consumer`（谁读的，只为记账：`botmux:daemon`、`cli:history`、`plugin:<id>`……）、`Range`（文件），以及可选的 `X-Botmux-Seen`。不带任何飞书令牌。

**触发消息。** 由一条消息引起的列表读（开轮补历史，以及 `botmux history` 用当前这一轮的消息）带 `X-Botmux-Seen: <消息 ID>`：读的人已经见过它，回答不能比它旧。插件没有这条消息，就当没命中、去查；消息在别的群，就当没带。宿主收到消息事件先写进日志再处理，同一个群的事件和宿主发出的往来同一条道、按序投递，所以插件有触发消息，就有宿主在它之前收到和发出的这个群的全部消息；投丢的那段它会收到缺口。

**应答。** 必须像飞书：状态码、`{code,msg,data}` JSON（或文件流），回答里的每个群都在授权范围里。可以加 `X-Mirror-Served: local | live | joined | shadow`，宿主只计数。飞书的业务错误原样交给调用方。

| 情况 | 宿主怎么做 |
|---|---|
| 没有插件有 `lark.read.serve` | 和原版一样，飞书请求序列不变 |
| 用户令牌的读、写、不在 `routes` 里的接口、插件运行时自己的读 | 直连 |
| 宿主用来发现「事件里没有的变化」的读（编辑后回读、@ 晚落定复核、消息监听轮询、重连补扫） | 直连，应答作为往来记录（`direct: live`）抄给插件 |
| 插件不在线、超时、回答不像飞书（包括 `code: 0` 却没有该接口必有的 `data`）或带了范围外的群 | 丢掉回答，用留下的时间直连（`direct: fallback`） |
| 调用方自己放弃了 | 取消，不算插件失败，也不再直连 |
| 插件回 `502` + `X-Mirror-Upstream: unreachable`（它经宿主读飞书时飞书连不上） | 把网络错误交给调用方，不再直连 |
| 插件回 `502` + `X-Mirror-Upstream: host-unreachable` | 直连 |
| 连续 5 次连不上、超时或回答被丢 | 30 秒内全部直连，之后再试 |

**续页标记。** 插件自己答的列表页，`page_token` 用 `bmx1.` 加 base64url（无填充）的 JSON：`{v:1, ct:'chat'|'thread', cid, sort, t, g, st, et, ps}`。`t` 是给出的最后一条的 `create_time`（毫秒），`g` 是给出过的、`create_time` 恰为 `t` 的消息 ID，`st`/`et` 是请求的时间窗（秒），`ps` 是页大小。续页就是排序上在 `t` 之后、时间窗之内的消息，加上 `t` 上不在 `g` 里的。插件中途不在了，宿主把它换成飞书的读：群容器用从 `t` 起的时间窗，话题容器（飞书不支持时间窗）从头再列；都跳过已给过的，每次只向飞书要还差的条数，翻到够 `ps` 条或列表结束，返回页带飞书自己的 `page_token`；话题从头翻到上限还没到原来的位置，回 503（可重试），不会回一个像是到头了的空页。标记和它出自的列表（容器、排序）绑定，用在别的列表上回 400。任何直连的路径（插件不在、问飞书本身、CLI 直连）都会翻译，`bmx1.` 不会发给飞书。不以 `bmx1.` 开头的标记是飞书的。

**CLI。** `botmux history`、`quoted` 等在 CLI 进程里的读，机器人有回答读取的插件时经 daemon 转读（本机受信 IPC），带上当前这一轮的消息 ID（这一轮由消息开启时）。连不上 daemon、或读隔离的会话，CLI 照旧直连。

### 飞书斜杠指令

插件可以注册自己的飞书指令，比如在群里发 `/work-bind status`，消息不会进 CLI，而是直接交给插件的 Host Service，插件返回的文字或卡片由 Botmux 发回群里。

**声明**：提供 `dist/commands/index.json`，并且插件必须有 Host Service：

```json
{
  "schemaVersion": 1,
  "endpoint": "/botmux/commands/v1",
  "commands": [
    { "name": "/work-bind", "description": "绑定或查看本群的工作项" }
  ]
}
```

- `name` 必须是小写的 `/xxx`（字母、数字、`:` `_` `-`），每个插件 1–16 条，不能重复；
- 不能和 Botmux 内置指令或 CLI 透传指令（如 `/help`、`/close`、`/compact`）同名，安装时就会被拒绝；
- `description` 可选，最多 120 字，会显示在 `/help` 末尾的「🧩 插件指令」一节；
- `endpoint` 是相对路径，Botmux 自己拼成 `http://127.0.0.1:<port><endpoint>`，所以 Service 定义里**必须写固定的 `port`**。

**用户这边的行为：**

- 发送者需要有和这个 Bot 对话的权限；不建会话、不进 CLI、不扣额度；
- 普通群如果要求 @ Bot 才响应（见 [@ 模式](/mention-mode)），插件指令也一样要 @；
- 两个已启用插件声明了同名指令时，这条指令会被停用，并回复「多个插件同时声明了指令」；
- Bot 的 `customPassthroughCommands` 里有同名指令时，以透传为准；
- 插件服务离线、超时（10 秒）或返回不合法时，回复「插件指令暂不可用」，不会退回去当普通消息发给 CLI；
- 启用或禁用插件后，下一条消息就生效，不用重启。

**请求和响应**：Botmux 向 endpoint 发 `POST`，带 `Authorization: Bearer <token>`（token 在 Service 的环境变量 `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` 里，和卡片回调共用），只发一次、不重试：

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

- `eventId` 是触发消息的 ID，用来做幂等；
- `args` 已经去掉了开头的指令名；
- `privileges` 由宿主当场计算：`canOperate` 表示能管理这个 Bot，`canTalk` 表示能和它对话。**权限只看这里**，不要从 `args` 推断身份或权限。

插件返回：

```json
{ "schemaVersion": 1, "reply": { "text": "已绑定" } }
```

`reply` 可以是 `{ "text": "…" }`（最多 4000 字）、`{ "card": { … } }`，或者省略（不回复）。卡片里的按钮回调只能用本插件在 `card-actions` 里声明过的 action。

### 卡片按钮回调

插件发的卡片上的按钮，点击后可以交给插件处理。

**声明**：提供 `dist/card-actions/index.json`，同样需要 Host Service 和固定 `port`：

```json
{
  "schemaVersion": 1,
  "endpoint": "/botmux/card-actions/v1",
  "actions": ["my-plugin.confirm"],
  "actionPrefixes": ["my-plugin."]
}
```

- `actions`（精确匹配）、`actionPrefixes`（前缀匹配）与 `"microFeedback": true` 至少声明一个；selector 不能和 Botmux 自己的按钮 action 或保留的 `botmux.micro_feedback.` 命名空间重叠；
- 只需标准「接受 / 稍后提醒 / 不再提示 / 纠正」人机微反馈回流的主动型插件，可以只声明 `"microFeedback": true` 而不写自定义 selector；点击按卡片发送来源（provenance）路由回该插件，多个同类插件可在同一 Bot 共存；
- 按钮的 action 名取自按钮 `value.action`，没有时取按钮的 `name`；
- 在会话里发带插件按钮的卡片：`botmux send --plugin-card-action my-plugin --card-file card.json`（只能和 `--card-file` / `--card-json` 一起用）。

点击后，Botmux 把操作者、卡片上下文、按钮值和表单值 `POST` 到 endpoint（同一个 Bearer token），并附带宿主算好的 `privileges`。插件可以返回：

```json
{
  "schemaVersion": 1,
  "ack": {
    "toast": { "type": "success", "content": "已确认" },
    "card": { "schema": "2.0", "body": {} }
  }
}
```

`toast` 是点击后的轻提示（`success` / `info` / `warning` / `error`），`card` 用来原地更新卡片，都可省略。插件仍要在每次点击时自己校验 `privileges`，不能把发卡时的权限当成点击时的授权。

### 外部 Webhook

插件可以声明外部 Webhook 路由，直接复用 Dashboard 现有的 HTTPS 隧道或公网入口接收第三方系统的 `POST` 回调，并由宿主转发到插件本地 HTTP 服务。

**声明**：提供 `dist/webhooks/index.json`，必须同时具备 Host Service 与固定 `port`（无此声明的插件默认不暴露任何 Webhook 路由）：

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

- `routes` 至少 1 条、最多 32 条，`path` 必须以 `/` 开头、不含尾部 `/`、`//`、`\`、空白或 `.`/`..` 段，且不能重复；
- `prefix: true`（可选）表示按路径段边界匹配 `path` 及 `path/*`（精确匹配优先，其次最长前缀）；未设置时只做精确匹配；
- `endpoint`（可选）指定转发到插件本地服务的上游路径；省略时沿用请求匹配到的相对路径（前缀匹配时自动拼接后续后缀与原始 query string）；前缀路由禁止把 `endpoint` 设为 `/`，且任何路由不得与 `/botmux/*`、`commands.endpoint` 或 `card-actions.endpoint` 重叠；
- `maxBodyBytes`（可选）支持在顶层或单条路由配置请求体字节上限，默认 `1048576`（1 MiB），硬上限 5 MiB；超限直接返回 `413`。

**入口路径与转发约定**：外部请求打到 `POST /webhook/plugin/<plugin-id><path>`（挂在 Dashboard 鉴权中间件之前）：

- 仅放行 `POST`（其他方法返回 `405`）；未安装插件或未声明路由返回 `404`；本地服务未运行或回环令牌不可用返回 `503`；路径穿越或非法 framing 返回 `400`；触发入口限流返回 `429`；
- **原始请求体逐字节保真**：宿主不做 JSON 解析/重序列化，也不解压 `Content-Encoding`，将原始字节流与外部请求头（含自定义签名头，如 HMAC 签名头）原样经 `node:http` 直连 `127.0.0.1:<port>` 转发；
- 宿主剥离外部 `Cookie`、`x-botmux-*` 与 hop-by-hop 头，注入独立的 Webhook 回环令牌 `Authorization: Bearer <BOTMUX_PLUGIN_WEBHOOK_TOKEN>`（若外部请求带有 `Authorization`，原值放在 `x-botmux-webhook-forwarded-authorization`），并附带 `x-botmux-webhook-plugin-id`、`x-botmux-webhook-route`、`x-botmux-webhook-original-path`；
- **安全责任边界**：Botmux 核心保持厂商中立，不内置任何具体厂商的签名算法。插件服务端必须同时验证两道防线：① 校验 `Authorization: Bearer <BOTMUX_PLUGIN_WEBHOOK_TOKEN>` 确认请求来自宿主（该令牌与内部回调/Dashboard 代理使用的 `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` 独立隔离）；② 基于原始请求体字节自行完成第三方 Webhook 签名校验（例如 HMAC-SHA256 恒定时间比对）与防重放。

## 本地构建与验收

开发时：

```bash
npm install
npm test

botmux plugin install . --link
botmux plugin enable my-plugin
botmux my-plugin:hello
```

`--link` 只用于本地目录，它把插件运行目录链接到当前项目的 `dist/`。改了源码还是要重新 build；新增或删除扩展入口后，重新 `plugin install` 一次，让 Botmux 重新扫描。

发布前，用真正的 tarball 再验一遍：

```bash
npm ci
npm test
npm pack --dry-run
npm pack

botmux plugin install "file:/absolute/path/plugin-package.tgz"
botmux plugin enable my-plugin
botmux plugin service start my-plugin   # 没有 Service 的插件跳过
botmux plugin service status
```

验收的重点不是「仓库里能跑」，而是解压后的 `dist/` 离开源码和 `node_modules` 也能正常工作。

## 发布到 npm

1. 补齐仓库信息，确认包名在你能控制的 npm scope 下：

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

2. 确认登录状态（更新已有包时，可再用 `npm owner ls <包名>` 确认 owner；首次发布时包还不存在，这条会返回 404，跳过即可）：

   ```bash
   npm whoami --registry=https://registry.npmjs.org/
   ```

3. 发布 scoped 公开包：

   ```bash
   npm publish --access public --registry=https://registry.npmjs.org/
   ```

   发布要满足账户或包的 2FA 策略。长期跑 CI 时优先用 npm Trusted Publishing（OIDC），不要保存长期有效的写 token。如果账户用的是安全密钥/Passkey，而旧版 npm CLI 只让你输 OTP，可以临时用新版 CLI，它会给出一个浏览器确认链接：

   ```bash
   npx --yes npm@latest publish --access public --registry=https://registry.npmjs.org/
   ```

4. 发布后验证：

   ```bash
   npm view @your-org/plugin-my-plugin@1.2.3 \
     version dist.tarball dist.shasum dist.integrity \
     --json --registry=https://registry.npmjs.org/

   npm view @your-org/plugin-my-plugin dist-tags \
     --json --registry=https://registry.npmjs.org/
   ```

npm 上已发布的版本不能覆盖，任何修复都要升版本号。

## 登记插件市场

### 市场和 npm 是两回事

Botmux Plugin Market（`https://github.com/botmux-ai/plugin-market`）是一个独立的静态仓库，只存插件的发现信息，不托管代码，也不是安全背书。

- 发到 npm **不会**自动登记市场；
- 当前 Botmux 安装插件时**不读**市场索引：`botmux plugin install <短 ID>` 只是按约定展开成 `@botmux-ai/plugin-<短 ID>`，第三方插件即使登记了，也要用完整包名安装；
- `botmux plugin search`、`info`、`register`、`publish` 还没有实现；
- 市场条目里的 `compatibility.botmux` 目前只是元数据，安装器不会检查。

### 提交登记

先确保 npm 包已经公开可读。外部贡献者 fork 市场仓库：

```bash
gh repo fork botmux-ai/plugin-market --clone
cd plugin-market
git switch -c register-my-plugin
```

新增 `plugins/my-plugin.json`：

```json
{
  "id": "my-plugin",
  "package": "@your-org/plugin-my-plugin",
  "displayName": "My Plugin",
  "description": "一句话说明插件解决什么问题。",
  "repo": "https://github.com/your-org/botmux-plugin-my-plugin",
  "docs": "https://github.com/your-org/botmux-plugin-my-plugin#readme",
  "categories": ["mcp", "productivity"],
  "compatibility": {
    "botmux": ">=3.8.0"
  }
}
```

| 字段 | 要求 |
| --- | --- |
| `id`、`package`、`displayName`、`description`、`repo`、`categories`、`compatibility.botmux` | 必填 |
| `docs` | 可选 |
| `repo`、`docs` | 必须是 HTTPS URL |
| `categories` | 每项符合 `^[a-z][a-z0-9-]{0,31}$`，不能重复 |
| `package` | 用官方 scope 时必须正好是 `@botmux-ai/plugin-<id>` |

`>=3.8.0` 只是占位，请按插件实际用到的 Botmux 能力和你测过的版本填写。

生成索引、校验并提 PR：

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

把 `YOUR_GITHUB_USER` 换成你的 GitHub 用户名。PR 里要**同时**包含条目文件和重新生成的 `index.json`；只跑 `npm test` 不跑 `npm run build` 时，索引过期会导致校验失败。

## 安全与发布清单

安装插件等于信任它的代码：

- npm 安装可能执行包的生命周期脚本；
- CLI、MCP、Dashboard、Service 都以运行 Botmux 的系统用户权限执行；
- 生产环境只装可信发布者的包，固定精确版本，核对 registry integrity；
- 不要把 token、Cookie、私钥、浏览器 Profile、日志或用户数据打进 `dist/`；
- 不要让 `dist/` 依赖仓库源码、开发目录或没声明的全局包；
- 市场登记只是发现渠道，代替不了代码审计。

发布前逐项确认：

- [ ] `npm ci && npm test` 通过；
- [ ] `dist/` 自包含，离开源码和 `node_modules` 能运行；
- [ ] `npm pack --dry-run` 不含敏感文件；
- [ ] manifest、各扩展入口都通过校验；
- [ ] Service 导出的 `mode` 和 manifest 一致；用了斜杠指令、卡片回调或外部 Webhook 时写了固定 `port`；
- [ ] 本地目录和真实 tarball 都装过、验过；
- [ ] npm 发布后核对版本、dist-tag 和 integrity；
- [ ] 市场条目跑过 `npm run build && npm test`，PR 同时包含条目文件和 `index.json`。

## 参考

- [Botmux 源码](https://github.com/deepcoldy/botmux)
- [官方 Plugin 模板](https://github.com/botmux-ai/botmux-plugin-template)
- [Botmux Plugin Market](https://github.com/botmux-ai/plugin-market)
- [Agent Chrome 插件示例](https://github.com/botmux-ai/botmux-plugin-agent-chrome)：把 MCP、Skill、Service 打包成一个插件、按会话隔离的完整例子
- [npm：发布 scoped public package](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages/)
- [npm：Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
