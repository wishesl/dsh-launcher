# dsh-launcher-plugin — launcher ↔ 实例桥接插件

一个插件一条线：把 launcher 与实例之间的实时通信收敛为**一条 loopback WebSocket**，
同时承载 **主题双向同步、dsh-restart（自重启）、会话通知、能力握手** 四个能力。
`dsh-self-mcp` 随之退役，文件通道（`restart-request.json` / `pending.json` /
`capabilities.json`）全部删除 —— 本插件**零文件、零落盘**。

0.2.6 起同一条线多接一个角色：**网页端即时通道**（见下），让"点启动器换主题"从
"等 DSH 写完配置再采纳（约 300ms）"变成**页面当场变色（毫秒级）**。

## 版本速览（当前 0.2.20）

| 版本 | 变更 | 提交 |
|---|---|---|
| 0.1.0 | 初版：`dsh-self-mcp` 退役，改为 `dsh-launcher-plugin` 的 loopback HTTP 桥 | `c4a4c53` |
| 0.2.0 | 收敛为**一条 WebSocket**（5 个 REST 端点全部删除），支持启动器内反向下发主题 | `63eea89` |
| 0.2.1–0.2.4 | 真机加固：重启退出改三通道计时 + 20s 看门狗兜底、握手快照随断连失效、主题写盘诊断痕迹 | `25f0f4f` / `6d21b8c` |
| 0.2.5 | 主题写盘不再自读 CAS（`settings.update` 内部已读两次），兜底轮询放宽到 5s | `3ba9d37` |
| 0.2.6 | **网页端即时通道**：客户端半边 `lib/client.js` + 页面坐标注入（乐观换肤，写盘后台跑） | `6324cf7` |
| 0.2.7 | **双装载与定时器护栏**：修掉「DSH 启动 5s 后 exit 1」 | `56b873b` |
| 0.2.8 | **续跑交付跨装载会话补交** + 交付链改走可见痕迹 | `1c860c8` |
| 0.2.9 | **交付等 `sessionController` 就绪**：不再把"服务还没装配好"当失败烧重试，删掉误导文案 | `b63ddf1` |
| 0.2.10 | **去掉主题逐次打点**（0.2.5 的延迟诊断把实例日志刷满），只在写入失败时留痕 | `9d863be` |
| 0.2.11 | **DSH 设置里的「启动器」面板**：客户端半边注册 `settings.section`，展示本页通道状态 + 静态功能清单 | 本次 |
| 0.2.12 | **导航行换成启动器 logo**：官方没有图标位，改为「认领 DOM 行 + 注入 CSS」（与 dshmarket 同款），面板页头同款 logo | 本次 |
| 0.2.13 | **内嵌门禁**：只有启动器内嵌视图那个页面接即时通道，外部标签页不接（修掉多开网页时「网页通道一直闪烁重连」） | 本次 |
| 0.2.14 | **会话通知**：回答正常结束 / 模型提问时推 `notify` 帧，由启动器弹系统通知（开关在启动器「设置 → 通知」） | 本次 |
| 0.2.15 | **网页端面板的功能清单补上会话通知**（0.2.14 只改了服务端半边，DSH 设置里的「功能展示」看不到这项） | 本次 |
| 0.2.16 | **修内嵌视图在 0.2.1-alpha.5+ 上的全员 401**：上游把 `/api` 准入从 `admit → requestRejection` 反成 `requestRejection → admit`，只覆盖后者成了死代码；补 `admit` 包装，并把 `embedRelax` 从形状探测改成**行为探测**（见「内嵌授权放宽」） | 本次 |
| 0.2.17 | **启动日志收敛为三类痕迹**（去掉会话开始 / 已取得 appExit / 已取得 timer / 重复的"尝试交付"），见「启动日志只留三类痕迹」 | 本次 |
| 0.2.18 | **修内嵌视图在 0.2.2-rc.1 上的整页 401**：上游把 index 请求改成 Fetch `Request`（头是 `Headers` 实例），插件按普通对象取 `sec-fetch-site` 恒为 undefined → 放宽补丁静默失效；`headerValue` 认 `Headers`，并补 index 行为探测（见「内嵌授权放宽」） | 本次 |
| 0.2.19 | **设置导航图标改用 0.2.2 的官方槽** `settings.section.icon`：0.2.2 把齿轮包进 `span.navIcon`，老认领 CSS `> svg` 藏不住 → 「logo + 齿轮」两个图标；老 DSH 仍回退 DOM 认领（选择器已放宽） | 本次 |
| 0.2.20 | **修内嵌视图在 0.3.0-rc.1 上的「没有 connection 服务」**：认证整个搬进 `host-authentication-token`，准入改成 `webserver/authorize` bail 事件；放宽按形状分派，新增 `relaxEmbedAuthWeb`（见「内嵌授权放宽」） | 本次 |
| 0.2.21 | **修内嵌视图「改了局域网地址后打不开」**：新 Chromium（Edge / WebView2 158+）对**跨站子帧导航**剥掉全部 `Sec-Fetch-*`，入口判据只认 `sec-fetch-site: cross-site` 于是永不命中 → 303 → 401（还带 `frame-ancestors 'none'`）→ 视图被拦；改为「有 Sec-Fetch 用 Sec-Fetch，没有就看 Referer 是否跨源」 | 本次 |
| 0.2.22 | **修内嵌视图里的插件市场 401**：dshmarket 的 `/dsh-market/*` 是 exact 路由，不经过 `webserver/authorize`，直接调 `connection.admit`；0.3.0 的放宽只挂了 authorize，漏了这类路由。补 `connection.admit` 包装（只放宽 401，Host/Origin 403 原样透传） | 本次 |

> 能力或行为变更**必须** bump `package.json` 版本（启动器用「内置 vs 已装」版本比对分诊，见文末开发须知）。

## 工作方式

```
launcher (Go)                                  dsh-launcher-plugin (实例内)
┌─────────────────────────────┐               ┌──────────────────────────────┐
│ WebSocket server            │   loopback    │ 纯客户端                     │
│  127.0.0.1:<OS 分配端口> /ws│ ◄───────────► │ 启动 → hello 全量握手        │
│  握手头 Bearer token 鉴权   │      WS       │ 之后能力/主题增量重发 hello   │
│  收到 theme 帧 → dsh:theme  │               │ 断线按 RETRY_DELAYS_MS 退避   │
│  收到 set-theme → 广播命令  │               │ set-theme → 写 ui-theme       │
│  收到 notify → 系统通知     │               │ 会话事件 → notify 帧          │
└─────────────────────────────┘               └──────────────────────────────┘
        │                                            ▲ env 注入
        ▼ 订阅 dsh:theme                         DSH_LAUNCHER_EVENTS / DSH_LAUNCHER_TOKEN
   前端 data-theme + WindowSet*Theme
```

同一个 `/ws` 还接一个**网页端角色**（`role=page`）：DSH 网页里的客户端半边
（`lib/client.js`）用 `?token=…` 连同一个端口，Origin 必须是本机已知的 DSH 网页地址。

```
launcher /ws  ◄── page-hello ──────  dsh-launcher-plugin 客户端半边（DSH 网页里）
              ── page-set-theme ───►  theme.setTheme()  ← 毫秒级变色，写盘后台跑
              ◄── page-theme ───────  theme/change（页面里自己点的主题）
              ◄── page-result ──────  成功/失败（失败则退回服务端写入路径）
```

- **门控**：launcher 挂载覆盖层（`--patch` 临时 overlay）+ env 注入同时生效；
  只有 launcher 拉起的实例才有桥接地址，其余场景静默降级（不拦启动）。
- **握手**：连上后第一帧必须是 `hello`（能力 + 主题全量快照）；hello 之前的帧一律忽略。
  启动器侧未收到握手 = `unknown` = 不标红（fail-open）。同一实例的新连接会踢掉旧连接。
- **心跳**：服务端 20s 发 RFC 6455 ping，60s 收不到 pong 判定断开；客户端（undici
  WebSocket）自动回 pong，无需自己写心跳。

## 帧

两个方向共用同一个信封（`{type, instanceId, launchId, payload}`）。插件 → 启动器：

| type | 含义 |
| --- | --- |
| `hello` | 全量握手快照：`plugin / pluginVersion / reportedAt / capabilities / theme` |
| `theme` | 增量主题 `{preference}` |
| `restart` | 请求自重启 `{id, reason, pending}` |
| `pending-consumed` | 续跑负载已注入成功，launcher 可以清掉 |
| `command-result` | 启动器命令的应答 `{id, ok, error, detail?}`（`set-theme` 用；`detail` 是插件侧要说给 launcher 日志的自由文本） |
| `notify` | 会话通知 `{id, kind, sessionId, title, text}`：`kind=turn-complete`（回答正常结束）或 `question`（模型用 `ask_user_question` 等你回答）。见下节 |

启动器 → 插件：

| type | 含义 |
| --- | --- |
| `pending` | 下发重启完成续跑负载（幂等，不消费） |
| `set-theme` | 用启动器里的选择改 DSH 主题 `{id, preference}` |
| `restart-result` | `restart` 的 ack / 拒绝 `{id, ok, error}` |

`restart` / `set-theme` 都靠 `id` 配应答；插件侧用 5s 超时兜底，超时视为失败。

网页端角色（`role=page`，0.2.6+）只认主题帧，别的帧一律忽略：

| 方向 | type | 含义 |
| --- | --- | --- |
| 页面 → 启动器 | `page-hello` | 页面接上即时通道 `{plugin, pluginVersion}`；launchId 对不上就回 `page-result{ok:false}` 并断开 |
| 启动器 → 页面 | `page-set-theme` | 让页面当场换主题 `{id, preference}`（写盘由 DSH 自己后台跑） |
| 页面 → 启动器 | `page-theme` | 页面里自己换的主题 `{preference}`，启动器当场采纳 |
| 页面 → 启动器 | `page-result` | `page-set-theme` 的结果 `{id, ok, error?, preference?}`；`ok:false` 时启动器退回服务端写入路径 |

## DSH 设置里的「启动器」面板（0.2.11+）

网页端半边往 DSH 的设置里注册一个分区：**设置 → 启动器**（`settings.section` 槽，
`id: dsh-launcher`，`order: 30`，排在官方 general / models / plugins 之后）。面板只有两块：

1. **链接状态** —— 本页这条 WebSocket 通道自己的状态：已连接 / 连接中 / 离线（第 N 次自动重连）/
   已关闭（被拒原因）/ 未接入（本实例不是启动器拉起的，**或本页是外部标签页** —— 后者是 0.2.13
   起的设计，会额外给一句提示，不是故障），外加桥接地址（只到 `host:port`，
   token 不进展示）、实例与 launch、注入时的插件版本、本页主题、连接与收帧时刻；离线重连 ≥3 次时
   提示"启动器可能已重启（端口与 token 会变），重启本实例即可恢复"。还有一个**重新连接**按钮：
   跳过退避（最长 40s）立即重试一次。
2. **功能展示** —— **静态**清单：主题即时同步 / 主题变化上报 / 主题写入 / `dsh-restart` /
   重启完成续跑 / 内嵌视图授权放宽 / 能力探测上报，每条写清"做什么"和"前提是什么"。

### 为什么面板里没有"插件在不在线"和各项能力结论

那些结论（`themeReport` / `restartTool` / `embedRelax`…）产生在**服务端半边**那条连接上，
只存在于 DSH 的 node 进程和启动器的内存里；页面（浏览器）读不到。要显示它们只有两条路：
启动器推一条状态帧，或服务端半边在注入坐标时顺手带一份快照 —— **本版都不做**。
所以面板**只**说自己看得见的东西，缺证据就不显示，绝不猜（同 AGENTS.md §9 的三态纪律）。

### fail-open 纪律（改这块务必保留）

- 依赖面：客户端半边的 `inject` = `["theme","slots","locale"]`。`theme` 由 dsh-client-ui-theme
  提供，而它自己的 inject 就含 slots/locale ⇒ 只要本插件跑得起来，这两项必然已就绪。
- `package.json` 的 `dsh.client.inject` **故意不**加 `@deepseek-ai/dsh-client-ui-settings-general`：
  注册走 `ctx.slots.inject("settings.section", …)`（槽声明提交后回调），不依赖任何加载顺序；
  将来某个 DSH 少了那个包，后果只是"没有面板"，而不会把整条主题即时通道一起卡死。
- `installSettingsSection` 先查服务形状，外面还包了一层 `try/catch`；`react` 是懒取的，
  取不到就返回 `null`。面板永远不该有能力把主题通道搞挂。
- 面板是**只读视图**：状态存在客户端半边自己的模块级快照里（`publish` 每次换新对象，
  React 靠引用变化重渲染），不落盘、不注册任何设置命名空间。

### 导航图标：0.2.2 起走官方槽，老 DSH 才认领 DOM（0.2.12+ / 0.2.19 换轨）

0.2.2 之前 `settings.section` 的注册项**只有 `id` / `order` / `label`**，而设置导航的图标是官方
**按 section id 硬编码**的（`navIcon(id)`：account / models / agent-presets / plugins /
archived-sessions），**未知 id 一律兜底通用齿轮** —— 第三方没有图标位。

所以老版本上「启动器」那一行是自己**认领**来的（做法与 dshmarket 的
`src/client/settings-nav-icon.ts` 一致，社区同款还有 `dsh-better-sidebar` / `dsh-skill-mcp-panel`）：

1. `document.querySelectorAll('[role="dialog"] nav button')`，挑 `textContent` 等于我们 label
   的那颗按钮，打上 `data-dsh-launcher-nav-icon`；
2. 注入一段 CSS（独立的 `<style data-plugin-css="dsh-launcher-plugin/nav-icon.css">`）：
   `[data-dsh-launcher-nav-icon] svg{display:none}` 藏掉齿轮，`::before` 用
   `background-image:url(<内联 logo>)` 画我们的图标；
3. `MutationObserver`（body / childList+subtree+characterData）覆盖重渲染与切语言，
   `queueMicrotask` 把一串变更合并成一次同步；marker 与 `<style>` 随 `ctx.effect` 一起清理。

**0.2.2 起官方补了这个缺口**：新增 `settings.section.icon` 槽（`kind: list`、`inline`、owner 是
`{ size, active }`），按 `settings.section` 的 id 匹配注册；没有匹配注册时才回退到自带齿轮。
插件现在优先注册这个槽（`LauncherNavIcon`），**官方槽生效时不再认领 DOM**；只有老 DSH（没有
这个槽）才回退到上面的 DOM 认领。槽如果比我们晚声明，会立刻把已挂上的认领拆掉（否则会出现
「logo + 齿轮」两个图标）。

⚠️ 0.2.2 同时改了导航行结构：`<button><span class="navIcon"><svg/></span><span>label</span></button>`
—— 齿轮不再是 button 的直接子节点。所以兜底 CSS 的选择器已放宽为「行内任意 svg」，
`> svg` 的旧写法在 0.2.2 上会漏掉齿轮（**这正是「两个图标」的成因**）。
（第三方插件的同款兜底如果还写 `> svg` / 要求直接子 svg，就会表现成「只剩齿轮」或
「图标 + 齿轮」两种症状，需要它们各自适配。）

两条纪律：

- **空 label 一条都不标**（语言还没解析出来时不能把整个 nav 认成自己的）；
- ⚠️ 认领只在老 DSH 上跑：官方改了设置面板结构（`[role="dialog"] nav button` 不成立）时是
  **零命中** —— 结果是**退回通用齿轮**，不报错、不影响面板与主题通道。

logo 是 `frontend/src/assets/logo.png`（256×256，与启动器窗口品牌区/任务栏同一张）缩到 64×64
后 base64 内联进 `client.js`（约 12KB；页面读不到插件包内文件，data URI 是唯一自洽做法）。
它是**黑底彩色**图，所以**不跟随主题色**（要跟随就得另画一版单色剪影走 CSS `mask` —— dshmarket
用的是那条路）。面板页头那枚 logo 用的是同一份 data URI。

### 生效方式

客户端半边在 **DSH 启动时**装载：改完面板要么在启动器里对该实例「安装·重装」内置插件、
再重启 DSH；要么在 `pnpm run dev:web` 的 HMR 下换装。改能力/行为记得 bump `package.json` 版本。

## 网页端即时通道的门禁：只有内嵌视图接入（0.2.13+）

**规则**：只有**启动器内嵌视图**（启动器前端里的 `<iframe>`）那个页面连启动器的环回桥；
外部浏览器标签页**不连**。外部页面的主题照旧同步，只是走服务端写入 + DSH 广播那条路（约 300ms）。

**为什么**：这条通道天生"每页一条"，而启动器侧的 `pages` 是**每实例一个槽**、新连接踢掉旧连接。
两个页面同时接进来就会互踢 —— 被踢的那页按契约 500ms 重连（退避在每次握手成功时清零，永远停在
第一步），于是 2 次/秒无限振荡。真机日志指纹：连续十几分钟、**每秒恰好 2 条**「网页端已接入」，
而段内「已断开」**为 0**（踢人那条路径是静默的，因为 `pages[id]` 已被新连接覆盖）。

**判据为什么是 `self !== top` 而不是 URL 标记**：内嵌那条带 token 的地址，DSH 会回
`303 See Other → location: ./`，token 换成会话、**query 被整个丢掉**；外部那条（`service.url`，
不带 token）落地同样是 `/`。两者最终 URL 完全相同，`location.search` 是空的，URL 上任何标记都活
不到页面里。（`webserver/index-inject(table)` 钩子也拿不到请求，服务端半边无法按请求区分。）

取不到 `window.top`、或比较抛异常时一律当作"不是内嵌"（不连是安全方向：主题仍会同步）。

**边角（不是 bug，只备注）**：同一条内嵌 URL / 同一个页面出现多条连接（操作失误、或同一页里
客户端半边被装载两次）→ 仍然互踢。正常使用不会出现，且只发生在"同一个 URL 被开了多次"这种
操作失误场景。**不额外加防护**：不加"已有连接就拒绝新连接"——iframe 刷新时新连接可能比旧的
unregister 先到，那样内嵌页会被自己的刷新拒掉、客户端 `disabled=true` 后再也不连，主题静默退回
慢路。这也不是安全边界（token 本来就注入到每个页面），只是接线纪律；真正的边界仍是 Origin 白名单
+ token + launch 校验。

完整推导与实测证据见 `doc/网页端即时通道实现方案.md`。

## 内嵌授权放宽（embedRelax）——上游换过三次形状，别再只看"方法在不在"

启动器把 DSH 界面嵌进自己的跨源 iframe（父页面 `http://wails.localhost`），而 DSH 的会话
cookie 是 `SameSite=Strict`：跨站 iframe 里的请求**永远不带它**。所以内嵌能打开，靠的是服务端
半边按**形状**分派的放宽（`lib/index.js` 的 `applyEmbedRelax`）：

| DSH 形状 | 判据 | 放宽怎么做 |
| --- | --- | --- |
| ≤ 0.2.x | `connection.browserAuth` 还在 | 打三处补丁（`authorizeIndex` / `requestRejection` / `admit`），见 `relaxEmbedAuthLegacy` |
| ≥ 0.3.0-rc.1 | 认证搬出 connection，只有一个 `webserver/authorize` bail 事件 | 见下（`relaxEmbedAuthWeb`） |

### 0.3.0-rc.1：`webserver/authorize` 的 bail 放宽

上游把浏览器认证整个搬进了 `dsh-host-authentication-token`：index 的 token 兑换在
`webserver/request` 里（成功后 303 → `./` 并种 `SameSite=Strict` cookie），`/api` 与 WebSocket
的准入统一走 `webserver/authorize` —— `WebServer.authorize()` 里的 `ctx.bail(...)`，**第一个
非空结论胜出**。`connection` 上还剩 `browserPeer`、`connection.authentication`，以及 exact 路由
直接调用的 `admit`；旧的 `browserAuth` / `authorizeIndex` / `requestRejection` 一个都挂不上
（症状：能力面板「该组合没有 connection 服务」，内嵌入口直接置灰）。

等价的三处放宽（前两处 `prepend`，必须排在 `connection` 自己的监听器之前）：

1. `webserver/request`：跨站 iframe 的 `GET /?token=<有效 launch token>` **不走 303+cookie**，
   而是摘掉 query、打一个本进程随机生成的标记头（`x-dsh-launcher-embed`），再走普通派发直接
   渲染 index。token 从哪来：问 `webserver/entry-url` 事件（上游 `tokenLoginUrl()` 也这么取）。
2. `webserver/authorize`：带标记头的 index 请求、以及内嵌文档自己发的 `/api` / WebSocket
   （`Origin` 或 `Referer` 与请求 `Host` 同源）→ 发 `connection.browserPeer`。
3. `connection.admit`（0.2.22+）：**exact 路由**（dshmarket 的 `/dsh-market/*` 等）注册在
   `webServer` 上，不经过 `webserver/authorize`，而是直接调 `connection.admit`。同一个内嵌
   判据也要包住 `admit`：只把 **401**（没有会话 cookie）换成 `browserPeer`；Host/Origin 不认识
   的 **403 原样透传**。漏了这一层时，聊天 / `/api` 正常，但插件市场整块 401
   （「插件目录加载失败，请稍后重试」）。

两条纪律：**Host/Origin 门照旧**（借 `connection.isTrustedRequest`，只把 `sec-fetch-site`
这一项按放宽语义重判）——陌生来源、陌生 Host（DNS rebinding 形状）一律交回 DSH 原判；
**不再放行跨源白名单**（0.2.x 的 `http://wails.localhost`）——0.3.0 的来源门就在
`isTrustedRequest` 里，认白名单等于绕过它，而启动器页面本来也不直接调 DSH 的 HTTP API。

⚠️ **入口判据不能只看 `sec-fetch-site`（0.2.21 踩过）。** 2026 年的 Chromium —— Edge 159 /
WebView2 158 实测 —— 对**跨站子帧导航**会把整个 `Sec-Fetch-*` 头剥掉，只留 `Referer`：

| 请求 | `sec-fetch-site` | `sec-fetch-dest` | Referer |
| --- | --- | --- | --- |
| 地址栏直接打开 | `none` | `document` | 无 |
| 跨站 iframe 里的 index | **无** | **无** | `http://wails.localhost/` |
| 内嵌文档自己的 `/api` | `same-origin` | `empty` | 同源 |

所以按「`=== "cross-site"`」判会**永远不命中**入口 → DSH 走 303+cookie（跨站 iframe 带不上）
→ 401 页（还带 `frame-ancestors 'none'`，浏览器直接把帧拦掉）。现在的判据是三步：
① 有 `sec-fetch-site` → 只认 `cross-site`（`none`/`same-*` 交回 DSH 走 cookie，普通浏览器更好）；
② 没有 `sec-fetch-site` 但有 `sec-fetch-dest` → 只认 `iframe`；③ 两者都没有 → `Referer` 与
请求 `Host` **不同源**就是内嵌。回归测试在 harness 的 `web` 模式里钉住了这四种形状。

⚠️ **历史坑（≤0.2.x）**：上游换过调用方向（`admit()` 与 `requestRejection()` 的包装关系反了）
与 index 的请求形状（0.2.2-rc.1 起是 Fetch `Request`，头是 `Headers` 实例）。按普通对象
`headers["sec-fetch-site"]` 取恒为 `undefined` → 判据不成立 → 跨站 iframe 的 `/?token=…`
走 303+cookie（cookie 带不上）→ **整页** 401 `dsh web authentication required`。
`headerValue` 现在两种载体都认（`Headers` 走 `.get()`）。

失效时的症状很好认：**网页端（顶层标签页）一切正常，只有内嵌视图**每条 `/api` 401，web boot
读不到 Cordis 清单 → 界面弹「Failed to load plugins / `web boot: 1 entry did not activate`」
（激活时要调 Host API 的那个客户端插件会被标 `failed`）；index 形状变了则是内嵌视图
**整页**只有一行 `dsh web authentication required; reopen the URL printed by dsh web.`。

**纪律**：这一项的能力结论必须是**行为探测**（拿一个"不带 cookie、Origin 与 Host 同源"的合成
请求真跑一遍 `admit`；0.3.0 形状则真跑一遍 `WebServer.authorize` 的 bail 链，index 按上游真实
形状真跑一遍 `authorizeIndex`），不能是"方法在不在"——上游改动方向或请求形状时，方法两个都
还在，形状探测会报 `true`，入口不置灰，用户只能撞 401。回归测试：
`testdata/plugin-embed-harness.mjs`（七种形状 `new` / `old` / `fetch` / `nopeer` /
`web` / `web-broken` / `web-nopeer`）+ `TestEmbedRelaxCapabilityAcrossUpstreamShapes`
（连真桥接断言能力上报）。

0.3.0-rc.1 真机实测（`--port 3099` 起的临时实例）：

| 请求 | 放宽前 | 放宽后 |
| --- | --- | --- |
| 跨站 iframe `GET /?token=<有效>` | 303 + `Set-Cookie`（iframe 带不上） | **200 + index** |
| 跨站 `GET /`（无 token） | 403 | 403（照原判） |
| `POST /api`（无 cookie，Origin 同源） | 401 | 放行（404：路由对空信封的回答） |
| `POST /api`（陌生 Origin） | 403 | 403 |
| WebSocket `/api/remote.mux`（Origin 同源） | 401 | **101** |
| 普通浏览器无 cookie | 401 | 401（不受影响） |

## 会话通知（0.2.14+）

一次 AI 回答**正常结束**、或模型**在等你回答**时，插件推一帧 `notify`，启动器按当前系统弹一条
系统通知（Windows Toast / macOS `osascript` / Linux `notify-send`）。开关在启动器
**「设置 → 通知」**（两个开关，默认开启，改完立即生效，**不需要**重启 DSH）。

| 触发 | 条件 | 通知内容 |
| --- | --- | --- |
| 回答完成 | `turn/end` 且 `reason.kind === "completed"`，且该回合有文本 | 标题 = 会话标题，正文 = 最终回复前 50 字（超出补 `…`） |
| AI 提问 | `tool/call` 且 `name === "ask_user_question"` | 标题 = 会话标题，正文 = `我有一些问题` |

**不发**的场合：子代理 / 工作流子会话；`aborted` / `error` / `interrupted` / `forked` / `blocked` /
`max-tokens` 结束的回合；最终文本为空的回合（只有工具调用的中间步骤）；桥接离线（**不排队不重试** ——
过期的通知比没有更糟）。

标题取值顺序：`sessionTitle` 服务（`get(session)`）→ 本进程见过的 `session/title` 事件 →
**首条真人消息前 20 字**（`source.kind === "user"`，注入的上下文不算）→ `未命名会话`。
首轮回答时标题可能还在生成，所以有这层兜底。

其余纪律：

- **双半包**：监听器只在**当前装载会话**里生效（`session !== s` 直接返回），同一事件只推一帧；
  逐会话状态（本回合文本 / 首条真人消息 / 见过的标题）放**进程级**，装载会话被拆也不丢。
- **启动器侧去重**：帧里的 `id`（`turn-<sessionId>-<turn>` / `q-<callId>-<turn>`）在 10 分钟窗口内只放行一次。
- **启动器侧截断**：标题 120 字、正文 200 字，并把多行文本压成一行（控制字符丢弃）。
- **留痕**：每弹一条写一行右栏日志（`通知（回答完成）：实例 X「标题」正文`）；系统通知后端返回错误时
  追加错误文本，但**不断言"没弹出来"** —— Windows 上 COM 失败 + PowerShell 兜底成功同样返回非 nil 错误。
- 能力项 `sessionNotify` 随握手上报（`ctx.on("session/event")` 注册失败时为 fail + 原因）。

⚠️ 生效方式：装的是**旧副本**就不会推帧。在实例卡片上「安装·重装」内置插件（覆盖为 v0.2.15+），
**再重启该实例一次** —— 插件两半都在 DSH 启动时装载，不重启的话进程里跑的还是旧代码
（DSH 设置 → 启动器 里的「插件版本」是启动那一刻注入的，重装后不重启仍显示旧版本号）。
重启后那个面板的「功能展示」里会出现「回答完成 / 提问通知」这一项；能力面板在没有该项时只作
中性展示，不标红（旧插件属已知良性原因）。

## 主题双向同步

- **即时通道（0.2.6+，默认路径）**：DSH 网页里的客户端半边 `lib/client.js` 直接连启动器的
  环回 WS，启动器点主题 → 页面 `theme.setTheme()` **当场变色**（毫秒级），DSH 自己的配置
  写入在后台跑（客户端 `setTheme` 本来就是乐观更新：先 `publish()` 再 `host.set()`）。
  为什么绕这一下：服务端只能改配置项，一次写入要抢文件锁 + 与 HMR 互斥 + 原子写 +
  两次全量 `describe()`，真机实测 300–350ms；而"改配置 → 网页端 `adopt()` 重绘"这条路
  必然带上这段延迟。**页面在场时服务端插件不再重复写**（同一次点击只写一遍配置）。
  客户端半边的坐标（url/token/instanceId/launchId）由服务端半边用 DSH 官方的
  `webserver/index-inject` 钩子注入成 `window.__DSH_LAUNCHER_BRIDGE__`（DSH 主题插件自己
  也用这个钩子）。页面里自己换主题 → 客户端半边监听 `theme/change` 立刻回报，启动器当场采纳。
- **退回路径（fail-open）**：页面没连上、客户端入口没加载（老 DSH / 约定变更）、
  `page-set-theme` 应用失败 —— 任何一步不成立就自动走下面这条服务端写入路径，
  并在 `page-result` 里说明原因；启动器侧 `pageChannel` 能力项如实显示"未接入"。
  绝不假装成功。
- **DSH → 启动器**：监听共享 profile 的 `ui-theme` settings（`preference`: `light|dark|system`），
  初读 + `settings/document-updated` 事件 + **5s 轮询兜底**（事件冒泡在别的 DSH 版本上不保证；
  真机实测事件路径 77–90ms 就到，兜底只是安全网，频率压低是为了少跑全量 `describe()`）。
  只带 `preference`：`system` 由启动器前端用 `@media (prefers-color-scheme)` 解析，
  插件不做二次解析，也不怕 OS 主题中途变化。
- **启动器 → DSH**：收到 `set-theme` 后调 `settings.update("ui-theme", {preference})` ——
  **不带期望 revision**：`describe()` 要把每个命名空间的 schema 序列化成 JSON 快照，而
  `settings.update` 内部本来就要跑两遍（`write` 的 edit 回调里一次、写完再一次），
  插件再补第三次只为 CAS 不划算；`mergeLayers` 的合并语义本来就保住别人改的其它字段。
  失败重试仍保留（最多两次，针对文件锁超时之类的瞬时错误）。
  写入期间置 `themeWriteInFlight`：自己写出来的 `document-updated` 不再 describe 一次，
  写成功后回 `command-result {ok:true}` + 一条 `theme` 帧；失败回 `{ok:false, error}`，
  并把能力 `themeSet` 降级为失败（下一次 hello 上报），启动器据此提示「只在本机生效」。
- **留痕**：**只在写入失败时**写一行 `主题：写入失败…`（0.2.5 那批逐次打点——收到 set-theme /
  读取用时 / 推送时刻 / 写入完成 / 事件命中——每次点击与每次事件都刷一行，实测把实例日志刷满，
  0.2.10 全部删掉）。只走 `console.error`，不发桥接帧。

## 装载会话与定时器护栏（0.2.7+）

0.2.6 在真机上「DSH 启动 5s 后进程 exit 1」（2026-10-02 00:28 / 00:29 各一次），根因在
**cordis 的计时器不属于调用方**：

- `cordis-plugin-timer` 的 `TimerService.timeout()` 用 `this.ctx.effect(...)` 注册计时器 ——
  `this.ctx` 是 **timer 服务自己的 ctx**，所以 `ctx.timeout(cb, ms)` 排下的定时器
  **不随调用方 fiber 销毁而取消**。
- DSH 会**重复装载**本插件（双半包机制：`dsh.client` 声明让宿主 Loader 里多出一行；真机同一个
  pid 出现两条「已装载」，0.2.5 没有该声明时只有一条）。先装载的那份 fiber 被销毁后，
  它排下的 5s 主题轮询照样到期；回调里再调 `ctx.timeout` 就抛
  `cannot get required service "timer" in inactive context`，而这个异常发生在 timer 回调里
  没人接 → 整个 DSH 进程 exit 1。

0.2.7 的修法（两道，缺一不可）：

1. **装载会话**：每次 `apply` 建一个会话，旧会话先收（取消定时器、关连接）；`ctx.effect` 在
   fiber 销毁时收掉自己的会话（timer 服务不会替我们取消，所以必须自己挂）。留痕（0.2.17 起
   精简，见下）：`会话：装载会话 #N 结束（重新装载 / fiber 销毁）`。
2. **定时器硬护栏** `armTimeout`：所有 `ctx.timeout` 调用统一走它 —— 整个回调包 try/catch
   （异常绝不外逃）、disposer 记进会话、会话已销毁就不排、ctx 失效时留一行
   `定时器 <名字> 排不了（ctx 已失效？已忽略）`。socket 事件与交付重试同样包了护栏。

回归锁：`dsh-launcher/testdata/plugin-dispose-harness.mjs` + Go 用例
`TestPluginTimerGuardSurvivesStaleContext` —— 用假 ctx 复现同一时序（失效后 `timeout` 抛
真机原文的错）：0.2.6 的代码在这条用例里必崩（exit 1，栈落在 `poll`），0.2.7 必须活着退出。

### 启动日志只留三类痕迹（0.2.17）

双半包让每次启动本来就有「#1 → 拆掉 → #2」两趟，早期把每一步都打点（会话开始、已装载、
已取得 appExit/timer、尝试交付续跑负载…）→ 一次启动十几行，把实例日志淹了。0.2.17 收敛为
**只留异常/收尾，不留例行成功**：

| 什么时候打 | 行 |
|---|---|
| 每次 `apply` | `已装载（plugin <版本>，pid <pid>，第 N 次 apply）` |
| 会话被收掉 | `会话：装载会话 #N 结束（重新装载 / fiber 销毁）` |
| 工具撞名（双半包） | `会话：工具 dsh-restart 已由另一行装载注册（双半包），本次跳过：…` |
| 真出错时才有 | `拿不到 appExit…` / `定时器 <名字> 排不了…` / `X 不可用：…` 等 |

去掉的是**例行成功**那几句（会话开始、已取得 appExit、已取得 timer、尝试交付续跑负载），
不变量没变：交付动作照样每次都做，只是「尝试交付」这句话每个进程只说一遍。

**第二处（同日 00:58:33 真机，0.2.7 首跑暴露）**：双半包的第二行装载撞名 ——
`ctx.tools.register("dsh-restart")` 第二次必然抛
`tool "dsh-restart" is already registered`。修复前 `trackRestartTool` 把这个错**原样 rethrow**
→ 该行 `dsh: warning: 1 entry did not activate` → DSH 销毁它的 fiber；而它恰好是**最后建会话的
那一行**（上一行已被 `beginSession` 收掉）→ 插件转入**静默**：桥接不连、主题不再跟随
（0.2.7 之前的表现是崩溃，现在是安静地不工作，更难发现）。

0.2.7 起 `trackRestartTool` **绝不外抛**：撞名按成功上报（工具已由另一行注册好，功能没缺，
留痕 `工具 dsh-restart 已由另一行装载注册（双半包），本次跳过`），其它注册失败只记能力 +
留痕 `工具 dsh-restart 注册失败（已忽略，不影响主题同步）`。会话收尾时若发现"没有存活会话"
也会留一行痕，方便下次一眼看出静默。

回归锁：`dsh-launcher/testdata/plugin-duplicate-tool-harness.mjs` + Go 用例
`TestPluginDuplicateToolSurvivesSecondRow`（修复前 apply 必抛且会话被收掉，修复后必须不抛、
会话还活着）。

## dsh-restart

确认词 `restart-dsh` 不变；子代理/无会话/重复请求护栏不变。区别：

1. 请求经 `restart` 帧提交（含重启完成负载），**收到 `restart-result {ok:true}` 才退出**；
   超时/被拒就报错、不退出 —— 实例不会白死一次。
2. 退出动作在 ack 后 500ms 开始（先让工具结果落盘），**三条计时通道同时挂上**，谁先响算谁
   （`exitStarted` 幂等，重复触发直接忽略）：
   - `timer` 服务注入后的 ctx（`timerCtxRef.timeout`）；
   - `apply` 的 ctx（`ctx.timeout`；在工具上下文里会抛 `cannot get property "timeout" without inject`）；
   - 全局 `setTimeout`（**普通 npm 插件里就是真计时器**）。

   回调里先取退出入口（`ctx.inject(["appExit"])` 缓存 → `ctx.get("appExit")` → `ctx.appExit`）：
   拿到就 `appExit(0)` 优雅退出；3s 内进程还在，就 `process.exit(0)` → `process.reallyExit(0)`
   → `process.kill(pid, SIGTERM|SIGKILL)` 逐个兜底。全程留痕，**没有任何一条分支是静默 no-op**。
   - 为什么三条都挂（0.2.3 真机教训）：只挂 Host 计时器时，DSH 一旦开始关闭，`ctx.timeout`
     排进去的回调就不再触发 —— `appExit(0)` 之后那个 3s 硬退兜底整个没响，进程又活满 20s
     等 launcher 看门狗；而全局 `setTimeout` 那条照样会响。
   - 为什么"全局 `setTimeout` 在插件里不可用"是错的（0.2.2 之前的结论已推翻）：cordis 的
     sandbox（`@deepseek-ai/dsh-cordis-host-runner` 的 `sandbox.js`）确实会把
     `setTimeout/setInterval/setImmediate` 换成"Node timers are unavailable，请用 ctx.timeout"
     的抛错函数，但它只服务**动态包**（`dyn-<n>`，`evaluateHostCode` 在 vm 里求值模型写的
     函数体）；普通 npm 插件跑在宿主进程里，拿到的是真计时器。0.2.3 探针实测：装载时
     `timerCtx.timeout` / `ctx.timeout` / 全局 `setTimeout` 三条都会触发。
   - 留痕走**双通道**：`console.error`（落实例日志）＋ `command-result {id:"", detail}` 帧
     （落 launcher 的 app.log）。刻意不用 `ctx.logger`：实测它的输出两个日志都不进。
3. launcher 侧另有看门狗：ack 后 20s 进程还没退，就强制收掉进程树并按「自重启」重新
   拉起（`launcher_bridge.go` 的 `armRestartWatchdog` + `managedProcess.forceRestart`）。
   插件退出失败最多多花 20 秒，不会把实例卡在"已确认却不动"的状态。
4. 新进程启动后由 launcher 主动推 `pending` 帧；注入「重启完成」成功再发
   `pending-consumed`；确认前负载留在 launcher 内存，下次启动重新下发
   （旧 `pending.json` 的跨重启语义原样保留）。

## 续跑交付（0.2.8+）

「重启完成」这条续跑消息由 launcher 推 `pending` 帧、插件注入会话后回 `pending-consumed`
（见上节第 4 条）。0.2.8 修的是它在**双半包**下失效：

- 真机事故（2026-10-02 01:27）：进程重启与插件重挂载全绿（新 launch、能力快照、网页端即时通道
  接入），但发起会话里**再没出现过**「重启完成」—— 会话文件里最后一条 `plugin:` 注入停在 0.2.4
  时代（SEQ 6972）。整条交付链当时只写 `ctx.logger`，真机两个日志都不进 ⇒ 事后无法判断断在哪一腿，
  这本身就是必须先修的缺口。
- 机理：0.2.6 起 `dsh.client` 让每次启动都出现「装载会话 #1 → 拆掉 → #2」。负载常落在 #1 的
  socket 上，而旧实现 `pendingHandled` 一次闩死（#2 握手时的重发被忽略）＋ 重试
  `armTimeout(..., ctx)` 绑死在 #1 的 ctx 上（#1 一收，那一发 500ms 重试随定时器一起消失）。

0.2.8 的三条修法：

1. **交付绑当前存活会话**：`attemptDelivery()` 每次都用当时的 `ctxRef`/`session`；重试不再传 ctx
   （`armTimeout` 触发时才取），会话换了就自然落到新会话上。
2. **跨会话补做**：`pendingDelivery` 是进程级状态（`pending/attempts/state/gen/inflight`），不放在
   会话里；新会话装载后 `resumePendingDelivery()` 隔 300ms 再试一次；重复下发的负载若还停在
   `waiting`，借那次握手立刻再试。
3. **可见痕迹**：交付链改走 `deliveryTrace`（`console.error` → 实例日志 ＋ `command-result` 帧 →
   app.log），形如 `重启续跑：收到续跑负载（…）/ 交付未就绪（…），500ms 后重试（1/6）/
   已向会话 … 注入重启完成消息（通道 plugin/notice，第 2 次尝试）`。

另外两处：同一会话里同时只允许一发在飞（`inflight` + `inflightSession`），并用 `gen` 代号丢弃过期
结果 —— **绝不重复注入**；重试用尽后释放幂等闸（旧实现会让 `dsh-restart` 在这整个进程生命周期里都被
拒），能力 `restartDelivery` 只在**真的投递成功**时报 ok（回退成功也算成功，避免把顶栏胶囊染红）。

回归锁：`dsh-launcher/testdata/plugin-pending-reload-harness.mjs` + Go 用例
`TestBridgePendingRedeliveryAfterSessionReload` —— 复现"负载落在会话 #1 → #1 被拆 → 会话 #2 必须
补交且只交一次，并回 `pending-consumed`"；恢复旧语义（重复下发一律忽略 + 不补做）时该用例必红
（实测 `HARNESS FAIL: 8s 内会话 #2 没有补交续跑负载`）。

### 0.2.9：交付要等"服务就绪"，不是等"重试次数"

0.2.8 修好了"跨装载补交"，但真机复验（2026-10-02 02:43）暴露了下一层问题：

```
重启续跑：交付未就绪（sessionController 服务不可用（该 profile 未挂载 Web 会话控制器）），500ms 后重试（1/6）
… 40000ms 后重试（6/6）
重启续跑：已向会话 … 注入重启完成消息（通道 plugin/notice，第 7 次尝试）   ← 靠"重新装载的握手"救回来的
```

两个毛病：①**那句话是错的** —— profile 明明有会话控制器，只是重启后头 1~2 秒它还没装配好；
②6 次重试预算被**必然失败**的尝试烧光，而真正该等的事件（cordis 的 `ctx.inject` 回调）没被利用。

0.2.9 的做法：

- `apply` 里挂 `ctx.inject(["sessionController"], (scCtx) => { sessionControllerCtx = scCtx; attemptDelivery(); … })`
  —— 服务装配好的那一刻就会回调，交付立刻走；
- `deliverRestartComplete` 优先用这个就绪 ctx；取不到时抛带 `SESSION_CONTROLLER_PENDING` 标记的错误；
- `attemptDelivery` 的 catch 对标记分支只置 `waiting` + 1s 兜底重排，**不消耗 `RETRY_DELAYS_MS` 预算**；
- 文案改成"sessionController 尚未就绪（重启后服务仍在装配，等它就绪再交付）"。

回归锁：`testdata/plugin-session-ready-harness.mjs` + `TestBridgePendingDeliveredWhenSessionControllerLate`
—— 复现"服务 500ms 后才就绪"，断言交付只成功一次、是"第 1 次尝试"、没有 `交付未就绪`、也没有那句误导文案；
反向验证：把标记改回旧语义，用例必红（实测 `FAIL: 没有走「等就绪」的路径`）。

## 能力握手

`pluginLoaded / restartTool / themeReport / themeSet / embedRelax / restartDelivery / sessionNotify`
随 `hello` 快照上报 —— 握手即"本次启动"，陈旧判定（launchId 比对）整个消失。

另有一个**启动器侧**的项 `pageChannel`（不在上面的快照里，由启动器自己看"这个实例有没有
网页端连接"）：接入 = 主题即时通道可用；未接入 = 主题仍会同步，只是要多等 DSH 自己写一次
配置（约 300ms）。它**不参与**握手版本比对，只作展示与诊断。

## 开发

- 改了能力或行为：**bump `package.json` 版本号**（启动器用 内置 vs 已装 版本比对分诊）。
- Go：`cd dsh-launcher && go test ./...`（`launcher_bridge_test.go` 有真 socket 协议测试，
  `launcher_bridge_plugin_test.go` 用 node 跑本插件的真代码做端到端契约测试，没有 node 自动跳过）。
  网页端半边的契约在 `testdata/plugin-client-harness.mjs`：模块形状 + 设置分区注册形态 +
  fail-open 三例（无坐标 / `slots.inject` 不回调 / 没有 slots 服务）+ **导航行认领**（假 DOM +
  假 `MutationObserver`：只认领自己那行、重渲染后重新认领、销毁后摘干净、空 label 不认领）
  + 真 WS 主题通道；还借前端 node_modules 的 **真 react/react-dom** 做一次 SSR 冒烟
  （取不到就跳过，打印 `HARNESS SSR SKIPPED`，不为此造依赖）。
- 构建：`wails build`（AGENTS.md 强制项）。
