// 诊断4：完整复刻 dock.ts toggleApp('C:\Windows\explorer.exe') 链路
const { app, shell } = require('electron');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const koffi = require('koffi');

app.setPath('userData', path.join(os.tmpdir(), 'md-toggle-diag'));

const user32 = koffi.load('user32.dll');
const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(intptr_t hwnd, intptr_t lParam)');
const w = {
  EnumWindows: user32.func('bool __stdcall EnumWindows(EnumWindowsProc *lpEnumFunc, intptr_t lParam)'),
  GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32_t *lpdwProcessId)'),
  IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t hWnd)'),
  IsIconic: user32.func('bool __stdcall IsIconic(intptr_t hWnd)'),
  GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hWnd, int nIndex)'),
  GetWindowTextLengthW: user32.func('int __stdcall GetWindowTextLengthW(intptr_t hWnd)'),
  GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr_t hWnd, uint16_t *lpClassName, int nMaxCount)'),
};
const SHELL_CLASSES = new Set(['progman', 'workerw', 'shell_traywnd', 'shell_secondarytraywnd', 'syslistview32', 'tooltips_class32', 'windows.internal.shell.tabproxywindow']);

function windowsOfPids(pids) {
  const out = [];
  w.EnumWindows((hwnd) => {
    if (!w.IsWindowVisible(hwnd)) return true;
    if ((Number(w.GetWindowLongPtrW(hwnd, -20)) >>> 0 & 0x0080) !== 0) return true;
    const pidBuf = [0];
    w.GetWindowThreadProcessId(hwnd, pidBuf);
    if (!pids.has(pidBuf[0] ?? 0)) return true;
    if (w.GetWindowTextLengthW(hwnd) === 0) return true;
    let cls = '';
    const buf = new Uint16Array(256);
    const n = w.GetClassNameW(hwnd, buf, 256);
    if (n > 0) cls = String.fromCharCode(...buf.slice(0, n)).toLowerCase();
    if (SHELL_CLASSES.has(cls)) return true;
    out.push({ cls, iconic: !!w.IsIconic(hwnd) });
    return true;
  }, 0);
  return out;
}

app.whenReady().then(async () => {
  console.log('elevated(no drop):', process.isElevated ?? 'n/a');
  const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], { timeout: 8000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  const pids = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^"explorer.exe","(\d+)"/i.exec(line.trim());
    if (m) pids.add(Number(m[1]));
  }
  console.log('explorer pids:', [...pids].join(','));
  const wins = windowsOfPids(pids);
  console.log('cabinet-ish windows after shell-class filter:', JSON.stringify(wins));
  console.log('=> toggleAppWindows would return null, falling to openPath');
  const err = await shell.openPath('C:\\Windows\\explorer.exe');
  console.log('openPath err =', JSON.stringify(err));
  setTimeout(() => app.exit(0), 800);
});
