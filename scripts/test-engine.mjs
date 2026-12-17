// 引擎集成测试通道：esbuild bundle → node 直跑（与 Electron main 同为 CJS require 链）
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

await build({
  entryPoints: [path.join(root, 'tests/engine/engine-suite.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(root, '.probe/engine-suite.cjs'),
  external: ['@joplin/lib'],
  logLevel: 'silent',
});

const r = spawnSync(process.execPath, [path.join(root, '.probe/engine-suite.cjs')], {
  stdio: 'inherit',
  cwd: root,
});
process.exit(r.status ?? 1);
