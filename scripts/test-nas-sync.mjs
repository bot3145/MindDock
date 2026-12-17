// NAS 真实服务端同步测试通道（esbuild + node，同 test-engine 通道）
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

await build({
  entryPoints: [path.join(root, 'tests/engine/nas-sync-suite.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(root, '.probe/nas-sync.cjs'),
  external: ['@joplin/lib'],
  logLevel: 'silent',
});

const r = spawnSync(process.execPath, [path.join(root, '.probe/nas-sync.cjs')], { stdio: 'inherit', cwd: root });
process.exit(r.status ?? 1);
