// 本地运行已构建产物（不打包）：复用 dist/ + dist-electron/，与 dev.mjs 同一套启动修复。
// 用法：npm run app          （若 dist-electron/main.cjs 缺失会提示先 npm run build）
//       npm run app -- build （先执行完整 build 再运行）
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const mainCjs = path.join(root, 'dist-electron', 'main.cjs');
const distDir = path.join(root, 'dist');

if (process.argv.includes('build') || !fs.existsSync(mainCjs) || !fs.existsSync(path.join(distDir, 'index.html'))) {
  console.log('[run-app] building (build-main + vite build)...');
  const r = spawnSync(process.execPath, [path.join(root, 'node_modules/npm/bin/npm-cli.js'), 'run', 'build'], {
    cwd: root,
    stdio: 'inherit',
    shell: false,
  });
  if (r.status !== 0) {
    console.error('[run-app] build failed');
    process.exit(r.status ?? 1);
  }
}

const electronEnv = { ...process.env };
for (const k of ['ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME', 'ELECTRON_ENABLE_LOGGING']) {
  delete electronEnv[k];
}
const badPath = /^C:\\(?:MinGW|mingw|msys64|Strawberry)/i;
if (badPath.test(electronEnv.PATH ?? '')) {
  electronEnv.PATH = (electronEnv.PATH ?? '').split(';').filter((p) => p && !badPath.test(p)).join(';');
}

const userDataDir = path.join(root, '.dev-userdata');
fs.mkdirSync(userDataDir, { recursive: true });
const srcProfile = path.join(electronEnv.APPDATA ?? '', 'MindDock 知坞', 'minddock');
const dstProfile = path.join(userDataDir, 'minddock');
if (fs.existsSync(srcProfile) && !fs.existsSync(path.join(dstProfile, 'database.sqlite'))) {
  fs.mkdirSync(dstProfile, { recursive: true });
  for (const name of ['database.sqlite', 'settings.json', 'app-settings.json', 'guard.key', 'cards-layout.json']) {
    const src = path.join(srcProfile, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dstProfile, name));
  }
  for (const sub of ['vault-index', 'resources', 'tmp', 'cache']) {
    const src = path.join(srcProfile, sub);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(dstProfile, sub), { recursive: true });
  }
  console.log('[run-app] copied official profile minddock data to', userDataDir);
}

const args = ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${userDataDir}`, '--enable-logging=stderr'];
if (process.env.MINDDOCK_SANDBOX === '1') {
  args.splice(1, 2);
}

const electronBin = path.join(root, 'node_modules/electron/dist/electron.exe');
const electron = spawn(electronBin, args, { cwd: root, stdio: 'inherit', env: electronEnv });
console.log('[run-app] electron pid=' + electron.pid);
electron.on('exit', (code) => {
  console.log(`[run-app] electron exited code=${code ?? 'null'}`);
  process.exit(code ?? 0);
});
const stop = (sig) => {
  console.log(`[run-app] ${sig} received, stopping electron`);
  try { electron.kill('SIGTERM'); } catch { /* ignore */ }
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
