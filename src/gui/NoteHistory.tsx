// 版本管理（笔记历史）：列出当前笔记的 Joplin 修订版本，可查看/恢复
// 引擎侧 RevisionService 已实例化；vault relPath → 引擎 id 经 note_engine_id 映射
import React, { useEffect, useState } from 'react';
import { api } from '../ipc';

interface Props {
  relPath: string;
  onClose: () => void;
}

function fmtTime(t: number): string {
  if (!t) return '—';
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function NoteHistory({ relPath, onClose }: Props): React.ReactElement {
  const [engineId, setEngineId] = useState<string | null>(null);
  const [revs, setRevs] = useState<{ id: string; time: number }[] | null>(null);
  const [viewIndex, setViewIndex] = useState<number | null>(null);
  const [viewBody, setViewBody] = useState<{ title: string; body: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const { id } = await api.noteEngineId(relPath);
        setEngineId(id);
        if (!id) {
          setError('该条目不是笔记（无引擎映射）');
          setRevs([]);
          return;
        }
        const { revs } = await api.noteRevisions(id);
        setRevs(revs);
      } catch (e) {
        setError((e as Error).message);
      }
    })();
  }, [relPath]);

  const view = async (index: number) => {
    if (!engineId) return;
    try {
      setBusy(true);
      const out = await api.noteRevisionBody(engineId, index);
      setViewIndex(index);
      setViewBody(out);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const restore = async (index: number) => {
    if (!engineId || !revs) return;
    const reverseIndex = revs.length - 1 - index; // 0 = 最新一版
    if (!window.confirm(`将笔记恢复到 ${fmtTime(revs[index]?.time ?? 0)} 的版本？（当前内容会先存入历史，可再次恢复）`)) return;
    try {
      setBusy(true);
      await api.noteRestoreRevision(engineId, reverseIndex);
      setError(null);
      setViewIndex(null);
      setViewBody(null);
      const { revs } = await api.noteRevisions(engineId);
      setRevs(revs);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="hist-overlay" onMouseDown={onClose}>
      <div className="hist-panel" onMouseDown={(e) => e.stopPropagation()}>
        <div className="hist-head">
          <span className="hist-title">版本历史 · {relPath}</span>
          <button className="no-drag" onClick={onClose}>关闭</button>
        </div>
        {error && <div className="hist-error">{error}</div>}
        <div className="hist-body">
          <div className="hist-list">
            {revs === null && <div className="hist-empty">加载中…</div>}
            {revs?.length === 0 && <div className="hist-empty">暂无历史版本（每次保存/同步会自动留档）</div>}
            {revs?.map((r, i) => (
              <div key={r.id} className={`hist-row ${viewIndex === i ? 'active' : ''}`} onClick={() => void view(i)}>
                <span className="hist-time">{fmtTime(r.time)}</span>
                <button
                  className="no-drag hist-restore"
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void restore(i);
                  }}
                >
                  恢复
                </button>
              </div>
            ))}
          </div>
          <div className="hist-view">
            {viewBody ? (
              <>
                <div className="hist-view-title">{viewBody.title || '（无标题）'}</div>
                <pre className="hist-view-body">{viewBody.body}</pre>
              </>
            ) : (
              <div className="hist-empty">点击左侧版本查看内容</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
