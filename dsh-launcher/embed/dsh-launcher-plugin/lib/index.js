/**
 * dsh-launcher-plugin — launcher ↔ 实例的单线桥接插件。
 *
 * 一条 loopback WebSocket 线（dsh-launcher 启动的 127.0.0.1 临时端口 + 随机 Bearer token，
 * 经 env DSH_LAUNCHER_EVENTS / DSH_LAUNCHER_TOKEN 注入；插件把基地址换成 ws://…/ws，
 * token 放在握手头里）承载三件事：
 *
 *   1. 主题同步（双向）：初读共享 profile 的 ui-theme 设置，变化即推 theme 帧，launcher 转成
 *      dsh:theme 事件驱动自身换肤；launcher 里的主题控件下发 set-theme 帧，插件把新值写回
 *      ui-theme（DSH 网页端订阅同一个 ns，打开的页面会当场换肤）；
 *      0.2.6 起还有一条**即时通道**：本插件把桥接坐标注入 DSH 页面（webserver/index-inject），
 *      页面里的客户端半边 lib/client.js 直接连桥接 —— 点启动器的主题按钮，页面当场换肤、
 *      启动器当场跟上，而"把配置写进 profile"（实测 330–350ms）交给 DSH 自己在后台完成。
 *      页面没连上/没加载客户端入口时自动退回服务端写入（fail-open，绝不假装成功）；
 *   2. dsh-restart：确认词 restart-dsh；发 restart 帧**拿到 ack 才退出**，拿不到 ack 就报错不退出
 *      （实例不会白死一次）。退出动作 500ms 后开始：三条计时通道（timer 服务 ctx、apply 的 ctx、
 *      全局 setTimeout）同时挂上，先 ctx.appExit(0) 优雅退出（DSH 自己还有 5s 强制退出上限），
 *      3s 内进程还在就 process.exit / reallyExit / 进程信号逐个兜底，全程留痕、绝不静默卡死；
 *   3. 能力握手：连上后第一帧 hello 是全量快照（能力 + 主题），之后能力变化增量重发；
 *      断线按 RETRY_DELAYS_MS 退避重连，重连成功即重发快照（自愈）；
 *   4. 会话通知：一次回答正常结束（turn/end 且 reason.kind==="completed"）推一帧 notify
 *      （标题 + 最终回复前 50 字），模型用 ask_user_question 提问时也推一帧（标题 +「我有一些问题」）；
 *      由 launcher 决定是否弹系统通知（开关在启动器「设置 → 通知」，默认开启）。
 *
 * 重启完成的续跑负载也不落盘：重启前随 restart 帧提交，新进程连上后 launcher 主动下发
 * pending 帧，注入「重启完成」成功后回 pending-consumed 确认（确认前负载留在 launcher，
 * 下次启动会重新下发 —— 旧版 pending.json 的语义原样保留）。
 *
 * 零文件：本插件不在实例目录写任何状态文件。缺 env（非 launcher 拉起）时静默降级：
 * 不拦启动、不注册副作用，右栏能力面板按"没有握手"中性展示（fail-open）。
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import z from "@deepseek-ai/schemastery";

/** 稳定 Cordis 插件名。 */
const name = "dsh-launcher-plugin";
/** 硬依赖：工具注册表 + timer 服务（`ctx.timeout`，退出与交付都要延时）。 */
const inject = ["tools", "timer"];
/** 无配置：装载与否完全由 launcher 的挂载覆盖层决定。 */
const Config = z.object({});

const CONFIRM_WORD = "restart-dsh";
/** 连接重连 / 交付重试退避（对齐 dsh-self-mcp 的成熟节奏）。 */
const RETRY_DELAYS_MS = [500, 1500, 4000, 10000, 20000, 40000];
/** WebSocket.readyState 的 OPEN。 */
const WS_OPEN = 1;
/** 等 launcher 应答（restart ack）的上限。 */
const RESTART_ACK_TIMEOUT_MS = 5000;
/** 重启：ack 之后多久开始退出（让 dsh-restart 的工具结果先落盘）。 */
const RESTART_EXIT_DELAY_MS = 500;
/** 优雅退出没生效时的观察窗（DSH 自己的强制退出上限是 5s，这里更早动手）。 */
const RESTART_EXIT_VERIFY_MS = 3000;
/** 新装载会话就绪后，隔多久补做还没完成的续跑交付（等服务挂齐再试）。 */
const RESUME_DELIVERY_DELAY_MS = 300;
/** sessionController 还没装配好时的等待重排间隔。这**不是失败**，不消耗重试预算：
 *  0.2.8 真机复验（02:43）显示重启后头 1~2 秒里 `ctx.get("sessionController")` 取不到
 *  （服务仍在装配），旧实现把它当失败烧掉 6 次重试，并打出一句误导性的
 *  "该 profile 未挂载 Web 会话控制器"——profile 明明有，只是还没就绪。 */
const SESSION_WAIT_RETRY_MS = 1000;

/** DSH 主题设置命名空间（dsh-client-ui-theme 写进共享 profile 的 ui-theme）。 */
const THEME_NS = "ui-theme";
const THEME_PREFERENCES = new Set(["light", "dark", "system"]);

// —— 桥接端点（dsh-launcher 经 env 注入；缺任一项 = 非 launcher 拉起，静默降级）——
const bridgeURL = process.env.DSH_LAUNCHER_EVENTS ?? "";
const bridgeToken = process.env.DSH_LAUNCHER_TOKEN ?? "";
const instanceId = process.env.DSH_INSTANCE_ID ?? "";
const launchId = process.env.DSH_LAUNCH_ID ?? "";
const supervised = bridgeURL !== "" && bridgeToken !== "";

//#region 桥接连接管理（一条 WebSocket，见 launcher_bridge.go）
const capabilityState = new Map();
/** apply() 的 ctx：日志 / timer / appExit。 */
let ctxRef = null;
/** DSH 的退出入口（dsh-cmdline 在 host ctx 上 provide 的 appExit），经 inject 缓存。
 *  真机 0.2.2 打点显示 `ctx.get("appExit")` 本来就能取到（来源：ctx.get），缓存只是兜底；
 *  取用顺序见 resolveAppExit。 */
let appExitRef = null;
/** timer 服务注入后的 ctx：`ctx.timeout` 只在这个 ctx 上保证可调用
 *  （真机上工具里直接用 apply 的 ctx 调 `ctx.timeout` 会抛
 *  `cannot get property "timeout" without inject`）。 */
let timerCtxRef = null;
/** 退出流程是否已开始：三条计时通道都可能触发回调，这里只放行一次。 */
let exitStarted = false;
/** 当前连接（null = 未连接）。 */
let socket = null;
/** 已发起升级、握手还没完成。 */
let connecting = false;
/** 是否曾成功连上（只影响日志与退避节奏）。 */
let online = false;
let retryIdx = 0;
let retryScheduled = false;
let syncScheduled = false;
/** 已读到的 ui-theme preference（'' = 尚未读到）。 */
let themePreference = "";
/** settings 服务（主题读写的唯一入口；未就绪为 null）。 */
let settingsService = null;
/** 我们自己的 ui-theme 写入进行中：这期间的 document-updated 是自己写出来的，
 *  监听器不必再 describe 一次（那次 describe 会把回程时间再抬一截）。 */
let themeWriteInFlight = false;
/** 主题诊断锚点：收到 set-theme 的时刻，只用于把各段耗时打进实例日志。 */
let themeAnchor = 0;
/** 待交付的重启完成负载（null = 无）。 */
let pendingRestart = null;
/**
 * 待交付的续跑负载（进程级，**跨装载会话存活**）。形状：
 *   { pending, attempts, state: "idle"|"waiting"|"delivering"|"delivered"|"gaveup",
 *     gen, inflight, inflightSession }
 *
 * 为什么不放在 session 里、也不做"一次闩死"：0.2.6 起 `dsh.client` 让每次启动都出现
 * 「装载会话 #1 → 拆掉 → #2」，负载若落在 #1 的 socket 上，交付必须能在 #2 里补做。
 * 2026-10-02 01:27 真机事故：负载被 #1 收到、闩死 + 重试绑在 #1 的失效 ctx 上，
 * 「重启完成」再没进过会话（会话文件里最后一条注入停在 0.2.4 时代）。
 */
let pendingDelivery = null;
/** sessionController 注入就绪后的 ctx（进程级）：重启后该服务比插件晚装配，
 *  交付必须等它 —— 只有 `ctx.inject(["sessionController"], ...)` 拿到的 ctx
 *  才保证此刻服务可解析。 */
let sessionControllerCtx = null;
/** settings 服务是否就绪（用于 5s 后给 themeReport 一个可见结论）。 */
let settingsReady = false;
/** themeReport 是否已给出结论（未给出 = 面板不显示该行，fail-open）。 */
let themeReportSettled = false;
/** 已发出、等 launcher 回应的请求：id → { resolve, reject }。 */
const inflight = new Map();
/** 当前装载会话（见 beginSession/endSession）：apply 可能被调用多次，每次一个会话。 */
let session = null;
/** 会话序号，只用于留痕对账。 */
let sessionSeq = 0;
/** 「尝试交付续跑负载」是否已经留过痕：双半包会让 sessionController 注入回调跑两次，
 *  同一句话不该打两遍（交付动作本身每次都照做，只有日志去重）。 */
let resumeAttemptTraced = false;

/** 记一条能力结论。reason 只在 ok=false 时有意义，写人话（原样显示在面板上）。
 *  结论随 hello 快照发给 launcher —— 握手即报告，没有文件、没有陈旧判定。 */
function setCapability(id, ok, reason = "") {
	capabilityState.set(id, { id, ok, reason });
	scheduleSync();
}

/** 插件自身版本（读不到就留空，不影响握手本身）。 */
function pluginVersion() {
	try {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		return typeof pkg.version === "string" ? pkg.version : "";
	} catch {
		return "";
	}
}

/** 统一信封（见实现方案 §2.2）。 */
function envelope(type, payload) {
	return { type, instanceId, launchId, payload };
}

/** 桥接的 WebSocket 地址：env 给的是 http://127.0.0.1:<port>，换成 ws://…/ws。 */
function bridgeSocketURL() {
	const url = new URL("/ws", bridgeURL);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

/** 发一帧给 launcher。未连接返回 false（调用方决定退避/重连后补齐）。 */
function sendFrame(type, payload) {
	if (socket === null || socket.readyState !== WS_OPEN) return false;
	try {
		socket.send(JSON.stringify(envelope(type, payload)));
		return true;
	} catch (error) {
		ctxRef?.logger?.warn?.(`[dsh-launcher-plugin] 帧发送失败（${type}）：${error.message}`);
		return false;
	}
}

/** 全量快照：能力 + 主题。hello 幂等（launcher 直接替换内存里的最近握手），
 *  每次（重）连都发 —— launcher 的内存态随它自己的启动清零。 */
function sendSnapshot() {
	return sendFrame("hello", {
		plugin: name,
		pluginVersion: pluginVersion(),
		reportedAt: new Date().toISOString(),
		capabilities: [...capabilityState.values()],
		theme: themePreference ? { preference: themePreference } : undefined,
	});
}

/**
 * 把桥接连接坐标注入 DSH 页面（`webserver/index-inject` 钩子，dsh-client-ui-theme 用的是同
 * 一个钩子、同一批行形状）。页面里的客户端半边（lib/client.js）靠它连上 launcher 的 loopback
 * 桥，走主题即时通道：点启动器的主题按钮，页面当场换肤、启动器当场跟上，而"把 ui-theme 写进
 * 共享 profile"（实测 330–350ms）放到后台跑。
 *
 * 注入的是一段 body 脚本，token 因此出现在页面里。这不新增暴露面：token 本来就随 env 进了实例
 * 进程（页面脚本与实例同源），且 launcher 侧对 page 角色做了门控 —— 只认主题帧 + Origin 白名单
 * + launch 校验（见 launcher_bridge.go 的 handlePageHello）。
 *
 * 只在 launcher 拉起的实例里注入：没有桥接坐标的页面连不上，注入只是噪音。
 */
function injectPageCoordinates(ctx) {
	if (!supervised || !instanceId || !launchId) return;
	const coordinates = {
		url: bridgeSocketURL(),
		token: bridgeToken,
		instanceId,
		launchId,
		plugin: name,
		pluginVersion: pluginVersion(),
	};
	ctx.on("webserver/index-inject", (table) => {
		table.push({
			kind: "script",
			placement: "body",
			text: `window.__DSH_LAUNCHER_BRIDGE__ = ${JSON.stringify(coordinates)};`,
		});
	}, { prepend: true });
}

/**
 * 装载会话。apply() 在真机上会被调用多次（0.2.6 实测同一个 pid 出现两条「已装载」），
 * 每次装载建一个新会话；旧会话的定时器与连接必须先收掉，否则残留回调会打在失效 ctx 上。
 */
function beginSession() {
	endSession("重新装载");
	const s = { id: ++sessionSeq, disposed: false, timers: new Set() };
	session = s;
	// 这里**故意不打点**：双半包（dsh.client）每次启动本来就会 #1 → 拆掉 → #2，
	// 逐条打印只会把实例日志刷满（见 apply 里的「已装载」+ endSession 的收尾痕迹）。
	return s;
}

/** 收掉当前会话：取消定时器、关掉连接。只有"当前会话"会被收 —— 旧会话的清理不能误伤新会话。 */
function endSession(reason) {
	const s = session;
	if (s === null) return;
	session = null;
	s.disposed = true;
	for (const dispose of s.timers) {
		try {
			dispose();
		} catch {
			// 取消失败无所谓：回调里的护栏兜得住
		}
	}
	s.timers.clear();
	try {
		socket?.close?.();
	} catch {
		// 关闭失败同样无所谓
	}
	socket = null;
	connecting = false;
	online = false;
	retryScheduled = false;
	syncScheduled = false;
	guardTrace(`装载会话 #${s.id} 结束（${reason}）`);
}

/** 当前会话是否还活着（定时器 / 连接 / 收帧回调的第一道门）。 */
function sessionAlive() {
	return session !== null && !session.disposed;
}

/**
 * 定时器硬护栏 —— 0.2.6 真机"启动 5s 后 DSH 进程 exit 1"的修复点。
 *
 * cordis 的 `ctx.timeout()` 把计时器登记在 **timer 服务自己的 ctx** 上
 * （cordis-plugin-timer 的 `TimerService.timeout`：`this.ctx.effect(...)`），
 * 所以调用方 fiber 销毁**不会**取消它。fiber 失效后回调照跑，回调里任何 `ctx.timeout`
 * 都会抛 `cannot get required service "timer" in inactive context`；这个异常发生在 timer
 * 回调里，没有人接 → 整个 DSH 进程 exit 1。
 *
 * 因此这里做三件事：①整个回调用 try/catch 包住，异常绝不外逃；②把 disposer 记进会话，
 * 随会话销毁主动取消；③会话已销毁就干脆不排。
 */
function armTimeout(label, callback, delay, ctx = ctxRef) {
	const s = session;
	if (s === null || s.disposed) return null;
	const run = () => {
		if (s.disposed) return;
		try {
			callback();
		} catch (error) {
			guardTrace(`定时器 ${label} 回调异常（已吞掉，不影响 DSH）：${error?.message ?? String(error)}`);
		}
	};
	const target = ctx ?? ctxRef;
	if (target === null || typeof target.timeout !== "function") return null;
	let dispose = null;
	try {
		dispose = target.timeout(run, delay);
	} catch (error) {
		guardTrace(`定时器 ${label} 排不了（ctx 已失效？已忽略）：${error?.message ?? String(error)}`);
		return null;
	}
	if (typeof dispose === "function") {
		if (s.disposed) {
			try {
				dispose();
			} catch {
				// 无所谓
			}
			return null;
		}
		s.timers.add(dispose);
	}
	return dispose;
}

/** 包一层"绝不外逃"的回调：socket 事件与宿主回调都可能落在已经失效的 ctx 上。 */
function guarded(label, fn) {
	return (...args) => {
		if (!sessionAlive()) return undefined;
		try {
			return fn(...args);
		} catch (error) {
			guardTrace(`${label} 回调异常（已吞掉，不影响 DSH）：${error?.message ?? String(error)}`);
			return undefined;
		}
	};
}

/** 防抖的全连：能力变化 → 150ms 后合并成一次快照。 */
function scheduleSync(delay = 150) {
	if (!supervised || !sessionAlive()) return;
	if (syncScheduled) return;
	syncScheduled = true;
	armTimeout("scheduleSync", () => {
		syncScheduled = false;
		maintain();
	}, delay);
}

/** 退避重连（封顶 RETRY_DELAYS_MS 末位，永不停止：主题同步需要长期在线）。 */
function scheduleRetry() {
	if (retryScheduled || !supervised || !sessionAlive()) return;
	retryScheduled = true;
	const delay = RETRY_DELAYS_MS[Math.min(retryIdx, RETRY_DELAYS_MS.length - 1)];
	retryIdx += 1;
	armTimeout("scheduleRetry", () => {
		retryScheduled = false;
		maintain();
	}, delay);
}

/** 保证连接 + 重发快照。连接失败/断开统一由 onclose → scheduleRetry 接管。 */
function maintain() {
	if (!supervised || !sessionAlive()) return;
	if (socket !== null) {
		sendSnapshot();
		return;
	}
	connect();
}

/** 建立 WebSocket：Bearer 放握手头（Node 的全局 WebSocket 支持自定义头，token 不进 URL）。
 *  没有全局 WebSocket（老 Node）→ 静默降级，不重试、不加副作用。 */
function connect() {
	if (!supervised || connecting || socket !== null || !sessionAlive()) return;
	if (typeof WebSocket !== "function") {
		ctxRef?.logger?.warn?.("[dsh-launcher-plugin] 当前 Node 没有全局 WebSocket，桥接不可用（静默降级）");
		return;
	}
	connecting = true;
	let ws;
	try {
		ws = new WebSocket(bridgeSocketURL(), { headers: { authorization: `Bearer ${bridgeToken}` } });
	} catch (error) {
		connecting = false;
		ctxRef?.logger?.warn?.(`[dsh-launcher-plugin] WebSocket 构造失败：${error.message}`);
		scheduleRetry();
		return;
	}
	ws.onopen = guarded("桥接 onopen", () => {
		connecting = false;
		socket = ws;
		retryIdx = 0;
		if (!online) {
			online = true;
			ctxRef?.logger?.info?.("[dsh-launcher-plugin] 已连接 launcher 桥接");
		}
		// 重连后的第一件事就是重发全量快照（launcher 只认内存里的最近一次握手）。
		sendSnapshot();
	});
	ws.onmessage = guarded("桥接 onmessage", (event) => handleFrame(event.data));
	ws.onclose = guarded("桥接 onclose", () => {
		if (socket === ws) socket = null;
		else if (socket !== null) return; // 当前连接是别人：这条是旧连接的尾巴，别动状态
		connecting = false;
		failInflight("桥接断开");
		if (online) {
			online = false;
			ctxRef?.logger?.warn?.("[dsh-launcher-plugin] 与 launcher 的桥接断开，按退避重连");
		}
		scheduleRetry();
	});
	// 错误细节交给随之而来的 onclose 统一处理（Node 会把 error 后接一个 close）。
	ws.onerror = () => undefined;
}

/** 收帧分发。未知类型忽略（协议只增不改，老新两侧不会互相打死）。 */
function handleFrame(raw) {
	if (!sessionAlive()) return;
	let frame;
	try {
		frame = JSON.parse(typeof raw === "string" ? raw : String(raw));
	} catch (error) {
		ctxRef?.logger?.warn?.(`[dsh-launcher-plugin] 收到无法解析的帧：${error.message}`);
		return;
	}
	switch (frame?.type) {
		case "pending":
			receivePending(frame.payload?.pending ?? null);
			return;
		case "set-theme":
			void applyThemeCommand(frame.payload);
			return;
		case "restart-result":
			settleRequest(frame.payload);
			return;
		default:
			return;
	}
}

/** 请求 / 应答：发帧 + 等 launcher 回带同一 id 的结果帧。
 *  断线或超时都 reject —— 调用方据此报错、不退出进程。 */
function request(type, payload, timeoutMs = RESTART_ACK_TIMEOUT_MS) {
	return new Promise((resolve, reject) => {
		const id = randomUUID();
		if (!sendFrame(type, { ...payload, id })) {
			reject(new Error("launcher 桥接未连接"));
			return;
		}
		inflight.set(id, { resolve, reject });
		armTimeout("请求超时", () => {
			const entry = inflight.get(id);
			if (entry === undefined) return; // 已应答
			inflight.delete(id);
			entry.reject(new Error("等待 launcher 应答超时"));
		}, timeoutMs);
	});
}

/** 结算一条请求应答（restart-result）。 */
function settleRequest(payload) {
	const id = typeof payload?.id === "string" ? payload.id : "";
	const entry = inflight.get(id);
	if (entry === undefined) return;
	inflight.delete(id);
	if (payload?.ok === true) entry.resolve(payload);
	else entry.reject(new Error(payload?.error ?? "launcher 拒绝"));
}

/** 断线时把所有等待中的请求一次性拒掉（否则工具调用会一直挂着）。 */
function failInflight(reason) {
	for (const [id, entry] of inflight) {
		inflight.delete(id);
		entry.reject(new Error(reason));
	}
}

/** 主题增量推送（幂等状态）。未连接就跳过：重连后的快照会带上当前值。 */
function pushTheme(preference) {
	if (!supervised) return;
	if (!sendFrame("theme", { preference })) {
		ctxRef?.logger?.debug?.("[dsh-launcher-plugin] 桥接未连接，主题推送跳过（重连后随快照补齐）");
	}
}
//#endregion

//#region 重启完成交付（复用 dsh-self-mcp 的成熟套路：agent.followup 优先、prompt 回退）
/**
 * 续跑交付留痕：stderr（→ launcher 捕获的实例日志）+ 一条 `command-result` 帧（→ app.log 面板）。
 *
 * 为什么不用 `ctx.logger`：真机实测（2026-10-01 22:16）它的输出既不进实例日志、也不进
 * app.log。2026-10-02 01:27 那次「重启完成」缺席正是因为这个盲点 —— 整条交付链没有任何
 * 痕迹，事后无法判断它断在哪一腿。交付一次最多写 6 条退避痕 + 1 条结论，噪声可控。
 */
function deliveryTrace(line) {
	try {
		console.error(`[dsh-launcher-plugin] 重启续跑：${line}`);
	} catch {
		// 日志写不出去不能影响交付
	}
	try {
		sendFrame("command-result", { id: "", ok: true, detail: line });
	} catch {
		// 桥接没连上就算了：stderr 那份已经落在实例日志里
	}
}

/** 折叠行上的一行摘要（`notice` 形态的 `summary`）。 */
const NOTICE_SUMMARY = "DSH 已重启完成，继续执行";
/** 一行摘要上限，对齐 @deepseek-ai/dsh-llm 的 CONTEXT_SUMMARY_MAX_CHARS。 */
const CONTEXT_SUMMARY_MAX_CHARS = 120;

/** 「重启完成」注入正文。 */
function restartCompleteText(pending) {
	return `[dsh-restart 完成] 上次调用 dsh-restart 后进程已重启完成。`
		+ `原因：${pending.reason ?? "(未说明)"}；发起会话：${pending.sessionId}；`
		+ `重启请求时间：${new Date(pending.requestedAt).toISOString()}。`
		+ `请继续刚才的调试任务；若有插件需要重启才生效，请据此继续验证。`;
}

/** 递归冻结，等价 @deepseek-ai/dsh-util-values 的 deepFreeze。 */
function deepFreeze(value) {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const key of Object.keys(value)) deepFreeze(value[key]);
	}
	return value;
}

/** 截断一行摘要，语义对齐 @deepseek-ai/dsh-llm 的 boundContextSummary。 */
function boundSummary(summary) {
	return summary.length <= CONTEXT_SUMMARY_MAX_CHARS
		? summary
		: `${summary.slice(0, CONTEXT_SUMMARY_MAX_CHARS - 1)}…`;
}

/** 构造一条 plugin 来源的 user 消息（等价 @deepseek-ai/dsh-llm 的 createUserMessage）。
 *
 *  不 import 该包：插件装在 <profile>/.dsh-builtin 下，而 @deepseek-ai/dsh-llm 不是 profile 的
 *  直接依赖，装载期解析失败会连工具一起挂掉。这里只依赖 node:crypto 的 randomUUID——
 *  inbox 投影对该消息用 z.custom() 校验，唯一硬要求是 id 全局唯一。
 *
 *  消息来源形态（v4，producer-owned）：
 *    `source.kind='plugin:dsh-launcher-plugin'` + `form='notice'` 是产品既有的语义通道：
 *    模型看到完整 content，客户端（dsh-client-ui-chat 的 contextProvenance/contextForm）
 *    把该条渲染成 inject 折叠行，并在折叠行上显示 summary —— 不会以「用户气泡」出现。 */
function createPluginNotice(text, summary) {
	return deepFreeze({
		id: randomUUID(),
		role: "user",
		content: [{ type: "text", text }],
		source: { kind: `plugin:${name}`, form: "notice", summary: boundSummary(summary) },
	});
}

/** 首选通道：agent 级 followup + plugin/notice 来源（绕开 sessionController.prompt 的
 *  user 消息铸造，仍走产品自己的消息路径，不手工改事件日志）。 */
async function deliverAsPluginNotice(controller, pending, text) {
	if (typeof controller.resolveAgent !== "function") {
		throw new Error("sessionController.resolveAgent 不可用");
	}
	const resolved = await controller.resolveAgent(pending.sessionId);
	if (resolved === null || typeof resolved !== "object") {
		throw new Error(`resolveAgent 返回异常: ${JSON.stringify(resolved ?? null)}`);
	}
	if (resolved.error !== void 0) {
		throw new Error(`resolveAgent 失败: ${JSON.stringify(resolved.error)}`);
	}
	const agent = resolved.agent;
	if (agent === void 0 || typeof agent.followup !== "function") {
		throw new Error("Agent 驱动接口不可用（缺少 followup）");
	}
	agent.followup(createPluginNotice(text, NOTICE_SUMMARY));
}

/** 投递「重启完成」并唤醒发起会话。首选 plugin/notice；失败回退 prompt() 保证送达。
 *  返回实际成功的通道名（只用于留痕）。能力 `restartDelivery` 只在**真的投递成功**时才报 ok ——
 *  回退过程中不报 false，否则一次成功的回退会把顶栏胶囊染成红的（fail-open：宁可不说，不可误报）。 */
async function deliverRestartComplete(ctx, pending) {
	// 优先用注入就绪的 ctx：重启后 sessionController 比插件晚装配，apply 的 ctx 此刻可能取不到。
	const controller = (sessionControllerCtx ?? ctx).get("sessionController");
	if (controller === void 0) {
		// 不是"没挂载"，是"还没装配好"——标成可等待状态，别烧重试预算。
		const error = new Error("sessionController 尚未就绪（重启后服务仍在装配，等它就绪再交付）");
		error.code = "SESSION_CONTROLLER_PENDING";
		throw error;
	}
	const text = restartCompleteText(pending);

	try {
		await deliverAsPluginNotice(controller, pending, text);
		setCapability("restartDelivery", true);
		return "plugin/notice";
	} catch (error) {
		deliveryTrace(`plugin/notice 通道投递失败（${error?.message ?? error}），回退到 sessionController.prompt()`);
	}

	if (typeof controller.prompt !== "function") {
		throw new Error("sessionController.prompt 不可用");
	}
	const result = await controller.prompt({
		requestId: `launcher-restart-${pending.sessionId}-${Date.now()}`,
		sessionId: pending.sessionId,
		mode: "queue",
		content: [{ type: "text", text }],
	}, new AbortController().signal);
	if (result === null || typeof result !== "object" || result.accepted !== true) {
		throw new Error(`prompt 未被接受: ${JSON.stringify(result ?? null)}`);
	}
	setCapability("restartDelivery", true);
	return "sessionController.prompt";
}

/** 收 launcher 下发的续跑负载（替代旧版 GET /pending）。
 *
 *  launcher 在**每次握手**都会重发当前负载（它只在收到 pending-consumed 后才删），所以这里
 *  必须按负载身份去重；但"重复下发"不等于"不用管"——若上一发还停在 waiting（例如重试计时器
 *  排在了已失效的 ctx 上），这次握手正好是补做的时机。
 */
function receivePending(pending) {
	if (pending === null || pending === undefined) return;
	if (typeof pending !== "object" || !pending.sessionId) return;
	const current = pendingDelivery;
	if (current !== null && samePending(current.pending, pending)) {
		if (current.state === "waiting") {
			deliveryTrace(`负载重复下发（会话 ${pending.sessionId}）且上一发还停在等待，借这次握手再试一次`);
			attemptDelivery();
		} else {
			deliveryTrace(`负载重复下发（会话 ${pending.sessionId}，当前状态 ${current.state}），忽略`);
		}
		return;
	}
	pendingRestart = pending;
	pendingDelivery = { pending, attempts: 0, state: "idle", gen: 0, inflight: false, inflightSession: null };
	deliveryTrace(`收到续跑负载（会话 ${pending.sessionId}，原因 ${pending.reason || "(未说明)"}），开始交付`);
	attemptDelivery();
}

/** 同一份负载吗（launcher 重发时 requestedAt 与 sessionId 都不变）。 */
function samePending(a, b) {
	return a.sessionId === b.sessionId && a.requestedAt === b.requestedAt;
}

/**
 * 试一次交付 —— **每次都绑当前存活的装载会话**。
 *
 * 这是 0.2.8 的核心修法：0.2.6 起 `dsh.client` 让每次启动都出现「装载会话 #1 → 拆掉 → #2」，
 * 负载常落在 #1 的 socket 上。旧实现把重试的 ctx 在第一次调用时就固定下来（`armTimeout(..., ctx)`），
 * 会话一拆，重试要么排不上、要么打在失效 ctx 上，交付就永远做不完（2026-10-02 01:27 真机事故）。
 *
 * 三条护栏：
 *   ①同一个会话里同时只允许一发在飞（`inflight` + `inflightSession`）；
 *   ②换代号 `gen`：上一发的结果若在换会话/重排之后才回来，直接丢弃，绝不重复注入；
 *   ③没有存活会话就置 `waiting` 返回 —— 由新会话的 `resumePendingDelivery()` 或下一次握手补做。
 */
function attemptDelivery() {
	const d = pendingDelivery;
	if (d === null) return;
	if (d.state === "delivered" || d.state === "gaveup") return;
	const live = session;
	if (live === null || !sessionAlive()) {
		d.state = "waiting";
		deliveryTrace(`没有存活会话（负载会话 ${d.pending.sessionId}），等下一次装载或握手再交付`);
		return;
	}
	if (d.inflight && d.inflightSession === live) {
		deliveryTrace(`同一会话里已有一发交付在飞，忽略这次触发`);
		return;
	}
	const ctx = ctxRef;
	if (ctx === null) {
		d.state = "waiting";
		deliveryTrace("ctxRef 尚未就绪，等下一次装载再交付");
		return;
	}
	const gen = (d.gen += 1);
	const pending = d.pending;
	d.inflight = true;
	d.inflightSession = live;
	d.state = "delivering";
	deliverRestartComplete(ctx, pending)
		.then((channel) => {
			if (d.gen !== gen) return;
			d.inflight = false;
			d.state = "delivered";
			pendingRestart = null;
			deliveryTrace(`已向会话 ${pending.sessionId} 注入重启完成消息（通道 ${channel}，第 ${d.attempts + 1} 次尝试）`);
			if (!sendFrame("pending-consumed")) {
				deliveryTrace("桥接未连接，pending-consumed 未发出（负载会随下次握手重发，可能重复注入一次）");
			}
		})
		.catch((error) => {
			if (d.gen !== gen) return;
			d.inflight = false;
			const message = error?.message ?? String(error);
			if (error?.code === "SESSION_CONTROLLER_PENDING") {
				// 服务还没装配好 —— 不是交付失败，不烧重试预算。
				// 正常情况下 sessionController 的 inject 回调会立刻再触发一次；这条定时器只是兜底。
				d.state = "waiting";
				deliveryTrace(`交付等待 sessionController 就绪（${message}），不消耗重试次数`);
				armTimeout("重启消息交付", attemptDelivery, SESSION_WAIT_RETRY_MS);
				return;
			}
			d.attempts += 1;
			if (d.attempts <= RETRY_DELAYS_MS.length) {
				const delay = RETRY_DELAYS_MS[d.attempts - 1];
				d.state = "waiting";
				deliveryTrace(`交付未就绪（${message}），${delay}ms 后重试（${d.attempts}/${RETRY_DELAYS_MS.length}）`);
				// 不带 ctx：armTimeout 在**触发时**才取 ctxRef，会话换了就自然落到新会话上
				armTimeout("重启消息交付", attemptDelivery, delay);
			} else {
				d.state = "gaveup";
				deliveryTrace(`交付失败，负载保留在 launcher 待下次启动重试：${message}`);
				setCapability("restartDelivery", false, `交付失败：${message}`);
				// 幂等闸不能永久闩死：否则这一整个进程生命周期里 dsh-restart 都会被拒
				pendingRestart = null;
			}
		});
}

/** 新装载会话就绪后补做未完成的交付（双半包的补偿路径）。 */
function resumePendingDelivery() {
	const d = pendingDelivery;
	if (d === null || d.state === "delivered" || d.state === "gaveup") return;
	deliveryTrace(`装载会话 #${session?.id ?? "?"} 就绪，续跑负载尚未交付（会话 ${d.pending.sessionId}，已试 ${d.attempts} 次），再试一次`);
	armTimeout("重启消息交付", attemptDelivery, RESUME_DELIVERY_DELAY_MS);
}
//#endregion

//#region 主题（ui-theme settings，双向）
/** 取 ui-theme 那一行的描述符（describe() 是进程内同步读）；没有/读失败 → null。 */
function themeRow(settings) {
	try {
		const rows = settings.describe();
		if (!Array.isArray(rows)) return null;
		return rows.find((r) => r?.ns === THEME_NS) ?? null;
	} catch {
		return null;
	}
}

/** 读取一次 ui-theme preference。没有条目/读失败 → null（不下发，保持现状）。 */
function readThemePreference(settings) {
	try {
		const row = themeRow(settings);
		if (row === null) return null;
		const pref = row?.value?.preference;
		return THEME_PREFERENCES.has(pref) ? pref : "system";
	} catch {
		return null;
	}
}

/**
 * 主题诊断留痕：**只在真出错时**写一行（0.2.5 那批逐次打点——收到 set-theme / 读用时 /
 * 推送 / 写入完成 / 事件命中——每次点击与每次事件都刷一行，实测把实例日志刷满，0.2.10 删掉）。
 * 只写 stderr，不发桥接帧。
 */
function themeTrace(line) {
	try {
		console.error(`[dsh-launcher-plugin] 主题：${line}`);
	} catch {
		// 日志写不出去不能影响主题切换
	}
}

/** 距收到 set-theme 过了多少毫秒（没有锚点就写 ?）。 */
function themeSince() {
	return themeAnchor === 0 ? "?" : `${Date.now() - themeAnchor}ms`;
}

/**
 * 会话/定时器护栏留痕：只写 stderr，且自身绝不抛 —— 它经常运行在**已经失效的 ctx** 上
 * （这正是它存在的理由），留痕失败不能反过来把进程带崩。
 */
function guardTrace(line) {
	try {
		console.error(`[dsh-launcher-plugin] 会话：${line}`);
	} catch {
		// 日志写不出去就算了
	}
}

/**
 * 写 ui-theme。**故意不带期望 revision**。
 *
 * dsh-settings 的 `update` 一次调用内部本来就要跑两遍全量 `describe()`
 * （`write` 的 edit 回调里一次、写完再一次），而 describe 要把每个命名空间的
 * schema 序列化成 JSON 快照——这是点击路径里最可疑的一段开销（0.2.5 的
 * 诊断留痕会把每段毫秒数打出来）。
 * 我们再补第三次只为 CAS（"preference 被并发改过就报冲突"），收益很小：
 * update 的合并语义（mergeLayers）本身就保住别人改的其它字段。
 * 失败重试保留（文件锁超时之类的瞬时错误）。
 */
async function writeThemePreference(settings, preference) {
	let lastError;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			await settings.update(THEME_NS, { preference });
			return;
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError;
}

/**
 * 应用 launcher 下发的主题命令（set-theme）：写共享 profile 的 ui-theme。
 *
 * 为什么写设置而不是只改本机：DSH 网页端订阅了同一个 ns
 * （dsh-client-ui-theme 的 settings scope adoption），写进去打开的页面会当场换肤。
 * 写成功后显式回一帧 theme —— 即使值没变（update 不产生 document-updated）也让
 * launcher 拿到确认，启动器前端据此清掉「待同步」状态。
 */
async function applyThemeCommand(payload) {
	const id = typeof payload?.id === "string" ? payload.id : "";
	const preference = payload?.preference;
	try {
		if (!THEME_PREFERENCES.has(preference)) {
			throw new Error(`非法主题 ${JSON.stringify(preference ?? null)}`);
		}
		if (settingsService === null || typeof settingsService.update !== "function") {
			throw new Error("settings 服务没有 update（该组合改不了主题）");
		}
		themeAnchor = Date.now();
		themeWriteInFlight = true;
		try {
			await writeThemePreference(settingsService, preference);
		} finally {
			themeWriteInFlight = false;
		}
		themePreference = preference; // 自己写的值：watcher 之后读到同值不会再推一次
		setCapability("themeSet", true);
		sendFrame("command-result", { id, ok: true });
		sendFrame("theme", { preference });
		ctxRef?.logger?.info?.(`[dsh-launcher-plugin] 已按启动器请求写入 ui-theme = ${preference}`);
	} catch (error) {
		themeTrace(`写入失败：${error.message}（自收到 ${themeSince()}）`);
		setCapability("themeSet", false, `写入 ui-theme 失败：${error.message}`);
		sendFrame("command-result", { id, ok: false, error: error.message });
		ctxRef?.logger?.warn?.(`[dsh-launcher-plugin] 写入 ui-theme 失败：${error.message}`);
	}
}

/**
 * 主题监听：初读 + settings/document-updated 事件 + 1s 轮询兜底。
 *
 * 事件冒泡（ownerContext.emit 到插件子上下文）在不同 DSH 版本上不保证，
 * 所以必须有轮询兜底 —— describe() 是进程内同步读，1s 一次的成本可忽略；
 * 事件在的话就是毫秒级，事件不在最迟 1s 跟上。
 */
function watchTheme(settingsCtx, settings) {
	const check = () => {
		const pref = readThemePreference(settings);
		if (pref === null || pref === themePreference) return;
		themePreference = pref;
		pushTheme(pref);
	};
	const initial = readThemePreference(settings);
	if (initial !== null && initial !== themePreference) {
		themePreference = initial;
		// 初读也推一次：hello 快照可能已经发出（或随后发出），幂等无害。
		pushTheme(initial);
	}
	// 事件挂在上下文上（settings/forms 是 service 实例，本身不发这个事件）。
	settingsCtx.on?.("settings/document-updated", (ns) => {
		if (ns !== THEME_NS && ns !== undefined) return;
		if (themeWriteInFlight) {
			// 这是我们自己刚写出来的那次变更：值已知，写完 applyThemeCommand 会推帧。
			// 在这里再 describe 一次只会白白拖慢启动器收到回音的时间。
			return;
		}
		check();
	});
	// 兜底轮询：真机实测（2026-10-01 23:33）事件路径 77–90ms 就到，
	// 所以把兜底从 1s 放宽到 5s——只有事件真的不通时才用得上；
	// 每次轮询都要跑一遍全量 describe（同步阻塞），频率越低越不容易挤到点击上。
	//
	// 0.2.7 起走 armTimeout：这条 5s 轮询正是 0.2.6 崩机的那颗雷 —— fiber 失效后它照跑，
	// 续排时 `ctxRef.timeout` 抛的异常把整个 DSH 带崩（见 armTimeout 注释）。
	const poll = () => {
		check();
		armTimeout("主题轮询", poll, 5000);
	};
	armTimeout("主题轮询", poll, 5000);
}
//#endregion

//#region 会话通知（回答完成 / AI 提问 → launcher 弹系统通知）
/**
 * 会话通知：DSH 会话事件 → 一帧 notify → 启动器弹系统通知（开关在启动器「设置 → 通知」）。
 *
 * 只有两条触发条件，别的都不发：
 *   1. `turn/end` 且 `reason.kind === "completed"` —— 一次回答正常结束，正文 = 最终回复前 50 字；
 *   2. `tool/call` 且 `name === "ask_user_question"` —— 模型在**等你回答**（回合被阻塞，不会有
 *      turn/end），正文固定「我有一些问题」。
 *
 * 不发的场合：子代理 / 工作流子会话（用户看的是顶层会话）；被取消（aborted）或出错
 * （error / interrupted / forked / blocked / max-tokens）的回合；最终文本为空的回合（例如只有
 * 工具调用的中间步骤）；桥接离线（**不排队不重试** —— 过期的通知比没有更糟）。
 *
 * 状态放在**进程级**（与 pendingDelivery 同理）：0.2.6 起 `dsh.client` 让每次启动都出现
 * 「装载会话 #1 → 拆掉 → #2」，状态若落在会话里，拆一次就丢。
 */
const NOTIFY_PREVIEW_CHARS = 50;
const NOTIFY_TITLE_FALLBACK_CHARS = 20;
/** 逐会话跟踪状态的上限（超出按插入序淘汰最旧的）。 */
const NOTIFY_STATE_MAX = 32;
/** sessionTitle 服务（标题的权威来源；未就绪为 null，走兜底）。 */
let titleService = null;
/** sessionId → { turn, text, firstUserText, title }（进程级）。 */
const notifyState = new Map();

/** 压成一行：会话文本可能带换行/制表符，系统通知里只该有一行。 */
function oneLine(text) {
	return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}

/** 按**码点**截断（中文 / emoji 安全），超出补省略号。 */
function preview(text, max) {
	const chars = Array.from(oneLine(text));
	return chars.length <= max ? chars.join("") : `${chars.slice(0, max).join("")}…`;
}

/** 一条消息里模型/用户说给人看的文本（只取 text 块，忽略 reasoning / tool-call）。 */
function messageText(message) {
	const blocks = message?.content;
	if (!Array.isArray(blocks)) return "";
	const parts = [];
	for (const block of blocks) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return oneLine(parts.join(" "));
}

/** 子代理 / 工作流子会话：回合结束不通知。 */
function isChildSession(subject) {
	const header = subject?.header;
	return header?.origin === "subagent" || (header?.delegationDepth ?? 0) > 0;
}

/** 会话标题：sessionTitle 服务 → 本进程见过的 session/title → 首条真人消息 → 占位。 */
function sessionTitleOf(subject) {
	const id = typeof subject?.id === "string" ? subject.id : "";
	const state = notifyState.get(id);
	if (titleService !== null && typeof titleService.get === "function") {
		try {
			const snapshot = titleService.get(subject);
			if (typeof snapshot?.title === "string" && snapshot.title !== "") return oneLine(snapshot.title);
		} catch (error) {
			guardTrace(`读取会话标题失败（改用兜底标题）：${error?.message ?? String(error)}`);
		}
	}
	if (typeof state?.title === "string" && state.title !== "") return state.title;
	if (typeof state?.firstUserText === "string" && state.firstUserText !== "") {
		return preview(state.firstUserText, NOTIFY_TITLE_FALLBACK_CHARS);
	}
	return "未命名会话";
}

/** 取（必要时建）一条会话状态，并维持条数上限。 */
function notifyStateFor(id) {
	let state = notifyState.get(id);
	if (state === undefined) {
		state = { turn: null, text: "", firstUserText: "", title: "" };
		notifyState.set(id, state);
		if (notifyState.size > NOTIFY_STATE_MAX) {
			// Map 保持插入序：淘汰最旧的一条（刚 set 过的这条排在最后，不会是自己）。
			notifyState.delete(notifyState.keys().next().value);
		}
	}
	return state;
}

/** 推一帧通知给 launcher。未连接就丢弃（见本 region 顶部说明），只留一行痕迹。 */
function sendNotify(kind, id, sessionId, title, text) {
	if (!sendFrame("notify", { id, kind, sessionId, title, text })) {
		ctxRef?.logger?.debug?.(`[dsh-launcher-plugin] 桥接未连接，${kind} 通知未推送（不排队）`);
	}
}

/** 会话事件分发（只处理本 region 关心的几种，其余直接返回）。 */
function handleSessionEvent(subject, event) {
	const id = typeof subject?.id === "string" ? subject.id : "";
	if (id === "" || isChildSession(subject)) return;
	const data = event?.data;
	switch (event?.type) {
		case "assistant/message": {
			const text = messageText(data?.message);
			if (text === "") return;
			const state = notifyStateFor(id);
			state.text = text;
			state.turn = data?.turn ?? null;
			return;
		}
		case "user/message": {
			// 标题还没生成时的兜底：只认真人输入（source.kind === "user"），注入的上下文不算。
			if (data?.source?.kind !== "user") return;
			const state = notifyStateFor(id);
			if (state.firstUserText !== "") return;
			const text = messageText(data);
			if (text !== "") state.firstUserText = text;
			return;
		}
		case "session/title": {
			const title = oneLine(data?.title);
			if (title !== "") notifyStateFor(id).title = title;
			return;
		}
		case "turn/end": {
			const state = notifyState.get(id);
			if (state === undefined || state.turn !== (data?.turn ?? null)) return;
			const text = state.text;
			// 标题要在删状态之前算（兜底标题就在这条状态里）。
			const title = sessionTitleOf(subject);
			notifyState.delete(id);
			if (data?.reason?.kind !== "completed" || text === "") return;
			sendNotify("turn-complete", `turn-${id}-${data.turn}`, id, title, preview(text, NOTIFY_PREVIEW_CHARS));
			return;
		}
		case "tool/call": {
			if (data?.name !== "ask_user_question") return;
			const callId = typeof data?.callId === "string" && data.callId !== "" ? data.callId : id;
			sendNotify("question", `q-${callId}-${data?.turn ?? 0}`, id, sessionTitleOf(subject), "我有一些问题");
			return;
		}
		default:
			return;
	}
}

/**
 * 挂会话监听（只在 launcher 拉起的实例里）。两道守卫：
 *   ① `session !== s` —— 双半包装载下只有**当前**装载会话的监听器生效（与 armTimeout 同一纪律）；
 *   ② 回调整体 try/catch —— 事件回调跑在 DSH 的会话追加路径里，异常绝不能外逃。
 * 注册失败（该 DSH 没有 session/event？）只记能力，不影响主题同步与 dsh-restart。
 */
function attachSessionNotify(ctx, s) {
	try {
		ctx.on("session/event", (subject, event) => {
			if (session !== s) return;
			try {
				handleSessionEvent(subject, event);
			} catch (error) {
				guardTrace(`会话通知回调异常（已吞掉，不影响 DSH）：${error?.message ?? String(error)}`);
			}
		});
		setCapability("sessionNotify", true);
	} catch (error) {
		const message = error?.message ?? String(error);
		setCapability("sessionNotify", false, `注册会话监听失败：${message}`);
		guardTrace(`注册会话监听失败（已忽略，不影响主题同步）：${message}`);
	}
}
//#endregion

//#region 内嵌支持（embed）：放宽 DSH 的浏览器会话校验，供启动器跨源 iframe 内嵌
/** 允许内嵌的来源（跨源 iframe 请求里的 `Origin`）。默认只放行启动器页面源
 *  `http://wails.localhost`（Wails v2 在 Windows 上固定用它承载前端）。要换源改这里。 */
const EMBED_ALLOWED_ORIGINS = new Set(["http://wails.localhost"]);

/**
 * 读取一个请求头。两种载体现面都有：
 *   - `node:http` 的 IncomingMessage.headers：普通对象、键已小写化（值可能是数组）；
 *   - Fetch 的 `Headers`：**必须走 `.get()`**。属性名索引在它上面恒为 undefined。
 *
 * ⚠️ 0.2.2-rc.1 踩过：上游把 index 请求包成 Fetch `Request` 才交给 `authorizeIndex`
 * （`serveResource` 里 `resource(new Request(target, { headers }))`）。我们仍按老形状用
 * `headers["sec-fetch-site"]` 取，拿到 undefined → `sec-fetch-site` 判定永远不成立 →
 * `authorizeIndex` 补丁静默失效 → 跨站 iframe 的 index 走 303+cookie（cookie 带不上）
 * → 整页 401「dsh web authentication required」。判据要对**两种形状**都成立。
 */
function headerValue(headers, name) {
	if (headers === void 0 || headers === null) return void 0;
	// duck-typing 而不是 `instanceof Headers`：跨 realm / 不同版本的 Headers 也要认。
	if (typeof headers.get === "function") {
		const got = headers.get(name);
		return typeof got === "string" ? got : void 0;
	}
	const raw = headers[name] ?? headers[name.toLowerCase()];
	if (typeof raw === "string") return raw;
	return Array.isArray(raw) && raw.length > 0 ? raw[0] : void 0;
}

/** 一个 URL 的 host 是否等于给定 Host 头（判断"请求来自本机同源的文档"）。 */
function sameHost(url, host) {
	if (typeof url !== "string" || typeof host !== "string" || host.length === 0) return false;
	try {
		return new URL(url).host === host;
	} catch {
		return false;
	}
}

/** `GET /?token=<launchToken>`，判定语义与 DSH 内部 tokenMatches 一致（等长 + 定时安全比较）。 */
function hasValidLaunchToken(req, launchToken) {
	if (req?.method !== "GET") return false;
	if (typeof launchToken !== "string" || launchToken.length === 0) return false;
	let url;
	try {
		url = new URL(req.url ?? "/", "http://dsh.invalid");
	} catch {
		return false;
	}
	if (url.pathname !== "/") return false;
	const tokens = url.searchParams.getAll("token");
	if (tokens.length !== 1) return false;
	const actual = Buffer.from(tokens[0], "utf8");
	const expected = Buffer.from(launchToken, "utf8");
	return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

/** 探测用的合成 authority：Host 门只认 loopback 主机名（不看端口），同源比较用同一个值即可。 */
const EMBED_PROBE_AUTHORITY = "127.0.0.1:1";

/**
 * 哪些请求可以免掉"会话 cookie"这一步（**只免认证**，不放宽其它语义）：
 *   ① 启动器页面自身发起的请求 → `Origin` 命中白名单（跨源，必然没有 cookie）；
 *   ② 内嵌文档自身发起的请求 → `Origin`（或 `Referer`）与请求 `Host` 同源。
 *      DSH 的 `SameSite=Strict` 会话 cookie 在跨站 iframe 里永远不发，而这两类请求
 *      在 DSH 眼里就是"本机文档自己在调自己"。
 * 陌生 Origin、没有 Origin 的裸请求一律维持原判（DNS rebinding / 跨站页面拿不到这个放行）。
 */
function embedRelaxApplies(req) {
	const host = headerValue(req?.headers, "host");
	const origin = headerValue(req?.headers, "origin");
	const referer = headerValue(req?.headers, "referer");
	if (typeof origin === "string" && EMBED_ALLOWED_ORIGINS.has(origin.toLowerCase())) return true;
	// 流式端点 /api/remote.mux 只带 Origin、没有 Referer，所以两条都要看。
	return sameHost(origin, host) || sameHost(referer, host);
}

/**
 * **行为探测**：拿一个"不带 cookie、Origin 与 Host 同源"的合成请求走一遍真正的准入链，
 * 看结果是 peer 还是 rejection —— 而不是"方法在不在"。
 *
 * 为什么必须行为探测：0.2.1-rc.1 里 `authorizeIndex` / `requestRejection` 都还在，
 * 形状探测一律通过，但 `/api` 已经不走 `requestRejection` 了；那样会误报
 * `embedRelax=true`（入口不置灰），用户只能撞 401。形状在、语义变，就得真跑一遍。
 */
function probeEmbedRelax(conn) {
	if (typeof conn.admit !== "function") return false;
	const probe = {
		method: "POST",
		url: "/api",
		headers: { host: EMBED_PROBE_AUTHORITY, origin: `http://${EMBED_PROBE_AUTHORITY}` },
	};
	try {
		const admission = conn.admit(probe);
		return admission !== void 0 && !("rejection" in admission);
	} catch {
		return false;
	}
}

/**
 * **行为探测（index）**：按上游真正的调用形状走一遍 `authorizeIndex`，看跨站 + 有效 token
 * 能不能直接放行。0.2.2-rc.1 起 index 请求是 Fetch `Request`（headers 为 `Headers`），
 * 上游还传一个 `{ writeHead, end }` 响应壳；拿老形状（node req + node res）探测等于没探。
 *
 * 探测**必须真跑**：头取不到时补丁会静默失效，形状(方法在不在)完全看不出来 —— 这正是
 * 0.2.2-rc.1 的翻车点（内嵌视图整页 401，插件仍报 embedRelax=true）。
 */
function probeEmbedIndex(conn, launchToken) {
	if (typeof conn.authorizeIndex !== "function") return false;
	if (typeof launchToken !== "string" || launchToken.length === 0) return false;
	let request;
	try {
		request = new Request(`http://${EMBED_PROBE_AUTHORITY}/?token=${encodeURIComponent(launchToken)}`, {
			method: "GET",
			headers: new Headers({
				host: EMBED_PROBE_AUTHORITY,
				"sec-fetch-site": "cross-site",
			}),
		});
	} catch {
		return false; // 没有 Fetch 全局（老 Node）：按判负处理，内嵌入口置灰
	}
	const shim = { writeHead() {}, end() {} };
	// 标一下：放行分支不要为这次探测刷「真请求」的日志（启动日志只留真痕迹）。
	request.__dshLauncherPluginProbe = true;
	try {
		return conn.authorizeIndex(request, shim) === true;
	} catch {
		return false;
	}
}

/**
 * 放宽 DSH 的浏览器会话校验，让启动器能把界面嵌进自己的跨源 iframe。
 *
 * ⚠️ 这一份只服务 **≤ 0.2.x 的形状**（`connection.browserAuth` + `authorizeIndex` +
 * `requestRejection` / `admit`）。0.3.0-rc.1 把这套认证整个搬走了，见下方
 * `relaxEmbedAuthWeb`；调度在 `applyEmbedRelax`。
 *
 * 为什么必须放宽：DSH 的会话 cookie 是 `SameSite=Strict`（见 client-connection 的
 * sessionCookie），跨站 iframe 里的请求一律不带它。于是 `/?token=…` 虽然能过，
 * 但它返回的 303→`/` 那一步拿不到 cookie，直接 401 —— 界面永远打不开。
 *
 * 三处**最小**放宽，其余请求（其它站点、没带 token 的）行为完全不变：
 *   1) `authorizeIndex`：`GET /?token=<有效 launch token>` 直接返回 true（渲染 index）；
 *   2) `requestRejection`：放宽判据命中时不报 rejection（inspect / open-in-app 还在走它）；
 *   3) `admit`：同样命中判据时把「没有会话 cookie」的 rejection 换成浏览器 peer。
 *
 * ⚠️ 第 3 处是**上游改了调用方向**之后必须补的：DSH ≤ 0.2.1-alpha.2 是
 * `admit()` 内部调 `requestRejection()`（覆盖后者即生效）；0.2.1-alpha.5 起反了过来 ——
 * `requestRejection()` 只是 `admit()` 的包装，而 `/api` 路由直接调 `this.admit(req)`，
 * 于是只覆盖 `requestRejection` 对 `/api` 就是死代码：内嵌视图每条 `/api` 都 401
 * （web boot 读不到 Cordis 清单 → 报 `1 entry did not activate`）。
 * 证据见 0.2.1-rc.1 `dsh-client-connection/lib/index.js` 的 `requestRejection` / `admit`
 * 以及 `register()` 里的 `const admission = this.admit(req)`。
 *
 * ⚠️ 第 1 处 0.2.2-rc.1 又变了**参数字形**：index 不再是 node `req/res`，而是 Fetch
 * `Request` + `{ writeHead, end }` 响应壳（`frontend-static` 的 `serveResource` 包出来的）。
 * 头必须用 `Headers.get()` 读，否则补丁静默失效、整页 401（见 `headerValue` 的注释）。
 *
 * 放宽只解决**认证**这一步：Host/Origin 门的结果、以及不命中判据的来源一律原样透传。
 * 结论写进能力（embedRelax）随握手上报：内嵌入口按它置灰，而不是让用户撞 401。
 */
function relaxEmbedAuthLegacy(ctx) {
	const conn = ctx.get("connection");
	if (conn === void 0 || conn.browserAuth === void 0) {
		ctx.logger.info("[dsh-launcher-plugin] embed: 老形状（connection.browserAuth）不在了，跳过");
		setCapability("embedRelax", false, "connection 上没有 browserAuth（DSH 内部接口变了？），内嵌视图无法免登录");
		return;
	}
	if (conn.__dshLauncherPluginEmbedPatched === true) {
		return; // 幂等：重复 apply 不叠加包装
	}
	if (typeof conn.authorizeIndex !== "function" || typeof conn.requestRejection !== "function") {
		const why = "connection 上没有 authorizeIndex / requestRejection（DSH 内部接口变了？）";
		ctx.logger.warn("[dsh-launcher-plugin] embed: connection 上没有预期的认证方法，跳过（DSH 版本变了？）");
		setCapability("embedRelax", false, why);
		return;
	}

	const auth = conn.browserAuth;
	const originalAuthorizeIndex = conn.authorizeIndex.bind(conn);
	const originalRequestRejection = conn.requestRejection.bind(conn);

	conn.authorizeIndex = (req, res) => {
		const site = headerValue(req?.headers, "sec-fetch-site");
		// 只在**真的跨站 iframe** 里走直出：普通浏览器仍走原来的 303+cookie，
		// 否则它拿不到 cookie，后续 /api 会 401。
		if (site === "cross-site" && hasValidLaunchToken(req, auth.launchToken)) {
			if (req?.__dshLauncherPluginProbe !== true) {
				ctx.logger.info("[dsh-launcher-plugin] embed: 跨站 iframe 携带有效 token → 直接渲染 index（跳过 cookie 往返）");
			}
			return true;
		}
		return originalAuthorizeIndex(req, res);
	};

	conn.requestRejection = (req) => {
		const rejection = originalRequestRejection(req);
		if (rejection === void 0) return void 0;
		if (!embedRelaxApplies(req)) return rejection;
		// ① 启动器页面直接发起的请求（跨源 → 带 Origin，命中白名单）：不常见，留一行日志。
		const origin = headerValue(req?.headers, "origin");
		if (typeof origin === "string" && EMBED_ALLOWED_ORIGINS.has(origin.toLowerCase())) {
			ctx.logger.info(`[dsh-launcher-plugin] embed: 放行 ${origin} 的 ${req.method} ${req.url}`);
		}
		// ② 内嵌文档自身发起的请求：Origin（或 Referer）与请求 Host 同源（判据在
		//    embedRelaxApplies 里；流式端点 /api/remote.mux 只带 Origin、没有 Referer）。
		return void 0;
	};

	// 上游把 `/api` 的准入改成直接调 admit()（见上面「调用方向」那段）：这里再包一层，
	// 把"没有会话 cookie"的 rejection 换成浏览器 peer。**只放宽认证**——admit 判定的
	// Host/Origin 门如果是 403（陌生来源）就原样透传；命中判据但拿不到 peer 也不放宽。
	if (typeof conn.admit === "function") {
		const originalAdmit = conn.admit.bind(conn);
		conn.admit = (req) => {
			const admission = originalAdmit(req);
			if (admission === void 0 || !("rejection" in admission)) return admission;
			if (!embedRelaxApplies(req)) return admission;
			const peer = conn.browserPeer;
			if (peer === void 0) return admission;
			return { peer };
		};
		conn.__dshLauncherPluginAdmitPatched = true;
	}

	conn.__dshLauncherPluginEmbedPatched = true;
	// 打完补丁再**实测**一次：形状全在但语义变了（上游反转调用方向）时必须报 false，
	// 否则内嵌入口不置灰，用户只会看到 401 / 一直「自动重连中」。
	if (!probeEmbedRelax(conn)) {
		const why = "DSH 的 /api 准入没有采纳放宽（上游改了内部实现？）";
		ctx.logger.warn(`[dsh-launcher-plugin] embed: 行为探测未通过（${why}）`);
		setCapability("embedRelax", false, `${why}：内嵌视图会一直 401 / 自动重连中`);
		return;
	}
	// index 也要探：0.2.2-rc.1 起它是 Fetch `Request` 形状，头读不到时补丁会静默失效 ——
	// 症状正是「整页 401 / dsh web authentication required」，与 /api 是否放宽无关。
	if (!probeEmbedIndex(conn, auth.launchToken)) {
		const why = "DSH 的 index 准入没有采纳放宽（上游改了请求形状？）";
		ctx.logger.warn(`[dsh-launcher-plugin] embed: index 行为探测未通过（${why}）`);
		setCapability("embedRelax", false, `${why}：内嵌视图会整页 401 / dsh web authentication required`);
		return;
	}
	setCapability("embedRelax", true);
	ctx.logger.info(
		`[dsh-launcher-plugin] embed: 已放宽浏览器会话校验（白名单来源: ${[...EMBED_ALLOWED_ORIGINS].join(", ")}）`
	);
}
//#endregion

//#region 内嵌支持（0.3.0+）：webserver/authorize 的 bail 放宽
/**
 * 0.3.0-rc.1 起浏览器会话认证整个搬出了 `connection`：
 *   - index 的 token 兑换在 `dsh-host-authentication-token` 里（`webserver/request` 监听
 *     `GET /?token=`），成功后 303 → `./` 并种一个 `SameSite=Strict` 的会话 cookie；
 *   - 所有 HTTP / WebSocket 准入统一走 `webserver/authorize` 这个 **bail** 事件
 *     （`WebServer.authorize()` 里的 `ctx.bail(...)`，第一个非空结论胜出）。
 * `connection` 上还剩 `browserPeer`、`connection.authentication`，以及 exact 路由直接调用的
 * `admit` —— 旧补丁依赖的三处（`browserAuth` / `authorizeIndex` / `requestRejection`）一个都不在了。
 *
 * 跨站 iframe 仍然拿不到那个 cookie（SameSite=Strict 在跨站请求里永远不发），所以这里等价地放宽两处：
 *   ① `webserver/request`（prepend）：跨站 iframe 的 `GET /?token=<有效 launch token>`
 *      不走 303+cookie，而是摘掉 query、打一个**只有本进程知道**的标记头，再走普通派发直接渲染 index；
 *   ② `webserver/authorize`（prepend）：带标记头的 index 请求、以及内嵌文档自己发的
 *      `/api` / WebSocket（Origin/Referer 与 Host 同源）一律发 owner peer。
 * Host/Origin 门照旧（`connection.isTrustedRequest`，只把 `sec-fetch-site` 这一项按放宽语义重判）：
 * 陌生来源、陌生 Host 一律交回 DSH 原判 —— 只免"认证"这一步，与 0.2.x 的放宽等价。
 */
/** index 入口的标记头。值在每个装载会话里随机生成，外部无法伪造（自己摘掉 token 之后才打上）。 */
const EMBED_MARKER_HEADER = "x-dsh-launcher-embed";
/** 进程级：一个进程只有一个 launch token（`host-authentication-token` 按进程生成，跨装载会话不变）。 */
let embedLaunchToken = "";

/** 从一条 entry URL 里记下 launch token（`?token=` 恰好一个且非空）。 */
function noteEntryToken(urlText) {
	if (typeof urlText !== "string" || urlText === "") return;
	try {
		const url = new URL(urlText);
		const tokens = url.searchParams.getAll("token");
		if (tokens.length === 1 && tokens[0] !== "") embedLaunchToken = tokens[0];
	} catch {
		// 解析不了就跳过：entry 形状变了由能力探测兜底
	}
}

/**
 * 取本次启动的 launch token。问 DSH 自己 —— `webserver/entry-url` 是**公开事件**
 * （"Collect complete entry URLs for an advertised server address"），
 * `dsh-host-authentication-token` 把自己带 token 的登录地址追加进来，上游
 * `dsh-client-remote-connection` 的 `tokenLoginUrl()` 用的也是同一条路。
 */
function resolveLaunchToken(ctx, webServer) {
	if (embedLaunchToken !== "") return embedLaunchToken;
	let origin = "";
	try {
		const webApp = ctx.get("webApp");
		origin = webApp?.getAdvertisedUrl?.() ?? webServer?.getOrigin?.() ?? "";
	} catch {
		origin = "";
	}
	if (typeof origin !== "string" || origin === "") return "";
	const entries = [];
	try {
		ctx.emit(webServer, "webserver/entry-url", origin, entries);
	} catch {
		return "";
	}
	for (const entry of entries) noteEntryToken(entry?.url);
	return embedLaunchToken;
}

/** 复制一份头，去掉给定的一项（node 普通对象与 Fetch `Headers` 都认）。 */
function headersWithout(headers, name) {
	const out = {};
	if (headers === void 0 || headers === null) return out;
	if (typeof headers.entries === "function") {
		for (const [key, value] of headers.entries()) {
			if (key.toLowerCase() !== name) out[key] = value;
		}
		return out;
	}
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() !== name) out[key] = headers[key];
	}
	return out;
}

/**
 * 请求来源是不是"自己人"：`Origin` / `Referer` 与请求 `Host` 同源（= 内嵌文档自己在调自己）。
 *
 * 两条纪律：
 *   ① Host/Origin 门继续交给 `connection.isTrustedRequest`（挡住 DNS rebinding / 陌生 Host），
 *      只把 `sec-fetch-site` 这一项按放宽语义重判 —— 否则跨站 iframe 里的请求会被它一律否掉；
 *   ② **不再放行跨源白名单**（0.2.x 的 `http://wails.localhost`）。0.3.0 把来源门搬进了
 *      `isTrustedRequest`，认白名单就等于绕过那道门；而启动器页面根本不会直接调 DSH 的
 *      HTTP API（它只负责给 iframe 设 `src`），所以这条白名单本来就是历史遗留。
 *      内嵌文档自己是 `Host` 同源，走 ① 就够。
 */
function embedSourceAllowed(conn, request) {
	const headers = request?.headers;
	if (headers === void 0 || headers === null) return false;
	if (typeof conn?.isTrustedRequest !== "function") return false;
	let trusted = false;
	try {
		trusted = conn.isTrustedRequest({ ...request, headers: headersWithout(headers, "sec-fetch-site") }) === true;
	} catch {
		return false;
	}
	if (!trusted) return false;
	const host = headerValue(headers, "host");
	const origin = headerValue(headers, "origin");
	const referer = headerValue(headers, "referer");
	return sameHost(origin, host) || sameHost(referer, host);
}

/**
 * 跨站 iframe 的 index 入口：`GET /` 且只带一个 `token`。
 *
 * ⚠️ 判"跨站"不能只看 `sec-fetch-site`：2026 年的 Chromium（Edge / WebView2 158+ 实测）
 * 对**跨站子帧导航**会把整个 `Sec-Fetch-*` 头全部剥掉，只留 `Referer`。真机上
 * `Sec-Fetch-Site` 因此是 undefined，按 `=== "cross-site"` 判会让入口永远不走放宽 →
 * DSH 走 303 + `SameSite=Strict` cookie（跨站 iframe 带不上）→ 401 页（还带
 * `frame-ancestors 'none'`）→ 内嵌视图直接被浏览器拦掉。
 *
 * 所以分三步判，前一步有结论就不再看后面：
 *   ① 有 `sec-fetch-site`：只认 `cross-site`（`none` = 地址栏输入、`same-*` = 同站，
 *      这两种交回 DSH 走 303+cookie，普通浏览器拿会话 cookie 更好）；
 *   ② 没有 `sec-fetch-site` 但有 `sec-fetch-dest`：`iframe` 才认；
 *   ③ 两者都没有：看 `Referer` 与请求 `Host` 是否同源 —— 不同源就是内嵌。
 *      （同站 iframe / 地址栏直接打开都没有这个特征，不会误伤。）
 */
function isEmbedIndexToken(req) {
	if (req?.method !== "GET") return false;
	let url;
	try {
		url = new URL(req.url ?? "/", "http://dsh.invalid");
	} catch {
		return false;
	}
	if (url.pathname !== "/") return false;
	if (url.searchParams.getAll("token").length !== 1) return false;
	const headers = req.headers;
	const site = headerValue(headers, "sec-fetch-site");
	if (site !== void 0) return site === "cross-site";
	const dest = headerValue(headers, "sec-fetch-dest");
	if (dest !== void 0) return dest === "iframe";
	const host = headerValue(headers, "host");
	const referer = headerValue(headers, "referer");
	return typeof host === "string" && host !== "" && typeof referer === "string" && !sameHost(referer, host);
}

/**
 * **行为探测**：拿一个"不带 cookie、Origin 与 Host 同源"的合成请求走一遍真正的准入链
 * （`WebServer.authorize` → `webserver/authorize` bail），看结论是不是我们放行的 peer。
 * 形状在、语义变（上游不再 consult 这个 hook）时必须判负 —— 否则内嵌入口不置灰，用户只能撞 401。
 */
function probeEmbedAuthorize(webServer) {
	if (typeof webServer?.authorize !== "function") return false;
	const authority = EMBED_PROBE_AUTHORITY;
	let admission;
	try {
		admission = webServer.authorize({
			headers: { host: authority, origin: `http://${authority}` },
			method: "POST",
			url: new URL(`http://${authority}/api`),
			transport: "http",
			signal: new AbortController().signal,
		}, "required");
	} catch {
		return false;
	}
	return admission !== void 0 && admission.kind === "allow" && admission.peer !== void 0;
}

/**
 * **行为探测（exact 路由）**：dshmarket 的 `/dsh-market/*` 这类 exact 路由不经过
 * `webserver/authorize`，而是直接调 `connection.admit`。包装后必须能对"内嵌文档自调自己"
 * 的请求返回 peer，否则插件市场等页面仍会 401。
 */
function probeEmbedAdmit(conn) {
	if (typeof conn?.admit !== "function") return true; // 宿主没有 exact 路由 / 没有 admit：不适用
	const authority = EMBED_PROBE_AUTHORITY;
	let admission;
	try {
		admission = conn.admit({
			method: "POST",
			headers: { host: authority, origin: `http://${authority}` },
			url: `http://${authority}/dsh-market/probe`,
			socket: {},
		});
	} catch {
		return false;
	}
	return admission !== void 0 && !("rejection" in admission);
}

/**
 * **行为探测（index 入口）**：拿"内嵌 iframe 的真实头形状"走一遍入口判据 ——
 * 没有 `Sec-Fetch-*`、`Referer` 跨源（2026 的 Chromium 实测就是这个形状），
 * 再确认有效 token 能同时通过校验。判据退回 `sec-fetch-site` 单条件时这里必须判负。
 */
function probeEmbedIndexEntry(launchToken) {
	if (typeof launchToken !== "string" || launchToken === "") return false;
	const request = {
		method: "GET",
		url: `/?token=${encodeURIComponent(launchToken)}`,
		headers: { host: EMBED_PROBE_AUTHORITY, referer: "http://launcher.invalid/" },
	};
	try {
		return isEmbedIndexToken(request) && hasValidLaunchToken(request, launchToken);
	} catch {
		return false;
	}
}

function relaxEmbedAuthWeb(ctx) {
	const conn = ctx.get("connection");
	const webServer = ctx.get("webServer");
	if (webServer === void 0) {
		setCapability("embedRelax", false, "该组合没有 web 服务（非 web 组合），内嵌不适用");
		return;
	}
	const peer = conn?.browserPeer;
	if (peer === void 0) {
		ctx.logger.warn("[dsh-launcher-plugin] embed: connection 上没有 browserPeer，内嵌免登录不可用（DSH 内部接口变了？）");
		setCapability("embedRelax", false, "connection 上没有 browserPeer（DSH 内部接口变了？），内嵌视图无法免登录");
		return;
	}
	const marker = randomUUID();
	let reported = false;
	const allow = () => (peer.signal?.aborted === true ? void 0 : { kind: "allow", peer });
	const report = () => {
		if (reported) return;
		reported = true;
		setCapability("embedRelax", true);
		ctx.logger.info(
			`[dsh-launcher-plugin] embed: 已放宽浏览器会话校验（webserver/authorize；白名单来源: ${[...EMBED_ALLOWED_ORIGINS].join(", ")}）`
		);
	};

	// ① index 入口。必须 prepend：`dsh-host-authentication-token` 对 `/?token=` 是"处理完就不调
	//    next()"，排在它后面等于永远看不到这个请求。
	try {
		ctx.on("webserver/request", async (request, response, next) => {
			if (!isEmbedIndexToken(request)) return next();
			if (!hasValidLaunchToken(request, resolveLaunchToken(ctx, webServer))) return next();
			// 摘掉 token：之后那个 token 监听器不会再命中，普通派发按 `/` 渲染 index。
			request.url = "/";
			try {
				request.headers[EMBED_MARKER_HEADER] = marker;
			} catch {
				// 头对象被冻住（形状变了）：标记没打上，下面 authorize 会按原判拒绝 —— 能力探测会判负
			}
			report();
			await next();
		}, { prepend: true });
	} catch (error) {
		ctx.logger.warn(`[dsh-launcher-plugin] embed: 挂 webserver/request 失败：${error?.message ?? String(error)}`);
		setCapability("embedRelax", false, "挂不上 webserver/request（DSH 内部接口变了？），内嵌免登录不可用");
		return;
	}

	// ② 准入放宽。prepend 才有意义：`connection` 自己也监听这个事件并会给出 deny（没 cookie），
	//    bail 是"第一个非空结论胜出"。
	try {
		ctx.on("webserver/authorize", (request, policy) => {
			if (policy === "deny") return void 0; // authorize() 不会为 deny 发事件，防御式
			if (headerValue(request?.headers, EMBED_MARKER_HEADER) === marker) return allow();
			if (!embedSourceAllowed(conn, request)) return void 0; // 陌生来源 / 陌生 Host：交回 DSH 原判
			return allow();
		}, { prepend: true });
	} catch (error) {
		ctx.logger.warn(`[dsh-launcher-plugin] embed: 挂 webserver/authorize 失败：${error?.message ?? String(error)}`);
		setCapability("embedRelax", false, "挂不上 webserver/authorize（DSH 内部接口变了？），内嵌免登录不可用");
		return;
	}

	// ③ exact 路由（dshmarket 的 /dsh-market/* 等）不走 webserver/authorize，直接调
	//    connection.admit：同一个内嵌判据也要覆盖它，否则这些页面固定 401。
	//    只放宽 401（没有会话 cookie）；Host/Origin 不信任的 403 原样透传。
	if (typeof conn.admit === "function" && conn.__dshLauncherPluginAdmitPatched !== true) {
		try {
			const originalAdmit = conn.admit.bind(conn);
			conn.admit = (request) => {
				// 与 `webserver/authorize` 同一条判据：自己人（Host/Origin 门通过）直接发 peer，
				// **先于**原 admit 的 Host/Origin 门 —— 跨站 iframe 的 `sec-fetch-site: cross-site`
				// 会让原 admit 在认证之前就返回 403，等它先判就永远轮不到放宽。
				// 陌生来源 / 陌生 Host 仍然交回原判（embedSourceAllowed 为 false）。
				if (!embedSourceAllowed(conn, request)) return originalAdmit(request);
				const livePeer = conn.browserPeer;
				if (livePeer === void 0 || livePeer.signal?.aborted === true) return originalAdmit(request);
				return { peer: livePeer };
			};
			conn.__dshLauncherPluginAdmitPatched = true;
			ctx.logger.info("[dsh-launcher-plugin] embed: 已放宽 connection.admit（exact 路由 / 第三方插件）");
		} catch (error) {
			ctx.logger.warn(`[dsh-launcher-plugin] embed: 包装 connection.admit 失败：${error?.message ?? String(error)}`);
		}
	}

	// ③ 结论。token 要在**所有插件装完**之后才取（`host-authentication-token` 的监听器得先在）；
	//    取不到不是结论（可能只是还没装配），面板保持中性，等真实内嵌请求到了再判。
	const settle = () => {
		// loader.await() 的回调可能在 fiber 拆掉之后才跑（双半包 #1 → #2）：整段包起来，
		// 绝不让异常外逃（AGENTS.md §9.6 的老坑）。
		try {
			const launchToken = resolveLaunchToken(ctx, webServer);
			if (launchToken === "") {
				ctx.logger.info("[dsh-launcher-plugin] embed: 还没取到 launch token，等真实内嵌请求再判定");
				return;
			}
			if (!probeEmbedAuthorize(webServer)) {
				setCapability(
					"embedRelax",
					false,
					"DSH 的请求准入没有采纳放宽（上游改了内部实现？）：内嵌视图会一直 401 / 自动重连中"
				);
				ctx.logger.warn("[dsh-launcher-plugin] embed: 行为探测未通过（webserver/authorize 没采纳放宽）");
				return;
			}
			if (!probeEmbedIndexEntry(launchToken)) {
				setCapability(
					"embedRelax",
					false,
					"index 入口判据没命中内嵌形状（上游改了请求头？）：内嵌视图会 303 / 401"
				);
				ctx.logger.warn("[dsh-launcher-plugin] embed: index 入口探测未通过");
				return;
			}
			if (!probeEmbedAdmit(conn)) {
				setCapability(
					"embedRelax",
					false,
					"DSH 的 exact 路由准入（connection.admit）没有采纳放宽：插件市场等页面会 401"
				);
				ctx.logger.warn("[dsh-launcher-plugin] embed: connection.admit 行为探测未通过");
				return;
			}
			report();
		} catch (error) {
			guardTrace(`内嵌能力探测失败（已忽略）：${error?.message ?? String(error)}`);
		}
	};
	let loader = void 0;
	try {
		loader = ctx.get("loader");
	} catch {
		loader = void 0;
	}
	if (typeof loader?.await === "function") Promise.resolve(loader.await()).then(settle, settle);
	else settle();
}

/**
 * 内嵌放宽的**形状调度**：按"认证接口在哪儿"分派，不按版本号。
 *   - `connection.browserAuth` 在 → ≤0.2.x 的老形状；
 *   - 不在、但有 `webServer` → 0.3.0+ 的 `webserver/authorize` 形状；
 *   - 两者都没有 → 非 web 组合（webServer 可能只是还没装配，所以等它一次，5s 后再下结论）。
 */
function applyEmbedRelax(ctx) {
	const conn = ctx.get("connection");
	if (conn === void 0) {
		setCapability("embedRelax", false, "该组合没有 connection 服务（非 web 组合），内嵌不适用");
		return;
	}
	if (conn.browserAuth !== void 0) {
		relaxEmbedAuthLegacy(ctx);
		return;
	}
	if (ctx.get("webServer") !== void 0) {
		relaxEmbedAuthWeb(ctx);
		return;
	}
	let handled = false;
	ctx.inject(["webServer"], (webCtx) => {
		if (handled) return;
		handled = true;
		relaxEmbedAuthWeb(webCtx);
	});
	armTimeout("内嵌能力兜底", () => {
		if (!handled) setCapability("embedRelax", false, "该组合没有 web 服务（非 web 组合），内嵌不适用");
	}, 5000, ctx);
}
//#endregion

/**
 * 注册工具的包装：把"注册成功 / 失败"记进能力（随握手上报）。
 *
 * 这里**绝不往外抛**：apply 里任何一处抛出都会让这一行装载失败（真机日志
 * `1 entry did not activate` + `tool "dsh-restart" is already registered`），而双半包
 * （`dsh.client` 声明让宿主 Loader 多挂一行）下第二行必然撞名 —— 抛出去就等于
 * 把最后建会话的那一行弄死，插件进入静默（见 README「装载会话」）。
 * 撞名时工具已由另一行注册好，功能没缺，按成功上报。
 */
function trackRestartTool(register) {
	try {
		const disposable = register();
		setCapability("restartTool", true);
		return disposable;
	} catch (error) {
		const message = error?.message ?? String(error);
		if (/already registered/i.test(message)) {
			setCapability("restartTool", true);
			guardTrace(`工具 dsh-restart 已由另一行装载注册（双半包），本次跳过：${message}`);
			return null;
		}
		setCapability("restartTool", false, `工具注册失败：${message}`);
		guardTrace(`工具 dsh-restart 注册失败（已忽略，不影响主题同步）：${message}`);
		return null;
	}
}

/**
 * 取 DSH 的退出入口。返回 { exit, via }，exit 为 null 表示三条路都没拿到。
 *
 * 为什么要三条：官方消费者（dsh-cmdline / dsh-headless）用的都是裸 `ctx.get("appExit")`，
 * 所以它排第一；但真机上这一段没生效（重启请求 ack 之后进程一直活着），而 cordis 的
 * 服务解析在"祖先后 provide"这种次序下实测三种取法都能拿到（见 .dsh-tmp 的两个探针），
 * 说明失败可能与具体挂载分支有关。与其赌，不如三条都试，并把用了哪条写进日志。
 */
function resolveAppExit(ctx) {
	if (typeof appExitRef === "function") {
		return { exit: appExitRef, via: "inject 缓存" };
	}
	try {
		const direct = ctx.get("appExit");
		if (typeof direct === "function") {
			return { exit: direct, via: "ctx.get" };
		}
	} catch (error) {
		// 没注册 / 未激活时 cordis 会抛，继续试下一条
	}
	try {
		const prop = ctx.appExit;
		if (typeof prop === "function") {
			return { exit: prop, via: "ctx.appExit" };
		}
	} catch (error) {
		// 同上
	}
	return { exit: null, via: "" };
}

/**
 * 重启相关的诊断轨迹：同时走两个"一定看得见"的通道。
 *
 * 1. `console.error` → DSH 进程的 stderr → launcher 捕获的实例日志；
 * 2. 桥接 `command-result` 帧（id 留空 = 纯回报）→ launcher 的 app.log 记「回报：…」。
 *
 * 刻意不用 `ctx.logger`：真机实测（2026-10-01 22:16）它的输出既不进实例日志、也不进 app.log，
 * 排障时等于没写。事故的教训就是"三个通道都看不见"。
 */
function restartTrace(line) {
	try {
		console.error(`[dsh-launcher-plugin] ${line}`);
	} catch {
		// 日志写不出去不能影响退出
	}
	sendFrame("command-result", { id: "", ok: true, detail: line });
}

/** 最后一招：确保进程真的死掉。逐个尝试，任何一个成功后面的都执行不到。 */
function forceExit(reason) {
	restartTrace(`兜底硬退：${reason}`);
	const attempts = [
		["process.exit", () => process.exit(0)],
		["process.reallyExit", () => process.reallyExit(0)],
		["process.kill(SIGTERM)", () => process.kill(process.pid, "SIGTERM")],
		["process.kill(SIGKILL)", () => process.kill(process.pid, "SIGKILL")],
	];
	for (const [label, run] of attempts) {
		try {
			run();
		} catch (error) {
			restartTrace(`${label} 失败：${error?.message ?? String(error)}`);
		}
	}
}

/**
 * 安排一次延时动作 —— **三条通道全都挂上**，谁先响算谁（回调必须幂等）。
 *
 * 真机事故（2026-10-01 22:16）：ack 之后进程 20s 不退，既没有异常、也没有任何"退出被调用"的
 * 痕迹 —— 而 DSH 只要真的走到 `appExit`，自己就有 5s 强制退出上限，不可能 20s 还活着。
 * 也就是说"ack 之后退出"那段延时代码没生效。
 *
 * 通道清单（真机 0.2.3 探针实测：装载时三条都能触发）：
 *   ① timer 服务注入后的 ctx（`timerCtxRef.timeout`）
 *   ② apply 的 ctx（`ctx.timeout`；在工具上下文里会抛 `cannot get property "timeout" without inject`）
 *   ③ 全局 `setTimeout`（普通插件里就是真计时器；cordis 动态包 sandbox 才有替换）
 *
 * 为什么**不能只挂第一条**：0.2.3 只挂第一条就出事 —— DSH 一旦开始关闭，`ctx.timeout` 排进去的
 * 回调不再触发（`appExit(0)` 之后那个 3s 硬退兜底整个没响，进程又活满 20s 等 launcher 看门狗），
 * 而全局 `setTimeout` 那条照样会响。所以这里一次把三条都挂上，宁可重复触发。
 */
function scheduleExit(ctx, run, delay) {
	// 退出回调里任何异常都绝不能外逃：它跑在 timer 回调里，没人接就是整个 DSH exit 1。
	const safeRun = () => {
		try {
			run();
		} catch (error) {
			guardTrace(`退出回调异常（已吞掉）：${error?.message ?? String(error)}`);
		}
	};
	const armed = [];
	for (const [label, target] of [
		["timerCtx.timeout", timerCtxRef],
		["ctx.timeout", ctx],
	]) {
		if (!target) continue;
		try {
			target.timeout(safeRun, delay);
			armed.push(label);
		} catch (error) {
			restartTrace(`${label} 不可用：${error?.message ?? String(error)}`);
		}
	}
	try {
		setTimeout(safeRun, delay);
		armed.push("setTimeout");
	} catch (error) {
		restartTrace(`setTimeout 不可用：${error?.message ?? String(error)}`);
	}
	return armed.join("+");
}

function apply(ctx) {
	// 0.2.7：先开一个装载会话，再挂会话清理。DSH 会重复 apply（真机 0.2.6 同 pid 两次），
	// 旧会话的定时器/连接必须收掉；fiber 销毁时也要收（timer 服务不会替我们取消定时器）。
	const s = beginSession();
	ctxRef = ctx;
	try {
		ctx.effect(() => () => {
			if (session === s) {
				endSession("fiber 销毁");
				if (!session) guardTrace("没有存活会话（fiber 已销毁且没有新的装载），插件转入静默，等下一次装载");
			}
		});
	} catch (error) {
		guardTrace(`挂会话清理失败（不影响功能）：${error?.message ?? String(error)}`);
	}
	// 能执行到这里就说明插件确实装载了 —— 随握手上报，是面板的第一条。
	setCapability("pluginLoaded", true);
	ctx.logger.info(`[dsh-launcher-plugin] 已装载：桥接=${supervised ? bridgeURL : "未配置"}（launcher=${process.env.DSH_LAUNCHER === "1" ? "是" : "否"}）`);
	// 装载打点：apply 可能被调用多次（双半包 → 每次启动 2 次），所以把 apply 序号并进
	// 这一行，而不是每条路径各打一行 —— 启动日志只留「已装载 / 会话收尾 / 撞名」三类痕迹。
	restartTrace(`已装载（plugin ${pluginVersion() || "?"}，pid ${process.pid}，第 ${s.id} 次 apply）`);

	// 0) 内嵌支持：connection service 就绪后放宽浏览器会话校验（只有 web 组合才有 web 服务）
	ctx.inject(["connection"], (connectionCtx) => {
		applyEmbedRelax(connectionCtx);
	});

	// 0.5) 退出入口：DSH 的 appExit 由 dsh-cmdline 在 host ctx 上 provide（web 组合里
	//      排在插件挂载之后）。服务就绪就拿一份缓存起来，dsh-restart 用。
	//      拿到是常态，不再打点；拿不到才留痕（重启会走硬退兜底）。
	ctx.inject(["appExit"], (exitCtx) => {
		const { exit } = resolveAppExit(exitCtx);
		if (typeof exit === "function") {
			appExitRef = exit;
		} else {
			restartTrace("拿不到 appExit（重启时走硬退兜底）");
		}
	});

	// 0.55) 会话控制器：重启后它比插件晚装配（真机 02:43 复验：头 1~2 秒取不到）。
	//       等服务就绪再交付续跑负载 —— 别用 apply 的 ctx 硬试，那会误报"profile 未挂载"
	//       并把重试预算白烧在必然失败的尝试上。
	ctx.inject(["sessionController"], (scCtx) => {
		sessionControllerCtx = scCtx;
		// 双半包会让这个回调跑两次：只在第一次留痕，别把同一句话说两遍。
		if (!resumeAttemptTraced) {
			resumeAttemptTraced = true;
			deliveryTrace("sessionController 已就绪，尝试交付续跑负载");
		}
		attemptDelivery();
		scCtx.effect(() => () => {
			if (sessionControllerCtx === scCtx) sessionControllerCtx = null;
		}, "dsh-launcher-plugin: sessionController");
	});

	// 0.6) 计时器：退出与交付都靠它延时。timer 注入后的 ctx 才保证 `timeout` 可调用
	//      （真机在工具里用 apply 的 ctx 调会抛 `cannot get property "timeout" without inject`）。
	//      注入成功是常态、不打点；真正需要留痕的是"排不了"（见 armTimeout/scheduleExit）。
	ctx.inject(["timer"], (timerCtx) => {
		timerCtxRef = timerCtx;
	});

	// 1) 主题：settings 就绪 → 初读 + 事件 + 轮询；5s 没就绪给一个可见结论
	ctx.inject(["settings"], (settingsCtx) => {
		const settings = settingsCtx.get("settings");
		if (!settings || typeof settings.describe !== "function") {
			themeReportSettled = true;
			setCapability("themeReport", false, "settings 服务没有 describe（DSH 内部接口变了？），主题不会跟随");
			return;
		}
		settingsService = settings;
		settingsReady = true;
		themeReportSettled = true;
		setCapability("themeReport", true);
		// 能接收 set-theme 的前提是 update 在（真正的写路径见 applyThemeCommand）。
		const canWrite = typeof settings.update === "function";
		setCapability("themeSet", canWrite, canWrite ? "" : "settings 服务没有 update，启动器里切主题改不到 DSH");
		watchTheme(settingsCtx, settings);
	});
	if (supervised) {
		armTimeout("主题就绪兜底", () => {
			if (!settingsReady && !themeReportSettled) {
				setCapability("themeReport", false, "settings 服务不可用（该组合没有设置服务），主题不会跟随");
			}
		}, 5000, ctx);
	}

	// 2) 注册唯一工具 dsh-restart（仅 launcher 拉起时 —— 没有桥接的工具只会撞死）
	if (supervised) {
		ctx.effect(() => trackRestartTool(() => ctx.tools.register({
			name: "dsh-restart",
			description:
				"重启整个 DSH 进程。由 dsh-launcher 监督自动重新拉起；重启完成后本插件会自动向发起会话注入"
				+ "「重启完成」消息并继续该会话。适用于需要重启才生效的插件调试。必须传 confirm=\"restart-dsh\"。",
			parameters: {
				type: "object",
				properties: {
					reason: { type: "string", description: "重启原因（用于审计与重启完成消息）" },
					confirm: { type: "string", description: "确认串，必须为 restart-dsh" },
				},
				required: ["confirm"],
				additionalProperties: false,
			},
			output: {
				schema: {
					type: "object",
					properties: { status: { type: "string" } },
					required: ["status"],
					additionalProperties: false,
				},
				render(_args, value) {
					return [{ type: "text", text: `dsh-restart: ${value.status}` }];
				},
			},
			async execute(args, exec) {
				// 护栏 1：强制确认串
				if (args.confirm !== CONFIRM_WORD) {
					return { status: "rejected: confirm 必须为 restart-dsh" };
				}
				// 护栏 2：必须有发起会话
				const session = exec.agent?.session;
				if (exec.agent === void 0 || session === void 0) {
					return { status: "rejected: 无发起会话上下文" };
				}
				// 护栏 3：子代理 / 工作流子代理不允许触发进程级重启
				const header = session.header;
				if (header?.origin === "subagent" || (header?.delegationDepth ?? 0) > 0) {
					return { status: "rejected: 子代理不允许触发 DSH 重启" };
				}
				// 护栏 4：幂等 —— 上一次重启完成的消息还没交付，先不放行
				if (pendingRestart !== null) {
					return { status: "rejected: 已有待交付的重启请求，请等待其完成" };
				}
				if (!supervised) {
					return { status: "rejected: 本实例非 dsh-launcher 拉起（缺少 DSH_LAUNCHER_EVENTS），不支持自重启" };
				}

				const requestedAt = Date.now();
				const reason = typeof args.reason === "string" ? args.reason : "";
				const pending = {
					sessionId: String(session.id),
					callId: String(exec.callId ?? ""),
					reason,
					requestedAt,
					launchedByLauncher: true,
				};

				// launcher 契约：先拿 ack，收到才退出。请求失败/超时 = launcher 不可达 → 实例存活。
				try {
					await request("restart", { reason, pending });
				} catch (error) {
					return { status: `rejected: launcher 未确认重启（${error.message}），实例不退出` };
				}

				// 延迟一拍再请求退出：先让 execute 的返回结果落盘。
				// 三条计时通道全挂上（见 scheduleExit），是否重复由 exitStarted 挡。
				const armed = scheduleExit(ctx, () => {
					if (exitStarted) {
						restartTrace("退出已在进行中，忽略重复触发");
						return;
					}
					exitStarted = true;
					restartTrace(`重启：ack 已收到，开始退出（plugin ${pluginVersion() || "?"}，pid ${process.pid}）`);
					let exit = null;
					let via = "";
					try {
						({ exit, via } = resolveAppExit(ctxRef ?? ctx));
					} catch (error) {
						restartTrace(`取 appExit 抛错：${error?.message ?? String(error)}`);
					}
					if (typeof exit === "function") {
						restartTrace(`请求 DSH 优雅退出（appExit 来源：${via}）`);
						try {
							exit(0);
						} catch (error) {
							restartTrace(`appExit 调用失败：${error?.message ?? String(error)}`);
						}
						// 优雅退出没生效（DSH 内部最坏 5s 强制退出）→ 3s 观察窗后自己动手。
						// 真机 0.2.3 教训：DSH 一旦开始关闭，`ctx.timeout` 排进去的回调就不再触发
						// （这条兜底整个没响，进程又活满 20s）—— 所以 scheduleExit 三条通道全挂。
						scheduleExit(ctx, () => forceExit("appExit 调用后进程仍在"), RESTART_EXIT_VERIFY_MS);
						return;
					}
					// 兜底：拿不到优雅退出入口也必须真的退出。否则 launcher 只能靠 20s 看门狗救，
					// 用户看到的就是"点了重启要等 20 秒"（2026-10-01 21:29 / 22:16 两次真机事故）。
					// 代价是跳过优雅拆卸（session 内容早已落盘），回报走 restartTrace 的双通道留痕。
					restartTrace("取不到 appExit，直接硬退（跳过优雅拆卸）");
					forceExit("拿不到 appExit");
				}, RESTART_EXIT_DELAY_MS);
				restartTrace(`退出动作已排入计时器（${armed || "无可用计时器"}，延迟 ${RESTART_EXIT_DELAY_MS}ms）`);

				return { status: "restarting" };
			},
		})), "dsh-launcher-plugin.tool");
	} else {
		ctx.logger.info("[dsh-launcher-plugin] 未由 dsh-launcher 拉起，跳过 dsh-restart 注册（静默降级）");
	}

	// 2.5) 会话通知：回答完成 / AI 提问 → launcher 弹系统通知（见「会话通知」region）。
	//      标题来自 sessionTitle 服务（就绪回调驱动，不用重试次数等）；没有它只影响标题兜底。
	if (supervised) {
		ctx.inject(["sessionTitle"], (titleCtx) => {
			const service = titleCtx.get("sessionTitle");
			if (service !== void 0 && typeof service.get === "function") titleService = service;
		});
		attachSessionNotify(ctx, s);
	}

	// 3) 连接桥接（首连 + 快照；续跑负载由 launcher 主动下发）；断线由退避重连接管
	if (supervised) {
		maintain();
	}

	// 4) 网页端即时通道：把桥接坐标注入 DSH 页面，页面里的客户端半边（lib/client.js）据此
	//    连上桥接。客户端入口由 DSH 启动时按 package.json 的 dsh.client 自动装载 —— 升级插件
	//    后要重启一次 DSH 才生效；没生效只是退回服务端写入（慢 ~300ms），不影响正确性。
	injectPageCoordinates(ctx);

	// 5) 续跑交付补偿：负载可能是在**上一个**（已被拆掉的）装载会话里收到的，
	//    这里以当前会话的身份再试一次（见 attemptDelivery 的注释）。
	resumePendingDelivery();
}

export { Config, apply, inject, name };
