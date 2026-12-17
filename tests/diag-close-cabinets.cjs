// 清理诊断窗口：向当前所有 CabinetWClass 窗口投递 WM_CLOSE（均为本次诊断产生）
const koffi = require('koffi');
const user32 = koffi.load('user32.dll');
const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(intptr_t hwnd, intptr_t lParam)');
const EnumWindows = user32.func('bool __stdcall EnumWindows(EnumWindowsProc *lpEnumFunc, intptr_t lParam)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hWnd)');
const GetClassNameW = user32.func('int __stdcall GetClassNameW(intptr_t hWnd, uint16_t *lpClassName, int nMaxCount)');
const PostMessageW = user32.func('bool __stdcall PostMessageW(intptr_t hWnd, uint32_t Msg, intptr_t wParam, intptr_t lParam)');
let closed = 0;
EnumWindows((hwnd) => {
  if (!IsWindowVisible(hwnd)) return true;
  const buf = new Uint16Array(256);
  const n = GetClassNameW(hwnd, buf, 256);
  const cls = n > 0 ? String.fromCharCode(...buf.slice(0, n)).toLowerCase() : '';
  if (cls === 'cabinetwclass') {
    PostMessageW(hwnd, 0x0010, 0, 0);
    closed++;
  }
  return true;
}, 0);
console.log('closed cabinet windows:', closed);
