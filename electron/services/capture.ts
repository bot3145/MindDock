// 截图套件（M10；v4.4 修「覆盖窗残留吃掉鼠标点击」「长截图抢焦点」）：
// - snip_start：先建全屏透明覆盖窗（渲染页 SnipOverlay 框选/标注），再 desktopCapturer 抓主屏整屏给马赛克取样
//   · 同一时刻只会有一个覆盖窗：重复触发 F1 / 连点按钮只会把已有的窗口提到前面。旧实现先异步抓屏再建窗，并发触发
//     会建出多个全屏透明窗，取消只关得掉一个 —— 留下的那个看不见却盖住整个屏幕，之后鼠标点击全部失效。
//   · 覆盖窗失焦（Alt+Tab / Win 键 / 点了别的窗口）后自动取消：全屏透明窗不该在用户切走后还留在屏幕上。
// - snip_finish：PNG 落 数据目录/截图/（v4.3，不属于笔记库）→ 可选追加当前笔记 / 可选贴图（PinWindow）
// - 贴图：透明置顶小窗 Map<pinId,{win,opacity}>；滚轮缩放（渲染侧 CSS transform）、Ctrl+滚轮透明度
// - 长截图：scroll_start 打开「框选区域」覆盖窗 → scroll_begin 关掉选区窗、在选区外侧挂一圈点击穿透的红色边框
//   （全程看得见正在截哪一块）、打开不抢焦点的小 HUD → 主进程定时只抓取选中的那块矩形并推给 HUD
//   （HUD 用 shared/scrollStitch 找重叠、增量拼接，并实时显示拼接预览）→ scroll_finish 落盘并在主界面提示。
//   自动滚动（默认开）：把鼠标放到选区中心，定时用 SendInput 发一格滚轮（与用户真实滚动同一通道），滚到底
//   （连续两拍画面不变）自动完成保存；用户一动鼠标就暂停（滚轮会打到光标下方的别的窗口），点「继续」再接着滚。
//   旧做法（整屏抓取 + 每次抓屏前 hide()/show() HUD）有两个问题：show() 每 0.9 秒把焦点抢到 HUD 上（目标窗口里
//   键盘滚动 / 拖动被打断），而且抓屏期间 HUD 有近一半时间是隐藏的（点「完成保存」经常点空，点到下面的窗口）。
// - 窗口管理全部在本模块内（main.ts 只负责 F1 / F3 热键）
import { BrowserWindow, desktopCapturer, screen } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import type { IpcContext } from '../ipc';
import { loadRendererPage } from './cards';
import { relPathBetween, posixDirOf } from '../vault/linkconv';
import { loadAppSettings, saveAppSettings } from './appSettings';
import { postWheel, rootWindowAt, wheelTap } from './winlayer';

interface SnipState {
  pngBase64: string;
  width: number;
  height: number;
  scaleFactor: number;
}

let snipWin: BrowserWindow | null = null;
let snipState: SnipState | null = null;
let lastPngBase64: string | null = null;
/** 截图开始流程进行中（只会建出一个覆盖窗） */
let snipStarting: Promise<{ ok: boolean }> | null = null;
/** 本轮截图创建的覆盖窗（含任何异常情况下多出来的）：取消 / 完成时一并关闭，绝不让全屏透明窗留在屏幕上吃掉点击 */
const snipWins = new Set<BrowserWindow>();
/** 「另存为」等原生对话框打开期间：覆盖窗失焦是正常现象，不按「用户切走」处理 */
let snipDialogOpen = 0;

interface PinState {
  win: BrowserWindow;
  opacity: number;
  pngBase64: string;
}

const pins = new Map<string, PinState>();

function encodeLinkPath(p: string): string {
  return p.replace(/[\s()"<>%]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 全屏透明覆盖窗（截图框选 / 长截图选区共用）：铺满整块屏幕（含任务栏）、置顶、无标题栏。
 *  实测（主屏 1707×1067、任务栏 48px）：窗口创建后只有 1708×1020 —— Windows 把贴到屏幕底边的窗口
 *  收进了工作区，盖不住任务栏。而背景快照是整屏（1067 高），选区却画在变矮的窗口里，
 *  两套坐标基准不一致，表现为「选区矩形与截到的内容对不上」。所以创建后再显式摆回整屏尺寸。 */
function overlayWindow(display: Electron.Display, title: string): BrowserWindow {
  const b = display.bounds;
  const win = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    title,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  // Windows：贴边的全屏窗会被收进工作区（盖不住任务栏）→ 创建后显式摆回整屏尺寸
  win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
  win.on('page-title-updated', (e) => e.preventDefault()); // 保持窗口标题（诊断 / 兜底关闭时按标题识别）
  return win;
}

/** 全屏透明覆盖窗失焦后的处理：用户切去了别的窗口，这张看不见的窗继续盖在屏幕上会吃掉之后所有的鼠标点击 ——
 *  稍等片刻仍未获得焦点就取消它（原生对话框打开期间不算切走）。 */
function cancelOnBlur(win: BrowserWindow, cancel: () => void): void {
  win.on('blur', () => {
    setTimeout(() => {
      if (!win.isDestroyed() && !win.isFocused() && snipDialogOpen === 0) cancel();
    }, 700);
  });
}

/** 关掉本轮截图的全部覆盖窗 */
function closeSnipWindows(): void {
  snipWin = null;
  for (const w of snipWins) {
    if (!w.isDestroyed()) w.close();
  }
  snipWins.clear();
}

/** 抓主屏整屏（物理像素） */
async function grabDisplay(display: Electron.Display): Promise<Electron.NativeImage | null> {
  const scaleFactor = display.scaleFactor || 1;
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(display.size.width * scaleFactor), height: Math.round(display.size.height * scaleFactor) },
  });
  return (sources.find((s) => s.display_id === String(display.id)) ?? sources[0])?.thumbnail ?? null;
}

/** 打开截图覆盖窗：窗口先同步建出来（之后的重复触发只会聚焦它），整屏快照随后再抓（渲染页会轮询 snip_background） */
export function snipStart(_ctx: IpcContext): Promise<{ ok: boolean }> {
  if (snipStarting) return snipStarting;
  if (snipWin && !snipWin.isDestroyed()) {
    snipWin.focus();
    return Promise.resolve({ ok: true });
  }
  const display = screen.getPrimaryDisplay();
  const win = overlayWindow(display, 'MindDock 截图');
  snipWin = win;
  snipWins.add(win);
  win.on('closed', () => {
    snipWins.delete(win);
    if (snipWin === win) snipWin = null;
  });
  cancelOnBlur(win, closeSnipWindows);
  loadRendererPage(win, { card: 'snip' });
  snipStarting = (async () => {
    try {
      const image = await grabDisplay(display);
      if (!image) throw new Error('未找到可捕获的屏幕');
      const scaleFactor = display.scaleFactor || 1;
      console.log('[snip] 整屏捕获完成', image.getSize().width, 'x', image.getSize().height);
      snipState = { pngBase64: image.toPNG().toString('base64'), width: display.size.width, height: display.size.height, scaleFactor };
    } finally {
      snipStarting = null;
    }
    return { ok: true };
  })();
  return snipStarting;
}

/** 覆盖窗渲染页拉取背景图 */
export function snipBackground(): SnipState | null {
  return snipState;
}

/** 「另存为」等原生对话框打开期间包一层：
 *  1. 对话框会让覆盖窗失焦，这期间不触发「失焦即取消」；
 *  2. 对话框打开前先把全屏覆盖窗藏起来 —— 覆盖窗是置顶（screen-saver 级）的全屏窗，原生对话框开在它下面：
 *     用户看得见对话框却点不着（点击全落在透明的覆盖窗上），表现为「另存为时选不了文件夹、屏幕还停在截图状态」。
 *  对话框关掉后覆盖窗还在本轮截图里（用户点了取消）就重新显示并抢回焦点；保存成功后由渲染页收尾关闭。 */
export async function withSnipDialog<T>(fn: () => Promise<T>): Promise<T> {
  snipDialogOpen++;
  const hidden: BrowserWindow[] = [];
  for (const w of snipWins) {
    if (!w.isDestroyed() && w.isVisible()) {
      w.hide();
      hidden.push(w);
    }
  }
  try {
    return await fn();
  } finally {
    snipDialogOpen--;
    if (snipDialogOpen === 0) {
      for (const w of hidden) {
        if (!w.isDestroyed() && snipWins.has(w)) {
          w.show();
          w.focus();
        }
      }
    }
  }
}

/** 「另存为」成功：记住这张图（F3 可再贴），并由渲染页稍后关闭覆盖窗（先把「已保存」提示留在屏幕上） */
export function snipRemember(pngBase64: string): void {
  lastPngBase64 = pngBase64;
}

export function snipCancel(_ctx: IpcContext): { ok: boolean } {
  closeSnipWindows();
  return { ok: true };
}

function relLink(fromNote: string, targetRel: string): string {
  return encodeLinkPath(relPathBetween(posixDirOf(fromNote), targetRel));
}

export interface SnipFinishArgs {
  pngBase64: string;
  pin?: boolean;
  noteRelPath?: string;
}

/** 完成：落 Vault → 可选插笔记 → 可选贴图（同时关掉本轮的全部覆盖窗） */
export async function snipFinish(ctx: IpcContext, args: SnipFinishArgs): Promise<{ relPath?: string; pinned?: boolean; noteAppended?: boolean }> {
  const png = Buffer.from(args.pngBase64, 'base64');
  lastPngBase64 = args.pngBase64;
  closeSnipWindows();

  let relPath: string | undefined;
  if (ctx.vault && ctx.vault.root) {
    const fileName = `截屏-${timestamp()}.png`;
    // v4.3：截图落数据目录顶层「截图/」，不属于笔记库；笔记内以 vault 根相对链接引用（../截图/…）
    fs.mkdirSync(ctx.paths.shotDir, { recursive: true });
    fs.writeFileSync(path.join(ctx.paths.shotDir, fileName), png);
    relPath = `../截图/${fileName}`;
  }

  let noteAppended = false;
  if (relPath && args.noteRelPath && ctx.vault) {
    try {
      const old = ctx.vault.readNoteBody(args.noteRelPath);
      await ctx.vault.updateNoteBodyUI(args.noteRelPath, `${old.replace(/\s*$/, '')}\n\n![截图](${relLink(args.noteRelPath, relPath)})\n`);
      noteAppended = true;
    } catch {
      noteAppended = false;
    }
  }

  let pinned = false;
  if (args.pin) {
    createPin(ctx, args.pngBase64);
    pinned = true;
  }
  return { relPath, pinned, noteAppended };
}

// ================== 贴图（F3） ==================

function createPin(_ctx: IpcContext, pngBase64: string, pinId?: string): string {
  const id = pinId ?? 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const wa = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    x: wa.x + wa.width - 480,
    y: wa.y + 80 + ((pins.size * 40) % 240),
    width: 440,
    height: 320,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    hasShadow: false,
    title: 'MindDock 贴图',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  pins.set(id, { win, opacity: 1, pngBase64 });
  win.on('closed', () => {
    pins.delete(id);
  });
  loadRendererPage(win, { card: 'pin', id });
  return id;
}

/** F3：把最近一次截图/贴图再贴一个新窗口 */
export function pinLast(ctx: IpcContext): { ok: boolean; id?: string } {
  if (!lastPngBase64) return { ok: false };
  const id = createPin(ctx, lastPngBase64);
  return { ok: true, id };
}

export function pinImage(id: string): { pngBase64: string } | null {
  const p = pins.get(id);
  return p ? { pngBase64: p.pngBase64 } : null;
}

export function pinResize(id: string, width: number, height: number): { ok: boolean } {
  const p = pins.get(id);
  if (!p || p.win.isDestroyed()) return { ok: false };
  const [w, h] = p.win.getContentSize();
  if (Math.abs(w - width) > 4 || Math.abs(h - height) > 4) {
    p.win.setContentSize(Math.max(80, Math.round(width)), Math.max(60, Math.round(height)));
  }
  return { ok: true };
}

export function pinSetOpacity(id: string, opacity: number): { ok: boolean } {
  const p = pins.get(id);
  if (!p || p.win.isDestroyed()) return { ok: false };
  const o = Math.min(1, Math.max(0.1, opacity));
  p.opacity = o;
  p.win.setOpacity(o);
  return { ok: true };
}

export function pinClose(_ctx: IpcContext, id: string): { ok: boolean } {
  const p = pins.get(id);
  if (p && !p.win.isDestroyed()) p.win.close();
  pins.delete(id);
  return { ok: true };
}

// ================== 长截图（滚动拼接；v4.4：先框选区域，再定时抓取该区域；v4.5：选区边框 + 自动滚动 + HUD 预览） ==================
// 选区坐标一律用「相对主屏左上角」的逻辑像素（DIP）；抓取时按当前缩放比换算成物理像素裁剪。

/** 选区矩形（DIP，相对主屏左上角） */
export interface ScrollRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 自动滚动被暂停的原因（HUD 据此给出对应的提示） */
export type ScrollPauseReason = 'mouse' | 'stalled' | 'stitch' | 'blocked' | 'user';

interface ScrollState {
  win: BrowserWindow;
  /** 选区边框窗（点击穿透；画在选区外侧，不进入抓取范围） */
  frame: BrowserWindow | null;
  timer: NodeJS.Timeout | null;
  watchdog: NodeJS.Timeout | null;
  busy: boolean;
  frames: number;
  rect: ScrollRect;
  /** HUD 出现之前抓到的首帧（等渲染页就绪后补发） */
  first: string | null;
  /** 上一帧的像素采样（每隔若干像素取一点的 R+G+B）：与新一帧比较，变化够多才算真的滚了 */
  lastSample: Int32Array | null;
  /** 本次会话里画面确实滚动过（到底判定只在滚过之后才生效；一帧没滚就停下的算「画面不动」） */
  scrolled: boolean;
  /** 自动滚动开关（随设置持久化，下次长截图沿用） */
  auto: boolean;
  /** 本次会话里自动滚动被暂停（鼠标移开 / 画面不动 / 没接上 / 用户点暂停）；手动滚动照常拼接 */
  paused: boolean;
  pauseReason: ScrollPauseReason | null;
  /** 每拍向下滚的量（滚轮增量，120 = 一格；按选区高度取一格或半格） */
  delta: number;
  /** 自动滚动时连续几拍画面没有变化 */
  stall: number;
  /** 已通知 HUD「到底自动保存」，等它合成 PNG（期间不再抓帧） */
  finishing: boolean;
  /** 自动滚动投递滚轮的目标：开始时选区中心所在的顶层窗口（0 = 没取到，只能退回手动） */
  target: number;
  /** 滚轮怎么发：post = 直接投给目标窗口；input = 走系统输入队列（光标挪到中心、发完立刻挪回） */
  wheelMode: 'post' | 'input';
  /** 上一拍的鼠标位置（DIP）：鼠标在选区里「动了」才算用户要接手 */
  lastCursor: { x: number; y: number } | null;
}

let scroll: ScrollState | null = null;
let scrollPick: BrowserWindow | null = null;

/** 抓取间隔（一拍 = 自动滚动时先发滚轮、等画面停稳、再抓取；busy 期间不重入） */
const SCROLL_TICK_MS = 500;
/** 发出滚轮后等平滑滚动动画停下来的时间 */
const SCROLL_SETTLE_MS = 420;
/** 自动滚动时连续几拍画面不变 = 已到底（3 拍 ≈ 1.8 秒；多等一拍是为了不在一大段空白里提前收工） */
const SCROLL_STALL_TICKS = 3;
const HUD_W = 404;
const HUD_H = 176;
/** 选区边框：边线画在选区外侧，留出空隙（DPI 取整也不会压进抓取范围） */
const FRAME_PAD = 6;
const FRAME_LABEL_H = 22;
/** 判定「鼠标在选区里」时选区四周放宽的量（DIP） */
const CURSOR_DRIFT = 14;
/** 鼠标在选区里挪动超过这个距离（DIP）才算「在动鼠标」（手搭在鼠标上的轻微抖动不算） */
const CURSOR_MOVE = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function stopTimer(st: ScrollState): void {
  if (st.timer) clearInterval(st.timer);
  st.timer = null;
  if (st.watchdog) clearTimeout(st.watchdog);
  st.watchdog = null;
}

function closeScrollWindows(): void {
  const st = scroll;
  scroll = null;
  if (st) {
    stopTimer(st);
    if (st.frame && !st.frame.isDestroyed()) st.frame.close();
    if (!st.win.isDestroyed()) st.win.close();
  }
  if (scrollPick && !scrollPick.isDestroyed()) scrollPick.close();
  scrollPick = null;
}

/** 长截图第一步：打开「框选区域」覆盖窗（与截图同一个全屏透明窗；Esc / 失焦即取消） */
export function scrollStart(_ctx: IpcContext): { ok: boolean } {
  if (scroll && !scroll.win.isDestroyed()) return { ok: true }; // 正在拼接中
  if (scrollPick && !scrollPick.isDestroyed()) {
    scrollPick.focus();
    return { ok: true };
  }
  const win = overlayWindow(screen.getPrimaryDisplay(), 'MindDock 长截图');
  scrollPick = win;
  win.on('closed', () => {
    if (scrollPick === win) scrollPick = null;
  });
  cancelOnBlur(win, () => {
    if (scrollPick === win && !win.isDestroyed()) win.close();
  });
  loadRendererPage(win, { card: 'scrollpick' });
  return { ok: true };
}

/** 画面变化判定的采样步长（像素）与阈值：光标闪烁 / 计时器跳字只动几个采样点，不算滚动 */
const SAMPLE_STEP = 997;
const SAMPLE_DIFF = 48;

/** 两帧是否「真的变了」：变化的采样点达到一定数量（约 1%，至少 4 个） */
export function frameChanged(a: Int32Array | null, b: Int32Array): boolean {
  if (!a || a.length !== b.length) return true;
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > SAMPLE_DIFF) n++;
  return n >= Math.max(4, Math.round(a.length * 0.01));
}

/** 抓取选中的矩形：返回 PNG（给 HUD）和像素采样（判断画面有没有滚动） */
async function grabRegion(display: Electron.Display, rect: ScrollRect): Promise<{ pngBase64: string; sample: Int32Array } | null> {
  const img = await grabDisplay(display);
  if (!img) return null;
  const sf = display.scaleFactor || 1;
  const size = img.getSize();
  // 选区换算成物理像素：起点四舍五入（.5 向上），终点向下取整 —— 两头的半截像素可能是选区边框窗画在选区外侧的红线，不取
  const x = Math.max(0, Math.min(Math.round(rect.x * sf), size.width - 1));
  const y = Math.max(0, Math.min(Math.round(rect.y * sf), size.height - 1));
  const width = Math.max(1, Math.min(Math.floor((rect.x + rect.width) * sf) - x, size.width - x));
  const height = Math.max(1, Math.min(Math.floor((rect.y + rect.height) * sf) - y, size.height - y));
  const crop = img.crop({ x, y, width, height });
  const b = crop.toBitmap(); // BGRA
  const n = Math.ceil(b.length / (4 * SAMPLE_STEP));
  const sample = new Int32Array(n);
  for (let i = 0, k = 0; i + 2 < b.length; i += 4 * SAMPLE_STEP, k++) sample[k] = b[i]! + b[i + 1]! + b[i + 2]!;
  return { pngBase64: crop.toPNG().toString('base64'), sample };
}

/** HUD 摆在选区以外的某个屏幕角（都避不开时退回右上角） */
function hudPosition(display: Electron.Display, rect: ScrollRect): { x: number; y: number } {
  const b = display.bounds;
  const wa = display.workArea;
  const m = 12;
  const spots = [
    { x: wa.x + wa.width - HUD_W - m, y: wa.y + m },
    { x: wa.x + m, y: wa.y + m },
    { x: wa.x + wa.width - HUD_W - m, y: wa.y + wa.height - HUD_H - m },
    { x: wa.x + m, y: wa.y + wa.height - HUD_H - m },
  ];
  const sx = b.x + rect.x;
  const sy = b.y + rect.y;
  const hits = (p: { x: number; y: number }) => sx < p.x + HUD_W && sx + rect.width > p.x && sy < p.y + HUD_H && sy + rect.height > p.y;
  return spots.find((p) => !hits(p)) ?? spots[0]!;
}

/** HUD 小窗（不抢焦点）：先建不显示，渲染页就绪（scroll_ready）后再 showInactive */
function hudWindow(display: Electron.Display, rect: ScrollRect): BrowserWindow {
  const win = new BrowserWindow({
    ...hudPosition(display, rect),
    width: HUD_W,
    height: HUD_H,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    title: 'MindDock 长截图',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.on('page-title-updated', (e) => e.preventDefault());
  return win;
}

/** 选区边框窗：紧贴选区外侧的一圈红框 + 「长截图区域 W × H」标签。整窗点击穿透、不可聚焦 —— 用户照常操作选区下方的窗口；
 *  边框画在选区外面（不进入抓取范围）；标签放选区上方，上方放不下就放下方 */
function createScrollFrame(display: Electron.Display, rect: ScrollRect): BrowserWindow {
  const b = display.bounds;
  const left = b.x + rect.x - FRAME_PAD;
  const top = b.y + rect.y - FRAME_PAD;
  const labelAbove = top - FRAME_LABEL_H >= b.y;
  const x = Math.max(b.x, left);
  const y = Math.max(b.y, labelAbove ? top - FRAME_LABEL_H : top);
  // 选区在窗口内的位置（选区紧贴屏幕边时窗口被裁，位置随之变化）
  const rx = b.x + rect.x - x;
  const ry = b.y + rect.y - y;
  const width = Math.max(1, Math.min(rect.width + FRAME_PAD * 2, b.x + b.width - x));
  const height = Math.max(1, Math.min(rect.height + FRAME_PAD * 2 + FRAME_LABEL_H, b.y + b.height - y));
  const labelTop = labelAbove ? ry - FRAME_PAD - FRAME_LABEL_H : ry + rect.height + FRAME_PAD;
  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    focusable: false,
    show: false,
    title: 'MindDock 长截图区域',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true); // 点击穿透：不挡选区下方窗口的滚动 / 点击
  win.on('page-title-updated', (e) => e.preventDefault());
  loadRendererPage(win, {
    card: 'scrollframe',
    rx: String(rx),
    ry: String(ry),
    w: String(rect.width),
    h: String(rect.height),
    ly: String(labelTop),
    lh: String(FRAME_LABEL_H),
  });
  win.once('ready-to-show', () => {
    if (!win.isDestroyed() && !win.isVisible()) win.showInactive();
  });
  return win;
}

/** 选区中心（DIP，相对主屏左上角） */
function scrollCenter(display: Electron.Display, rect: ScrollRect): { x: number; y: number } {
  const b = display.bounds;
  return { x: b.x + rect.x + rect.width / 2, y: b.y + rect.y + rect.height / 2 };
}

/** 鼠标是否落在选区里（四周略放宽） */
function cursorInRect(display: Electron.Display, st: ScrollState): boolean {
  const c = screen.getCursorScreenPoint();
  const b = display.bounds;
  const m = CURSOR_DRIFT;
  return c.x >= b.x + st.rect.x - m && c.x <= b.x + st.rect.x + st.rect.width + m && c.y >= b.y + st.rect.y - m && c.y <= b.y + st.rect.y + st.rect.height + m;
}

/** 发一拍滚轮：默认直接投给目标窗口；目标窗口只认真实滚轮时改走系统输入（光标挪到中心、发完挪回） */
function sendWheel(st: ScrollState, display: Electron.Display): boolean {
  const c = scrollCenter(display, st.rect);
  const px = screen.dipToScreenPoint({ x: Math.round(c.x), y: Math.round(c.y) });
  return st.wheelMode === 'post' ? postWheel(st.target, st.delta, { x: px.x, y: px.y }) : wheelTap(st.delta, { x: px.x, y: px.y });
}

function nativeHwnd(win: BrowserWindow | null): number {
  if (!win || win.isDestroyed()) return 0;
  try {
    const v = win.getNativeWindowHandle().readBigUInt64LE(0);
    return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : 0;
  } catch {
    return 0;
  }
}

/** 选区中心是否被「别的」窗口压住了（我们自己的边框窗 / HUD 是点击穿透的，系统本来就会跳过；保险起见再排除一次） */
function coveredByOther(st: ScrollState, px: { x: number; y: number }): boolean {
  if (!st.target) return false;
  const at = rootWindowAt(px);
  return at !== 0 && at !== st.target && at !== nativeHwnd(st.frame) && at !== nativeHwnd(st.win);
}

/** 每拍滚多少（滚轮增量，120 = 一格）：选区够高滚一格，较矮的选区滚半格 —— 拼接要求每步滚动量明显小于选区高度
 *  （Chromium 一格 ≈ 100 逻辑像素）；取 120 的约数是为了只认整格滚轮的程序累积几拍也能滚起来 */
function autoScrollDelta(display: Electron.Display, rect: ScrollRect): number {
  const px = rect.height * (display.scaleFactor || 1);
  return px >= 480 ? 120 : 60;
}

/** 把自动滚动状态推给 HUD（开关 / 是否暂停 / 暂停原因） */
function notifyAuto(st: ScrollState): void {
  if (st.win.isDestroyed()) return;
  st.win.webContents.send('md:event', {
    channel: 'snip:scroll-auto',
    payload: { auto: st.auto, paused: st.paused, reason: st.pauseReason },
  });
}

function pauseAuto(st: ScrollState, reason: ScrollPauseReason): void {
  st.paused = true;
  st.pauseReason = reason;
  st.finishing = false;
  st.stall = 0;
  notifyAuto(st);
}

/** 恢复自动滚动：从这一拍的鼠标位置重新算「有没有在动鼠标」 */
function resumeAuto(st: ScrollState): void {
  st.paused = false;
  st.pauseReason = null;
  st.finishing = false;
  st.stall = 0;
  st.lastCursor = screen.getCursorScreenPoint();
  if (!st.target && st.wheelMode === 'post') {
    st.auto = false; // 没有可投递的目标窗口：退回手动滚动
  }
  notifyAuto(st);
}

/** 选区确定：关掉选区窗 → 抓首帧（HUD 和边框都还没出现，首帧里没有它们）→ 挂选区边框、建好 HUD，
 *  等渲染页就绪（scroll_ready）再显示并开始定时抓取 */
export async function scrollBegin(ctx: IpcContext, rect: ScrollRect): Promise<{ ok: boolean; error?: string }> {
  if (scroll && !scroll.win.isDestroyed()) return { ok: true };
  const display = screen.getPrimaryDisplay();
  const r: ScrollRect = {
    x: Math.round(Number(rect?.x ?? 0)),
    y: Math.round(Number(rect?.y ?? 0)),
    width: Math.round(Number(rect?.width ?? 0)),
    height: Math.round(Number(rect?.height ?? 0)),
  };
  if (r.width < 40 || r.height < 80) return { ok: false, error: '框选的区域太小（至少 40 × 80）' };
  // 选区窗同步销毁（不等 close 的异步流程）：下面要问系统「选区中心压着的是哪个窗口」，覆盖窗不能再算在内
  if (scrollPick && !scrollPick.isDestroyed()) scrollPick.destroy();
  scrollPick = null;
  const first = await grabRegion(display, r);
  if (!first) return { ok: false, error: '未找到可捕获的屏幕' };
  let auto = true;
  try {
    auto = loadAppSettings(ctx.paths.configDir).scrollAuto;
  } catch {
    /* 设置读不了：按默认（开） */
  }
  const center = scrollCenter(display, r);
  const centerPx = screen.dipToScreenPoint({ x: Math.round(center.x), y: Math.round(center.y) });
  const win = hudWindow(display, r);
  const st: ScrollState = {
    win,
    frame: null,
    timer: null,
    watchdog: null,
    busy: false,
    frames: 0,
    rect: r,
    first: first.pngBase64,
    lastSample: first.sample,
    scrolled: false,
    auto,
    paused: false,
    pauseReason: null,
    delta: autoScrollDelta(display, r),
    stall: 0,
    finishing: false,
    // 自动滚动的目标 = 选区中心当前压着的顶层窗口（边框窗 / HUD 这时还没建，不会算进来）
    target: rootWindowAt({ x: centerPx.x, y: centerPx.y }),
    wheelMode: 'post',
    lastCursor: screen.getCursorScreenPoint(),
  };
  scroll = st;
  win.on('closed', () => {
    if (scroll === st) closeScrollWindows();
  });
  st.frame = createScrollFrame(display, r);
  loadRendererPage(win, { card: 'scrollhud' });
  // 渲染页迟迟不就绪（加载失败等）：收摊，别留下一个点不动的空窗
  st.watchdog = setTimeout(() => {
    if (scroll === st && st.timer === null) closeScrollWindows();
  }, 10000);
  return { ok: true };
}

/** HUD 渲染页就绪：补发首帧、以「不抢焦点」的方式显示、开始定时抓取 */
export function scrollReady(): { ok: boolean } {
  const st = scroll;
  if (!st || st.win.isDestroyed()) return { ok: false };
  if (st.timer === null) {
    if (st.first) {
      st.frames = 1;
      st.win.webContents.send('md:event', { channel: 'snip:scroll-frame', payload: { pngBase64: st.first, index: 1 } });
      st.first = null;
    }
    // showInactive：HUD 不会把焦点从目标窗口抢走（真机验证过透明置顶小窗这样显示能正常绘制）。
    // 抓取的只是选中的矩形，HUD 与边框都在选区之外，所以不需要像旧版那样抓屏前隐藏 / 抓完再显示。
    if (!st.win.isVisible()) st.win.showInactive();
    if (st.frame && !st.frame.isDestroyed() && !st.frame.isVisible()) st.frame.showInactive();
    if (!st.target) st.auto = false; // 不知道该把滚轮发给谁（系统接口不可用）：退回手动滚动，别让用户干等
    notifyAuto(st);
    st.timer = setInterval(() => void tick(st), SCROLL_TICK_MS);
  }
  if (st.watchdog) {
    clearTimeout(st.watchdog);
    st.watchdog = null;
  }
  return { ok: true };
}

async function tick(st: ScrollState): Promise<void> {
  if (st.busy || scroll !== st || st.win.isDestroyed() || st.finishing) return;
  st.busy = true;
  try {
    const display = screen.getPrimaryDisplay();
    if (st.auto && !st.paused) {
      const cur = screen.getCursorScreenPoint();
      const moved = !!st.lastCursor && (Math.abs(cur.x - st.lastCursor.x) > CURSOR_MOVE || Math.abs(cur.y - st.lastCursor.y) > CURSOR_MOVE);
      st.lastCursor = cur;
      const c = scrollCenter(display, st.rect);
      const px = screen.dipToScreenPoint({ x: Math.round(c.x), y: Math.round(c.y) });
      if (moved && cursorInRect(display, st)) {
        // 用户的手在选区里动鼠标：让他来滚（他滚的照样拼接）；点「继续」再接着自动滚
        pauseAuto(st, 'mouse');
      } else if (coveredByOther(st, { x: px.x, y: px.y })) {
        // 选区中心压着别的窗口了（聊天弹窗 / 用户切过来的窗口）：滚轮会滚到它身上，截进来的也是它 —— 停下来
        pauseAuto(st, 'blocked');
      } else {
        if (!sendWheel(st, display)) {
          st.auto = false;
          notifyAuto(st);
        }
        await sleep(SCROLL_SETTLE_MS); // 等平滑滚动动画停下来再抓
      }
    }
    const g = await grabRegion(display, st.rect);
    if (!g || scroll !== st || st.win.isDestroyed() || st.finishing) return;
    if (!frameChanged(st.lastSample, g.sample)) {
      if (st.auto && !st.paused) {
        st.stall++;
        if (!st.scrolled && st.stall >= 2 && st.wheelMode === 'post') {
          st.wheelMode = 'input'; // 一开始就滚不动：这个窗口可能不认投递的滚轮 → 改走系统输入再试（光标挪到中心、发完挪回）
        } else if (st.stall >= SCROLL_STALL_TICKS) {
          onStalled(st);
        }
      }
      return; // 画面没有滚动（或只有光标闪烁之类的小变化）：不推帧
    }
    st.lastSample = g.sample;
    st.scrolled = true;
    st.stall = 0;
    st.frames++;
    st.win.webContents.send('md:event', { channel: 'snip:scroll-frame', payload: { pngBase64: g.pngBase64, index: st.frames } });
  } catch {
    /* 单次抓屏失败：下一拍再试 */
  } finally {
    st.busy = false;
  }
}

/** 自动滚动时连续几拍画面不动：已经滚起来过 = 到底了，自动完成保存；一帧都没滚 = 画面根本没滚，暂停并提示 */
function onStalled(st: ScrollState): void {
  st.stall = 0;
  if (st.scrolled) {
    // HUD 收到后合成整张长图保存；它若发现其实一帧都没接上，会改成本次会话暂停自动滚动（scroll_pause）
    st.finishing = true;
    st.win.webContents.send('md:event', { channel: 'snip:scroll-finish', payload: { reason: 'bottom' } });
  } else {
    pauseAuto(st, 'stalled');
  }
}

/** 自动滚动开关（HUD 按钮；随设置持久化，下次长截图沿用）。打开时顺带恢复被暂停的自动滚动 */
export function scrollSetAuto(ctx: IpcContext, auto: boolean): { ok: boolean; auto: boolean; paused: boolean } {
  try {
    saveAppSettings(ctx.paths.configDir, { scrollAuto: !!auto });
  } catch {
    /* 设置写不了只影响下次 */
  }
  const st = scroll;
  if (st && !st.win.isDestroyed()) {
    st.auto = !!auto;
    st.stall = 0;
    if (st.auto) resumeAuto(st);
    else {
      st.paused = false;
      st.pauseReason = null;
      st.finishing = false;
      notifyAuto(st);
    }
    return { ok: true, auto: st.auto, paused: st.paused };
  }
  return { ok: false, auto: !!auto, paused: false };
}

/** 继续自动滚动（鼠标移开后点「继续」）：光标放回选区中心 */
export function scrollResume(): { ok: boolean } {
  const st = scroll;
  if (!st || st.win.isDestroyed()) return { ok: false };
  resumeAuto(st);
  return { ok: true };
}

/** 暂停自动滚动（仅本次会话；HUD 在拼接没接上时调用），手动滚动仍可拼接 */
export function scrollPause(reason: ScrollPauseReason = 'user'): { ok: boolean } {
  const st = scroll;
  if (!st || st.win.isDestroyed()) return { ok: false };
  pauseAuto(st, reason);
  return { ok: true };
}

/** 完成：拼接结果落 数据目录/截图/，关掉 HUD，并在主界面提示保存位置 */
export async function scrollFinish(ctx: IpcContext, pngBase64: string): Promise<{ relPath?: string }> {
  const r = await snipFinish(ctx, { pngBase64: String(pngBase64 ?? '') });
  closeScrollWindows();
  if (r.relPath) ctx.broadcast('app:toast', { text: `长截图已保存：截图/${path.basename(r.relPath)}` });
  return { relPath: r.relPath };
}

/** 取消 / 结束：关掉 HUD 与选区窗，停止抓取 */
export function scrollStop(_ctx: IpcContext): { ok: boolean } {
  closeScrollWindows();
  return { ok: true };
}
