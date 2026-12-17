import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../ipc';
import { CardFrame } from './CardFrame';

interface NavLinkT {
  label: string;
  url: string;
}
interface NavGroupT {
  title: string;
  links: NavLinkT[];
}

// 导航卡：读 MindDock/导航.md（minddock: nav, groups:[{title,links:[{label,url}]}]），点击 openExternal
export function NavCard(): React.ReactElement {
  const [groups, setGroups] = useState<NavGroupT[]>([]);

  const reload = useCallback(async () => {
    try {
      const r = await api.cardsNavGroups();
      setGroups(r.groups);
    } catch {
      setGroups([]);
    }
  }, []);

  useEffect(() => {
    void reload();
    const off = window.api.onEvent((ev) => {
      if (ev.channel === 'vault:changed') void reload();
    }, ['vault:changed']);
    return off;
  }, [reload]);

  return (
    <CardFrame title="导航" kind="nav" className="nav-card">
      <div className="nav-body">
        {groups.length === 0 && (
          <div className="card-empty">
            在 Vault 创建 <b>MindDock/导航.md</b>：
            <pre>{'---\nminddock: nav\ngroups:\n  - title: 常用\n    links:\n      - label: GitHub\n        url: https://github.com\n---'}</pre>
          </div>
        )}
        {groups.map((g) => (
          <div key={g.title} className="nav-group">
            <div className="nav-group-title">{g.title}</div>
            {g.links.map((l) => (
              <div key={l.url + l.label} className="nav-link no-drag" onClick={() => void api.openExternal(l.url)}>
                <span className="nav-dot" />
                {l.label}
              </div>
            ))}
          </div>
        ))}
      </div>
    </CardFrame>
  );
}
