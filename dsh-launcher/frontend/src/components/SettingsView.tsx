import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errMsg } from '../api';
import type { ThemePreference } from '../theme';
import type {
  EnvReport,
  LayoutMode,
  MarketSettings,
  NotifySettings,
  ToolStatus,
  WorkDirInfo,
} from '../types';
import Switch from './Switch';

interface Props {
  showToast: (msg: string, kind?: 'ok' | 'error') => void;
  appDataPath: string;
  layout: LayoutMode;
  onSetLayout: (mode: LayoutMode) => Promise<void>;
  /** 启动器自身版本（顶栏 pill 同源）；显示在「关于与更新」里。 */
  launcherVersion: string;
  /** 打开「DSH Launcher 更新」弹窗（mac 布局 / 内嵌视图下 pill 不可见，这里是稳定入口）。 */
  onOpenUpdate: () => void;
  /** DSH 的 ui-theme 权威值（实例推回来的）。 */
  themePreference: ThemePreference;
  /** 刚下发、还没收到 DSH 回音的选择；null = 已一致。 */
  themePending: ThemePreference | null;
  /** 把选择写进 DSH 的 ui-theme（双向同步的写方向）。 */
  onSetTheme: (preference: ThemePreference) => Promise<void>;
}

function ToolRow({ tool, checking }: { tool: ToolStatus | undefined; checking: boolean }) {
  return (
    <div className="env-row">
      <div className="env-main">
        <div className="env-name">{tool?.name ?? '—'}</div>
        <div className="env-desc">
          {tool?.name === 'npm'
            ? 'Node.js 包管理器（DSH 运行 / 安装 pnpm 的基础）'
            : '高性能包管理器，「安装到目录」与插件安装使用它'}
        </div>
      </div>
      {checking ? (
        <span className="env-missing">检测中…</span>
      ) : tool?.found ? (
        <span className="env-ver" title={`${tool.name} 版本`}>v{tool.version}</span>
      ) : (
        <span className="env-missing">未检测到</span>
      )}
    </div>
  );
}

export default function SettingsView({
  showToast,
  appDataPath,
  layout,
  onSetLayout,
  launcherVersion,
  onOpenUpdate,
  themePreference,
  themePending,
  onSetTheme,
}: Props) {
  const [env, setEnv] = useState<EnvReport | null>(null);
  const [checking, setChecking] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const outRef = useRef<HTMLPreElement>(null);
  const [market, setMarket] = useState<MarketSettings | null>(null);
  const [marketUrl, setMarketUrl] = useState('');
  const [savingMarket, setSavingMarket] = useState(false);
  const [proxy, setProxy] = useState('');
  const [savingProxy, setSavingProxy] = useState(false);
  // 工作目录：新建实例时「启动目录」留空的根（实际目录 = 工作目录 / 版本号）。
  const [workDir, setWorkDir] = useState<WorkDirInfo | null>(null);
  const [workDirInput, setWorkDirInput] = useState('');
  const [savingWorkDir, setSavingWorkDir] = useState(false);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(layout);
  const [savingLayout, setSavingLayout] = useState(false);
  const [savingTheme, setSavingTheme] = useState(false);
  // null = 还没读到（开关按"默认开启"渲染但禁用，避免读到之前误点）。
  const [notify, setNotify] = useState<NotifySettings | null>(null);
  const [savingNotify, setSavingNotify] = useState(false);

  // Sync local selection when the app-wide preference changes (e.g. after save).
  useEffect(() => {
    setLayoutMode(layout);
  }, [layout]);

  useEffect(() => {
    api.getNotifySettings().then((n) => setNotify(n)).catch(() => undefined);
  }, []);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      setEnv(await api.checkEnvironment());
    } catch (e) {
      showToast('环境检查失败: ' + errMsg(e), 'error');
    } finally {
      setChecking(false);
    }
  }, [showToast]);

  useEffect(() => {
    check();
  }, [check]);

  useEffect(() => {
    api.getMarketSettings().then((m) => {
      setMarket(m);
      setMarketUrl(m.registryUrl);
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    api.getProxy().then((p) => setProxy(p.proxy)).catch(() => undefined);
  }, []);

  useEffect(() => {
    api
      .getWorkDir()
      .then((w) => {
        setWorkDir(w);
        setWorkDirInput(w.path);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    api.onEnvLog((e) => setLines((prev) => [...prev.slice(-400), e.line]));
    return () => api.offEnvLog();
  }, []);

  useEffect(() => {
    const el = outRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const installPnpm = async () => {
    if (installing) return;
    setInstalling(true);
    setLines([]);
    try {
      await api.installPnpm();
      showToast('pnpm 安装完成');
    } catch (e) {
      showToast('pnpm 安装失败，详见输出: ' + errMsg(e), 'error');
    } finally {
      setInstalling(false);
      check();
    }
  };

  const saveMarket = async () => {
    setSavingMarket(true);
    try {
      await api.setMarketRegistryURL(marketUrl.trim());
      showToast('市场设置已保存');
    } catch (e) {
      showToast('保存失败: ' + errMsg(e), 'error');
    } finally {
      setSavingMarket(false);
    }
  };

  const saveProxy = async () => {
    setSavingProxy(true);
    try {
      await api.setProxy(proxy.trim());
      showToast('代理设置已保存');
    } catch (e) {
      showToast('保存失败: ' + errMsg(e), 'error');
    } finally {
      setSavingProxy(false);
    }
  };

  const pickWorkDir = async () => {
    try {
      const dir = await api.selectDirectory();
      if (dir) setWorkDirInput(dir);
    } catch (e) {
      showToast('选择目录失败: ' + errMsg(e), 'error');
    }
  };

  const saveWorkDir = async () => {
    setSavingWorkDir(true);
    try {
      await api.setWorkDir(workDirInput.trim());
      const w = await api.getWorkDir();
      setWorkDir(w);
      setWorkDirInput(w.path);
      showToast('工作目录已保存');
    } catch (e) {
      showToast('保存失败: ' + errMsg(e), 'error');
    } finally {
      setSavingWorkDir(false);
    }
  };

  const saveLayout = async () => {
    setSavingLayout(true);
    try {
      await onSetLayout(layoutMode);
      showToast('布局设置已保存');
    } catch (e) {
      showToast('保存失败: ' + errMsg(e), 'error');
    } finally {
      setSavingLayout(false);
    }
  };

  const layoutLabel = (m: LayoutMode) =>
    m === 'mac' ? 'Mac 布局' : m === 'win' ? 'Windows / Linux 布局' : '自动（按系统）';

  const themeLabel = (p: ThemePreference) =>
    p === 'light' ? '浅色' : p === 'dark' ? '深色' : '跟随系统';

  // 立即生效，没有「保存」按钮：一次选择 = 一次下发（后端广播，实例写 ui-theme）。
  const applyTheme = async (next: ThemePreference) => {
    setSavingTheme(true);
    try {
      await onSetTheme(next);
    } catch (e) {
      showToast('切换主题失败: ' + errMsg(e), 'error');
    } finally {
      setSavingTheme(false);
    }
  };

  // 通知开关：乐观更新 + 失败回滚（后端只是写 settings.json，失败基本只有绑定层异常）。
  const applyNotify = async (next: NotifySettings) => {
    const prev = notify;
    setNotify(next);
    setSavingNotify(true);
    try {
      await api.setNotifySettings(next);
    } catch (e) {
      setNotify(prev);
      showToast('保存通知设置失败: ' + errMsg(e), 'error');
    } finally {
      setSavingNotify(false);
    }
  };

  return (
    <div className="settings-view">
      <div className="settings-section">
        <h3>前置环境</h3>
        <p className="desc">npm / pnpm 是 DSH 安装与插件管理的基础。缺失时可用下方按钮一键安装 pnpm。</p>
        <div className="env-list">
          <ToolRow tool={env?.npm} checking={checking} />
          <ToolRow tool={env?.pnpm} checking={checking} />
        </div>
        <div className="row">
          <button className="btn btn-ghost" onClick={check} disabled={checking || installing}>
            {checking ? '检查中…' : '一键检查版本'}
          </button>
          <button
            className="btn btn-accent"
            onClick={installPnpm}
            disabled={installing || checking}
            title="执行 npm install -g pnpm（已安装则升级）"
          >
            {installing ? '安装中…' : env?.pnpm.found && !checking ? '重装/升级 pnpm' : '安装 pnpm'}
          </button>
        </div>
        {(installing || lines.length > 0) && (
          <pre className="env-output" ref={outRef}>
            {lines.join('\n')}
          </pre>
        )}
      </div>

      <div className="settings-section">
        <h3>网络代理</h3>
        <p className="desc">
          安装到目录、插件安装、pnpm 安装等下载超时或网络受限时，可填写 HTTP/HTTPS/SOCKS 代理地址（如
          http://127.0.0.1:20171）。留空则走直连。
        </p>
        <div className="row">
          <input
            type="text"
            value={proxy}
            onChange={(e) => setProxy(e.target.value)}
            placeholder="http://127.0.0.1:20171"
          />
          <button className="btn btn-accent" onClick={saveProxy} disabled={savingProxy}>
            {savingProxy ? '保存中…' : '保存'}
          </button>
        </div>
        {proxy.trim() && (
          <p className="desc">
            当前代理：<b className="mono">{proxy.trim()}</b>（将对新启动的安装/下载任务生效）
          </p>
        )}
      </div>

      <div className="settings-section">
        <h3>插件市场</h3>
        <p className="desc">
          插件目录源默认官方 awesome-dsh-plugin.com。网络受限时可填镜像地址，留空恢复官方。
        </p>
        <div className="row">
          <input
            type="text"
            value={marketUrl}
            onChange={(e) => setMarketUrl(e.target.value)}
            placeholder="https://your-mirror.example/plugins.json"
          />
          <button className="btn btn-accent" onClick={saveMarket} disabled={savingMarket}>
            {savingMarket ? '保存中…' : '保存'}
          </button>
        </div>
        <p className="desc">安装目标 profile：<b className="mono">{market?.profile || 'web'}</b>（所有实例共用）</p>
      </div>

      <div className="settings-section">
        <h3>工作目录</h3>
        <p className="desc">
          新建实例时「启动目录」分两种：选「自动创建」会在工作目录下按版本号建子目录
          （表单里只读展示最终路径、不可修改）；选「手动指定」则自己选固定目录（旧模式）。
          默认工作目录是用户主目录下的 <code className="mono">dsh_versions</code>，因此自动模式会得到{' '}
          <code className="mono">dsh_versions/0.3.0-rc.1</code> 这样的目录。
          明确填了启动目录的旧实例不受影响；改这里不会搬移已创建的实例，
          自动实例在下次保存时会按当前工作目录重算目录（旧目录保留）。
        </p>
        <div className="row">
          <input
            type="text"
            value={workDirInput}
            onChange={(e) => setWorkDirInput(e.target.value)}
            placeholder={`留空使用默认：${workDir?.effective || '用户主目录/dsh_versions'}`}
          />
          <button className="btn btn-ghost" onClick={pickWorkDir} disabled={savingWorkDir}>
            浏览…
          </button>
          <button className="btn btn-accent" onClick={saveWorkDir} disabled={savingWorkDir}>
            {savingWorkDir ? '保存中…' : '保存'}
          </button>
        </div>
        <p className="desc">
          当前生效：<b className="mono">{workDir?.effective || '—'}</b>
          {workDir && !workDir.path ? '（默认）' : ''}
        </p>
      </div>

      <div className="settings-section">
        <h3>界面布局</h3>
        <p className="desc">
          选择顶栏 / 菜单的布局风格。默认「自动」按当前系统：macOS 用 Mac 布局，Windows / Linux 用经典布局。
        </p>
        <div className="row">
          <select
            className="layout-select"
            value={layoutMode}
            onChange={(e) => setLayoutMode(e.target.value as LayoutMode)}
            title="界面布局风格"
          >
            <option value="">自动（按系统）</option>
            <option value="mac">Mac 布局</option>
            <option value="win">Windows / Linux 布局</option>
          </select>
          <button className="btn btn-accent" onClick={saveLayout} disabled={savingLayout}>
            {savingLayout ? '保存中…' : '保存'}
          </button>
        </div>
        <p className="desc">当前：<b className="mono">{layoutLabel(layoutMode)}</b>（保存后立即生效）</p>
      </div>

      <div className="settings-section">
        <h3>主题</h3>
        <p className="desc">
          改的是 DSH 的 <b className="mono">ui-theme</b>（存在共享 profile，所有实例一致）。
          实例在线时立即生效，打开着的 DSH 页面也会跟着换；没有实例连上时只记在启动器里，
          等实例连上后自动同步。启动器界面本身也跟随这个值。
        </p>
        <div className="row">
          <select
            className="layout-select"
            value={themePreference}
            onChange={(e) => applyTheme(e.target.value as ThemePreference)}
            disabled={savingTheme}
            title="DSH 与启动器的深浅色"
          >
            <option value="system">跟随系统</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </div>
        <p className="desc">
          当前：<b className="mono">{themeLabel(themePreference)}</b>
          {themePending ? `（已下发「${themeLabel(themePending)}」，等待实例确认…）` : null}
        </p>
      </div>

      <div className="settings-section">
        <h3>通知</h3>
        <p className="desc">
          会话里 AI 回答完成、或用提问工具等你回答时，弹一条系统通知：标题是会话标题，正文是最终回复的
          前 50 字（提问时为「我有一些问题」）。Windows 走系统 Toast，macOS / Linux 走各自的通知后端。
        </p>
        <div className="row notify-row">
          <span>回答完成后通知我</span>
          <Switch
            checked={notify?.turnComplete ?? true}
            disabled={notify === null || savingNotify}
            onChange={(v) => applyNotify({ turnComplete: v, question: notify?.question ?? true })}
            title="AI 回答正常结束时弹系统通知"
          />
        </div>
        <div className="row notify-row">
          <span>AI 提问时通知我</span>
          <Switch
            checked={notify?.question ?? true}
            disabled={notify === null || savingNotify}
            onChange={(v) => applyNotify({ turnComplete: notify?.turnComplete ?? true, question: v })}
            title="AI 用提问工具等你回答时弹系统通知"
          />
        </div>
        <p className="desc">
          通知由实例里的内置插件推送：插件需为内置 <b className="mono">v0.2.14+</b> 且该实例重启过 DSH
          一次（旧副本不推帧，属已知良性原因；在实例卡片上「安装·重装」即可升级）。
        </p>
      </div>

      <div className="settings-section">
        <h3>关于与更新</h3>
        <p className="desc">
          当前启动器版本：
          <b className="mono">
            {launcherVersion
              ? /^\d/.test(launcherVersion)
                ? `v${launcherVersion}`
                : launcherVersion
              : '未知'}
          </b>
          。更新从 GitHub Releases 获取，下载后会就地替换启动器（退出后下次打开生效）。
        </p>
        <div className="row">
          <button className="btn btn-accent" onClick={onOpenUpdate}>
            检查更新
          </button>
        </div>
        <p className="desc">
          顶栏左上角的版本号也可以直接点开同一个弹窗（Mac 布局与内嵌 DSH 视图下没有这个 pill，
          用这里的按钮；系统托盘菜单里也有「检查更新」）。
        </p>
      </div>

      <div className="settings-section">
        <h3>应用</h3>
        <p className="desc">配置文件与实例数据存放位置：</p>
        <div className="appdata-line">{appDataPath}</div>
      </div>
    </div>
  );
}
