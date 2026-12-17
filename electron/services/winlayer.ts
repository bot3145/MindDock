// Windows 桌面层窗口控制（koffi → user32.dll）
// 卡片 = 桌面小组件语义（对齐 WorkTop v3.4）：
//   1) 不置顶、普通窗口可以盖住它；
//   2) 锁定态加 WS_EX_NOACTIVATE——点击不激活、不抬升 Z 序、不抢焦点；
//   3) SetWindowPos(HWND_BOTTOM) 沉到 Z 序底部（壁纸/图标之上、普通窗口之下）。
// Dock 的运行态切换（最小化/恢复）与外部应用窗口查找也在这里。
// 非 Windows / koffi 加载失败时全部安全降级为 no-op（不影响主流程）。
// 文件末尾（v4.5）：长截图自动滚动用的滚轮 / 光标 / 目标窗口接口。
import type { BrowserWindow } from 'electron';

interface Win32Api {
  GetWindowLongPtrW(hwnd: number, nIndex: number): number | bigint;
  SetWindowLongPtrW(hwnd: number, nIndex: number, dwNewLong: number): number | bigint;
  SetWindowPos(hwnd: number, after: number, x: number, y: number, w: number, h: number, flags: number): boolean;
  // koffi 运行时把 intptr_t 回调参数给成 BigInt（也接受 number / BigInt 混着回传），类型上按 number 写
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  EnumWindows(cb: (hwnd: any, lParam: any) => boolean, lParam: number): boolean;
  GetWindowThreadProcessId(hwnd: number, pid: number[]): number;
  IsWindowVisible(hwnd: number): boolean;
  IsIconic(hwnd: number): boolean;
  ShowWindow(hwnd: number, cmd: number): boolean;
  SetForegroundWindow(hwnd: number): boolean;
  GetForegroundWindow(): number;
  GetWindowTextLengthW(hwnd: number): number;
  GetClassNameW(hwnd: number, buf: Uint16Array, n: number): number;
}

let api: Win32Api | null | undefined;

function load(): Win32Api | null {
  if (process.platform !== 'win32') return null;
  if (api !== undefined) return api;
  try {
    // koffi 是原生模块，保持运行时 require（esbuild 侧 external）
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(intptr_t hwnd, intptr_t lParam)');
    api = {
      GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hWnd, int nIndex)'),
      SetWindowLongPtrW: user32.func('intptr_t __stdcall SetWindowLongPtrW(intptr_t hWnd, int nIndex, intptr_t dwNewLong)'),
      SetWindowPos: user32.func('bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32_t uFlags)'),
      EnumWindows: user32.func('bool __stdcall EnumWindows(EnumWindowsProc *lpEnumFunc, intptr_t lParam)'),
      GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32_t *lpdwProcessId)'),
      IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t hWnd)'),
      IsIconic: user32.func('bool __stdcall IsIconic(intptr_t hWnd)'),
      ShowWindow: user32.func('bool __stdcall ShowWindow(intptr_t hWnd, int nCmdShow)'),
      SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(intptr_t hWnd)'),
      GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()'),
      GetWindowTextLengthW: user32.func('int __stdcall GetWindowTextLengthW(intptr_t hWnd)'),
      GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr_t hWnd, uint16_t *lpClassName, int nMaxCount)'),
    };
  } catch (e) {
    console.warn('[winlayer] koffi/user32 不可用，桌面层降级：', (e as Error).message);
    api = null;
  }
  return api;
}

function hwndOf(win: BrowserWindow): number | null {
  try {
    if (win.isDestroyed()) return null;
    const buf = win.getNativeWindowHandle();
    if (buf.length >= 8) {
      const v = buf.readBigUInt64LE(0);
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      return Number(v);
    }
    return buf.readUInt32LE(0);
  } catch {
    return null;
  }
}

/** 桌面层：按锁定态加 / 去 WS_EX_NOACTIVATE，并沉到 Z 序底部 */
export function applyDesktopLayer(win: BrowserWindow, noActivate: boolean): void {
  const w = load();
  const hwnd = hwndOf(win);
  if (!w || !hwnd) return;
  try {
    let ex = Number(w.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) >>> 0;
    ex = noActivate ? (ex | WS_EX_NOACTIVATE) >>> 0 : (ex & ~WS_EX_NOACTIVATE) >>> 0;
    w.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex);
    w.SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
  } catch (e) {
    console.warn('[winlayer] 桌面层应用失败：', (e as Error).message);
  }
}

function bottomTick(): void {
  for (const [win, entry] of bottomEntries) {
    if (win.isDestroyed()) {
      bottomEntries.delete(win);
      continue;
    }
    applyDesktopLayer(win, entry.noActivate);
  }
  if (bottomEntries.size === 0) stopBottomTimer();
}

function stopBottomTimer(): void {
  if (bottomTimer) {
    clearInterval(bottomTimer);
    bottomTimer = null;
  }
}

function ensureBottomTimer(intervalMs: number): void {
  if (bottomTimer) return;
  bottomIntervalMs = intervalMs;
  bottomTimer = setInterval(bottomTick, bottomIntervalMs);
  bottomTimer.unref?.();
}

/** 让窗口一直待在 Z 序底部（系统 / 别的程序会把窗口抬上来，所以定时重新沉底）；返回停止函数 */
export function keepAtBottom(win: BrowserWindow, noActivate: boolean, intervalMs = 30000): () => void {
  bottomEntries.set(win, { noActivate });
  applyDesktopLayer(win, noActivate);
  ensureBottomTimer(intervalMs);
  return () => {
    bottomEntries.delete(win);
    if (bottomEntries.size === 0) stopBottomTimer();
  };
}

function classNameOf(w: Win32Api, hwnd: number): string {
  try {
    const buf = new Uint16Array(256);
    const n = w.GetClassNameW(hwnd, buf, 256);
    if (n <= 0) return '';
    return String.fromCharCode(...buf.slice(0, n)).toLowerCase();
  } catch {
    return '';
  }
}

/** 某些进程名下的可见普通窗口（任务栏 / 桌面这类外壳窗口除外） */
function windowsOfPids(pids: Set<number>): { hwnd: number; pid: number; iconic: boolean }[] {
  const w = load();
  if (!w || pids.size === 0) return [];
  const out: { hwnd: number; pid: number; iconic: boolean }[] = [];
  try {
    w.EnumWindows((hwnd) => {
      try {
        if (!w.IsWindowVisible(hwnd)) return true;
        if ((Number(w.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) & WS_EX_TOOLWINDOW) !== 0) return true;
        const pidBuf = [0];
        w.GetWindowThreadProcessId(hwnd, pidBuf);
        const pid = pidBuf[0] ?? 0;
        if (!pids.has(pid)) return true;
        if (w.GetWindowTextLengthW(hwnd) === 0) return true;
        if (SHELL_WINDOW_CLASSES.has(classNameOf(w, hwnd))) return true;
        out.push({ hwnd, pid, iconic: !!w.IsIconic(hwnd) });
      } catch {
        /* 单个窗口读不了：跳过 */
      }
      return true;
    }, 0);
  } catch (e) {
    console.warn('[winlayer] 枚举窗口失败：', (e as Error).message);
  }
  return out;
}

/** 这些进程的窗口：有在前台 / 没最小化的就最小化，否则恢复第一个并放到前台 */
export function toggleAppWindows(pids: number[]): 'minimized' | 'restored' | null {
  const wins = windowsOfPids(new Set(pids));
  if (wins.length === 0) return null;
  const w = load();
  if (!w) return null;
  try {
    const fg = Number(w.GetForegroundWindow());
    const target = wins.some((x) => x.hwnd === fg) ? fg : wins.find((x) => !x.iconic)?.hwnd ?? null;
    if (target !== null) {
      w.ShowWindow(target, SW_MINIMIZE);
      return 'minimized';
    }
    const h = wins[0].hwnd;
    w.ShowWindow(h, SW_RESTORE);
    w.SetForegroundWindow(h);
    return 'restored';
  } catch (e) {
    console.warn('[winlayer] 切换窗口状态失败：', (e as Error).message);
    return null;
  }
}

/** 等这些进程的窗口出现（最多 timeoutMs），把它们最大化并把第一个放到前台 */
export async function focusMaximized(pidsProvider: () => number[], timeoutMs = 4000): Promise<boolean> {
  const w = load();
  if (!w) return false;
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const wins = windowsOfPids(new Set(pidsProvider()));
    if (wins.length > 0) {
      try {
        for (const x of wins) w.ShowWindow(x.hwnd, SW_MAXIMIZE);
        w.SetForegroundWindow(wins[0].hwnd);
        return true;
      } catch {
        return false;
      }
    }
    await new Promise((r) => setTimeout(r, 180));
  }
  return false;
}

/** koffi 是否可用（诊断用） */
export function isDesktopLayerSupported(): boolean {
  return !!load();
}

const GWL_EXSTYLE = -20;
const WS_EX_NOACTIVATE = 0x8000000;
const WS_EX_TOOLWINDOW = 0x80;
const HWND_BOTTOM = 1;
const SWP_NOSIZE = 0x1;
const SWP_NOMOVE = 0x2;
const SWP_NOACTIVATE = 0x10;
const SW_MINIMIZE = 6;
const SW_RESTORE = 9;
const SW_MAXIMIZE = 3;

const bottomEntries = new Map<BrowserWindow, { noActivate: boolean }>();
let bottomTimer: NodeJS.Timeout | null = null;
let bottomIntervalMs = 30000;
const SHELL_WINDOW_CLASSES = new Set(['progman', 'workerw', 'shell_traywnd', 'shell_secondarytraywnd', 'syslistview32', 'tooltips_class32', 'windows.internal.shell.tabproxywindow']);

// ================== 长截图自动滚动：滚轮 / 光标 / 目标窗口（v4.5） ==================
// 滚轮默认直接投给「开始时长截图选区中心所在的那个窗口」（PostMessage WM_MOUSEWHEEL，带屏幕坐标）：
// 不依赖鼠标在哪，也不会滚到后来盖在上面的别的窗口。个别程序只认系统输入队列里的真实滚轮 ——
// 投递两拍没反应就改走 SendInput：那一条滚的是光标下方的窗口，所以发之前把光标挪到选区中心、发完立刻挪回原处。
// 非 Windows / koffi 不可用时降级为 no-op（返回 false / 0，调用方退回手动滚动）。

/** 物理像素坐标（相对虚拟桌面左上角） */
interface ScreenPoint {
  x: number;
  y: number;
}

interface InputApi {
  SendInput(cInputs: number, pInputs: unknown[], cbSize: number): number;
  SetCursorPos(x: number, y: number): boolean;
  GetCursorPos(pt: Int32Array): boolean;
  /** 屏幕某点（物理像素）最上层的顶层窗口句柄（koffi 的 intptr_t = BigInt；0 = 没有） */
  RootWindowAt(x: number, y: number): number | bigint | null;
  PostMessageW(hwnd: number, msg: number, wParam: number, lParam: number): boolean;
}

const MOUSEEVENTF_WHEEL = 0x0800;
const WM_MOUSEWHEEL = 0x020a;
const GA_ROOT = 2;
const WHEEL_DELTA = 120;
let inputApi: InputApi | null | undefined;

/** koffi 的 intptr_t 返回 BigInt：窗口句柄在 64 位 Windows 上实际只占 32 位，转成 number 便于比较 */
function hwndNum(v: number | bigint | null): number {
  if (typeof v !== 'bigint') return v ?? 0;
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) return 0;
  return Number(v);
}

function loadInput(): InputApi | null {
  if (process.platform !== 'win32') return null;
  if (inputApi !== undefined) return inputApi;
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    // INPUT = { DWORD type; union { MOUSEINPUT mi; ... } }：koffi.struct 按 C ABI 自然对齐（x64 下联合体偏移 8）
    const MOUSEINPUT = koffi.struct('MDK_MOUSEINPUT', {
      dx: 'long',
      dy: 'long',
      mouseData: 'long',
      dwFlags: 'uint32',
      time: 'uint32',
      dwExtraInfo: 'uintptr_t',
    });
    const INPUT = koffi.struct('MDK_INPUT', { type: 'uint32', mi: MOUSEINPUT });
    const SendInput = user32.func('uint32 __stdcall SendInput(uint32 cInputs, MDK_INPUT *pInputs, int cbSize)');
    const SetCursorPos = user32.func('bool __stdcall SetCursorPos(int X, int Y)');
    const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ int32_t *pt)');
    const WindowFromPoint = user32.func('intptr_t __stdcall WindowFromPoint(int64_t pt)');
    const GetAncestor = user32.func('intptr_t __stdcall GetAncestor(intptr_t hWnd, uint32_t gaFlags)');
    const PostMessageW = user32.func('bool __stdcall PostMessageW(intptr_t hWnd, uint32_t Msg, uintptr_t wParam, intptr_t lParam)');
    const inputSize = koffi.sizeof(INPUT) as number;
    inputApi = {
      SendInput: (c, inputs, _cb) => SendInput(c, inputs, inputSize),
      SetCursorPos: (x, y) => !!SetCursorPos(x, y),
      GetCursorPos: (pt) => !!GetCursorPos(pt),
      RootWindowAt: (x, y) => {
        // POINT { LONG x; LONG y } 按值传参 = 一个 64 位整数（x 在低 32 位）
        const pt64 = BigInt.asIntN(64, BigInt(Math.trunc(y)) * 4294967296n + BigInt.asIntN(32, BigInt(Math.trunc(x))));
        return GetAncestor(WindowFromPoint(pt64), GA_ROOT);
      },
      PostMessageW: (hwnd, msg, wp, lp) => !!PostMessageW(hwnd, msg, wp, lp),
    };
  } catch (e) {
    console.warn('[winlayer] SendInput 不可用，长截图自动滚动降级为手动：', (e as Error).message);
    inputApi = null;
  }
  return inputApi;
}

function inputWheel(w: InputApi, delta: number): boolean {
  const d = -Math.abs(delta); // 滚轮增量为负 = 内容向下滚（与真实滚轮一致）
  return w.SendInput(1, [{ type: 0, mi: { dx: 0, dy: 0, mouseData: d, dwFlags: MOUSEEVENTF_WHEEL, time: 0, dwExtraInfo: 0 } }], 0) === 1;
}

/** 把一条滚轮消息直接投给某个窗口（delta > 0 = 向下滚，120 = 一格）。x / y 是选区中心的屏幕物理坐标：
 *  窗口据此决定滚的是哪块内容。不经过系统输入队列，所以不受鼠标位置影响、也不会滚到别的窗口上 */
export function postWheel(hwnd: number, delta: number, p: ScreenPoint): boolean {
  const w = loadInput();
  if (!w || !hwnd) return false;
  try {
    const wp = (-Math.max(1, Math.round(delta))) & 0xffff; // 高位字 = 滚轮增量（负 = 向下）
    const lp = (((Math.trunc(p.y) & 0xffff) << 16) | (Math.trunc(p.x) & 0xffff)) | 0; // 屏幕坐标（多显示器的负坐标也按低 16 位传）
    return w.PostMessageW(hwnd, WM_MOUSEWHEEL, wp, lp);
  } catch {
    return false;
  }
}

/** 发一条真实滚轮（走系统输入队列，滚的是光标下方的窗口）：光标先挪到 p，发完立刻挪回原处 */
export function wheelTap(delta: number, p: ScreenPoint): boolean {
  const w = loadInput();
  if (!w) return false;
  try {
    const pt = new Int32Array(2);
    const had = w.GetCursorPos(pt);
    w.SetCursorPos(Math.round(p.x), Math.round(p.y));
    const ok = inputWheel(w, delta);
    if (had) w.SetCursorPos(pt[0]!, pt[1]!);
    return ok;
  } catch {
    return false;
  }
}

/** 发一条真实滚轮（走系统输入队列，滚的是光标下方的窗口） */
export function wheelScrollDown(delta: number): boolean {
  const w = loadInput();
  if (!w) return false;
  try {
    return inputWheel(w, delta);
  } catch (e) {
    console.warn('[winlayer] 滚轮事件发送失败：', (e as Error).message);
    return false;
  }
}

/** 移动鼠标到指定位置（物理像素，相对虚拟桌面左上角）。返回是否成功 */
export function setCursorPos(p: ScreenPoint): boolean {
  const w = loadInput();
  if (!w) return false;
  try {
    return w.SetCursorPos(Math.round(p.x), Math.round(p.y));
  } catch {
    return false;
  }
}

/** 屏幕某点（物理像素）最上层的顶层窗口句柄；取不到返回 0。我们自己设了点击穿透的窗口会被系统跳过 */
export function rootWindowAt(p: ScreenPoint): number {
  const w = loadInput();
  if (!w) return 0;
  try {
    return hwndNum(w.RootWindowAt(Math.round(p.x), Math.round(p.y)));
  } catch {
    return 0;
  }
}

/** 一格滚轮的增量（供调用方按选区高度折算步长） */
export const SCROLL_WHEEL_DELTA = WHEEL_DELTA;
