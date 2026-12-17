// Windows 任务栏显示控制（WorkTop v3.4「替代任务栏」语义，对应 dock.rs 的 taskbar_hide / taskbar_show / taskbar_visible）：
// - 隐藏 Shell_TrayWnd（含副屏 Shell_SecondaryTrayWnd）→ Dock 占住任务栏那条位置（见 cards.ts placeDock：整屏 + 边距 0）
// - 关闭 Dock / 退出应用 / 用户关闭替代模式时必须恢复（cards.ts closed 钩子、main.ts before-quit、ipc app_quit），
//   否则任务栏会一直消失（WorkTop 曾出过事故：2026-11-08-WorkTop-Dock关闭丢任务栏.md）
// - 非 Windows / koffi 不可用 → 安全降级为 no-op（isTaskbarVisible 恒 true → 调用方不会进入替代模式）
interface TaskbarApi {
  FindWindowW(cls: string, name: string | null): number;
  ShowWindow(hwnd: number, cmd: number): boolean;
  IsWindowVisible(hwnd: number): boolean;
}

const SW_HIDE = 0;
/** 显示但不激活（避免把焦点从当前窗口抢到任务栏） */
const SW_SHOWNA = 8;
/** 主任务栏 + 副屏任务栏的窗口类名 */
const TRAY_CLASSES = ['Shell_TrayWnd', 'Shell_SecondaryTrayWnd'];

let api: TaskbarApi | null | undefined;

function load(): TaskbarApi | null {
  if (process.platform !== 'win32') return null;
  if (api !== undefined) return api;
  try {
    // koffi 是原生模块，保持运行时 require（esbuild 侧 external）
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    api = {
      FindWindowW: user32.func('intptr_t __stdcall FindWindowW(str16 lpClassName, str16 lpWindowName)'),
      ShowWindow: user32.func('bool __stdcall ShowWindow(intptr_t hWnd, int nCmdShow)'),
      IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t hWnd)'),
    };
  } catch (e) {
    console.warn('[taskbar] koffi/user32 不可用，替代任务栏降级为 no-op：', (e as Error).message);
    api = null;
  }
  return api;
}

function trayWindows(u: TaskbarApi): number[] {
  return TRAY_CLASSES.map((c) => u.FindWindowW(c, null)).filter((h) => h !== 0);
}

/** 任务栏当前是否可见（无法查询时按「可见」处理，调用方据此不进入替代模式） */
export function isTaskbarVisible(): boolean {
  const u = load();
  if (!u) return true;
  const h = u.FindWindowW('Shell_TrayWnd', null);
  return h === 0 ? true : u.IsWindowVisible(h);
}

/** 隐藏 / 显示任务栏；返回是否已达到目标状态 */
export function setTaskbarHidden(hidden: boolean): boolean {
  const u = load();
  if (!u) return false;
  for (const h of trayWindows(u)) u.ShowWindow(h, hidden ? SW_HIDE : SW_SHOWNA);
  return isTaskbarVisible() !== hidden;
}

/** 恢复任务栏（仅在它确实被隐藏时才动；任何退出 / 关闭路径都可安全调用） */
export function restoreTaskbar(): void {
  if (!isTaskbarVisible()) setTaskbarHidden(false);
}
