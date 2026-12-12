# agents.md — DSH Launcher 开发流程约定（AI 代理工作手册）

> 本文档是后续所有开发任务的**强制流程**。做任何改动前先读一遍；改动完成后必须按「构建」一节自己收尾，
> 不要等用户来跑命令。

## 0. 铁律（每次开发必须遵守）

1. **布局约定：菜单放左边，输出放右边。**
   - 左侧 = 主导航菜单（Sidebar：实例 / 插件市场 / 设置）。
   - 右侧 = 运行日志 / 进度输出面板（三栏布局的第三列）。
   - 任何新功能、进度展示、日志输出都必须放进**右侧第三栏**，**禁止做成覆盖式悬浮层/抽屉弹层**
     （用户已明确否决过 overlay 抽屉：不要 `position: fixed` + transform 滑出的盖层，要做成随窗口伸缩的常驻列）。
   - **唯一例外（已拍板，别再"纠正"回去）**：启动器自更新弹窗 `UpdateDialog` **自带完整日志**。
     自更新是系统级动作，与"当前实例"这个上下文无关，塞进右栏会污染标签语义（右栏三个标签都挂在
     当前实例上）；所以 `LogTab` 保持三标签不变，升级进度与日志留在弹窗里（见 `doc/版本升级实现方案.md` §6.3）。
     除这一处外，进度 / 日志输出仍一律进右侧第三列，仍然禁止覆盖式抽屉。
2. **完成后自己执行 `wails build`**（见第 5 节）。这是收尾动作，不是可选项。
3. 布局改动后，主内容必须自动让出宽度给右栏（`flex` 布局），右栏收起时主内容回满全宽。

---

## 1. 项目一句话

**DSH Launcher**：一个 Windows 桌面 GUI 启动器（Wails v2 + Go 后端 + React 18 / TS / Vite 前端），
以「目录 + 版本」的方式启动 DeepSeek Harness，提供实例管理、版本查询、实时日志、插件市场、系统托盘。

## 2. 技术栈

| 层 | 技术 |
|---|---|
| 桌面壳 / 后端 | Wails v2.10.2 + Go（绑定方法在 `dsh-launcher/*.go`） |
| 前端 | React 18 + TypeScript + Vite 3（`dsh-launcher/frontend/`） |
| 前端样式 | 单文件 CSS：`src/style.css`（设计 token）+ `src/components/market.css`（市场页） |
| 前后端通信 | `window.go.main.App.*`（绑定方法）+ `window.runtime.EventsOn/Off`（事件流） |

## 3. 界面布局规范（三栏）

```
+-------------------------------------------------------------+
| Header：… [刷新版本] [最小化到托盘] [运行日志]                |
+--------+----------------------------------+-----------------+
| Sidebar| 主内容                           | 运行日志右栏    |
| 菜单   | (实例 / 插件市场 / 设置)          | (440px)         |
| (204px)|                                  | 实例标签 / 市场  |
+--------+----------------------------------+-----------------+
```

- **左侧**：`Sidebar.tsx`，三个导航项：实例 / 插件市场 / 设置。
- **中间**：`InstancesView` / `MarketView` / `SettingsView`，随 `view` 切换。
- **右侧**：`LogDrawer.tsx`，常驻第三列 `log-drawer`（`open` / `closed` 通过宽度 440px↔0 过渡）。
  右栏内部：
  - 顶部：标题「运行日志」+ 副标题 + ✕ 收起。
  - 标签行：**三个平分宽度的纯标签**「实例日志 / 市场任务 / 兼容性」。
  - 实例选择器不在标签行里，而是挂在标题「运行日志」右边（`.log-inst-select`）：它是"我在看哪台"的
    全局上下文，混在标签里读起来不一致（用户明确要求）。
    - 换实例**不切标签**（`pickLogInstance` 只 `setActiveLogId`）：在「兼容性」页换实例应留在兼容性页。
      实例卡片上的「查看日志」走的是另一个回调（`showLog`，会打开右栏并切到日志页）。
    - 右栏打开时若还没选实例，`App.tsx` 会自动选中一台（优先运行中的），否则日志面板是空的。
    - ⚠️ 不要再改回"每个实例一个标签"：实例一多就横向滚动，把后面两个固定标签挤没（用户已否决）。
  - 主体：实例标签 → `LogPanel`（实时日志 / 过滤 / 搜索 / 自动滚动）；市场任务标签 → `market-drawer-panel`（安装/卸载进度流 + 取消/清空）；兼容性标签 → `caps-panel`（能力探测结论，见第 9 节）。
- **Header 按钮顺序**：`运行日志` 按钮**常驻在「最小化到托盘」右边**（顺序不能乱）。
  打开时高亮 `btn-accent` 并显示「收起日志」；有实例启动/运行或市场任务时带绿色脉冲点 `live-dot`。
- **启动器自更新入口**（`update.go` + `UpdateDialog.tsx`）：顶栏版本 pill 可点（有更新时变强调色 + 红点）；
  mac 布局与内嵌 DSH 视图下品牌区不渲染、没有这个 pill，那两种场景走「设置 → 关于与更新」或托盘「检查更新」。
  更新是**系统级动作**：它的进度与完整日志留在弹窗里（§0.1 的唯一例外），**不要**搬去右栏、
  也**不要**为此新增右栏标签（右栏三个标签都挂在"当前实例"这个上下文上）。
- **自更新跨平台**（`update_apply.go`）：三平台共用"重命名运行中的目标 → 新内容写回原路径"这条策略；
  Windows 换裸 exe、Linux 换 tar.gz 里的裸二进制、macOS 换 `ditto` 打的 zip 里的整个 `.app`（沿用原包名）。
  ⚠️ 解包必须**先整体验路径再解**（tar.gz 两遍扫描）：边扫边取会在遇到目标文件时提前返回，
  后面的 `../` 条目就漏检了。

### 自动弹出规则（必须保持）
- **实例启动 / 重启 / 自动启动** → 自动打开右栏并选中该实例标签（`openLogs('logs')` + `setActiveLogId`）。
- **插件市场安装 / 卸载** → 自动打开右栏并切到「市场任务」标签（`onShowMarketLogs()` → `openLogs('market')`）。
- 市场页只保留一条**精简状态条**（`market-strip`：正在安装 X… + 取消 + 查看进度），完整输出在右栏。

### 实例顺序（可拖拽）
- `InstancesView` 卡片左上角手柄（`.inst-grip`）可拖动重排，键盘聚焦后 ↑/↓ 等价；Esc 取消不落盘。
- **新建的实例插到列表最前面**（`instanceStore.add` 前插，不是 append）：刚建完就该在第一眼看到的位置。
- `instanceStore` 的顺序是**唯一真相**——实例列表、日志标签页、托盘菜单都按它渲染。
- 落盘走 `ReorderInstances`：后端**只接受当前 id 集合的一个排列**，stale / 缺项 / 重复项一律拒绝并原样返回，
  前端用返回值把 UI 掰回（所以永远不会因为前端列表过期而丢实例）。
- 拖动时列表是实时重排的（不给浮动 ghost），并且**不要用 pointer capture**：实时重排会让 React 挪动 DOM 节点，
  节点被重新插入就会丢 capture。用 window 级 pointermove/pointerup 监听。

### 实例卡片（两行两段，别再改回 ⋯ 下拉 / 单行铺一排裸文字）
- 卡片两行，左右两段：左 `.instance-ident`（行 1 = 名称 + 状态徽标；行 2 = 版本 / 来源 pill + 自启开关 + 目录尾巴
  `.instance-path`），右 `.instance-ops`（上行 `.instance-ops-main` = 服务标签 + 启动/停止；下行 `.inst-bar` 次级操作条）。
  两边等高、右侧整列贴右；目录那一格是弹性尾巴，专门用来吃掉卡片中段的空白。
- 操作**全部摊开**、不再收进 ⋯ 菜单（用户明确要求"几个子菜单放出来"），统一放在 `.inst-bar` 里，
  **图标 + 文字**（`lucide-react`），顺序：安装·重装 / 初始化｜屏蔽插件｜查看日志｜编辑｜删除。
- **没有独立的「打开」按钮**：卡片上打开 DSH web 的入口就是「已就绪」标签（`button.instance-svc-tag`，
  带 `ExternalLink` 小图标）——左键打开（只有服务可达时才可点，否则 `aria-disabled` + `is-static`），**右键复制地址**。
  ⚠️ 左键打开与右键复制都必须走**带 token 的地址**（`GetEmbedURL`，拿不到才回退 `ServiceState.URL`）：
  `ServiceState.URL` 不带 token，外部浏览器打开只会停在 401；带 token 的那个顶层打开会 303 种 cookie，
  等于完成一次真实登录（所以也才会出现在 DSH 的「设备管理」里）。复制时要提示「带登录令牌、勿公开分享」。
- **主操作（启动/停止）单独一个、固定在最右上角**：启动是 `btn-primary`（实心，`Play` 图标）、
  停止是 `btn-ghost`（`Square` 图标），`.inst-power` 定宽所以两种状态不跳位。
- **窄档（卡片 ≤760px）只有一条规则：操作区往左压，什么都不换行**（用户原话："右边按钮直接在左边之上给他
  压住就行了"）。`container-type: inline-size` 挂在 `.instance-card` 上，`@container` 判定 —— 跟窗口宽度
  不是一回事，侧栏 / 右栏都会吃宽度：
  - 行 1 = 名称 + 状态 …… 服务标签 + 启动/停止（**永远不被压**）；行 2 = 版本 / 来源 / 自启 / 目录，
    右段被操作条**压住**（硬切，不是省略号、不是整行隐藏、不是折到第三行）。
  - 做法：操作区盒子**宽度算 0**（`flex: 0 0 0; width: 0`）且**不设 `margin-left:auto`**（auto margin 会吃掉
    剩余空间、身份区就不再 grow），身份区因此拿到整行宽度、操作区被挤到行尾；操作区内部仍是"启动 / 操作条"
    两行（高 62，靠 `align-items: flex-end` 整块向左溢出）。`.instance-ident` 的 `flex-basis` 同时降到 140px
    （它只是"什么时候换行"的预留、不是实际宽度；不降的话运行中的卡片「服务标签 + 启动 = 166px」放不进行 1）。
  - ⚠️ 子块必须 `flex: none; width: max-content`：容器宽度是 0，不写的话操作条被压成 0 宽、
    5 个按钮一列一列折下去，卡片涨到 200px。
  - ⚠️ **别改成 `position:absolute` + `display:contents`**：那样操作区高度塌成一行，操作条上沿会盖住
    「启动」按钮（踩过）。
  - ⚠️ **别再加"放不下就把第二行藏掉 / 让操作条另起一行"的兜底** —— 那就又变成两种样子了，用户明确否过。
  - 卡片 ≤640px 时只把按钮变窄（`.inst-act { font-size: 0; gap: 0 }`，只留图标，文字仍在 `title` 里），
    规则不变、继续压。不这么做，386px 的操作条在更窄的卡片上会盖住自启开关、甚至溢出卡片左边。
  - 实测（卡片 360~1060 逐档扫）：**高度全程 84px**（含宽档，一屏永远等高）；名称 / 状态从不被压；
    操作条从不溢出卡片；自启开关在卡片 ≥440px 时始终可见可点（<440 会被压住，那一档没有更好的解）。
- 宽档（>760px）：身份区两行 + 操作区两行并排。身份区 `flex-basis`（300px = 名称 `max-width` 260 +
  状态徽标 ≈ 60 + 间隙）就是"什么时候让操作区换行"的阈值 —— 宽档真放不下时仍走
  `.instance-body { flex-wrap: wrap }` + `.instance-ops { margin-left: auto }` 这条兜底（正常窗口不触发）。
  ⚠️ 这个值写大了会**提前**换行：写 380 时「身份区 380 + 操作区 374 + 间隙 20」＝ 774，
  超过常见可用宽度（实测 724），于是停止中的卡片全部掉成四行（高 137px），
  而运行中的卡片操作条少一个「重装」（309）没超、仍是两行 84px —— 一屏里高矮不齐。
  调这个值前先量 `.inst-bar` 的实际宽度和可用宽度，别凭感觉写。
  ⚠️ `.instance-ops` 的 flex 必须是 `0 1 auto`（写 `none` 会在窄窗口横向溢出卡片）。
- **第二行（版本 / 来源 / 自启 / 目录）放不下时整行隐藏**（`.instance-ident-meta.is-hidden` → `display:none`），
  不把目录剪成「…\deepseek\harness…」：剪过的目录既看不出是哪个目录、又白占版面。判定在 `InstanceCard.tsx`
  里**实测**——把这行的 `width` 临时设成 `max-content`，量出"不剪字需要多宽"，再跟 `.instance-ident` 的
  可用宽度比。两条纪律：
  1. **需求宽度只在内容变化时量一次**（`useLayoutEffect` 清缓存 + `ResizeObserver` 观察身份区，之后只做比较），
     否则每张卡片每帧都要强制重排；
  2. **不能靠"先藏起来再量"**：`display:none` 量出 0 → 判定放得下 → 显示 → 又放不下 → 来回抖。藏起来时沿用
     上次量到的需求宽度，只有内容变了才恢复显示重测。
  隐藏后启动版本 / 自启状态只在 tooltip（`metaTip`，已补上这两项）和「编辑」表单里能看到。
- 拖拽手柄是自绘的 `GripDots`（两列 × 5 行圆点，见 `InstanceCard.tsx`）：lucide 的 `GripVertical` 只有 3 行，
  在两行高的卡片里又短又小。手柄按钮仍是 `.inst-grip` + `align-self: stretch`。
- 实例名 / 目录的 tooltip（`metaTip`）第一行是完整名字：窄窗口名字会被省略号截断，用户永远能看到全称。

## 4. 前端代码约定

### 4.1 状态管理
- **跨组件共享状态一律提升到 `App.tsx`**：实例日志 `logs`、`activeLogId`、右栏开合 `logsOpen` / `logsTab`、
  市场任务流 `marketLogs` / `marketOp`（`MarketOpState`，见 `types.ts`）。
- **传给子组件的回调必须用 `useCallback` 稳定化**（`showToast` / `openLogs` / `clearMarketLogs` / `cancelMarket` /
  `showMarketLogs` / `setMarketRunning`）。
  ⚠️ 踩过的坑：内联箭头函数每次渲染都是新引用 → 子组件挂载 effect（如 `api.marketOpRunning()`）会反复触发，
  把运行态覆盖成 false。子组件要同步的一次性状态请在挂载时做，且其 `onMarketRunning` 等回调必须稳定。
- 事件订阅**单一所有者**：Wails 事件全部在 `App.tsx` 的 effect 里订阅并统一清理
  （`api.onLog/onStatus/onNotice/onMarketLog/onMarketStatus/onCloseRequest` + 对应 `off*`）。
  子组件（如 MarketView）**不要**自己再 `EventsOn` 同一事件，避免重复订阅/互相 `EventsOff` 清掉对方。

### 4.2 事件流速查（api.ts）
| 事件 | 载荷 | 用途 |
|---|---|---|
| `dsh:log` | `LogEvent` | 实例日志行 |
| `dsh:status` | `StatusEvent` | 实例状态变化 |
| `dsh:notice` | `NoticeEvent` | 顶部 toast |
| `dsh:market-log` | `MarketLogEvent` | 市场操作输出行 |
| `dsh:market-status` | `MarketStatusEvent` | 市场任务运行/完成/失败/取消 |
| `dsh:update-log` | `{ line }` | 启动器自更新输出行（**渲染在 `UpdateDialog` 里**，见 §0.1 例外） |
| `dsh:update-status` | `UpdateStatusEvent` | 自更新阶段/进度（check→download→verify→apply） |
| `dsh:update-open` | — | 托盘「检查更新」→ 前端开弹窗并发起检查 |
| `dsh:close-requested` | — | 点窗口 ✕ |

### 4.3 样式
- 新增 UI 用现有设计 token（`--bg/--panel/--accent/--border/--radius/--sp-*` 等，见 `style.css` 顶部），不要自创色值。
- 通用样式进 `style.css`；仅市场页相关的进 `market.css`。

## 5. 构建（完成后的收尾动作，自己做）

```bash
# 1) 前端类型检查 + 构建（必须通过）
cd dsh-launcher/frontend && npm run build        # = tsc && vite build

# 2) 打包桌面 exe（自动重编前端 + Go，产物 build/bin/dsh-launcher.exe）
cd dsh-launcher && wails build
```

> `frontend/dist/`、`build/bin/`、`*.exe` 均在 `.gitignore`，不入库。
>
> **版本号**：顶栏品牌区的版本 pill 读 `dsh-launcher/version.go` 的 `version`（默认 `dev`，
> 表示本地构建）。发版时用 ldflags 注入，不要手改源码：
> `wails build -ldflags "-X main.version=0.1.5"`。前端拿不到版本时不渲染 pill。
>
> **最佳适配版本**：同一个文件里的 `bestFitDSHVersion` = "我们实际验证过、各项能力都正常的 DSH 版本"。
> 它**只用于推荐**（版本列表打「最佳适配」标签、实例表单在下拉里标注并在偏离时给一句提示），
> **绝不用来门控** —— 功能能不能用始终由能力探测决定（见第 9 节）。完整验证过一个新版本后改它，
> 或 `wails build -ldflags "-X main.bestFitDSHVersion=0.1.6-rc.1"`。取不到就不打标签、不提示。

## 6. 验证方式

- 前端纯 UI 改动可先用浏览器预览验证：`cd dsh-launcher/frontend && npm run preview -- --port <port>`
- 用 Playwright 打开 `http://localhost:<port>` 前，**注入 stub** 覆盖 `window.runtime` 与 `window.go.main.App`
  （Wails 绑定只在 WebView2 内存在，普通浏览器里会抛错）：
  - `window.runtime.EventsOn/EventsOff` 把回调存到 `window.__dshCbs`，用 `EventsEmit(name, data)` 模拟事件。
  - `window.go.main.App.*` 全部返回 async 桩数据（如 `GetInstances` 返回示例实例数组）。
- 可验证：三栏几何（sidebar 204 / 内容 / 右栏 440，收起=0）、Header 按钮开关、启动自动弹出 + 日志滚动、
  市场安装自动弹出 + 进度流 + 运行态保持。
- 构建产物验证以 `wails build` 成功为准（产物在 `build/bin/dsh-launcher.exe`，无需额外部署）。

## 7. 提交约定

- 中文提交信息，前缀与仓库历史一致：`feat:` / `fix:` / `ui:` / `docs:` / `refactor:`。
- 例：`ui: 运行日志改为右侧常驻第三栏（侧边栏|内容|日志）+ 实例启动/插件安装自动弹出展示进度`。
- 只提交 `dsh-launcher/frontend/src/**` 等源码；`dist/`、`build/bin/`、`*.exe` 不入库。
- 换行符警告（LF→CRLF）可忽略，不影响提交。

## 8. 常见坑速查

1. 布局必须是三栏常驻列，**不是浮层**——用户明确否决过 overlay 抽屉。
2. 回调不 `useCallback` → 子组件 effect 反复触发 → 状态被覆盖（已修过一次，别再犯）。
3. 同一 Wails 事件只能有一个订阅所有者（在 App），子组件勿重复 `EventsOn`/`EventsOff`。
4. 浏览器里 `window.runtime`/`window.go` 不存在，预览必须先 stub。
5. `npm run build` 通过 ≠ 桌面已更新；必须 `wails build`（产物 `build/bin/dsh-launcher.exe`）才算完成。
6. 启动/安装类动作的 toast、日志提示语统一指向「右侧」面板（如“日志见右侧面板”），别写“下方”。
7. 预览 stub 里 `window.runtime` 必须实现 `EventsOnMultiple`（Wails v2 生成代码在用它，缺了直接白屏）。
8. **跨 shell 层不要比 pid。** 实例 / 市场命令走 `cmd /c`（`shellCommand`），`cmd.Process.Pid` 是
   **外壳 cmd.exe** 的 pid，而 DSH / 插件报的是 node 进程的 pid（cmd → npx → node）。两者按构造
   永远不相等 —— 拿它判断"是不是同一次运行"会 100% 误报。要判断同一次启动请用注入的一次性
   `DSH_LAUNCH_ID`（见 `newLaunchID` / `stalePluginReport`）。
9. **拿不准就不要下结论。** 本仓库反复踩到同一类错误：把探测的"没有证据"当成"失败"，于是功能
   一切正常却报红。凡是缺凭据、缺报告、状态还没落定的场合一律不报（或标 `unknown`），
   把确定的问题留给确定的证据。
10. **启动横幅里的地址可以是任何 authority，别再按 loopback 写死。** 0.3.0 的远程访问
    （`--host <局域网 IP>` / `--public-url … --trusted-host …`）会把对外地址印在同一行
    `dsh web: …?token=…` 上。三条连带纪律：① `extractWebURL` 保留**原始 host**（绑了局域网 IP
    后 `127.0.0.1` 不监听；`--public-url` 还带挂载前缀）；② 探活按 `dialTarget(u)` 拨那个 host
    （通配地址才换回环、没端口按 scheme 补 80/443），并额外兜底探一次 `configuredServiceURL`
    （按 `--host`/`--port` 推的本机地址，`--public-url` 在后面连不上时靠它进 ready）；
    ③ 内嵌地址 = **探通的那个基地址** + 横幅里的 `RawQuery`（对外地址只对别的设备有效）。
    另外 `pageOriginSet` 要把实例公布的 Origin 也列进去，否则网页端即时通道静默失效。
    表单侧（`InstanceForm`）的「远程访问」区块在版本 ≥0.3 时出现，地址候选由后端
    `ListLocalAddresses` 枚举（别让用户手填 IP）；`--host` / `--public-url` / `--trusted-host`
    三个 flag 与 `--no-open` 同一套处理：从 `extraArgs` 里剥出来喂给表单、保存时再拼回去
    （**不要在输入框里让用户手写这三个 flag**，会与区块双写）。

---

## 9. 兼容性探测（能力门控）——不要绑 DSH 版本号

上游 DSH 迭代快，启动器有几处必然咬住它内部实现的地方（启动日志格式、loader YAML、插件私有接口）。
对这些耦合点，**按能力探测，不按版本号分支**：版本号是上游控制的时间戳，用户装的是 `latest`，
任何"版本 → 预设"的白名单表都必然滞后一步；而真正的判定条件（那个内部方法还在不在）与版本号没有因果关系。

规则：

1. **探测结论必须有出口。** 只写 logger 等于静默失效（内嵌那次排查了好几轮，就是因为插件探测到
   接口变了只 `return`）。插件连上 loopback WebSocket 桥后第一帧 `hello` 把结论全量上报（见插件 README），
   launcher 在 `capabilities.go` 读回并补上自己的探测项，汇总到右栏「兼容性」标签。
2. **只在有明确结论时才拦。** `embedRelax=false` → 对应入口置灰 + 显示原因；没有报告 / 取不到报告
   → **不拦**（fail-open）。"没有报告"混淆了多种原因（插件版本旧、未安装、报告还没上报），
   硬拦会把本来能用的功能锁死。判断逻辑集中在 `util.ts` 的 `embedGateReason()`。
   ⚠️ **面板行是三态**：`ok` / `fail`（标红）/ `unknown`（中性灰，`CapabilityItem.Unknown=true`）。
   unknown = "没有结论 / 不适用"：插件没装、桥接没起来、已装副本是旧版都属于**已知良性原因**。
   **面板一旦误报就会失去可信度** —— 用户看到功能明明正常却满屏红灯，就会学会无视它。所以凡是
   "功能其实还能用"的情况一律 unknown，不要图省事标红；前端所有计数（按钮徽标、标签红点、面板副标题）
   只统计 `!ok && !unknown`。分诊集中在后端 `pluginReportAbsentReason()`，前端不再做二次判断。
3. **契约放在自己的边界上。** 桥接信封的 schema 由 launcher + 插件双方约定，不依赖 DSH 的任何私有格式。
   面板里每个 `CapabilityItem.id` 是稳定契约键（前端按 id 门控），改名等于破坏兼容。
4. **陈旧报告要失效。** 启动实例前先清掉该实例的内存握手记录（"有握手" = "本次运行报告过"），
   再用启动器注入的一次性 `DSH_LAUNCH_ID` 与握手里的 `launchId` 比对，对不上才标"可能已过期"。
   ⚠️ **不要用 pid 判断**（见第 8 节第 8 条：跨 `cmd /c` 外壳层的 pid 按构造不相等，会 100% 误报）；
   任一侧缺 `launchId`（旧版插件）时不下结论。
5. **熔断名单只在真出事时加。** 探测有盲区（形状在、语义变），那时才需要"已知坏组合 → 禁用"的黑名单；
   不要预先为每个版本写启用表。
6. **内置插件是两条半边，而且会被重复装载。** `lib/index.js`（服务端半边：桥接握手、`dsh-restart`、主题写盘）与
   `lib/client.js`（网页端半边：只连桥接做主题即时通道）分别靠 `package.json` 里的 `dsh.client` + `exports["./client"]`
   声明被宿主 Loader 和 DSH 网页加载。⚠️ 一旦声明 `dsh.client`，宿主会**重复装载服务端半边**（同一 pid 两条「已装载」），
   于是模块级状态与定时器都必须按"随时可能被拆掉重来"写：定时器回调一律包 try/catch，自己持有 disposer 并随 fiber
   销毁取消（`cordis-plugin-timer` 的 `ctx.timeout` **不替调用方取消**，拿失效 ctx 续排会抛
   `cannot get required service "timer" in inactive context` 直接把 DSH 打挂）；跨装载会话的续跑负载要落在**进程级**
   变量里，新会话装载时补做。**改了能力或行为必须 bump 插件 `package.json` 版本**（启动器用「内置 vs 已装」版本比对分诊）。
7. **网页端即时通道只给内嵌视图接（0.2.13+）。** 只有**启动器内嵌视图**（启动器前端里的 `<iframe>`）那个页面连桥接，
   外部浏览器标签页**不接** —— 主题照旧同步，走服务端写入 + DSH 广播（约 300ms）。
   ⚠️ 判据只能是 `self !== top`，**不能用 URL 标记**：内嵌那条带 token 的地址会被 DSH 用 `303 → ./` 换成会话、query
   整个丢掉，与外部页面最终 URL 相同（`webserver/index-inject(table)` 也拿不到请求，服务端半边无法按请求区分）。
   ⚠️ 启动器侧的 `pages` 是**每实例一个槽**（新连接踢旧连接），只有"一个实例同时只有内嵌视图这一条 page 连接"时它才
   成立；两个页面同时接进来会互踢成 **2 次/秒**的无限振荡（被踢那页 500ms 重连，退避在握手成功时清零）。所以**不要**
   把门禁去掉、也**不要**改成集合语义/页面侧选举来"兜住"多页面 —— 门禁之下单槽语义是对的。
   推导与证据见 `doc/网页端即时通道实现方案.md`。
8. **内嵌放宽按「认证接口在哪儿」分派，不按版本号。** 判据只有一条：`connection.browserAuth` 在不在。
   在 → ≤0.2.x 的三处补丁（`relaxEmbedAuthLegacy`）；不在且有 `webServer` → 0.3.0+ 的
   `relaxEmbedAuthWeb`（`webserver/request` 截住跨站 `GET /?token=` 直接渲染 index + 打随机标记头，
   `webserver/authorize` bail 时给 `browserPeer`）。两个监听器都必须 `prepend`：前者要抢在
  `host-authentication-token`（它对 `/?token=` 处理完不调 `next`）之前，后者要抢在 `connection`
  自己的 deny 之前。**Host/Origin 门照旧**，借 `connection.isTrustedRequest`（只把 `sec-fetch-site`
  一项按放宽语义重判），陌生来源、陌生 Host 一律交回 DSH；**不要**再放行跨源白名单。
  ⚠️ **0.3.0 的 `connection.admit` 没有消失**：exact 路由（典型是 dshmarket 的 `/dsh-market/*`）
  不经过 `webserver/authorize`，而是直接调 `connection.admit`。放宽必须同时包 `admit`（插件 0.2.22+）：
  命中原有内嵌判据时**先**发 `browserPeer`，不能先调原 `admit` —— 原 `admit` 的 Host/Origin 门看到
  `sec-fetch-site: cross-site` 会直接 403，等它先判就永远轮不到放宽。陌生来源 / 陌生 Host 仍交回原判。
  launch token 从公开事件 `webserver/entry-url` 取（上游 `tokenLoginUrl()` 同一条路），别去碰
   认证插件内部对象。能力结论必须是**行为探测**（真跑一遍 `WebServer.authorize` 的 bail 链）。
   证据与真机实测表见插件的 README「内嵌授权放宽」；回归测试是 harness 的七种形状 + 一条连真桥接的 Go test。
   ⚠️ **入口判据不能只看 `sec-fetch-site`**：Edge / WebView2 158+ 对跨站子帧导航会把整个
   `Sec-Fetch-*` 剥掉（只剩 `Referer`）。按 `=== "cross-site"` 判会永不命中 → 303+cookie →
   401 页带 `frame-ancestors 'none'` → 内嵌视图被浏览器拦掉（症状是「改了局域网地址就打不开」）。
   正确判据：有 `sec-fetch-site` 只认 `cross-site`；没有就看 `sec-fetch-dest` 是否 `iframe`；
   两者都缺时用「`Referer` 与请求 `Host` 不同源」兜底。

入口：实例页标题右侧的「兼容性检查」按钮（`InstancesView` 的 `.compat-check-btn`）。有问题的实例数直接
落在按钮上（**只统计已跑起来（ready/running）的实例** —— 启动中不判定，否则"报告还没上报"会一直误报；
是否装了桥接插件、桥有没有起来由后端 `pluginReportAbsentReason()` 分诊，判定为 unknown 而非红色），
点击后打开右栏「兼容性」标签并落到第一台出问题的实例。判定规则集中在 `util.ts` 的 `capsAlert()`。
注意 `.instances-toolbar` 是 `VersionView` 共用的，实例页的布局微调要用 `.instances-toolbar-main` 修饰类收窄。

---

## 10. 图形会话的环境继承（Linux / macOS）—— 双击启动找不到 npm

桌面环境里双击启动的进程继承的是**会话环境**（systemd `--user` → 显示管理器 → 文件管理器 / D-Bus 激活 /
gnome-shell），这条链**从不读 `~/.bashrc`**；而 nvm / fnm / volta / asdf / pnpm 恰好都把「追加 PATH」写进交互式 rc。
于是双击启动时启动器里 `npx/npm/pnpm` 全部 not found，终端里 `./dsh-launcher` 却一切正常。
引导逻辑全在 `env_boot.go`（`main()` 里、建任何子进程之前跑一次；结论落 app.log，用户可见出口是
「设置 → 前置环境」的版本复核）。四条**别改回去**的结论：

1. **只在真缺工具时才动手**：三个 CLI 都能解析就一个字节都不改 PATH（终端启动路径行为完全不变）；
   文件系统探测完还缺才去问登录 shell，全程 fail-open。
2. **`-ic` 优先，不是 `-lic`**：Linux 终端起的是"交互式非登录"shell，直接读 `~/.bashrc` —— nvm/fnm 的安装脚本
   正写在那儿；登录 shell 只有在 `~/.profile` 里 source 了 `~/.bashrc` 时才读得到它
   （真机实测：只有 `~/.bashrc` 时 `bash -lic` 拿不到 nvm 的 PATH，`bash -ic` 能）。macOS 终端默认登录 shell，
   顺序反过来；dash/ksh 的 `-i` 读 `$ENV`，所以 `-lc` 在前。
3. **探针必须开自己的会话（`SysProcAttr = newSysProcAttr()`，unix 即 `Setsid`）**：GUI 启动没有控制终端，
   交互式 shell 会卡在作业控制握手上一去不回（实测 `bash -ic … </dev/null` 永不返回，`setsid bash -ic …` 正常）。
   不开会话 = 这个兜底在它唯一要解决的场景里恒失败。
4. **超时必须具备 SIGKILL 语义**：交互式 bash **忽略 SIGTERM**，`timeout`（默认 TERM）杀不掉它；
   Go 的 `CommandContext` 用 SIGKILL 才有效，再加 `cmd.WaitDelay` 防止孙进程攥着管道不放。
   预算按"整个探测阶段"封顶（`loginShellBudget`），单个 shell 另有 `loginShellAttemptCap`，
   rc 里的 `sleep` / `read` 都拖不住启动。

⚠️ 不要为了"少起一个进程"把探测推迟到首次用到 npm 时：`applyProxyToCmd` 是用 `os.Environ()` 重建子进程 env 的
（`proxy.go`），只有**改进程自身环境**（`os.Setenv("PATH", …)`）才能一次覆盖 `shellCommand` / `exec.LookPath` /
`os.Environ` 三条路径；晚做还会让自动启动的实例抢在引导之前。<br>
⚠️ 打包成 deb/rpm/AppImage 都不改变这个结论（Flatpak/snap 反而更糟：沙箱里 PATH 固定、`$HOME` 也不是真实家目录）；
   决定因素只有"启动器进程自己的 PATH"。纯逻辑（PATH 合并、nvm 版本挑选、`env -0` 解析）刻意不加 build tag，
   在 Windows 上也能 `go test` 覆盖。

---

## 11. 启动目录二选一 —— 自动版本目录 / 手动固定目录

实例的「启动目录」现在**显式二选一**：`Instance.AutoDir=true`（自动）时后端按
`<设置 → 工作目录>/<版本号>` 创建并保存成具体路径；工作目录留空时默认是
`<用户主目录>/dsh_versions`（所以默认会得到 `dsh_versions/0.3.0-rc.1`）。
`AutoDir=false`（手动）就是原来的固定目录，行为完全不变，两种模式共存。

- 解析集中在 `settings.go` 的 `autoInstanceDir` / `autoVersionDirName`（版本号里的路径分隔符与 Windows
  非法字符一律换成 `_`，防止手填版本号拼出目录穿越）；`SaveInstance` 建目录，`LaunchInstance` 对
  `AutoDir` 实例再补建一次（目录被手动删掉也能启动）。
- 表单（`InstanceForm`）**显式二选一**：「自动创建」只读展示 `<工作目录>/<版本号>`（不可修改，随版本 /
  工作目录实时更新）；「手动指定」才出现可编辑输入框与「浏览」按钮。新建默认自动、编辑按 `AutoDir` 回填，
  源码启动强制手动；卡片 tooltip 会标「自动生成」。
- `SaveInstance` **只认显式 `AutoDir=true`** 才自动建目录；`AutoDir=false` 且目录为空直接报错 ——
  不再用"空目录 = 自动"猜用户意图（两种方式必须由界面明确选择）。
- 源码启动必须给真实源码目录，不能自动建。
- 改「设置 → 工作目录」不会主动搬移已创建的实例；自动实例在**下次保存**时按当前工作目录重算路径
  （旧目录保留，不自动删除）。`SetWorkDir` 会先 MkdirAll 验证路径可用，相对路径直接拒绝。

---

## 12. 重启 DSH 不卸载内嵌页面 —— 让页面自己重连

内嵌视图加载的是带 token 的 DSH 页面。DSH 重启时进程状态会短暂离开 `ready|running`，
**不能**因此清空 `embedUrl` 或卸载 iframe：那一页本身会重连。`App.tsx` 的规则：

- `embedHeldId` 粘住最后一次真正运行的实例；`embedInstance = dshLive ?? (embedMode ? held : null)`。
  只有退出内嵌视图或实例被删除才清 URL。
- 拿到"同一 origin、只是 token 变了"的新地址时**保持 iframe 不动**（换 src 会把正在重连的页面再加载一次）；
  只有 host / port 变了才换 src。
- 手动「刷新界面」会先向后端取一次最新 token 再重载（重启后旧 token 可能已失效）。
- `restartDsh` 仍走 stop→launch；空窗期只影响状态徽标，不影响 iframe。**stop 前先调一次
  `GetEmbedURL` 固化当前 token 地址** —— 刚切进内嵌视图时解析可能还没跑完，先 stop 会让地址
  立刻变空，页面被「正在从实例启动日志解析 DSH 地址…」顶掉（重启前已就绪的实例不该出现这个）。
