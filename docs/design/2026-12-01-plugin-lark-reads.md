# 插件与宿主的飞书读写：往来记录、经宿主读、回答宿主的读取

BotMux 是唯一连飞书、持有密钥的进程。这份设计给插件三种通用能力，让一个插件可以在本地按飞书开放接口的样子回答 BotMux 自己的读取（比如一个飞书镜像），而 BotMux 不知道它是什么：

- **F2 往来记录**（`host.lark.exchange_v1`）：宿主把自己和飞书的往来写进事件日志，插件学到宿主写了什么、直读了什么。
- **F3 经宿主读**（能力 `lark.read`）：插件经宿主读飞书，路径、参数、应答都是飞书的。
- **F4 回答读取**（清单 `larkReads` + 能力 `lark.read.serve`）：宿主自己的读原样转给插件，插件答不了就直连。

F1（事件写进日志就投、按道有序、缺口按位置投）是它们的前提，已单独上线。

代码位置以函数名定位，不写行号。

## 1. 决策记录

| # | 决策 | 理由 |
|---|---|---|
| D1 | 换传输，不加读接口 | BotMux 的 23 个读取点按飞书接口归并只有 8 种，全经同一个机器人客户端发出。在传输层把读转给一个说飞书话的插件，调用点不用知道；每个读取点拿到的都是飞书的答案，区别只在快慢 |
| D2 | 宿主不等插件 | 读穿由插件自己判断（触发消息、覆盖、长连接状态）。宿主等插件追上，就把插件的故障变成宿主的延迟；不等，插件出任何问题都退回直连 |
| D3 | 四处「问飞书本身」，一处「带上触发消息」 | 编辑后回读、@ 晚落定复核、消息监听轮询、重连补扫，读的目的就是发现镜像还不知道的变化，交给镜像就答成变化之前的样子。开轮补历史是热路径上唯一由消息引起的列表读 |
| D4 | 往来记录走这个群飞书事件的那条道 | 同一条道按写进日志的顺序投，所以插件收到一条消息时，宿主在那之前发到这个群的消息它都有了。这是「有触发消息就有之前的全部」的一半 |
| D5 | 往来记录单独计保留名额 | 往来比消息多得多，不能挤掉别的插件还没收的事件 |
| D6 | 回答读取的插件必须订缺口 | 投丢的事件不让它知道，D4 的推理就不成立 |
| D7 | 没授权就和原版一样 | 不授权 `lark.read.serve`、没人观察 `host.lark.exchange_v1` 时，包过的传输把请求原样交给 SDK，测试逐个请求对比 |
| D8 | 不改 `bots.json` 的结构 | 两种能力和 `turn.input` 一样不绑事件类型，只看群的范围 |

## 2. 改动住在哪里

| 层 | 文件 | 内容 |
|---|---|---|
| 传输 | `src/im/lark/transport/hooks.ts` | 每个机器人客户端一个包过的 axios 实例；往来观察者；读路由的槽位；`withLiveLarkRead`、`withSeenMessages`、`withUnroutedLarkRead`。不 import 插件模块 |
| 事件 | `src/core/plugins/events/lark-exchange.ts`、`journal.ts`、`feishu.ts`、`service.ts` | 往来事件、合并、待补文件；日志的往来保留池；三种新飞书事件按群归类；投递带回调地址和长连接状态 |
| 插件 | `src/core/plugins/lark/` | `host-api.ts`（F3）、`direct-read.ts`（直连、账本）、`read-router.ts`（F4）、`page-token.ts`（续页标记）、`relay.ts`（CLI 经 daemon）、`contract.ts`（清单）、`install.ts`（装配） |
| 上游入口 | `bot-registry.ts`、`daemon.ts`、`cli.ts`、`event-dispatcher.ts`、`dashboard-ipc-server.ts`、`types.ts`/`manifest.ts`/`convention-scanner.ts`、`global-config.ts` | 每处一两行：建客户端、装配、四处 `withLiveLarkRead`、一处 `withSeenMessages`、F3 路由跳过宿主签名、清单一项、`readDirectReserveMs` |

## 3. 传输层

`larkHttpInstanceFor(appId)` 照上传实例的做法包住 SDK 共用的 `defaultHttpInstance`：`defaults`、`interceptors` 照旧暴露（`configureLarkClientHttpTimeout` 照旧生效），最后还是同一个实例发请求，超时、`responseType: 'stream'`、`Range`、中止信号都不变。

- **写**：命中写接口表的请求，若有监听者要这个应用，捕获状态码和应答，成功（2xx 且 `code === 0`）才交给监听者；等监听者写完才把结果交给调用方。
- **读**：在读清单上、不是用户令牌、不在 `withUnroutedLarkRead` 里，且路由认领了，才转给路由。在 `withLiveLarkRead` 里直连并交出往来（`direct: live`）。路由答了，就按 axios 和 SDK 拦截器的语义交给调用方：2xx 解包，其余抛 AxiosError 形状的错误；`responseType: 'stream'` 给流。路由放弃就用剩下的时间直连并交出往来（`direct: fallback`）。插件说飞书连不上，抛网络错误，不再直连。

## 4. 往来记录（F2）

- daemon 里同步写日志；CLI 经 daemon IPC（`/api/plugin-events/host`，`op: 'exchange'`）交过去并等待，上限 15 秒；连不上写进 `<数据目录>/plugin-events/<sha256(app)>.exchanges.jsonl`。daemon 在第一次写往来、第一次认领读之前把待补文件补进日志。插件见到晚到的记录，把那段记成缺口。
- 道：`JSON.stringify([appId, 'chat', chatId])`，就是 `feishu.ts` 给这个群飞书事件用的；找不到群（读用户资料、CardKit 卡片没见过绑定）归到「不知道哪个群」的道。只有消息 ID 的，按日志的位置索引找群。
- CardKit：按卡片合并，第一条马上写，之后 2 秒最多一条，终态（`streaming_mode: false` 或整卡替换）必写。卡片和消息的对应从 `id_convert` 和发卡片的请求里学。
- 日志 `events.pool`：0 是普通事件（2,048 行），1 是往来（4,096 行），各自裁剪；旧库启动时加列。

## 5. 经宿主读（F3）

见 `docs-site` 插件文档「插件经宿主读飞书」。要点：服务令牌定长比较；`X-Lark-App-Id` 必须是本 daemon 服务的机器人；只读清单；请求里的群先核对，按消息 ID 读的核对应答里每条消息的群，文件先找到消息的群再取字节，用户资料要 `unresolved`；直连过上游限流闸且不重试，后台读在闸前等不及回 429；每次一行账本。

这条路由用插件自己的令牌认证，不能要求宿主签名，所以 `routeHasNarrowUntrustedAuth` 放行这一个前缀（只 GET），由处理函数认证。

## 6. 回答读取（F4）

- 启用条件：插件声明了这个接口；对这个群（或按消息 ID 读、群未知时对这个机器人）恰好一个插件有 `lark.read.serve`；它观察 `host.delivery.gap_v1`。不满足就记日志（同一原因 10 分钟一行），不启用。
- 时限：插件得到 `总时限 − min(readDirectReserveMs, 总时限/2)`；不到 100 毫秒就不问插件。
- 熔断：连不上、超时、回答被丢，连续 5 次，30 秒内全部直连；之后试一次，成功清零。
- 计数：`served_local|live|joined|shadow`、`read_server_unavailable|timeout|rejected|upstream_failed|host_unreachable|circuit_open|page_translated`，每分钟最多一行日志。
- 续页标记：`bmx1.` + base64url JSON（插件文档「续页标记」）。路由对带这种标记的读始终认领；插件不在或答不了时，宿主自己翻译成飞书的读，返回带飞书 `page_token` 的页。
- CLI：`installCliLarkRelay` 装一个转读路由，机器人有 `lark.read.serve` 授权且 daemon 在线时，经 `POST /api/lark/v1/read`（本机受信 IPC）交给 daemon，带上当前这一轮的 `om_` turnId；daemon 在 `withSeenMessages` 里用自己的客户端读，路由照常。连不上就直连（不记往来）。
- 插件运行时自己的读（表情事件查消息位置）包在 `withUnroutedLarkRead` 里，不绕回插件。

## 7. 失败语义

| 情况 | 宿主怎么做 | 计数 |
|---|---|---|
| 没有 `lark.read.serve` | 和原版一样 | — |
| 不是 GET、不在清单、用户令牌、运行时自己的读 | 直连 | — |
| `withLiveLarkRead`、F3 的 `no-cache` | 直连，往来抄给插件 | — |
| 插件不在线 | 直连 | `read_server_unavailable` |
| 超时 | 用留下的时间直连 | `read_server_timeout` |
| 回答不像飞书、超大、带了范围外的群 | 直连 | `read_server_rejected` |
| 业务错误 | 原样交给调用方 | — |
| `X-Mirror-Upstream: unreachable` | 网络错误交给调用方，不再直连 | `read_server_upstream_failed` |
| `X-Mirror-Upstream: host-unreachable` | 直连 | `read_server_host_unreachable` |
| 连续 5 次失败 | 30 秒直连 | `read_server_circuit_open` |
| 翻页中途插件不在 | 翻译续页标记 | `read_server_page_translated` |
| CLI 连不上 daemon | 直连 | — |
| 往来写不进日志（CLI） | 写待补文件 | 日志 `exchange_spooled` |

## 8. 已知局限

- 读隔离的 CLI 读不到 `bots.json` 和 daemon 密钥：不转读、不记往来，和投递回执的现状一样。
- 待补文件只在 daemon 第一次写往来或认领读时补；daemon 一直在跑而 CLI 偶发连不上时，补进日志要等下一次 daemon 启动。
- `X-Botmux-Ingress` 里 `since` 是本轮长连接状态的起点，不区分「重连成功」和「首次连上」。
- 续页翻译走 F3 的直连函数，不记往来。

## 9. 验证

- `test/plugin-lark-host-events.test.ts`、`test/plugin-lark-host-api.test.ts`、`test/plugin-lark-read-router.test.ts`。
- 「没授权和原版一样」：真实的装配（`installPluginLarkReads`）下，一串读写经过包过的实例，到达 SDK 实例的是调用方给的同一组配置对象，顺序和结果不变。
- 变异复验：摘掉 `withLiveLarkRead` 的判断、触发消息头、范围核对、熔断、缺口授权条件、往来保留池、F3 的应答范围核对和后台限流，对应用例各自变红。
