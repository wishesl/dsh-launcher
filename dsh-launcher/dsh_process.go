package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// LogEvent is streamed to the frontend on "dsh:log".
type LogEvent struct {
	InstanceID string `json:"instanceId"`
	PID        int    `json:"pid"`
	Line       string `json:"line"`
	Stream     string `json:"stream"` // "stdout" | "stderr" | "system"
	Time       string `json:"time"`
}

// StatusEvent is streamed to the frontend on "dsh:status".
// Status: "starting" | "running" | "ready" | "stopping" | "stopped" | "crashed".
// WebUrl is set (only) when Status == "ready": the URL captured from the
// process output and confirmed reachable via TCP probe.
// ExitCode is set (only) when Status == "crashed".
type StatusEvent struct {
	InstanceID string `json:"instanceId"`
	Status     string `json:"status"`
	PID        int    `json:"pid"`
	WebUrl     string `json:"webUrl,omitempty"`
	ExitCode   int    `json:"exitCode,omitempty"`
}

// Source-mode default commands (源码启动). The user may override each in the
// form; the defaults mirror the standard DSH source workflow:
//
//	pnpm install → pnpm run build → pnpm dsh web
const (
	defaultSourceInitCmd  = "pnpm install"
	defaultSourceBuildCmd = "pnpm run build"
	defaultSourceStartCmd = "pnpm dsh web"
)

// waitDelayAfterExit 是"进程已退出、stdout/stderr 管道还没关"时 cmd.Wait() 的
// 等待上限。插件在拿不到 appExit 时会用 process.exit(0) 兜底退出，此时 MCP 等
// 孙进程可能仍攥着 launcher 给 `cmd /c npx …` 的管道：没有这个上限，Wait() 会
// 永远等不到 EOF，exit-reconcile 不执行 —— 实例已经死了却一直显示运行中，自重启
// 也不会被拉起。到期后 Go 会关闭管道并让 Wait 返回 exec.ErrWaitDelay。
// 取 5s：与 DSH 自己的 PROCESS_SHUTDOWN_TIMEOUT_MS 对齐，正常退出时管道会立刻
// 关闭、这个上限根本用不上。
const waitDelayAfterExit = 5 * time.Second

// sourceStartCommand returns the launch command for a 源码启动 instance: its
// user-editable 启动命令 (default "pnpm dsh web"), with any extra args appended.
func sourceStartCommand(inst Instance) string {
	cmd := strings.TrimSpace(inst.StartCmd)
	if cmd == "" {
		cmd = defaultSourceStartCmd
	}
	if extra := strings.TrimSpace(inst.ExtraArgs); extra != "" {
		cmd = cmd + " " + extra
	}
	return cmd
}

// effectiveSourceCmd returns cmd trimmed, or def when empty — the init/build
// commands are defaulted identically on save (app.go) and on run (install.go).
func effectiveSourceCmd(cmd, def string) string {
	if c := strings.TrimSpace(cmd); c != "" {
		return c
	}
	return def
}

// extractWebURL returns the advertised base URL (scheme://host[:port][/mount],
// 去掉 query) from an output line, or "" when the line advertises none.
//
// 主机**照原样保留**，不再归一成 127.0.0.1：
//   - `--host <局域网 IP>`：只有那个地址在监听，127.0.0.1 根本连不上；
//   - `--public-url https://host/ui/`：还带挂载前缀，前缀丢了反代就打不到 DSH。
//
// 通配地址（0.0.0.0 / [::]）不是可连接目标，只在拨号时换成本机回环（见 dialTarget）。
func extractWebURL(line string) string {
	u, ok := firstAdvertisedURL(line)
	if !ok {
		return ""
	}
	return baseOfAdvertised(u)
}

// extractAuthWebURL returns the full advertised URL — query 一起留着 — when it
// carries exactly one non-empty `token` parameter (DSH 每次启动换一次会话令牌，
// 只有内嵌模式需要它)。否则返回 ""：普通地址已由 extractWebURL 覆盖。
func extractAuthWebURL(line string) string {
	u, ok := firstAdvertisedURL(line)
	if !ok || !hasLaunchToken(u) {
		return ""
	}
	return u.String()
}

// advertisedURLRe matches any absolute http(s) URL.
//
// ⚠️ 别把主机再收紧成 loopback：0.3.0 起 `--host <局域网 IP>` / `--public-url`
// 会把对外地址印在横幅上，只认 127.0.0.1 / localhost 时横幅解析不到地址 → 实例
// forever「启动中」（进不了 ready），内嵌视图也没有 URL。
var advertisedURLRe = regexp.MustCompile(`https?://[^\s"'<>]+`)

// urlTrailingJunk 是横幅里可能跟在地址后面的标点（中英文都算）。
// 只从**末尾**剥：URL 内部的 `.` `:` 等是合法字符。
const urlTrailingJunk = ".,;:!?，。；：！？、）》」』】)]}"

// firstAdvertisedURL 取出（并规整）一行里的第一个 URL。
func firstAdvertisedURL(line string) (*url.URL, bool) {
	raw := strings.TrimRight(advertisedURLRe.FindString(line), urlTrailingJunk)
	if raw == "" {
		return nil, false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, false
	}
	return u, true
}

// baseOfAdvertised 剥掉 query / fragment 与末尾斜杠，只留 scheme://host[:port][/mount]。
func baseOfAdvertised(u *url.URL) string {
	path := strings.TrimRight(u.Path, "/")
	if path == "/" {
		path = ""
	}
	return u.Scheme + "://" + u.Host + path
}

// hasLaunchToken reports whether the URL carries exactly one non-empty `token`
// parameter (语义与 DSH 内部的 tokenMatches 前置检查一致)。
func hasLaunchToken(u *url.URL) bool {
	tokens := u.Query()["token"]
	return len(tokens) == 1 && tokens[0] != ""
}

// webBannerRe matches DSH's own "web is up" startup advertisement, e.g.
//
//	dsh web: http://127.0.0.1:3080/?token=…
//
// 只有这种行才产出 web 地址候选：插件 / MCP 的日志里到处都是**别的进程**的 loopback
// 地址，探针只做 TCP 连通性测试，一连就通。实测踩坑（2026-10-01）：billion-context
// 的 helper 监听 18787，native-attach 的清理日志把这行打到了 stderr，实例因此被提前
// ~40s 标成 ready 并公布了错误地址（DSH 真正监听的是 3080）。
//
// 判据是"任一成立即认"：`dsh web` 前缀是本版本实测的横幅措辞；URL 里带 token= 则是
// DSH 每次启动自己生成的会话令牌（只出现在它自己的启动行里），用它兜住横幅措辞变化。
var webBannerRe = regexp.MustCompile(`(?i)\bdsh\s+web\b|token=`)

// isWebBannerLine reports whether an output line is DSH's own startup banner
// (see webBannerRe) rather than a plugin/MCP log line that merely mentions
// some loopback URL.
func isWebBannerLine(line string) bool { return webBannerRe.MatchString(line) }

// webAddresses extracts the web candidate address and the token-bearing address
// from one output line. Non-banner lines yield nothing, so another process's
// port can never be mistaken for this instance's web address.
func webAddresses(line string) (candidate, authURL string) {
	if !isWebBannerLine(line) {
		return "", ""
	}
	u, ok := firstAdvertisedURL(line)
	if !ok {
		return "", ""
	}
	if hasLaunchToken(u) {
		return baseOfAdvertised(u), u.String()
	}
	return baseOfAdvertised(u), ""
}

// managedProcess wraps a running DSH process for one instance.
type managedProcess struct {
	instanceID string
	// launchID 是本次启动的一次性随机凭据，随 DSH_LAUNCH_ID 注入进程环境；插件把它
	// 回写进能力报告，用来判断报告是不是这一次跑出来的（详见 newLaunchID）。
	launchID string
	pid      int
	cmd      *exec.Cmd
	job      *winJob // KILL_ON_JOB_CLOSE: kernel kills the tree even on hard app death

	done    chan struct{}
	once    sync.Once
	stopReq atomic.Bool
	// forcedRestart —— 桥接看门狗的强制重启标记：插件 ack 了却没退出时，启动器
	// 收掉进程树，但要按"自重启"（而不是"用户停止"/"崩溃"）来对账，这样
	// exit-reconcile 照常重新拉起实例。详见 launcher_bridge.go 的 armRestartWatchdog。
	forcedRestart atomic.Bool
	urlMu         sync.Mutex
	candidates    []string // web URLs advertised by the process output, in order
	authURL       string   // newest token-bearing URL from the startup log (内嵌模式用)
	workingBase   string   // 探通的那个基地址（探活写回；内嵌地址用它 + token 拼）
	// probeFallbacks 是"本机一定能连"的兜底地址（按实例配置的 --host/--port 推）。
	// 为什么需要：`--public-url` 下横幅只印对外地址，反代 / VPN 后面的那个地址
	// 本机不一定连得上，但实例确实起来了 —— 不兜底就永远进不了 ready。
	probeFallbacks []string
}

// newLaunchID 生成一次启动的随机凭据（16 位十六进制）。
//
// 用途：判断插件写的能力报告是不是**这一次**启动产生的。不能拿 pid 比 ——
// shellCommand 起的是 `cmd /c <cmd>`，启动器手里只有外壳（cmd.exe）的 pid，
// 而插件报的是 node 进程的 pid，中间还隔着 cmd → npx → node，两者按构造就不会相等
// （拿它当"过期"判据会 100% 误报）。
func newLaunchID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return ""
	}
	return hex.EncodeToString(b[:])
}

func (p *managedProcess) requestStop()        { p.stopReq.Store(true) }
func (p *managedProcess) stopRequested() bool { return p.stopReq.Load() }

// forceRestart —— 桥接看门狗专用：插件 ack 了却没退出时强制收掉进程树。
//
// 与 stop() 的唯一区别是**不置 stopReq**：那一位代表"用户/上层要求停止"，会让
// exit-reconcile 走"已停止、不再拉起"。这里用户的意图恰恰是"重启"，所以只打
// forcedRestart 标记（对账时按自重启处理），其余收树动作与 stop() 完全一致。
func (p *managedProcess) forceRestart() {
	if p == nil {
		return
	}
	p.forcedRestart.Store(true)
	if p.done != nil {
		p.once.Do(func() { close(p.done) })
	}
	p.job.close()
	killProcessTree(p.pid, p.cmd)
}

func (p *managedProcess) addWebCandidate(u string) {
	p.urlMu.Lock()
	defer p.urlMu.Unlock()
	for _, c := range p.candidates {
		if c == u {
			return
		}
	}
	p.candidates = append(p.candidates, u)
}

// setAuthWebURL records the newest token-bearing URL seen in the process output.
func (p *managedProcess) setAuthWebURL(u string) {
	p.urlMu.Lock()
	p.authURL = u
	p.urlMu.Unlock()
}

// authWebURL returns the last token-bearing URL, or "" when none was seen yet.
func (p *managedProcess) authWebURL() string {
	p.urlMu.Lock()
	auth := p.authURL
	base := p.workingBase
	p.urlMu.Unlock()
	return composeEmbedURL(base, auth)
}

// takeWebCandidates drains the candidate list.
func (p *managedProcess) takeWebCandidates() []string {
	p.urlMu.Lock()
	defer p.urlMu.Unlock()
	out := p.candidates
	p.candidates = nil
	return out
}

// setWorkingBase records the base URL that actually answered (探活成功那一刻)。
func (p *managedProcess) setWorkingBase(u string) {
	p.urlMu.Lock()
	p.workingBase = u
	p.urlMu.Unlock()
}

func (p *managedProcess) stop() {
	if p == nil {
		return
	}
	p.requestStop()
	p.once.Do(func() { close(p.done) })
	// Kernel-level kill first: closing the job handle terminates the whole
	// tree on Windows (KILL_ON_JOB_CLOSE); it is a no-op elsewhere.
	p.job.close()
	// killProcessTree reaps the whole npx -> node tree: taskkill /T /F on
	// Windows, the child's process group on macOS/Linux.
	killProcessTree(p.pid, p.cmd)
}

// validateVersion rejects version strings that would be interpolated into the
// shell command unless they are a clean semver (or the literal "latest").
// The "local" mode never interpolates the version, so it skips validation.
func validateVersion(pkgMgr, version string) error {
	if pkgMgr == "local" {
		return nil
	}
	v := strings.TrimSpace(version)
	if v == "" || v == "latest" {
		return nil
	}
	if _, err := parseVersion(v); err != nil {
		return fmt.Errorf("版本号不合法: %q（应为 x.y.z 或 x.y.z-预发布，如 0.1.1-rc.2）", v)
	}
	return nil
}

// LaunchInstance starts DSH in the instance's directory with its chosen
// version. Output is streamed to the frontend via the dsh:log event; once the
// process advertises a web address and that port accepts TCP connections, a
// "ready" status (with the working URL) is emitted.
func (a *App) LaunchInstance(id string) error {
	// Mark this attempt in-flight so shutdown() waits for it (and kills the
	// child once registered) instead of exiting mid-spawn.
	a.inFlight.Add(1)
	defer a.inFlight.Done()

	a.mu.Lock()
	inst := a.store.find(id)
	if inst == nil {
		a.mu.Unlock()
		return fmt.Errorf("实例不存在: %s", id)
	}
	if _, running := a.processes[id]; running {
		a.mu.Unlock()
		return fmt.Errorf("实例已在运行: %s", inst.Name)
	}

	if !inst.Source {
		if err := validateVersion(inst.PkgMgr, inst.Version); err != nil {
			a.mu.Unlock()
			return err
		}
	}

	inst.Status = "starting"
	inst.PID = 0
	snapshot := *inst
	a.mu.Unlock()

	// 自动目录可能在保存后被手动删掉（或工作目录被清理）：启动前补建一次，
	// 免得 dsh 在"目录不存在"上直接失败。固定目录保持原行为（由「安装到目录」创建）。
	if snapshot.AutoDir && strings.TrimSpace(snapshot.Directory) != "" {
		if err := os.MkdirAll(snapshot.Directory, 0o755); err != nil {
			a.systemLog(snapshot.ID, 0, "创建自动工作目录失败: "+err.Error())
			a.setStopped(snapshot.ID)
			return fmt.Errorf("创建自动工作目录失败: %w", err)
		}
	}

	// 桥接插件（dsh-launcher-plugin）：全局已装 + loopback 桥接就绪 → 本次启动
	// 挂载插件并注入监督者环境（DSH_LAUNCHER=1 / DSH_INSTANCE_ID / DSH_LAUNCHER_EVENTS
	// / DSH_LAUNCHER_TOKEN）。任一不满足 → 不挂载、不注入，零残留。
	mountPlugin, pluginInstalled, mountDetail := a.launcherPluginGate()
	if !mountPlugin && pluginInstalled {
		a.systemLog(snapshot.ID, 0, "提示: 本次启动未挂载 "+selfRestartPluginName+"（"+mountDetail+"）")
	}

	// 能力报告以"本次启动"为准：先丢掉上一次运行的握手，否则面板会拿着旧进程
	// 的结论谎报"一切正常"（上次装了插件、这次没装时最危险）。
	a.bridge.clearHandshake(snapshot.ID)

	a.emitStatus(snapshot.ID, "starting", 0)
	if snapshot.Source {
		a.systemLogQuiet(snapshot.ID, 0, fmt.Sprintf("正在启动 DSH（源码模式） (目录: %s)", snapshot.Directory))
		a.systemLog(snapshot.ID, 0, fmt.Sprintf("源码模式：启动命令「%s」。首次运行请先「安装到目录」执行初始化+构建。", sourceStartCommand(snapshot)))
	} else {
		a.systemLogQuiet(snapshot.ID, 0, fmt.Sprintf("正在启动 DSH %s (目录: %s)", versionLabel(snapshot.Version), snapshot.Directory))
	}
	if pl := a.proxyLogLine(); pl != "" {
		a.systemLog(snapshot.ID, 0, pl)
	}
	if !snapshot.Source && snapshot.PkgMgr == "local" && snapshot.LocalVersion == "" {
		a.systemLog(snapshot.ID, 0, "提示: 目录内未检测到本地副本，npx 可能回退到 registry 下载。建议先「安装到目录」。")
	}

	// buildCommandFn is a var (not a direct call) so tests can substitute the
	// command without spawning real npx.
	cmdStr := buildCommandFn(snapshot.Version, snapshot.ExtraArgs, snapshot.PkgMgr)
	if snapshot.Source {
		// 源码启动：直接执行用户配置的启动命令（默认 pnpm dsh web）。
		cmdStr = sourceStartCommand(snapshot)
	}
	// 插件屏蔽：为本次启动生成临时 --patch 覆盖层（只屏蔽、不改全局
	// cordis.patch.yml / dsh-market 状态），实例停止后自动消失。flag 必须
	// 插在 `web` 子命令之后、应用参数之前（dsh 只解析它认识的启动器参数）；
	// mask 用相对文件名（实例目录 = dsh 进程 cwd），避免引号经 cmd 后残留。
	if maskRel, merr := a.writeMaskOverlay(snapshot.ID, snapshot.Directory); merr != nil {
		a.systemLog(snapshot.ID, 0, "提示: 生成插件屏蔽层失败: "+merr.Error())
	} else if maskRel != "" {
		cmdStr = insertPatchFlag(cmdStr, maskRel)
		a.systemLog(snapshot.ID, 0, "已生成临时插件屏蔽层（仅本次启动生效）: "+filepath.Join(snapshot.Directory, maskRel))
	}
	// 桥接插件：门控通过时生成同样的临时 --patch 覆盖层，在本次启动装载
	// dsh-launcher-plugin（主题同步 / dsh-restart / 能力握手一条线）。
	if mountPlugin {
		if srRel, oerr := writeSelfRestartOverlay(snapshot.ID, snapshot.Directory); oerr != nil {
			a.systemLog(snapshot.ID, 0, "提示: 生成自管理重启覆盖层失败: "+oerr.Error())
		} else if srRel != "" {
			cmdStr = insertPatchFlag(cmdStr, srRel)
			a.systemLogQuiet(snapshot.ID, 0, "已生成自管理重启覆盖层（仅本次启动生效）: "+filepath.Join(snapshot.Directory, srRel))
		}
	}
	cmd := shellCommand(context.Background(), cmdStr)
	cmd.Dir = snapshot.Directory
	if cmd.Dir == "" {
		cmd.Dir = "."
	}
	// Auto-answer prompts (e.g. pnpm asking whether to build native modules
	// like node-pty/koffi: "a" = select all, then "y" = confirm).
	cmd.Stdin = strings.NewReader("a\na\ny\ny\n")
	// First-run npx/pnpm-dlx downloads hit the registry too; route them
	// through the configured proxy (if any) so they don't hang like plugin
	// installs do on a restricted network.
	a.applyProxyToCmd(cmd)
	// 桥接插件：让 DSH 知道它由 launcher 监督，并拿到桥接地址与凭证。只在门控
	// 通过时注入，其他实例不带这些变量（无副作用）。
	// DSH_LAUNCH_ID 是"本次启动"的一次性凭据：插件把它放进每个桥接信封，
	// 启动器据此校验 /restart 的发起者是不是当前这一次跑（**不能改用 pid 判断** ——
	// 启动器手里是 `cmd /c` 外壳的 pid，插件报的是 node 进程的 pid，中间隔着
	// cmd → npx → node，按构造就不会相等）。
	launchID := newLaunchID()
	if mountPlugin {
		cmd.Env = append(cmd.Environ(),
			"DSH_LAUNCHER=1",
			"DSH_INSTANCE_ID="+snapshot.ID,
			"DSH_LAUNCH_ID="+launchID,
			"DSH_LAUNCHER_EVENTS="+a.bridge.url,
			"DSH_LAUNCHER_TOKEN="+a.bridge.token,
		)
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		a.systemLog(snapshot.ID, 0, "创建输出管道失败: "+err.Error())
		a.setStopped(snapshot.ID)
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		a.systemLog(snapshot.ID, 0, "创建错误管道失败: "+err.Error())
		a.setStopped(snapshot.ID)
		return err
	}
	// 见 waitDelayAfterExit：孙进程攥着管道时，别让 cmd.Wait() 无限等下去。
	cmd.WaitDelay = waitDelayAfterExit

	if err := cmd.Start(); err != nil {
		a.systemLog(snapshot.ID, 0, "启动失败: "+err.Error())
		a.setStopped(snapshot.ID)
		return fmt.Errorf("启动失败: %w", err)
	}

	mp := &managedProcess{
		instanceID: snapshot.ID,
		launchID:   launchID,
		pid:        cmd.Process.Pid,
		cmd:        cmd,
		done:       make(chan struct{}),
	}
	// 探活兜底：`--public-url` 下横幅只印对外地址，本机不一定连得上（反代 / VPN）。
	// 按实例配置的 --host/--port 另推一个本机地址，探通也算 ready。
	if fb, ok := configuredServiceURL(&snapshot); ok && fb != "" {
		mp.probeFallbacks = []string{fb}
	}
	// Assign the child to a KILL_ON_JOB_CLOSE job: if the launcher dies hard
	// (crash / Task Manager / power loss), the kernel reaps the whole tree.
	mp.job = newKillOnCloseJob()
	if h, err := openProcessForJob(cmd.Process.Pid); err == nil {
		if jerr := mp.job.assign(h); jerr != nil {
			a.systemLog(snapshot.ID, mp.pid, "提示: 进程未纳入 Job 托管（停止时将依赖平台进程树清理）")
		}
	} else {
		a.systemLog(snapshot.ID, mp.pid, "提示: 进程未纳入 Job 托管（停止时将依赖平台进程树清理）")
	}

	a.mu.Lock()
	// re-check instance still exists (user may have deleted meanwhile)
	if cur := a.store.find(id); cur != nil {
		cur.PID = cmd.Process.Pid
		cur.Status = "running"
	}
	a.processes[id] = mp
	a.mu.Unlock()

	a.systemLogQuiet(snapshot.ID, mp.pid, fmt.Sprintf("进程已启动 PID=%d，命令: %s", mp.pid, cmdStr))
	a.emitStatus(snapshot.ID, "running", mp.pid)
	// A process just started — ask the service probe to re-check its port so
	// the header/card flip to "已就绪" as soon as DSH answers.
	a.triggerServiceProbe()

	// Stream output lines to the frontend; capture the web address only from
	// DSH's own startup banner (see webAddresses).
	stream := func(r *bufio.Scanner, tag string) {
		for r.Scan() {
			line := r.Text()
			if line == "" {
				continue
			}
			// 地址只认 DSH 自己的启动横幅（webAddresses / webBannerRe）：
			// 插件日志里的 loopback URL 属于别的进程，收进来会让探针把实例
			// 提前标成 ready 并公布错误地址。
			if u, au := webAddresses(line); u != "" || au != "" {
				if u != "" {
					mp.addWebCandidate(u)
				}
				if au != "" {
					mp.setAuthWebURL(au)
				}
			}
			a.logEvent(LogEvent{
				InstanceID: snapshot.ID,
				PID:        mp.pid,
				Line:       line,
				Stream:     tag,
				Time:       time.Now().Format(time.RFC3339),
			})
		}
	}
	go stream(bufio.NewScanner(stdout), "stdout")
	go stream(bufio.NewScanner(stderr), "stderr")

	// Probe advertised URLs until one accepts TCP connections, then flip the
	// instance to "ready". Exits early when the process dies.
	go a.probeReady(mp)

	// Wait for exit in the background, then reconcile state.
	go func() {
		waitErr := cmd.Wait()
		code, codeText := exitCodeOf(waitErr)
		if errors.Is(waitErr, exec.ErrWaitDelay) && code <= 0 {
			// WaitDelay 到期只说明"进程确实退了、只是 stdout/stderr 还被孙进程攥着"，
			// 不是异常退出。若当成 crashed，自重启就不会被拉起 —— 这里按干净退出处理，
			// 并在日志里留下"管道未关闭"的线索（上面 WaitDelay 的注释有背景）。
			code, codeText, waitErr = 0, "(exit 0, 输出管道未关闭)", nil
		}
		crashed := waitErr != nil && !mp.stopRequested() && !mp.forcedRestart.Load()
		if crashed {
			a.systemLog(snapshot.ID, mp.pid, "进程异常退出 "+codeText+"（非用户停止）")
		} else {
			a.systemLog(snapshot.ID, mp.pid, "进程已退出 "+codeText)
		}
		// 自重启请求（dsh-restart）：插件经桥接发 restart 帧拿到 ack 后才退出，标志
		// 存在 launcher 内存。无论走不走重启都先消费（取即清），杜绝标志残留
		// 引发下次误重启或重启循环；干净退出 + 非用户停止 + 标志属于本次 launch
		// 才重新拉起。
		gotRestart := a.bridge.consumeRestart(snapshot.ID, mp.launchID)
		wantRestart := !crashed && !mp.stopRequested() && gotRestart
		status := "stopped"
		if crashed {
			status = "crashed"
		} else if wantRestart {
			status = "restarting"
		}
		// Reconcile state for THIS process only. A quick stop→start may have
		// registered a new process under the same instance id by now; the old
		// goroutine must never clobber it (the stuck-"running" race): guard the
		// store write by PID and the map delete by identity.
		a.mu.Lock()
		wasCurrent := false
		if cur := a.store.find(id); cur != nil && cur.PID == mp.pid {
			cur.PID = 0
			cur.Status = status
			cur.WebUrl = ""
			wasCurrent = true
		}
		if curP, ok := a.processes[id]; ok && curP == mp {
			delete(a.processes, id)
			wasCurrent = true
		}
		a.mu.Unlock()
		if wasCurrent {
			switch {
			case crashed:
				// unexpected self-exit (bad args, port conflict, broken install...)
				a.emit("dsh:status", StatusEvent{InstanceID: snapshot.ID, Status: "crashed", PID: 0, ExitCode: code})
			case mp.stopRequested():
				// user-initiated stop: StopInstance already announced stopped
			case wantRestart:
				// dsh-restart：自动重新拉起同一实例（进程生命周期、端口探测、
				// 日志流、状态事件全部复用现有启动路径）。
				a.systemLog(snapshot.ID, 0, "收到 dsh-restart 自重启请求，正在重新拉起实例…")
				a.emitStatus(snapshot.ID, "restarting", 0)
				if err := a.LaunchInstance(snapshot.ID); err != nil {
					a.systemLog(snapshot.ID, 0, "重新拉起失败: "+err.Error())
					a.emitStatus(snapshot.ID, "stopped", 0)
				}
			default:
				// clean self-exit: nothing else announced "stopped" for us
				a.emitStatus(snapshot.ID, "stopped", 0)
			}
		}
		// A process exited — the service it was serving may be gone (or a
		// replacement may be coming up): ask the service probe to re-check.
		a.triggerServiceProbe()
	}()

	return nil
}

// exitCodeOf maps a cmd.Wait error to an exit code and readable text.
func exitCodeOf(err error) (int, string) {
	if err == nil {
		return 0, "(exit 0)"
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		c := ee.ExitCode()
		return c, fmt.Sprintf("(exit %d)", c)
	}
	return -1, "(exit ?): " + err.Error()
}

// probeReady watches the process's advertised web URLs and dials them until
// one accepts TCP connections, then emits status "ready" with that URL.
//
// 顺序：先试**进程自己公布的地址**（--host 的局域网 IP / --public-url 的对外
// 地址），再试本机回环兜底。写回 status 的是**真正探通**的那一个 —— 「已就绪」
// 标签要能点开，公布一个本机连不上的地址等于给用户一个死链接。
func (a *App) probeReady(mp *managedProcess) {
	deadline := time.Now().Add(3 * time.Minute)
	var advertised []string
	for time.Now().Before(deadline) {
		select {
		case <-mp.done:
			return
		default:
		}
		for _, u := range mp.takeWebCandidates() {
			if !containsString(advertised, u) {
				advertised = append(advertised, u)
			}
		}
		targets := advertised
		for _, fb := range mp.probeFallbacks {
			if !containsString(targets, fb) {
				targets = append(targets, fb)
			}
		}
		for _, u := range targets {
			if dialWebURL(u, 700*time.Millisecond) {
				a.markReady(mp, u)
				return
			}
		}
		time.Sleep(400 * time.Millisecond)
	}
}

// markReady flips the instance to ready with the URL that answered.
func (a *App) markReady(mp *managedProcess, u string) {
	mp.setWorkingBase(u)
	a.mu.Lock()
	if cur := a.store.find(mp.instanceID); cur != nil {
		cur.Status = "ready"
		cur.WebUrl = u
	}
	a.mu.Unlock()
	a.emit("dsh:status", StatusEvent{
		InstanceID: mp.instanceID,
		Status:     "ready",
		PID:        mp.pid,
		WebUrl:     u,
	})
	a.systemLog(mp.instanceID, mp.pid, "web 已就绪: "+u)
}

// dialTarget turns a URL into the host:port net.Dial wants.
//
// 通配地址（0.0.0.0 / [::]）换成本机回环：它们只是"绑在所有接口上"的写法，
// 不是可连接的目标。没写端口时按 scheme 补 80 / 443（--public-url 常不带端口）。
func dialTarget(raw string) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return "", false
	}
	host := u.Hostname()
	switch host {
	case "0.0.0.0":
		host = "127.0.0.1"
	case "::":
		host = "::1"
	}
	port := u.Port()
	if port == "" {
		if u.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return net.JoinHostPort(host, port), true
}

// dialWebURL checks that the URL's authority accepts TCP connections.
func dialWebURL(raw string, timeout time.Duration) bool {
	addr, ok := dialTarget(raw)
	if !ok {
		return false
	}
	conn, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// composeEmbedURL 把带 token 的地址的查询串安到**探通的基地址**上，得到内嵌 iframe 该加载的地址。
//
// 为什么要换基地址：`--host <局域网 IP>` / `--public-url` 下横幅印的是对外地址，
// 本机不一定连得上（反代 / VPN / DNS 只对别的设备有效），而 iframe 是这台机器在加载。
// 基地址还没探通时（刚启动那一瞬）原样返回横幅地址。
func composeEmbedURL(workingBase, authURL string) string {
	if authURL == "" {
		return ""
	}
	u, err := url.Parse(authURL)
	if err != nil || u.Host == "" || !hasLaunchToken(u) {
		return ""
	}
	if workingBase == "" {
		return authURL
	}
	return strings.TrimRight(workingBase, "/") + "/?" + u.RawQuery
}

// containsString 是小工具：候选列表通常只有 1~2 项，线性扫足够。
func containsString(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

// GetEmbedURL returns the token-bearing DSH web URL to embed in the launcher's
// iframe. DSH mints a new token every run and prints it once in its startup log,
// so this is empty until that line has been seen — or when the launcher does not
// manage a process for that instance (there would be nothing to read it from).
func (a *App) GetEmbedURL(instanceID string) string {
	a.mu.Lock()
	mp := a.processes[instanceID]
	a.mu.Unlock()
	if mp == nil {
		return ""
	}
	return mp.authWebURL()
}

// StopInstance stops a running instance (kills the process tree).
func (a *App) StopInstance(id string) error {
	a.mu.Lock()
	inst := a.store.find(id)
	mp := a.processes[id]
	if inst == nil {
		a.mu.Unlock()
		return fmt.Errorf("实例不存在: %s", id)
	}
	if mp == nil {
		// No launcher-managed process. If the instance still claims to be
		// running (e.g. a stale persisted/desynced state), correct the store
		// AND announce it — otherwise the frontend keeps showing 运行中 forever.
		changed := inst.Status != "stopped" && inst.Status != "crashed"
		if changed {
			inst.Status = "stopped"
			inst.PID = 0
			inst.WebUrl = ""
		}
		a.mu.Unlock()
		if changed {
			a.emitStatus(id, "stopped", 0)
		}
		cleanupMask(id, inst.Directory)
		a.triggerServiceProbe()
		return nil // not running, nothing to do
	}
	inst.Status = "stopping"
	pid := mp.pid
	a.mu.Unlock()

	a.emitStatus(id, "stopping", pid)
	a.systemLog(id, pid, "正在停止进程树...")
	mp.stop()

	a.mu.Lock()
	if cur := a.store.find(id); cur != nil {
		cur.Status = "stopped"
		cur.PID = 0
		cur.WebUrl = ""
	}
	delete(a.processes, id)
	a.mu.Unlock()
	a.emitStatus(id, "stopped", 0)
	cleanupMask(id, inst.Directory)
	a.triggerServiceProbe()
	return nil
}

func (a *App) setStopped(id string) {
	a.mu.Lock()
	if cur := a.store.find(id); cur != nil {
		cur.Status = "stopped"
		cur.PID = 0
		cur.WebUrl = ""
	}
	a.mu.Unlock()
	a.emitStatus(id, "stopped", 0)
	a.triggerServiceProbe()
}

func (a *App) emitStatus(id, status string, pid int) {
	a.emit("dsh:status", StatusEvent{InstanceID: id, Status: status, PID: pid})
}

func (a *App) systemLog(id string, pid int, line string) {
	a.logEvent(LogEvent{
		InstanceID: id,
		PID:        pid,
		Line:       line,
		Stream:     "system",
		Time:       time.Now().Format(time.RFC3339),
	})
}

// systemLogQuiet —— 只写实例日志文件，不进右栏面板。
//
// 启动过程有三条"例行播报"（正在启动 / 自管理重启覆盖层路径 / 已启动的命令），
// 每次启动都出现，面板上纯属噪声（真机反馈）。但它们正是排障时要查的东西
// （到底跑了哪条命令、挂的是哪一层 patch），所以不删，只是不再推给界面：
// 需要时看 `%APPDATA%\DSHLauncher\logs\<实例ID>.log` 里的 system 行。
//
// 与之相对，systemLog 仍用于"用户需要看见"的行：提示、警告、失败原因、
// 生命周期变化（退出/重启）。
func (a *App) systemLogQuiet(id string, pid int, line string) {
	a.logs.append(LogEvent{
		InstanceID: id,
		PID:        pid,
		Line:       line,
		Stream:     "system",
		Time:       time.Now().Format(time.RFC3339),
	})
}

// buildCommandFn indirection: tests override this to launch a harmless
// long-lived process instead of real npx.
var buildCommandFn = buildCommand

// buildCommand returns the shell command that launches DSH for a version.
// Examples:
//
//	pnpm dlx @deepseek-ai/dsh@0.1.1-rc.2 web --port 3081   (pkgMgr = "pnpm")
//	npx -y @deepseek-ai/dsh@0.1.1-rc.2 web                 (pkgMgr = "npx")
//	npx @deepseek-ai/dsh web --port 3081                   (pkgMgr = "local" — default & recommended:
//	                                                         uses the directory's node_modules copy,
//	                                                         the "official design" where the
//	                                                         workspace holds readable DSH source)
func buildCommand(version, extraArgs, pkgMgr string) string {
	extra := strings.TrimSpace(extraArgs)
	switch pkgMgr {
	case "local":
		parts := []string{"npx", "@deepseek-ai/dsh", "web"}
		if extra != "" {
			parts = append(parts, extra)
		}
		return strings.Join(parts, " ")
	case "npx":
		v := strings.TrimSpace(version)
		if v == "" {
			v = "latest"
		}
		parts := []string{"npx", "-y", "@deepseek-ai/dsh@" + v, "web"}
		if extra != "" {
			parts = append(parts, extra)
		}
		return strings.Join(parts, " ")
	}
	// default: pnpm dlx (reliable on machines where npm install hangs)
	v := strings.TrimSpace(version)
	if v == "" {
		v = "latest"
	}
	parts := []string{"pnpm", "dlx", "@deepseek-ai/dsh@" + v, "web"}
	if extra != "" {
		parts = append(parts, extra)
	}
	return strings.Join(parts, " ")
}

func versionLabel(version string) string {
	v := strings.TrimSpace(version)
	if v == "" || v == "latest" {
		return "@latest"
	}
	return "@" + v
}
