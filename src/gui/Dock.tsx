// Dock（v4.2：底板样式可切换 —— 经典无底板（默认）/ 冰蓝玻璃底板，参考 binglan.win）
// - classic：全透明无底板，图标直接浮在壁纸上（v4.1.2 起的经典观感，保留为默认）
// - glass：冰蓝磨砂玻璃底板（胶囊 + 极细白亮边 + 壁纸取样模糊着色 + 贴轮廓的柔和阴影），色调跟随应用主题
// - 两种样式共用同一套交互；玻璃样式下悬停 1.42× 放大上浮、细竖分隔线，运行态指示点
// - 固定文件管理器 + 应用图标区 + 分隔条 + 内置功能渐变磁贴 + 工作台 + ＋
// - 点击：无窗口 → 启动（按窗口而非进程判断，explorer 常驻也能打开新窗口）；有窗口 → 最小化 / 恢复；双击 → 启动并最大化前置
// - 应用列表：首次自动推荐；用户增删 / 排序后即为显式列表（删空就是空，不再回到自动推荐）
// - 按住拖动排序（邻位平移让位）、右键菜单、＋ 菜单（本地快捷方式 / 已安装应用 / 内置功能）
// - 自动隐藏（WorkTop 时序）：启动即收起；鼠标离开 450ms 收起；主进程 120ms 轮询光标碰边唤起（见 dockWindow.ts）
// - 位置 bottom / left / right / top：左右贴边时条带纵向排列、放大方向朝屏幕内侧（WorkTop .dock-root.left/.right）
// - 替代任务栏（WorkTop replaceTaskbar）：隐藏 Shell_TrayWnd，Dock 占住任务栏那条位置；关闭 Dock / 退出时自动恢复
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../ipc';
import {
  BUILTINS,
  BUILTIN_BY_ID,
  DOCK_CFG_DEFAULTS as DEFAULTS,
  autoScore,
  normalizeConfig,
  type BuiltinDef,
  type BuiltinId,
  type DockApp,
  type DockConfig,
  type DockPosition,
} from './dockConfig';

/** 内置功能图标（内联 SVG，WorkTop Icon 同风格线性描边）：
 *  替代旧版文字字形（⚿ ◷ ⌖ 在 Windows 常见字体缺字形，渲染成衬线块，观感差）。 */
const BUILTIN_ICON_PATHS: Record<string, React.ReactNode> = {
  todo: (
    <>
      <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" />
      <path d="M8.2 12.6l2.6 2.6 5.2-5.8" />
    </>
  ),
  nav: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M15.8 8.2l-2.1 5.5-5.5 2.1 2.1-5.5z" />
    </>
  ),
  note: (
    <>
      <rect x="4.5" y="3.5" width="15" height="17" rx="3" />
      <path d="M8.5 8.2h7M8.5 12h7M8.5 15.8h4.2" />
    </>
  ),
  keys: (
    <>
      <circle cx="7.6" cy="15.6" r="4.1" />
      <path d="M10.6 12.6L20 3.2M14.8 5.4l3.2 3.2M12 8.2l3.2 3.2" />
    </>
  ),
  ai: (
    <>
      <path d="M11 3.6l1.7 4.5 4.5 1.7-4.5 1.7L11 16l-1.7-4.5-4.5-1.7 4.5-1.7z" />
      <path d="M18.4 14.2l1 2.4 2.4 1-2.4 1-1 2.4-1-2.4-2.4-1 2.4-1z" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M12 7.2V12l3.4 2" />
    </>
  ),
  settings: <path d="M4.5 20.5v-6M4.5 10.5v-7M12 20.5v-9M12 7.5v-4M19.5 20.5v-4M19.5 12.5v-9M2 14.5h5M9.5 7.5h5M17 16.5h5" />,
};

function BuiltinIcon({ id, size }: { id: BuiltinId | 'pad'; size: number }): React.ReactElement {
  const padIcon: React.ReactNode = (
    <>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.8" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.8" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.8" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.8" />
    </>
  );
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {id === 'pad' ? padIcon : BUILTIN_ICON_PATHS[id] ?? null}
    </svg>
  );
}

const CFG_KEY = 'md_dock_cfg';
const SCAN_KEY = 'md_dock_scan';
const CUSTOM_KEY = 'md_dock_custom';
/** 旧版图标二进制存储键：迁移到主进程磁盘缓存后仅用于一次性清理（【12】） */
const LEGACY_ICON_KEY = 'md_dock_icons';

const PADDING = 10;
/** 玻璃底板左右内边距（.dock-strip padding） */
const PADDING_X = 14;
/** 玻璃底板柔和阴影的外扩范围（.dock-strip::before 的三层描边，最多 5px）；窗口宽度为它留位 */
const PLATE_HALO = 9;
/** 底板外留白：窗口比底板每边大这么多，给底板投影留位置 */
const PLATE_GAP = 10;
const GAP = 8;
/** 分组分隔线占位宽度：玻璃样式 1px 竖线 + 两侧 7px；经典样式短横杠 8px + 两侧 4px */
const SEP_WIDTH = 15;
const SEP_WIDTH_CLASSIC = 16;
const POPUP_H = 400;
const APP_PICKER_W = 300;
const ADD_BUILTIN_W = 250;
const SETTINGS_W = 250;
const MENU_W = 190;
/** 弹层与窗口左右边缘的最小留白（与 clampLeft 的 8px 一致） */
const POP_MARGIN = 8;
/** 悬停放大倍率（与 styles.css .dock-btn:hover scale 一致） */
const HOVER_SCALE = 1.42;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? ({ ...fallback, ...(JSON.parse(raw) as object) } as T) : fallback;
  } catch {
    return fallback;
  }
}
function readList<T>(key: string): T[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}
function writeJson(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* 配置持久化失败不致命 */
  }
}

/** id → 应用（扫描 + 自选合并，自选排前、同 id 去重） */
function indexApps(): DockApp[] {
  const seen = new Set<string>();
  const out: DockApp[] = [];
  for (const a of [...readList<DockApp>(CUSTOM_KEY), ...readList<DockApp>(SCAN_KEY)]) {
    if (!a || typeof a.id !== 'string' || seen.has(a.id)) continue;
    seen.add(a.id);
    out.push(a);
  }
  return out;
}

/** 自动挑选打分（照 WorkTop scoreOf 口径；用户固定列表后不再使用）—— 实现移至 dockConfig.ts */

function baseName(p: string): string {
  const file = p.split(/[\\/]/).pop() ?? '';
  return file.replace(/\.(exe|lnk|url|app)$/i, '').toLowerCase();
}
/** 【15b】与主进程 exeNameOf 同口径：快捷方式解析目标若是 .exe 取文件名，否则退回快捷方式名 + .exe */
function exeNameOf(a: DockApp): string {
  const base = (a.target ?? a.path).split(/[\\/]/).pop() ?? '';
  if (/\.exe$/i.test(base)) return base.toLowerCase();
  return `${baseName(a.path)}.exe`;
}
/** 【15b】目标 exe 全路径（非 .exe 目标/URL 无法按路径比对，返回 null） */
function targetExePath(a: DockApp): string | null {
  const target = a.target ?? a.path;
  if (!/\.exe$/i.test(target)) return null;
  return target.replace(/\//g, '\\').replace(/\\+/g, '\\').toLowerCase();
}
function normalizeExePath(p: string): string {
  return p.replace(/\//g, '\\').replace(/\\+/g, '\\').toLowerCase();
}

type MenuState =
  | { kind: 'app'; x: number; y: number; app: DockApp }
  | { kind: 'fixed'; x: number; y: number; app: DockApp }
  | { kind: 'missing'; x: number; y: number; id: string }
  | { kind: 'builtin'; x: number; y: number; id: BuiltinId }
  | { kind: 'bar'; x: number; y: number }
  | null;

interface DragState {
  zone: 'apps' | 'builtin';
  from: number;
  to: number;
  active: boolean;
  x0: number;
  y0: number;
  origin: number;
  /** 竖向贴边：沿 Y 轴排序 */
  vertical: boolean;
  size: number;
  gap: number;
}

export function Dock(): React.ReactElement {
  const [cfg, setCfg] = useState<DockConfig>(() => normalizeConfig(readJson<DockConfig>(CFG_KEY, DEFAULTS)));
  /** 最新配置引用（供不依赖 cfg 的定时器读取） */
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const [all, setAll] = useState<DockApp[]>(() => indexApps());
  const [icons, setIcons] = useState<Record<string, string>>({});
  const [running, setRunning] = useState<{ name: string; pid: number; path?: string }[]>([]);
  const [hidden, setHidden] = useState(false);
  const [toast, setToast] = useState<{ text: string; key: number } | null>(null);
  const [menu, setMenu] = useState<MenuState>(null);
  const [plus, setPlus] = useState<{ x: number; y: number } | null>(null);
  const [picker, setPicker] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [biPicker, setBiPicker] = useState<{ x: number; y: number } | null>(null);
  const [settings, setSettings] = useState<{ x: number; y: number } | null>(null);
  const [dragView, setDragView] = useState<{ zone: 'apps' | 'builtin'; from: number; to: number; active: boolean } | null>(null);
  const hideTimer = useRef<number | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const suppressClick = useRef(false);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const appsStripRef = useRef<HTMLDivElement | null>(null);
  const biStripRef = useRef<HTMLDivElement | null>(null);
  /** 交互态上报（1c）：主进程整窗穿透/交互切换只在状态翻转时发 IPC */
  const interactiveRef = useRef(false);
  const stripHoverRef = useRef(false);
  const popupOpenRef = useRef(false);
  const stripLeaveTimer = useRef<number | null>(null);
  /** 图标（【12】）：仅内存态，二进制不再落 localStorage；主进程磁盘缓存负责跨启动复用 */
  const iconsRef = useRef<Record<string, string>>({});
  const iconPendingRef = useRef<Set<string>>(new Set());
  /** 【15b】渲染层关心的候选 exe 名（随 shown/explorer 更新，供主进程补齐进程路径） */
  const candidatesRef = useRef<string[]>([]);
  /** 【15a】短暂提示条定时器 */
  const toastTimer = useRef<number | null>(null);
  /** 玻璃底板背景：底板在屏幕上对应的那块壁纸的模糊小图（主进程取样，见 dockGlass.ts） */
  const [plateBg, setPlateBg] = useState<string | null>(null);
  const plateBgReq = useRef(0);
  /** 主题切换时重新取样（深浅主题的底板着色不同） */
  const [themeTick, setThemeTick] = useState(0);
  useEffect(() => {
    const ob = new MutationObserver(() => setThemeTick((t) => t + 1));
    ob.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => ob.disconnect();
  }, []);

  /** 更新配置（函数式）：始终基于最新持久化状态合并写入。
   *  【修复·删了又回来】旧写法 saveCfg({ ...cfg, … }) 用渲染闭包里的旧快照整体覆盖，
   *  任何一处迟到的旧快照写入都会把已删除的图标原样写回（删 A 成功、再删 B 时 A 复活）。 */
  const saveCfg = useCallback((updater: (prev: DockConfig) => DockConfig) => {
    setCfg((prev) => {
      const next = normalizeConfig(updater(prev));
      writeJson(CFG_KEY, next);
      return next;
    });
  }, []);

  // —— 扫描 + 图标 ——
  const scan = useCallback(async () => {
    try {
      const list = await api.dockScan();
      localStorage.setItem(SCAN_KEY, JSON.stringify(list));
      setAll(indexApps());
    } catch {
      // 保留缓存
    }
  }, []);

  // —— 图标（【11】【12】）——
  // 图标二进制存主进程磁盘缓存，渲染层不落 localStorage（规避 5MB 静默失败）。
  // 按批异步请求、先到先渲染（未到者显示字母 fallback），不阻塞 UI。
  const ensureIcons = useCallback(async (wanted: DockApp[]) => {
    const missing = wanted
      .map((a) => a.path)
      .filter((p) => p && !iconsRef.current[p] && !iconPendingRef.current.has(p));
    if (missing.length === 0) return;
    const BATCH = 16;
    for (let i = 0; i < missing.length; i += BATCH) {
      const batch = missing.slice(i, i + BATCH);
      batch.forEach((p) => iconPendingRef.current.add(p));
      try {
        const { icons: got } = await api.dockIcons(batch);
        if (got && Object.keys(got).length > 0) {
          const merged = { ...iconsRef.current, ...got };
          iconsRef.current = merged;
          setIcons(merged);
        }
      } catch {
        /* 图标提取/缓存读取失败 → 保持字母 fallback，下次可重试 */
      } finally {
        batch.forEach((p) => iconPendingRef.current.delete(p));
      }
    }
  }, []);

  const refreshRunning = useCallback(async () => {
    try {
      // 【15b】把候选 exe 名交给主进程，同名进程只有路径也对得上才算运行中
      const r = await api.dockRunning(candidatesRef.current);
      setRunning(Array.isArray(r?.procs) ? r.procs : []);
    } catch {
      /* 运行态查询失败保持旧值 */
    }
  }, []);

  /** 【15a】短暂提示条：3s 后自动消失 */
  const showToast = useCallback((text: string) => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    setToast({ text, key: Date.now() });
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, 3000);
  }, []);

  // 迁移（【12】）：清理旧版 localStorage 中的图标二进制（可能占满 5MB），一次性执行
  useEffect(() => {
    try {
      localStorage.removeItem(LEGACY_ICON_KEY);
    } catch {
      /* 清理失败不致命 */
    }
  }, []);

  useEffect(() => {
    void scan();
    void refreshRunning();
    // WorkTop：6s 刷新运行态；替代任务栏时 explorer 重启会把任务栏放回来，顺带再隐藏（主进程已隐藏则 no-op）
    const t = window.setInterval(() => {
      void refreshRunning();
      if (cfgRef.current.replaceTaskbar) void api.dockReplaceTaskbar(true);
    }, 6000);
    return () => window.clearInterval(t);
  }, [scan, refreshRunning]);

  // 固定文件管理器（最左，不可移除、不参与排序）
  const explorer = useMemo(() => all.find((a) => /explorer\.exe$/i.test(a.path)), [all]);

  // 当前显示的应用图标：显式列表（含用户删空的列表）按 apps 映射；从未显式管理过 → 自动挑选（去掉固定文件管理器避免重复）
  const appsExplicit = cfg.appsPinned || cfg.apps.length > 0;
  const shown = useMemo<DockApp[]>(() => {
    if (appsExplicit) {
      return cfg.apps.map((id) => all.find((a) => a.id === id)).filter((a): a is DockApp => !!a && a.id !== explorer?.id);
    }
    const ranked = [...all]
      .filter((a) => a.id !== explorer?.id)
      .map((a) => ({ a, s: autoScore(a) }))
      .sort((x, y) => y.s - x.s || x.a.name.localeCompare(y.a.name, 'zh-Hans-CN'));
    const positive = ranked.filter((x) => x.s > 0);
    const pool = positive.length >= 4 ? positive : ranked;
    return pool.slice(0, 10).map((x) => x.a);
  }, [cfg.apps, appsExplicit, all, explorer]);

  const builtinList = useMemo(
    () => cfg.builtin.map((id) => BUILTIN_BY_ID.get(id)).filter((b): b is BuiltinDef => !!b),
    [cfg.builtin],
  );

  // 【15c】固定项占位：用户固定列表里已扫描不到的应用保留槽位（app=null → 已卸载占位）
  const slots = useMemo<{ id: string; app: DockApp | null }[]>(() => {
    if (appsExplicit) {
      return cfg.apps
        .filter((id) => id !== explorer?.id)
        .map((id) => ({ id, app: all.find((a) => a.id === id) ?? null }));
    }
    return shown.map((a) => ({ id: a.id, app: a }));
  }, [cfg.apps, appsExplicit, all, explorer, shown]);
  /** 拖动收笔时取最新槽位（onUp 闭包不依赖渲染快照，避免旧顺序覆盖新配置） */
  const slotsRef = useRef(slots);
  slotsRef.current = slots;

  // 【15b】候选 exe 名同步给运行态查询（主进程据此补齐进程路径）
  const candidateNames = useMemo(
    () => [...new Set([...(explorer ? [explorer] : []), ...shown].map(exeNameOf))],
    [explorer, shown],
  );
  useEffect(() => {
    candidatesRef.current = candidateNames;
    if (candidateNames.length > 0) void refreshRunning();
  }, [candidateNames, refreshRunning]);

  useEffect(() => {
    void ensureIcons([...(explorer ? [explorer] : []), ...shown]);
  }, [shown, explorer, ensureIcons]);

  // —— 替代任务栏（WorkTop replaceTaskbar）：先于 card_resize 发出，主进程同步置位后 card_resize 才按整屏 + 边距 0 定位 ——
  useEffect(() => {
    void api.dockReplaceTaskbar(cfg.replaceTaskbar).catch(() => {
      /* 失败 → 退回任务栏上方 */
    });
  }, [cfg.replaceTaskbar]);

  // 宽度自适应 + 弹层展开时向上加高（cardResize 始终让 Dock 贴底）
  const barHeight = cfg.size + PADDING * 2;
  const cross = Math.round(cfg.size * 1.55 + 34);
  /** 底板样式：classic 全透明无底板（默认）/ glass 冰蓝磨砂玻璃底板（参考 binglan.win） */
  const glass = cfg.style === 'glass';
  /** 玻璃底板才需要的外留白（给投影）；经典样式为 0，保持原几何 */
  const plateGap = glass ? PLATE_GAP : 0;
  /** 弹层与提示条的底边基准：底板顶边再往上 14px */
  const hotBottom = barHeight + plateGap + 14;
  const popupOpen = !!(menu || plus || picker || biPicker || settings);
  // 当前打开弹层的所需宽度（未打开为 0）
  const popupWidth = picker ? APP_PICKER_W : settings ? SETTINGS_W : biPicker ? ADD_BUILTIN_W : popupOpen ? MENU_W : 0;
  useEffect(() => {
    const iconCount = slots.length + (explorer ? 1 : 0);
    const n = Math.max(1, iconCount) + builtinList.length + 2; // + 工作台 + ＋
    // 分隔线：1px 竖线 + 两侧 margin 7（= 15），窗口宽度必须把它算进去，否则最右侧 ＋ 会被裁掉
    const sep = builtinList.length > 0 ? (glass ? SEP_WIDTH : SEP_WIDTH_CLASSIC) : 0;
    // 【7】边缘图标裁切：悬停放大每边溢出 ≈ size×(HOVER_SCALE-1)/2，
    // 与真实 flex 口径对齐：.dock-strip 自带 padding（10，已含在 perSide 内），
    // 且 explorer/apps/sep/builtin/工作台/＋ 的组间 + 组内 gap 合计 ≈ n 个（原按 n-1 少算 8px），
    // 窗口被撑到「内容 + 每边 perSide」后，每边可用空间 = perSide ≥ 放大溢出。
    const perSide = Math.max(glass ? PADDING_X + 1 + PLATE_HALO + 2 : PADDING, Math.ceil((cfg.size * (HOVER_SCALE - 1)) / 2));
    const rowWidth = perSide * 2 + n * cfg.size + n * GAP + sep;
    // 【2】弹层裁切：弹层打开时窗口宽度需容纳「弹层宽 + 左右 margin」，与图标行取最大
    const popWidth = popupWidth > 0 ? popupWidth + POP_MARGIN * 2 : 0;
    const width = Math.max(rowWidth, popWidth);
    // 玻璃底板投影留白：窗口高度 = 底板上方悬停空间 + 底板外留白；弹层打开时按弹层顶边兜底
    const height = Math.max(cross + plateGap, popupOpen ? hotBottom + POPUP_H + 8 : 0);
    // 竖向贴边（WorkTop left/right）：条带纵向排列 → 窗口宽高互换；弹层向屏幕内侧横向扩窗，条带在窗口内贴边不位移
    if (cfg.position === 'left' || cfg.position === 'right') {
      void api.cardsResize('dock', Math.max(cross, popWidth) + plateGap, Math.max(rowWidth, popupOpen ? POPUP_H : 0), cfg.position);
    } else {
      void api.cardsResize('dock', width, height, cfg.position);
    }
  }, [slots.length, explorer, builtinList.length, cfg.size, cfg.position, cfg.style, cfg.replaceTaskbar, cross, popupOpen, popupWidth, hotBottom]);

  // —— 玻璃底板取样（v4.2）——
  // 页面内 backdrop-filter 摸不到桌面壁纸，所以由主进程取「底板正下方那块壁纸」，强模糊后与冰蓝白
  // 着色混合（services/dockGlass.ts）。只在玻璃样式、且 Dock 可见时请求；经典样式不需要。
  // 这里传底板相对窗口客户区的位置，屏幕坐标由主进程换算（window.screenX 在混合缩放多屏下口径不一致）。
  useEffect(() => {
    if (!glass) {
      setPlateBg(null);
      return;
    }
    if (hidden) return; // 隐藏态窗口被挪到屏幕边缘，位置无意义；唤起后会重新取样
    const t = window.setTimeout(() => {
      const strip = stripRef.current;
      if (!strip) return;
      const r = strip.getBoundingClientRect();
      const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
      const seq = ++plateBgReq.current;
      void api
        .dockWallpaperBlur({
          left: Math.round(r.left),
          top: Math.round(r.top),
          w: Math.max(8, Math.round(r.width)),
          h: Math.max(8, Math.round(r.height)),
          theme,
        })
        .then((res) => {
          if (plateBgReq.current !== seq) return; // 已过期（底板又变了）
          setPlateBg(res?.url ?? null);
        })
        .catch(() => {
          if (plateBgReq.current === seq) setPlateBg(null);
        });
    }, 60);
    return () => window.clearTimeout(t);
  }, [glass, hidden, themeTick, slots.length, builtinList.length, cfg.size, cfg.position]);

  // —— 启动即收起（WorkTop onMounted：autohide 时先滑到边缘只留提示线，鼠标碰边再唤起）；设置为开时同样立即收起 ——
  useEffect(() => {
    if (!cfg.autohide) return;
    setHidden(true);
    void api.dockAutoHide(true);
  }, [cfg.autohide]);

  // —— 可见态交互/穿透上报（1c）：strip 悬停 或 任一弹层打开 → 交互；否则透明区穿透 ——
  const reportInteractive = useCallback(() => {
    const want = stripHoverRef.current || popupOpenRef.current;
    if (interactiveRef.current === want) return; // 只在翻转时发 IPC
    interactiveRef.current = want;
    void api.dockSetInteractive(want).catch(() => { /* 上报失败不致命 */ });
  }, []);
  useEffect(() => {
    popupOpenRef.current = popupOpen;
    reportInteractive();
  }, [popupOpen, reportInteractive]);
  const onStripEnter = useCallback(() => {
    if (stripLeaveTimer.current) {
      window.clearTimeout(stripLeaveTimer.current);
      stripLeaveTimer.current = null;
    }
    stripHoverRef.current = true;
    reportInteractive();
  }, [reportInteractive]);
  const onStripLeave = useCallback(() => {
    if (stripLeaveTimer.current) window.clearTimeout(stripLeaveTimer.current);
    // 约 100ms 防抖：避免贴边/图标间移动时反复翻转造成悬停闪烁
    stripLeaveTimer.current = window.setTimeout(() => {
      stripLeaveTimer.current = null;
      stripHoverRef.current = false;
      reportInteractive();
    }, 100);
  }, [reportInteractive]);

  // —— 自动隐藏（主进程下滑 + 光标轮询唤起）——
  const disarmHide = useCallback(() => {
    if (hideTimer.current) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
    setHidden(false);
    void api.dockAutoHide(false);
  }, []);
  const armHide = useCallback(() => {
    if (!cfg.autohide || popupOpen || dragRef.current?.active) return;
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      setHidden(true);
      void api.dockAutoHide(true);
    }, 450); // WorkTop：离开 450ms 后收起
  }, [cfg.autohide, popupOpen]);
  useEffect(() => () => {
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    if (stripLeaveTimer.current) window.clearTimeout(stripLeaveTimer.current);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
  }, []);
  useEffect(() => {
    const off = window.api.onEvent((ev) => {
      if (ev.channel === 'dock:autoshow') {
        const p = (ev.payload ?? {}) as { hidden?: boolean };
        setHidden(!!p.hidden);
        // 5b：唤起后在可见态立即补一次真实查询（隐藏态主进程返回快照，不 spawn tasklist）
        if (!p.hidden) void refreshRunning();
      }
    }, ['dock:autoshow']);
    return off;
  }, [refreshRunning]);

  // 弹层外点击 / Esc 关闭；鼠标移出弹层与底板后自动关闭
  // 说明：Dock 窗口在鼠标离开底板后会切成鼠标穿透，此时「点击外部」的事件到不了页面，
  // 弹层就会一直留在屏幕上（「移出不消失」的根因），所以必须靠移出检测来收起。
  useEffect(() => {
    if (!menu && !plus && !picker && !biPicker && !settings) return;
    let leaveTimer: number | null = null;
    const POPUP_LEAVE_MS = 260; // 离开弹层与底板后多久关闭（留出在两者之间移动的余量）
    const cancelClose = (): void => {
      if (leaveTimer !== null) {
        window.clearTimeout(leaveTimer);
        leaveTimer = null;
      }
    };
    const scheduleClose = (): void => {
      cancelClose();
      leaveTimer = window.setTimeout(() => {
        leaveTimer = null;
        setMenu(null);
        setPlus(null);
        setPicker(false);
        setBiPicker(null);
        setSettings(null);
      }, POPUP_LEAVE_MS);
    };
    const onMove = (e: PointerEvent): void => {
      const target = e.target as HTMLElement | null;
      // 鼠标在弹层上，或在底板上（弹层紧贴底板，二者之间移动不应关闭）→ 不关闭
      const overPopup = !!target?.closest?.('.dock-pop');
      const overStrip = !!stripRef.current && stripRef.current.contains(target as Node);
      if (overPopup || overStrip) cancelClose();
      else if (leaveTimer === null) scheduleClose();
    };
    // 鼠标离开整个窗口（移到桌面 / 其它应用）后不再有 move 事件，按同一延迟关闭
    const onWinLeave = (): void => scheduleClose();
    window.addEventListener('pointermove', onMove, true);
    document.documentElement.addEventListener('mouseleave', onWinLeave);
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('.dock-pop,.dock-btn,.dock-add,.dock-sep')) return;
      setMenu(null);
      setPlus(null);
      setPicker(false);
      setBiPicker(null);
      setSettings(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setMenu(null);
      setPlus(null);
      setPicker(false);
      setBiPicker(null);
      setSettings(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      cancelClose();
      window.removeEventListener('pointermove', onMove, true);
      document.documentElement.removeEventListener('mouseleave', onWinLeave);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu, plus, picker, biPicker, settings]);

  // —— 运行态 ——
  // 【15b】匹配口径与主进程 exeNameOf 对齐（不再用快捷方式名/显示名猜 exe）；
  // 同名进程再用主进程提供的 exe 全路径校验，避免「同名不同路径」误标。
  const isRunning = useCallback(
    (a: DockApp) => {
      const exe = exeNameOf(a);
      const same = running.filter((p) => p.name.toLowerCase() === exe);
      if (same.length === 0) return false;
      const full = targetExePath(a);
      // 无 .exe 目标，或存在无法读取路径的同名进程 → 沿用主进程的 exe 名口径（与切换行为一致）
      if (!full || same.some((p) => !p.path)) return true;
      return same.some((p) => !!p.path && normalizeExePath(p.path) === full);
    },
    [running],
  );

  // —— 点击：单双击分离（双击 = 最大化前置）——
  const launch = useCallback(async (a: DockApp, maximized = false) => {
    if (suppressClick.current) return;
    try {
      await api.dockToggle(a.path, maximized);
      await refreshRunning();
    } catch (e) {
      // 【15a】启动失败（路径无效/快捷方式损坏等）→ 用户可见提示
      const reason = (e as Error)?.message && (e as Error).message !== '[object Object]' ? `（${(e as Error).message}）` : '';
      showToast(`启动失败：${a.name}${reason}`);
    }
  }, [refreshRunning, showToast]);

  const onAppClick = useCallback((a: DockApp, e: React.MouseEvent) => {
    if (suppressClick.current) return;
    // 双击序列的第二次 click（detail=2）交给 onDoubleClick，避免重复触发
    if (e.detail > 1) return;
    setMenu(null);
    setPlus(null);
    setPicker(false);
    setBiPicker(null);
    setSettings(null);
    void launch(a, false);
  }, [launch]);

  const onAppDoubleClick = useCallback((a: DockApp) => {
    if (suppressClick.current) return;
    setMenu(null);
    setPlus(null);
    setPicker(false);
    setBiPicker(null);
    setSettings(null);
    // 双击 = 启动 / 恢复并最大化前置（单击动作已先行执行，顺序可接受）
    void launch(a, true);
  }, [launch]);

  const openBuiltin = useCallback(async (b: BuiltinDef) => {
    setMenu(null);
    setPlus(null);
    setPicker(false);
    setBiPicker(null);
    setSettings(null);
    if (b.action === 'settings') {
      await api.mainOpenSettings();
      return;
    }
    if (b.action === 'launch-apps') {
      await api.launchpadOpen('apps');
      return;
    }
    if (b.action === 'launch-nav') {
      await api.launchpadOpen('nav');
      return;
    }
    if (b.action === 'launch-keys') {
      await api.launchpadOpen('keys');
      return;
    }
    if (b.card) await api.cardsOpen(b.card);
  }, []);

  // —— 拖动排序（应用区 / 内置区各自独立）——
  const startDrag = useCallback((zone: 'apps' | 'builtin', idx: number, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const strip = zone === 'apps' ? appsStripRef.current : biStripRef.current;
    if (!strip) return;
    const rect = strip.getBoundingClientRect();
    dragRef.current = {
      zone,
      from: idx,
      to: idx,
      active: false,
      x0: e.clientX,
      y0: e.clientY,
      // 竖向贴边（left/right）时以条带顶边为原点、沿 Y 轴排序
      origin: cfg.position === 'left' || cfg.position === 'right' ? rect.top : rect.left,
      vertical: cfg.position === 'left' || cfg.position === 'right',
      size: cfg.size,
      gap: GAP,
    };
    setDragView({ zone, from: idx, to: idx, active: false });
  }, [cfg.size]);

  useEffect(() => {
    if (!dragView) return;
    const zoneLen = () => (dragView.zone === 'apps' ? slots.length : builtinList.length);
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (!d.active) {
        if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 8) return;
        d.active = true;
      }
      const step = d.size + d.gap;
      const raw = Math.round(((d.vertical ? e.clientY : e.clientX) - d.origin - d.size / 2) / step);
      const to = Math.min(zoneLen() - 1, Math.max(0, raw));
      if (to !== d.to) {
        d.to = to;
        setDragView({ zone: d.zone, from: d.from, to, active: true });
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      const d = dragRef.current;
      dragRef.current = null;
      setDragView(null);
      if (!d?.active) return;
      suppressClick.current = true;
      window.setTimeout(() => (suppressClick.current = false), 90);
      if (d.to === d.from) return;
      if (d.zone === 'apps') {
        // 【15c】按含占位的槽位顺序重排（占位 id 也一并保留）；槽位取 refs 最新值
        const current = slotsRef.current.map((s) => s.id);
        const [moved] = current.splice(d.from, 1);
        current.splice(d.to, 0, moved);
        setApps(current);
      } else {
        // 函数式更新：基于最新 builtin 重排，不读渲染闭包里的旧 cfg（防旧快照复活已删项）
        saveCfg((prev) => {
          const current = [...prev.builtin];
          const [moved] = current.splice(d.from, 1);
          current.splice(d.to, 0, moved);
          return { ...prev, builtin: current };
        });
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    // shown/builtin 只读当前长度；拖动中顺序变化不影响 from/to 计算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragView?.zone, !!dragView, slots.length, builtinList.length]);

  const iconShift = (i: number, zone: 'apps' | 'builtin'): React.CSSProperties | undefined => {
    const d = dragView;
    if (!d?.active || d.zone !== zone || d.from === d.to) return undefined;
    const step = cfg.size + GAP;
    const between = (d.to < d.from && i >= d.to && i < d.from) || (d.to > d.from && i > d.from && i <= d.to);
    if (!between) return undefined;
    const delta = d.to < d.from ? step : -step;
    const axis = cfg.position === 'left' || cfg.position === 'right' ? 'translateY' : 'translateX';
    return { transform: `${axis}(${delta}px)` };
  };

  // —— 配置操作 ——
  /** 显式设置应用列表（增删 / 排序）：标记 appsPinned，此后空列表就是真的空，不再回到自动推荐 */
  const setApps = useCallback((ids: string[]) => {
    saveCfg((prev) => ({ ...prev, apps: ids, appsPinned: true }));
  }, [saveCfg]);
  const pinOrder = (list: DockApp[]) => setApps(list.map((a) => a.id));
  const removeApp = (id: string) => {
    pinOrder(shown.filter((a) => a.id !== id));
    setMenu(null);
  };
  const addViaDialog = async () => {
    setPlus(null);
    try {
      const added = await api.dockAdd();
      if (!added) return;
      const custom = readList<DockApp>(CUSTOM_KEY);
      if (!custom.some((a) => a.id === added.id)) custom.unshift(added);
      writeJson(CUSTOM_KEY, custom);
      setAll(indexApps());
      setApps([...shown.map((a) => a.id), added.id]);
    } catch (e) {
      window.alert('添加失败：' + (e as Error).message);
    }
  };
  const togglePin = (a: DockApp) => {
    const cur = shown.map((x) => x.id);
    const ids = cur.includes(a.id) ? cur.filter((x) => x !== a.id) : [...cur, a.id];
    setApps(ids);
  };
  const toggleBuiltin = (id: BuiltinId) => {
    saveCfg((prev) => ({
      ...prev,
      builtin: prev.builtin.includes(id) ? prev.builtin.filter((x) => x !== id) : [...prev.builtin, id],
    }));
  };

  const pinned = useMemo(() => new Set(shown.map((a) => a.id)), [shown]);
  const pickerList = useMemo(() => {
    const v = (pickerQuery || '').trim().toLowerCase();
    const source = all.filter((a) => a.id !== explorer?.id);
    const src = v ? source.filter((a) => a.name.toLowerCase().includes(v) || a.group.toLowerCase().includes(v)) : source;
    return [...src].sort(
      (a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)) || autoScore(b) - autoScore(a) || a.name.localeCompare(b.name, 'zh-Hans-CN'),
    );
  }, [all, pickerQuery, pinned, explorer]);

  const clampLeft = (x: number, w: number) => Math.min(Math.max(8, x - w / 2), Math.max(8, window.innerWidth - w - 8));
  const vertical = cfg.position === 'left' || cfg.position === 'right';
  // 弹层估算高度（竖向贴边时用于垂直夹紧；横向贴边只用到宽度）
  const MENU_H = 200;
  const PICKER_H = 380;
  const BI_H = 300;
  const SETTINGS_H = 310; // 设置面板行数变多（含底板样式切换），弹层高度留够
  /** 弹层定位：横向贴边 → 图标行上方、水平夹紧；竖向贴边（WorkTop .pop-layer.left/right）→ 条带内侧、垂直夹紧 */
  const popStyle = (x: number, y: number, w: number, estH: number): React.CSSProperties => {
    if (!vertical) return { left: clampLeft(x, w), bottom: hotBottom };
    const top = Math.min(Math.max(8, y - estH / 2), Math.max(8, window.innerHeight - estH - 8));
    return cfg.position === 'left' ? { left: barHeight + plateGap + 4, top } : { right: barHeight + plateGap + 4, top };
  };

  return (
    <div
      // 位置类名必须是裸的 left/right/bottom/top：styles.css 的竖向样式选择器是 .dock-root.left/.right（与 WorkTop 一致）
  className={'dock-root ' + cfg.position + (hidden ? ' is-hidden' : '') + (glass ? ' glass' : '')}
      onMouseEnter={disarmHide}
      onMouseLeave={() => {
        dragRef.current = null;
        setDragView(null);
        armHide();
      }}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest('.dock-btn,.dock-add,.dock-pop')) return;
        e.preventDefault();
        setMenu({ kind: 'bar', x: e.clientX, y: e.clientY });
      }}
    >
      <span className="dock-hot" />
      <div
        className="dock-strip no-drag"
        ref={stripRef}
        style={glass && plateBg ? ({ backgroundImage: `url("${plateBg}")` } as React.CSSProperties) : undefined}
        onMouseEnter={onStripEnter}
        onMouseLeave={onStripLeave}
      >
        {explorer && (
          <button
            className="dock-btn"
            style={{ width: cfg.size, height: cfg.size }}
            title={explorer.name}
            onClick={(e) => onAppClick(explorer, e)}
            onDoubleClick={() => onAppDoubleClick(explorer)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ kind: 'fixed', x: e.clientX, y: e.clientY, app: explorer });
            }}
          >
            {icons[explorer.path] ? (
              <img className="dock-img" src={`data:image/png;base64,${icons[explorer.path]}`} alt="" draggable={false} />
            ) : (
              <span className="dock-fallback">{explorer.name.slice(0, 1).toUpperCase()}</span>
            )}
            <span className={'dock-dot' + (isRunning(explorer) ? ' on' : '')} />
          </button>
        )}

        <div className="dock-apps" ref={appsStripRef}>
          {slots.map((s, i) =>
            s.app ? (
              <button
                key={s.id}
                className={'dock-btn' + (dragView?.active && dragView.zone === 'apps' && dragView.from === i ? ' dragging' : '')}
                style={{ width: cfg.size, height: cfg.size, ...iconShift(i, 'apps') }}
                title={s.app.name}
                onClick={(e) => onAppClick(s.app!, e)}
                onDoubleClick={() => onAppDoubleClick(s.app!)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ kind: 'app', x: e.clientX, y: e.clientY, app: s.app! });
                }}
                onPointerDown={(e) => startDrag('apps', i, e)}
              >
                {icons[s.app.path] ? (
                  <img className="dock-img" src={`data:image/png;base64,${icons[s.app.path]}`} alt="" draggable={false} />
                ) : (
                  <span className="dock-fallback">{s.app.name.slice(0, 1).toUpperCase()}</span>
                )}
                <span className={'dock-dot' + (isRunning(s.app) ? ' on' : '')} />
              </button>
            ) : (
              // 【15c】固定项丢失（已卸载/快捷方式失效）→ 灰显占位，右键可移除
              <button
                key={s.id}
                className="dock-btn dock-missing"
                style={{ width: cfg.size, height: cfg.size, ...iconShift(i, 'apps') }}
                title="固定项已失效（应用已卸载或路径变更），右键可移除"
                onClick={() => showToast('固定项已失效：应用已卸载或路径变更，右键可移除')}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ kind: 'missing', x: e.clientX, y: e.clientY, id: s.id });
                }}
                onPointerDown={(e) => startDrag('apps', i, e)}
              >
                <span className="dock-fallback dock-missing-bg">?</span>
                <span className="dock-missing-tag">已卸载</span>
              </button>
            ),
          )}
        </div>

        {builtinList.length > 0 && <span className="dock-sep" />}
        <div className="dock-builtin" ref={biStripRef}>
          {builtinList.map((b, i) => (
            <button
              key={b.id}
              className={'dock-btn' + (dragView?.active && dragView.zone === 'builtin' && dragView.from === i ? ' dragging' : '')}
              style={{ width: cfg.size, height: cfg.size, ...iconShift(i, 'builtin') }}
              title={b.name}
              onClick={() => void openBuiltin(b)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ kind: 'builtin', x: e.clientX, y: e.clientY, id: b.id });
              }}
              onPointerDown={(e) => startDrag('builtin', i, e)}
            >
              <span className="dock-bi-tile" style={{ background: b.bg }}>
                <BuiltinIcon id={b.id} size={Math.round(cfg.size * 0.52)} />
              </span>
            </button>
          ))}
        </div>

        <button
          className="dock-btn dock-pad"
          style={{ width: cfg.size, height: cfg.size }}
          title="应用导航"
          onClick={() => void api.launchpadOpen('apps')}
        >
          <span className="dock-bi-tile dock-pad-tile">
            <BuiltinIcon id="pad" size={Math.round(cfg.size * 0.5)} />
          </span>
        </button>

        <button
          className="dock-add"
          style={{ width: cfg.size, height: cfg.size }}
          title="添加到 Dock"
          onClick={(e) => {
            e.stopPropagation();
            setPlus({ x: e.clientX, y: e.clientY });
            setPicker(false);
            setBiPicker(null);
            setSettings(null);
            setMenu(null);
          }}
        >
          {glass ? (
            /* 玻璃底板：细线加号（binglan 同款线性描边，避免 Windows 字体回退成衬线 + 号） */
            <svg
              width={Math.round(cfg.size * 0.34)}
              height={Math.round(cfg.size * 0.34)}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M12 5.5v13M5.5 12h13" />
            </svg>
          ) : (
            '+'
          )}
        </button>
      </div>

      {menu && (
        <div
          className="dock-pop dock-menu"
          style={popStyle(menu.x, menu.y, MENU_W, MENU_H)}
          onContextMenu={(e) => e.preventDefault()}
        >
          {menu.kind === 'bar' ? (
            <>
              <button onClick={() => { setMenu(null); setSettings({ x: menu.x, y: menu.y }); }}>Dock 设置…</button>
              <button onClick={() => { setMenu(null); void api.snipStart(); }}>截图并复制</button>
              <button onClick={() => { setMenu(null); saveCfg((p) => ({ ...p, replaceTaskbar: false })); }}>恢复 Windows 任务栏</button>
              <button onClick={() => { setMenu(null); void scan(); }}>重新扫描开始菜单</button>
              <hr />
              <button onClick={() => { setMenu(null); void api.cardsClose('dock'); }}>关闭 Dock</button>
              <button className="danger" onClick={() => { setMenu(null); void api.appQuit(); }}>退出 MindDock</button>
            </>
          ) : menu.kind === 'builtin' ? (
            <>
              <button onClick={() => { setMenu(null); const b = BUILTIN_BY_ID.get(menu.id); if (b) void openBuiltin(b); }}>打开</button>
              <button onClick={() => { toggleBuiltin(menu.id); setMenu(null); }}>从 Dock 移除</button>
              <button onClick={() => { setMenu(null); setSettings({ x: menu.x, y: menu.y }); }}>Dock 设置…</button>
            </>
          ) : menu.kind === 'missing' ? (
            // 【15c】占位项菜单：应用已卸载/路径变更，只能移除槽位
            <>
              <button
                className="danger"
                onClick={() => {
                  setApps(cfg.apps.filter((id) => id !== menu.id));
                  setMenu(null);
                }}
              >
                从 Dock 移除
              </button>
            </>
          ) : (
            <>
              <button onClick={() => { setMenu(null); void launch(menu.app); }}>打开</button>
              <button onClick={() => { setMenu(null); void api.dockReveal(menu.app.path); }}>在文件夹中显示</button>
              {menu.kind === 'app' && <button className="danger" onClick={() => removeApp(menu.app.id)}>从 Dock 移除</button>}
              <button onClick={() => { setMenu(null); setSettings({ x: menu.x, y: menu.y }); }}>Dock 设置…</button>
            </>
          )}
        </div>
      )}

      {plus && (
        <div className="dock-pop dock-menu" style={popStyle(plus.x, plus.y, MENU_W, MENU_H)}>
          <button onClick={() => void addViaDialog()}>添加本地快捷方式…</button>
          <button onClick={() => { setPlus(null); setPicker(true); setBiPicker(null); setSettings(null); setMenu(null); }}>从已安装应用选择…</button>
          <button onClick={() => { setPlus(null); setBiPicker({ x: plus.x, y: plus.y }); setPicker(false); setSettings(null); setMenu(null); }}>添加内置功能…</button>
        </div>
      )}

      {picker && (
        <div className="dock-pop dock-picker" style={popStyle(window.innerWidth / 2, window.innerHeight / 2, APP_PICKER_W, PICKER_H)}>
          <input
            className="dock-picker-search"
            placeholder="搜索应用…"
            value={pickerQuery}
            onChange={(e) => setPickerQuery(e.target.value)}
            autoFocus
          />
          <div className="dock-picker-list">
            {pickerList.slice(0, 80).map((a) => (
              <button key={a.id} className={'dock-picker-row' + (pinned.has(a.id) ? ' on' : '')} onClick={() => togglePin(a)}>
                <span className="dock-picker-check">{pinned.has(a.id) ? '✓' : ''}</span>
                <span className="dock-picker-name">{a.name}</span>
                <span className="dock-picker-group">{a.group || '应用'}</span>
              </button>
            ))}
            {pickerList.length === 0 && <div className="dock-picker-empty">未找到应用</div>}
          </div>
          <div className="dock-picker-hint">勾选固定到 Dock · 取消勾选即移除 · 拖动图标可排序</div>
        </div>
      )}

      {biPicker && (
        <div className="dock-pop dock-bi-picker" style={popStyle(biPicker.x, biPicker.y, ADD_BUILTIN_W, BI_H)}>
          <div className="dock-bi-title">内置功能</div>
          {BUILTINS.map((b) => {
            const on = cfg.builtin.includes(b.id);
            return (
              <button key={b.id} className={'dock-bi-row' + (on ? ' on' : '')} onClick={() => toggleBuiltin(b.id)}>
                <span className="dock-bi-mini" style={{ background: b.bg }}>
                  <BuiltinIcon id={b.id} size={13} />
                </span>
                <span className="dock-bi-name">{b.name}</span>
                <span className="dock-bi-check">{on ? '✓' : ''}</span>
              </button>
            );
          })}
        </div>
      )}

      {settings && (
        <div className="dock-pop dock-settings" style={popStyle(settings.x, settings.y, SETTINGS_W, SETTINGS_H)}>
          <div className="dock-bi-title">Dock 设置</div>
          <div className="dock-settings-row">
            <span>自动隐藏</span>
            <button className={'dock-toggle' + (cfg.autohide ? ' on' : '')} onClick={() => saveCfg((p) => ({ ...p, autohide: !p.autohide }))}>
              {cfg.autohide ? '开' : '关'}
            </button>
          </div>
          <div className="dock-settings-row">
            <span>替代任务栏</span>
            <button className={'dock-toggle' + (cfg.replaceTaskbar ? ' on' : '')} onClick={() => saveCfg((p) => ({ ...p, replaceTaskbar: !p.replaceTaskbar }))}>
              {cfg.replaceTaskbar ? '开' : '关'}
            </button>
          </div>
          <div className="dock-settings-row">
            <span>图标大小</span>
            <span className="dock-size-group">
              {[40, 46, 52].map((s) => (
                <button key={s} className={cfg.size === s ? 'on' : ''} onClick={() => saveCfg((p) => ({ ...p, size: s }))}>{s}</button>
              ))}
            </span>
          </div>
          <div className="dock-settings-row">
            <span>底板样式</span>
            <span className="dock-style-group">
              {([['classic', '经典'], ['glass', '冰蓝玻璃']] as const).map(([s, label]) => (
                <button key={s} className={cfg.style === s ? 'on' : ''} onClick={() => saveCfg((p) => ({ ...p, style: s }))}>
                  {label}
                </button>
              ))}
            </span>
          </div>
          <div className="dock-settings-row">
            <span>位置</span>
            <span className="dock-size-group">
              {([['bottom', '底部'], ['left', '左侧'], ['right', '右侧'], ['top', '顶部']] as const).map(([p, label]) => (
                <button key={p} className={cfg.position === p ? 'on' : ''} onClick={() => saveCfg((p2) => ({ ...p2, position: p }))}>{label}</button>
              ))}
            </span>
          </div>
          <button className="dock-settings-wide" onClick={() => void scan()}>重新扫描开始菜单</button>
          <button className="dock-settings-wide" onClick={() => { setSettings(null); void api.mainOpenSettings(); }}>打开完整设置</button>
          <button className="dock-settings-wide" onClick={() => { setSettings(null); void api.cardsClose('dock'); }}>关闭 Dock</button>
        </div>
      )}

      {shown.length === 0 && !explorer && <div className="dock-empty">点击 ＋ 添加应用</div>}

      {/* 【15a】启动失败等提示：渲染在 Dock 上方，3s 自动消失（showToast 控制） */}
      {toast && (
        <div key={toast.key} className="dock-toast" style={vertical ? { top: '50%' } : { bottom: hotBottom }}>
          {toast.text}
        </div>
      )}
    </div>
  );
}
