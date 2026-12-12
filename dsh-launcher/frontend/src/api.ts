import {
  AddFavorite,
  ApproveBuilds,
  CancelLauncherUpdate,
  CancelMarketOp,
  CheckEnvironment,
  CheckLauncherUpdate,
  CheckPluginUpdates,
  DetectLocalVersion,
  DirectoryExists,
  DownloadLauncherUpdate,
  FetchMarketCatalog,
  GenerateShareCode,
  GetAppDataPath,
  GetBestFitVersion,
  GetEmbedURL,
  GetCapabilities,
  GetInstanceMasks,
  GetInstances,
  GetLauncherVersion,
  GetLayout,
  GetUIWidths,
  GetWorkDir,
  GetMarketSettings,
  GetNotifySettings,
  GetProxySettings,
  GetUpdateSettings,
  HideToTray,
  ImportShareCode,
  InstallPnpm,
  InstallPlugin,
  InstallFavorite,
  InstallSelfRestartPlugin,
  InstallToDirectory,
  LaunchInstance,
  ListFavorites,
  ListInstalledPlugins,
  ListLocalAddresses,
  MarketOpRunning,
  OpenReleasePage,
  ParseShareCode,
  ProbeServices,
  QueryRegistry,
  QuitApp,
  RemoveFavorite,
  RemoveInstance,
  ReorderInstances,
  RequestClose,
  RestartLauncherNow,
  RunAutoStartInstances,
  SaveInstance,
  SelectDirectory,
  SelfRestartPluginInstalled,
  SetAutoStart,
  SetInstanceMasks,
  SetLayout,
  SetMarketRegistryURL,
  SetNotifySettings,
  SetProxy,
  SetThemePreference,
  SetUpdateSettings,
  SetUIWidths,
  SetWorkDir,
  StopInstance,
  TogglePlugin,
  UninstallPlugin,
  UninstallSelfRestartPlugin,
  UpdateAppliedVersion,
  UpdateOpRunning,
  UpdatePlugin,
} from '../wailsjs/go/main/App';
import { EventsOff, EventsOn } from '../wailsjs/runtime/runtime';
import type { ThemePreference } from './theme';
import type {
  CapabilityReport,
  EnvLogEvent,
  EnvReport,
  FavoriteDraft,
  FavoritePlugin,
  Instance,
  InstalledPlugin,
  LauncherRelease,
  LogEvent,
  LayoutMode,
  LocalAddress,
  MarketCatalog,
  MarketLogEvent,
  MarketOpResult,
  MarketSettings,
  MarketStatusEvent,
  NoticeEvent,
  NotifySettings,
  ProxySettings,
  RegistryInfo,
  ServiceState,
  ShareImportResult,
  StatusEvent,
  ThemeEvent,
  UIWidths,
  UpdateCheckResult,
  UpdateSettings,
  UpdateStatusEvent,
  WorkDirInfo,
} from './types';

// Typed wrappers around the Wails-generated bindings, plus event wiring.
// The generated bindings type the models as classes (with helper methods);
// we cast to our plain-interface types since the runtime just JSON-serializes.
export const api = {
  getInstances: (): Promise<Instance[]> => GetInstances(),
  getInstanceMasks: (id: string): Promise<string[]> => GetInstanceMasks(id),
  setInstanceMasks: (id: string, names: string[]): Promise<string[]> =>
    SetInstanceMasks(id, names),
  saveInstance: (i: Instance): Promise<Instance[]> => SaveInstance(i as any),
  removeInstance: (id: string): Promise<Instance[]> => RemoveInstance(id),
  // 拖拽排序：把新顺序落盘。后端只接受当前 id 集合的一个排列，否则原样返回。
  reorderInstances: (ids: string[]): Promise<Instance[]> => ReorderInstances(ids),
  launchInstance: (id: string): Promise<void> => LaunchInstance(id),
  stopInstance: (id: string): Promise<void> => StopInstance(id),
  installToDirectory: (id: string): Promise<Instance[]> => InstallToDirectory(id),
  setAutoStart: (id: string, enabled: boolean): Promise<Instance[]> => SetAutoStart(id, enabled),
  selectDirectory: (): Promise<string> => SelectDirectory(),
  detectLocalVersion: (dir: string): Promise<string> => DetectLocalVersion(dir),
  directoryExists: (dir: string): Promise<boolean> => DirectoryExists(dir),
  listLocalAddresses: (): Promise<LocalAddress[]> => ListLocalAddresses(),
  probeServices: (): Promise<ServiceState[]> => ProbeServices(),
  queryRegistry: (): Promise<RegistryInfo> => QueryRegistry(),
  runAutoStartInstances: (): Promise<string[]> => RunAutoStartInstances(),
  getAppDataPath: (): Promise<string> => GetAppDataPath(),

  // window close / tray
  hideToTray: (): Promise<void> => HideToTray(),
  quitApp: (): Promise<void> => QuitApp(),
  requestClose: (): Promise<void> => RequestClose(),

  // prerequisite environment (Settings)
  checkEnvironment: (): Promise<EnvReport> => CheckEnvironment(),
  installPnpm: (): Promise<void> => InstallPnpm(),

  // network proxy (Settings)
  getProxy: (): Promise<ProxySettings> => GetProxySettings(),
  setProxy: (url: string): Promise<void> => SetProxy(url),

  // plugin market
  fetchMarketCatalog: (force: boolean): Promise<MarketCatalog> => FetchMarketCatalog(force),
  installPlugin: (instanceId: string, entryUrl: string): Promise<MarketOpResult> =>
    InstallPlugin(instanceId, entryUrl),
  uninstallPlugin: (instanceId: string, name: string): Promise<MarketOpResult> =>
    UninstallPlugin(instanceId, name),
  // 内置桥接插件 dsh-launcher-plugin（主题同步 / dsh-restart / 内嵌支持）；
  // 函数名沿用历史的 SelfRestart 前缀，避免动 Wails 绑定名。
  selfRestartPluginInstalled: (): Promise<boolean> => SelfRestartPluginInstalled(),
  installSelfRestartPlugin: (instanceId: string): Promise<MarketOpResult> =>
    InstallSelfRestartPlugin(instanceId),
  uninstallSelfRestartPlugin: (instanceId: string): Promise<MarketOpResult> =>
    UninstallSelfRestartPlugin(instanceId),
  cancelMarketOp: (): Promise<boolean> => CancelMarketOp(),
  marketOpRunning: (): Promise<boolean> => MarketOpRunning(),
  listInstalledPlugins: (): Promise<InstalledPlugin[]> => ListInstalledPlugins(),
  togglePlugin: (name: string, enabled: boolean): Promise<void> => TogglePlugin(name, enabled),
  approveBuilds: (names: string[]): Promise<void> => ApproveBuilds(names),
  // 插件更新：检查（force 绕过 5 分钟缓存）+ 单个更新（allowRisky 需前端二次确认）
  checkPluginUpdates: (force: boolean): Promise<UpdateCheckResult> => CheckPluginUpdates(force),
  updatePlugin: (instanceId: string, name: string, allowRisky: boolean): Promise<MarketOpResult> =>
    UpdatePlugin(instanceId, name, allowRisky),
  getMarketSettings: (): Promise<MarketSettings> => GetMarketSettings(),
  setMarketRegistryURL: (url: string): Promise<void> => SetMarketRegistryURL(url),

  // UI layout (Settings)
  getLayout: (): Promise<LayoutMode> => GetLayout() as any,
  setLayout: (mode: LayoutMode): Promise<void> => SetLayout(mode),
  // 三栏可拖拽宽度（落盘在 settings.json，松手时才写）
  getUIWidths: (): Promise<UIWidths> => GetUIWidths() as any,
  setUIWidths: (w: UIWidths): Promise<void> => SetUIWidths(w as any),
  // 工作目录：新建实例时「启动目录」留空的根（实际工作目录 = <工作目录>/<版本号>）。
  getWorkDir: (): Promise<WorkDirInfo> => GetWorkDir() as any,
  setWorkDir: (dir: string): Promise<void> => SetWorkDir(dir),
  // 内嵌 DSH 视图用：带 token 的地址（后端从实例启动日志解析，每次启动都不同）
  getEmbedURL: (instanceId: string): Promise<string> => GetEmbedURL(instanceId),

  // 启动器自身版本（顶栏品牌区的版本 pill）；发版用 -ldflags 注入，未注入时为 "dev"
  getLauncherVersion: (): Promise<string> => GetLauncherVersion(),

  // 启动器**验证过**的 DSH 版本（只用于推荐：打标签 / 表单提示。能不能用始终由能力探测决定）
  getBestFitVersion: (): Promise<string> => GetBestFitVersion(),

  // ---- 启动器自更新（GitHub Releases；见 update.go 与《版本升级实现方案.md》）----
  // 只读检查：**永不 reject** —— 失败写在 LauncherRelease.err 里，前端按三态中性渲染。
  checkLauncherUpdate: (force: boolean): Promise<LauncherRelease> =>
    CheckLauncherUpdate(force) as any,
  // 下载 → sha256 校验 → 就地替换运行中的 exe；完成后是"已就位，下次启动生效"。
  downloadLauncherUpdate: (): Promise<void> => DownloadLauncherUpdate(),
  cancelLauncherUpdate: (): Promise<boolean> => CancelLauncherUpdate(),
  // 「立即重启生效」：新进程等旧进程退出后接管（会停掉托管的 DSH 实例，前端负责二次确认）。
  restartLauncherNow: (): Promise<void> => RestartLauncherNow(),
  openReleasePage: (): Promise<void> => OpenReleasePage(),
  updateOpRunning: (): Promise<boolean> => UpdateOpRunning(),
  updateAppliedVersion: (): Promise<string> => UpdateAppliedVersion(),
  getUpdateSettings: (): Promise<UpdateSettings> => GetUpdateSettings() as any,
  setUpdateSettings: (s: UpdateSettings): Promise<void> => SetUpdateSettings(s as any),

  // 会话通知（设置 → 通知）：开关决定"插件推来的通知帧要不要弹系统通知"，改完立即生效。
  getNotifySettings: (): Promise<NotifySettings> => GetNotifySettings() as any,
  setNotifySettings: (s: NotifySettings): Promise<void> => SetNotifySettings(s as any),

  // 兼容性探测：这台实例上各项能力"到底能不能用"（本地读取，不发网络请求）
  getCapabilities: (instanceId: string): Promise<CapabilityReport> => GetCapabilities(instanceId),

  // 双向主题同步的**写方向**：把启动器里的选择写进 DSH 的 ui-theme。
  // resolve 只代表命令已下发/已被插件受理；真正生效以实例推回的 dsh:theme 事件为准。
  setThemePreference: (preference: ThemePreference): Promise<void> =>
    SetThemePreference(preference),

  // plugin favorites (local, offline)
  listFavorites: (): Promise<FavoritePlugin[]> => ListFavorites(),
  addFavorite: (d: FavoriteDraft): Promise<FavoritePlugin[]> => AddFavorite(d as any),
  removeFavorite: (id: string): Promise<FavoritePlugin[]> => RemoveFavorite(id),
  generateShareCode: (ids: string[]): Promise<string> => GenerateShareCode(ids),
  parseShareCode: (code: string): Promise<ShareImportResult> => ParseShareCode(code),
  importShareCode: (code: string, ids: string[]): Promise<ShareImportResult> =>
    ImportShareCode(code, ids),
  installFavorite: (instanceId: string, fav: FavoritePlugin): Promise<MarketOpResult> =>
    InstallFavorite(instanceId, fav as any),

  onMarketLog(cb: (e: MarketLogEvent) => void): void {
    EventsOn('dsh:market-log', cb);
  },
  offMarketLog(): void {
    EventsOff('dsh:market-log');
  },
  onMarketStatus(cb: (e: MarketStatusEvent) => void): void {
    EventsOn('dsh:market-status', cb);
  },
  offMarketStatus(): void {
    EventsOff('dsh:market-status');
  },
  onLog(cb: (e: LogEvent) => void): void {
    EventsOn('dsh:log', cb);
  },
  offLog(): void {
    EventsOff('dsh:log');
  },
  onStatus(cb: (e: StatusEvent) => void): void {
    EventsOn('dsh:status', cb);
  },
  offStatus(): void {
    EventsOff('dsh:status');
  },
  onService(cb: (e: ServiceState) => void): void {
    EventsOn('dsh:service', cb);
  },
  offService(): void {
    EventsOff('dsh:service');
  },
  onNotice(cb: (e: NoticeEvent) => void): void {
    EventsOn('dsh:notice', cb);
  },
  offNotice(): void {
    EventsOff('dsh:notice');
  },
  /** 实例内 dsh-launcher-plugin 推送的 ui-theme 变化（方案 §2.1）。 */
  onTheme(cb: (e: ThemeEvent) => void): void {
    EventsOn('dsh:theme', cb);
  },
  offTheme(): void {
    EventsOff('dsh:theme');
  },
  onCloseRequest(cb: () => void): void {
    EventsOn('dsh:close-requested', cb);
  },
  offCloseRequest(): void {
    EventsOff('dsh:close-requested');
  },
  onEnvLog(cb: (e: EnvLogEvent) => void): void {
    EventsOn('dsh:env-log', cb);
  },
  offEnvLog(): void {
    EventsOff('dsh:env-log');
  },

  // ---- 启动器自更新（弹窗内自带完整日志，见 AGENTS.md §0.1 的例外说明）----
  onUpdateLog(cb: (e: MarketLogEvent) => void): void {
    EventsOn('dsh:update-log', cb);
  },
  offUpdateLog(): void {
    EventsOff('dsh:update-log');
  },
  onUpdateStatus(cb: (e: UpdateStatusEvent) => void): void {
    EventsOn('dsh:update-status', cb);
  },
  offUpdateStatus(): void {
    EventsOff('dsh:update-status');
  },
  /** 托盘「检查更新」：窗口已被拉到前台，前端负责开弹窗并发起检查。 */
  onUpdateOpen(cb: () => void): void {
    EventsOn('dsh:update-open', cb);
  },
  offUpdateOpen(): void {
    EventsOff('dsh:update-open');
  },
};

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
