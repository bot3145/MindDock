// CJS 默认导出互操作（三环境一致：vitest/vite ESM、esbuild bundle、Electron main require）
// esbuild 对 external CJS 存在双重包裹（NS.default = module.exports），故循环解包至非对象 default。
// 用法：import * as XNS from '@joplin/lib/X'; const X = d(XNS);
export function d<T>(ns: { default?: T } | T): T {
  let cur: unknown = ns;
  for (let i = 0; i < 4; i++) {
    if (cur && typeof cur === 'object' && 'default' in (cur as object)) {
      const dv = (cur as { default?: unknown }).default;
      if (dv === undefined || dv === null || dv === cur) break;
      // default 若已是具体类/实例（函数或无 default 的对象）则停止
      if (typeof dv === 'function' || !('default' in (dv as object))) {
        cur = dv;
        break;
      }
      cur = dv;
      continue;
    }
    break;
  }
  return cur as T;
}
