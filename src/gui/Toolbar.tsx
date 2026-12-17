import React from 'react';
import { api } from '../ipc';
import brandIcon from '../assets/brand-128.png';
import type { ThemeMode } from '../App';
import type { SyncStatusT } from '../ipc';

// 标题栏 v4.1.1（设计稿 v3 落地）：
// 品牌区（图标+名+工作台副标）| 居中搜索胶囊（Ctrl+P）| 同步状态 + 图标钮（截图/长图/卡片/AI/主题/设置）
// ＋笔记/＋笔记本 → 侧栏顶部；保存/重命名/删除/版本 → 编辑器头
export type AccentMode = 'blue' | 'pink' | 'green';

/** 带文字的入口按钮的固定宽度（与 styles.css 里 .tb-card 的 width 保持一致） */
const TB_CARD_W = 58;

// 工作区页面入口（紧随搜索框右侧）：笔记本 / 应用 / 网站 / 凭据 在主窗口工具栏以下的工作区内切换，不是弹窗。
// 名称统一两个字；「笔记本」= 回到笔记界面（侧栏 + 编辑器），其余三页打开时它代替原来的收起入口。
// Dock / AI 仍是桌面卡片，留在右侧操作区（.tb-actions）。
const WORKSPACE_PAGES: { kind: 'apps' | 'nav' | 'keys'; label: string; glyph: string; tip: string }[] = [
  { kind: 'apps', label: '应用', glyph: '▦', tip: '应用导航（按分类浏览并启动应用）' },
  { kind: 'nav', label: '网站', glyph: '◎', tip: '网站导航（书签分组，点击打开网站）' },
  { kind: 'keys', label: '凭据', glyph: '⚿', tip: '凭据 · 保险库（主口令加密保存，忘记口令可经邮箱找回）' },
];

// 桌面卡片入口：每张卡一个独立按钮，直接展开（不再折叠进一个下拉菜单）。
// 图标用统一字形，label 进 title 与悬浮名。
const CARDS: { kind: string; label: string; glyph: string }[] = [
  { kind: 'clock', label: '日历', glyph: '◷' },
];
// 注：应用导航 / 网站导航已改为全屏 Launchpad（Dock ▦ 与 导航磁贴入口），不再是卡片

interface Props {
  /** 当前打开的工作区页面；null = 显示笔记工作区 */
  page: 'apps' | 'nav' | 'keys' | null;
  /** 切换工作区页面：点当前页收起，点其它页切换 */
  onTogglePage: (kind: 'apps' | 'nav' | 'keys') => void;
  /** 回到笔记界面（收起所有工作区页面） */
  onShowNotes: () => void;
  onSearch: () => void;
  onOpenSync: () => void;
  onOpenSettings: () => void;
  syncState: SyncStatusT | null;
  theme: ThemeMode;
  onTheme: (t: ThemeMode) => void;
  showToast: (m: string) => void;
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function Toolbar(p: Props): React.ReactElement {
  // 紧凑模式：工具栏放不下全部内容（scrollWidth > clientWidth）时，带文字的入口收成纯图标。
  // 只在「是否放得下」翻转时改状态，避免 ResizeObserver ↔ 布局互相触发。
  const ref = React.useRef<HTMLElement | null>(null);
  const [compact, setCompact] = React.useState(false);
  // 无边框窗口：跟随主进程广播的最大化状态切换「最大化 / 还原」图标
  const [maximized, setMaximized] = React.useState(false);
  React.useEffect(() => {
    const off = window.api.onEvent((ev) => {
      if (ev.channel === 'window:maximized-changed') {
        setMaximized(!!(ev.payload as { maximized?: boolean } | undefined)?.maximized);
      }
    }, ['window:maximized-changed']);
    return off;
  }, []);
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 滞回：进入紧凑的阈值比退出的高 24px，避免临界宽度下来回抖动
    const EDGE = 24;
    /** 自然宽度 = 各子项「内容宽度」之和 + 间距与内边距（不依赖 scrollWidth：溢出的子项不会撑开它） */
    const naturalWidth = (): number => {
      const was = el.classList.contains('compact');
      if (was) el.classList.remove('compact');
      const cs = getComputedStyle(el);
      const gap = parseFloat(cs.columnGap || cs.gap) || 0;
      const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      let w = pad;
      const kids = Array.from(el.children) as HTMLElement[];
      kids.forEach((k, i) => {
        // 每个子项取「内容需要的宽度」：
        //  · 不伸缩的子项（品牌区 / 搜索框 / 操作区 / 窗口按钮）= 压缩后的实际宽度与内容宽度取大者
        //  · 会伸展的子项（.tb-launch 吸收剩余宽度）= 其内容宽度之和 —— 它的实际宽度恒等于剩余空间，
        //    若按实际宽度计，量出的需求永远约等于可用宽度，紧凑模式将无法退出
        let kw: number;
        if (k.classList.contains('brand')) {
          // 品牌区可收缩（窄窗口下让出宽度）：被压缩后图标 / 文字的 scrollWidth 也跟着变小，量不出来，
          // 所以需求按 CSS 里约定的完整宽度算（与 .brand 的 width 保持一致）
          kw = 172;
        } else if (k.classList.contains('tb-launch')) {
          // 入口按钮是固定宽度（.tb-card 58px）：紧凑态下文字被隐藏，scrollWidth 量不出完整宽度，按固定值算
          kw = k.children.length * TB_CARD_W + (k.children.length - 1) * 6;
        } else if (k.classList.contains('tb-actions')) {
          // 右侧操作区可被压缩、紧凑态下文字还会被隐藏：带文字的按钮按固定宽度算，其余按当前实际宽度。
          // 量之前临时让它按内容排（不伸缩、不裁切），读完立即还原 —— 全程在同一个同步调用内完成，
          // 页面不会按这个临时状态渲染
          const prevFlex = k.style.flex;
          const prevOverflow = k.style.overflow;
          k.style.flex = 'none';
          k.style.overflow = 'visible';
          kw = 0;
          Array.from(k.children).forEach((c) => {
            kw += c.classList.contains('tb-card') ? TB_CARD_W : (c as HTMLElement).getBoundingClientRect().width;
          });
          k.style.flex = prevFlex;
          k.style.overflow = prevOverflow;
        } else {
          kw = Math.max(k.scrollWidth, k.clientWidth);
        }
        w += kw;
        if (i < kids.length - 1) w += gap;
      });
      if (was) el.classList.add('compact');
      return w;
    };
    const measure = () => {
      const avail = el.clientWidth;
      const need = naturalWidth();
      const next = need > avail ? true : need <= avail - EDGE ? false : compact;
      setCompact(next);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [compact]);
  const syncNow = async () => {
    p.showToast('同步中…');
    const r = await api.syncNow();
    p.showToast(r.ok ? '同步完成' : `同步失败：${r.error}`);
  };

  const sync = p.syncState;
  const syncText = sync?.state === 'syncing' ? '同步中…' : sync?.lastTime ? `已同步 ${fmtTime(sync.lastTime)}` : '未同步';
  const syncCls = sync?.state === 'error' ? 'err' : sync?.state === 'syncing' ? 'busy' : sync?.lastTime ? 'ok' : '';

  return (
    <header className={'toolbar' + (compact ? ' compact' : '')} ref={ref}>
      <div className="brand">
        <img src={brandIcon} alt="MindDock 知坞" draggable={false} />
        <span className="brand-name">MindDock 知坞</span>
        <span className="brand-sub">工作台</span>
      </div>
      <button className="tb-search" title="全文搜索（Ctrl+P）" onClick={p.onSearch}>
        <span>🔍</span>
        <span>搜索笔记、文件夹、文件与标签…</span>
        <span className="kbd">Ctrl+P</span>
      </button>
      {/* 工作区入口：「笔记本」回到笔记界面，其余入口在工具栏以下展开该页；当前页高亮 */}
      <div className="tb-launch">
        <button
          className={'tb-icon tb-card' + (p.page === null ? ' on' : '')}
          aria-pressed={p.page === null}
          title="笔记本（回到笔记界面）"
          onClick={p.onShowNotes}
        >
          <span className="tb-card-glyph">✎</span>
          <span className="tb-card-name">笔记本</span>
        </button>
        {WORKSPACE_PAGES.map((l) => (
          <button
            key={l.kind}
            className={'tb-icon tb-card' + (p.page === l.kind ? ' on' : '')}
            aria-pressed={p.page === l.kind}
            title={l.tip}
            onClick={() => p.onTogglePage(l.kind)}
          >
            <span className="tb-card-glyph">{l.glyph}</span>
            <span className="tb-card-name">{l.label}</span>
          </button>
        ))}
      </div>
      <div className="tb-actions">
        <span className={`tb-sync ${syncCls}`} title="点击立即同步" onClick={() => void syncNow()} role="button">
          <span className="dot" />
          {syncText}
        </span>
        <button className="tb-icon" title="截图（F1）" onClick={() => void api.snipStart()}>✂️</button>
        <button className="tb-icon" title="长截图：框选要滚动截取的区域，自动向下滚动并拼接（鼠标在选区里动即暂停，滚到底自动保存到 数据目录/截图）" onClick={() => void api.scrollStart()}>🧻</button>
        <span className="tb-sep" />
        {CARDS.map((c) => (
          <button key={c.kind} className="tb-icon tb-card" title="时间 · 日历 · 待办（桌面卡片）" onClick={() => void api.cardsOpen(c.kind)}>
            <span className="tb-card-glyph">{c.glyph}</span>
            <span className="tb-card-name">{c.label}</span>
          </button>
        ))}
        <button className="tb-icon tb-card" title="AI 助手（BYOK）" onClick={() => void api.cardsOpen('ai')}>
          <span className="tb-card-glyph">✨</span>
          <span className="tb-card-name">AI</span>
        </button>
        <button className="tb-icon tb-card" title="Dock（贴任务栏）" onClick={() => void api.cardsOpen('dock')}>
          <span className="tb-card-glyph">▤</span>
          <span className="tb-card-name">Dock</span>
        </button>
        <button
          className="tb-icon"
          title="切换深浅色"
          onClick={() => p.onTheme(p.theme === 'dark' ? 'light' : 'dark')}
        >
          {p.theme === 'light' ? '🌙' : '☀️'}
        </button>
        <button className="tb-icon" title="设置（外观/主题/同步/数据目录/AI）" onClick={p.onOpenSettings}>⚙️</button>
      </div>
      {/* 窗口控制（无边框标题栏）：直接挂在工具栏上、排在所有内容之后，始终贴窗口右上角；
          不放进 .tb-actions —— 那里在窄窗口下会被压缩，按钮会被挤出窗口。关闭 = 隐藏到托盘，与原系统标题栏的行为一致；退出走托盘菜单 */}
      <span className="tb-winctl">
        <button className="tb-win" title="最小化" aria-label="最小化" onClick={() => void api.mainWindowMinimize()}>
          <svg className="tb-win-glyph" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 8h9" />
          </svg>
        </button>
        <button className="tb-win" title={maximized ? '还原' : '最大化'} aria-label={maximized ? '还原' : '最大化'} onClick={() => void api.mainWindowToggleMax()}>
          {maximized ? (
            <svg className="tb-win-glyph tb-win-glyph-restore" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M5.5 5.5v-2a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-2" />
              <rect x="2.5" y="5.5" width="8" height="8" rx="1" />
            </svg>
          ) : (
            <svg className="tb-win-glyph" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="3" y="3" width="10" height="10" rx="1.5" />
            </svg>
          )}
        </button>
        <button className="tb-win tb-win-close" title="关闭（最小化到托盘）" aria-label="关闭" onClick={() => void api.mainWindowClose()}>
          <svg className="tb-win-glyph" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </span>
    </header>
  );
}
