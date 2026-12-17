// tools/build.mjs — M13 导入工具构建：把三个 index.ts 各自 bundle 成同目录 index.mjs（ESM，Node 20+）。
// 运行：node tools/build.mjs
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url))); // app/
const tools = ['migrate-lite', 'obsidian-vault', 'md-folder'];

for (const name of tools) {
  await build({
    entryPoints: [path.join(root, 'tools', name, 'index.ts')],
    outfile: path.join(root, 'tools', name, 'index.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    charset: 'utf8',
    sourcemap: false,
    logLevel: 'warning',
  });
  console.log(`[build] tools/${name}/index.mjs 完成`);
}
console.log('[build] 三个导入工具构建完成');
