import { useEffect, useRef, useState } from 'react';
import { api, errMsg } from '../api';
import type { DSHVersion, Instance, LocalAddress, RegistryInfo } from '../types';
import { isValidVersion, supportsRemoteVersion } from '../util';
import Switch from './Switch';

interface Props {
  registry: RegistryInfo | null;
  /** 启动器验证过、推荐使用的 DSH 版本（只用于提示，不会限制能选什么）。 */
  bestFit: string;
  editing: Instance | null; // null => creating a new instance
  onClose: () => void;
  onSaved: (list: Instance[], note?: string) => void;
}

const DEFAULT_INSTANCE = (): Instance => ({
  id: '',
  name: '',
  directory: '',
  version: 'latest',
  localVersion: '',
  extraArgs: '',
  pkgMgr: 'local', // 推荐：目录内本地副本（官方设计，agent 可读真实源码）
  autoStart: false,
  selfRestart: false,
  createdAt: null,
  pid: 0,
  status: 'stopped',
});

const CUSTOM_OPTION = '__custom__';
const CUSTOM_HOST = '__custom_host__';

// ---------------------------------------------------------------------------
// 远程访问（DSH 0.3.0+ 的跨设备登录）：`--host` / `--public-url` / `--trusted-host`
//
// 这三个 flag 由「远程访问」区块管理：编辑实例时从 extraArgs 里解析出来，保存时
// 重新拼回去。写法和 --no-open 完全一致（见 save 里的用户参数剥离），否则会出现
// "表单里改了、extraArgs 里还留着旧值"的双写。
// ---------------------------------------------------------------------------
type RemoteMode = 'off' | 'lan' | 'public';

const REMOTE_FLAGS = ['--host', '--public-url', '--trusted-host'] as const;

/** 从参数串里读一个 flag（`--flag v` 与 `--flag=v` 都认）。 */
function readArg(tokens: string[], flag: string): string {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === flag) return (tokens[i + 1] ?? '').replace(/^["']|["']$/g, '');
    if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1).replace(/^["']|["']$/g, '');
  }
  return '';
}

/** 把本区块管理的三个 flag（含值）从参数串里剥掉，其余原样保留。 */
function stripRemoteArgs(args: string): string {
  const tokens = args.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const flag = REMOTE_FLAGS.find((f) => token === f || token.startsWith(`${f}=`));
    if (flag === undefined) {
      out.push(token);
      continue;
    }
    if (token === flag) i++; // 连同它的值一起丢掉
  }
  return out.join(' ');
}

/** 从已有 extraArgs 反推远程访问的状态（编辑老实例时用）。 */
function parseRemoteArgs(args: string): { mode: RemoteMode; host: string; publicUrl: string; trustedHost: string } {
  const tokens = args.split(/\s+/).filter(Boolean);
  const host = readArg(tokens, '--host');
  const publicUrl = readArg(tokens, '--public-url');
  const trustedHost = readArg(tokens, '--trusted-host');
  const bindHost = host && host !== '127.0.0.1' && host !== 'localhost' ? host : '';
  const mode: RemoteMode = publicUrl ? 'public' : bindHost ? 'lan' : 'off';
  return { mode, host: bindHost, publicUrl, trustedHost };
}

/** URL → host（`--trusted-host` 默认取对外地址的 host）。 */
function hostOfUrl(url: string): string {
  try {
    return new URL(url.trim()).host;
  } catch {
    return '';
  }
}

/** 参数里的 --port（远程访问的预览地址要用）。 */
function portOfArgs(args: string): string {
  const m = /--port(?:[=\s]+(\d+))?/i.exec(args);
  return m && m[1] ? m[1] : '3080';
}

// 源码启动的默认三命令：pnpm install → pnpm run build → pnpm dsh web。
const DEFAULT_SOURCE_INIT = 'pnpm install';
const DEFAULT_SOURCE_BUILD = 'pnpm run build';
const DEFAULT_SOURCE_START = 'pnpm dsh web';

/** 版本号 → 目录名（与后端 autoVersionDirName 保持一致，仅用于表单预览）。 */
function versionDirName(version: string): string {
  const v = version.trim() || 'latest';
  const safe = v.replace(/[\x00-\x1f\\/:*?"<>|]+/g, '_').replace(/^[ .]+|[ .]+$/g, '');
  return safe && safe !== '.' && safe !== '..' ? safe : 'latest';
}

/** 预览用路径拼接：按根目录的写法选分隔符，真正落盘由后端 filepath.Join 决定。 */
function joinPathPreview(root: string, leaf: string): string {
  const sep = root.includes('\\') ? '\\' : '/';
  return root.replace(/[\\/]+$/, '') + sep + leaf;
}

export default function InstanceForm({ registry, bestFit, editing, onClose, onSaved }: Props) {
  const [form, setForm] = useState<Instance>(() => {
    if (!editing) return DEFAULT_INSTANCE();
    const next = { ...DEFAULT_INSTANCE(), ...editing };
    // 自动目录的实例不把具体路径灌回输入框：输入框留空 = 继续自动
    // （保存时后端按当前「工作目录 + 版本号」重新计算）。
    if (editing.autoDir) {
      next.directory = '';
      next.localVersion = '';
    }
    return next;
  });
  // 实例类型：版本启动（现有行为） / 源码启动（目录内源码 + 自定义命令）。
  const [sourceMode, setSourceMode] = useState<boolean>(editing ? !!editing.source : false);
  // 启动目录方式：自动（工作目录 / 版本号，只读展示） / 手动（旧模式，自己选目录）。
  // 新建实例默认自动；编辑时按实例原来的模式回填。
  const [dirMode, setDirMode] = useState<'auto' | 'manual'>(() =>
    editing ? (editing.autoDir ? 'auto' : 'manual') : 'auto'
  );
  const autoDirMode = !sourceMode && dirMode === 'auto';
  const [versionMode, setVersionMode] = useState<'latest' | 'spec'>(
    !editing || editing.version === 'latest' ? 'latest' : 'spec'
  );
  // Local copy of the version list so the dropdown works even if the
  // App-level registry query failed or hasn't finished yet.
  const [versionList, setVersionList] = useState<DSHVersion[]>(registry?.versions ?? []);
  const [versionListLoading, setVersionListLoading] = useState(false);
  const [customMode, setCustomMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  // --no-open：默认开启（启动器自己管内嵌视图/打开浏览器，DSH 自己弹浏览器反而多余）。
  // 从已有 extraArgs 里解析出来，避免编辑老实例时把已有的 --no-open 当成"用户输入的参数"重复加。
  const [noOpen, setNoOpen] = useState<boolean>(() => {
    const args = (editing?.extraArgs ?? '').split(/\s+/).filter(Boolean);
    return args.includes('--no-open');
  });
  // —— 远程访问：从已有 extraArgs 反推（编辑时），保存时再拼回去 ——
  const [remoteMode, setRemoteMode] = useState<RemoteMode>(() => parseRemoteArgs(editing?.extraArgs ?? '').mode);
  const [remoteHost, setRemoteHost] = useState<string>(() => parseRemoteArgs(editing?.extraArgs ?? '').host);
  const [remoteHostCustom, setRemoteHostCustom] = useState(false);
  const [publicUrl, setPublicUrl] = useState<string>(() => parseRemoteArgs(editing?.extraArgs ?? '').publicUrl);
  const [trustedHost, setTrustedHost] = useState<string>(() => parseRemoteArgs(editing?.extraArgs ?? '').trustedHost);
  const [localAddrs, setLocalAddrs] = useState<LocalAddress[]>([]);
  // 设置里生效的工作目录：只用于"启动目录留空"时的自动目录预览。
  const [workRoot, setWorkRoot] = useState('');
  const nameInputRef = useRef<HTMLInputElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);

  // #9: directory existence probe (debounced) — warn about typos early.
  const [dirExists, setDirExists] = useState<boolean | null>(null);
  const dirProbeSeq = useRef(0);

  useEffect(() => {
    if (autoDirMode) {
      setDirExists(null);
      return;
    }
    const dir = form.directory.trim();
    if (!dir) {
      setDirExists(null);
      return;
    }
    const seq = ++dirProbeSeq.current;
    const t = window.setTimeout(async () => {
      try {
        const ok = await api.directoryExists(dir);
        if (dirProbeSeq.current === seq) setDirExists(ok);
      } catch {
        if (dirProbeSeq.current === seq) setDirExists(null);
      }
    }, 350);
    return () => window.clearTimeout(t);
  }, [form.directory, autoDirMode]);

  // #8: Esc closes the dialog; Enter submits.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const set = (patch: Partial<Instance>) => setForm((f) => ({ ...f, ...patch }));

  // 显式选择两种目录方式之一：自动目录只读展示，手动目录才可编辑。
  const chooseDirMode = (mode: 'auto' | 'manual') => {
    if (dirMode === mode) return;
    setDirMode(mode);
    set({ localVersion: '' });
    if (mode === 'manual') {
      // 等手动输入框挂载后再聚焦，省一次点击。
      window.setTimeout(() => dirInputRef.current?.focus(), 0);
    }
  };

  // Keep local list in sync when the App-level registry updates.
  useEffect(() => {
    if (registry && registry.versions.length > 0) {
      setVersionList(registry.versions);
    }
  }, [registry]);

  // Auto-fetch the version list when switching to "指定版本" and we have none.
  useEffect(() => {
    if (versionMode === 'spec' && versionList.length === 0) {
      refreshVersionList();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [versionMode]);

  // 本机地址候选：后端枚举网卡（回环 / 链路本地已过滤，局域网排在前面）。
  // 只读一次，与版本无关 —— 表单打开就取，避免切到「局域网」时下拉是空的。
  useEffect(() => {
    let alive = true;
    api
      .listLocalAddresses()
      .then((list) => {
        if (alive) setLocalAddrs(list ?? []);
      })
      .catch(() => {
        // 枚举失败就当没有候选：下拉里仍有「手动输入」，不影响保存。
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    api
      .getWorkDir()
      .then((w) => {
        if (alive) setWorkRoot(w.effective);
      })
      .catch(() => {
        // 取不到就只显示"…"，不影响保存（后端仍会按设置解析）。
      });
    return () => {
      alive = false;
    };
  }, []);

  const refreshVersionList = async () => {
    setVersionListLoading(true);
    try {
      const info = await api.queryRegistry();
      if (info.versions.length > 0) setVersionList(info.versions);
      if (versionMode === 'spec') {
        setForm((f) => {
          if (f.version === 'latest' || f.version === '') {
            return { ...f, version: info.latest };
          }
          return f;
        });
      }
    } catch (e) {
      setError('获取版本列表失败: ' + errMsg(e));
    } finally {
      setVersionListLoading(false);
    }
  };

  const pickDir = async () => {
    try {
      const dir = await api.selectDirectory();
      if (!dir) return;
      set({ directory: dir });
      if (!form.name || form.name === form.directory) {
        set({ name: dir.split(/[\\/]/).pop() || dir });
      }
      setChecking(true);
      const local = await api.detectLocalVersion(dir);
      set({ localVersion: local });
      setChecking(false);
    } catch (e) {
      setChecking(false);
      setError(errMsg(e));
    }
  };

  const detectLocal = async () => {
    if (!form.directory) return;
    setChecking(true);
    try {
      const local = await api.detectLocalVersion(form.directory);
      set({ localVersion: local });
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    // 自动模式下目录是只读的，焦点落到名称输入框；手动模式仍优先聚焦目录。
    (dirInputRef.current ?? nameInputRef.current)?.focus();
  }, []);

  const selectVersion = (value: string) => {
    if (value === CUSTOM_OPTION) {
      setCustomMode(true);
      return;
    }
    setCustomMode(false);
    set({ version: value });
  };

  // #9: custom version must be a clean semver before it may be saved.
  const versionInvalid =
    versionMode === 'spec' &&
    form.version.trim() !== '' &&
    form.version !== 'latest' &&
    !isValidVersion(form.version);

  // 实际会跑起来的版本号：选「最新版」或下拉里的 `latest` 都会解析到 npm 最新版 ——
  // 提示里给具体数字比给 "latest" 有用。
  const rawVersion = sourceMode ? '' : versionMode === 'latest' ? 'latest' : form.version.trim();
  const chosenVersion = rawVersion === 'latest' ? registry?.latest || 'latest' : rawVersion;
  const offBestFit = !!bestFit && !!chosenVersion && chosenVersion !== bestFit;
  // 自动目录模式下展示的最终路径：<工作目录>/<版本号>。latest 就用字面量 latest
  // （后端在保存时也不会为了解析 latest 去发网络请求）。
  const autoVersion = versionMode === 'latest' ? 'latest' : form.version.trim() || 'latest';
  const autoDirPreview = !sourceMode && workRoot ? joinPathPreview(workRoot, versionDirName(autoVersion)) : '';

  // 远程访问区块只对 0.3.0+ 显示。这是**表单可见性**，不是功能门控 ——
  // 功能到底可用不可用仍然只由右栏「兼容性」的实时探测决定（见 AGENTS.md 第 9 节）。
  const remoteSupported = !sourceMode && supportsRemoteVersion(chosenVersion);

  // 「局域网」模式默认选中第一个局域网地址 —— 用户不用知道自己的 IP。
  useEffect(() => {
    if (!remoteSupported || remoteMode !== 'lan' || remoteHost || remoteHostCustom) return;
    const first = localAddrs.find((a) => a.kind === 'lan') ?? localAddrs[0];
    if (first) setRemoteHost(first.ip);
  }, [remoteSupported, remoteMode, remoteHost, remoteHostCustom, localAddrs]);

  // 切换模式时把监听地址归位：局域网模式自动挑一个；反代模式默认不绑（反代在本机时
  // 127.0.0.1 就够）。不归位的话，从「局域网」切到「反代」会莫名其妙带上一个 --host。
  const switchRemoteMode = (mode: RemoteMode) => {
    setRemoteMode(mode);
    if (mode === 'public') {
      setRemoteHost('');
      setRemoteHostCustom(false);
    }
  };

  // 反代模式：--trusted-host 留空就用对外地址的 host（缺它 DSH 会判「不可信地址」）。
  const trustedHostFallback = hostOfUrl(publicUrl);
  const effectiveTrustedHost = trustedHost.trim() || trustedHostFallback;

  // 本区块生成的参数。保存时拼进 extraArgs，命令预览也用它。
  const remoteArgs = (() => {
    if (!remoteSupported || remoteMode === 'off') return '';
    const parts: string[] = [];
    if (remoteMode === 'lan') {
      if (remoteHost.trim()) parts.push('--host', remoteHost.trim());
    } else {
      const url = publicUrl.trim();
      if (url) {
        parts.push('--public-url', url);
        if (effectiveTrustedHost) parts.push('--trusted-host', effectiveTrustedHost);
      }
      // 反代在本机时不用绑 --host；反代在别的机器上时才选一个监听地址。
      if (remoteHost.trim()) parts.push('--host', remoteHost.trim());
    }
    return parts.join(' ');
  })();

  // 「附加参数」里用户手写的内容：把本区块管理的 flag 与 --no-open 都剥掉。
  const userArgs = stripRemoteArgs(form.extraArgs)
    .split(/\s+/)
    .filter((a) => a && a !== '--no-open')
    .join(' ');
  const finalExtraArgs = [userArgs, remoteArgs, noOpen ? '--no-open' : ''].filter(Boolean).join(' ');
  const remotePort = portOfArgs(form.extraArgs);
  const remotePreview =
    remoteMode === 'public'
      ? publicUrl.trim() || '…'
      : remoteHost.trim()
        ? `http://${remoteHost.trim()}:${remotePort}`
        : '…';

  const save = async () => {
    const autoDir = !sourceMode && dirMode === 'auto';
    if (!autoDir && !form.directory.trim()) {
      setError(
        sourceMode ? '源码启动必须选择源码目录' : '请选择启动目录，或切换到「自动创建」'
      );
      return;
    }
    if (autoDir && !workRoot) {
      setError('没有读取到工作目录，请先在「设置 → 工作目录」里填写');
      return;
    }
    if (!sourceMode && versionInvalid) {
      setError('版本号格式不正确：应为 x.y.z 或 x.y.z-预发布（如 0.1.1-rc.2）');
      return;
    }
    if (remoteSupported && remoteMode === 'lan' && !remoteHost.trim()) {
      setError('「局域网」模式请选择一个监听地址（下拉里是本机网卡地址）');
      return;
    }
    if (remoteSupported && remoteMode === 'public') {
      if (!/^https?:\/\//i.test(publicUrl.trim())) {
        setError('「反代 / 公网 / VPN」模式请填写对外地址，并带上 http:// 或 https://');
        return;
      }
      if (!effectiveTrustedHost) {
        setError('请填写信任地址（--trusted-host），或让对外地址带上域名');
        return;
      }
    }
    setError(null);
    setSaving(true);
    try {
      // 目录方式由「自动创建 / 手动指定」显式选择，不再用"输入框是否为空"猜。
      const payload: Instance = { ...form, source: sourceMode, autoDir };
      if (autoDir) payload.directory = '';
      if (sourceMode) {
        // 源码模式不使用版本号；三命令留空时回退到默认值。
        payload.version = 'latest';
        payload.initCmd = (form.initCmd || '').trim() || DEFAULT_SOURCE_INIT;
        payload.buildCmd = (form.buildCmd || '').trim() || DEFAULT_SOURCE_BUILD;
        payload.startCmd = (form.startCmd || '').trim() || DEFAULT_SOURCE_START;
      }
      // extraArgs 统一在这里拼：用户手写参数（已剥掉远程访问三个 flag 与 --no-open）
      // + 远程访问区块生成的参数 + 按开关状态补的 --no-open。三处各管一段，不会双写。
      payload.extraArgs = finalExtraArgs;
      const finalVersion = sourceMode
        ? 'latest'
        : (versionMode === 'latest' ? 'latest' : (form.version.trim() || 'latest'));
      const list = await api.saveInstance({ ...payload, version: finalVersion });
      // #13: editing a live instance only takes effect on next start.
      const wasLive =
        editing && (editing.status === 'running' || editing.status === 'starting' || editing.status === 'ready');
      onSaved(list, wasLive ? '已保存。该实例正在运行，修改将在下次启动时生效。' : undefined);
      onClose();
    } catch (e) {
      setError(errMsg(e));
      setSaving(false);
    }
  };

  const showCustom = customMode || (form.version !== '' && form.version !== 'latest' && !versionList.some((v) => v.version === form.version));

  return (
    <div className="modal-backdrop" ref={modalRef}>
      {/* backdrop click intentionally does NOT close (#8): half-filled forms
          must not be lost to a stray click; use ✕ / 取消 / Esc */}
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="modal-head">
          <h2>{editing ? '编辑实例' : '添加实例'}</h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>✕</button>
        </div>

        <div className="form-body">
          <div className="field">
            <span className="field-label">实例类型</span>
            <div className="radio-row">
              <label className={`radio-card ${!sourceMode ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="itype"
                  checked={!sourceMode}
                  onChange={() => setSourceMode(false)}
                />
                <span className="radio-title">版本启动</span>
                <span className="radio-sub">从 npm 安装 DSH 按版本启动</span>
              </label>
              <label className={`radio-card ${sourceMode ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="itype"
                  checked={sourceMode}
                  onChange={() => setSourceMode(true)}
                />
                <span className="radio-title">源码启动 <span className="tag-warn">新</span></span>
                <span className="radio-sub">目录内源码：pnpm install / build / dsh web</span>
              </label>
            </div>
          </div>

          <label className="field">
            <span className="field-label">名称</span>
            <input
              ref={nameInputRef}
              value={form.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder="实例名称（默认取目录名）"
            />
          </label>

          <div className="field">
            <span className="field-label">{sourceMode ? '源码目录' : '启动目录'}</span>

            {/* 两种目录方式显式二选一：自动模式只读展示最终路径，手动模式才可编辑。 */}
            {!sourceMode && (
              <div className="radio-row">
                <label className={`radio-card ${dirMode === 'auto' ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="dirmode"
                    checked={dirMode === 'auto'}
                    onChange={() => chooseDirMode('auto')}
                  />
                  <span className="radio-title">自动创建 <span className="tag-warn">推荐</span></span>
                  <span className="radio-sub">设置里的工作目录 / 版本号</span>
                </label>
                <label className={`radio-card ${dirMode === 'manual' ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="dirmode"
                    checked={dirMode === 'manual'}
                    onChange={() => chooseDirMode('manual')}
                  />
                  <span className="radio-title">手动指定</span>
                  <span className="radio-sub">选择一个固定目录（旧模式）</span>
                </label>
              </div>
            )}

            {autoDirMode ? (
              <>
                <div className="row">
                  <input
                    className="auto-dir-readonly"
                    value={autoDirPreview || '…'}
                    readOnly
                    aria-readonly="true"
                    tabIndex={-1}
                    title="自动目录不可修改；工作目录可在「设置 → 工作目录」里修改"
                  />
                </div>
                <div className="field-hint">
                  自动目录不可修改；工作目录可在「设置 → 工作目录」里修改。
                </div>
              </>
            ) : (
              <>
                <div className="row">
                  <input
                    ref={dirInputRef}
                    value={form.directory}
                    onChange={(e) => set({ directory: e.target.value, localVersion: '' })}
                    placeholder={
                      sourceMode
                        ? '选择/输入 DSH 源码目录'
                        : '选择/输入固定的 DSH 启动目录'
                    }
                  />
                  <button type="button" className="btn btn-ghost" onClick={pickDir}>浏览…</button>
                </div>
                <div className="field-hint">
                  {checking ? (
                    <span>检测本地副本中…</span>
                  ) : form.localVersion ? (
                    <span>
                      本地已安装 DSH <b>{form.localVersion}</b>
                      <button type="button" className="link-btn" onClick={detectLocal}>重新检测</button>
                    </span>
                  ) : form.directory ? (
                    sourceMode ? (
                      <span>
                        源码模式：不安装 DSH 副本，直接运行目录内源码（先点「安装到目录」执行初始化+构建）
                      </span>
                    ) : (
                      <span>
                        该目录没有本地 DSH 副本（启动时将按版本从 npm 拉取）
                        <button type="button" className="link-btn" onClick={detectLocal}>检测</button>
                      </span>
                    )
                  ) : (
                    <span>
                      {sourceMode
                        ? '请选择或输入 DSH 源码目录。'
                        : '请选择或输入一个固定目录；想按版本自动建目录请切到「自动创建」。'}
                    </span>
                  )}
                </div>
                {/* #9: existence warning */}
                {form.directory.trim() && dirExists === false && (
                  <div className="field-warn">
                    ⚠ 目录当前不存在：直接「启动」会失败；「安装到目录」会自动创建它。请确认路径没有手误。
                  </div>
                )}
              </>
            )}
          </div>

          {!sourceMode && (
          <>
          <div className="field">
            <span className="field-label">DSH 版本</span>
            <div className="radio-row">
              <label className={`radio-card ${versionMode === 'latest' ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="vmode"
                  checked={versionMode === 'latest'}
                  onChange={() => setVersionMode('latest')}
                />
                <span className="radio-title">最新版</span>
                <span className="radio-sub">
                  {registry ? registry.latest : '…'}
                  {bestFit && registry?.latest === bestFit && (
                    <span className="tag-best">最佳适配</span>
                  )}
                </span>
              </label>
              <label className={`radio-card ${versionMode === 'spec' ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="vmode"
                  checked={versionMode === 'spec'}
                  onChange={() => setVersionMode('spec')}
                />
                <span className="radio-title">指定版本</span>
                <span className="radio-sub">从列表选择</span>
              </label>
            </div>

            {versionMode === 'spec' && (
              <div className="spec-version">
                {showCustom ? (
                  <div className="row">
                    <input
                      className={versionInvalid ? 'input-invalid' : ''}
                      value={form.version}
                      onChange={(e) => set({ version: e.target.value })}
                      placeholder="输入任意版本号，如 0.1.0-rc.6"
                    />
                    <button type="button" className="btn btn-ghost" onClick={() => { setCustomMode(false); set({ version: versionList[0]?.version ?? 'latest' }); }}>
                      取消
                    </button>
                  </div>
                ) : (
                  <div className="row">
                    <select
                      className="version-select"
                      value={form.version}
                      onChange={(e) => selectVersion(e.target.value)}
                      disabled={versionListLoading}
                    >
                      <option value="latest">latest — 最新版{registry?.latest ? `（${registry.latest}）` : ''}</option>
                      {versionList.map((v) => (
                        <option key={v.version} value={v.version}>
                          {v.version}{v.isLatest ? '（latest）' : ''}{v.version === bestFit ? '（最佳适配）' : ''}
                        </option>
                      ))}
                      <option value={CUSTOM_OPTION}>✏️ 自定义版本号…</option>
                    </select>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={refreshVersionList}
                      title="刷新版本列表"
                    >
                      {versionListLoading ? '…' : '刷新'}
                    </button>
                  </div>
                )}
                {versionInvalid && (
                  <div className="field-warn">
                    版本号应为 x.y.z 或 x.y.z-预发布（如 0.1.1-rc.2），否则无法保存。
                  </div>
                )}
                <div className="field-hint">
                  {versionListLoading
                    ? '正在从 npm registry 获取版本列表…'
                    : versionList.length > 0
                    ? `共 ${versionList.length} 个版本，最新 ${versionList[0].version}（${versionList[0].published ? new Date(versionList[0].published).toLocaleDateString() : ''} 发布）`
                    : '未获取到版本列表，点击「刷新」重试'}
                </div>
                {/* 推荐而不是拦截：选别的版本照样能启动，能不能用得看右栏「兼容性」的实时探测。 */}
                {offBestFit && (
                  <div className="field-hint">
                    💡 启动器最佳适配的是 <b className="mono">{bestFit}</b>；当前选的{' '}
                    <b className="mono">{chosenVersion}</b> 没做过完整验证。仍然可以正常启动 ——
                    具体哪些功能可用，由右栏「兼容性」的实时探测决定，不按版本号判断。
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="field">
            <span className="field-label">启动方式</span>
            <div className="radio-row radio-row-3">
              <label className={`radio-card ${form.pkgMgr === 'local' ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="pkgmgr"
                  checked={form.pkgMgr === 'local'}
                  onChange={() => set({ pkgMgr: 'local' })}
                />
                <span className="radio-title">本地副本 <span className="tag-warn">推荐</span></span>
                <span className="radio-sub">官方设计：目录内真实源码可读</span>
              </label>
              <label className={`radio-card ${form.pkgMgr === 'pnpm' ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="pkgmgr"
                  checked={form.pkgMgr === 'pnpm'}
                  onChange={() => set({ pkgMgr: 'pnpm' })}
                />
                <span className="radio-title">pnpm dlx</span>
                <span className="radio-sub">从 pnpm 缓存拉取，不占目录</span>
              </label>
              <label className={`radio-card ${form.pkgMgr === 'npx' ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="pkgmgr"
                  checked={form.pkgMgr === 'npx'}
                  onChange={() => set({ pkgMgr: 'npx' })}
                />
                <span className="radio-title">npx</span>
                <span className="radio-sub">标准方式（本机 npm 安装可能卡住）</span>
              </label>
            </div>
            <div className="field-hint">
              {form.pkgMgr === 'local'
                ? '用目录内 node_modules 的 DSH 源码启动（agent 可读码开发插件）。选它后可点实例卡片的「安装到目录」把版本装进来。'
                : form.pkgMgr === 'npx'
                ? 'npx -y 从 registry 拉取。'
                : '首次启动会下载 DSH（180+ 子包），约 1-2 分钟，之后走缓存秒启。'}
            </div>
          </div>

          {/* 远程访问：DSH 0.3.0+ 才有（跨设备登录 / 二维码）。参数由这里生成，
              不再要求用户在「附加参数」里手写 --host / --public-url / --trusted-host。 */}
          {remoteSupported && (
            <div className="field">
              <span className="field-label">
                远程访问 <span className="muted">（让手机 / 另一台设备登录）</span>
              </span>
              <div className="radio-row radio-row-3">
                <label className={`radio-card ${remoteMode === 'off' ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="remote"
                    checked={remoteMode === 'off'}
                    onChange={() => switchRemoteMode('off')}
                  />
                  <span className="radio-title">仅本机</span>
                  <span className="radio-sub">只听 127.0.0.1</span>
                </label>
                <label className={`radio-card ${remoteMode === 'lan' ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="remote"
                    checked={remoteMode === 'lan'}
                    onChange={() => switchRemoteMode('lan')}
                  />
                  <span className="radio-title">局域网</span>
                  <span className="radio-sub">同一 Wi-Fi / 内网可登录</span>
                </label>
                <label className={`radio-card ${remoteMode === 'public' ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="remote"
                    checked={remoteMode === 'public'}
                    onChange={() => switchRemoteMode('public')}
                  />
                  <span className="radio-title">反代 / 公网</span>
                  <span className="radio-sub">域名、VPN 或公网地址</span>
                </label>
              </div>

              {remoteMode !== 'off' && (
                <div className="remote-body">
                  {remoteMode === 'public' && (
                    <>
                      <label className="field remote-sub">
                        <span className="field-label">对外地址 <span className="muted">（--public-url）</span></span>
                        <input
                          value={publicUrl}
                          onChange={(e) => setPublicUrl(e.target.value)}
                          placeholder="https://dsh.example.com/"
                        />
                      </label>
                      <label className="field remote-sub">
                        <span className="field-label">
                          信任地址 <span className="muted">（--trusted-host，留空取对外域名）</span>
                        </span>
                        <input
                          value={trustedHost}
                          onChange={(e) => setTrustedHost(e.target.value)}
                          placeholder={trustedHostFallback || 'dsh.example.com'}
                        />
                        <div className="field-hint">
                          反向代理 / 公网入口必须同时给信任地址，缺了 DSH 会判「不可信地址」并拒绝跨设备登录。
                        </div>
                      </label>
                    </>
                  )}

                  <label className="field remote-sub">
                    <span className="field-label">
                      监听地址 <span className="muted">（--host）</span>
                    </span>
                    <div className="row">
                      {remoteHostCustom ? (
                        <input
                          value={remoteHost}
                          onChange={(e) => setRemoteHost(e.target.value)}
                          placeholder="本机 IP，如 192.168.1.20"
                        />
                      ) : (
                        <select
                          className="version-select"
                          value={remoteHost}
                          onChange={(e) => {
                            const value = e.target.value;
                            if (value === CUSTOM_HOST) {
                              setRemoteHostCustom(true);
                              return;
                            }
                            setRemoteHost(value);
                          }}
                        >
                          <option value="">
                            {remoteMode === 'public' ? '默认（127.0.0.1 —— 反向代理在本机时用它）' : '请选择本机地址…'}
                          </option>
                          {localAddrs.map((a) => (
                            <option key={`${a.ip}|${a.iface}`} value={a.ip}>
                              {a.ip} · {a.iface}（{a.note}）
                            </option>
                          ))}
                          <option value={CUSTOM_HOST}>✏️ 手动输入地址…</option>
                        </select>
                      )}
                      {remoteHostCustom && (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => {
                            setRemoteHostCustom(false);
                            if (!localAddrs.some((a) => a.ip === remoteHost)) setRemoteHost('');
                          }}
                        >
                          取消
                        </button>
                      )}
                    </div>
                    <div className="field-hint">
                      {localAddrs.length === 0
                        ? '没检测到可用的本机网卡地址，可用「手动输入」。'
                        : '绑了地址之后本机 127.0.0.1 不再监听；「已就绪」标签与内嵌视图会改用这个地址。'}
                      {remoteMode === 'public' && ' 反向代理在别的机器上时才需要选它。'}
                    </div>
                  </label>

                  <div className="field-hint remote-preview">
                    访问地址：
                    <code className="mono">{remotePreview}</code>
                    {remoteMode === 'lan' && '（同局域网设备用它扫码登录）'}
                    {remoteMode === 'public' && '（对外入口；扫码登录由 DSH 的「远程连接」面板生成）'}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="field">
            <span className="field-label">附加参数 <span className="muted">（可选）</span></span>
            <input
              value={userArgs}
              onChange={(e) => set({ extraArgs: e.target.value })}
              placeholder="其它参数，如 --port 3081"
            />
            <div className="field-hint">
              最终命令示例：
              <code className="mono">{form.pkgMgr === 'local' ? 'npx @deepseek-ai/dsh' : (form.pkgMgr === 'npx' ? 'npx -y' : 'pnpm dlx')} {form.pkgMgr === 'local' ? '' : '@deepseek-ai/dsh@' + (versionMode === 'latest' ? 'latest' : (form.version || '…'))} web{finalExtraArgs ? ' ' + finalExtraArgs : ''}</code>
            </div>
            <div className="field-hint">
              远程访问的 <code className="mono">--host</code> / <code className="mono">--public-url</code> /{' '}
              <code className="mono">--trusted-host</code> 由上面的区块生成，这里不用重复填。
            </div>
          </div>

          <div className="form-autostart">
            <Switch
              checked={noOpen}
              onChange={setNoOpen}
            />
            <span>
              启动时不自动打开浏览器
              <span className="muted">（--no-open：DSH 启动后不弹浏览器，由启动器自己管内嵌视图 / 卡片「已就绪」标签打开）</span>
            </span>
          </div>
          </>
          )}

          {/* 源码启动：初始化 / 构建 / 启动命令（默认 pnpm install / pnpm run build / pnpm dsh web） */}
          {sourceMode && (
            <>
              <label className="field">
                <span className="field-label">初始化命令 <span className="muted">（「安装到目录」第一步）</span></span>
                <input
                  value={form.initCmd || DEFAULT_SOURCE_INIT}
                  onChange={(e) => set({ initCmd: e.target.value })}
                  placeholder={DEFAULT_SOURCE_INIT}
                />
              </label>
              <label className="field">
                <span className="field-label">构建命令 <span className="muted">（「安装到目录」第二步）</span></span>
                <input
                  value={form.buildCmd || DEFAULT_SOURCE_BUILD}
                  onChange={(e) => set({ buildCmd: e.target.value })}
                  placeholder={DEFAULT_SOURCE_BUILD}
                />
              </label>
              <label className="field">
                <span className="field-label">启动命令</span>
                <input
                  value={form.startCmd || DEFAULT_SOURCE_START}
                  onChange={(e) => set({ startCmd: e.target.value })}
                  placeholder={DEFAULT_SOURCE_START}
                />
                <div className="field-hint">
                  点击实例卡片的「启动」直接执行该命令（默认 <code className="mono">{DEFAULT_SOURCE_START}</code>），可自行修改。
                </div>
              </label>
            </>
          )}

          <div className="form-autostart">
            <Switch
              checked={form.autoStart}
              onChange={(v) => set({ autoStart: v })}
            />
            <span>
              随启动器自动启动此实例
              <span className="muted">（打开 DSH Launcher 时自动拉起）</span>
            </span>
          </div>

          {error && <div className="form-error">{error}</div>}
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={saving || (!sourceMode && versionInvalid)}>
            {saving ? '保存中…' : editing ? '保存修改' : '添加并保存'}
          </button>
        </div>
      </form>
    </div>
  );
}
