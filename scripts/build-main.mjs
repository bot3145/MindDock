// 打包主进程与 preload（esbuild 快速 bundle，不参与类型检查——类型检查走 tsc --noEmit）
// 输出 .cjs：package.json 声明 type=module，.cjs 保证主进程以 CommonJS 加载
import * as esbuild from 'esbuild';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
mkdirSync(path.join(root, 'dist-electron'), { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: 'inline',
  // @joplin/lib 为 CJS 包（含 .ts 源与编译产物），external 走运行时 require
  // chokidar/yaml 为 ESM-only 或双格式 → 打进 bundle
  external: ['electron', '@joplin/lib', 'tesseract.js', 'koffi'],
  logLevel: 'info',
};

await esbuild.build({
  ...common,
  entryPoints: [path.join(root, 'electron/main.ts')],
  outfile: path.join(root, 'dist-electron/main.cjs'),
});

await esbuild.build({
  ...common,
  entryPoints: [path.join(root, 'electron/preload.ts')],
  outfile: path.join(root, 'dist-electron/preload.cjs'),
});

console.log('[build-main] done');
