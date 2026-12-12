/**
 * 内嵌授权放宽（embedRelax）的契约测试：跑**真插件代码**（不是复刻逻辑），用假的
 * connection / webServer service 复现上游各种请求形状，断言：
 *   1) 放宽判据命中的请求（内嵌文档自己调的 /api、启动器页面发的白名单来源）能拿到 peer；
 *   2) 陌生来源（evil.example）、陌生 Host（DNS rebinding 形状）仍然被拒；
 *   3) 翻车形状（拿不到 browserPeer、或 `webserver/authorize` 根本不 consult 监听器）
 *      必须**判负**（能力置 false）；
 *   4) 0.2.2-rc.1 的 Fetch `Request` index 形状、0.3.0-rc.1 的 webserver 形状都要放行。
 *
 * 为什么需要这个 harness：0.2.1-alpha.5 起上游把 /api 的准入从
 * `admit() → requestRejection()` 反成 `requestRejection() → admit()`，只覆盖
 * `requestRejection` 就成了死代码（每条 /api 401）；0.2.2-rc.1 又把 index 请求包成
 * Fetch `Request`（头是 `Headers` 实例），按普通对象取头恒为 undefined → 整页 401。
 * 0.3.0-rc.1 更彻底：认证整个搬出 connection（`browserAuth` / `authorizeIndex` /
 * `requestRejection` 全没了），准入改为 `webserver/authorize` bail 事件 —— 旧代码在
 * 第一行就判负，内嵌入口被置灰。三条回归都必须被测试钉住。
 *
 * 用法：node --import ./testdata/plugin-test-register.mjs testdata/plugin-embed-harness.mjs <mode>
 *   new / old / fetch / nopeer         —— ≤0.2.x 的 connection 形状
 *   web / web-broken / web-nopeer      —— 0.3.0-rc.1 的 webserver 形状
 * 由 launcher_bridge_plugin_test.go 的 TestEmbedRelaxCapabilityAcrossUpstreamShapes 驱动
 * （带桥接 env，所以能力会随握手上报给 Go 侧断言）。
 */
import { apply } from "../embed/dsh-launcher-plugin/lib/index.js";

const mode = process.argv[2] ?? "new";
const logs = [];
const record = (level) => (msg) => {
	logs.push(`${level}: ${msg}`);
};

const LAUNCH_TOKEN = "LAUNCH";
const EMBED_HOST = "127.0.0.1:3080";

/** 三类请求：内嵌文档自身（Origin 与 Host 同源）/ 启动器页面（白名单来源）/ 陌生来源。 */
const SAME_HOST_REQUEST = {
	method: "POST",
	url: "/api",
	headers: { host: EMBED_HOST, origin: `http://${EMBED_HOST}` },
};
const LAUNCHER_PAGE_REQUEST = {
	method: "POST",
	url: "/api",
	headers: { host: EMBED_HOST, origin: "http://wails.localhost", "sec-fetch-site": "cross-site" },
};
const STRANGER_REQUEST = {
	method: "POST",
	url: "/api",
	headers: { host: EMBED_HOST, origin: "http://evil.example" },
};
/** DNS rebinding：Host 是攻击者域名（解析到 127.0.0.1），Origin 与它"同源"。 */
const REBINDING_REQUEST = {
	method: "POST",
	url: "/api",
	headers: { host: "evil.example:3080", origin: "http://evil.example:3080" },
};

// —— ≤0.2.x 的 connection 形状 ——

/**
 * 0.2.1-alpha.5 / 0.2.1-rc.1 的形状（实测源码 dsh-client-connection/lib/index.js）：
 * admit 自己查 cookie 并返回 browserPeer，requestRejection 只是它的包装。
 */
function newShapeConnection() {
	const browserPeer = { id: "browser-peer" };
	return {
		browserPeer,
		browserAuth: {
			launchToken: LAUNCH_TOKEN,
			/** 跨站 iframe 里 SameSite=Strict 会话 cookie 永远不来 —— 恒 false。 */
			isAuthenticated: () => false,
			authenticateApi: () => void 0,
		},
		authorizeIndex: () => false,
		requestRejection(request) {
			const admission = this.admit(request);
			return "rejection" in admission ? admission.rejection : void 0;
		},
		admit(request) {
			const host = request.headers.host ?? "";
			if (!host.startsWith("127.0.0.1")) return { rejection: 403 };
			if (this.browserAuth.isAuthenticated(request)) return { peer: browserPeer };
			return { rejection: 401 };
		},
	};
}

/**
 * 0.2.0-rc.2 / 0.2.1-alpha.2 的形状：admit 委托 requestRejection（覆盖后者即生效），
 * 老版本必须继续能用 —— 补丁不能只为新形状服务。
 */
function oldShapeConnection() {
	const operatorPeer = { id: "operator-peer" };
	return {
		browserAuth: {
			launchToken: LAUNCH_TOKEN,
			isAuthenticated: () => false,
		},
		authorizeIndex: () => false,
		requestRejection(request) {
			const host = request.headers.host ?? "";
			if (!host.startsWith("127.0.0.1")) return 403;
			return this.browserAuth.isAuthenticated(request) ? void 0 : 401;
		},
		admit(request) {
			const rejection = this.requestRejection(request);
			return rejection === void 0 ? { peer: operatorPeer } : { rejection };
		},
	};
}

/** 第三种：admit 自带逻辑却不给 peer（模拟上游再改一次）→ 行为探测必须判负。 */
function noPeerConnection() {
	return {
		browserAuth: {
			launchToken: LAUNCH_TOKEN,
			isAuthenticated: () => false,
		},
		authorizeIndex: () => false,
		requestRejection: () => 401,
		admit: () => ({ rejection: 401 }),
	};
}

/**
 * 0.2.2-rc.1 的形状：`/api` 与 `admit` 同前，但 **index 请求换成 Fetch `Request`**
 * （`frontend-static` 的 `serveResource` 里 `resource(new Request(target, { headers }))`），
 * 头是 `Headers` 实例、响应是 `{ writeHead, end }` 壳。
 *
 * 这一形状的翻车点不在方法在不在：`authorizeIndex` 还在、`sec-fetch-site` 也照发，
 * 但用 `headers["sec-fetch-site"]` 取恒为 undefined → 补丁静默失效 → 303+cookie →
 * 跨站 iframe 带不上 cookie → 整页 401。所以这里也必须真跑一遍 index。
 */
function fetchShapeConnection() {
	return {
		...newShapeConnection(),
		authorizeIndex: () => false, // 上游真实现：token 有效则 303（返回 false），否则 401
	};
}

// —— 0.3.0-rc.1 的 webserver 形状 ——

/**
 * 迷你 cordis 事件总线：`on(name, cb, {prepend})` + `emit(thisArg, name, ...)` +
 * `waterfall` 语义的下一跳。足够跑真插件的两个监听器。
 */
function eventBus() {
	const table = new Map();
	const bus = {
		on(name, callback, options) {
			const prepend = options === true || options?.prepend === true;
			const hooks = table.get(name) ?? [];
			if (prepend) hooks.unshift(callback);
			else hooks.push(callback);
			table.set(name, hooks);
			return () => {};
		},
		emit(thisArg, name, ...args) {
			for (const callback of [...(table.get(name) ?? [])]) callback(...args);
		},
		active(name) {
			return [...(table.get(name) ?? [])];
		},
	};
	return bus;
}

/**
 * 0.3.0-rc.1 的 service 组合（实测源码）：
 *   - `connection` 只剩 `browserPeer` + `authentication` + `isTrustedRequest`
 *     （Host/Origin 门，`sec-fetch-site: cross-site` 一律否）；
 *   - 认证（launch token 兑换 cookie、`/api` 准入）搬到 `host-authentication-token`，
 *     `/api` 与 WebSocket 的准入统一由 `webserver/authorize` bail 事件裁决，
 *     第一个非空结论胜出；`connection` 自己的监听器在"没 cookie"时给 deny。
 */
function webserverShape({ broken = false, withPeer = true } = {}) {
	const bus = eventBus();
	const browserPeer = { id: "browser-peer", signal: { aborted: false } };
	const conn = {
		...(withPeer ? { browserPeer } : {}),
		isTrustedRequest(request) {
			const headers = request?.headers ?? {};
			const host = headers.host ?? "";
			if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return false;
			if (headers["sec-fetch-site"] === "cross-site") return false;
			const origin = headers.origin;
			if (origin === void 0) return true;
			try {
				return new URL(origin).host === host;
			} catch {
				return false;
			}
		},
		// 0.3.0 的 HostConnectionService.admit：exact 路由（如 dshmarket）直接调它。
		admit(request) {
			if (!this.isTrustedRequest(request)) return { rejection: 403 };
			return { rejection: 401 };
		},
	};
	const webServer = {
		getOrigin: () => `http://${EMBED_HOST}`,
		/** 真实现：`ctx.bail(webserver/authorize)`，第一个非空结论胜出；都没有就按 deny。 */
		authorize(request, policy) {
			if (!broken) {
				for (const callback of bus.active("webserver/authorize")) {
					const decision = callback(request, policy);
					if (decision !== void 0) return decision;
				}
			}
			return { kind: "deny", status: 401 };
		},
	};
	const webApp = { getAdvertisedUrl: () => `http://${EMBED_HOST}` };
	const loader = { await: () => Promise.resolve() };
	return { bus, conn, webServer, webApp, loader };
}

/** 通用 ctx 施工：真插件会用到 logger / timeout / effect / get / on / emit / inject / tools。 */
function makeCtx({ conn, webServer, webApp, loader, bus }) {
	const ctx = {
		logger: {
			info: record("info"),
			warn: record("warn"),
			error: record("error"),
			debug: record("debug"),
		},
		timeout: (fn, ms) => setTimeout(fn, ms),
		effect: (fn) => fn(),
		get: (name) => {
			if (name === "connection") return conn;
			if (name === "webServer") return webServer;
			if (name === "webApp") return webApp;
			if (name === "loader") return loader;
			return void 0;
		},
		on: (name, callback, options) => bus.on(name, callback, options),
		emit: (thisArg, name, ...args) => bus.emit(thisArg, name, ...args),
		tools: { register: () => ({ dispose() {} }) },
		inject: (deps, cb) => {
			// 真 cordis 里注入进来的 ctx 是完整 Context（带 logger / on / emit），这里用同一个。
			if (!Array.isArray(deps)) return;
			if (deps.includes("connection")) cb(ctx);
			else if (deps.includes("webServer") && webServer !== void 0) cb(ctx);
		},
	};
	return ctx;
}

const failures = [];
const fail = (message) => failures.push(message);
/** 日志断言统一推迟到末尾：0.3.0 形状的结论是异步出的（loader.await().then）。 */
const logExpectations = [];
const expectLog = (label, needle) => logExpectations.push({ label, needle });

/**
 * 驱动一次 `webserver/request` 瀑布：按注册顺序跑到第一个不调 next 的监听器（=上游路由派发）。
 * 返回真派发时的 req，断言看它被改成了什么。
 */
async function driveRequest(bus, request) {
	const chain = bus.active("webserver/request");
	let index = 0;
	const response = { headersSent: false, writeHead() { this.headersSent = true; }, end() {} };
	const next = async () => {
		const callback = chain[index++];
		if (callback === void 0) return "dispatched";
		return callback(request, response, next);
	};
	await next();
	return request;
}

const indexEntry = (search, site, extra = {}) => ({
	method: "GET",
	url: `/${search}`,
	headers: { host: EMBED_HOST, ...(site === void 0 ? {} : { "sec-fetch-site": site }), ...extra },
});

const embedMode = mode === "web" || mode === "web-broken" || mode === "web-nopeer";

let conn;
let webServer;
let webApp;
let loader;
let bus = eventBus();

if (embedMode) {
	const env = webserverShape({ broken: mode === "web-broken", withPeer: mode !== "web-nopeer" });
	bus = env.bus;
	conn = env.conn;
	webServer = env.webServer;
	webApp = env.webApp;
	loader = env.loader;
	// 同一个总线上再挂一个"假 host-authentication-token"：它才是 launch token 的唯一出处
	// （`webserver/entry-url` 监听器把自己带 token 的登录地址追加进来）。
	bus.on("webserver/entry-url", (_base, entries) => {
		entries.push({ label: "dsh web", url: `http://${EMBED_HOST}/?token=${LAUNCH_TOKEN}`, open: true });
	});
} else {
	const CONNECTIONS = {
		new: newShapeConnection,
		old: oldShapeConnection,
		nopeer: noPeerConnection,
		fetch: fetchShapeConnection,
	};
	const makeConnection = CONNECTIONS[mode];
	if (makeConnection === void 0) {
		console.error(`HARNESS FAIL: 未知 mode ${mode}（可选 new / old / fetch / nopeer / web / web-broken / web-nopeer）`);
		process.exit(2);
	}
	conn = makeConnection();
}
// 让事件总线也跟着（legacy 形状下 on/emit 也走同一条总线，只是没人监听）。
const ctx = makeCtx({ conn, webServer, webApp, loader, bus });

apply(ctx);

// —— ≤0.2.x 的断言 ——
const admits = (request) => {
	const admission = conn.admit(request);
	if (admission === void 0) return { kind: "void" };
	return "rejection" in admission ? { kind: "rejection", code: admission.rejection } : { kind: "peer" };
};
const expectPeer = (label, request) => {
	const got = admits(request);
	if (got.kind !== "peer") fail(`${label}: 期望拿到 peer，实际 ${JSON.stringify(got)}`);
};
const expectRejected = (label, request) => {
	const got = admits(request);
	if (got.kind !== "rejection") fail(`${label}: 期望被拒，实际 ${JSON.stringify(got)}`);
};

if (!embedMode) expectRejected("陌生来源必须仍被拒", STRANGER_REQUEST);

if (mode === "fetch") {
	// index 必须按 Fetch Request 的形状真跑：跨站 + 有效 token → 直接放行（返回 true）。
	const shim = { writeHead() {}, end() {} };
	const indexRequest = (search, site) =>
		new Request(`http://${EMBED_HOST}/${search}`, {
			method: "GET",
			headers: new Headers({ host: EMBED_HOST, "sec-fetch-site": site }),
		});
	const served = conn.authorizeIndex(indexRequest(`?token=${conn.browserAuth.launchToken}`, "cross-site"), shim);
	if (served !== true) fail("跨站 iframe 的 index 请求（Fetch Request 形状）没被放行 —— 内嵌视图会整页 401");
	const wrongToken = conn.authorizeIndex(indexRequest("?token=WRONG", "cross-site"), shim);
	if (wrongToken !== false) fail("错误 token 的 index 请求不该被放行");
	const sameSite = conn.authorizeIndex(indexRequest(`?token=${conn.browserAuth.launchToken}`, "same-origin"), shim);
	if (sameSite !== false) fail("同站 index 请求不该走跨站放宽（仍走原 303+cookie）");
	expectLog("index 放宽成功", "已放宽浏览器会话校验");
} else if (mode === "nopeer") {
	// 放宽装不上：请求拿不到 peer，插件必须把能力判负（否则内嵌入口不置灰，用户撞 401）。
	expectRejected("判负形状不得放行", SAME_HOST_REQUEST);
	expectLog("判负形状", "行为探测未通过");
} else if (mode === "web" || mode === "web-broken" || mode === "web-nopeer") {
	// ——— 0.3.0-rc.1 形状 ———
	const authorize = (request, policy = "required") => webServer.authorize(request, policy);
	const allowRequest = (label, request) => {
		const admission = authorize(request);
		if (admission?.kind !== "allow" || admission.peer === void 0) {
			fail(`${label}: 期望 allow + peer，实际 ${JSON.stringify(admission)}`);
		}
	};
	const denyRequest = (label, request) => {
		const admission = authorize(request);
		if (admission?.kind !== "deny") fail(`${label}: 期望被拒，实际 ${JSON.stringify(admission)}`);
	};

	if (mode === "web-nopeer") {
		denyRequest("没有 browserPeer 时不得放行", SAME_HOST_REQUEST);
		expectLog("判负形状", "browserPeer");
	} else if (mode === "web-broken") {
		// 上游不再 consult `webserver/authorize`：监听器装了也白装 → 必须判负。
		denyRequest("准入没采纳放宽时不得放行", SAME_HOST_REQUEST);
		expectLog("判负形状", "行为探测未通过");
	} else {
		// ① 跨站 iframe 的 index 入口：摘掉 token + 打标记 → 走普通派发直接渲染 index。
		const entry = await driveRequest(bus, indexEntry(`?token=${LAUNCH_TOKEN}`, "cross-site"));
		if (entry.url !== "/") fail(`index 入口应摘掉 token（url=/），实际 ${entry.url}`);
		const marker = entry.headers["x-dsh-launcher-embed"];
		if (typeof marker !== "string" || marker === "") fail("index 入口应打上内嵌标记头");
		allowRequest("带标记的 index 请求", { headers: entry.headers, method: "GET", url: `/` });

		// ② 错误 token：一个字都不许改（交回 DSH，让它按原判 303/401）。
		const wrong = await driveRequest(bus, indexEntry("?token=WRONG", "cross-site"));
		if (wrong.url !== "/?token=WRONG") fail(`错误 token 的入口不该被改写，实际 ${wrong.url}`);
		if (wrong.headers["x-dsh-launcher-embed"] !== void 0) fail("错误 token 的入口不该打标记");
		denyRequest("错误 token 的 index 请求", { headers: wrong.headers, method: "GET", url: "/" });

		// ③ 同站 index（普通浏览器）：继续走原来的 303+cookie，不放宽。
		const sameSite = await driveRequest(bus, indexEntry(`?token=${LAUNCH_TOKEN}`, "same-origin"));
		if (sameSite.url !== `/?token=${LAUNCH_TOKEN}`) fail(`同站入口不该被改写，实际 ${sameSite.url}`);
		denyRequest("同站 index 请求", { headers: sameSite.headers, method: "GET", url: "/" });

		// ③b 没有 Sec-Fetch-*、只有跨源 Referer（Edge / WebView2 158+ 的真实形状）：
		//     必须照样认成内嵌入口，否则 303 → 401 页（还带 frame-ancestors 'none'）。
		const noFetch = await driveRequest(
			bus,
			indexEntry(`?token=${LAUNCH_TOKEN}`, void 0, { referer: "http://wails.localhost/" })
		);
		if (noFetch.url !== "/") fail(`没有 Sec-Fetch-* 的 iframe 入口也应摘掉 token，实际 ${noFetch.url}`);
		if (typeof noFetch.headers["x-dsh-launcher-embed"] !== "string") {
			fail("没有 Sec-Fetch-* 的 iframe 入口也应打上内嵌标记");
		}
		allowRequest("无 Sec-Fetch-* + 跨源 Referer 的 index", { headers: noFetch.headers, method: "GET", url: "/" });

		// ③c 地址栏直接打开（sec-fetch-site: none）：不该改写，让 DSH 种 cookie。
		const typed = await driveRequest(bus, indexEntry(`?token=${LAUNCH_TOKEN}`, "none"));
		if (typed.url !== `/?token=${LAUNCH_TOKEN}`) fail(`地址栏打开不该被改写，实际 ${typed.url}`);

		// ③d 同源 iframe（Referer 与 Host 同源、又没有 Sec-Fetch-*）：不认（同站 cookie 本来就能用）。
		const sameHostIframe = await driveRequest(
			bus,
			indexEntry(`?token=${LAUNCH_TOKEN}`, void 0, { referer: `http://${EMBED_HOST}/inner` })
		);
		if (sameHostIframe.url !== `/?token=${LAUNCH_TOKEN}`) {
			fail(`同源 iframe 入口不该被改写，实际 ${sameHostIframe.url}`);
		}

		// ③e 只有 sec-fetch-dest: iframe（没有 site、也没有 Referer）：认。
		const destOnly = await driveRequest(
			bus,
			indexEntry(`?token=${LAUNCH_TOKEN}`, void 0, { "sec-fetch-dest": "iframe" })
		);
		if (destOnly.url !== "/") fail(`sec-fetch-dest: iframe 的入口应被认，实际 ${destOnly.url}`);

		// ④ 内嵌文档自己的 /api（Origin 与 Host 同源）。
		allowRequest("内嵌文档的 /api", SAME_HOST_REQUEST);
		// ④b exact 路由（dshmarket 的 /dsh-market/*）不走 authorize，直接调 admit：
		//     同一内嵌判据要覆盖；陌生来源的 403 必须原样保留。
		const exactRequest = {
			method: "POST",
			// 跨站 iframe 里的真实形状：sec-fetch-site=cross-site，但 Origin 与 Host 同源。
			headers: { host: EMBED_HOST, origin: `http://${EMBED_HOST}`, "sec-fetch-site": "cross-site" },
			url: `http://${EMBED_HOST}/dsh-market/entry-visibility`,
			socket: {},
		};
		const exactAdmission = conn.admit(exactRequest);
		if (exactAdmission?.peer === void 0) {
			fail(`exact 路由（dshmarket）没被 connection.admit 放宽：${JSON.stringify(exactAdmission)}`);
		}
		const exactStranger = conn.admit({
			...exactRequest,
			headers: { host: EMBED_HOST, origin: "http://evil.invalid" },
		});
		if (exactStranger?.rejection !== 403) {
			fail(`exact 路由的陌生来源必须保持 403，实际 ${JSON.stringify(exactStranger)}`);
		}
		// ⑤ WebSocket：只带 Origin、没有 sec-fetch-site。
		allowRequest("内嵌文档的 WebSocket", {
			method: "GET",
			url: "/api/remote.mux",
			transport: "upgrade",
			headers: { host: EMBED_HOST, origin: `http://${EMBED_HOST}` },
		});
		// ⑥ 启动器页面（白名单来源）。
		//    0.3.0 起来源门搬进了 connection.isTrustedRequest，跨源白名单不再放宽
		//    （启动器页面本来也不直接调 DSH 的 HTTP API，它只给 iframe 设 src）。
		denyRequest("启动器页面的跨源请求", LAUNCHER_PAGE_REQUEST);
		// ⑦ 陌生来源 / 陌生 Host（DNS rebinding）必须照原判。
		denyRequest("陌生来源", STRANGER_REQUEST);
		denyRequest("陌生 Host（DNS rebinding 形状）", REBINDING_REQUEST);
		expectLog("放宽成功", "已放宽浏览器会话校验");
		expectLog("admit 放宽成功", "已放宽 connection.admit");
	}
} else if (mode !== "nopeer") {
	expectPeer("内嵌文档自身请求（Origin 与 Host 同源）", SAME_HOST_REQUEST);
	expectPeer("启动器页面请求（白名单来源）", LAUNCHER_PAGE_REQUEST);
	expectLog("放宽成功", "已放宽浏览器会话校验");
}

// webserver 形状的 settle 是异步的（loader.await().then），等它跑完再报结论。
await new Promise((resolve) => setTimeout(resolve, 50));

for (const { label, needle } of logExpectations) {
	if (!logs.some((line) => line.includes(needle))) {
		fail(`${label}: 日志里没有「${needle}」\n${logs.join("\n")}`);
	}
}

if (failures.length > 0) {
	console.error(`HARNESS FAIL (${mode}):\n- ${failures.join("\n- ")}\n--- logs ---\n${logs.join("\n")}`);
	process.exit(1);
}

console.log(`HARNESS OK embed-relax mode=${mode}`);
console.log(logs.join("\n"));

// 带桥接 env 时（Go 侧驱动），留一点时间让握手把 embedRelax 能力发出去再退出。
if (process.env.DSH_LAUNCHER_EVENTS) {
	setTimeout(() => process.exit(0), 1500);
} else {
	process.exit(0);
}
