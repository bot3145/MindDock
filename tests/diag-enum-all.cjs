// 诊断2：枚举全部可见顶层窗口（不限 PID），验证 koffi _Out_ PID 回读是否工作 + Progman 的真实样式
const koffi = require('koffi');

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

const rows = [];
let zeroPidCount = 0;
let visibleCount = 0;
api.EnumWindows((hwnd) => {
  try {
    if (!api.IsWindowVisible(hwnd)) return true;
    visibleCount++;
    const pidBuf = [0];
    api.GetWindowThreadProcessId(hwnd, pidBuf);
    const pid = pidBuf[0] ?? 0;
    if (pid === 0) zeroPidCount++;
    const ex = Number(api.GetWindowLongPtrW(hwnd, -20)) >>> 0;
    let cls = '';
    try {
      const buf = new Uint16Array(256);
      const n = api.GetClassNameW(hwnd, buf, 256);
      cls = n > 0 ? String.fromCharCode(...buf.slice(0, n)) : `<EMPTY:${n}>`;
    } catch (e) {
      cls = `<THROW:${e.message}>`;
    }
    rows.push({ hwnd, pid, cls, titleLen: api.GetWindowTextLengthW(hwnd), tool: (ex & 0x0080) !== 0 });
  } catch (e) {
    rows.push({ err: e.message });
  }
  return rows.length < 200;
}, 0);

console.log('visible windows:', visibleCount, ' pid=0 count:', zeroPidCount);
console.log('first 60:');
for (const r of rows.slice(0, 60)) console.log(JSON.stringify(r));
