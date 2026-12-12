package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

// settings holds user preferences persisted to %APPDATA%\DSHLauncher\settings.json.
type settings struct {
	// TrayTipShown remembers whether the "still running in tray" notice was
	// already shown once, so it only appears on the very first hide.
	TrayTipShown bool `json:"trayTipShown"`
	// Last window geometry (0 = unset / use built-in defaults).
	WinX int `json:"winX"`
	WinY int `json:"winY"`
	WinW int `json:"winW"`
	WinH int `json:"winH"`
	// Plugin-market registry mirror (empty = official curated catalog).
	MarketRegistryURL string `json:"marketRegistryURL"`
	// Network proxy routed to launcher-run downloads (pnpm/npm/git installs,
	// catalog & registry fetches). Empty = direct (no proxy).
	Proxy string `json:"proxy"`
	// UI layout override: "" = auto per OS, "mac" = Mac 布局, "win" = Win/Linux 布局.
	Layout string `json:"layout"`
	// 可拖拽栏宽（0 = 未设置，前端回落到默认值 204 / 440）。
	SidebarWidth int `json:"sidebarWidth"`
	LogWidth     int `json:"logWidth"`

	// 工作目录：新建实例时「启动目录」留空的根目录。实际工作目录 = <WorkDir>/<版本号>。
	// 空 = 用默认（用户主目录下的 dsh_versions）。
	WorkDir string `json:"workDir"`

	// 启动器主题偏好（light | dark | system，空 = 用户没表态 → 跟随系统）。
	// 权威值仍然是 DSH 的 ui-theme：用户在启动器里切主题、或插件把 ui-theme 推回来时，
	// 都会在这里存一份，只为下次启动时能在 WebView 起来之前先涂对窗口底色
	// （见 startup_theme.go；否则深色主题下启动瞬间会白闪一下）。
	Theme string `json:"theme"`

	// ---- 启动器自更新偏好（见 update.go）----
	// AutoCheckUpdate 为 nil 表示"用户没表态" → 默认开启启动后自检。
	AutoCheckUpdate         *bool  `json:"autoCheckUpdate,omitempty"`
	UpdateIncludePrerelease bool   `json:"updateIncludePrerelease"`
	UpdateSkippedVersion    string `json:"updateSkippedVersion"`
	UpdateSourceRepo        string `json:"updateSourceRepo"`

	// ---- 会话通知偏好（见 notify.go）----
	// 两个都是 nil = 用户没表态 → 默认开启；用户一旦表态就写显式值。
	// 开关决定"插件推来的通知帧要不要弹系统通知"，与插件是否推帧无关。
	NotifyTurnComplete *bool `json:"notifyTurnComplete,omitempty"`
	NotifyQuestion     *bool `json:"notifyQuestion,omitempty"`
}

// settingsStore persists launcher preferences next to instances.json.
type settingsStore struct {
	mu   sync.Mutex
	path string
	data settings
}

func newSettingsStore() *settingsStore {
	dir, err := os.UserConfigDir()
	if err != nil || dir == "" {
		dir = "."
	}
	s := &settingsStore{path: filepath.Join(dir, "DSHLauncher", "settings.json")}
	s.load()
	return s
}

func (s *settingsStore) load() {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := os.ReadFile(s.path)
	if err != nil {
		return // keep defaults
	}
	var d settings
	if err := json.Unmarshal(data, &d); err != nil {
		return
	}
	s.data = d
}

func (s *settingsStore) saveLocked() {
	data, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return
	}
	_ = os.WriteFile(s.path, data, 0o644)
}

// get returns a copy of the current settings.
func (s *settingsStore) get() settings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.data
}

// setTrayTipShown marks the one-time "hidden to tray" notice as shown.
func (s *settingsStore) setTrayTipShown(shown bool) {
	s.mu.Lock()
	s.data.TrayTipShown = shown
	s.saveLocked()
	s.mu.Unlock()
}

// setWindowGeometry persists the last window rectangle.
func (s *settingsStore) setWindowGeometry(x, y, w, h int) {
	s.mu.Lock()
	s.data.WinX, s.data.WinY, s.data.WinW, s.data.WinH = x, y, w, h
	s.saveLocked()
	s.mu.Unlock()
}

// setMarketRegistryURL persists the plugin-market registry mirror (empty
// restores the official curated catalog).
func (s *settingsStore) setMarketRegistryURL(url string) {
	s.mu.Lock()
	s.data.MarketRegistryURL = url
	s.saveLocked()
	s.mu.Unlock()
}

// setProxy persists the network proxy (empty clears it).
func (s *settingsStore) setProxy(url string) {
	s.mu.Lock()
	s.data.Proxy = url
	s.saveLocked()
	s.mu.Unlock()
}

// setLayout persists the UI layout override ("" = auto per OS).
func (s *settingsStore) setLayout(layout string) {
	s.mu.Lock()
	s.data.Layout = layout
	s.saveLocked()
	s.mu.Unlock()
}

// setUIWidths persists the two draggable pane widths (0 = unset).
func (s *settingsStore) setUIWidths(sidebar, log int) {
	s.mu.Lock()
	s.data.SidebarWidth, s.data.LogWidth = sidebar, log
	s.saveLocked()
	s.mu.Unlock()
}

// setWorkDir persists the root used for auto-created per-version instance directories.
func (s *settingsStore) setWorkDir(dir string) {
	s.mu.Lock()
	s.data.WorkDir = dir
	s.saveLocked()
	s.mu.Unlock()
}

// setTheme persists the last known theme preference, so the next launch can paint
// the native window background before the frontend boots (see startup_theme.go).
func (s *settingsStore) setTheme(preference string) {
	s.mu.Lock()
	s.data.Theme = preference
	s.saveLocked()
	s.mu.Unlock()
}

// setUpdateSettings persists the launcher self-update preferences (see update.go).
// auto is always written as an explicit value: once the user has an opinion, the
// "unset → default on" fallback no longer applies.
func (s *settingsStore) setUpdateSettings(auto, includePrerelease bool, skipped, repo string) {
	s.mu.Lock()
	s.data.AutoCheckUpdate = &auto
	s.data.UpdateIncludePrerelease = includePrerelease
	s.data.UpdateSkippedVersion = skipped
	s.data.UpdateSourceRepo = repo
	s.saveLocked()
	s.mu.Unlock()
}

// setNotifySettings persists the two session-notification switches (see notify.go).
// Both are written as explicit values: once the user has an opinion, the
// "unset → default on" fallback no longer applies.
func (s *settingsStore) setNotifySettings(turnComplete, question bool) {
	s.mu.Lock()
	s.data.NotifyTurnComplete = &turnComplete
	s.data.NotifyQuestion = &question
	s.saveLocked()
	s.mu.Unlock()
}

// GetLayout returns the UI layout override ("" = auto per platform).
func (a *App) GetLayout() string {
	if a.settings == nil {
		return ""
	}
	return a.settings.get().Layout
}

// SetLayout persists the UI layout override: "" = auto, "mac", "win".
func (a *App) SetLayout(layout string) error {
	switch layout {
	case "", "mac", "win":
	default:
		return fmt.Errorf("未知布局: %s（可用: 自动/空、mac、win）", layout)
	}
	if a.settings != nil {
		a.settings.setLayout(layout)
	}
	return nil
}

// maxUIWidth bounds a persisted pane width, so a hand-edited or corrupt
// settings.json cannot hand the frontend an absurd value.
const maxUIWidth = 4000

// UIWidths carries the two draggable pane widths to the frontend. 0 means
// "unset": the frontend then falls back to its own default (204 / 440).
type UIWidths struct {
	Sidebar int `json:"sidebar"`
	Log     int `json:"log"`
}

// GetUIWidths returns the persisted pane widths (0 = unset).
func (a *App) GetUIWidths() UIWidths {
	if a.settings == nil {
		return UIWidths{}
	}
	d := a.settings.get()
	return UIWidths{Sidebar: d.SidebarWidth, Log: d.LogWidth}
}

// SetUIWidths persists the pane widths when a drag settles (not per frame).
// Bounds stay permissive on purpose: the frontend clamps against the live
// viewport, and a width saved on a wide window must still load on a narrow one.
func (a *App) SetUIWidths(w UIWidths) error {
	if w.Sidebar < 0 || w.Log < 0 {
		return fmt.Errorf("栏宽不能为负: sidebar=%d log=%d", w.Sidebar, w.Log)
	}
	if w.Sidebar > maxUIWidth || w.Log > maxUIWidth {
		return fmt.Errorf("栏宽超出上限 %d: sidebar=%d log=%d", maxUIWidth, w.Sidebar, w.Log)
	}
	if a.settings != nil {
		a.settings.setUIWidths(w.Sidebar, w.Log)
	}
	return nil
}

// ---- 工作目录（启动目录留空时的根）----

// autoWorkDirName 是默认工作目录的末级名字：未显式设置时用 <用户主目录>/dsh_versions。
const autoWorkDirName = "dsh_versions"

// defaultWorkDir returns the fallback root used when the user has not picked one.
// 取不到用户主目录时返回 ""，调用方据此给出明确的设置提示（不静默写到当前目录）。
func defaultWorkDir() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return filepath.Join(home, autoWorkDirName)
}

// WorkDirInfo is what the settings panel shows: the user's raw value plus the
// root that is actually in effect (default applied when Path is empty).
type WorkDirInfo struct {
	Path      string `json:"path"`
	Effective string `json:"effective"`
}

// effectiveWorkDir 返回当前生效的工作目录根（用户值优先，空则用默认）。
func (a *App) effectiveWorkDir() string {
	if a.settings != nil {
		if p := strings.TrimSpace(a.settings.get().WorkDir); p != "" {
			return filepath.Clean(p)
		}
	}
	return defaultWorkDir()
}

// GetWorkDir returns the configured work root and the value actually in effect.
func (a *App) GetWorkDir() WorkDirInfo {
	info := WorkDirInfo{Effective: a.effectiveWorkDir()}
	if a.settings != nil {
		info.Path = strings.TrimSpace(a.settings.get().WorkDir)
	}
	return info
}

// SetWorkDir persists the work root. Empty resets to the default. A non-empty
// value must be absolute and is created eagerly so the instance form fails
// early (rather than at first launch) when the folder is not usable.
func (a *App) SetWorkDir(dir string) error {
	p := strings.TrimSpace(dir)
	if p != "" {
		if !filepath.IsAbs(p) {
			return fmt.Errorf("工作目录必须是绝对路径: %s", p)
		}
		p = filepath.Clean(p)
		if err := os.MkdirAll(p, 0o755); err != nil {
			return fmt.Errorf("无法创建工作目录 %s: %w", p, err)
		}
	}
	if a.settings != nil {
		a.settings.setWorkDir(p)
	}
	return nil
}

// autoVersionDirName 把版本号变成安全的目录名。正常版本号（x.y.z[-pre]）原样保留；
// 手填的怪字符换成下划线，避免拼出目录穿越或 Windows 非法路径。
var autoVersionDirUnsafe = regexp.MustCompile(`[\\/:*?"<>|\x00-\x1f]+`)

func autoVersionDirName(version string) string {
	v := strings.TrimSpace(version)
	if v == "" {
		v = "latest"
	}
	v = autoVersionDirUnsafe.ReplaceAllString(v, "_")
	v = strings.Trim(v, " .")
	if v == "" || v == "." || v == ".." {
		v = "latest"
	}
	return v
}

// autoInstanceDir returns <workDir>/<version> — the directory auto-created when
// the user leaves the instance's 启动目录 empty.
func autoInstanceDir(workDir, version string) string {
	if strings.TrimSpace(workDir) == "" {
		return ""
	}
	return filepath.Join(workDir, autoVersionDirName(version))
}
