package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newWorkDirTestApp(t *testing.T) *App {
	t.Helper()
	dir := t.TempDir()
	return &App{
		store:     &instanceStore{path: filepath.Join(dir, "instances.json")},
		settings:  &settingsStore{path: filepath.Join(dir, "settings.json")},
		processes: make(map[string]*managedProcess),
	}
}

func TestAutoVersionDirName(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"0.3.0-rc.1", "0.3.0-rc.1"},
		{" latest ", "latest"},
		{"", "latest"},
		{"   ", "latest"},
		{"..", "latest"},
		{"...", "latest"},
		{`..\evil`, "_evil"},
		{"0.3.0/../x", "0.3.0_.._x"},
		{`a:b*c?d"e<f>g|h`, "a_b_c_d_e_f_g_h"},
	}
	for _, tc := range cases {
		if got := autoVersionDirName(tc.in); got != tc.want {
			t.Errorf("autoVersionDirName(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestAutoInstanceDir(t *testing.T) {
	root := filepath.Join(t.TempDir(), "dsh_versions")
	if got, want := autoInstanceDir(root, "0.3.0-rc.1"), filepath.Join(root, "0.3.0-rc.1"); got != want {
		t.Errorf("autoInstanceDir = %q, want %q", got, want)
	}
	if got := autoInstanceDir("", "0.3.0-rc.1"); got != "" {
		t.Errorf("empty work dir must yield empty instance dir, got %q", got)
	}
}

func TestDefaultWorkDir(t *testing.T) {
	got := defaultWorkDir()
	if got == "" {
		t.Skip("本机取不到用户主目录")
	}
	if filepath.Base(got) != autoWorkDirName {
		t.Errorf("defaultWorkDir = %q, want basename %q", got, autoWorkDirName)
	}
}

// 启动目录留空 → 在「工作目录/版本号」下建目录；填了目录的老模式原样保留。
func TestSaveInstanceAutoDirectory(t *testing.T) {
	app := newWorkDirTestApp(t)
	root := filepath.Join(t.TempDir(), "work")
	if err := app.SetWorkDir(root); err != nil {
		t.Fatalf("SetWorkDir: %v", err)
	}

	list, err := app.SaveInstance(Instance{Name: "", Version: "0.3.0-rc.1", AutoDir: true})
	if err != nil {
		t.Fatalf("SaveInstance(auto): %v", err)
	}
	if len(list) != 1 {
		t.Fatalf("want 1 instance, got %d", len(list))
	}
	got := list[0]
	wantDir := filepath.Join(root, "0.3.0-rc.1")
	if got.Directory != wantDir || !got.AutoDir {
		t.Fatalf("auto instance = %+v, want directory %q autoDir=true", got, wantDir)
	}
	if got.Name != "0.3.0-rc.1" {
		t.Errorf("name = %q, want version dir name", got.Name)
	}
	if st, err := os.Stat(wantDir); err != nil || !st.IsDir() {
		t.Errorf("auto directory was not created: %v", err)
	}

	// 改版本号：自动目录跟着换。
	got.Version = "0.3.0-rc.2"
	got.Directory = wantDir // 前端可能把旧值带回来，后端必须按版本重算
	got.AutoDir = true
	list, err = app.SaveInstance(got)
	if err != nil {
		t.Fatalf("SaveInstance(edit auto): %v", err)
	}
	wantDir2 := filepath.Join(root, "0.3.0-rc.2")
	if list[0].Directory != wantDir2 || !list[0].AutoDir {
		t.Fatalf("edited auto instance = %+v, want directory %q", list[0], wantDir2)
	}

	// 明确填了目录 → 老模式，不重建、不跟随版本。
	fixed := filepath.Join(t.TempDir(), "fixed")
	list, err = app.SaveInstance(Instance{Name: "fixed", Version: "0.3.0-rc.1", Directory: fixed})
	if err != nil {
		t.Fatalf("SaveInstance(fixed): %v", err)
	}
	found := false
	for _, inst := range list {
		if inst.Name == "fixed" {
			found = true
			if inst.Directory != fixed || inst.AutoDir {
				t.Errorf("fixed instance = %+v, want directory %q autoDir=false", inst, fixed)
			}
		}
	}
	if !found {
		t.Fatal("fixed instance not saved")
	}
}

// 源码启动没有"按版本自动建目录"的意义，必须明确指定源码目录。
func TestSaveInstanceSourceRequiresDirectory(t *testing.T) {
	app := newWorkDirTestApp(t)
	if _, err := app.SaveInstance(Instance{Name: "src", Source: true}); err == nil {
		t.Fatal("source mode with empty directory must be rejected")
	}
}

// 手动模式必须给目录：空的 Directory 不再被当成"自动"。
func TestSaveInstanceManualModeRequiresDirectory(t *testing.T) {
	app := newWorkDirTestApp(t)
	if _, err := app.SaveInstance(Instance{Name: "manual", Version: "0.3.0-rc.1"}); err == nil {
		t.Fatal("manual mode with empty directory must be rejected")
	}
}

// 工作目录设置：相对路径拒绝；合法路径落盘并生效；留空回到默认。
func TestSetWorkDir(t *testing.T) {
	app := newWorkDirTestApp(t)
	if err := app.SetWorkDir("relative/dir"); err == nil {
		t.Fatal("relative work dir must be rejected")
	}
	root := filepath.Join(t.TempDir(), "work")
	if err := app.SetWorkDir(root); err != nil {
		t.Fatalf("SetWorkDir(%q): %v", root, err)
	}
	info := app.GetWorkDir()
	if info.Path != root || info.Effective != root {
		t.Fatalf("GetWorkDir = %+v, want path/effective %q", info, root)
	}
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		t.Errorf("work dir was not created: %v", err)
	}

	if err := app.SetWorkDir("  "); err != nil {
		t.Fatalf("reset work dir: %v", err)
	}
	info = app.GetWorkDir()
	if info.Path != "" {
		t.Errorf("reset path = %q, want empty", info.Path)
	}
	if want := defaultWorkDir(); info.Effective != want {
		t.Errorf("effective after reset = %q, want %q", info.Effective, want)
	}
}

// 旧 instances.json 没有 autoDir 字段：必须按"固定目录"读出来，不能误判成自动。
func TestInstanceStoreAutoDirDefaultsFalse(t *testing.T) {
	path := filepath.Join(t.TempDir(), "instances.json")
	if err := os.WriteFile(path, []byte(`[{"id":"a","name":"A","directory":"C:\\fixed"}]`), 0o644); err != nil {
		t.Fatal(err)
	}
	s := &instanceStore{path: path}
	s.load()
	if len(s.loaded) != 1 || s.loaded[0].AutoDir {
		t.Fatalf("legacy instance must load as fixed, got %+v", s.loaded)
	}
}

// 自动模式的目录名里不能出现路径分隔符（防止手填版本号拼出目录穿越）。
func TestAutoInstanceDirStaysInsideWorkDir(t *testing.T) {
	root := filepath.Join(t.TempDir(), "work")
	dir := autoInstanceDir(root, `..\..\escape`)
	if filepath.Dir(dir) != root {
		t.Fatalf("auto dir escaped work dir: %q (root %q)", dir, root)
	}
	if strings.ContainsAny(filepath.Base(dir), `\/:`) {
		t.Fatalf("auto dir base contains a separator: %q", filepath.Base(dir))
	}
}
