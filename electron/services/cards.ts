// 卡片窗口系统（M6，功能清单 5-2）：卡片 = 独立透明 BrowserWindow
// - 无边框/透明/置顶/不进任务栏/可缩放/无阴影；preload 与主窗口一致（同一 IPC 白名单）
// - 渲染页复用主窗口入口：URL 参数 ?card=<kind> → App.tsx 卡片路由
// - 布局持久化：dataDir/cards-layout.json；窗口 moved/resized 自动保存
// - 卡片内容变化经 broadcast('vault:changed') 广播到所有窗口（含卡片）
import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import type { IpcContext } from '../ipc';
import type { CardKind, CardRect, DockPosition } from '../../shared/types';
import { applyDesktopLayer, keepAtBottom } from './winlayer';
import { disposeDockAutoHide, placeDockRect, revealDock, setDockInteractive, setDockEdge } from './dockWindow';
import { restoreTaskbar } from './taskbar';
import { rendererBaseUrl } from './runtime';

const CARD_KINDS: CardKind[] = ['clock', 'nav', 'keys', 'ai', 'dock'];

// 尺寸表对齐 WorkTop v3.4 CARD_SIZE（lib/config.ts）；dock 由渲染层按图标数量自适应。
// clock（时间 · 日历 · 待办合并卡）切到日历模式时渲染层会按需自动加高，见 ClockCard.tsx。
const DEFAULT_SIZES: Record<CardKind, { w: number; h: number }> = {
  clock: { w: 320, h: 300 },
  nav: { w: 330, h: 250 },
  keys: { w: 290, h: 230 },
  ai: { w: 300, h: 240 },
  dock: { w: 820, h: 108 },
};

const MIN_SIZES: Partial<Record<CardKind, { w: number; h: number }>> = {
  clock: { w: 240, h: 180 },
  nav: { w: 250, h: 170 },
  keys: { w: 220, h: 140 },
  ai: { w: 240, h: 170 },
};

const openCards = new Map<CardKind, BrowserWindow>();
/** 锁定态：点击不激活 / 不抬升 Z 序（桌面小组件语义） */
const lockedCards = new Set<CardKind>();
/** 每张卡的沉底自检定时器清理函数 */
const bottomCleanup = new Map<CardKind, () => void>();
let layoutSaveTimer: NodeJS.Timeout | null = null;

function layoutFile(ctx: IpcContext): string {
  return path.join(ctx.paths.configDir, 'cards-layout.json');
}

function loadLayout(ctx: IpcContext): Record<string, CardRect> {
  try {
    const raw = JSON.parse(fs.readFileSync(layoutFile(ctx), 'utf8')) as Record<string, CardRect>;
    // 已下线的卡片种类不再保留布局，避免配置文件里留下死条目
    for (const k of Object.keys(raw)) {
      if (!CARD_KINDS.includes(k as CardKind)) delete raw[k];
    }
    // 旧版「时间 · 日历」卡的默认尺寸（240×262）对合并后的卡太小：视作未保存，改用新的默认尺寸。
    // 只匹配这个精确值，用户手动调整过的尺寸照常恢复。
    const oldClock = raw.clock;
    if (oldClock && typeof oldClock === 'object' && oldClock.w === 240 && oldClock.h === 262) delete raw.clock;
    return raw;
  } catch {
    return {};
  }
}

function saveLayout(ctx: IpcContext, rects: Record<string, CardRect>): void {
  try {
    fs.mkdirSync(ctx.paths.configDir, { recursive: true });
    fs.writeFileSync(layoutFile(ctx), JSON.stringify(rects, null, 2));
  } catch {
    // 持久化失败不致命
  }
}

/** 光标所在显示器（多屏：dock 跟随鼠标） */
function cursorDisplay(): Electron.Display {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

/** 有效工作区：任务栏自动隐藏时 Windows 上报 workArea == 屏幕 bounds（未排除任何区域），
 *  此时 dock 贴 workArea 边缘即贴屏幕边缘，符合预期；非自动隐藏时已正确排除任务栏。 */
/** Dock「替代任务栏」模式（ipc dock_replace_taskbar 置位）：Dock 占住任务栏那条位置 → 按整屏而非工作区定位，边距 0 */
let dockReplaceTaskbar = false;
export function setDockReplaceTaskbar(on: boolean): void {
  dockReplaceTaskbar = on;
}

function effectiveWorkArea(d: Electron.Display): Electron.Rectangle {
  // 替代任务栏：任务栏已隐藏，整块屏幕都可用（WorkTop placeByWorkArea 用 mon.size 而非 workArea）
  return dockReplaceTaskbar ? d.bounds : d.workArea;
}

function clampRect(r: CardRect): CardRect {
  // 按矩形中心所在显示器裁剪：避免把已有其它屏的卡片拉回主屏（多屏回归）
  const wa = effectiveWorkArea(screen.getDisplayNearestPoint({ x: r.x + Math.round(r.w / 2), y: r.y + Math.round(r.h / 2) }));
  const x = Math.min(Math.max(r.x, wa.x - r.w + 80), wa.x + wa.width - 80);
  const y = Math.min(Math.max(r.y, wa.y - r.h + 40), wa.y + wa.height - 40);
  return { x, y, w: r.w, h: r.h };
}

function defaultRect(kind: CardKind, dockPos: DockPosition = 'bottom'): CardRect {
  const { w, h } = DEFAULT_SIZES[kind];
  // 初始显示：dock 出现在鼠标所在显示器；其它卡片仍需主屏右上角默认位
  const wa = kind === 'dock' ? effectiveWorkArea(cursorDisplay()) : screen.getPrimaryDisplay().workArea;
  if (kind === 'dock') {
    // 首帧即按配置位置贴边（与 placeDock 同口径），避免 position≠bottom 时先贴底再重定位的闪位
    return placeDock(wa, w, h, dockPos);
  }
  // 默认：右上角纵向排布
  const index = Math.max(0, CARD_KINDS.indexOf(kind));
  return { x: wa.x + wa.width - w - 24, y: wa.y + 40 + ((index * (h + 16)) % Math.max(200, wa.height - h - 60)), w, h };
}

/** dock 位置配置：落盘 配置/dock-position.json（主进程创建窗口时先读，渲染层 cardResize 时写） */
function dockPositionFile(ctx: IpcContext): string {
  return path.join(ctx.paths.configDir, 'dock-position.json');
}

let dockPosCache: DockPosition | null = null;

function loadDockPosition(ctx: IpcContext): DockPosition {
  if (dockPosCache) return dockPosCache;
  try {
    const v = JSON.parse(fs.readFileSync(dockPositionFile(ctx), 'utf8')) as { position?: unknown };
    dockPosCache = v.position === 'left' || v.position === 'right' || v.position === 'top' ? v.position : 'bottom';
  } catch {
    dockPosCache = 'bottom'; // 无配置/损坏 → 回落 bottom
  }
  return dockPosCache;
}

function saveDockPosition(ctx: IpcContext, position: DockPosition): void {
  if (dockPosCache === position) return;
  dockPosCache = position;
  try {
    fs.mkdirSync(ctx.paths.configDir, { recursive: true });
    fs.writeFileSync(dockPositionFile(ctx), JSON.stringify({ position }, null, 2));
  } catch {
    // 持久化失败不致命
  }
}

/**
 * 把卡片挂到桌面层（WorkTop 语义，见 winlayer.ts）：
 *   - 不用 owner 链（setParentWindow 会让卡片永远画在主窗口之上且随主窗最小化），
 *     改为独立普通窗口 + WS_EX_NOACTIVATE（锁定态）+ HWND_BOTTOM。
 *   - 卡片不会出现在任务栏 / Alt+Tab（skipTaskbar），普通窗口可以盖住它们。
 */
function attachToDesktop(kind: CardKind, win: BrowserWindow): void {
  bottomCleanup.get(kind)?.();
  bottomCleanup.delete(kind);
  const refresh = (): void => applyDesktopLayer(win, lockedCards.has(kind));
  refresh();
  // 打开后等一帧再压一次：窗口刚 show 时 Windows 可能把它抬到前台
  setTimeout(() => {
    if (!win.isDestroyed()) refresh();
  }, 80);
  const cleanup = keepAtBottom(win, lockedCards.has(kind));
  bottomCleanup.set(kind, cleanup);
}

/** 渲染页加载：正式运行 app:// 协议（Worker/WASM 可用）；开发期 vite URL + query。判定见 services/runtime.ts */
export function loadRendererPage(win: BrowserWindow, query: Record<string, string>): void {
  const u = new URL(rendererBaseUrl());
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
  void win.loadURL(u.toString());
}

export function cardOpen(ctx: IpcContext, kind: CardKind): { ok: boolean; existed: boolean } {
  if (!CARD_KINDS.includes(kind)) throw new Error(`未知卡片类型: ${kind}`);
  const existing = openCards.get(kind);
  if (existing && !existing.isDestroyed()) {
    if (kind === 'dock') {
      // Dock 是常驻工具条：入口点击 = 「唤起并摆到当前光标所在的屏」，不能只 show()。
      // 旧实现 show()+focus() 对隐藏态（窗口滑到屏幕外 + 渲染层 is-hidden）是空操作，
      // 表现为「点工具栏 Dock 没反应 / Dock 卡在副屏」，即 Dock 无法启用。
      const pos = loadDockPosition(ctx);
      const wa = effectiveWorkArea(cursorDisplay());
      const b = existing.getBounds();
      const r = placeDock(
        wa,
        Math.max(120, Math.min(b.width, wa.width - 40)),
        Math.max(48, Math.min(b.height, wa.height - 40)),
        pos,
      );
      setDockEdge(existing, pos); // 方向先接线：随后 placeDockRect 走的是同方向
      placeDockRect(existing, r); // 更新 base（隐藏态会先摆到该方向的新隐藏位）
      revealDock(existing, undefined, 12000); // 真正摆回可见位置 + 通知渲染层清 is-hidden（12s 内没去用才收起）
      existing.focus();
    } else {
      existing.showInactive();
      attachToDesktop(kind, existing);
    }
    return { ok: true, existed: true };
  }
  const layout = loadLayout(ctx);
  const saved = layout[kind];
  const def = defaultRect(kind, kind === 'dock' ? loadDockPosition(ctx) : 'bottom');
  // dock 的 x/y 由 position 配置驱动（光标屏居中贴边），不能沿用旧布局坐标，
  // 否则多屏切换后会先出现在上次的显示器；其它卡片照旧恢复布局。
  // dock 的 w/h 也不沿用：尺寸由渲染层按图标数算出后 cardResize 下发（dock 不可拖拽缩放），
  // 旧布局里的 523×489 之类的残留会让首帧出现一个巨型空白条。
  const merged = saved && kind !== 'dock' ? { ...def, ...saved } : def;
  const rect = clampRect(merged);
  const win = new BrowserWindow({
    x: rect.x,
    y: rect.y,
    width: rect.w,
    height: rect.h,
    minWidth: kind === 'dock' ? 300 : MIN_SIZES[kind]?.w ?? 180,
    minHeight: kind === 'dock' ? 48 : MIN_SIZES[kind]?.h ?? 100,
    frame: false,
    transparent: true,
    // 桌面卡片语义：普通卡片**不**置顶——它们属于桌面层，不应盖在其他应用之上。
    // 只有 Dock 需要浮在桌面之上（它是常驻工具条）。
    alwaysOnTop: kind === 'dock',
    skipTaskbar: true,
    // Dock 禁止用户拖拽改尺寸（渲染层按图标数自适应宽度，程序 setBounds/cardResize 不受影响）
    resizable: kind !== 'dock',
    hasShadow: false,
    // 打开卡片不抢走当前焦点（由下方 showInactive 保证）。
    // 注意：不能设 focusable:false —— Windows 上不可聚焦窗口收不到输入事件，
    // 卡片内的输入框（AI 卡 / 待办卡）会失效。
    show: false,
    title: `MindDock 卡片 · ${kind}`,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  openCards.set(kind, win);
  if (kind === 'dock') {
    win.setAlwaysOnTop(true, 'floating');
    // Dock 是常驻工具条：必须真正 show()。实测 showInactive() 在
    // transparent + alwaysOnTop 窗口上不生效（visible=true 但屏幕上不绘制）。
    // 初始交互态为 false（透明边缘先穿透，渲染层 strip 悬停后上报 true）。
    setDockInteractive(win, false);
    win.show();
  } else {
    // 桌面层：独立普通窗口 + 沉底（普通窗口可覆盖；锁定态点击不激活）。
    win.showInactive(); // 普通卡片显示但不夺焦点
    attachToDesktop(kind, win);
    win.on('show', () => {
      if (!win.isDestroyed()) attachToDesktop(kind, win);
    });
  }
  win.on('closed', () => {
    openCards.delete(kind);
    lockedCards.delete(kind);
    if (kind === 'dock') {
      disposeDockAutoHide();
      // 替代任务栏模式下关闭 Dock：任务栏必须回来（WorkTop 事故：Dock 关闭丢任务栏）
      restoreTaskbar();
      setDockReplaceTaskbar(false);
    }
    bottomCleanup.get(kind)?.();
    bottomCleanup.delete(kind);
  });
  // moved/resized 自动持久化（去抖）
  const persist = (): void => {
    if (layoutSaveTimer) clearTimeout(layoutSaveTimer);
    layoutSaveTimer = setTimeout(() => {
      const b = win.isDestroyed() ? null : win.getBounds();
      if (!b) return;
      const rects = loadLayout(ctx);
      rects[kind] = { x: b.x, y: b.y, w: b.width, h: b.height };
      saveLayout(ctx, rects);
    }, 400);
  };
  win.on('moved', persist);
  win.on('resized', persist);
  win.on('close', () => {
    if (layoutSaveTimer) clearTimeout(layoutSaveTimer);
    const b = win.getBounds();
    const rects = loadLayout(ctx);
    rects[kind] = { x: b.x, y: b.y, w: b.width, h: b.height };
    saveLayout(ctx, rects);
  });
  loadRendererPage(win, { card: kind });
  return { ok: true, existed: false };
}

export function cardClose(_ctx: IpcContext, kind: CardKind): { ok: boolean } {
  const win = openCards.get(kind);
  if (win && !win.isDestroyed()) win.close();
  openCards.delete(kind);
  return { ok: true };
}

/** 锁定态切换：WS_EX_NOACTIVATE = 点击不激活/不抬升 Z 序（桌面小组件）；解锁恢复可交互 */
export function cardSetLocked(_ctx: IpcContext, kind: CardKind, locked: boolean): { ok: boolean } {
  if (locked) lockedCards.add(kind);
  else lockedCards.delete(kind);
  const win = openCards.get(kind);
  if (win && !win.isDestroyed() && kind !== 'dock') attachToDesktop(kind, win);
  return { ok: true };
}

export function cardGetLayout(ctx: IpcContext): Record<string, CardRect> {
  return loadLayout(ctx);
}

export function cardSetLayout(ctx: IpcContext, rects: Record<string, CardRect>): { ok: boolean } {
  saveLayout(ctx, rects);
  return { ok: true };
}

/** 按任务栏位置把 dock 贴到光标所在显示器的工作区对应边缘（居中） */
function placeDock(wa: Electron.Rectangle, width: number, height: number, position: DockPosition): CardRect {
  const M = dockReplaceTaskbar ? 0 : 8; // 与底边呼吸位一致
  switch (position) {
    case 'left':
      return { x: wa.x + M, y: wa.y + Math.round((wa.height - height) / 2), w: width, h: height };
    case 'right':
      return { x: wa.x + wa.width - width - M, y: wa.y + Math.round((wa.height - height) / 2), w: width, h: height };
    case 'top':
      return { x: wa.x + Math.round((wa.width - width) / 2), y: wa.y + M, w: width, h: height };
    default:
      return { x: wa.x + Math.round((wa.width - width) / 2), y: wa.y + wa.height - height - M, w: width, h: height };
  }
}

export function cardResize(ctx: IpcContext, kind: string, w: number, h: number, position: DockPosition = 'bottom'): { ok: boolean } {
  const win = openCards.get(kind as CardKind);
  if (!win || win.isDestroyed()) return { ok: false };
  // 多屏：按光标所在显示器的工作区定位；workArea 已处理任务栏（自动隐藏时=全屏边缘）
  const wa = effectiveWorkArea(cursorDisplay());
  const width = Math.max(120, Math.min(Math.round(w), wa.width - 40));
  const height = Math.max(48, Math.min(Math.round(h), wa.height - 40));
  if (kind === 'dock') {
    // 每次尺寸变化都重新定位（增减图标 / 弹层展开后仍贴边居中）。注意 Electron setBounds 只认 width/height 键，
    // 直接传 CardRect{w,h} 会只移动不缩放（v4.1.2 实测：＋/工作台被裁切即此因）
    const r = placeDock(wa, width, height, position);
    setDockEdge(win, position); // 先接线方向再摆位：隐藏态会按新方向滑到隐藏位置
    placeDockRect(win, r); // 隐藏态感知：启动即收起后再次 resize 不会被摆回可见位置
    saveDockPosition(ctx, position); // 记住位置，下次创建窗口首帧即按此贴边
  } else {
    win.setBounds({ x: win.getBounds().x, y: win.getBounds().y, width, height });
  }
  return { ok: true };
}

export function cardIsOpen(kind: CardKind): boolean {
  const win = openCards.get(kind);
  return !!win && !win.isDestroyed();
}

/** 取已打开的卡片窗口（Dock 自动隐藏等主进程窗口操作使用） */
export function getOpenCard(kind: CardKind): BrowserWindow | null {
  const win = openCards.get(kind);
  return win && !win.isDestroyed() ? win : null;
}

/** 关闭全部卡片（退出前调用） */
// ================== 交互动效：JS 拖动（提示词 7）+ 展开morph（提示词 4）==================
const dragState = new Map<CardKind, { x0: number; y0: number; base: CardRect }>();
const expandedBase = new Map<CardKind, CardRect>();
const GRID = 8;
const MAGNET = 14;

/**
 * 说明：animateBounds 跑在主进程（BrowserWindow.setBounds），主进程没有 DOM rAF。
 * 因此用固定 16ms 的 setInterval 驱动 + 基于起始时间的单帧计算（与 rAF 语义等价且帧间隔稳定）。
 * 记录每窗口的活动帧句柄：新动画开始时先取消旧动画，避免两次 setBounds 交错导致抖跳。
 * 支持「直接到终态」：矩形相同或时长 <=0 时一次 setBounds，不走逐帧。
 */
const animFrames = new Map<BrowserWindow, NodeJS.Timeout>();

function applyBounds(win: BrowserWindow, rect: CardRect): void {
  if (win.isDestroyed()) return;
  win.setBounds({
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.w),
    height: Math.round(rect.h),
  });
}

function animateBounds(win: BrowserWindow, from: CardRect, to: CardRect, ms = 200): Promise<void> {
  // 清理同一窗口上未结束的上一段动画（防止逐帧互相覆盖）
  const prev = animFrames.get(win);
  if (prev) {
    clearInterval(prev);
    animFrames.delete(win);
  }
  // 终态直达：无位移或无需动画时一次到位，避免无谓逐帧
  if (ms <= 0 || (from.x === to.x && from.y === to.y && from.w === to.w && from.h === to.h)) {
    applyBounds(win, to);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const t0 = Date.now();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      const timer = animFrames.get(win);
      if (timer) clearInterval(timer);
      animFrames.delete(win);
      resolve();
    };
    const tick = () => {
      if (win.isDestroyed()) {
        finish();
        return;
      }
      const p = Math.min(1, (Date.now() - t0) / ms);
      if (p >= 1) {
        // 末帧直接落到精确终态，避免浮点误差导致的像素级跳变
        applyBounds(win, to);
        finish();
        return;
      }
      const ease = 1 - Math.pow(2, -10 * p) * Math.cos((p * 6) / 0.4); // 轻微过冲的弹性
      applyBounds(win, {
        x: from.x + (to.x - from.x) * ease,
        y: from.y + (to.y - from.y) * ease,
        w: from.w + (to.w - from.w) * ease,
        h: from.h + (to.h - from.h) * ease,
      });
    };
    animFrames.set(win, setInterval(tick, 16));
    tick();
  });
}

function snapRect(rect: CardRect, others: CardRect[]): CardRect {
  let r = { ...rect };
  // 网格吸附 8px
  r.x = Math.round(r.x / GRID) * GRID;
  r.y = Math.round(r.y / GRID) * GRID;
  // 邻卡边缘磁吸（左右上对齐 + 贴靠）
  let best: { d: number; fix: (v: CardRect) => CardRect } | null = null;
  const tryEdge = (delta: number, apply: (v: CardRect) => CardRect) => {
    const d = Math.abs(delta);
    if (d <= MAGNET && (!best || d < best.d)) best = { d, fix: apply };
  };
  for (const o of others) {
    tryEdge(r.x - (o.x + o.w), (v) => ({ ...v, x: o.x + o.w }));          // 贴右缘
    tryEdge(r.x + r.w - o.x, (v) => ({ ...v, x: o.x - r.w }));            // 贴左缘
    tryEdge(r.x - o.x, (v) => ({ ...v, x: o.x }));                        // 左对齐
    tryEdge(r.y - o.y, (v) => ({ ...v, y: o.y }));                        // 顶对齐
  }
  if (best) r = (best as { d: number; fix: (v: CardRect) => CardRect }).fix(r);
  return r;
}

export function cardDragStart(_ctx: IpcContext, kind: CardKind): { ok: boolean; base?: CardRect } {
  const win = openCards.get(kind);
  if (!win || win.isDestroyed()) return { ok: false };
  const b = win.getBounds();
  dragState.set(kind, { x0: 0, y0: 0, base: { x: b.x, y: b.y, w: b.width, h: b.height } });
  return { ok: true, base: { x: b.x, y: b.y, w: b.width, h: b.height } };
}

export function cardDragMove(_ctx: IpcContext, kind: CardKind, dx: number, dy: number): { ok: boolean } {
  const st = dragState.get(kind);
  const win = openCards.get(kind);
  if (!st || !win || win.isDestroyed()) return { ok: false };
  win.setBounds({
    x: st.base!.x + Math.round(dx),
    y: st.base!.y + Math.round(dy),
    width: st.base!.w,
    height: st.base!.h,
  });
  return { ok: true };
}

export function cardDragEnd(ctx: IpcContext, kind: CardKind): { ok: boolean } {
  const st = dragState.get(kind);
  const win = openCards.get(kind);
  dragState.delete(kind);
  if (!st || !win || win.isDestroyed()) return { ok: false };
  const b = win.getBounds();
  const others: CardRect[] = [];
  for (const [k, w] of openCards) {
    if (k === kind || w.isDestroyed()) continue;
    const ob = w.getBounds();
    others.push({ x: ob.x, y: ob.y, w: ob.width, h: ob.height });
  }
  const snapped = clampRect(snapRect({ x: b.x, y: b.y, w: b.width, h: b.height }, others));
  void animateBounds(win, { x: b.x, y: b.y, w: b.width, h: b.height }, snapped, 220).then(() => {
    const fb = win.getBounds();
    const rects = loadLayout(ctx);
    rects[kind] = { x: fb.x, y: fb.y, w: fb.width, h: fb.height };
    saveLayout(ctx, rects);
  });
  return { ok: true };
}

/** 展开为详情视图（提示词 4）：原位放大 morph；再次调用原路收回 */
export async function cardExpandToggle(ctx: IpcContext, kind: CardKind): Promise<{ ok: boolean; expanded: boolean }> {
  const win = openCards.get(kind);
  if (!win || win.isDestroyed()) return { ok: false, expanded: false };
  const b = win.getBounds();
  const cur: CardRect = { x: b.x, y: b.y, w: b.width, h: b.height };
  const wa = screen.getPrimaryDisplay().workArea;
  if (expandedBase.has(kind)) {
    const base = expandedBase.get(kind)!;
    expandedBase.delete(kind);
    await animateBounds(win, cur, base, 220);
    return { ok: true, expanded: false };
  }
  expandedBase.set(kind, cur);
  const w = Math.min(940, wa.width - 80);
  const h = Math.min(720, wa.height - 80);
  const to = clampRect({ x: Math.round(cur.x + cur.w / 2 - w / 2), y: Math.round(cur.y + cur.h / 2 - h / 2), w, h });
  await animateBounds(win, cur, to, 260);
  return { ok: true, expanded: true };
}

/** 关闭全部卡片（退出前调用） */
export function closeAllCards(): void {
  expandedBase.clear();
  dragState.clear();
  for (const [, cleanup] of bottomCleanup) cleanup();
  bottomCleanup.clear();
  lockedCards.clear();
  for (const [, w] of openCards) {
    if (!w.isDestroyed()) w.destroy();
  }
  openCards.clear();
}
