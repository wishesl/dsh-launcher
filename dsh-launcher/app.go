package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// App is the Wails application struct; every exported method is bound to the
// frontend as window.go.main.App.*
type App struct {
	ctx context.Context

	store    *instanceStore
	settings *settingsStore
	logs     *logStore
	masks    *instanceMaskStore // 每实例插件屏蔽名单（instance-masks.json）

	mu        sync.Mutex
	processes map[string]*managedProcess // instanceID -> running process
	quitting  bool                       // set when the user quits from the tray
	tray      *trayState                 // system tray state (instance submenu)

	// bridge is the loopback WebSocket server the embedded dsh-launcher-plugin
	// talks to (launcher_bridge.go): hello = capability + theme snapshot,
	// theme = theme push, restart = self-restart ack, pending = restart payload
	// hand-back, set-theme = launcher → plugin command (writes the shared
	// profile's ui-theme), notify = session notifications (回答完成 / AI 提问,
	// rendered as OS notifications when enabled — see notify.go). No HTTP REST
	// endpoints are left.
	// Created in NewApp so a.bridge is never nil; listening starts in startup().
	bridge *launcherBridge

	// notifySeen dedupes plugin notify frames by their stable id (see notify.go).
	// App-scoped (not package-level) so tests never share state.
	notifySeen *notifySeenSet

	// inFlight tracks launch/install attempts that have not yet registered
	// their process in a.processes (including the auto-start stagger sleep).
	// shutdown waits for them so a process can never outlive the app by
	// being spawned *after* the final reap.
	inFlight sync.WaitGroup

	autoStartIDs     atomic.Value // []string — instances to launch when the frontend is ready
	autoStartStarted atomic.Bool  // guards one-shot launch per app run

	// Service reachability, decoupled from process management (see
	// service_probe.go): does each instance's configured port answer HTTP?
	svcMu      sync.Mutex
	svcKnown   map[string]ServiceState // last emitted state per instance id
	svcTrigger chan struct{}           // wake the probe loop (non-blocking)
}

// NewApp creates a new App application struct
func NewApp() *App {
	a := &App{
		store:      newInstanceStore(),
		settings:   newSettingsStore(),
		logs:       newLogStore(),
		masks:      newInstanceMaskStore(),
		processes:  make(map[string]*managedProcess),
		svcKnown:   make(map[string]ServiceState),
		svcTrigger: make(chan struct{}, 1),
		notifySeen: newNotifySeenSet(),
	}
	a.bridge = newLauncherBridge(a)
	return a
}

// startup is called when the app starts. The context is saved
// so we can call the runtime methods
func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	_ = a.EnsureConfigDir()
	// 环境引导（main 里做的那一次，见 env_boot.go）必须留痕：双击启动补全了 PATH、
	// 或者补全失败，事后都要能从 app.log 里查到结论。
	for _, line := range envBootstrapNotes {
		a.logs.note(line)
	}
	// Reconcile persisted instances against live processes on cold start.
	// resetRuntime mutates the store directly — iterating list()'s copies
	// would not touch the stored instances (the old leak: a persisted "ready"
	// status survived restarts and showed 运行中 with no process running).
	a.mu.Lock()
	a.store.resetRuntime()
	autoStart := make([]string, 0)
	for _, inst := range a.store.list() {
		if inst.AutoStart {
			autoStart = append(autoStart, inst.ID)
		}
	}
	a.mu.Unlock()
	a.autoStartIDs.Store(autoStart)

	// 窗口尺寸：用上次保存的宽高（没保存就用默认 1280x820）。
	// 窗口位置：每次启动都强制放主屏幕中央 —— 不再恢复上次坐标，
	// 否则用户把窗口拖到副屏后拔掉副屏，下次启动窗口就跑到屏幕外了。
	st0 := a.settings.get()
	w, h := st0.WinW, st0.WinH
	if w < 200 {
		w = 1280
	}
	if h < 150 {
		h = 820
	}
	runtime.WindowSetSize(ctx, w, h)
	// 放主屏幕中央：x = (主屏宽 - 窗口宽) / 2，y = (主屏高 - 窗口高) / 3
	// （y 用 /3 而不是 /2，让窗口略偏上，看着舒服）。
	runtime.WindowSetPosition(ctx, (1920-w)/2, (1080-h)/3)

	// Install the system tray icon + menu.
	a.startTray()

	// Loopback WebSocket bridge for dsh-launcher-plugin (hello / theme /
	// restart / set-theme). Must be up before any instance launches: the plugin
	// reads its URL+token from the instance env at spawn time.
	a.bridge.start()

	// Legacy migration: profiles that still have dsh-self-mcp installed get the
	// new plugin installed and the old one removed (best-effort, background).
	go a.migrateLegacySelfRestart()

	// Service probe loop: independent HTTP reachability checks on a fallback
	// ticker, waking immediately on process start/stop/save/remove.
	go a.serviceProbeLoop()

	// NOTE: auto-start is NOT launched here. Wails events are fire-and-forget:
	// anything emitted before the frontend registers its EventsOn listeners is
	// silently dropped (that is why auto-started instances showed no logs).
	// Instead the frontend calls RunAutoStartInstances() once its listeners
	// are wired up — see that method.
}

// RunAutoStartInstances launches every instance flagged "随启动器自动启动".
// Called by the frontend AFTER its dsh:log/dsh:status listeners are registered,
// guaranteeing no startup events are lost. Idempotent per app run: repeated
// calls return the same IDs but never launch twice.
func (a *App) RunAutoStartInstances() []string {
	ids, ok := a.autoStartIDs.Load().([]string)
	if !ok || len(ids) == 0 {
		return nil
	}
	if a.autoStartStarted.CompareAndSwap(false, true) {
		// Stagger so several npx downloads don't stampede at once.
		for i, id := range ids {
			a.protectedDelayedLaunch(id, time.Duration(800*i)*time.Millisecond)
		}
	}
	return ids
}

// protectedDelayedLaunch launches an instance after a delay, keeping the
// in-flight counter raised for the WHOLE delay+spawn window so shutdown can
// never exit between "scheduled" and "spawned" (the orphan-DSH race).
func (a *App) protectedDelayedLaunch(id string, delay time.Duration) {
	a.inFlight.Add(1)
	go func() {
		defer a.inFlight.Done()
		if delay > 0 {
			time.Sleep(delay)
		}
		a.systemLog(id, 0, "自动启动（随启动器）...")
		if err := a.LaunchInstance(id); err != nil {
			a.systemLog(id, 0, "自动启动失败: "+err.Error())
		}
	}()
}

// shutdown stops every managed process so no orphan DSH keeps running, then
// removes the tray icon.
func (a *App) shutdown(ctx context.Context) {
	a.saveWindowGeometry()
	a.logs.note("shutdown begin")

	// Wait (bounded) for in-flight launch attempts: an auto-start goroutine
	// may still be inside its stagger sleep or mid-spawn. Without this, the
	// app could exit *before* the child was spawned, leaving an orphan that
	// nothing would ever kill.
	drained := make(chan struct{})
	go func() {
		a.inFlight.Wait()
		close(drained)
	}()
	select {
	case <-drained:
		a.logs.note("shutdown: in-flight launches drained")
	case <-time.After(5 * time.Second):
		// a wedged launch must not block exit forever; best effort
		a.logs.note("shutdown: TIMEOUT waiting in-flight launches")
	}

	a.mu.Lock()
	procs := make([]*managedProcess, 0, len(a.processes))
	for _, p := range a.processes {
		procs = append(procs, p)
	}
	a.processes = map[string]*managedProcess{}
	a.mu.Unlock()
	a.logs.note(fmt.Sprintf("shutdown: reaping %d managed process(es)", len(procs)))
	for _, p := range procs {
		p.stop()
	}
	// Close the plugin bridge only after processes are reaped: while they stop,
	// a final frame (e.g. pending-consumed) must still find the server alive.
	a.bridge.stop()
	a.cleanupAllMasks() // 临时插件屏蔽层只属于进程运行期间
	a.logs.closeAll()
	if a.tray != nil {
		systrayQuit()
	}
}

// saveWindowGeometry persists the current window rectangle to settings.
func (a *App) saveWindowGeometry() {
	if a.ctx == nil {
		return
	}
	x, y := runtime.WindowGetPosition(a.ctx)
	w, h := runtime.WindowGetSize(a.ctx)
	if w <= 0 || h <= 0 {
		return
	}
	a.settings.setWindowGeometry(x, y, w, h)
}

// onBeforeClose intercepts the window close request (titlebar ✕, Alt+F4).
// The actual decision is made in the frontend: it shows the "minimize to
// tray or quit?" chooser — unless the user ticked "don't ask again this
// launch" and a choice is already remembered. Blocking here keeps the app
// alive until the frontend answers. Explicit quits (tray menu / chooser's
// 直接退出) set a.quitting first and fall through.
func (a *App) onBeforeClose(ctx context.Context) bool {
	a.mu.Lock()
	quitting := a.quitting
	a.mu.Unlock()
	if quitting {
		return false // allow the app to close
	}
	a.emit("dsh:close-requested", nil)
	return true // block native close; the frontend decides what to do
}

// hideToTrayTip hides the window; on the very first hide it shows a short
// notice first so users learn the app keeps running in the tray.
func (a *App) hideToTrayTip(ctx context.Context) {
	if !a.settings.get().TrayTipShown {
		a.settings.setTrayTipShown(true)
		a.emit("dsh:notice", map[string]string{
			"msg": "已最小化到托盘，DSH 实例仍在后台运行。可从托盘图标唤起。",
		})
		time.AfterFunc(1500*time.Millisecond, func() {
			a.saveWindowGeometry()
			if a.ctx != nil {
				runtime.WindowHide(a.ctx)
			}
		})
		return
	}
	a.saveWindowGeometry()
	runtime.WindowHide(ctx)
}

// emitHook indirection: tests observe which events reach the UI (e.g. to prove
// that routine startup lines are file-only). Always nil in production.
var emitHook func(event string, payload interface{})

// emit sends an event to the frontend (guarded against nil context during tests).
// Status events also refresh the tray instance submenu.
func (a *App) emit(event string, payload interface{}) {
	if emitHook != nil {
		emitHook(event, payload)
	}
	if a.ctx != nil {
		runtime.EventsEmit(a.ctx, event, payload)
	}
	if event == "dsh:status" {
		go a.refreshTrayInstances()
	}
}

// ---------------------------------------------------------------------------
// Instance CRUD
// ---------------------------------------------------------------------------

// GetInstances returns all saved instances.
func (a *App) GetInstances() []Instance {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.store.list()
}

// ReorderInstances rewrites the instance order to match ids — the instance list
// is drag-to-reorderable, and the store's order is what the list, the log tabs
// and the tray menu all render from.
//
// The call is a no-op unless ids is an exact permutation of the stored ids; in
// that case the unchanged order is returned so the UI snaps back instead of
// showing a list the backend never accepted.
func (a *App) ReorderInstances(ids []string) []Instance {
	if !a.store.reorder(ids) {
		return a.store.list()
	}
	a.store.saveAll()
	go a.refreshTrayInstances() // 托盘菜单按 store 顺序渲染
	return a.store.list()
}

// SaveInstance adds a new instance or updates the matching one. It auto-fills
// the local version detected in the target directory.
func (a *App) SaveInstance(inst Instance) ([]Instance, error) {
	a.mu.Lock()
	defer a.mu.Unlock()

	if inst.Version == "" {
		inst.Version = "latest"
	}
	if inst.PkgMgr == "" {
		// 本地副本 is the officially recommended launch mode: it runs the
		// DSH source installed in the instance directory (readable by the
		// agent), instead of pulling from a registry cache.
		inst.PkgMgr = "local"
	}
	if inst.Source {
		// 源码启动：默认三命令（pnpm install / pnpm run build / pnpm dsh web），
		// 用户可在表单中自行输入覆盖。
		inst.InitCmd = effectiveSourceCmd(inst.InitCmd, defaultSourceInitCmd)
		inst.BuildCmd = effectiveSourceCmd(inst.BuildCmd, defaultSourceBuildCmd)
		inst.StartCmd = effectiveSourceCmd(inst.StartCmd, defaultSourceStartCmd)
	}
	// 启动目录留空 = 自动模式：在「设置 → 工作目录」下按版本号建目录。
	// 明确填了目录的老实例走原路径，两种模式共存。
	if inst.Source {
		// 源码启动需要真实源码目录，自动建一个空目录没有意义。
		if strings.TrimSpace(inst.Directory) == "" {
			return nil, fmt.Errorf("源码启动必须填写源码目录")
		}
		inst.Directory = filepath.Clean(strings.TrimSpace(inst.Directory))
		inst.AutoDir = false
	} else if inst.AutoDir {
		// 自动模式由前端显式选择（AutoDir=true），后端才建版本目录。
		dir := autoInstanceDir(a.effectiveWorkDir(), inst.Version)
		if dir == "" {
			return nil, fmt.Errorf("未设置工作目录，且无法确定用户主目录；请先在「设置 → 工作目录」里填写")
		}
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("创建自动工作目录失败: %w", err)
		}
		inst.Directory = dir
		inst.AutoDir = true
	} else if strings.TrimSpace(inst.Directory) == "" {
		// 手动模式必须给目录：不再用"空目录 = 自动"去猜用户的意图。
		return nil, fmt.Errorf("未指定启动目录：请选择固定目录，或切换到「自动创建」")
	} else {
		inst.Directory = filepath.Clean(strings.TrimSpace(inst.Directory))
		inst.AutoDir = false
	}
	if inst.Name == "" {
		inst.Name = filepath.Base(inst.Directory)
	}
	if inst.CreatedAt.IsZero() {
		inst.CreatedAt = time.Now()
	}
	if inst.AutoDir {
		// 自动目录可能因版本号变化而换了位置：以目录里的真实副本为准，避免留着旧值。
		inst.LocalVersion = detectLocalVersion(inst.Directory)
	} else if inst.LocalVersion == "" {
		inst.LocalVersion = detectLocalVersion(inst.Directory)
	}

	existing := a.store.find(inst.ID)
	if existing != nil {
		// keep runtime fields, copy edited fields
		existing.Name = inst.Name
		existing.Directory = inst.Directory
		existing.AutoDir = inst.AutoDir
		existing.Version = inst.Version
		existing.LocalVersion = inst.LocalVersion
		existing.ExtraArgs = inst.ExtraArgs
		existing.PkgMgr = inst.PkgMgr
		existing.Source = inst.Source
		existing.InitCmd = inst.InitCmd
		existing.BuildCmd = inst.BuildCmd
		existing.StartCmd = inst.StartCmd
		existing.AutoStart = inst.AutoStart
		existing.SelfRestart = inst.SelfRestart
		a.store.saveAll()
		go a.refreshTrayInstances()
		a.triggerServiceProbe() // config (port/args) may have changed
		return a.store.list(), nil
	}

	inst.ID = newID()
	inst.Status = "stopped"
	inst.PID = 0
	a.store.add(inst)
	a.store.saveAll()
	go a.refreshTrayInstances()
	a.triggerServiceProbe()
	return a.store.list(), nil
}

// RemoveInstance deletes an instance (stopping it first if it is running).
func (a *App) RemoveInstance(id string) ([]Instance, error) {
	a.mu.Lock()
	if p, ok := a.processes[id]; ok {
		p.stop()
		delete(a.processes, id)
	}
	inst := a.store.find(id)
	dir := ""
	if inst != nil {
		inst.Status = "stopped"
		dir = inst.Directory
	}
	a.mu.Unlock()

	a.store.remove(id)
	a.store.saveAll()
	cleanupMask(id, dir)
	a.masks.removeInstance(id) // 删除实例的插件屏蔽名单
	a.svcMu.Lock()
	delete(a.svcKnown, id)
	a.svcMu.Unlock()
	go a.refreshTrayInstances()
	a.triggerServiceProbe()
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.store.list(), nil
}

// ---------------------------------------------------------------------------
// Directory + version helpers
// ---------------------------------------------------------------------------

// SelectDirectory opens a native folder picker and returns the chosen path.
func (a *App) SelectDirectory() (string, error) {
	if a.ctx == nil {
		return "", nil
	}
	return runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "选择 DSH 目录（启动目录 / 工作目录）",
	})
}

// DetectLocalVersion reads node_modules/@deepseek-ai/dsh/package.json inside dir.
func (a *App) DetectLocalVersion(dir string) (string, error) {
	if dir == "" {
		return "", nil
	}
	return detectLocalVersion(dir), nil
}

// DirectoryExists reports whether the given path exists and is a directory.
// Used by the instance form to warn about typos before saving/launching.
func (a *App) DirectoryExists(dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	st, err := os.Stat(dir)
	return err == nil && st.IsDir()
}

// GetAppDataPath returns the config file location, for debugging.
func (a *App) GetAppDataPath() string {
	return a.store.path
}

// SortInstances is a small helper to keep the list deterministic (name asc).
func (a *App) SortInstances() {
	a.mu.Lock()
	defer a.mu.Unlock()
	insts := a.store.list()
	sort.Slice(insts, func(i, j int) bool { return insts[i].Name < insts[j].Name })
	a.store.replace(insts)
}

// EnsureConfigDir is used at startup to make sure the config directory exists.
func (a *App) EnsureConfigDir() error {
	dir := filepath.Dir(a.store.path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return nil
}

// ---------------------------------------------------------------------------
// Tray
// ---------------------------------------------------------------------------

// HideToTray hides the main window to the system tray (called from the header
// button). The app keeps running.
func (a *App) HideToTray() {
	if a.ctx == nil {
		return
	}
	a.hideToTrayTip(a.ctx)
}

// QuitApp fully exits the launcher (bound to the frontend exit chooser).
// It reuses the tray quit path: the quitting flag is set first so
// OnBeforeClose lets the app close instead of asking again / hiding.
func (a *App) QuitApp() {
	a.requestQuit()
}

// RequestClose asks the frontend to run the exact same close flow as the
// native titlebar ✕ (OnBeforeClose → dsh:close-requested → tray-or-quit
// chooser). The frameless window's custom close button calls this so the
// behaviour is identical to the removed native button.
func (a *App) RequestClose() {
	if a.ctx != nil {
		a.emit("dsh:close-requested", nil)
	}
}

// SetAutoStart toggles an instance's "随启动器自动启动" flag straight from
// its card on the main page, without opening the edit form. Returns the
// updated instance list; the tray submenu is refreshed to stay in sync.
func (a *App) SetAutoStart(id string, enabled bool) ([]Instance, error) {
	a.mu.Lock()
	inst := a.store.find(id)
	if inst == nil {
		a.mu.Unlock()
		return nil, fmt.Errorf("实例不存在: %s", id)
	}
	inst.AutoStart = enabled
	a.store.saveAll()
	list := a.store.list()
	a.mu.Unlock()
	go a.refreshTrayInstances()
	return list, nil
}
