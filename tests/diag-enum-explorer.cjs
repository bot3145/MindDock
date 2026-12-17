// 诊断脚本：枚举 explorer.exe 名下可见、有标题、非工具窗的顶层窗口，打印类名
// （验证 winlayer GetClassNameW 绑定与 Progman 过滤是否真的生效）
const koffi = require('koffi');
const { execSync } = require('child_process');

const user32 = koffi.load('user32.dll');
const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(intptr_t hwnd, intptr_t lParam)');
const api = {
  EnumWindows: user32.func('bool __stdcall EnumWindows(EnumWindowsProc *lpEnumFunc, intptr_t lParam)'),
  GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32_t *lpdwProcessId)'),
  IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t hWnd)'),
  GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hWnd, int nIndex)'),
  GetWindowTextLengthW: user32.func('int __stdcall GetWindowTextLengthW(intptr_t hWnd)'),
  GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr_t hWnd, uint16_t *lpClassName, int nMaxCount)'),
};

const out = execSync('tasklist /FO CSV /NH', { encoding: 'utf8' });
const pids = new Set();
for (const line of out.split(/\r?\n/)) {
  const m = /^"explorer.exe","(\d+)"/i.exec(line.trim());
  if (m) pids.add(Number(m[1]));
}
console.log('explorer pids:', [...pids].join(','));

const WS_EX_TOOLWINDOW = 0x0080;
const found = [];
api.EnumWindows((hwnd) => {
  try {
    if (!api.IsWindowVisible(hwnd)) return true;
    const ex = Number(api.GetWindowLongPtrW(hwnd, -20)) >>> 0;
    if ((ex & WS_EX_TOOLWINDOW) !== 0) return true;
    const pidBuf = [0];
    api.GetWindowThreadProcessId(hwnd, pidBuf);
    const pid = pidBuf[0] ?? 0;
    if (!pids.has(pid)) return true;
    const tlen = api.GetWindowTextLengthW(hwnd);
    let cls = '';
    try {
      const buf = new Uint16Array(256);
      const n = api.GetClassNameW(hwnd, buf, 256);
      cls = n > 0 ? String.fromCharCode(...buf.slice(0, n)) : `<EMPTY:${n}>`;
    } catch (e) {
      cls = `<THROW:${e.message}>`;
    }
    found.push({ hwnd, pid, titleLen: tlen, class: cls });
  } catch (e) {
    found.push({ err: e.message });
  }
  return true;
}, 0);

console.log(JSON.stringify(found, null, 2));
