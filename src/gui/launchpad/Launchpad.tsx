// Launchpad 全屏启动台（mac 应用页）：应用导航 / 网站导航共用。
// - 应用：加载文件夹 → 按第一层子文件夹分组；右键图标/分组标题/空白处直接编辑（真实文件层：
//   新建/重命名/删除分类，应用重命名/移动分类/回收站删除/从系统对话框复制添加）
// - 网站：导入浏览器书签（HTML 或 Chrome/Edge Bookmarks JSON）按书签文件夹分组；右键增删改，存 site-nav.json
// - 模糊查询（子串 + 子序列）；翻页 = 滚轮 / ← → / 底部圆点
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type PadAppT } from '../../ipc';

export type LaunchKind = 'apps' | 'nav' | 'keys';

interface SiteLinkT {
  label: string;
  url: string;
}
interface SiteGroupT {
  title: string;
  links: SiteLinkT[];
}

const GROUP_DOTS = [
  'linear-gradient(150deg,#6fe08c,#22a04c)',
  'linear-gradient(150deg,#6ec0f0,#1f7fb8)',
  'linear-gradient(150deg,#ffc266,#f08516)',
  'linear-gradient(150deg,#b79cff,#6d4be0)',
  'linear-gradient(150deg,#7fc0ff,#2f7fdc)',
  'linear-gradient(150deg,#63d3c2,#159181)',
  'linear-gradient(150deg,#a8abb4,#5b6068)',
];

interface Entry {
  key: string;
  title: string;
  sub: string;
  app?: PadAppT;
  site?: SiteLinkT;
}

type CtxMenu =
  | { t: 'entry'; x: number; y: number; e: Entry }
  | { t: 'group'; x: number; y: number; title: string }
  | { t: 'bg'; x: number; y: number }
  | null;

/** 模糊匹配：子串 或 子序列（大小写不敏感） */
function fuzzyHit(name: string, q: string): boolean {
  if (!q) return true;
  const n = name.toLowerCase();
  const s = q.toLowerCase();
  if (n.includes(s)) return true;
  let i = 0;
  for (let k = 0; k < n.length && i < s.length; k++) {
    if (n[k] === s[i]) i++;
  }
  return i >= s.length;
}

/**
 * 网站图标的页面级缓存（模块变量）：网站导航页收起再打开时组件会重新挂载，
 * 图标若只存在组件状态里就每次都从空开始、等 IPC 回来才显示。放在模块级，重开页面时直接复用。
 * 值是完整 dataURL，与主进程磁盘缓存一一对应；清空书签时才清空。
 */
let faviconCache: Record<string, string> = {};
/** 预热只做一次（成功或失败都算）：应用启动后读一遍书签 + 磁盘图标缓存 */
let faviconWarmup: Promise<void> | null = null;

/**
 * 应用启动后预热网站图标缓存。只读磁盘（传入空列表，不触发后台抓取），
 * 这样第一次打开网站导航时图标就已经在内存里，不必先显示字母再换成图标。
 */
export function warmupFavicons(): Promise<void> {
  if (!faviconWarmup) {
    faviconWarmup = (async () => {
      try {
        const hosts: string[] = [];
        for (const g of (await api.siteGroupsGet()).groups) {
          for (const l of g.links) {
            try {
              const h = new URL(l.url).hostname.toLowerCase();
              if (hosts.indexOf(h) < 0) hosts.push(h);
            } catch {
              /* 非法地址 → 跳过 */
            }
          }
        }
        if (hosts.length === 0) return;
        const { icons } = await api.siteFavicons(hosts);
        if (Object.keys(icons).length > 0) faviconCache = icons;
      } catch {
        /* 预热失败不影响使用：打开页面时会照常取图标 */
      }
    })();
  }
  return faviconWarmup;
}

export function Launchpad(p: {
  kind: LaunchKind;
  /** 内嵌在主窗口工作区（工具栏以下）展示：不盖住工具栏、不触发窗口最大化 / 还原 */
  embedded?: boolean;
  onClose: () => void;
  showToast: (m: string) => void;
  prompt: (title: string, value?: string, password?: boolean) => Promise<string | null>;
}): React.ReactElement {
  const kind = p.kind;
  const [root, setRoot] = useState('');
  const [apps, setApps] = useState<PadAppT[]>([]);
  const [siteGroups, setSiteGroups] = useState<SiteGroupT[]>([]);
  const [icons, setIcons] = useState<Record<string, string>>({});
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  /** cellW：单个磁贴的实际宽度（px），随窗口尺寸均分得出，经 CSS 变量 --lp-cell 传导磁贴/图标尺寸 → 全屏自适应 */
  const [geom, setGeom] = useState({ cols: 7, rows: 4, cellW: 110 });
  const [ctx, setCtx] = useState<CtxMenu>(null);
  const [addLinkFor, setAddLinkFor] = useState<string | null>(null);
  const [addForm, setAddForm] = useState({ label: '', url: '' });
  /** 导入动作进行中（按钮禁用 + 「扫描中…」→ 点击即时反馈）；结果写 importStatus 常驻状态条（不只靠 3s toast） */
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  /** 站点 favicon（完整 dataURL，hostname 键）：主进程磁盘缓存于 dataDir/site-favicons；初值取模块级缓存，重开页面立即显示 */
  const [favicons, setFavicons] = useState<Record<string, string>>(faviconCache);
  /** 网站导航自定义背景图（dataURL；null = 未设置，使用默认冰蓝玻璃样式） */
  const [siteBg, setSiteBg] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // 背景图直接写到根节点的 style 上，不经 React 的 style 属性：
  // 图片是几 MB 的 dataURL，作为 React 的 style 值时没有落到 DOM 上（实测根节点不带任何行内样式，
  // 只有 lp-has-bg 类生效，页面仍是默认底色）。这里在 siteBg 变化时同步设置 / 清除。
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    // 自定义背景图直接铺在页面底上，不叠任何遮罩 —— 图标和文字直接放在图片上
    if (siteBg) el.style.backgroundImage = `url("${siteBg}")`;
    else el.style.backgroundImage = '';
  }, [siteBg]);
  const faviconsRef = useRef<Record<string, string>>(faviconCache);

  /** URL → hostname（小写）；非法返回空串 */
  const hostOf = useCallback((url: string): string => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return '';
    }
  }, []);

  /** 把新拿到的图标并入缓存并刷新界面（模块级缓存与组件状态同步） */
  const mergeFavicons = useCallback((add: Record<string, string>) => {
    if (Object.keys(add).length === 0) return;
    faviconsRef.current = { ...faviconsRef.current, ...add };
    faviconCache = faviconsRef.current;
    setFavicons(faviconsRef.current);
  }, []);
  // 页面没开着时后台抓到的图标也要收进模块级缓存，下次打开直接可用
  useEffect(() => {
    const off = window.api.onEvent((ev) => {
      if (ev.channel !== 'site-favicon-ready') return;
      const d = (ev.payload ?? {}) as { host?: string; dataUrl?: string };
      if (d.host && d.dataUrl) faviconCache = { ...faviconCache, [d.host]: d.dataUrl };
    }, ['site-favicon-ready']);
    return off;
  }, []);

  /**
   * 请求站点 favicon。主进程只读磁盘缓存并立即返回（已缓存的图标马上到位），
   * 还没缓存的网站由主进程在后台抓取，抓到一个广播一个（见下方 site-favicon-ready 监听）。
   */
  const ensureFavicons = useCallback(async (groups: SiteGroupT[]) => {
    const hosts = [...new Set(groups.flatMap((g) => g.links.map((l) => hostOf(l.url))))].filter(Boolean);
    if (hosts.length === 0) return;
    const { icons } = await api.siteFavicons(hosts);
    mergeFavicons(icons);
  }, [hostOf, mergeFavicons]);
  // 后台抓到图标 → 立刻显示（不必等整批完成，也不用重新打开页面）
  useEffect(() => {
    const off = window.api.onEvent((ev) => {
      if (ev.channel !== 'site-favicon-ready') return;
      const d = (ev.payload ?? {}) as { host?: string; dataUrl?: string };
      if (d.host && d.dataUrl) mergeFavicons({ [d.host]: d.dataUrl });
    }, ['site-favicon-ready']);
    return off;
  }, [mergeFavicons]);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const iconsRef = useRef<Record<string, string>>({});
  const pendingRef = useRef<Set<string>>(new Set());
  const wheelLock = useRef(0);
  const [running, setRunning] = useState<Set<string>>(new Set());

  // 关闭：内嵌在工作区时只收起页面（窗口尺寸从未改变）；全屏形态（旧入口）才还原打开前的窗口尺寸
  const close = useCallback((): void => {
    p.onClose();
    if (!p.embedded) void api.mainWindowRestore().catch(() => {});
  }, [p]);

  const ensureIcons = useCallback(async (wanted: PadAppT[]) => {
    const missing = wanted.map((a) => a.path).filter((x) => x && !iconsRef.current[x] && !pendingRef.current.has(x));
    if (missing.length === 0) return;
    const BATCH = 24;
    for (let i = 0; i < missing.length; i += BATCH) {
      const batch = missing.slice(i, i + BATCH);
      batch.forEach((x) => pendingRef.current.add(x));
      try {
        const { icons: got } = await api.dockIcons(batch);
        if (got && Object.keys(got).length > 0) {
          iconsRef.current = { ...iconsRef.current, ...got };
          setIcons(iconsRef.current);
        }
      } catch {
        /* 提取失败 → 字母 fallback */
      } finally {
        batch.forEach((x) => pendingRef.current.delete(x));
      }
    }
  }, []);

  const reload = useCallback(async () => {
    if (kind === 'apps') {
      try {
        const r = await api.padScanSource();
        setRoot(r.root);
        setApps(r.apps);
        void ensureIcons(r.apps);
      } catch {
        setRoot('');
        setApps([]);
      }
    } else {
      try {
        const r = await api.siteGroupsGet();
        setSiteGroups(r.groups);
        void ensureFavicons(r.groups);
      } catch {
        setSiteGroups([]);
      }
      // 背景图与分组数据分开读取，失败时保持默认样式
      try {
        const bg = await api.siteBgGet();
        setSiteBg(bg.dataUrl ?? null);
      } catch {
        setSiteBg(null);
      }
    }
  }, [kind, ensureIcons, ensureFavicons]);

  /** 选择背景图：主进程负责弹文件对话框并把图片复制进数据目录 */
  const chooseSiteBg = useCallback(async () => {
    try {
      const r = await api.siteBgChoose();
      if (r.ok && r.dataUrl) {
        setSiteBg(r.dataUrl);
        p.showToast('背景图已更新');
      } else if (r.error) {
        p.showToast(r.error);
      }
    } catch (e) {
      p.showToast('设置背景图失败：' + String((e as Error).message || e).slice(0, 80));
    }
  }, [p]);
  const clearSiteBg = useCallback(async () => {
    try {
      await api.siteBgClear();
      setSiteBg(null);
      p.showToast('已恢复默认背景');
    } catch {
      /* 清除失败保持现状 */
    }
  }, [p]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /* ---------- 条目与分组（未搜索时按分类分组；搜索时平铺结果） ---------- */
  const groupedList = useMemo<{ title: string; items: Entry[] }[]>(() => {
    if (kind === 'apps') {
      const map = new Map<string, Entry[]>();
      for (const a of apps) {
        const e: Entry = { key: a.id, title: a.name, sub: a.group, app: a };
        const list = map.get(a.group) ?? [];
        list.push(e);
        map.set(a.group, list);
      }
      return [...map.entries()]
        .sort(([ga], [gb]) => {
          const al = ga === '未分类' ? 1 : 0;
          const bl = gb === '未分类' ? 1 : 0;
          return al - bl || ga.localeCompare(gb, 'zh-Hans-CN');
        })
        .map(([title, items]) => ({ title, items }));
    }
    return siteGroups
      .map((g) => ({
        title: g.title,
        items: g.links.map((l) => ({ key: l.url + '\n' + l.label, title: l.label, sub: g.title, site: l }) as Entry),
      }))
      .sort((a, b) => {
        const al = a.title === '未分组' ? 1 : 0;
        const bl = b.title === '未分组' ? 1 : 0;
        return al - bl || a.title.localeCompare(b.title, 'zh-Hans-CN');
      });
  }, [kind, apps, siteGroups]);

  const searching = query.trim().length > 0;
  const searchResults = useMemo<Entry[]>(() => {
    const q = query.trim();
    if (!q) return [];
    const pool = groupedList.flatMap((g) => g.items);
    const ql = q.toLowerCase();
    return pool
      .filter((e) => fuzzyHit(e.title, q) || fuzzyHit(e.sub, q))
      .sort((a, b) => {
        const ai = a.title.toLowerCase().includes(ql) ? 0 : 1;
        const bi = b.title.toLowerCase().includes(ql) ? 0 : 1;
        return ai - bi || a.title.length - b.title.length || a.title.localeCompare(b.title, 'zh-Hans-CN');
      });
  }, [groupedList, query]);

  // 搜索态平铺条目（子串命中优先）；非搜索态走「分组区块」渲染（每个子文件夹一组：标题 + 组内网格）
  const list = useMemo<Entry[]>(
    () => (searching ? searchResults : []),
    [searching, searchResults],
  );

  /* ---------- 网格自适应（全屏适配）：列数随屏宽、磁贴宽随均分实际值；搜索平铺分页 = 行×列 ---------- */
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const measure = () => {
      // clientWidth/Height 含容器 padding，需扣除得到真实内容宽高；列间隙也要参与均分，否则网格总宽溢出容器、两侧磁贴被裁
      const cs = getComputedStyle(el);
      const w = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const h = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const GAP_X = 10;
      // 单元节距 = 磁贴 + 列间隙：列数按「基准磁贴 106 + gap 10」算；cellW = 扣除全部间隙后均分（上限 116px，防超宽屏图标过大）
      const cols = Math.max(4, Math.floor((w + GAP_X) / 116));
      const cellW = Math.max(84, Math.min(116, Math.floor((w - (cols - 1) * GAP_X) / cols)));
      const cellH = Math.round(cellW * 1.16);
      const rows = Math.max(3, Math.floor((h - 12) / Math.max(100, cellH)));
      setGeom({ cols, rows, cellW });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const pageSize = Math.max(6, geom.cols * geom.rows);
  const pageCount = Math.max(1, Math.ceil(list.length / pageSize));
  useEffect(() => {
    if (page > pageCount - 1) setPage(Math.max(0, pageCount - 1));
  }, [pageCount, page]);
  useEffect(() => {
    setPage(0);
  }, [query, kind]);
  // 行填充（mac 启动台方向：先填满一行再换行）：第 gi 个条目 → row = floor(gi / cols)，col = gi % cols；只渲染当前页并显式定位
  const pageItems = useMemo<{ e: Entry; col: number; row: number }[]>(() => {
    const { cols, rows } = geom;
    const out: { e: Entry; col: number; row: number }[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const gi = page * cols * rows + r * cols + c;
        if (gi >= list.length) return out;
        out.push({ e: list[gi]!, col: c, row: r });
      }
    }
    return out;
  }, [list, page, geom]);

  const goPage = useCallback(
    (d: number) => setPage((cur) => Math.min(pageCount - 1, Math.max(0, cur + d))),
    [pageCount],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (ctx) setCtx(null);
        else if (addLinkFor) setAddLinkFor(null);
        else close();
      } else if (e.key === 'ArrowRight') goPage(1);
      else if (e.key === 'ArrowLeft') goPage(-1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goPage, p, ctx, addLinkFor]);

  // 右键菜单外点击关闭
  useEffect(() => {
    if (!ctx) return;
    const onDown = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest('.lp-pop')) return;
      setCtx(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [ctx]);

  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      // 分组区块模式：滚轮交给原生纵向滚动（mac 文件夹页同理）；搜索平铺态才用滚轮翻页
      if (!searching) return;
      const now = Date.now();
      if (now - wheelLock.current < 260) return;
      if (e.deltaY > 30) {
        wheelLock.current = now;
        goPage(1);
      } else if (e.deltaY < -30) {
        wheelLock.current = now;
        goPage(-1);
      }
    },
    [goPage, searching],
  );

  /* ---------- 编辑动作（右键直达） ---------- */
  const fail = (e: unknown): void => p.showToast((e as Error).message || '操作失败');
  const closeMenus = (): void => {
    setCtx(null);
    setAddLinkFor(null);
  };

  const persistGroups = useCallback((next: SiteGroupT[]) => {
    setSiteGroups(next);
    void api.siteGroupsSet(next).catch(() => {});
  }, []);

  const chooseFolder = useCallback(async (): Promise<void> => {
    try {
      const r = await api.padChooseSource();
      if (r) {
        setRoot(r.root);
        setApps(r.apps);
        void ensureIcons(r.apps);
      }
    } catch {
      /* 取消/失败 → 维持现状 */
    }
  }, [ensureIcons]);

  async function launchApp(a: PadAppT, maximized = false): Promise<void> {
    try {
      await api.dockToggle(a.path, maximized);
      // 启动意图已完成 → 关闭启动台并还原主窗口，直接看到被启动的应用
      close();
    } catch (e) {
      p.showToast(`启动失败：${a.name}（${(e as Error).message}）`);
    }
  }

  // 运行态：复用 Dock 主进程查询，运行中的应用图标右下角小圆点
  const runningPaths = useMemo(() => {
    const set = new Set<string>();
    for (const a of apps) {
      const target = (a.target ?? a.path).split(/[\\/]/).pop() ?? '';
      const exe = /\.exe$/i.test(target)
        ? target.toLowerCase()
        : (a.path.split(/[\\/]/).pop() ?? '').replace(/\.(exe|lnk|url)$/i, '').toLowerCase() + '.exe';
      if (running.has(exe)) set.add(a.path);
    }
    return set;
  }, [apps, running]);
  useEffect(() => {
    if (kind !== 'apps') return;
    let alive = true;
    const tick = async (): Promise<void> => {
      try {
        const r = await api.dockRunning([]);
        if (alive) setRunning(new Set((r.procs ?? []).map((x) => x.name.toLowerCase())));
      } catch {
        /* 查询失败保留旧值 */
      }
    };
    void tick();
    const t = window.setInterval(tick, 8000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [kind]);

  const doImportBookmarks = useCallback(async () => {
    setImporting(true);
    try {
      const r = await api.siteImportHtml();
      setSiteGroups(r.groups);
      let msg: string;
      if (r.error) msg = r.error;
      else if (r.imported > 0) msg = `已导入 ${r.imported} 个书签`;
      else msg = '书签已是最新，无新增';
      setImportStatus(msg);
      p.showToast(msg);
    } catch (e) {
      const msg = (e as Error).message || '导入失败';
      setImportStatus(msg);
      p.showToast(msg);
    } finally {
      setImporting(false);
      window.setTimeout(() => setImportStatus(null), 10000);
    }
  }, [p]);

  /** 一键导入：主进程自动发现 Chrome/Edge 各 profile 的原生 Bookmarks（免手动选文件） */
  const doImportAuto = useCallback(async () => {
    setImporting(true);
    try {
      const r = await api.siteImportAuto();
      setSiteGroups(r.groups);
      let msg: string;
      if (r.error) msg = r.error;
      else if (r.imported > 0) msg = `已导入 ${r.imported} 个新书签 · 来源：${r.sources.join('、')}`;
      else msg = `书签已是最新，无新增（已检查：${r.sources.join('、') || 'Chrome / Edge'}）`;
      setImportStatus(msg);
      p.showToast(msg);
    } catch (e) {
      const msg = (e as Error).message || '导入失败';
      setImportStatus(msg);
      p.showToast(msg);
    } finally {
      setImporting(false);
      window.setTimeout(() => setImportStatus(null), 10000);
    }
  }, [p]);

  /** 一键清空：全部网站分组与书签清空（重新导入用）；不触碰浏览器书签 */
  const doClearAll = useCallback(async () => {
    if (!window.confirm('清空全部网站分组与书签？\n\n清空后可重新「一键导入」或「从文件导入」。不会删除浏览器本身的书签。')) return;
    closeMenus();
    try {
      const r = await api.siteClear();
      setSiteGroups(r.groups);
      faviconsRef.current = {};
      faviconCache = {};
      setFavicons({});
      const msg = '已清空全部书签，可重新导入';
      setImportStatus(msg);
      p.showToast(msg);
      window.setTimeout(() => setImportStatus(null), 10000);
    } catch (e) {
      p.showToast((e as Error).message || '清空失败');
    }
  }, [p]);

  const doRenameGroup = useCallback(
    async (title: string) => {
      const v = await p.prompt(`重命名「${title}」`, title);
      closeMenus();
      if (!v || v === title) return;
      try {
        if (kind === 'apps') await api.padRenameGroup(root, title, v);
        else persistGroups(siteGroups.map((g) => (g.title === title ? { ...g, title: v } : g)));
        await reload();
        p.showToast('已重命名');
      } catch (e) {
        fail(e);
      }
    },
    [kind, root, siteGroups, reload, p, persistGroups],
  );

  const doDeleteGroup = useCallback(
    async (title: string) => {
      closeMenus();
      if (!window.confirm(`删除「${title}」？${kind === 'apps' ? '整个子文件夹将移入回收站（可恢复）。' : '组内全部网站将一并删除。'}`)) return;
      try {
        if (kind === 'apps') {
          await api.padDeleteGroup(root, title);
          await reload();
        } else {
          persistGroups(siteGroups.filter((g) => g.title !== title));
        }
        p.showToast('已删除');
      } catch (e) {
        fail(e);
      }
    },
    [kind, root, siteGroups, reload, p, persistGroups],
  );

  const doAddGroup = useCallback(async () => {
    const v = await p.prompt(kind === 'apps' ? '新建分类（将创建同名子文件夹）' : '新建网站分组', '');
    closeMenus();
    if (!v) return;
    try {
      if (kind === 'apps') {
        await api.padAddGroup(root, v);
        await reload();
      } else {
        if (siteGroups.some((g) => g.title === v)) {
          p.showToast('分组已存在');
          return;
        }
        persistGroups([...siteGroups, { title: v, links: [] }]);
      }
      p.showToast('已创建');
    } catch (e) {
      fail(e);
    }
  }, [kind, root, siteGroups, reload, p, persistGroups]);

  const doAddApps = useCallback(
    async (group: string) => {
      closeMenus();
      try {
        const r = await api.padAddApp(root, group);
        p.showToast(r.added > 0 ? `已添加 ${r.added} 个应用` : '未添加');
        if (r.added > 0) await reload();
      } catch (e) {
        fail(e);
      }
    },
    [root, reload, p],
  );

  const doRenameApp = useCallback(
    async (e: Entry) => {
      closeMenus();
      const v = await p.prompt(`重命名「${e.title}」`, e.title);
      if (!v || v === e.title || !e.app) return;
      try {
        await api.padRenameApp(e.app.path, v);
        await reload();
        p.showToast('已重命名');
      } catch (err) {
        fail(err);
      }
    },
    [p, reload],
  );

  const doTrashApp = useCallback(
    async (e: Entry) => {
      closeMenus();
      if (!window.confirm(`删除「${e.title}」？文件将移入系统回收站（可恢复）。`)) return;
      if (!e.app) return;
      try {
        await api.padTrashApp(e.app.path);
        await reload();
        p.showToast('已删除（回收站可恢复）');
      } catch (err) {
        fail(err);
      }
    },
    [p, reload],
  );

  const doMoveApp = useCallback(
    async (e: Entry, toGroup: string) => {
      closeMenus();
      if (!e.app || toGroup === e.sub) return;
      try {
        await api.padMoveApp(root, e.app.path, toGroup);
        await reload();
        p.showToast(`已移动到「${toGroup}」`);
      } catch (err) {
        fail(err);
      }
    },
    [root, reload, p],
  );

  const doSaveLink = useCallback(
    async (groupTitle: string, orig: SiteLinkT | null, label: string, url: string) => {
      const urlClean = url.trim();
      if (!urlClean) return;
      const u = /^https?:\/\//i.test(urlClean) ? urlClean : 'https://' + urlClean;
      const next = siteGroups.map((g) => {
        if (g.title !== groupTitle) return g;
        if (orig) {
          return {
            ...g,
            links: g.links.map((l) => (l.url === orig.url && l.label === orig.label ? { label: label.trim() || u, url: u } : l)),
          };
        }
        if (g.links.some((l) => l.url === u)) return g;
        return { ...g, links: [...g.links, { label: label.trim() || u, url: u }] };
      });
      persistGroups(next);
      p.showToast('已保存');
    },
    [siteGroups, persistGroups, p],
  );

  const doDeleteLink = useCallback(
    async (e: Entry) => {
      closeMenus();
      if (!e.site) return;
      persistGroups(
        siteGroups.map((g) =>
          g.title === e.sub ? { ...g, links: g.links.filter((l) => !(l.url === e.site!.url && l.label === e.site!.label)) } : g,
        ),
      );
      p.showToast('已删除');
    },
    [siteGroups, persistGroups, p],
  );

  const doMoveLink = useCallback(
    async (e: Entry, toGroup: string) => {
      closeMenus();
      if (!e.site || toGroup === e.sub) return;
      const link = { label: e.site.label, url: e.site.url };
      const next = siteGroups
        .map((g) => {
          if (g.title === e.sub) return { ...g, links: g.links.filter((l) => !(l.url === link.url && l.label === link.label)) };
          if (g.title === toGroup) {
            if (g.links.some((l) => l.url === link.url)) return g;
            return { ...g, links: [...g.links, link] };
          }
          return g;
        })
        .filter((g) => g.title !== e.sub || g.links.length > 0);
      persistGroups(next);
      p.showToast(`已移动到「${toGroup}」`);
    },
    [siteGroups, persistGroups, p],
  );

  const groupNames = useMemo(() => groupedList.map((g) => g.title), [groupedList]);

  /* ---------- 渲染 ---------- */
  const dotBg = (sub: string): string => GROUP_DOTS[Math.max(0, groupNames.indexOf(sub)) % GROUP_DOTS.length];

  const openEntryMenu = (e: Entry, ev: React.MouseEvent): void => {
    ev.preventDefault();
    setCtx({ t: 'entry', x: ev.clientX, y: ev.clientY, e });
  };

  /** 单个磁贴（搜索平铺与分组网格共用同一结构；style 供搜索态显式网格定位） */
  const renderTile = (e: Entry, style?: React.CSSProperties): React.ReactElement => (
    <button
      key={e.key}
      className="lp-tile"
      style={style}
      title={e.app ? `${e.title}（${e.sub}）\n${e.app.path}` : `${e.title}\n${e.site?.url ?? ''}`}
      onClick={() => {
        if (e.app) void launchApp(e.app);
        else if (e.site) {
          void api.openExternal(e.site.url);
          close();
        }
      }}
      onDoubleClick={() => e.app && void launchApp(e.app, true)}
      onContextMenu={(ev) => openEntryMenu(e, ev)}
    >
      <span className="lp-iconwrap">
        {e.site && favicons[hostOf(e.site.url)] ? (
          <img className="lp-img lp-fav" src={favicons[hostOf(e.site.url)]} alt="" draggable={false} />
        ) : e.app && icons[e.app.path] ? (
          <img className="lp-img" src={`data:image/png;base64,${icons[e.app.path]}`} alt="" draggable={false} />
        ) : (
          <span className="lp-letter" style={{ background: dotBg(e.sub) }}>{e.title.slice(0, 1).toUpperCase()}</span>
        )}
        {e.app && runningPaths.has(e.app.path) && <span className="lp-run" />}
      </span>
      <span className="lp-label">{e.title}</span>
      <span className="lp-sub">
        <i className="lp-subdot" style={{ background: dotBg(e.sub) }} />
        {e.sub}
      </span>
    </button>
  );

  /** 空态：搜索无结果 / 来源为空 */
  const showEmpty = searching ? list.length === 0 : kind === 'apps' ? apps.length === 0 : siteGroups.length === 0;

  return (
    <div
      // lp-apps：冰蓝玻璃样式（见 styles.css「应用导航 · 冰蓝玻璃」）。应用导航与网站导航共用这套样式；
      // 网站导航设置自定义背景图后，用行内 background 覆盖默认底色（包一层不透明的冰蓝白，保证文字可读）
      className={'lp-root lp-apps' + (p.embedded ? ' lp-embedded' : '') + (siteBg ? ' lp-has-bg' : '')}
      ref={rootRef}
      onWheel={onWheel}
      onContextMenu={(e) => {
        // 空白处右键 → 全局动作（背景菜单）；落在条目/标题上的由各自 handler 接管
        if ((e.target as HTMLElement).closest('.lp-tile,.lp-ghead,.lp-pop')) return;
        e.preventDefault();
        setCtx({ t: 'bg', x: e.clientX, y: e.clientY });
      }}
    >
      <div className="lp-head">
        <div className="lp-title">{kind === 'apps' ? '应用导航' : '网站导航'}</div>
        <input
          className="lp-search"
          placeholder={kind === 'apps' ? '模糊搜索应用或分类…' : '模糊搜索网站或分组…'}
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {kind === 'apps' && (
          <>
            <button className="lp-btn" title="选择文件夹（子文件夹 = 分类）" onClick={() => void chooseFolder()}>📁 选择文件夹</button>
            <button className="lp-btn" title="重新扫描" onClick={() => void reload()}>⟳</button>
          </>
        )}
        {kind === 'nav' && (
          <>
            <button className="lp-btn lp-btn-primary" disabled={importing} title="自动发现本机 Chrome/Edge 书签并导入（免手动找文件）" onClick={() => void doImportAuto()}>{importing ? '扫描中…' : '⚡ 一键导入'}</button>
            <button className="lp-btn" disabled={importing} title="从书签 HTML 导出或 Chrome/Edge Bookmarks JSON 导入（按书签文件夹分组）" onClick={() => void doImportBookmarks()}>📥 从文件导入</button>
            <button className="lp-btn lp-btn-danger" disabled={importing} title="清空全部网站分组与书签（可重新导入）" onClick={() => void doClearAll()}>🗑 清空</button>
            <button className="lp-btn" title="选择一张图片作为网站导航的背景" onClick={() => void chooseSiteBg()}>🖼 背景…</button>
            {siteBg && <button className="lp-btn" title="去掉自定义背景图，恢复默认的冰蓝玻璃样式" onClick={() => void clearSiteBg()}>↺ 默认背景</button>}
          </>
        )}
        <button className="lp-btn lp-btn-primary" title="新建分类/分组（也可右键空白处）" onClick={() => void doAddGroup()}>＋ 新建</button>
        {!p.embedded && <button className="lp-btn lp-close" title="关闭 (Esc)" onClick={close}>✕</button>}
      </div>
      {kind === 'apps' && root && <div className="lp-root-path" title={root}>来源：{root}</div>}
      {importStatus && <div className="lp-status">{importStatus}</div>}
      <div className="lp-hint">右键应用 / 分组标题 / 空白处即可编辑</div>

      <div className={'lp-grid-wrap' + (searching ? '' : ' groups-mode')} ref={gridRef}>
        {showEmpty && (
          <div className="lp-empty">
            {kind === 'apps' && apps.length === 0 ? (
              <>
                <span>加载一个文件夹，子文件夹自动成为分类</span>
                <button className="lp-btn lp-btn-primary" onClick={() => void chooseFolder()}>选择文件夹</button>
              </>
            ) : (
              <span>{query ? `没有匹配「${query}」的结果` : kind === 'nav' ? '点击「⚡ 一键导入」自动导入 Chrome/Edge 书签' : '暂无内容'}</span>
            )}
          </div>
        )}
        {searching ? (
          /* 搜索态：平铺网格（行填充显式定位，滚轮/←→翻页） */
          <div
            className="lp-grid"
            style={{
              ['--lp-cell' as string]: `${geom.cellW}px`,
              gridTemplateColumns: `repeat(${geom.cols}, var(--lp-cell))`,
              gridTemplateRows: `repeat(${geom.rows}, minmax(0, 1fr))`,
            }}
          >
            {pageItems.map((it) => renderTile(it.e, { gridColumn: it.col + 1, gridRow: it.row + 1 }))}
          </div>
        ) : (
          /* 分组态：每个子文件夹（分类）一个区块 = 居中标题 + 组内网格；纵向滚动，滚轮自然滚动 */
          <div className="lp-groups" style={{ ['--lp-cell' as string]: `${geom.cellW}px` }}>
            {groupedList.map((g) => (
              <section key={g.title} className="lp-gsec">
                <div
                  className="lp-ghead"
                  title={`右键编辑分类「${g.title}」`}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    setCtx({ t: 'group', x: ev.clientX, y: ev.clientY, title: g.title });
                  }}
                >
                  <span className="lp-gtitle">{g.title}</span>
                  <span className="lp-gcount">{g.items.length}</span>
                </div>
                <div className="lp-ggrid" style={{ gridTemplateColumns: `repeat(${geom.cols}, var(--lp-cell))` }}>
                  {g.items.map((e) => renderTile(e))}
                </div>
              </section>
            ))}
            {groupedList.length > 0 && (
              <div className="lp-gfoot">共 {groupedList.length} 个分类 · {groupedList.reduce((n, g) => n + g.items.length, 0)} 个应用</div>
            )}
          </div>
        )}
      </div>

      {searching && pageCount > 1 && (
        <div className="lp-dots">
          {Array.from({ length: pageCount }, (_, i) => (
            <button key={i} className={'lp-dot' + (i === page ? ' on' : '')} onClick={() => setPage(i)} />
          ))}
        </div>
      )}

      {/* 右键菜单：条目（含本分类操作） */}
      {ctx?.t === 'entry' && (
        <div className="lp-pop" style={{ left: Math.min(ctx.x, window.innerWidth - 250), top: Math.min(ctx.y, window.innerHeight - 380) }} onClick={(e) => e.stopPropagation()}>
          <div className="lp-pop-title">{ctx.e.title}</div>
          {ctx.e.app ? (
            <>
              <button onClick={() => { closeMenus(); void launchApp(ctx.e.app!); }}>🚀 打开应用</button>
              <button onClick={() => void doRenameApp(ctx.e)}>✎ 重命名</button>
              <div className="lp-pop-sub">移动到分类：</div>
              <div className="lp-pop-groups">
                {groupNames.filter((g) => g !== ctx.e.sub).map((g) => (
                  <button key={g} onClick={() => void doMoveApp(ctx.e, g)}>{g}</button>
                ))}
              </div>
              <div className="lp-pop-sub">本分类「{ctx.e.sub}」：</div>
              {ctx.e.sub !== '未分类' && (
                <>
                  <button onClick={() => void doRenameGroup(ctx.e.sub)}>✎ 重命名本分类</button>
                  <button className="lp-pop-danger" onClick={() => void doDeleteGroup(ctx.e.sub)}>🗑 删除本分类（回收站）</button>
                </>
              )}
              <button onClick={() => void doAddApps(ctx.e.sub)}>➕ 添加应用到本分类</button>
              <button className="lp-pop-danger" onClick={() => void doTrashApp(ctx.e)}>🗑 删除应用（移入回收站）</button>
            </>
          ) : (
            <>
              <button onClick={() => { if (ctx.e.site) void api.openExternal(ctx.e.site.url); closeMenus(); }}>🌐 打开网站</button>
              <button
                onClick={() => {
                  const g = ctx.e.sub;
                  const orig = ctx.e.site!;
                  void (async () => {
                    const label = await p.prompt('网站名称', orig.label);
                    if (label === null) return;
                    const url = await p.prompt('网址', orig.url);
                    if (url === null) return;
                    await doSaveLink(g, orig, label, url);
                  })();
                }}
              >
                ✎ 编辑名称 / 网址
              </button>
              <div className="lp-pop-sub">移动到分组：</div>
              <div className="lp-pop-groups">
                {groupNames.filter((g) => g !== ctx.e.sub).map((g) => (
                  <button key={g} onClick={() => void doMoveLink(ctx.e, g)}>{g}</button>
                ))}
              </div>
              <div className="lp-pop-sub">本分组「{ctx.e.sub}」：</div>
              <button onClick={() => { setAddForm({ label: '', url: '' }); setAddLinkFor(ctx.e.sub); setCtx(null); }}>➕ 添加网站到本分组</button>
              {ctx.e.sub !== '未分组' && (
                <>
                  <button onClick={() => void doRenameGroup(ctx.e.sub)}>✎ 重命名本分组</button>
                  <button className="lp-pop-danger" onClick={() => void doDeleteGroup(ctx.e.sub)}>🗑 删除本分组</button>
                </>
              )}
              <button className="lp-pop-danger" onClick={() => void doDeleteLink(ctx.e)}>🗑 删除网站</button>
            </>
          )}
        </div>
      )}

      {/* 右键菜单：分组标题（分类 = 子文件夹，直达组操作） */}
      {ctx?.t === 'group' && (
        <div className="lp-pop" style={{ left: Math.min(ctx.x, window.innerWidth - 250), top: Math.min(ctx.y, window.innerHeight - 220) }} onClick={(e) => e.stopPropagation()}>
          <div className="lp-pop-title">{ctx.title}</div>
          {kind === 'apps' ? (
            <>
              <button onClick={() => void doRenameGroup(ctx.title)}>✎ 重命名分类</button>
              <button onClick={() => void doAddApps(ctx.title)}>➕ 添加应用到本分类</button>
              <button className="lp-pop-danger" onClick={() => void doDeleteGroup(ctx.title)}>🗑 删除分类（移入回收站）</button>
            </>
          ) : (
            <>
              <button onClick={() => void doRenameGroup(ctx.title)}>✎ 重命名分组</button>
              <button onClick={() => { setAddForm({ label: '', url: '' }); setAddLinkFor(ctx.title); setCtx(null); }}>➕ 添加网站到本分组</button>
              <button className="lp-pop-danger" onClick={() => void doDeleteGroup(ctx.title)}>🗑 删除本分组</button>
            </>
          )}
        </div>
      )}

      {/* 右键菜单：空白处 */}
      {ctx?.t === 'bg' && (
        <div className="lp-pop" style={{ left: Math.min(ctx.x, window.innerWidth - 250), top: Math.min(ctx.y, window.innerHeight - 260) }} onClick={(e) => e.stopPropagation()}>
          <div className="lp-pop-title">{kind === 'apps' ? '应用导航' : '网站导航'}</div>
          <button onClick={() => void doAddGroup()}>➕ 新建{kind === 'apps' ? '分类' : '分组'}</button>
          {kind === 'nav' && <button onClick={() => { closeMenus(); void doImportAuto(); }}>⚡ 一键导入浏览器书签</button>}
          {kind === 'nav' && <button onClick={() => { closeMenus(); void doImportBookmarks(); }}>📥 从文件导入…</button>}
          {kind === 'apps' && <button onClick={() => { closeMenus(); void chooseFolder(); }}>📁 选择文件夹</button>}
          {kind === 'apps' && <button onClick={() => { closeMenus(); void reload(); }}>⟳ 重新扫描</button>}
        </div>
      )}

      {/* 添加网站表单 */}
      {addLinkFor && (
        <div className="lp-pop" style={{ left: '50%', top: '32%', transform: 'translateX(-50%)' }} onClick={(e) => e.stopPropagation()}>
          <div className="lp-pop-title">添加网站到「{addLinkFor}」</div>
          <input className="lp-pop-input" placeholder="名称（如 GitHub）" value={addForm.label} onChange={(e) => setAddForm({ ...addForm, label: e.target.value })} />
          <input className="lp-pop-input" placeholder="网址（如 github.com）" value={addForm.url} onChange={(e) => setAddForm({ ...addForm, url: e.target.value })} />
          <button onClick={() => void doSaveLink(addLinkFor, null, addForm.label, addForm.url).then(closeMenus)}>保存</button>
          <button onClick={closeMenus}>取消</button>
        </div>
      )}
    </div>
  );
}
