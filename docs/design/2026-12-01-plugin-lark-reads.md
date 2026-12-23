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

- daemon 里同步写日志；CLI 经 daemon IPC（`/api/plugin-events/host`，`op: 'exchange'`）交过去并等待，上限 15 秒；连不上写进 `<数据目录>/plugin-events/<sha256(app)>.exchanges.jsonl`。daemon 认领 journal 时、每次写往来和认领读之前把待补文件补进日志（见 §7.1）。插件见到晚到的记录，把那段记成缺口。
- 道：`JSON.stringify([appId, 'chat', chatId])`，就是 `feishu.ts` 给这个群飞书事件用的；找不到群（读用户资料、CardKit 卡片没见过绑定）归到「不知道哪个群」的道。只有消息 ID 的，按日志的位置索引找群。
- CardKit：按卡片合并，第一条马上写，之后 2 秒最多一条，终态（`streaming_mode: false` 或整卡替换）必写。卡片和消息的对应从 `id_convert` 和发卡片的请求里学。
- 日志 `events.pool`：0 是普通事件（2,048 行），1 是往来（4,096 行），各自裁剪；旧库启动时加列。

## 5. 经宿主读（F3）

见 `docs-site` 插件文档「插件经宿主读飞书」。要点：服务令牌定长比较；`X-Lark-App-Id` 必须是本 daemon 服务的机器人；只读清单；请求里的群先核对，按消息 ID 读的核对应答里每条消息的群，文件先找到消息的群再取字节，用户资料要 `unresolved`；直连过上游限流闸且不重试，后台读在闸前等不及回 429；每次一行账本。

这条路由用插件自己的令牌认证，不能要求宿主签名，所以 `routeHasNarrowUntrustedAuth` 放行这一个前缀（只 GET），由处理函数认证。

### 5.1 消息里文档链接的标题（`lark.read.doc_titles`，2026-12-06）

`GET /api/plugins/lark/v1/message-doc-titles/{message_id}`。插件只给消息 ID，不能给文档 token 或 URL。宿主先按插件自己读这条消息的同一条路径读它（带 `card_msg_content_type=user_card_content`，同样走读服务、`lark.read` 授权、应答里的群核对和账本），再要求同一个群在 `lark.read.doc_titles` 范围内；然后只从消息正文里取链接（docx、wiki、sheets、base，最多 20 个，多出的标 `truncated`），用机器人的租户身份经限流闸查标题，每次飞书调用记一行账本。每个链接答 `title`，或答 `missing`：`forbidden`、`not_found`、`unsupported`、`unavailable`。消息读不到时原样返回那次读的拒绝或飞书错误。只返回标题，不返回文档内容，也不返回消息本身。

链接解析和标题查询复用消息监听的 `services/message-listener-document-titles.ts`：监听仍只认 docx、wiki，仍只取成功的标题，行为不变。文档 token 不带群归属，所以没有把文档元数据接口加进 `LARK_READ_ROUTES`（那样插件就能查机器人看得到的任何文档）。

### 5.2 来源消息所链文档的读取（`lark.read.documents`）

仅对宿主插件入口开放 Wiki 节点、Docx 元数据和全文三个 GET，保留通用 `LARK_READ_ROUTES` 的边界。宿主按所选应用直读 `botmux_source_message_id`，从飞书返回的消息核对群、未撤回状态和链接。该群须同时授权 `lark.read` 与 `lark.read.documents`。通过 Wiki 请求 Docx 还须给 `botmux_source_wiki_token`，宿主现查节点并比对文档号。成功返回前再核对来源，避免读取期间撤回或改掉链接。所有直读共用一次请求的截止时间，逐次限流和记账。请求示例见 [插件文档](../../docs-site/docs/zh/plugins.md)。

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

## 7.1 评审之后的修正

- **一个期限。** 调用方的超时、外层的 `withLarkReadDeadline`（开轮补历史的 3 秒）、CLI 经 IPC 交给 daemon 的剩余时间，合成一个截止时刻和一个取消信号，路由、插件、直连、翻页翻译都在它之内；每一段之前按剩下的时间重算留给直连的那份。调用方放弃时取消，不算插件失败，也不直连。
- **经 axios 本身交回。** 插件的回答作为一次 axios 适配器的应答交给 SDK 的 axios 实例：原始字节、请求自带的 AxiosHeaders 类、axios 自己的 AxiosError（网络错误也是），再经 axios 的转换和全部响应拦截器。成功却缺 `data` 的回答不算回答。F3、CLI 转读也原样交回字节。
- **文件。** 插件的时限只管拿到可用的应答（状态和头）；传输本身归调用方的取消。下游关闭会取消上游。传了一半断了，调用方看到流出错，和直连断了一样，不续传、不重试。
- **范围。** 先定群再转发：宿主说不出群的读只交给对所有群授权的插件；缺口授权按同样的群核对。F3 和读路由对成功的消息回答都要求每条消息带有效的群且在范围里。
- **熔断。** 按代计：打开以后，之前开始的读成功也不关；冷却后只放一次探测；插件不在线也算失败。
- **限流闸。** F3 的直连把飞书的 429/5xx 和瞬时业务码报给闸（照样计入熔断），插件拿到的仍是飞书原样的应答。
- **待补文件。** 每次认领读、每次写往来、每次收 IPC 往来之前都补；崩溃留下的半批先补；补到一半失败，没补的按原顺序放回。待补文件没清空时这个机器人的读不转给插件。daemon 自己写不进日志的往来也先落待补文件。
- **往来不丢。** 宿主自己发的消息记下所在的群（日志的位置索引）；CardKit 卡片和消息的对应存进日志；没收到应答的写记一条 `outcome: unknown`；沙箱里 CLI 的写宿主看不到，那一轮结束时在这个群的道里记一条 `outcome: unknown, reason: unobserved_writer`。

## 7.2 第二轮复核之后

- **适配器内完成回退。** 认领的读整段在一次 axios 请求里：请求拦截器跑一次，路由按拦截器之后的配置描述这次读；插件答不了、问飞书本身、续页翻译都在同一个适配器里，经 SDK 实例的传输（同样的默认适配器和默认值，不带拦截器）读飞书，再由外层 axios 结算、转换、过响应拦截器一次。响应拦截器不会看到为回退造的失败。AxiosError 类从一个不带拦截器的实例取得，不发请求、不触发拦截器。
- **没授权就没有变化。** CardKit 卡片登记、待补目录的扫描只在有插件观察这个机器人的往来时发生；路由只有找到读服务插件才去补待补、查暂停。
- **期限到闸里。** F3 的直连在限流闸排队时也受绝对期限约束（排队超时回 `deadline`，F3 回 504），出闸后按剩余时间重算超时；文件读先找群的那次查询带同一个期限；翻页翻译到期就不再开新页。
- **待补目录。** 每条往来一个文件，写入后改名发布；按名字（时间、进程、序号）顺序补，补不进去的那条留在原处，更新的排在它后面；IPC 和 daemon 自己写往来时，旧的没补完就把新的也放进待补，不插队。
- **读的暂停。** 待补未清空、补进日志的晚到往来插件还没确认、或插件有没收下的缺口（按这次读涉及的群；群未知时任何缺口）时，读不交给插件。
- **其余。** 消息类路由的群只看消息本身，不看查询里的容器参数；列表成功回答必须带 `items`；续页标记还绑定时间窗和页大小；话题翻页跨过位置时按需要的条数重取这一页；转读的文本应答另解析一份 JSON 记往来；文件读的 429/5xx 也计入限流闸；合并到旧缺口时中间的隔离缺口同样隔开。

## 7.3 通道还欠什么（`GET /api/plugins/events/v1/lanes`）

一个替宿主答读的插件，要知道「宿主在这之前写进日志、要给我的事件，我都收到了」。有事件来，它从事件的时延知道；一条安静的道什么都收不到，插件分不清「没有待投」和「还没轮到投」，重启后只能一直当它落后。所以宿主答一个问题：

```
GET /api/plugins/events/v1/lanes
Authorization: Bearer <插件的服务令牌>, X-Botmux-Plugin, X-Lark-App-Id
→ 200 { at, throughSeq, pending: [{ partition, events, gaps, headSeq, oldestReceivedAt }] }
```

- **含义**：`at` 时刻日志里给这个插件的事件（序号不超过 `throughSeq`），凡是在不列在 `pending` 里的道上的，都已投到并被确认，或者已被一个插件确认过的缺口替代。正在投、还没确认的算待投；没收下的缺口（保留期裁掉、隔离）也列出这条道。
- **一致**：`at`、`throughSeq` 和待投的道在日志的同一个事务里读（`EventJournal.laneStatus`），写入和这次读互斥，不会夹在中间。
- **范围**：只看调用插件自己的道（`recipients` 和 `gaps` 里这个插件的行）；认证同 F3（服务令牌定长比较，拒绝 `Origin`，`X-Lark-App-Id` 必须是本 daemon 的机器人），所以和 F3 一样在 `routeHasNarrowUntrustedAuth` 里放行这一个路径（只 GET）。日志读不了回 503，插件照旧当不知道。
- **插件怎么用**（feishu-mirror）：启动时、读的时候发现一条道落后时问一次（缓存约 1 秒）；长连接仍是 `connected`、`since` 和问的时候一样、这条道不在 `pending` 里，就当它追上了。没有这个路由的宿主回 404，插件照旧。

## 8. 已知局限

- 读隔离的 CLI 读不到 `bots.json` 和 daemon 密钥：不转读、不带触发消息，它的写只以轮末的 `unobserved_writer` 标记出现（按 worker 报告的 `sandboxEngaged`，没报告时按沙箱处理）。完整的办法是把能力快照放进隔离会话的交接、经受信通道转读和记往来。
- 宿主在写成功和写进日志之间崩溃，这次写不会有往来记录，也没有标记；要做到需要写前意图或对账。
- CLI 发出的写和之后到达的飞书事件，进日志的先后不等于飞书上的先后（两条路独立完成）；插件应以 `create_time` 和修订号为准。
- 群找不到的往来进「不知道哪个群」的道，只有授权了 `unresolved` 的插件收得到；宿主记一行 `exchange_chat_unknown`。
- `X-Botmux-Ingress` 里 `since` 是本轮长连接状态的起点，不区分「重连成功」和「首次连上」。
- 续页翻译在调用方的直连路径上做，翻译出的页作为往来抄给插件（`fallback`/`live`）；没有读路由时不记。

## 9. 验证

- `test/plugin-lark-host-events.test.ts`、`test/plugin-lark-host-api.test.ts`、`test/plugin-lark-read-router.test.ts`、`test/plugin-event-lanes.test.ts`（§7.3）、`test/plugin-lark-doc-titles.test.ts`（§5.1）。
- 「没授权和原版一样」：真实的装配（`installPluginLarkReads`）下，一串读写经过包过的实例，到达 SDK 实例的是调用方给的同一组配置对象，顺序和结果不变。
- 变异复验：摘掉 `withLiveLarkRead` 的判断、触发消息头、范围核对、熔断、缺口授权条件、往来保留池、F3 的应答范围核对和后台限流，对应用例各自变红。
