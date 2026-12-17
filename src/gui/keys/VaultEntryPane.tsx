// 主窗口编辑区的凭据详情：类型徽标 + 字段默认打码（敏感字段），可显示 / 复制；链接字段点开即跳浏览器；可切换到编辑表单
import React, { useCallback, useEffect, useState } from 'react';
import { api, type VaultEntryT } from '../../ipc';
import { EntryEditor } from './EntryEditor';
import { copyToClipboard, inferKind, kindDef, linkify, maskSecret, urlOfField } from './vaultShared';

function fmtDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function VaultEntryPane(p: {
  id: string;
  groups: string[];
  onClose: () => void;
  onChanged: () => void;
  showToast: (m: string) => void;
}): React.ReactElement {
  const [entry, setEntry] = useState<VaultEntryT | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [revealed, setRevealed] = useState<Record<number, boolean>>({});

  const load = useCallback(async () => {
    setError(null);
    try {
      setEntry(await api.lockboxRead(p.id));
    } catch (e) {
      setEntry(null);
      setError((e as Error).message);
    }
  }, [p.id]);

  useEffect(() => {
    setEditing(false);
    setRevealed({});
    void load();
  }, [load]);

  const copy = (text: string, what: string) => void copyToClipboard(text).then(() => p.showToast(`已复制${what}`));

  if (error) {
    return (
      <div className="editor-empty">
        <div>{error}</div>
        <button className="lp-btn" style={{ marginTop: 12 }} onClick={p.onClose}>关闭</button>
      </div>
    );
  }
  if (!entry) return <div className="editor-empty">加载中…</div>;

  if (editing) {
    return (
      <div className="kv-pane">
        <div className="ed-head">
          <div className="ed-title">🔐 编辑凭据</div>
          <div className="ed-meta">
            <span className="right">
              <button onClick={() => { setEditing(false); setError(null); }}>取消</button>
            </span>
          </div>
        </div>
        <div className="kv-pane-body">
          <EntryEditor
            initial={entry}
            groups={p.groups}
            onError={setError}
            onCancel={() => setEditing(false)}
            onSaved={(e) => {
              setEntry(e);
              setEditing(false);
              setError(null);
              p.onChanged();
              p.showToast('已保存');
            }}
          />
          {error && <div className="kp-error">{error}</div>}
        </div>
      </div>
    );
  }

  const primary = entry.fields.find((f) => f.secret && f.v);
  const kind = kindDef(inferKind(entry));
  return (
    <div className="kv-pane">
      <div className="ed-head">
        <div className="ed-title">
          <span className="kv-kind" title="凭据类型（编辑里可改）">
            <i>{kind.icon}</i>
            {kind.label}
          </span>
          {entry.title}
        </div>
        <div className="ed-meta">
          <span>{entry.group}</span>
          <span>更新于 {fmtDate(entry.updatedAt)}</span>
          <span className="right">
            {primary && <button title="复制密码到剪贴板" onClick={() => copy(primary.v, '密码')}>⧉ 复制密码</button>}
            <button title="编辑这条凭据" onClick={() => setEditing(true)}>编辑</button>
            <button title="关闭（回到笔记）" onClick={p.onClose}>关闭</button>
          </span>
        </div>
      </div>
      <div className="kv-pane-body">
        {entry.fields.length === 0 && <div className="card-empty">这条凭据还没有字段，点「编辑」添加</div>}
        {entry.fields.map((f, i) => {
          const shown = !f.secret || revealed[i];
          // 链接字段（含旧版导入时被标成敏感的「网址」字段）始终按链接展示——网址本身不是密码
          const url = urlOfField(f);
          return (
            <div className="kv-row" key={i}>
              <span className="kv-k">{f.k}</span>
              <span className={'kv-v' + (f.secret ? ' secret' : '')}>
                {url ? (
                  <a href={url} title={`${url}（在浏览器中打开）`} onClick={(ev) => { ev.preventDefault(); void api.openExternal(url); }}>
                    {f.v} ↗
                  </a>
                ) : (
                  shown || !f.v ? f.v : maskSecret(f.v)
                )}
              </span>
              <span className="kv-ops">
                {f.secret && (
                  <button title={shown ? '隐藏' : '显示'} onClick={() => setRevealed((r) => ({ ...r, [i]: !r[i] }))}>
                    {shown ? '🙈' : '👁'}
                  </button>
                )}
                <button title="复制" onClick={() => copy(f.v, f.k)}>⧉</button>
              </span>
            </div>
          );
        })}
        {entry.notes && (
          <pre className="kv-notes-view">
            {linkify(entry.notes).map((part, i) =>
              typeof part === 'string' ? (
                part
              ) : (
                <a key={i} href={part.url} title={`${part.url}（在浏览器中打开）`} onClick={(ev) => { ev.preventDefault(); void api.openExternal(part.url); }}>
                  {part.url} ↗
                </a>
              ),
            )}
          </pre>
        )}
        <div className="ed-status">
          <span>{entry.fields.length} 个字段 · AES-256 加密保存在本机</span>
          <span className="right">密码默认打码；点 👁 显示，点 ⧉ 复制；链接点开在浏览器中打开</span>
        </div>
      </div>
    </div>
  );
}
