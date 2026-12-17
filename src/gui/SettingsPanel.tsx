// 设置面板（v4.1）：外观（深浅色/跟随系统 + accent 三色）/ 同步（含自动同步间隔）
// / 数据目录（查看 + 一键迁移，TODO 2.2）/ AI 配置（从 AiCard 收编）/ MCP（v4.5：其它 Agent 经 MCP 读写笔记）/ 关于。
// 数据落主进程 app-settings.json（settings_get/set）；主题立即生效并广播卡片窗换肤。
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../ipc';
import type { AppSettingsT, McpStatusT, ThemePref, VaultStatusT } from '../ipc';
import type { AccentMode } from './Toolbar';
import { SyncPanel } from './SyncPanel';

/** 「关于」页里的保险库摘要：是否已设置主口令 / 找回邮箱 / 当前是否解锁，并提供凭据面板入口 */
function VaultSummary(): React.ReactElement {
  const [st, setSt] = useState<VaultStatusT | null>(null);
  useEffect(() => {
    void api.lockboxStatus().then(setSt).catch(() => undefined);
  }, []);
  return (
    <div className="settings-kv">
      <span className="k">保险库 / 邮箱找回</span>
      <span className="v">
        {st === null
          ? '…'
          : st.configured
            ? `已设置主口令${st.email ? ` · 找回邮箱 ${st.email}` : ' · 未设置找回邮箱'}${st.unlocked ? ' · 当前已解锁' : ' · 当前已锁定'}${st.entryCount !== null ? ` · ${st.entryCount} 条凭据` : ''}`
            : '尚未设置（凭据等私密内容用主口令加密保存，忘记口令可经邮箱找回）'}
        <button style={{ marginLeft: 8 }} onClick={() => void api.launchpadOpen('keys')}>打开凭据面板</button>
      </span>
    </div>
  );
}

type Tab = 'appearance' | 'sync' | 'data' | 'ai' | 'mcp' | 'about';

const TABS: { id: Tab; label: string }[] = [
  { id: 'appearance', label: '外观' },
  { id: 'sync', label: '同步' },
  { id: 'data', label: '数据目录' },
  { id: 'ai', label: 'AI' },
  { id: 'mcp', label: 'MCP' },
  { id: 'about', label: '关于' },
];

/** MCP 服务页：开关 / 端口 / 只读 / 访问令牌 / 接入配置。其它 Agent（Claude Code、Cursor 等）经 MCP 读写笔记；
 *  保险库凭据与私密笔记本等加密内容不通过 MCP 开放（主进程路径守卫强制）。 */
const MCP_TOOL_NAMES = ['list_notes', 'read_note', 'search_notes', 'write_note', 'append_note', 'create_note', 'rename_note', 'move_entry', 'delete_note', 'create_folder', 'rename_folder', 'delete_folder', 'todo_list', 'todo_add', 'todo_toggle', 'vault_status'];

function McpPanel(p: { showToast: (m: string) => void }): React.ReactElement {
  const [st, setSt] = useState<McpStatusT | null>(null);
  const [portDraft, setPortDraft] = useState('');
  const [showToken, setShowToken] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const s = await api.mcpStatus();
      setSt(s);
      setPortDraft(String(s.port));
    } catch {
      /* 还没就绪：面板下次打开再取 */
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const apply = async (patch: { enabled?: boolean; port?: number; readOnly?: boolean }) => {
    try {
      const s = await api.mcpSet(patch);
      setSt(s);
      setPortDraft(String(s.port));
    } catch (e) {
      p.showToast('MCP 设置失败：' + (e as Error).message);
    }
  };
  const copy = async (text: string, what: string) => {
    try {
      await api.clipboard(text);
      p.showToast(`${what}已复制`);
    } catch (e) {
      p.showToast('复制失败：' + (e as Error).message);
    }
  };
  const url = st ? st.url ?? `http://127.0.0.1:${st.port}/mcp` : '';
  const token = st?.token ?? '';
  const configJson = st
    ? JSON.stringify({ mcpServers: { minddock: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)
    : '';
  const statusText = !st
    ? '…'
    : st.running
      ? `运行中 · ${st.url}`
      : st.enabled
        ? `已开启但未在监听${st.error ? `：${st.error}` : ''}`
        : '已关闭';

  return (
    <>
      <h3>MCP 服务（让其它 Agent 读写笔记）</h3>
      <div className="settings-card">
        <div className="settings-kv">
          <span className="k">状态</span>
          <span className={'v' + (st && st.enabled && !st.running ? ' err' : '')}>{statusText}</span>
        </div>
        <div className="settings-row">
          <label>
            <input type="checkbox" checked={!!st?.enabled} onChange={(e) => void apply({ enabled: e.target.checked })} />
            启用 MCP 服务（仅监听本机 127.0.0.1，请求必须带访问令牌）
          </label>
        </div>
        <div className="settings-row">
          <span className="settings-sub">端口：</span>
          <input type="number" min={1024} max={65535} value={portDraft} onChange={(e) => setPortDraft(e.target.value)} style={{ width: 96 }} />
          <button
            className="settings-inline-btn"
            disabled={!st || Number(portDraft) === st.port}
            title="端口是启动参数：保存后重启 MindDock 生效"
            onClick={() => {
              const n = Number(portDraft);
              if (!Number.isInteger(n) || n < 1024 || n > 65535) {
                p.showToast('端口须为 1024–65535 的整数');
                return;
              }
              void apply({ port: n });
              p.showToast('端口已保存：重启 MindDock 后生效');
            }}
          >
            保存端口
          </button>
        </div>
        {st?.pendingPort && (
          <div className="settings-msg">端口已改为 {st.port === null ? '' : portDraft}，重启 MindDock 后生效（当前仍监听 {st.url ?? '—'}）。</div>
        )}
        <div className="settings-row">
          <label>
            <input type="checkbox" checked={!!st?.readOnly} onChange={(e) => void apply({ readOnly: e.target.checked })} />
            只读模式（Agent 只能浏览 / 搜索 / 读取，写入类工具一律拒绝）
          </label>
        </div>
      </div>

      <h3>接入</h3>
      <div className="settings-card">
        <div className="settings-sub">
          把下面的地址和访问令牌填进 Agent 的 MCP 配置（Streamable HTTP 传输）。令牌等同于笔记的读写权限，不要外传。
        </div>
        <div className="settings-kv">
          <span className="k">地址</span>
          <span className="v mcp-mono">{url || '…'}</span>
          <button className="settings-inline-btn" disabled={!st} onClick={() => void copy(url, '地址')}>复制</button>
        </div>
        <div className="settings-kv">
          <span className="k">访问令牌</span>
          <span className="v mcp-mono mcp-token" title={st && !st.tokenPersistent ? '系统密钥环不可用：令牌仅在本次运行有效，重启后会变化' : undefined}>
            {token ? (showToken ? token : `${token.slice(0, 6)}${'•'.repeat(12)}${token.slice(-4)}`) : '…'}
          </span>
          <button className="settings-inline-btn" disabled={!st} onClick={() => setShowToken(!showToken)}>{showToken ? '隐藏' : '显示'}</button>
          <button className="settings-inline-btn" disabled={!st} onClick={() => void copy(token, '令牌')}>复制</button>
          <button
            className="settings-inline-btn"
            disabled={!st}
            onClick={() => {
              if (!window.confirm('重新生成访问令牌？旧令牌立即失效，已接入的 Agent 需要更新配置。')) return;
              void api.mcpTokenRegenerate().then((s) => {
                setSt(s);
                p.showToast('已生成新的访问令牌');
              });
            }}
          >
            重新生成
          </button>
        </div>
        <div className="settings-sub">通用 MCP 配置（Cursor / Cline 等支持 http 传输的客户端通用；Claude Code 也可用 <code>claude mcp add --transport http minddock {'{地址}'} --header "Authorization: Bearer {'{令牌}'}"</code>）：</div>
        <pre className="mcp-config">{configJson || '…'}</pre>
        <div className="settings-actions">
          <button disabled={!st} onClick={() => void copy(configJson, '配置')}>复制配置</button>
        </div>
        {!st?.tokenPersistent && st?.enabled && (
          <div className="settings-msg err">系统密钥环（safeStorage）不可用：令牌仅在本次运行期间有效，重启 MindDock 后会变化，需重新配置 Agent。</div>
        )}
      </div>

      <h3>开放范围</h3>
      <div className="settings-card">
        <div className="settings-sub">「全部笔记」里的明文笔记、笔记本与待办。保险库凭据、私密笔记本等加密内容不通过 MCP 开放（主进程强制校验，与是否解锁无关）。</div>
        <div className="mcp-tools">
          {MCP_TOOL_NAMES.map((t) => (
            <code key={t}>{t}</code>
          ))}
        </div>
      </div>
    </>
  );
}

const ACCENTS: { id: AccentMode; color: string; label: string }[] = [
  { id: 'blue', color: '#409cff', label: '蓝' },
  { id: 'pink', color: '#ff6ea6', label: '粉' },
  { id: 'green', color: '#35bd7c', label: '绿' },
];

const SYNC_INTERVALS: { v: number; label: string }[] = [
  { v: 0, label: '关闭（仅手动）' },
  { v: 30, label: '30 秒' },
  { v: 60, label: '1 分钟' },
  { v: 120, label: '2 分钟' },
  { v: 300, label: '5 分钟' },
];

interface Props {
  onClose: () => void;
  themePref: ThemePref;
  onThemePref: (t: ThemePref) => void;
  accent: AccentMode;
  onAccent: (a: AccentMode) => void;
  showToast: (m: string) => void;
}

interface AiConfigT {
  config: { baseUrl: string; model: string; temperature: number; maxRounds: number; allowWrite: boolean; systemExtra: string };
  hasKey: boolean;
  keyHint: string | null;
}

/** 「关于」页里的自动更新：显示当前状态 / 手动检查 / 下载完成后立即重启并安装 */
function UpdaterSection(): React.ReactElement {
  const [st, setSt] = useState<import('../ipc').UpdaterStatusT | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    void api.updaterStatus().then(setSt).catch(() => undefined);
    const off = window.api.onEvent((ev) => {
      if (ev.channel === 'updater:status') setSt((ev.payload ?? null) as import('../ipc').UpdaterStatusT | null);
    }, ['updater:status']);
    return off;
  }, []);
  const check = async () => {
    setBusy(true);
    setMsg(null);
    try {
      setSt(await api.updaterCheck());
    } catch (e) {
      setMsg('检查更新失败：' + (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const install = async () => {
    setMsg(null);
    try {
      const r = await api.updaterInstall();
      if (!r.ok) setMsg(r.error ?? '暂时不能安装更新');
    } catch (e) {
      setMsg('安装更新失败：' + (e as Error).message);
    }
  };
  const text = (() => {
    if (!st) return '…';
    if (!st.supported) return '开发模式（正式安装版启用）';
    if (st.state === 'checking') return '正在检查更新…';
    if (st.state === 'not-available') return '当前已是最新版本';
    if (st.state === 'available' || st.state === 'downloading') return `正在下载新版本 v${st.version ?? ''}：${st.percent}%`;
    if (st.state === 'downloaded') return `新版本 v${st.version ?? ''} 已下载，重启后生效`;
    if (st.state === 'error') return st.message ?? '检查更新失败';
    return '尚未检查';
  })();
  const running = busy || !!st && (st.state === 'checking' || st.state === 'available' || st.state === 'downloading');
  return (
    <>
      <div className="settings-kv"><span className="k">自动更新</span><span className="v">{text}</span></div>
      <div className="settings-kv"><span className="k">上次检查</span><span className="v">{st?.lastCheck ? new Date(st.lastCheck).toLocaleString() : '—'}</span></div>
      {st?.supported && (
        <div className="settings-actions">
          <button disabled={running} onClick={() => void check()}>检查更新</button>
          {st.state === 'downloaded' && (
            <button className="primary" onClick={() => void install()}>立即重启并安装</button>
          )}
        </div>
      )}
      <div className="settings-sub">正式安装版启动后自动检查更新（每 4 小时一次），发现新版本自动下载，退出时自动安装。</div>
      {msg && <div className="settings-msg err">{msg}</div>}
    </>
  );
}

export function SettingsPanel(p: Props): React.ReactElement {
  const [tab, setTab] = useState<Tab>('appearance');
  const [appSettings, setAppSettings] = useState<AppSettingsT | null>(null);
  const [vault, setVault] = useState<{ initialized: boolean; root: string; noteCount: number; folderCount: number; resourceCount: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [dataMsg, setDataMsg] = useState<string | null>(null);
  const [ai, setAi] = useState<AiConfigT | null>(null);
  const [aiKey, setAiKey] = useState('');
  const [info, setInfo] = useState<{ version: string; platform: string; dataDir: string } | null>(null);

  useEffect(() => {
    void api.settingsGet().then(setAppSettings);
    void api.vaultStatus().then(setVault);
    void api.aiConfigGet().then(setAi);
    void api.appInfo().then(setInfo);
  }, []);

  const patch = useCallback(async (part: Partial<AppSettingsT>) => {
    try {
      const next = await api.settingsSet(part);
      setAppSettings(next);
    } catch (e) {
      p.showToast('设置保存失败：' + (e as Error).message);
    }
  }, [p]);

  const changeTheme = (t: ThemePref) => {
    p.onThemePref(t); // App 侧落 localStorage + settings_set（含 nativeTheme/窗口底色/广播）
  };

  // —— 数据目录迁移（复制即备份：旧目录原样保留，校验不过不切换）——
  const migrate = async () => {
    setDataMsg(null);
    const target = await api.vaultChooseDir();
    if (!target) return;
    if (!window.confirm(`确认把数据目录迁移到：\n${target}\n\n将完整复制当前目录并重建索引，旧目录原样保留。`)) return;
    setBusy(true);
    setDataMsg('迁移中…（复制 → 校验 → 换根重建）');
    try {
      const r = await api.vaultMigrate(target);
      setVault(await api.vaultStatus());
      setDataMsg(`迁移完成：${r.files} 个文件（${(r.bytes / 1024 / 1024).toFixed(1)} MB）→ ${r.root}，笔记 ${r.noteCount} 条。旧目录未删除。`);
    } catch (e) {
      setDataMsg('迁移失败：' + (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const saveAi = async () => {
    if (!ai) return;
    try {
      await api.aiConfigSet({ ...ai.config });
      setAi(await api.aiConfigGet());
      p.showToast('AI 配置已保存');
    } catch (e) {
      p.showToast('AI 配置保存失败：' + (e as Error).message);
    }
  };

  return (
    <div className="hist-overlay" onClick={p.onClose}>
      <div className="settings-panel" onClick={(e) => e.stopPropagation()}>
        <div className="settings-head">
          <span>设置</span>
          <span className="spacer" />
          <button onClick={p.onClose}>关闭</button>
        </div>
        <div className="settings-body">
          <nav className="settings-nav">
            {TABS.map((t) => (
              <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
          </nav>
          <div className="settings-page">
            {tab === 'appearance' && (
              <>
                <h3>外观</h3>
                <div className="settings-card">
                  <div className="settings-row">
                    <span className="settings-sub">深浅色：</span>
                    {([
                      ['light', '浅色'],
                      ['dark', '深色'],
                      ['system', '跟随系统'],
                    ] as [ThemePref, string][]).map(([v, label]) => (
                      <label key={v}>
                        <input type="radio" checked={p.themePref === v} onChange={() => changeTheme(v)} />
                        {label}
                      </label>
                    ))}
                  </div>
                  <div className="settings-row">
                    <span className="settings-sub">主题色：</span>
                    {ACCENTS.map((a) => (
                      <button
                        key={a.id}
                        className={`settings-swatch ${p.accent === a.id ? 'active' : ''}`}
                        style={{ background: a.color }}
                        title={a.label}
                        onClick={() => p.onAccent(a.id)}
                      />
                    ))}
                  </div>
                  <div className="settings-sub">深浅色即时生效于主窗口、卡片窗口与编辑器；「跟随系统」随 Windows 深浅色自动切换。</div>
                </div>
              </>
            )}

            {tab === 'sync' && (
              <>
                <h3>自动同步（三端准实时）</h3>
                <div className="settings-card">
                  <div className="settings-row">
                    <span className="settings-sub">定时轮询拉取：</span>
                    <select
                      value={appSettings?.autoSyncSec ?? 0}
                      onChange={(e) => void patch({ autoSyncSec: Number(e.target.value) })}
                    >
                      {SYNC_INTERVALS.map((it) => (
                        <option key={it.v} value={it.v}>{it.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className="settings-row">
                    <label>
                      <input
                        type="checkbox"
                        checked={!!appSettings?.autoSyncOnOutgoing}
                        onChange={(e) => void patch({ autoSyncOnOutgoing: e.target.checked })}
                      />
                      本地改动后自动同步上行（对账有变更即推送 NAS）
                    </label>
                  </div>
                  <div className="settings-sub">
                    说明：Joplin Server 无推送通道，「准实时」= 本地改动秒级上行 + 定时轮询拉回；移动端默认只同步文档与目录结构，文件按需下载。
                  </div>
                </div>
                <h3>同步目标</h3>
                <SyncPanel embedded onClose={p.onClose} />
              </>
            )}

            {tab === 'data' && (
              <>
                <h3>数据目录</h3>
                <div className="settings-card">
                  <div className="settings-kv"><span className="k">当前目录</span><span className="v">{vault?.root || '（未初始化）'}</span></div>
                  <div className="settings-kv">
                    <span className="k">内容</span>
                    <span className="v">笔记 {vault?.noteCount ?? 0} 条 · 笔记本 {vault?.folderCount ?? 0} 个 · 附件 {vault?.resourceCount ?? 0} 个</span>
                  </div>
                  <div className="settings-actions">
                    <button className="primary" disabled={busy} onClick={() => void migrate()}>更换数据目录…</button>
                  </div>
                  <div className="settings-sub">
                    全局唯一数据目录：用户数据留在顶层——全部笔记 / 截图 / 保险库 / 待办 / 密钥 / 导航；
                    缓存、日志、索引、数据库、配置、AI 会话统一收在「系统/」子文件夹（程序数据，不属于用户数据，可整体删除重建）。
                  </div>
                  <div className="settings-sub">
                    一键迁移 = 完整复制笔记到新目录（复制即备份）→ 逐文件校验 → 切换根并重建索引 → 程序数据在下次启动时随迁；校验不过绝不切换。
                  </div>
                  {dataMsg && <div className={`settings-msg ${dataMsg.startsWith('迁移失败') ? 'err' : ''}`}>{dataMsg}</div>}
                </div>
              </>
            )}

            {tab === 'ai' && ai && (
              <>
                <h3>AI 助手（BYOK）</h3>
                <div className="settings-card">
                  <div className="ai-grid">
                    <label>接口地址</label>
                    <input value={ai.config.baseUrl} onChange={(e) => setAi({ ...ai, config: { ...ai.config, baseUrl: e.target.value } })} placeholder="https://api.openai.com/v1" />
                    <label>模型</label>
                    <input value={ai.config.model} onChange={(e) => setAi({ ...ai, config: { ...ai.config, model: e.target.value } })} />
                    <label>温度</label>
                    <input type="number" step="0.1" min="0" max="2" value={ai.config.temperature} onChange={(e) => setAi({ ...ai, config: { ...ai.config, temperature: Number(e.target.value) } })} />
                    <label>最大轮数</label>
                    <input type="number" min="1" max="40" value={ai.config.maxRounds} onChange={(e) => setAi({ ...ai, config: { ...ai.config, maxRounds: Number(e.target.value) } })} />
                    <label>允许写入</label>
                    <label>
                      <input type="checkbox" checked={ai.config.allowWrite} onChange={(e) => setAi({ ...ai, config: { ...ai.config, allowWrite: e.target.checked } })} />
                      允许 AI 写入笔记（每次写入留快照可撤销）
                    </label>
                    <label>附加指令</label>
                    <textarea rows={3} value={ai.config.systemExtra} onChange={(e) => setAi({ ...ai, config: { ...ai.config, systemExtra: e.target.value } })} />
                    <label>API Key</label>
                    <div className="settings-row">
                      <input
                        type="password"
                        style={{ flex: 1, minWidth: 180 }}
                        placeholder={ai.hasKey ? `已设置（${ai.keyHint ?? '已隐藏'}）` : '未设置'}
                        value={aiKey}
                        onChange={(e) => setAiKey(e.target.value)}
                      />
                      <button onClick={() => { if (aiKey) { void api.aiKeySet(aiKey).then(() => { setAiKey(''); void api.aiConfigGet().then(setAi); p.showToast('Key 已加密保存'); }); } }}>设置 Key</button>
                      {ai.hasKey && <button onClick={() => void api.aiKeyClear().then(() => api.aiConfigGet().then(setAi))}>清除</button>}
                    </div>
                  </div>
                  <div className="settings-actions">
                    <button className="primary" onClick={() => void saveAi()}>保存配置</button>
                  </div>
                  <div className="settings-sub">Key 经 Electron safeStorage 加密存储，不落明文；加密笔记本（保险库）不进入 AI 上下文。</div>
                </div>
              </>
            )}

            {tab === 'mcp' && <McpPanel showToast={p.showToast} />}

            {tab === 'about' && info && (
              <>
                <h3>关于 MindDock 知坞</h3>
                <div className="settings-card">
                  <div className="settings-kv"><span className="k">版本</span><span className="v">v{info.version}</span></div>
                  <UpdaterSection />
                  <div className="settings-kv"><span className="k">平台</span><span className="v">{info.platform}</span></div>
                  <VaultSummary />
                  <div className="settings-sub">明文笔记工作台 · 引擎内核 @joplin/lib。全局只有一个数据目录（「数据目录」标签页），支持一键迁移；Vault 明文目录为唯一事实源，索引层可随时重建。</div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
