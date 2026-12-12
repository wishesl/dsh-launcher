import { useEffect, useRef, useState } from 'react';
import type { BridgeStatus, Instance, RegistryInfo } from '../types';
import type { ThemePreference } from '../theme';
import { RotateCw, ChevronsLeft, ChevronsRight, Terminal, Monitor, LogOut, Sun, Moon } from 'lucide-react';
import WinControls from './WinControls';
import dshLogo from '../assets/logo.png';

// 「内置插件连接状态」胶囊的状态点：只有 alert 是红的；unknown 借中性的 --dot（灰），
// 不占红/琥珀 —— 别把"没有报告"画成故障（AGENTS.md §9.2）。
const BRIDGE_DOT: Record<BridgeStatus['tone'], string> = {
  ok: 'dot-live',
  unknown: '',
  stale: 'dot-warn',
  alert: 'dot-danger',
};

interface Props {
  registry: RegistryInfo | null;
  registryLoading: boolean;
  /** 启动器自身版本（后端 ldflags 注入，未注入时为 "dev"）；空串表示不显示 pill。 */
  launcherVersion: string;
  // Service-driven "DSH 已就绪": the instance whose configured port answers
  // HTTP right now — independent of whether the launcher manages its process.
  serviceLive: { id: string; name: string; url: string } | null;
  // Process-managed running instance (运行中… fallback + 重启 button).
  dshLive: Instance | null;
  onRestartDsh: () => void;
  /** 打开 DSH web：优先带 token 的地址（点开即登录），拿不到再退回展示地址。 */
  onOpenWeb: (instanceId: string, url: string) => void;
  // Right-side run-log drawer toggle (permanent header button).
  logsOpen: boolean;
  logsLive: boolean;
  onToggleLogs: () => void;
  // 内嵌 DSH 视图：整块下半区换成 DSH 网页，左右两栏都让位（地址自动解析）。
  // 进入后这一组按钮变成「刷新 / 退出」，下半区保持干净不再放工具条。
  embedMode: boolean;
  embedReady: boolean;
  /** 当前内嵌地址（token 已打码），只用于刷新按钮的悬停提示。 */
  embedTitle: string;
  /** 非空表示内嵌入口被门控：插件探测到 DSH 侧接口不可用时的原因（置灰 + 提示用）。 */
  embedBlockedReason: string;
  onToggleEmbed: () => void;
  onRefreshEmbed: () => void;
  // 顶部整体：三个点 + 展开按钮 + 状态，同属一条状态栏。
  onCloseRequest: () => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  /** 有新版本可用（或已有就位的更新）：版本 pill 变强调色 + 红点。 */
  updateAvailable: boolean;
  /** 点版本 pill → 打开「DSH Launcher 更新」弹窗（自更新主入口）。 */
  onOpenUpdate: () => void;
  // 顶栏常驻主题切换：themePreference 是 DSH ui-theme 的权威值，themeDark 是"现在
  // 看着是不是深色"（pref=system 时由系统决定），themePending 非空表示已下发还没等到
  // 实例回音。按钮只负责翻转，写路径仍走 App.tsx 的 onSetTheme。
  themePreference: ThemePreference;
  themeDark: boolean;
  themePending: ThemePreference | null;
  onToggleTheme: () => void;
  // 顶栏「内置插件连接状态」胶囊：跨进程功能（内嵌 / 主题反向同步 / 重启投递）全都压在
  // 桥接握手上，握没握上一眼要能看见。null = 当前没有实例，整块不渲染。
  bridgeStatus: BridgeStatus | null;
  /** 点胶囊 → 右栏「兼容性」落到胶囊描述的那台实例。 */
  onOpenBridge: () => void;
}

export default function Header({
  registry,
  registryLoading,
  launcherVersion,
  serviceLive,
  dshLive,
  onRestartDsh,
  onOpenWeb,
  logsOpen,
  logsLive,
  onToggleLogs,
  embedMode,
  embedReady,
  embedTitle,
  embedBlockedReason,
  onToggleEmbed,
  onRefreshEmbed,
  onCloseRequest,
  collapsed,
  onToggleCollapse,
  updateAvailable,
  onOpenUpdate,
  themePreference,
  themeDark,
  themePending,
  onToggleTheme,
  bridgeStatus,
  onOpenBridge,
}: Props) {
  // Ready = the configured port actually serves DSH (service state), NOT the
  // launcher's process status — so an externally-started DSH on the same port
  // still counts and the open button always works when the service is up.
  const ready = !!serviceLive;
  const running = !ready && !!dshLive && dshLive.status !== 'stopped' && dshLive.status !== 'crashed';

  const themeName = (p: ThemePreference) => (p === 'light' ? '浅色' : p === 'dark' ? '深色' : '跟随系统');
  // 悬停提示说清三件事：现在是什么、系统模式下实际是深还是浅、点下去会变成什么。
  const themeTitle = themePending
    ? `已下发「${themeName(themePending)}」，等待实例确认…（点击切到${themeDark ? '浅色' : '深色'}）`
    : `当前：${themeName(themePreference)}${themePreference === 'system' ? `（${themeDark ? '深色' : '浅色'}）` : ''} —— 点击切到${themeDark ? '浅色' : '深色'}`;

  // 内嵌模式下「刷新」按钮的下拉：刷新 iframe / 重启 DSH 进程
  const [refreshMenuOpen, setRefreshMenuOpen] = useState(false);
  const refreshMenuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!refreshMenuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!refreshMenuRef.current?.contains(e.target as Node)) setRefreshMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setRefreshMenuOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [refreshMenuOpen]);

  return (
    <header className="app-header">
      {/* win/linux 布局：logo 上移顶栏左侧（mac 布局默认隐藏）。
          单行字标：旧版的两行「DSH Launcher / DeepSeek Harness 启动器」在 58px 顶栏里
          既重复又压秤，这句话降级成整块的 title 提示。
          ⚠️ 内嵌 DSH 视图（embedMode）下品牌块与「收起菜单」都不渲染：那时左栏菜单整块让位给
          iframe（见 App.tsx 的 !embedMode 分支），收起/展开没有任何可见效果，点了等于空点。
          顶栏本身仍是 --wails-draggable: drag，去掉这两块只是多出一片可拖拽的空白。 */}
      {!embedMode && (
        <div className="brand header-brand" title="DeepSeek Harness 启动器">
          <img className="brand-logo-img" src={dshLogo} alt="DSH Launcher" draggable={false} />
          <h1 className="brand-name">DSH Launcher</h1>
          {launcherVersion && (
            /* 版本 pill 就是自更新入口：「点版本号看版本/升级」比把它藏进某个菜单更自然。
               有更新时变强调色 + 红点（这是唯一的"有新版"信号）—— mac 布局与内嵌视图下
               这块品牌区不渲染，那两种场景走设置页 / 托盘的「检查更新」。 */
            <button
              type="button"
              className={`brand-ver mono ${updateAvailable ? 'brand-ver-update' : ''}`}
              onClick={onOpenUpdate}
              title={updateAvailable ? '有新版本可用 —— 点击查看更新' : '点击查看版本与更新'}
              aria-label="版本与更新"
            >
              {/^\d/.test(launcherVersion) ? `v${launcherVersion}` : launcherVersion}
              {updateAvailable && <span className="update-dot" aria-hidden />}
            </button>
          )}
        </div>
      )}
      <WinControls onCloseRequest={onCloseRequest} />
      {!embedMode && (
        <button
          className="side-collapse"
          onClick={onToggleCollapse}
          title={collapsed ? '展开菜单' : '收起菜单'}
          aria-label={collapsed ? '展开菜单' : '收起菜单'}
        >
          {collapsed ? (
            <ChevronsRight size={16} strokeWidth={1.75} aria-hidden />
          ) : (
            <ChevronsLeft size={16} strokeWidth={1.75} aria-hidden />
          )}
        </button>
      )}

      <div className="header-right">
        {/* npm 版本胶囊放最前：扫顶栏第一眼是"有没有新版本可升"。 */}
        <div className="latest-chip" title={`npm 最新版本（来源: ${registry?.source ?? '-'}）`}>
          <span className={`dot ${registry ? 'dot-live' : ''}`} />
          {registryLoading ? (
            <span className="chip-label">查询中…</span>
          ) : registry ? (
            <>
              <span className="chip-label">npm latest</span>
              <span className="chip-version">{registry.latest}</span>
              {registry.next && registry.next !== registry.latest && (
                <>
                  <span className="chip-label">next</span>
                  <span className="chip-version chip-muted">{registry.next}</span>
                </>
              )}
            </>
          ) : (
            <span className="chip-label">无法获取版本</span>
          )}
        </div>

        {/* DSH 快捷状态 + 重启 */}
        <div
          className="dsh-chip"
          title={ready ? 'DSH 服务可达，点击打开' : running ? 'DSH 正在运行，等待服务就绪' : '当前没有运行中的 DSH 实例'}
        >
          <span className={`dot ${ready ? 'dot-live' : running ? 'dot-warn' : ''}`} />
          {ready ? (
            <button className="dsh-chip-open" onClick={() => onOpenWeb(serviceLive!.id, serviceLive!.url)}>
              DSH 已就绪 · v{serviceLive!.name}
            </button>
          ) : running ? (
            <span className="chip-label">{dshLive!.status === 'starting' ? 'DSH 启动中…' : 'DSH 运行中…'}</span>
          ) : (
            <span className="chip-label">DSH 未运行</span>
          )}
        </div>

        {/* 内置插件连接状态：跨进程功能（内嵌 / 主题反向同步 / 重启投递）全压在桥接握手上，
            所以"握没握上"要一眼可见。灰 / 琥珀 / 红三档严格照 AGENTS.md §9.2 —— 没握手
            都是良性原因（未安装 / 桥没起来 / 副本是旧版），后端已把分诊写进 title，这里
            绝不因为"还没报告"就标红。内嵌态右栏没渲染，那时只留悬停说明，不做成点了
            没反应的按钮。窗口窄时只留状态点（见 CSS 的 .bridge-chip-text）。 */}
        {bridgeStatus && (
          <div
            className={`bridge-chip${embedMode ? ' is-static' : ''}`}
            title={
              embedMode
                ? `${bridgeStatus.title}（退出内嵌后可在右栏「兼容性」看明细）`
                : `${bridgeStatus.title} 点击打开右栏「兼容性」。`
            }
          >
            <span className={`dot ${BRIDGE_DOT[bridgeStatus.tone]}`} />
            {embedMode ? (
              <span className="chip-label bridge-chip-text">{bridgeStatus.label}</span>
            ) : (
              <button type="button" className="bridge-chip-open bridge-chip-text" onClick={onOpenBridge}>
                {bridgeStatus.label}
                {bridgeStatus.value && (
                  <span className={`chip-version${bridgeStatus.tone === 'alert' ? ' chip-alert' : ''}`}>
                    {bridgeStatus.value}
                  </span>
                )}
              </button>
            )}
          </div>
        )}

        {/* 操作按钮组：靠右，紧邻窗口按钮（见 CSS 的 .header-actions） */}
        <div className="header-actions">
        {/* 常驻主题开关：唯一一个不受 embedMode 影响的按钮 —— 内嵌着 DSH 网页时也
            要能一键反向下发主题。图标表示"点下去会变成什么"：现在深色显示太阳。
            pending 时（已下发、等实例回音）右上角亮一个琥珀点，跟运行日志的活动点同一套。 */}
        <button
          type="button"
          className={`btn btn-icon btn-ghost theme-toggle-btn ${themePending ? 'is-pending' : ''}`}
          onClick={onToggleTheme}
          title={themeTitle}
          aria-label={themeDark ? '切换到浅色主题' : '切换到深色主题'}
          aria-pressed={themeDark}
        >
          {themeDark ? (
            <Sun size={16} strokeWidth={1.75} aria-hidden />
          ) : (
            <Moon size={16} strokeWidth={1.75} aria-hidden />
          )}
        </button>
        {/* 「重启 DSH 进程」按钮：内嵌模式下隐藏 —— 因为内嵌模式已经有「刷新 iframe」按钮
            （都是 RotateCw 图标），两个放一起重复了。 */}
        {!embedMode && (
        <button
          className="btn btn-ghost btn-icon"
          onClick={onRestartDsh}
          disabled={!dshLive}
          title={dshLive ? `重启「${dshLive.name}」的 DSH web` : '没有运行中的实例可重启'}
          aria-label="重启"
        >
          <RotateCw size={16} strokeWidth={1.75} aria-hidden />
        </button>
        )}
        {/* 运行日志开关。内嵌态右栏日志整块没渲染（App.tsx 的 LogDrawer 在 !embedMode 分支里），
            切 logsOpen 不会有任何可见变化 —— 所以内嵌态不渲染这个按钮，只留「刷新 / 退出」。 */}
        {!embedMode && (
          <button
            className={`btn btn-icon log-toggle-btn ${logsOpen ? 'btn-accent' : 'btn-ghost'}`}
            onClick={onToggleLogs}
            title={logsOpen ? '收起右侧运行日志面板' : '打开右侧运行日志面板（实例启动 / 插件安装时自动弹出）'}
            aria-label={logsOpen ? '收起日志' : '运行日志'}
          >
            {logsLive && <span className="live-dot" title="有实例正在启动或有任务运行中" />}
            <Terminal size={16} strokeWidth={1.75} aria-hidden />
          </button>
        )}
        {embedMode ? (
          /* 内嵌模式：「刷新下拉 / 退出」图标按钮 */
          <>
            <div className="header-refresh-menu" ref={refreshMenuRef}>
              <button
                className="btn btn-icon btn-ghost"
                onClick={() => setRefreshMenuOpen((v) => !v)}
                disabled={!embedReady}
                title="刷新选项"
                aria-label="刷新选项"
                aria-haspopup="menu"
                aria-expanded={refreshMenuOpen}
              >
                <RotateCw size={16} strokeWidth={1.75} aria-hidden />
              </button>
              {refreshMenuOpen && (
                <div className="header-refresh-pop" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    className="header-refresh-item"
                    onClick={() => { setRefreshMenuOpen(false); onRefreshEmbed(); }}
                  >
                    刷新界面
                    <span className="header-refresh-sub">重新加载内嵌网页</span>
                  </button>
                  <div className="header-refresh-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="header-refresh-item"
                    disabled={!dshLive}
                    onClick={() => { setRefreshMenuOpen(false); onRestartDsh(); }}
                  >
                    重启 DSH
                    <span className="header-refresh-sub">
                      {dshLive ? `重启「${dshLive.name}」的 DSH 进程` : '没有运行中的实例'}
                    </span>
                  </button>
                </div>
              )}
            </div>
            <button
              className="btn btn-icon btn-ghost"
              onClick={onToggleEmbed}
              title="退出内嵌视图，回到启动器界面（Esc）"
              aria-label="退出内嵌视图"
            >
              <LogOut size={16} strokeWidth={1.75} aria-hidden />
            </button>
          </>
        ) : (
          /* 置灰时 title 必须挂在外层 span 上：Chromium 里 disabled 控件不接收鼠标
             事件，写在 button 上的原生 title 不会弹出，用户就问不到"为什么点不了"。 */
          <span
            className={`embed-gate ${embedBlockedReason ? 'blocked' : ''}`}
            title={
              embedBlockedReason
                ? `内嵌不可用：${embedBlockedReason}（详见右栏「兼容性」标签）`
                : undefined
            }
          >
            <button
              className="btn btn-icon btn-ghost embed-toggle-btn"
              onClick={onToggleEmbed}
              disabled={!!embedBlockedReason}
              title="在启动器内嵌显示 DSH 界面（菜单与运行日志两栏让位）"
              aria-label="内嵌 DSH 界面"
              aria-disabled={!!embedBlockedReason}
              aria-pressed={false}
            >
              <Monitor size={16} strokeWidth={1.75} aria-hidden />
            </button>
          </span>
        )}
        </div>
      </div>
    </header>
  );
}
