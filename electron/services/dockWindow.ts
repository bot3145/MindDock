// Dock 窗口自动隐藏（WorkTop v3.4 语义）：
// - 渲染层鼠标离开 → dockAutoHide(true)：窗口下滑到屏幕底边只留 4px 热区，并开启鼠标穿透；
// - 主进程轮询光标（screen.getCursorScreenPoint），碰到底边热区 → 窗口滑回 + 关闭穿透；
// - 隐藏态点击落到桌面/任务栏，不会挡住；Dock 仍是 alwaysOnTop 工具条。
// 状态只在主进程，渲染层只负责「鼠标进入/离开」通知。
import { BrowserWindow, screen } from 'electron';
import type { CardRect, DockPosition } from '../../shared/types';

/** 隐藏态留在屏幕内的像素（WorkTop placeHidden：4 物理像素） */
const VISIBLE_SLIVER = 4;
const HOT_PAD = 60;
// 光标轮询只在隐藏态运行（见 hide()）；WorkTop v3.4 边缘轮询 120ms
const POLL_MS = 120;

let win: BrowserWindow | null = null;
let base: CardRect | null = null;
let hidden = false;
/** 渲染层上报的交互态：true = 光标在 strip / 弹层打开；隐藏态一律强制穿透（见 applyIgnore） */
let interactive = false;
let poll: NodeJS.Timeout | null = null;
/** dock 贴边方向（由卡片定位接线，随配置 position 变化） */
let edge: DockPosition = 'bottom';

function targetWin(w: BrowserWindow): boolean {
  return !!w && !w.isDestroyed();
}

/**
 * 隐藏态窗口矩形：向**显示器边缘**滑动，仅留 VISIBLE_SLIVER 热区。
 * 必须按显示器 bounds（而不是 base 矩形）算：base 是贴 workArea 的（底边还让出任务栏 48px + 呼吸位 8px），
 * 用 base 往下滑 h-4 会留下「任务栏高 + 12px」的窗口露在屏幕上（图标被劈成半截、又被 is-hidden 隐藏 → 只剩一条透明死区）。
 * 按屏幕边缘滑动才是真正的 4px 热区（任务栏被 Dock 覆盖的那 4px 属穿透态，不影响点击）。
 */
function hiddenRect(rect: CardRect): Electron.Rectangle {
  const { x, y, w, h } = rect;
  const b = screen.getDisplayMatching({ x, y, width: w, height: h }).bounds;
  switch (edge) {
    case 'top':
      return { x, y: b.y - h + VISIBLE_SLIVER, width: w, height: h };
    case 'left':
      return { x: b.x - w + VISIBLE_SLIVER, y, width: w, height: h };
    case 'right':
      return { x: b.x + b.width - VISIBLE_SLIVER, y, width: w, height: h };
    default:
      return { x, y: b.y + b.height - VISIBLE_SLIVER, width: w, height: h };
  }
}

/** 光标是否命中隐藏态边缘热区（按当前贴边方向） */
function inHotZone(p: Electron.Point, dock: Electron.Rectangle): boolean {
  const spanX = p.x >= dock.x - HOT_PAD && p.x <= dock.x + dock.width + HOT_PAD;
  const spanY = p.y >= dock.y - HOT_PAD && p.y <= dock.y + dock.height + HOT_PAD;
  switch (edge) {
    case 'top':
      return spanX && p.y <= dock.y + dock.height + 3;
    case 'bottom':
      return spanX && p.y >= dock.y - 3;
    case 'left':
      return spanY && p.x <= dock.x + dock.width + 3;
    default:
      return spanY && p.x >= dock.x - 3;
  }
}

function stopPoll(): void {
  if (poll) {
    clearInterval(poll);
    poll = null;
  }
}

/** 入口唤起后的「宽限期」定时器：光标始终没进 Dock 就在宽限期结束时收起（对齐 autohide 语义） */
let grace: NodeJS.Timeout | null = null;

function stopGrace(): void {
  if (grace) {
    clearTimeout(grace);
    grace = null;
  }
}

/**
 * 按 hidden 应用整窗鼠标穿透：隐藏态 → 穿透（不挡任务栏/桌面点击）；可见态 → 接收鼠标。
 * 与 WorkTop 同语义（dock.rs：placeHidden → setIgnoreCursorEvents(true)，show → false）。
 * 不再依赖「穿透 + forward」把移动事件转发给页面：实测唤起后转发事件不会送达页面，
 * 窗口会停在穿透态（点不了、也收不到 mouseleave → 永不收起）。
 */
function applyIgnore(w: BrowserWindow): void {
  if (hidden) w.setIgnoreMouseEvents(true, { forward: true });
  else w.setIgnoreMouseEvents(false);
}

function show(w: BrowserWindow): void {
  stopPoll();
  stopGrace();
  if (!hidden) return;
  hidden = false;
  try {
    if (base) w.setBounds({ x: base.x, y: base.y, width: base.w, height: base.h });
    // 唤起后直接可交互（WorkTop 语义）；渲染层上报的 interactive 仅作记录
    applyIgnore(w);
    // 必须用 show()：transparent + alwaysOnTop 窗口上 showInactive() 不绘制（黑窗）。
    // 代价是唤起瞬间会抢焦点；但唤起由用户移动光标到底边热区触发，属用户主动意图，可接受。
    w.show();
    if (!w.isDestroyed()) w.webContents.send('md:event', { channel: 'dock:autoshow', payload: { hidden: false } });
  } catch {
    /* 窗口销毁时序 */
  }
}

/**
 * 入口唤起（工具栏 Dock 按钮 / 卡片重开）：**无论当前处于隐藏态还是可见态**，都把窗口摆回 base 并真正显示，
 * 同时通知渲染层清掉 is-hidden。
 * 修复「Dock 无法启用」：旧实现只调 existing.show()/focus()，而隐藏态 = 窗口滑到屏幕外 + 渲染层 is-hidden，
 * show() 对已 visible 的窗口是空操作 → 点工具栏 Dock 什么都不发生（Dock 落在副屏时更是完全看不见）。
 * @param rect   新的 base 矩形（多屏/贴边方向变化时先算好传进来）；省略则沿用当前 base
 * @param graceMs >0 时：宽限期结束时光标仍未进入 Dock，自动收起（保持 autohide 语义）
 */
export function revealDock(w: BrowserWindow, rect?: CardRect, graceMs = 0): { ok: boolean } {
  if (!targetWin(w)) return { ok: false };
  win = w;
  if (rect) base = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  else if (!base) {
    const b = w.getBounds();
    base = { x: b.x, y: b.y, w: b.width, h: b.height };
  }
  stopPoll();
  stopGrace();
  hidden = false;
  try {
    if (base) w.setBounds({ x: base.x, y: base.y, width: base.w, height: base.h });
    applyIgnore(w);
    w.show();
    w.webContents.send('md:event', { channel: 'dock:autoshow', payload: { hidden: false } });
  } catch {
    return { ok: false };
  }
  if (graceMs > 0) {
    grace = setTimeout(() => {
      grace = null;
      if (!targetWin(w) || hidden) return;
      try {
        const p = screen.getCursorScreenPoint();
        const b = w.getBounds();
        const inside = p.x >= b.x - 4 && p.x <= b.x + b.width + 4 && p.y >= b.y - 4 && p.y <= b.y + b.height + 4;
        if (!inside) hide(w); // 用户没打算用：回到贴边收起态
      } catch {
        /* 窗口销毁时序 */
      }
    }, graceMs);
    grace.unref?.();
  }
  return { ok: true };
}

function hide(w: BrowserWindow): void {
  if (hidden) return;
  stopGrace();
  try {
    if (!base) {
      const b = w.getBounds();
      base = { x: b.x, y: b.y, w: b.width, h: b.height };
    }
    hidden = true;
    interactive = false;
    // 先让鼠标穿透，再向贴边方向滑动：隐藏态不能挡住任务栏/桌面点击
    w.setIgnoreMouseEvents(true, { forward: true });
    w.setBounds(hiddenRect(base));
    w.webContents.send('md:event', { channel: 'dock:autoshow', payload: { hidden: true } });
  } catch {
    hidden = false;
    return;
  }
  stopPoll();
  poll = setInterval(() => {
    if (!targetWin(w)) {
      stopPoll();
      return;
    }
    try {
      const p = screen.getCursorScreenPoint();
      const dock = w.getBounds();
      if (inHotZone(p, dock)) show(w);
    } catch {
      stopPoll();
    }
  }, POLL_MS);
  poll.unref?.();
}

/** hidden=true 收起；false 展开（鼠标进入 / 关闭自动隐藏） */
export function setDockHidden(w: BrowserWindow, value: boolean): { ok: boolean; hidden: boolean } {
  if (!targetWin(w)) return { ok: false, hidden: false };
  win = w;
  if (value) hide(w);
  else show(w);
  return { ok: true, hidden };
}

/**
 * 可见态交互/穿透切换（批次 1 规格 A：透明边缘不挡桌面点击）。
 * flag=true → 接收鼠标（setIgnoreMouseEvents(false)）；flag=false → 穿透 + 转发移动事件。
 * 隐藏态始终强制穿透（1b），此时仅记录最新上报值，唤起时沿用。
 */
export function setDockInteractive(w: BrowserWindow, value: boolean): { ok: boolean; interactive: boolean } {
  if (!targetWin(w)) return { ok: false, interactive: false };
  win = w;
  interactive = value;
  try {
    applyIgnore(w);
  } catch {
    /* 窗口销毁时序 */
  }
  return { ok: true, interactive: interactive && !hidden };
}

/** 接线任务栏位置（批次 2 第 9 条）：dock 定位/隐藏方向跟随配置 position */
export function setDockEdge(w: BrowserWindow, position: DockPosition): void {
  if (position === edge) return;
  edge = position;
  // 隐藏态下方向改变：用最新基准几何重算隐藏滑动位置（可见态由 cardResize 负责定位）
  if (targetWin(w) && hidden && base) {
    try {
      w.setBounds(hiddenRect(base));
    } catch {
      /* ignore */
    }
  }
}

/** Dock 位置/尺寸变化后更新基准几何（渲染层 resize 时调用） */
export function syncDockBase(w: BrowserWindow): void {
  if (!targetWin(w) || hidden) return;
  try {
    const b = w.getBounds();
    base = { x: b.x, y: b.y, w: b.width, h: b.height };
  } catch {
    /* ignore */
  }
}

/**
 * 渲染层 resize 后重摆 Dock（cardResize 用；替代 setBounds + syncDockBase 的分离写法）：
 * 无论当前是否隐藏都以新矩形为基准；隐藏态直接摆到隐藏位置。
 * 否则「启动即收起 → scan 完成再触发一次 card_resize」会把窗口摆回可见位置，而 hidden 仍为 true，
 * 结果窗口停在可见位置却鼠标穿透（渲染层收不到 mouseleave，永远不再收起）。
 */
export function placeDockRect(w: BrowserWindow, r: CardRect): void {
  if (!targetWin(w)) return;
  win = w;
  base = { x: r.x, y: r.y, w: r.w, h: r.h };
  try {
    w.setBounds(hidden ? hiddenRect(base) : { x: r.x, y: r.y, width: r.w, height: r.h });
  } catch {
    /* 窗口销毁时序 */
  }
}

/** 窗口关闭 / 退出时清理 */
export function disposeDockAutoHide(): void {
  stopPoll();
  stopGrace();
  base = null;
  hidden = false;
  interactive = false;
  win = null;
  edge = 'bottom';
}

/** 当前 Dock 是否处于隐藏态（诊断/事件用） */
export function isDockHidden(): boolean {
  return hidden;
}

/** 供退出时读取窗口引用 */
export function dockWindowRef(): BrowserWindow | null {
  return win;
}
