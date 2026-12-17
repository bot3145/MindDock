import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../ipc';

interface Props {
  onClose?: () => void;
  /** 内嵌模式（v4.1 设置面板「同步」分区复用）：只渲染表单体，不带弹层外框 */
  embedded?: boolean;
}

interface SyncCfg { targetId: number; path: string; username: string }
type Targets = { none: number; filesystem: number; joplinServer: number };
type Mode = 'none' | 'filesystem' | 'joplinServer';

// 同步面板（M2 状态可视化）：配置完成后只显示「已配置摘要 + 立即同步」，点「修改配置」才展开表单
export function SyncPanel({ onClose, embedded = false }: Props): React.ReactElement {
  const [targets, setTargets] = useState<Targets | null>(null);
  const [cfg, setCfg] = useState<SyncCfg | null>(null);
  const [editing, setEditing] = useState(false);
  const [mode, setMode] = useState<Mode>('joplinServer');
  const [url, setUrl] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fsPath, setFsPath] = useState('');
  const [status, setStatus] = useState<{ state: string; lastTime: number; error: string | null } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const prefill = useCallback((c: SyncCfg, t: Targets) => {
    if (c.targetId === t.filesystem) {
      setMode('filesystem');
      setFsPath(c.path);
    } else if (c.targetId === t.joplinServer) {
      setMode('joplinServer');
      setUrl(c.path);
      setEmail(c.username);
      setPassword('');
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const t = await api.syncTargets();
      setTargets(t);
      const c = await api.syncConfigGet();
      setCfg(c);
      // 已配置：收起表单，只在点「修改配置」时展开；未配置：直接展开表单
      if (c.targetId === t.none) {
        setEditing(true);
      } else {
        prefill(c, t);
        setEditing(false);
      }
    })();
    void api.syncStatus().then(setStatus);
    const off = window.api.onEvent((ev) => {
      if (ev.channel === 'sync:status') {
        setStatus((ev.payload ?? {}) as { state: string; lastTime: number; error: string | null });
      }
    }, ['sync:status']);
    return off;
  }, [prefill]);

  const configured = !!(cfg && targets && cfg.targetId !== targets.none);

  const apply = useCallback(async () => {
    if (!targets) return;
    setMsg(null);
    try {
      let nextMode: Mode = mode;
      if (mode === 'joplinServer') {
        const keepPassword = !!(cfg && cfg.targetId === targets.joplinServer);
        if (!url.trim() || !email.trim() || (!password && !keepPassword)) {
          setMsg('请填写 URL / 邮箱 / 密码');
          return;
        }
        const config: Record<string, string> = {
          'sync.9.path': url.trim(), // lib 读 sync.9.path（非 url）
          'sync.9.username': email.trim(),
        };
        if (password) config['sync.9.password'] = password;
        await api.syncConfigure(targets.joplinServer, config);
        setMsg('已配置 Joplin Server 同步目标');
      } else if (mode === 'filesystem') {
        if (!fsPath.trim()) {
          setMsg('请选择本地目录');
          return;
        }
        await api.syncConfigure(targets.filesystem, { 'sync.2.path': fsPath.trim() });
        setMsg('已配置本地目录同步目标');
      } else {
        await api.syncConfigure(targets.none, {});
        nextMode = 'none';
        setMsg('已关闭同步');
      }
      setPassword('');
      const c = await api.syncConfigGet();
      setCfg(c);
      if (nextMode === 'none') {
        setEditing(true); // 关闭同步后没有可收起的配置
      } else {
        prefill(c, targets);
        setEditing(false); // 保存成功后收起表单
      }
    } catch (e) {
      setMsg(String((e as Error).message));
    }
  }, [targets, mode, url, email, password, fsPath, cfg, prefill]);

  const syncNow = async () => {
    setSyncing(true);
    setMsg(null);
    try {
      const r = await api.syncNow();
      setMsg(r.ok ? '同步完成' : `同步失败：${r.error ?? ''}`);
    } catch (e) {
      setMsg(String((e as Error).message));
    } finally {
      setSyncing(false);
    }
  };

  const chooseDir = async () => {
    const d = await api.vaultChooseDir();
    if (d) {
      setFsPath(d);
      setMode('filesystem');
    }
  };

  const stateText = syncing ? '同步中…' : status?.state === 'succeeded' ? '上次同步成功' : status?.state === 'error' ? '上次同步失败' : status?.state === 'syncing' ? '同步中…' : status?.state === 'disabled' ? '未启用' : '就绪';
  const lastTime = status && status.lastTime > 0 ? new Date(status.lastTime).toLocaleString() : '从未';
  // 已配置好只显示连接状态，不把服务器地址 / 账号邮箱摆出来（点「修改配置」才展开）
  const summary = !cfg || !targets ? '' : cfg.targetId === targets.joplinServer ? '已连接 Joplin Server' : cfg.targetId === targets.filesystem ? '本地目录同步' : '未启用同步';

  const body = (
    <>
      {configured && !editing && (
        <div className="sync-configured">
          <div className="sync-summary">{summary}</div>
          <div className="sync-actions">
            <button onClick={() => void syncNow()} disabled={syncing}>
              {syncing ? '同步中…' : '立即同步'}
            </button>
            <button onClick={() => setEditing(true)}>修改配置</button>
          </div>
        </div>
      )}

      {!configured || editing ? (
        <>
          <div className="sync-modes">
            <label>
              <input type="radio" checked={mode === 'joplinServer'} onChange={() => setMode('joplinServer')} />
              Joplin Server
            </label>
            <label>
              <input type="radio" checked={mode === 'filesystem'} onChange={() => setMode('filesystem')} />
              本地目录
            </label>
            <label>
              <input type="radio" checked={mode === 'none'} onChange={() => setMode('none')} />
              关闭同步
            </label>
          </div>

          {mode === 'joplinServer' && (
            <div className="sync-fields">
              <input placeholder="服务器 URL（如 https://joplin.example.com）" value={url} onChange={(e) => setUrl(e.target.value)} />
              <input placeholder="邮箱 / 用户名" value={email} onChange={(e) => setEmail(e.target.value)} />
              <input
                type="password"
                placeholder={configured && cfg?.targetId === targets?.joplinServer ? '密码（留空则保持原密码）' : '密码'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          )}
          {mode === 'filesystem' && (
            <div className="sync-fields sync-dir-row">
              <input placeholder="同步目录" value={fsPath} onChange={(e) => setFsPath(e.target.value)} />
              <button onClick={() => void chooseDir()}>选择…</button>
            </div>
          )}

          <div className="sync-actions">
            <button className="primary" onClick={() => void apply()}>
              保存配置
            </button>
            {configured && (
              <button onClick={() => { prefill(cfg as SyncCfg, targets as Targets); setEditing(false); setMsg(null); }}>取消</button>
            )}
          </div>
        </>
      ) : null}

      <div className={`sync-status ${status?.state === 'error' ? 'err' : ''}`}>
        状态：{stateText} · 上次同步时间：{lastTime}
        {status?.error && <div className="sync-error">错误：{status.error}</div>}
      </div>
      {msg && <div className="assets-msg">{msg}</div>}
    </>
  );

  if (embedded) return <div className="sync-body">{body}</div>;

  return (
    <div className="search-overlay" onClick={onClose}>
      <div className="sync-panel" onClick={(e) => e.stopPropagation()}>
        <div className="sync-head">
          <span>同步设置</span>
          <span className="spacer" />
          <button onClick={onClose}>关闭</button>
        </div>
        {body}
      </div>
    </div>
  );
}
