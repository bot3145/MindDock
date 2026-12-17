// 桌面快捷方式入口：打开 MindDock 知坞，并保证运行的是最新代码。
//
// 双击快捷方式 → launch.vbs（无窗口）→ 本脚本：
//   1. 指纹比对：src/ electron/ shared/ 等源码相对上次成功构建有没有变化 → 有则构建（scripts/build.mjs，约 1–2 分钟，
//      期间显示一个置顶小窗提示；构建失败时如有上一次的构建产物就先用旧版本打开，并弹出原因）
//   2. 已在运行：运行中的实例早于最新构建 → 请它正常退出（--minddock-restart，走托盘「退出」同一流程）再换新；
//      否则只把窗口调到前台（Electron 单实例锁：再次启动时由已运行实例接管）
//   3. 以正式模式启动（MINDDOCK_LAUNCH=release：加载 dist/，不开 DevTools、不依赖 Vite），随后本脚本退出，
//      程序不依附于本脚本或快捷方式窗口
//
// 与 npm run dev 共用同一份用户数据（.dev-userdata），所以设置、卡片布局、笔记数据与开发模式完全一致。
// 运行日志：.dev-userdata/launch.log
//
// 用法：node scripts/launch.mjs            打开（或调到前台）MindDock
//       node scripts/launch.mjs --status   只报告状态，不构建、不启动
//       node scripts/launch.mjs --build    只构建
//       环境变量 MINDDOCK_ELECTRON_ARGS    追加 Electron 参数（调试用，如 --remote-debugging-port=9222）
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const userDataDir = path.join(root, '.dev-userdata');
const stampFile = path.join(userDataDir, 'launch-stamp.json');
const lockFile = path.join(userDataDir, 'launch.lock');
const logFile = path.join(userDataDir, 'launch.log');
const electronBin = path.join(root, 'node_modules/electron/dist/electron.exe');
const ARTIFACTS = ['dist/index.html', 'dist-electron/main.cjs', 'dist-electron/preload.cjs'];
const INPUT_DIRS = ['electron', 'shared', 'src', 'public'];
const INPUT_FILES = ['index.html', 'vite.config.ts', 'package.json', 'scripts/build-main.mjs', 'scripts/build.mjs'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const norm = (p) => path.resolve(p).toLowerCase().replace(/\\/g, '/');
const stampTime = () => new Date().toLocaleString('zh-CN', { hour12: false });

function log(msg) {
  const line = `[${stampTime()}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(logFile, line + '\n', 'utf8');
  } catch {
    /* ignore */
  }
}

// ---------- 环境净化（与 scripts/dev.mjs 同一套） ----------
function cleanEnv() {
  const env = { ...process.env };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME', 'ELECTRON_ENABLE_LOGGING']) delete env[k];
  const badPath = /^C:\\(?:MinGW|mingw|msys64|Strawberry)/i;
  if (badPath.test(env.PATH ?? '')) {
    env.PATH = env.PATH.split(';').filter((p) => p && !badPath.test(p)).join(';');
  }
  return env;
}

// ---------- 用户数据目录：首次运行时沿用开发脚本的做法，从正式安装的资料复制一份 ----------
function ensureProfile(env) {
  fs.mkdirSync(userDataDir, { recursive: true });
  const srcProfile = path.join(env.APPDATA ?? '', 'MindDock 知坞', 'minddock');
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
    log('copied official profile minddock data to ' + userDataDir);
  }
}

// ---------- 源码指纹：文件数 / 总字节 / 最新修改时间 ----------
function fingerprint() {
  let files = 0;
  let bytes = 0;
  let newest = 0;
  const take = (p) => {
    const st = fs.statSync(p);
    files++;
    bytes += st.size;
    if (st.mtimeMs > newest) newest = st.mtimeMs;
  };
  const walk = (abs) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const p = path.join(abs, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) take(p);
    }
  };
  for (const d of INPUT_DIRS) {
    const abs = path.join(root, d);
    if (fs.existsSync(abs)) walk(abs);
  }
  for (const f of INPUT_FILES) {
    const abs = path.join(root, f);
    if (fs.existsSync(abs)) take(abs);
  }
  return { files, bytes, newest: Math.round(newest) };
}

const artifactsOk = () => ARTIFACTS.every((f) => fs.existsSync(path.join(root, f)));
function artifactsTime() {
  return Math.max(0, ...ARTIFACTS.filter((f) => fs.existsSync(path.join(root, f))).map((f) => fs.statSync(path.join(root, f)).mtimeMs));
}
function readStamp() {
  try {
    return JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  } catch {
    return null;
  }
}

// ---------- 构建 ----------
function build() {
  const env = cleanEnv();
  const t0 = Date.now();
  const splash = ps(
    winForms(`
$f = New-Object System.Windows.Forms.Form
$f.Text = 'MindDock 知坞'; $f.FormBorderStyle = 'FixedDialog'; $f.MaximizeBox = $false; $f.MinimizeBox = $false
$f.TopMost = $true; $f.ShowInTaskbar = $false; $f.StartPosition = 'CenterScreen'; $f.ClientSize = New-Object System.Drawing.Size(420, 110)
$l = New-Object System.Windows.Forms.Label
$l.Text = '检测到代码更新，正在构建最新版本…\n首次或代码有改动时约需 1–2 分钟，完成后会自动打开'; $l.Dock = 'Fill'; $l.TextAlign = 'MiddleCenter'
$f.Controls.Add($l)
[System.Windows.Forms.Application]::Run($f) | Out-Null`),
  );
  try {
    // scripts/build.mjs：统一构建入口（含「临时目录指到项目内」的修复，见该文件说明）
    const r = spawnSync(process.execPath, [path.join(root, 'scripts/build.mjs')], { cwd: root, stdio: 'inherit', env });
    if (r.status !== 0) return { ok: false, step: 'scripts/build.mjs' };
    const seconds = Math.round((Date.now() - t0) / 1000);
    fs.writeFileSync(stampFile, JSON.stringify({ fingerprint: fingerprint(), builtAt: Date.now(), seconds }, null, 2));
    return { ok: true, seconds };
  } finally {
    try {
      splash.kill();
    } catch {
      /* ignore */
    }
  }
}

// ---------- Windows 提示（PowerShell + WinForms；-EncodedCommand 避免中文编码问题） ----------
const b16 = (s) => Buffer.from(s, 'utf16le').toString('base64');
const psArgs = (script) => ['-NoProfile', '-NonInteractive', '-EncodedCommand', b16(script)];
const winForms = (body) => `Add-Type -AssemblyName System.Windows.Forms\nAdd-Type -AssemblyName System.Drawing\n${body}`;
/** 后台运行一段 PowerShell，返回子进程（可用 kill() 结束） */
function ps(script) {
  const child = spawn('powershell.exe', psArgs(script), { stdio: 'ignore', windowsHide: true, detached: true });
  child.unref();
  return child;
}
/** 弹出一个需要点「确定」的提示框（不阻塞本脚本） */
function alert(text, title = 'MindDock 知坞') {
  ps(winForms(`[System.Windows.Forms.MessageBox]::Show(${q(text)}, ${q(title)}, 'OK', 'Warning') | Out-Null`));
}

/** 从命令行里取出 --user-data-dir= 的值：带引号的长路径（可含空格）或不带引号、到空白为止的一段 */
function userDataDirOf(cmdline) {
  const m = /--user-data-dir=(?:"([^"]+)"|(\S+))/i.exec(cmdline);
  if (!m) return '';
  return m[1] !== undefined ? m[1] : m[2];
}

// ---------- 运行中的实例（仅主进程；electron 的渲染/GPU 子进程带 --type=） ----------
function runningMain() {
  const script = `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
@(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=' } | Select-Object ProcessId, CreationDate, CommandLine) | ConvertTo-Json -Compress`;
  const r = spawnSync('powershell.exe', psArgs(script), { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0 || !r.stdout.trim()) return [];
  let arr = JSON.parse(r.stdout.replace(/^\uFEFF/, '').trim());
  if (!Array.isArray(arr)) arr = [arr];
  const target = norm(userDataDir);
  const out = [];
  for (const p of arr) {
    const cmd = String(p.CommandLine);
    if (norm(userDataDirOf(cmd)) !== target) continue;
    out.push({ pid: Number(p.ProcessId), started: new Date(Number(/\d+/.exec(String(p.CreationDate))?.[0] ?? 0)).getTime(), cmd });
  }
  return out;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// ---------- 启动 ----------
function startElectron(extra = []) {
  const args = ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${userDataDir}`];
  if (process.env.MINDDOCK_SANDBOX === '1') args.splice(1, 2);
  if (process.env.MINDDOCK_ELECTRON_ARGS) args.push(...process.env.MINDDOCK_ELECTRON_ARGS.split(/\s+/).filter(Boolean));
  const env = { ...cleanEnv(), MINDDOCK_LAUNCH: 'release' };
  const child = spawn(electronBin, [...args, ...extra], { cwd: root, env, detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}
/** 请运行中的实例正常退出（单实例锁 → 已运行实例收到 --minddock-restart 后 app.quit）；退出后返回 true */
async function restartInstance(proc) {
  const second = startElectron(['--minddock-restart']);
  await Promise.race([new Promise((r) => second.once('exit', r)), sleep(8000)]);
  // 旧实例的退出流程含保存状态、收尾同步，可能较慢：最多等 30 秒
  for (let i = 0; i < 120; i++) {
    if (!alive(proc.pid)) return true;
    await sleep(250);
  }
  return false;
}

// ---------- 主流程 ----------
async function main() {
  const env = cleanEnv();
  ensureProfile(env);
  if (!fs.existsSync(electronBin)) {
    alert(`找不到 Electron：\n${electronBin}\n\n请在项目目录执行一次 npm install。`);
    return 1;
  }

  const statusOnly = process.argv.includes('--status');
  const buildOnly = process.argv.includes('--build');
  const fp = fingerprint();
  const stamp = readStamp();
  const stampFresh = !!stamp && JSON.stringify(stamp.fingerprint) === JSON.stringify(fp);
  let builtAt = stampFresh ? stamp.builtAt : artifactsTime();
  const needBuild = !stampFresh || !artifactsOk();
  let running = runningMain();
  log(`sources: ${fp.files} files, newest ${new Date(fp.newest).toLocaleString('zh-CN')}`);
  log(`build: ${stampFresh ? 'stamp matches sources' : 'stamp stale or missing'}; artifacts ${artifactsOk() ? 'present' : 'missing'} (${builtAt ? new Date(builtAt).toLocaleString('zh-CN') : 'never built'})`);
  log(`running: ${running.length ? running.map((p) => `pid ${p.pid} started ${new Date(p.started).toLocaleString('zh-CN')}`).join('; ') : 'none'}`);

  if (statusOnly) {
    // 构建完成后运行中的实例必然早于新构建，会被重启；只有无需构建时才是单纯调到前台
    const willRestart = needBuild || running.some((p) => builtAt && p.started + 3000 < builtAt);
    log(`plan: ${needBuild ? 'build, then ' : ''}${willRestart ? 'restart running instance' : running.length ? 'focus running instance' : 'launch'}`);
    return 0;
  }

  // 同时双击了两次：等前一个启动器做完。它结束时刚启动了最新版本，这里只需把窗口调到前台
  // （前一个启动后 3 秒内启动的实例不再重复重启），无需再走构建判断
  try {
    const other = Number(fs.readFileSync(lockFile, 'utf8'));
    if (other && other !== process.pid && alive(other)) {
      log(`another launcher (pid ${other}) is running; waiting for it`);
      for (let i = 0; i < 480 && alive(other); i++) await sleep(250);
      if (runningMain().length) {
        startElectron();
        log('brought the running instance to front');
        return 0;
      }
    }
  } catch {
    /* no lock file */
  }
  fs.writeFileSync(lockFile, String(process.pid));

  try {
    if (needBuild || buildOnly) {
      const hadPrevious = artifactsOk();
      const res = build();
      if (!res.ok) {
        log(`build failed at step ${res.step}`);
        if (!hadPrevious) {
          alert(`构建最新版本失败（步骤：${res.step}）。\n\n请在项目目录执行 npm run build 查看具体报错。`);
          return 1;
        }
        alert(`最新代码构建失败（步骤：${res.step}），已先打开上一次成功构建的版本。\n详情见：${logFile}`);
        builtAt = artifactsTime();
      } else {
        log(`build ok in ${res.seconds}s`);
        builtAt = Date.now();
      }
      running = runningMain();
    }
    if (buildOnly) {
      log('build only; not launching');
      return 0;
    }

    const stale = running.filter((p) => builtAt && p.started + 3000 < builtAt);
    // 需要起一个新实例（有旧版本在跑，或当前没在运行）；否则只是把已在运行的最新版调到前台
    const needFreshStart = stale.length > 0 || running.length === 0;
    if (stale.length) {
      log('running instance is older than the latest build; restarting it');
      const results = [];
      for (const p of stale) results.push(await restartInstance(p));
      if (results.some((x) => !x)) log('the old instance has not exited yet; the new one will be verified after launching');
    } else if (running.length) {
      log('already up to date and running; bringing it to front');
    }
    const launchedAt = Date.now();
    startElectron();
    if (needFreshStart) {
      // 核实新实例真的起来了：旧实例可能退出得很慢（退出流程含保存状态），这时新实例会撞上
      // 单实例锁而让位退出 —— 表现为「双击后程序没了」。等几秒检查，不对就再走一遍重启流程。
      const fresh = (list) => list.some((p) => p.started >= launchedAt - 2000);
      await sleep(4000);
      let after = runningMain();
      if (!fresh(after)) {
        const oldAlive = after.filter((p) => stale.some((s) => s.pid === p.pid));
        log(oldAlive.length ? 'old instance still shutting down; asking again and retrying' : 'new instance did not start; launching again');
        for (const p of oldAlive) await restartInstance(p);
        startElectron();
        await sleep(4000);
        after = runningMain();
      }
      if (fresh(after)) {
        log('launched');
      } else {
        log('failed to start a new instance');
        alert('MindDock 没能启动新版本。\n如果它还在运行，请右键托盘图标选择「退出」，再重新打开。');
        return 1;
      }
    } else {
      log('launched (brought the running instance to front)');
    }
    return 0;
  } finally {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      /* ignore */
    }
  }
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    alert(`启动 MindDock 知坞时出错：\n${String(e?.message ?? e)}`);
    log(`error: ${String(e?.stack ?? e)}`);
    process.exit(2);
  });
