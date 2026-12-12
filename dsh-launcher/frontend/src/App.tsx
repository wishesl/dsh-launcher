import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { api, errMsg } from './api';
import { BrowserOpenURL, Environment } from '../wailsjs/runtime/runtime';
import type { CapabilityReport, ExitChoice, Instance, LauncherRelease, LayoutMode, LogEvent, LogTab, MarketOpState, RegistryInfo, ServiceState, UpdateOpState, UpdateSettings } from './types';
import { bridgeStatusOf, clamp, capsAlert, embedGateReason, maskUrlSecrets } from './util';
import { applyThemePreference, bootstrapTheme } from './theme';
import type { ThemePreference } from './theme';
import Header from './components/Header';
import Sidebar, { type ViewKey } from './components/Sidebar';
import VersionView from './components/VersionView';
import InstancesView from './components/InstancesView';
import MarketView from './components/MarketView';
import SettingsView from './components/SettingsView';
import InstanceForm from './components/InstanceForm';
import MaskPluginsDialog from './components/MaskPluginsDialog';
import ExitDialog from './components/ExitDialog';
import LogDrawer from './components/LogDrawer';
import Resizer from './components/Resizer';
import UpdateDialog from './components/UpdateDialog';

type ModalState = { mode: 'new' } | { mode: 'edit'; instance: Instance } | null;
type Toast = { msg: string; kind: 'ok' | 'error' } | null;

/** 自更新运行态的初始值（形态对齐 MarketOpState）。 */
const EMPTY_UPDATE_OP: UpdateOpState = {
  running: false,
  state: '',
  phase: '',
  percent: 0,
  bytes: 0,
  total: 0,
  error: '',
  appliedVersion: '',
};

const EMPTY_UPDATE_SETTINGS: UpdateSettings = {
  autoCheck: true,
  includePrerelease: false,
  skippedVersion: '',
  sourceRepo: '',
};

// ---- 三栏可拖拽宽度 ----
// 两条缝分别控制左栏（菜单）与右栏（运行日志）；值持久化在 settings.json
// 的 sidebarWidth / logWidth，0 表示未设置 → 用这里的默认值。
const SIDEBAR_MIN = 160;
const SIDEBAR_MAX = 320;
const SIDEBAR_DEFAULT = 204;
/** 收起态宽度，与 .sidebar.collapsed 的 64px 保持一致。 */
const SIDEBAR_COLLAPSED = 64;
const LOG_MIN = 300;
const LOG_MAX = 720;
const LOG_DEFAULT = 440;
/** 中间主内容的最小宽度：两条缝都据此反推上限，防止把主内容挤没。 */
const CONTENT_FLOOR = 360;
/** 布局固定开销：.app 左右各 14px padding + 侧栏卡压在主卡上的 10px 层叠。 */
const LAYOUT_CHROME = 38;

/** 两个地址是否同源 —— 同源时页面自己会重连，不必换 src 把整页重新加载一次。 */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export default function App() {
  const [view, setView] = useState<ViewKey>('versions'); // 首页默认打开「版本历史」
  const [instances, setInstances] = useState<Instance[]>([]);
  // Independent service reachability per instance (does the configured port
  // answer HTTP right now). Decoupled from process state — drives the header
  // "已就绪" + the open button.
  const [service, setService] = useState<Record<string, ServiceState>>({});
  const [registry, setRegistry] = useState<RegistryInfo | null>(null);
  const [registryLoading, setRegistryLoading] = useState(false);
  const [appDataPath, setAppDataPath] = useState('');
  // 启动器版本（顶栏品牌区 pill）；后端未注入版本时为 "dev"。
  const [launcherVersion, setLauncherVersion] = useState('');
  // 启动器**验证过**的 DSH 版本：只用于推荐（版本列表打标签、表单提示），不用于门控。
  const [bestFitVersion, setBestFitVersion] = useState('');
  const [logs, setLogs] = useState<Record<string, LogEvent[]>>({});
  const [activeLogId, setActiveLogId] = useState<string | null>(null);
  // Right-side run-log drawer: open state + which tab (instance logs / market).
  const [logsOpen, setLogsOpen] = useState(false);
  // Sidebar (菜单栏) 展开/收起：收起后变为仅图标小卡片。
  const [collapsed, setCollapsed] = useState(false);
  // 三栏里两条缝的宽度（可拖拽）。collapsed 时左栏固定 64px，sidebarW 不参与。
  const [sidebarW, setSidebarW] = useState(SIDEBAR_DEFAULT);
  const [logW, setLogW] = useState(LOG_DEFAULT);
  // 窗口宽度：两条缝的上限要按它反推，否则窄窗口会把主内容挤没。
  const [viewportW, setViewportW] = useState(() => window.innerWidth);
  // 内嵌 DSH 视图：整块下半区换成 DSH 网页（左右两栏都让位）。
  // 地址由后端从实例启动日志解析（带 token），进来自动加载；不需要手填。
  const [embedMode, setEmbedMode] = useState(false);
  const [embedUrl, setEmbedUrl] = useState('');
  const [embedNote, setEmbedNote] = useState('');
  // 自增计数当 iframe 的 key，用来强制重新加载（「刷新」按钮）。
  const [embedReload, setEmbedReload] = useState(0);
  // 布局：layoutPref 为用户显式选择（''=自动）；os 为最终生效布局。
  // mac 用当前布局；win/linux 把三个点移到顶栏右侧、logo 上移顶栏左侧。
  const [layoutPref, setLayoutPref] = useState<LayoutMode>('');
  const [os, setOs] = useState<'mac' | 'win'>('win');

  const detectOs = useCallback(async (): Promise<'mac' | 'win'> => {
    try {
      const env = await Environment();
      return env.platform === 'darwin' ? 'mac' : 'win';
    } catch {
      return 'win'; // 浏览器预览无 runtime，按 win 布局
    }
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      const pref = (await api.getLayout().catch(() => '')) as LayoutMode;
      if (!active) return;
      setLayoutPref(pref);
      setOs(pref === 'mac' || pref === 'win' ? pref : await detectOs());
    })();
    return () => {
      active = false;
    };
  }, [detectOs]);

  // 恢复上次拖出来的两条栏宽（0 = 从未拖过，保留默认值）。
  useEffect(() => {
    let active = true;
    (async () => {
      const w = await api.getUIWidths().catch(() => null);
      if (!active || !w) return;
      if (w.sidebar > 0) setSidebarW(w.sidebar);
      if (w.log > 0) setLogW(w.log);
    })();
    return () => {
      active = false;
    };
  }, []);

  // 启动器自身版本（顶栏品牌区的小 pill）与最佳适配的 DSH 版本。取不到就不显示，不占位。
  useEffect(() => {
    let active = true;
    api
      .getLauncherVersion()
      .then((v) => {
        if (active) setLauncherVersion(typeof v === 'string' ? v.trim() : '');
      })
      .catch(() => undefined);
    api
      .getBestFitVersion()
      .then((v) => {
        if (active) setBestFitVersion(typeof v === 'string' ? v.trim() : '');
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // 窗口尺寸变化 → 重新计算两条缝的上限（拖动时也会即时生效）。
  useEffect(() => {
    const onResize = () => setViewportW(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 自更新：读偏好 + 恢复"正在下载 / 已就位"状态（与市场任务的挂载恢复同构）。
  useEffect(() => {
    let active = true;
    api
      .getUpdateSettings()
      .then((s) => {
        if (active) setUpdateSettings(s);
      })
      .catch(() => undefined);
    api
      .updateOpRunning()
      .then((running) => {
        if (active && running) {
          setUpdateOp((o) => ({ ...o, running: true, state: 'running', phase: 'download' }));
        }
      })
      .catch(() => undefined);
    api
      .updateAppliedVersion()
      .then((v) => {
        if (active && v) setUpdateOp((o) => ({ ...o, appliedVersion: v }));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // 用户在设置里切换布局：保存偏好并立即应用（''=自动→按系统）。
  const onSetLayout = useCallback(
    async (mode: LayoutMode) => {
      await api.setLayout(mode);
      setLayoutPref(mode);
      setOs(mode === 'mac' || mode === 'win' ? mode : await detectOs());
    },
    [detectOs]
  );
  const [logsTab, setLogsTab] = useState<LogTab>('logs');
  // 兼容性探测结果（按实例缓存）：右栏「兼容性」标签 + 内嵌入口的门控都用它。
  const [capsById, setCapsById] = useState<Record<string, CapabilityReport>>({});
  // Plugin-market operation stream (hoisted so the drawer can show it too).
  const [marketLogs, setMarketLogs] = useState<string[]>([]);
  const [marketOp, setMarketOp] = useState<MarketOpState>({ running: false, kind: '', target: '' });
  // ---- 启动器自更新（点版本 pill / 设置页 / 托盘都开这个弹窗）----
  // 弹窗自带完整日志是 AGENTS.md §0.1 的唯一显式例外（见《版本升级实现方案.md》§6.3）。
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<LauncherRelease | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateSettings, setUpdateSettings] = useState<UpdateSettings>(EMPTY_UPDATE_SETTINGS);
  const [updateLogs, setUpdateLogs] = useState<string[]>([]);
  const [updateOp, setUpdateOp] = useState<UpdateOpState>(EMPTY_UPDATE_OP);
  const [modal, setModal] = useState<ModalState>(null);
  // 实例「屏蔽插件」弹窗：正在选择屏蔽名单的实例。
  const [maskFor, setMaskFor] = useState<Instance | null>(null);
  // Window ✕ pressed and the user wants to be asked (no remembered choice).
  const [exitAsk, setExitAsk] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast>(null);
  // 主题：themePref 是 DSH 的 ui-theme 权威值（实例推回来的），themePending 是刚下发
  // 但还没收到 DSH 回音的选择。启动器先乐观换肤，DSH 一回话就以它为准。
  const [themePref, setThemePref] = useState<ThemePreference>('system');
  const [themePending, setThemePending] = useState<ThemePreference | null>(null);
  // 顶栏常驻按钮要知道"现在看着是深色还是浅色"才能决定点一下切哪边。pref=system 时
  // 实际观感由系统决定，所以单独跟着 matchMedia 走（跟随系统时用户在系统里换色，
  // 这个按钮的图标要跟着翻）。
  const [systemDark, setSystemDark] = useState(
    () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches
  );

  const logsRef = useRef<Record<string, LogEvent[]>>({});
  const marketLogsRef = useRef<string[]>([]);
  const updateLogsRef = useRef<string[]>([]);
  // 内嵌视图的「粘住」目标与当前 src。DSH 重启 / 停止的瞬间实例状态会短暂离开
  // ready|running，但已经加载的 DSH 页面能自己重连 —— 不能因为这个空窗把 iframe 卸掉。
  const embedHeldId = useRef('');
  const embedUrlRef = useRef('');
  // 启动后自检只跑一次：改偏好（或 StrictMode 双挂载）不该反复打 GitHub（匿名限流 60/h）。
  const updateAutoChecked = useRef(false);
  // 主题初值只 bootstrap 一次（StrictMode 双挂载不该把已收到的实例主题按回系统）。
  const themeBooted = useRef(false);
  const toastTimer = useRef<number | undefined>(undefined);
  // "本次启动不再提示": remembered exit choice for THIS app run only —
  // deliberately not persisted, the chooser asks again on next launch.
  const exitChoiceRef = useRef<ExitChoice | null>(null);

  // Unified feedback channel: success (default) and error toasts.
  const showToast = useCallback((msg: string, kind: 'ok' | 'error' = 'ok') => {
    setToast({ msg, kind });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(
      () => setToast(null),
      kind === 'error' ? 6500 : 3000
    );
  }, []);

  // Open the right-side run-log drawer on a given tab.
  const openLogs = useCallback((tab: LogTab) => {
    setLogsTab(tab);
    setLogsOpen(true);
  }, []);

  // 双向主题同步的写方向：命令经后端广播给在线实例；实例写好 ui-theme 后会推
  // dsh:theme 回来，那时才以它为准（onTheme 里清 pending）。没有实例在线时命令只记在
  // 启动器，本机先乐观换肤 —— 实例连上后握手里带的主题会对齐。
  const onSetTheme = useCallback(
    async (next: ThemePreference) => {
      try {
        await api.setThemePreference(next);
      } catch (e) {
        showToast('切换主题失败: ' + errMsg(e), 'error');
        return;
      }
      applyThemePreference(next);
      setThemePending(next);
    },
    [showToast]
  );

  // 系统深浅色变化（只影响 pref=system 时的观感）。
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // 当前"看着是深色吗"：刚下发的选择优先（回音未到前界面已经是那一极），否则按权威值
  // （显式 dark 就是；system 时看系统）。
  const themeShown: ThemePreference = themePending ?? themePref;
  const themeDark = themeShown === 'dark' || (themeShown === 'system' && systemDark);

  // 顶栏常驻按钮：一键在亮/暗之间翻转。system 下点它 = 切到与当前观感相反的那一极
  // （仍是走同一个 onSetTheme 写路径：下发 → 实例写 ui-theme → dsh:theme 回音）。
  const onToggleTheme = useCallback(() => {
    void onSetTheme(themeDark ? 'light' : 'dark');
  }, [onSetTheme, themeDark]);

  // 重新探测一台实例的能力（本地读取，不阻塞）。取不到就保持上一次的结果，
  // 不让面板因为一次读取失败而清空。
  const loadCaps = useCallback(async (id: string) => {
    const report = await api.getCapabilities(id).catch(() => null);
    if (report && report.instanceId) {
      setCapsById((m) => ({ ...m, [report.instanceId]: report }));
    }
  }, []);

  const clearMarketLogs = useCallback(() => {
    marketLogsRef.current = [];
    setMarketLogs([]);
  }, []);

  const cancelMarket = useCallback(() => {
    api.cancelMarketOp().catch(() => undefined);
  }, []);

  // Stable callbacks for MarketView — a new identity each render would re-fire
  // its mount effect and clobber the live marketOp state.
  const showMarketLogs = useCallback(() => openLogs('market'), [openLogs]);
  const setMarketRunning = useCallback((running: boolean) => {
    setMarketOp((o) => ({ ...o, running }));
  }, []);

  // ---- 启动器自更新（版本 pill / 设置页 / 托盘 → 同一个弹窗）----

  const clearUpdateLogs = useCallback(() => {
    updateLogsRef.current = [];
    setUpdateLogs([]);
  }, []);

  // 只读检查：后端把失败原因写进 info.err（三态中性渲染），所以这里不需要错误弹窗。
  const checkUpdate = useCallback(
    async (force: boolean) => {
      setUpdateChecking(true);
      try {
        setUpdateInfo(await api.checkLauncherUpdate(force));
      } catch (e) {
        showToast('检查更新失败: ' + errMsg(e), 'error');
      } finally {
        setUpdateChecking(false);
      }
    },
    [showToast]
  );

  const openUpdate = useCallback(() => {
    setUpdateOpen(true);
    void checkUpdate(true);
  }, [checkUpdate]);

  const closeUpdate = useCallback(() => setUpdateOpen(false), []);

  const startUpdate = useCallback(async () => {
    // 每轮安装都从干净日志开始：上一次的失败原因别和新一轮混在一起。
    updateLogsRef.current = [];
    setUpdateLogs([]);
    setUpdateOp({ ...EMPTY_UPDATE_OP, running: true, state: 'running', phase: 'check' });
    try {
      await api.downloadLauncherUpdate();
      // 「已就位」的版本号由后端记着（本次运行内），这里主动捞一次 —— 否则要等重启
      // 才发现弹窗里没有「立即重启生效」按钮。
      const applied = await api.updateAppliedVersion().catch(() => '');
      setUpdateOp((o) => ({
        ...o,
        running: false,
        state: 'done',
        phase: 'apply',
        percent: 100,
        appliedVersion: applied || o.appliedVersion,
      }));
      showToast('更新已就位 —— 退出启动器后下次打开即生效');
    } catch (e) {
      // 失败/取消的正文已经在弹窗日志里（dsh:update-status），这里只收敛状态，不重复弹 toast。
      const msg = errMsg(e);
      const cancelled = msg.includes('取消');
      setUpdateOp((o) => ({
        ...o,
        running: false,
        state: cancelled ? 'cancelled' : 'failed',
        error: cancelled ? '' : msg,
      }));
    }
  }, [showToast]);

  const cancelUpdate = useCallback(() => {
    api.cancelLauncherUpdate().catch(() => undefined);
  }, []);

  const restartLauncher = useCallback(async () => {
    try {
      await api.restartLauncherNow();
    } catch (e) {
      showToast(errMsg(e), 'error');
    }
  }, [showToast]);

  const openReleasePage = useCallback(() => {
    api.openReleasePage().catch(() => undefined);
  }, []);

  const saveUpdateSettings = useCallback(
    async (next: UpdateSettings) => {
      setUpdateSettings(next);
      try {
        await api.setUpdateSettings(next);
      } catch (e) {
        showToast('保存更新设置失败: ' + errMsg(e), 'error');
      }
    },
    [showToast]
  );

  const skipUpdateVersion = useCallback(async () => {
    if (!updateInfo) return;
    await saveUpdateSettings({ ...updateSettings, skippedVersion: updateInfo.latest });
    showToast(`已跳过 v${updateInfo.latest}`);
  }, [updateInfo, updateSettings, saveUpdateSettings, showToast]);

  const refresh = useCallback(async () => {
    try {
      setInstances(await api.getInstances());
    } catch (e) {
      showToast('加载实例失败: ' + errMsg(e), 'error');
    }
  }, [showToast]);

  const refreshRegistry = useCallback(async () => {
    setRegistryLoading(true);
    try {
      const info = await api.queryRegistry();
      setRegistry(info);
    } catch (e) {
      showToast('获取最新版本失败: ' + errMsg(e), 'error');
    } finally {
      setRegistryLoading(false);
    }
  }, [showToast]);

  // 启动时的主题初值（本地缓存 → 系统偏好）。只跑一次：StrictMode 双挂载重启这个
  // effect 时，实例可能已经推过一次真实主题，重复 bootstrap 会把它按回"系统"闪一下。
  useEffect(() => {
    if (themeBooted.current) return;
    themeBooted.current = true;
    setThemePref(bootstrapTheme());
  }, []);

  // Re-read the backend's service-reachability snapshot (best-effort).
  const refreshServices = useCallback(async () => {
    try {
      const list = await api.probeServices();
      setService((prev) => {
        const next = { ...prev };
        for (const s of list) next[s.instanceId] = s;
        return next;
      });
    } catch {
      /* service probe is best-effort; the dsh:service stream fills gaps */
    }
  }, []);

  useEffect(() => {
    refresh();
    refreshRegistry();
    refreshServices();
    api.getAppDataPath().then(setAppDataPath).catch(() => undefined);
  }, [refresh, refreshRegistry, refreshServices]);

  // Wire Go -> frontend events. Return cleanup so StrictMode's double-mount
  // (and hot reloads) don't stack duplicate listeners.
  useEffect(() => {
    api.onLog((e: LogEvent) => {
      const prev = logsRef.current[e.instanceId] ?? [];
      const arr = [...prev, e];
      if (arr.length > 3000) arr.splice(0, arr.length - 3000);
      const map = { ...logsRef.current, [e.instanceId]: arr };
      logsRef.current = map;
      setLogs(map);
    });
    api.onStatus((e) => {
      setInstances((prev) =>
        prev.map((i) => {
          if (i.id !== e.instanceId) return i;
          const next: Instance = {
            ...i,
            status: e.status as Instance['status'],
            pid: e.pid,
          };
          if (e.status === 'ready' && e.webUrl) next.webUrl = e.webUrl;
          else next.webUrl = null; // stale URL once not running/ready
          return next;
        })
      );
    });
    // Independent service reachability (decoupled from process state).
    api.onService((e) => {
      setService((prev) => ({ ...prev, [e.instanceId]: e }));
    });
    api.onNotice((n) => showToast(n.msg));
    // Plugin-market operation stream (drawer shows it as the "市场任务" tab).
    api.onMarketLog((e) => {
      const arr = [...marketLogsRef.current.slice(-400), e.line];
      marketLogsRef.current = arr;
      setMarketLogs(arr);
    });
    api.onMarketStatus((e) => {
      // from/to carry the version span for plugin updates (undefined for
      // install/uninstall) — the market strip and the drawer show them.
      setMarketOp({ running: e.state === 'running', kind: e.kind, target: e.target, from: e.from, to: e.to });
    });
    api.onCloseRequest(() => {
      const remembered = exitChoiceRef.current;
      if (remembered === 'tray') {
        api.hideToTray().catch(() => undefined);
      } else if (remembered === 'quit') {
        api.quitApp().catch(() => undefined);
      } else {
        setExitAsk(true);
      }
    });
    // 主题同步：实例内的 dsh-launcher-plugin 推 ui-theme 变化 → 启动器换肤。
    // preference 由后端归一为 light|dark|system，system 交给 CSS 的
    // prefers-color-scheme 解析（见 theme.ts 与方案 §2.4）。
    api.onTheme((e) => {
      // 实例推回来的是权威值：换肤 + 更新「当前」+ 清掉等待确认的标记。
      const pref = applyThemePreference(e.preference);
      setThemePref(pref);
      setThemePending(null);
    });
    // 启动器自更新：完整日志 + 进度状态 + 托盘「检查更新」的开启通知。
    // 日志只进弹窗（AGENTS.md §0.1 的显式例外，见《版本升级实现方案.md》§6.3）。
    api.onUpdateLog((e) => {
      const arr = [...updateLogsRef.current.slice(-400), e.line];
      updateLogsRef.current = arr;
      setUpdateLogs(arr);
    });
    api.onUpdateStatus((e) => {
      setUpdateOp((o) => ({
        ...o,
        running: e.state === 'running',
        state: e.state,
        phase: e.phase,
        percent: e.percent ?? 0,
        bytes: e.bytes ?? 0,
        total: e.total ?? 0,
        error: e.error ?? '',
      }));
    });
    // 托盘「检查更新」：后端已经把窗口拉到前台，这里开弹窗并重新检查。
    api.onUpdateOpen(() => {
      setUpdateOpen(true);
      void checkUpdate(true);
    });
    // Auto-start must run only AFTER the listeners above are registered —
    // Wails events emitted before subscription are dropped.
    api.runAutoStartInstances()
      .then((ids) => {
        if (ids && ids.length > 0) {
          setActiveLogId((cur) => cur ?? ids[0]);
          openLogs('logs');
        }
      })
      .catch(() => undefined);
    return () => {
      api.offLog();
      api.offStatus();
      api.offService();
      api.offNotice();
      api.offMarketLog();
      api.offMarketStatus();
      api.offCloseRequest();
      api.offTheme();
      api.offUpdateLog();
      api.offUpdateStatus();
      api.offUpdateOpen();
    };
  }, [showToast, openLogs, checkUpdate]);

  // 启动后延迟 8 秒自检一次（可在弹窗里关掉）。只跑一次：改偏好 / StrictMode 双挂载都不该
  // 反复打 GitHub（匿名限流 60 次/小时/IP）。检查只读，绝不自动下载。
  useEffect(() => {
    if (updateAutoChecked.current) return;
    updateAutoChecked.current = true;
    const timer = window.setTimeout(() => {
      api
        .getUpdateSettings()
        .then((s) => {
          if (s.autoCheck) void checkUpdate(false);
        })
        .catch(() => undefined);
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [checkUpdate]);

  const start = async (id: string) => {
    setBusyId(id);
    try {
      await api.launchInstance(id);
      setActiveLogId(id);
      openLogs('logs');
      showToast('已发起启动，日志见右侧面板');
    } catch (e) {
      showToast(errMsg(e), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const stop = async (id: string) => {
    setBusyId(id);
    try {
      await api.stopInstance(id);
      showToast('已停止');
    } catch (e) {
      showToast(errMsg(e), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm('确定删除该实例？运行中的进程会被停止。')) return;
    try {
      const list = await api.removeInstance(id);
      setInstances(list);
      setService((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      if (activeLogId === id) setActiveLogId(null);
      showToast('已删除');
    } catch (e) {
      showToast(errMsg(e), 'error');
    }
  };

  // 拖拽排序：本地顺序立即生效，落盘走 300ms 合并。
  // 合并是给键盘 ↑/↓ 用的 —— 按住方向键会自动重复，一次一键就写一遍 instances.json；
  // 拖拽只会调用一次，合并对它没有可见影响。seq 防止「旧请求的响应覆盖新顺序」：
  // 否则连按时会先被服务端回包掰回上一版，闪一下再跳到最终顺序。
  // useCallback 稳定引用：符合 AGENTS.md 4.1（传给子组件的回调必须稳定）。
  const reorderSeq = useRef(0);
  const reorderTimer = useRef<number | null>(null);
  const reorderInstances = useCallback(
    (ids: string[]) => {
      setInstances((prev) => {
        const byId = new Map(prev.map((i) => [i.id, i]));
        const next = ids.map((id) => byId.get(id)).filter((i): i is Instance => !!i);
        return next.length === prev.length ? next : prev;
      });
      if (reorderTimer.current !== null) window.clearTimeout(reorderTimer.current);
      const seq = ++reorderSeq.current;
      reorderTimer.current = window.setTimeout(() => {
        reorderTimer.current = null;
        api
          .reorderInstances(ids)
          .then((list) => {
            // 后端只接受当前 id 集合的一个排列，被拒时返回原顺序 → 这里把 UI 掰回去。
            if (seq === reorderSeq.current) setInstances(list);
          })
          .catch((e) => showToast('保存实例顺序失败: ' + errMsg(e), 'error'));
      }, 300);
    },
    [showToast]
  );

  const install = async (id: string) => {
    setBusyId(id);
    setActiveLogId(id);
    const inst = instances.find((i) => i.id === id);
    try {
      const list = await api.installToDirectory(id);
      setInstances(list);
      showToast(inst?.source ? '初始化+构建完成（源码模式）' : '安装完成，本地副本已生成');
    } catch (e) {
      showToast('安装失败: ' + errMsg(e), 'error');
    } finally {
      setBusyId(null);
    }
  };

  // 「打开 / 复制 DSH web 地址」优先用**带 token** 的那个：外部浏览器顶层打开会 303 种 cookie，
  // 等于完成一次真实登录（也会出现在 DSH 的「设备管理」里）。不带 token 的地址在外部浏览器里
  // 只会停在 401「dsh web authentication required」—— 那是给内嵌 iframe 之外的人看的死链接。
  // 拿不到 token 地址（实例不是启动器拉起的、或启动横幅还没出）时退回展示地址。
  const webAddressFor = useCallback(async (instanceId: string, fallbackUrl: string): Promise<string> => {
    if (!instanceId) return fallbackUrl;
    const tokenUrl = await api.getEmbedURL(instanceId).catch(() => '');
    return tokenUrl || fallbackUrl;
  }, []);

  const openWeb = useCallback(
    async (instanceId: string, fallbackUrl: string) => {
      try {
        BrowserOpenURL(await webAddressFor(instanceId, fallbackUrl));
      } catch (e) {
        showToast('打开浏览器失败: ' + errMsg(e), 'error');
      }
    },
    [webAddressFor, showToast]
  );

  const copyWebUrl = useCallback(
    async (instanceId: string, fallbackUrl: string) => {
      const url = await webAddressFor(instanceId, fallbackUrl);
      try {
        await navigator.clipboard.writeText(url);
        showToast(url.includes('token=') ? '已复制带登录令牌的地址（可直接打开，勿公开分享）' : '地址已复制');
      } catch {
        showToast('复制失败: ' + url, 'error');
      }
    },
    [webAddressFor, showToast]
  );

  const hideToTray = () => {
    api.hideToTray().catch((e) => showToast('隐藏失败: ' + errMsg(e), 'error'));
  };

  // Frameless 自定义关闭按钮 → 复用与原生 ✕ 相同的关闭链路（后端
  // RequestClose → dsh:close-requested → 托盘/退出选择框）。
  const requestClose = useCallback(() => {
    api.requestClose().catch(() => undefined);
  }, []);

  const chooseExit = (action: ExitChoice, remember: boolean) => {
    if (remember) exitChoiceRef.current = action;
    setExitAsk(false);
    if (action === 'tray') {
      hideToTray();
    } else {
      api.quitApp().catch((e) => showToast('退出失败: ' + errMsg(e), 'error'));
    }
  };

  const toggleAutoStart = async (id: string, v: boolean) => {
    try {
      setInstances(await api.setAutoStart(id, v));
    } catch (e) {
      showToast('修改自动启动失败: ' + errMsg(e), 'error');
    }
  };

  // Select which instance's log the drawer shows (and open the drawer).
  const selectLog = (id: string) => {
    // 再次点击当前正在查看的实例：收起日志面板（toggle 关闭）；否则切换到该实例并打开。
    if (activeLogId === id && logsOpen) {
      setLogsOpen(false);
    } else {
      setActiveLogId(id);
      openLogs('logs');
    }
  };

  // 日志面板内部的实例标签：永远选中并打开，绝不收起（收起只由实例卡片的「查看日志」toggle 触发）。
  const showLog = (id: string) => {
    setActiveLogId(id);
    openLogs('logs');
  };

  // 右栏标题旁的实例下拉：只换实例，**不切标签** —— 它现在是"我在看哪台"的全局上下文，
  // 在「兼容性」页换实例时应该留在兼容性页（切标签由标签自己负责）。
  const pickLogInstance = useCallback((id: string) => setActiveLogId(id), []);

  const clearLog = (id: string) => {
    const map = { ...logsRef.current };
    map[id] = [];
    logsRef.current = map;
    setLogs(map);
  };

  // Service-driven "DSH 已就绪": the first instance whose configured port
  // answers HTTP right now — independent of whether the launcher manages its
  // process (an externally-started DSH on the same port still counts).
  const serviceLive = (() => {
    for (const i of instances) {
      const s = service[i.id];
      if (s && s.reachable && s.url) return { id: i.id, name: i.name, url: s.url };
    }
    return null;
  })();

  // Process-managed running instance: drives the header's "运行中…" fallback
  // and the 重启 button (restart only makes sense for a launcher-managed
  // process). Deliberately separate from serviceLive.
  const dshLive =
    instances.find((i) => i.status === 'ready') ??
    instances.find((i) => i.status === 'running' || i.status === 'starting') ??
    null;

  // 内嵌目标：只有启动器自己拉起的实例，启动日志里才有带 token 的地址。
  // dshLive 在重启 / 停止的空窗里会变成 null；内嵌态下改为「粘住上一次的实例」，
  // 这样 iframe 不会被卸载 —— 页面自己会重连（重启后 token 变了也不需要重新加载）。
  const embedHeldInstance = embedHeldId.current
    ? instances.find((i) => i.id === embedHeldId.current) ?? null
    : null;
  const embedInstance = dshLive ?? (embedMode ? embedHeldInstance : null);

  // 记住最后一次真正在跑的实例 id，供上面的粘住逻辑使用。
  useEffect(() => {
    if (dshLive) embedHeldId.current = dshLive.id;
  }, [dshLive]);
  // 退出内嵌视图就解除粘住：下次进入应按当时真正在运行的实例重新选，而不是回放旧页面。
  useEffect(() => {
    if (!embedMode) embedHeldId.current = '';
  }, [embedMode]);
  useEffect(() => {
    embedUrlRef.current = embedUrl;
  }, [embedUrl]);

  // 顶栏「插件连接状态」胶囊描述哪台实例：跟「DSH 已就绪」同一套上下文（优先探测到端口的
  // 实例，没有就退到启动器托管的那台）。两者都没有时胶囊整块不渲染。
  const bridgeTarget = serviceLive ?? dshLive;
  const bridgeId = bridgeTarget?.id ?? null;

  // 进入内嵌模式（或实例状态变化）时自动解析带 token 的地址并加载。
  // 启动日志那行可能要等一两秒才出现，所以轮询几次。
  useEffect(() => {
    if (!embedMode) {
      setEmbedUrl('');
      setEmbedNote('');
      return;
    }
    if (!embedInstance) {
      // 实例被删除 / 已经不存在：旧 iframe 没有归属了，清掉。
      setEmbedUrl('');
      setEmbedNote('实例不存在或未运行，没有可内嵌的地址。');
      return;
    }
    let active = true;
    let tries = 0;
    const load = async () => {
      const url = await api.getEmbedURL(embedInstance.id).catch(() => '');
      if (!active) return;
      if (url) {
        // 同源时通常只是 token 换了：保持 iframe 不动，DSH 页面会自己重连。
        // 只有主机 / 端口变了（比如重启后换了 --port）才需要换 src。
        const prev = embedUrlRef.current;
        if (!prev || !sameOrigin(prev, url)) setEmbedUrl(url);
        setEmbedNote('');
        return;
      }
      // 已经有页面在显示：重启空窗里保持原样，不要换回「正在解析地址」的空白页。
      if (embedUrlRef.current) return;
      if (tries++ >= 20) {
        setEmbedNote(
          embedInstance.status === 'ready' || embedInstance.status === 'running'
            ? '没能从启动日志里解析到带 token 的地址（该实例可能不是启动器拉起的）。'
            : '实例未运行，没有可内嵌的地址。'
        );
        return;
      }
      setEmbedNote('正在从实例启动日志解析 DSH 地址…');
      window.setTimeout(load, 1000);
    };
    void load();
    return () => {
      active = false;
    };
  }, [embedMode, embedInstance?.id, embedInstance?.status, embedInstance?.webUrl]);

  // Esc 退出内嵌视图
  useEffect(() => {
    if (!embedMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEmbedMode(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [embedMode]);

  // 「兼容性」面板的目标实例：优先用日志里选中的那个；没选就默认当前运行的实例 ——
  // 否则一打开面板是空的，用户得先猜要先去点哪个实例标签。
  const capsTargetId = activeLogId ?? embedInstance?.id ?? instances[0]?.id ?? null;

  // 右栏打开时若还没选实例就默认选一个（优先正在跑的）。否则下拉里显示着第一台、
  // 日志面板却是空的 —— 自相矛盾。
  useEffect(() => {
    if (!logsOpen || activeLogId || instances.length === 0) return;
    const live = instances.find(
      (i) => i.status === 'ready' || i.status === 'running' || i.status === 'starting'
    );
    setActiveLogId((live ?? instances[0]).id);
  }, [logsOpen, activeLogId, instances]);

  // 打开「兼容性」标签（或切换/重启实例）时探测一次。能力报告是插件在启动时写的，
  // 进程起来之前读不到，所以要跟着状态变化重探。
  useEffect(() => {
    if (!logsOpen || logsTab !== 'compat' || !capsTargetId) return;
    void loadCaps(capsTargetId);
  }, [logsOpen, logsTab, capsTargetId, loadCaps]);

  // 内嵌入口的门控要读目标实例的能力报告，所以它一来就探一次（不只是打开面板时）。
  useEffect(() => {
    if (!embedInstance) return;
    void loadCaps(embedInstance.id);
  }, [embedInstance?.id, embedInstance?.status, loadCaps]);

  // 内嵌门控：插件明确报告"放宽失败"时置灰并给出原因；没有结论时不拦（见 util.ts）。
  const embedCaps = embedInstance ? capsById[embedInstance.id] : undefined;
  const embedBlockedReason = embedGateReason(embedCaps);
  const activeCaps = capsTargetId ? capsById[capsTargetId] : undefined;
  const refreshCaps = useCallback(() => {
    if (capsTargetId) void loadCaps(capsTargetId);
  }, [capsTargetId, loadCaps]);

  // 「兼容性检查」要覆盖所有跑着的实例，所以不能只在打开面板时才探测。
  // 用 (id,status) 的指纹当依赖：启动中不探（报告还没写出来），状态一落定就重探。
  const liveCapsTargets = useMemo(
    () =>
      instances
        .filter((i) => i.status === 'ready' || i.status === 'running')
        .map((i) => ({ id: i.id, status: i.status })),
    [instances]
  );
  const liveCapsKey = JSON.stringify(liveCapsTargets);
  useEffect(() => {
    for (const t of liveCapsTargets) void loadCaps(t.id);
    // liveCapsKey 是 liveCapsTargets 的稳定指纹（数组本身每次渲染都是新引用）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveCapsKey, loadCaps]);

  // 顶栏胶囊要的是**现在**的握手结论，所以给当前实例单独加一个轻量轮询：插件的 hello 帧
  // 可能比实例翻 ready 晚一步（也可能桥重连后才有），只靠状态指纹那一次探测会一直停在
  // "未连接"。GetCapabilities 是纯本地读取（后端不发网络请求），5s 一次可以忽略。
  useEffect(() => {
    if (!bridgeId) return;
    void loadCaps(bridgeId);
    const timer = window.setInterval(() => void loadCaps(bridgeId), 5_000);
    return () => window.clearInterval(timer);
  }, [bridgeId, loadCaps]);

  // 按钮上的计数：哪些实例有需要处理的能力问题（判定规则见 util.ts 的 capsAlert）。
  const capsAlertIds = instances.filter((i) => capsAlert(capsById[i.id], i)).map((i) => i.id);
  const capsAlertKey = capsAlertIds.join(',');
  const openCompatCheck = useCallback(() => {
    // 有红灯就直接落到第一台出问题的实例上，省得用户还要自己去标签行里找。
    const first = capsAlertKey.split(',')[0];
    if (first) setActiveLogId(first);
    openLogs('compat');
  }, [capsAlertKey, openLogs]);

  // 顶栏胶囊的结论（判定规则与"绝不因为没报告就标红"的理由都写在 util.ts 里）。
  const bridgeStatus = bridgeTarget ? bridgeStatusOf(capsById[bridgeTarget.id], bridgeTarget) : null;
  // 点胶囊：右栏「兼容性」落到胶囊描述的那台实例。跟上面「兼容性检查」的区别是那个优先
  // 落在第一台出问题的实例，这个落在用户正在看的那台。
  const openBridgePanel = useCallback(() => {
    if (bridgeId) setActiveLogId(bridgeId);
    openLogs('compat');
  }, [bridgeId, openLogs]);

  // 稳定引用：Header 是子组件，回调不 useCallback 会每次渲染都换新引用（见 AGENTS.md）。
  const toggleEmbed = useCallback(() => setEmbedMode((v) => !v), []);

  // 「刷新」：换掉 iframe 的 key，强制整页重新加载。
  const reloadEmbed = useCallback(() => {
    const id = embedInstance?.id;
    if (!id) return;
    // 先取最新的带 token 地址：DSH 重启后 token 会变，用旧 token 刷新可能 401。
    void api
      .getEmbedURL(id)
      .catch(() => '')
      .then((url) => {
        if (url) {
          embedUrlRef.current = url;
          setEmbedUrl(url);
        }
        setEmbedReload((n) => n + 1);
      });
  }, [embedInstance?.id]);

  // Live activity badge for the header 运行日志 button.
  const logsLive =
    instances.some((i) => i.status === 'starting' || i.status === 'running') || marketOp.running;

  // Quick restart of the tracked DSH instance (stop → launch).
  const restartDsh = async () => {
    if (!dshLive) {
      showToast('当前没有运行中的 DSH 实例', 'error');
      return;
    }
    // 不再弹 confirm：用户点「重启 DSH」就是要重启，弹原生 confirm 是 wails.localhost 风格很丑。
    try {
      // 刚切进内嵌视图 / 刚启动实例时，内嵌地址的解析可能还没跑完。此时直接 stop 会让
      // GetEmbedURL 立刻变空，页面被「正在解析」占位顶掉；先把当前 token 地址固定下来，
      // iframe 才能带着旧页面跨过重启（新 token 同源时再让页面自己重连）。
      if (embedMode) {
        const url = await api.getEmbedURL(dshLive.id).catch(() => '');
        if (url) {
          embedUrlRef.current = url;
          setEmbedUrl(url);
          setEmbedNote('');
        }
      }
      await api.stopInstance(dshLive.id);
      showToast(`正在重启 ${dshLive.name}…`);
      setActiveLogId(dshLive.id);
      openLogs('logs');
      await api.launchInstance(dshLive.id);
    } catch (e) {
      showToast('重启失败: ' + errMsg(e), 'error');
    }
  };

  // ---- 三栏宽度的最终生效值 ----
  // 左栏收起时只占 64px，且不响应拖拽；层叠的 10px 要从它实际占宽里扣掉。
  const sidebarEffective = collapsed ? SIDEBAR_COLLAPSED : sidebarW;
  const logEffective = logsOpen ? logW : 0;
  // 上限按"窗口宽 - 固定开销 - 中间保底 - 另一栏"反推，再夹到各自的界内。
  const sidebarMax = clamp(
    viewportW - LAYOUT_CHROME - CONTENT_FLOOR - logEffective,
    SIDEBAR_MIN,
    SIDEBAR_MAX
  );
  const logMax = clamp(
    viewportW - LAYOUT_CHROME - CONTENT_FLOOR - (sidebarEffective - 10),
    LOG_MIN,
    LOG_MAX
  );
  // 真正渲染出去的宽度：窄窗口下即使 settings 里存着更宽的值也要收住。
  const sidebarShown = clamp(sidebarW, SIDEBAR_MIN, sidebarMax);
  const logShown = clamp(logW, LOG_MIN, logMax);

  // 松手/键盘调整结束时才落盘（拖动过程中不写 settings.json）。
  const persistWidths = useCallback((sidebar: number, log: number) => {
    void api.setUIWidths({ sidebar: Math.round(sidebar), log: Math.round(log) }).catch(() => {
      /* 栏宽只是界面偏好，写盘失败无需打扰用户 */
    });
  }, []);

  // 自更新：pill 的红点语义 = 有新版本，或本次运行已经装好待生效。
  const updateAvailable = !!updateInfo?.hasUpdate || !!updateOp.appliedVersion;
  // 「立即重启生效」的代价提示要用真实实例数。
  const runningInstances = instances.filter(
    (i) => i.status === 'starting' || i.status === 'running' || i.status === 'ready'
  ).length;

  return (
    <div className={`app ${os === 'mac' ? 'os-mac' : 'os-win'}`}>
      <Header
        registry={registry}
        registryLoading={registryLoading}
        launcherVersion={launcherVersion}
        serviceLive={serviceLive}
        dshLive={dshLive}
        bridgeStatus={bridgeStatus}
        onOpenBridge={openBridgePanel}
        onRestartDsh={restartDsh}
        onOpenWeb={openWeb}
        logsOpen={logsOpen}
        logsLive={logsLive}
        onToggleLogs={() => setLogsOpen((o) => !o)}
        embedMode={embedMode}
        embedReady={!!embedUrl}
        embedTitle={embedUrl ? maskUrlSecrets(embedUrl) : ''}
        embedBlockedReason={embedBlockedReason}
        onToggleEmbed={toggleEmbed}
        onRefreshEmbed={reloadEmbed}
        onCloseRequest={requestClose}
        collapsed={collapsed}
        onToggleCollapse={() => setCollapsed((v) => !v)}
        updateAvailable={updateAvailable}
        onOpenUpdate={openUpdate}
        themePreference={themeShown}
        themeDark={themeDark}
        themePending={themePending}
        onToggleTheme={onToggleTheme}
      />

      <div
        className="app-body"
        style={
          {
            // 分隔条的定位靠这两个变量（见 style.css 的 .resizer-*）
            '--sidebar-w': `${sidebarEffective}px`,
            '--drawer-w': `${logEffective}px`,
          } as CSSProperties
        }
      >
        {!embedMode && (
          <>
            <Sidebar
              view={view}
              onNavigate={setView}
              collapsed={collapsed}
              width={collapsed ? undefined : sidebarShown}
              instances={instances}
              onAddInstance={() => setModal({ mode: 'new' })}
            />
            <Resizer
              side="left"
              width={sidebarShown}
              min={SIDEBAR_MIN}
              max={sidebarMax}
              disabled={collapsed}
              onDrag={setSidebarW}
              onCommit={(w) => persistWidths(w, logShown)}
              onReset={() => {
                setSidebarW(SIDEBAR_DEFAULT);
                persistWidths(SIDEBAR_DEFAULT, logShown);
              }}
              label="调整菜单宽度"
            />
          </>
        )}
        <div className="app-main">
        {embedMode ? (
          <div className="embed-host">
            {/* 工具条已移除：刷新 / 退出 挪到顶栏，这里只留页面本身 */}
            {embedUrl ? (
              <iframe
                key={`${embedUrl}#${embedReload}`}
                className="embed-frame"
                src={embedUrl}
                title="DSH 界面"
              />
            ) : (
              <div className="embed-empty">
                <p className="embed-note">{embedNote || '正在准备内嵌视图…'}</p>
              </div>
            )}
          </div>
        ) : (
          <>
        <div className="app-content">
          {view === 'versions' && (
            <VersionView
              registry={registry}
              registryLoading={registryLoading}
              bestFit={bestFitVersion}
              onRefreshRegistry={refreshRegistry}
            />
          )}
          {view === 'instances' && (
            <InstancesView
              instances={instances}
              service={service}
              registry={registry}
              registryLoading={registryLoading}
              busyId={busyId}
              activeLogId={activeLogId}
              logsOpen={logsOpen}
              logs={logs}
              onAdd={() => setModal({ mode: 'new' })}
              onStart={start}
              onStop={stop}
              onInstall={install}
              onMask={setMaskFor}
              onOpen={openWeb}
              onCopyUrl={copyWebUrl}
              onEdit={(inst) => setModal({ mode: 'edit', instance: inst })}
              onDelete={remove}
              onSelectLog={selectLog}
              onToggleAutoStart={toggleAutoStart}
              onReorder={reorderInstances}
              capsAlertCount={capsAlertIds.length}
              onOpenCompat={openCompatCheck}
            />
          )}
          {view === 'market' && (
            <MarketView
              instances={instances}
              showToast={showToast}
              marketOp={marketOp}
              onClearMarketLogs={clearMarketLogs}
              onCancelMarket={cancelMarket}
              onShowMarketLogs={showMarketLogs}
              onMarketRunning={setMarketRunning}
            />
          )}
          {view === 'settings' && (
            <SettingsView
              showToast={showToast}
              appDataPath={appDataPath}
              layout={layoutPref}
              onSetLayout={onSetLayout}
              launcherVersion={launcherVersion}
              onOpenUpdate={openUpdate}
              themePreference={themePref}
              themePending={themePending}
              onSetTheme={onSetTheme}
            />
          )}
        </div>

        {/* Right-side run-log pane: in-flow third column (sidebar | content | logs) */}
        <Resizer
          side="right"
          width={logShown}
          min={LOG_MIN}
          max={logMax}
          disabled={!logsOpen}
          onDrag={setLogW}
          onCommit={(w) => persistWidths(sidebarShown, w)}
          onReset={() => {
            setLogW(LOG_DEFAULT);
            persistWidths(sidebarShown, LOG_DEFAULT);
          }}
          label="调整运行日志面板宽度"
        />
        <LogDrawer
          open={logsOpen}
          onClose={() => setLogsOpen(false)}
          width={logShown}
          instances={instances}
          logs={logs}
          activeLogId={activeLogId}
          onSelect={pickLogInstance}
          onClear={clearLog}
          tab={logsTab}
          onTabChange={setLogsTab}
          marketLogs={marketLogs}
          marketOp={marketOp}
          onClearMarketLogs={clearMarketLogs}
          onCancelMarket={cancelMarket}
          caps={activeCaps}
          onRefreshCaps={refreshCaps}
        />
          </>
        )}
      </div>
      </div>

      {modal && (
        <InstanceForm
          registry={registry}
          bestFit={bestFitVersion}
          editing={modal.mode === 'edit' ? modal.instance : null}
          onClose={() => setModal(null)}
          onSaved={(list, note) => {
            setInstances(list);
            if (note) showToast(note);
          }}
        />
      )}

      {maskFor && (
        <MaskPluginsDialog
          instance={maskFor}
          showToast={showToast}
          onClose={() => setMaskFor(null)}
        />
      )}

      {exitAsk && <ExitDialog onClose={() => setExitAsk(false)} onChoose={chooseExit} />}

      <UpdateDialog
        open={updateOpen}
        info={updateInfo}
        checking={updateChecking}
        op={updateOp}
        logs={updateLogs}
        settings={updateSettings}
        runningInstances={runningInstances}
        onClose={closeUpdate}
        onCheck={() => void checkUpdate(true)}
        onStart={() => void startUpdate()}
        onCancel={cancelUpdate}
        onRestart={() => void restartLauncher()}
        onOpenRelease={openReleasePage}
        onSkip={() => void skipUpdateVersion()}
        onClearLogs={clearUpdateLogs}
        onSettings={(s) => void saveUpdateSettings(s)}
      />

      {toast && (
        <div className={`toast ${toast.kind === 'error' ? 'toast-error' : ''}`}>{toast.msg}</div>
      )}
    </div>
  );
}
