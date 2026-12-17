import React, { useState } from 'react';
import { api } from '../ipc';

interface Props {
  onClose: () => void;
  onOpenNote: (relPath: string) => void;
}

export function SearchPanel({ onClose, onOpenNote }: Props): React.ReactElement {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<{ relPath: string; title: string; snippet: string }[]>([]);

  const doSearch = async (q: string) => {
    setQuery(q);
    if (!q.trim()) {
      setHits([]);
      return;
    }
    const r = await api.search(q);
    setHits(r.hits);
  };

  return (
    <div className="search-overlay" onClick={onClose}>
      <div className="search-panel pop-in" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus
          style={{ transformOrigin: 'top right' }}
          className="search-input"
          placeholder="全文搜索（Vault 明文）…"
          value={query}
          onChange={(e) => void doSearch(e.target.value)}
        />
        <div className="search-hits">
          {hits.map((h) => (
            <div key={h.relPath} className="search-hit" onClick={() => onOpenNote(h.relPath)}>
              <div className="t">{h.title}</div>
              <div className="s" dangerouslySetInnerHTML={{ __html: h.snippet }} />
              <div className="p">{h.relPath}</div>
            </div>
          ))}
          {query && hits.length === 0 && <div className="notes-empty">无结果</div>}
        </div>
        <div className="search-foot">Esc 关闭 · Enter 打开第一条</div>
      </div>
    </div>
  );
}
