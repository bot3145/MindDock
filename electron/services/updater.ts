// 自动更新（electron-updater）：发布源为 GitHub Releases（bot3145/MindDock），
// 打包时由 electron-builder 按 electron-builder.yml 的 publish 配置生成 resources/app-update.yml。
// 流程：启动后自动检查 → 有新版本自动下载 → 下载完成提示 → 退出时自动安装或用户点「立即重启并安装」。
import { app } from 'electron';
import { autoUpdater } from 'electron-updater';

export type UpdaterState =
  | 'unsupported'   // 开发态 / 不支持的平台：不检查更新
  | 'idle'
  | 'checking'
  | 'available'     // 已发现新版本，进入下载
  | 'downloading'
  | 'downloaded'    // 已下载，等待重启安装（退出时也会自动安装）
  | 'not-available'
  | 'error';

export interface UpdaterStatus {
  supported: boolean;
  state: UpdaterState;
  currentVersion: string;
  /** 可更新到的版本（available / downloading / downloaded 时有值） */
  version: string | null;
  /** 下载进度 0-100 */
  percent: number;
  /** 面向用户的说明 */
  message: string | null;
  lastCheck: number | null;
}

let log: (msg: string) => void = (m) => console.log(m);
let broadcast: (channel: string, payload: unknown) => void = () => {};
let initialized = false;

const status: UpdaterStatus = {
  supported: false,
  state: 'unsupported',
  currentVersion: app.getVersion(),
  version: null,
  percent: 0,
  message: null,
  lastCheck: null,
};

function isSupported(): boolean {
  // 仅正式打包态启用（开发态没有 app-update.yml，也没有可安装的更新包）
  return app.isPackaged && (process.platform === 'win32' || process.platform === 'linux');
}

function snapshot(): UpdaterStatus {
  return { ...status };
}

function emit(): void {
  broadcast('updater:status', snapshot());
}

/** 供 IPC 查询当前更新状态 */
export function getUpdaterStatus(): UpdaterStatus {
  return snapshot();
}

/** 主进程启动时调用一次：订阅 updater 事件并安排启动后检查与定时检查 */
export function initUpdater(b: (channel: string, payload: unknown) => void, l: (msg: string) => void): void {
  if (initialized) return;
  initialized = true;
  broadcast = b;
  log = l;
  status.currentVersion = app.getVersion();
  status.supported = isSupported();

  if (!status.supported) {
    status.state = 'unsupported';
    log('updater: disabled (not a packaged build or unsupported platform)');
    return;
  }

  autoUpdater.autoDownload = true;          // 发现新版本即自动下载
  autoUpdater.autoInstallOnAppQuit = true;  // 退出应用时自动安装已下载的更新
  autoUpdater.allowDowngrade = false;
  autoUpdater.disableWebInstaller = true;   // NSIS 安装包更新，不使用 web 安装器
  autoUpdater.logger = {
    info: (m: unknown) => log('updater[info] ' + String(m)),
    warn: (m: unknown) => log('updater[warn] ' + String(m)),
    error: (m: unknown) => log('updater[error] ' + String(m)),
    debug: () => {},
  } as unknown as typeof autoUpdater.logger;

  autoUpdater.on('checking-for-update', () => {
    status.state = 'checking';
    status.message = '正在检查更新…';
    emit();
  });

  autoUpdater.on('update-available', (info) => {
    status.state = 'available';
    status.version = info.version;
    status.percent = 0;
    status.message = `发现新版本 v${info.version}，正在下载…`;
    status.lastCheck = Date.now();
    log(`updater: update available ${info.version}`);
    emit();
  });

  autoUpdater.on('update-not-available', () => {
    status.state = 'not-available';
    status.version = null;
    status.percent = 0;
    status.message = '当前已是最新版本';
    status.lastCheck = Date.now();
    log('updater: no update available');
    emit();
  });

  autoUpdater.on('download-progress', (p) => {
    status.state = 'downloading';
    status.percent = Math.max(0, Math.min(100, Math.round(p.percent ?? 0)));
    status.message = `正在下载新版本 v${status.version ?? ''}：${status.percent}%`;
    emit();
  });

  autoUpdater.on('update-downloaded', (info) => {
    status.state = 'downloaded';
    status.version = info.version;
    status.percent = 100;
    status.message = `新版本 v${info.version} 已下载，重启后生效`;
    status.lastCheck = Date.now();
    log(`updater: update downloaded ${info.version}`);
    emit();
    broadcast('app:toast', { text: `新版本 v${info.version} 已下载，重启 MindDock 后生效（退出时会自动安装）` });
  });

  autoUpdater.on('error', (err) => {
    status.state = 'error';
    status.message = '检查更新失败：' + String((err as Error)?.message ?? err).slice(0, 200);
    log('updater: error ' + String((err as Error)?.message ?? err).slice(0, 300));
    emit();
  });

  // 启动后延迟检查（不拖慢启动），之后每 4 小时检查一次
  const first = setTimeout(() => void checkForUpdates(), 10_000);
  first.unref?.();
  const timer = setInterval(() => void checkForUpdates(), 4 * 60 * 60 * 1000);
  timer.unref?.();
  log('updater: scheduled (first check in 10s, then every 4h)');
}

/** 手动/自动检查更新；下载已在后台自动进行 */
export async function checkForUpdates(): Promise<UpdaterStatus> {
  if (!status.supported) return snapshot();
  if (status.state === 'checking' || status.state === 'available' || status.state === 'downloading') {
    return snapshot();
  }
  try {
    status.state = 'checking';
    status.message = '正在检查更新…';
    emit();
    await autoUpdater.checkForUpdates();
  } catch (err) {
    status.state = 'error';
    status.message = '检查更新失败：' + String((err as Error)?.message ?? err).slice(0, 200);
    log('updater: check failed ' + String((err as Error)?.message ?? err).slice(0, 300));
    emit();
  }
  return snapshot();
}

/** 立即退出并安装已下载的更新（静默安装 + 安装后自动启动） */
export function installUpdate(): { ok: boolean; error?: string } {
  if (status.state !== 'downloaded') {
    return { ok: false, error: '更新尚未下载完成' };
  }
  log('updater: quitAndInstall requested');
  setImmediate(() => {
    try {
      autoUpdater.quitAndInstall(true, true);
    } catch (err) {
      log('updater: quitAndInstall failed ' + String((err as Error)?.message ?? err).slice(0, 300));
    }
  });
  return { ok: true };
}
