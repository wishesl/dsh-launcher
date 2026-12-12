package main

import "testing"

func TestExtractWebURL(t *testing.T) {
	cases := []struct {
		line string
		want string
	}{
		{"DSH web listening on http://127.0.0.1:3080", "http://127.0.0.1:3080"},
		// 主机照原样保留：localhost 不再被改写成 127.0.0.1（--host 的局域网 IP
		// 只有那个地址在监听，改写就等于把地址弄丢）。
		{"ready at http://localhost:49213/", "http://localhost:49213"},
		{"http://0.0.0.0:8080 (all interfaces)", "http://0.0.0.0:8080"},
		// 0.3.0 的远程访问：局域网 IP 与带挂载前缀的对外地址都要原样认。
		{"dsh web: http://192.168.1.20:3080/?token=abc", "http://192.168.1.20:3080"},
		{"dsh web: https://dsh.example.com/ui/?token=abc", "https://dsh.example.com/ui"},
		{"see https://example.com for docs", "https://example.com"},
		{"no url in this line", ""},
		// 没端口的地址也是合法地址（--public-url 常不带端口，按 scheme 补 80/443）
		{"http://127.0.0.1 without port", "http://127.0.0.1"},
		// 横幅后面跟着中文标点时，标点不是 URL 的一部分
		{"dsh web: http://127.0.0.1:3080/。", "http://127.0.0.1:3080"},
	}
	for _, c := range cases {
		if got := extractWebURL(c.line); got != c.want {
			t.Errorf("extractWebURL(%q) = %q, want %q", c.line, got, c.want)
		}
	}
}

// 内嵌视图用的带 token 地址：只认启动日志里那行带 token= 的 URL。
func TestExtractAuthWebURL(t *testing.T) {
	cases := []struct {
		line string
		want string
	}{
		// DSH 启动时打印的真实行（取自 launcher 日志面板）
		{
			"dsh web: http://127.0.0.1:3080/?token=ONalrT9n17CHnxBJL7wpuVD1jxbkUIvzA0a9qarJ88",
			"http://127.0.0.1:3080/?token=ONalrT9n17CHnxBJL7wpuVD1jxbkUIvzA0a9qarJ88",
		},
		{"listening on http://localhost:49213/?token=abc123", "http://localhost:49213/?token=abc123"},
		// 远程访问：对外地址（局域网 IP / 反代挂载前缀）一样要拿到完整地址
		{"dsh web: http://192.168.1.20:3080/?token=abc123", "http://192.168.1.20:3080/?token=abc123"},
		{"dsh web: https://dsh.example.com/ui/?token=abc123", "https://dsh.example.com/ui/?token=abc123"},
		// 没有 token 的行不认：普通地址已由 extractWebURL 覆盖
		{"dsh web: http://127.0.0.1:3080/", ""},
		{"DSH web listening on http://127.0.0.1:3080", ""},
		// 纯提取不判来源（来源判定在 webAddresses 的横幅守卫里）：远程访问之后
		// 对外域名就是合法地址了，不能再按 loopback 白名单否掉。
		{"see https://example.com/?token=x for docs", "https://example.com/?token=x"},
		{"no url in this line", ""},
		// token 出现两次（形状不合契约）不认
		{"dsh web: http://127.0.0.1:3080/?token=a&token=b", ""},
		// 空 token 不认
		{"dsh web: http://127.0.0.1:3080/?token=", ""},
	}
	for _, c := range cases {
		if got := extractAuthWebURL(c.line); got != c.want {
			t.Errorf("extractAuthWebURL(%q) = %q, want %q", c.line, got, c.want)
		}
	}
}

// 只有 DSH 自己的启动横幅能产出 web 地址候选；插件 / MCP 日志里的 loopback 地址
// 属于别的进程，必须被忽略（实测踩坑：billion-context 的 helper 监听 18787，
// native-attach 的清理日志把它打到 stderr，探针一连就通，实例被提前 ~40s 标成
// ready 并公布了错误地址，而 DSH 真正监听的是 3080）。
func TestWebAddressesOnlyFromBanner(t *testing.T) {
	cases := []struct {
		name      string
		line      string
		candidate string
		authURL   string
	}{
		{
			"DSH 启动横幅（带 token）",
			"dsh web: http://127.0.0.1:3080/?token=ONalrT9n17CHnxBJL7wpuVD1jxbkUIvzA0a9qarJ88",
			"http://127.0.0.1:3080",
			"http://127.0.0.1:3080/?token=ONalrT9n17CHnxBJL7wpuVD1jxbkUIvzA0a9qarJ88",
		},
		{
			"DSH 启动横幅（不带 token：地址仍认，内嵌地址为空）",
			"dsh web: http://127.0.0.1:3081/",
			"http://127.0.0.1:3081",
			"",
		},
		{
			"远程访问：--host 局域网 IP 的横幅",
			"dsh web: http://192.168.1.20:3080/?token=abc123",
			"http://192.168.1.20:3080",
			"http://192.168.1.20:3080/?token=abc123",
		},
		{
			"远程访问：--public-url 带挂载前缀的横幅",
			"dsh web: https://dsh.example.com/ui/?token=abc123",
			"https://dsh.example.com/ui",
			"https://dsh.example.com/ui/?token=abc123",
		},
		{
			"插件清理日志里的别的进程端口（本次踩坑原文）",
			"2026-10-01T09:25:28.764Z [info] [v=dev] native-attach: drop http://127.0.0.1:18787 (pid 26140): owner process gone",
			"",
			"",
		},
		{
			"bili 代理的 MCP 端点日志",
			"bili-native-dsh: request sent DIRECT (uncompressed) — http://127.0.0.1:21724/mcp is not a recognized model endpoint",
			"",
			"",
		},
		{
			"chrome-devtools 的说明文字（无地址）",
			"chrome-devtools-mcp exposes content of the browser instance to the MCP clients",
			"",
			"",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			gotCand, gotAuth := webAddresses(c.line)
			if gotCand != c.candidate || gotAuth != c.authURL {
				t.Errorf("webAddresses(%q) = (%q, %q), want (%q, %q)",
					c.line, gotCand, gotAuth, c.candidate, c.authURL)
			}
		})
	}
}

// dialTarget 是纯函数：把 URL 变成 net.Dial 的 host:port（通配地址换回环、补默认端口）。
func TestDialTarget(t *testing.T) {
	cases := []struct {
		url  string
		want string
		ok   bool
	}{
		{"http://127.0.0.1:3080", "127.0.0.1:3080", true},
		{"http://192.168.1.20:3080/ui", "192.168.1.20:3080", true},
		{"https://dsh.example.com/ui", "dsh.example.com:443", true},
		{"http://dsh.example.com", "dsh.example.com:80", true},
		{"http://0.0.0.0:8080", "127.0.0.1:8080", true},
		{"http://[::]:8080", "[::1]:8080", true},
		{"http://[::1]:3080", "[::1]:3080", true},
		{"not a url", "", false},
		{"http://", "", false},
	}
	for _, c := range cases {
		got, ok := dialTarget(c.url)
		if got != c.want || ok != c.ok {
			t.Errorf("dialTarget(%q) = (%q, %v), want (%q, %v)", c.url, got, ok, c.want, c.ok)
		}
	}
}

// 内嵌地址 = 探通的那个基地址 + 横幅地址里的查询串。
// 为什么不能让 iframe 直接用横幅地址：--public-url 的对外地址本机不一定连得上
// （反代 / VPN 只对别的设备有效），--host 局域网 IP 则反过来只有它连得上。
func TestComposeEmbedURL(t *testing.T) {
	const auth = "https://dsh.example.com/ui/?token=abc123"
	cases := []struct {
		name string
		base string
		auth string
		want string
	}{
		{"探通的是对外地址", "https://dsh.example.com/ui", auth, "https://dsh.example.com/ui/?token=abc123"},
		{"探通的是本机回环（对外地址本机连不上）", "http://127.0.0.1:3080", auth, "http://127.0.0.1:3080/?token=abc123"},
		{"还没探通：原样用横幅地址", "", auth, auth},
		{"没有 token：空", "http://127.0.0.1:3080", "http://127.0.0.1:3080/", ""},
		{"没有 banner 地址：空", "http://127.0.0.1:3080", "", ""},
	}
	for _, c := range cases {
		if got := composeEmbedURL(c.base, c.auth); got != c.want {
			t.Errorf("%s: composeEmbedURL(%q, %q) = %q, want %q", c.name, c.base, c.auth, got, c.want)
		}
	}
}

// 网页端即时通道的 Origin 白名单要认实例自己公布的地址：--host 局域网 IP /
// --public-url 之后内嵌视图的页面 Origin 不再是 loopback 三种写法，漏了它通道
// 会静默失效（主题退回服务端写入，慢约 300ms）。
func TestPageOriginSetIncludesAdvertisedOrigin(t *testing.T) {
	app, _ := newSelfRestartTestApp(t)
	app.store.replace([]Instance{
		{ID: "lan", Name: "lan", Directory: t.TempDir(), WebUrl: "http://192.168.1.20:3080"},
		{ID: "pub", Name: "pub", Directory: t.TempDir(), WebUrl: "https://dsh.example.com/ui"},
		{ID: "loop", Name: "loop", Directory: t.TempDir(), WebUrl: "http://127.0.0.1:3080"},
	})
	origins := app.pageOriginSet()
	for _, want := range []string{
		"http://192.168.1.20:3080",
		"https://dsh.example.com",
		"http://127.0.0.1:3080",
		"http://localhost:3080",
		"http://[::1]:3080",
	} {
		if !origins[want] {
			t.Errorf("pageOriginSet 缺 %q（现有 %v）", want, origins)
		}
	}
}

func TestOriginOfURL(t *testing.T) {
	cases := []struct{ url, want string }{
		{"http://127.0.0.1:3080", "http://127.0.0.1:3080"},
		{"https://DSH.example.com/ui/?token=x", "https://dsh.example.com"},
		{"http://[::1]:3080/x", "http://[::1]:3080"},
		{"wails://wails", ""},
		{"not a url", ""},
	}
	for _, c := range cases {
		if got := originOfURL(c.url); got != c.want {
			t.Errorf("originOfURL(%q) = %q, want %q", c.url, got, c.want)
		}
	}
}

func TestValidateVersion(t *testing.T) {
	// local 模式不拼接版本号，任何值都放行
	if err := validateVersion("local", "not-a-version"); err != nil {
		t.Errorf("local mode should skip validation, got %v", err)
	}
	ok := []string{"latest", "", "0.1.1-rc.2", "1.2.3"}
	for _, v := range ok {
		if err := validateVersion("npx", v); err != nil {
			t.Errorf("validateVersion(npx, %q) = %v, want nil", v, err)
		}
	}
	bad := []string{"abc", "1.2", "latest && calc", "1.2.3 x"}
	for _, v := range bad {
		if err := validateVersion("pnpm", v); err == nil {
			t.Errorf("validateVersion(pnpm, %q) = nil, want error", v)
		}
	}
}
