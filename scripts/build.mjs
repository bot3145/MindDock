// 统一构建入口：主进程/preload（esbuild）+ 渲染层（vite build）。
//
// 构建期间把临时目录指到项目内的 .buildtmp/tmp：
// 本机 %TEMP%（C:\Users\<用户>\AppData\Local\Temp）下，esbuild 处理超过约 1MB 的代码时会先把数据写到临时文件，
// 读取后再删除，而这一步删除会被系统拒绝（"remove …: Access is denied"），导致 vite build 在压缩阶段必然失败；
// 把临时目录换到项目内目录后同样操作全部正常。对其它机器无副作用。
//
// 用法：node scripts/build.mjs        （package.json 的 npm run build 指向这里；scripts/launch.mjs 也调用它）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const buildTmp = path.join(root, '.buildtmp', 'tmp');
fs.mkdirSync(buildTmp, { recursive: true });
const env = { ...process.env, TMPDIR: buildTmp, TEMP: buildTmp, TMP: buildTmp };
delete env.ELECTRON_RUN_AS_NODE;

const steps = [
  ['scripts/build-main.mjs', []],
  ['node_modules/vite/bin/vite.js', ['build']],
];
for (const [script, args] of steps) {
  const r = spawnSync(process.execPath, [path.join(root, script), ...args], { cwd: root, stdio: 'inherit', env });
  if (r.status !== 0) {
    console.error(`[build] failed: ${script}`);
    process.exit(r.status ?? 1);
  }
}
