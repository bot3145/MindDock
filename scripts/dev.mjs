import { spawn, spawnSync } from 'node:child_process';
import * as esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
fs.mkdirSync(path.join(root, 'dist-electron'), { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: 'inline',
  external: ['electron', '@joplin/lib', 'tesseract.js', 'koffi'],
  logLevel: 'silent',
};

spawnSync(process.execPath, [path.join(root, 'node_modules/esbuild/bin/esbuild'), path.join(root, 'electron/main.ts'), '--bundle', '--platform=node', '--format=cjs', '--outfile=' + path.join(root, 'dist-electron/main.cjs'), '--external:electron', '--external:@joplin/lib', '--external:tesseract.js', '--external:koffi'], { stdio: 'inherit' });
spawnSync(process.execPath, [path.join(root, 'node_modules/esbuild/bin/esbuild'), path.join(root, 'electron/preload.ts'), '--bundle', '--platform=node', '--format=cjs', '--outfile=' + path.join(root, 'dist-electron/preload.cjs'), '--external:electron'], { stdio: 'inherit' });

const ctx = await esbuild.context({
  ...common,
  entryPoints: [path.join(root, 'electron/main.ts')],
  outfile: path.join(root, 'dist-electron/main.cjs'),
});
await ctx.watch();
const ctxP = await esbuild.context({
  ...common,
  entryPoints: [path.join(root, 'electron/preload.ts')],
  outfile: path.join(root, 'dist-electron/preload.cjs'),
});
await ctxP.watch();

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
  console.log('[dev] copied official profile minddock data to', userDataDir);
}

const args = ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${userDataDir}`, '--enable-logging=stderr'];
if (process.env.MINDDOCK_SANDBOX === '1') {
  args.splice(1, 2);
}
// 调试/自动化验证：MINDDOCK_ELECTRON_ARGS 追加 Electron/Chromium 参数（如 --remote-debugging-port=9222）
if (process.env.MINDDOCK_ELECTRON_ARGS) {
  args.push(...process.env.MINDDOCK_ELECTRON_ARGS.split(/\s+/).filter(Boolean));
}

const probe = async (url) => {
  try { return (await fetch(url)).ok; } catch { return false; }
};
let viteExisting = false;
for (let i = 0; i < 20; i++) {
  if (await probe('http://127.0.0.1:5173/')) { viteExisting = true; break; }
  await new Promise((r) => setTimeout(r, 500));
}
let vite = null;
if (viteExisting) {
  console.log('[dev] reusing existing Vite dev server on 127.0.0.1:5173');
} else {
  vite = spawn(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js')], { cwd: root, stdio: 'pipe' });
  vite.stdout.on('data', (d) => process.stdout.write('[vite] ' + d));
  vite.stderr.on('data', (d) => process.stderr.write('[vite] ' + d));
}

let ready = false;
for (let i = 0; i < 180; i++) {
  if (await probe('http://127.0.0.1:5173/')) { ready = true; break; }
  await new Promise((r) => setTimeout(r, 500));
}
if (!ready) {
  console.error('[dev] Vite not ready within 90s');
  void ctx.dispose();
  void ctxP.dispose();
  process.exit(1);
}

const electronBin = path.join(root, 'node_modules/electron/dist/electron.exe');
const electron = spawn(electronBin, args, { cwd: root, stdio: 'inherit', env: electronEnv });
console.log('[dev] electron pid=' + electron.pid + ' log tail: ' + path.join(userDataDir, 'electron.log'));
electron.on('exit', (code) => {
  console.log(`[dev] electron exited code=${code ?? 'null'}`);
  void ctx.dispose();
  void ctxP.dispose();
  if (vite) vite.kill();
  process.exit(code ?? 0);
});

const stop = (sig) => {
  console.log(`[dev] ${sig} received, stopping electron/vite`);
  try { electron.kill('SIGTERM'); } catch { /* ignore */ }
  if (vite) { try { vite.kill('SIGTERM'); } catch { /* ignore */ } }
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
