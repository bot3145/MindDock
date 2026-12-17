// 双环境 createRequire：vitest/vite（ESM，import.meta.url 可用）与 esbuild CJS bundle
// （__filename 可用）下都能定位模块解析基准。node:sqlite 等内建模块必须走 createRequire
// 加载——vite/vitest 的 ESM 解析器不识别 node:sqlite。
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export function localRequire(): NodeRequire {
  const g = globalThis as { __filename?: string };
  if (typeof g.__filename === 'string') {
    return createRequire(g.__filename);
  }
  const metaUrl = (import.meta as { url?: string }).url;
  if (metaUrl) return createRequire(pathToFileURL(metaUrl).href);
  return createRequire(process.cwd() + '/');
}

export const requireLocal = localRequire();
