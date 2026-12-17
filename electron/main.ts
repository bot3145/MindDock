// MindDock 知坞 — 明文笔记工作台 v4（Electron 主进程：窗口/托盘/引擎/Vault/IPC 编排）
// 主进程职责：创建窗口与托盘、注册 IPC、编排引擎与 Vault；渲染进程一律经 preload bridge 通信
//
// v4.1.3 Windows 兼容基线（GPU/沙箱开关与环境净化，三档可切）：
//   - 低配/兼容机器走 Chromium 软件渲染：默认关闭 GPU 硬件加速 + no-sandbox；
//     设 MINDDOCK_SANDBOX=1 可恢复硬件加速与沙箱（appendSwitch 方式）
//   - 运行期净化：禁用崩溃上报、移除 ELECTRON_RUN_AS_NODE 等环境变量，隔离程序数据/日志到专属目录
//     引导错误落 startup.log；数据目录见 services/dataRoot（v4.2 起全局唯一数据目录）
import { app, BrowserWindow, Tray, Menu, globalShortcut, nativeImage, nativeTheme, shell, protocol, net, dialog, ipcMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { registerIpc, triggerOutgoingSync, scheduleAutoSyncNow, mcpService } from './ipc';
import { isReleaseRuntime } from './services/runtime';
import { TRAY_ICON_DATA_URL } from './assets/tray-icon';
import { engine, ai } from './engine/engine';
import { EngineVaultPort } from './engine/vaultPort';
import { VaultService } from './vault/vault';
import { loadAppSettings, themeBackgroundColor } from './services/appSettings';
import { initUpdater } from './services/updater';
import type { IpcContext } from './ipc';
import type { CardKind } from '../shared/types';

// 开发形态 = 非正式运行（见 services/runtime.ts）：安装包和 MINDDOCK_LAUNCH=release 都按正式逻辑走
const isDev = !isReleaseRuntime();

app.disableHardwareAcceleration();
const sandboxStrict = process.env.MINDDOCK_SANDBOX === '1';
if (process.platform === 'win32' && !sandboxStrict) {
  app.commandLine.appendSwitch('no-sandbox');
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let vaultService: VaultService | null = null;
let quitting = false;

// 数据目录（v4.3）：唯一数据目录 = 用户设置的文件夹；用户数据（笔记/截图/保险库/待办/密钥/导航）在顶层，
// 程序数据（数据库/索引/配置/AI/缓存/日志）统一收在「系统/」（指针文件定位，支持迁移）
// 单实例锁提前：只有持锁实例才执行目录迁移，避免第二个实例在已运行实例持有数据库句柄时搬目录
const gotLock = app.requestSingleInstanceLock();
const { resolveDataLayout } = (require('./services/dataRoot') as typeof import('./services/dataRoot'));
const layout = resolveDataLayout(app.getPath('userData'), gotLock);

function startupLog(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(layout.logsDir, 'startup.log'), line + '\n', 'utf8');
  } catch {
    /* ignore */
  }
}

let errorBoxShown = false;
function fatal(e: unknown): void {
  const msg = String((e as Error)?.message ?? e).slice(0, 800);
  startupLog(`[fatal] ${msg}\n${String((e as Error)?.stack ?? '')}`.slice(0, 4000));
  if (errorBoxShown) return;
  errorBoxShown = true;
  try {
    dialog.showErrorBox('MindDock 知坞 — 运行错误', `遇到严重错误，详情见：\n${layout.logsDir}\\startup.log\n\n${msg}`);
  } catch {
    /* ignore */
  }
}
process.on('uncaughtException', (e) => fatal(e));
process.on('unhandledRejection', (e) => { if (e instanceof Error) fatal(e); else fatal(String(e)); });

// 广播订阅表：webContents.id → 该窗口关心的通道集合（preload 在 onEvent 登记时下发）。
// 已登记窗口只投递其订阅的通道；**未登记窗口默认全量投递**（渲染层 listener 自带通道过滤）——
// 修复窗口刚创建/页面刷新后订阅未登记期间广播被丢（如 Dock 点应用导航而 Launchpad 打不开的竞态）。
const eventSubscriptions = new Map<number, Set<string>>();
const subscriptionTracked = new Set<number>();

function broadcast(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue;
    const subs = eventSubscriptions.get(w.webContents.id);
    if (subs && !subs.has(channel)) continue; // 已登记且不关心 → 跳过
    w.webContents.send('md:event', { channel, payload });
  }
}

function registerAppProtocol(): void {
  if (isDev) return;
  const distRoot = path.normalize(path.join(app.getAppPath(), 'dist'));
  protocol.handle('app', (req) => {
    const u = new URL(req.url);
    const rel = decodeURIComponent(u.pathname === '/' || u.pathname === '' ? '/index.html' : u.pathname);
    const file = path.normalize(path.join(distRoot, rel));
    if (file !== distRoot && !file.startsWith(distRoot + path.sep)) {
      return new Response('forbidden', { status: 403 });
    }
    return net.fetch(pathToFileURL(file).toString());
  });
}

const ipcContext: IpcContext = {
  vault: null,
  mainWindow: () => mainWindow,
  dataDir: layout.mdRoot,
  paths: layout,
  broadcast,
} as unknown as IpcContext;
Object.defineProperty(ipcContext, 'mainWindow', { get: () => mainWindow });

// ================== 窗口 / 托盘 / 快捷键 ==================

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 940,
    minHeight: 620,
    title: 'MindDock 知坞',
    icon: nativeImage.createFromDataURL(TRAY_ICON_DATA_URL),
    backgroundColor: themeBackgroundColor(loadAppSettings(layout.configDir).theme),
    // 无边框：不显示系统标题栏，最小化 / 最大化 / 关闭由工具栏右侧的自绘按钮承担（main_window_* IPC）。
    // 拖动窗口靠工具栏空白区（CSS -webkit-app-region: drag），窗口缩放边缘由系统按 resizable 保留。
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    sandbox: false, // preload 需要 ipcRenderer（bridge 模式即可，不开 node）
    },
  });
  if (isDev) {
    const url = process.env.MINDDOCK_RENDERER_URL ?? 'http://127.0.0.1:5173';
    win.loadURL(url);
    win.webContents.openDevTools({ mode: 'bottom' });
  } else {
    win.loadURL('app://bundle/index.html');
  }
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide(); // 托盘常驻（壳语义）
    }
  });
  // 无边框窗口：最大化状态变化时通知渲染层切换「最大化 / 还原」按钮图标
  win.on('maximize', () => broadcast('window:maximized-changed', { maximized: true }));
  win.on('unmaximize', () => broadcast('window:maximized-changed', { maximized: false }));
  // 打包态拦截 Ctrl/Cmd+R 默认刷新：该键已被 md 预览分屏占用，误触刷新会丢未保存内容
  if (!isDev) {
    win.webContents.on('before-input-event', (e, input) => {
      if ((input.control || input.meta) && input.key.toLowerCase() === 'r') e.preventDefault();
    });
  }
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  return win;
}

/** 正常退出（before-quit 保存状态、恢复任务栏）。退出流程偶发卡住时（如同步正等待网络）8 秒后强制结束，
 *  避免「点了退出没反应」或启动器重启旧版本时一直等不到它退出。 */
function quitApp(): void {
  quitting = true;
  app.quit();
  setTimeout(() => app.exit(0), 8000).unref?.();
}

function createTray(): Tray {
  const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  const tray = new Tray(icon);
  tray.setToolTip('MindDock 知坞');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开主界面', click: () => (mainWindow ? (mainWindow.show(), mainWindow.focus()) : ((mainWindow = createMainWindow()))) },
      { label: '退出', click: () => quitApp() },
    ]),
  );
  tray.on('double-click', () => mainWindow?.show());
  return tray;
}

function registerShortcuts(): void {
  // 6b：热键被占用时跳过并记录（register 返回 false 不抛错），避免抢注他人热键；总开关见 appSettings.enableGlobalHotkeys（关闭时不注册 F1/F3）
  if (!loadAppSettings(layout.configDir).enableGlobalHotkeys) {
    startupLog('shortcuts: skipped (enableGlobalHotkeys=false)');
    return;
  }
  try {
  // 6a：register() 返回 false = 已被其他应用占用 → 跳过该项并 startupLog 记录，不覆盖他人
    const okF1 = globalShortcut.register('F1', () => {
      broadcast('snip:capture-ready', { from: 'hotkey' });
    });
    if (!okF1) startupLog('shortcuts: F1 register failed (already taken), skipped');
  } catch {
    startupLog('shortcuts: F1 register threw, skipped');
  }
  try {
  // F3 贴图复用最近一次截图：主进程 pinLast 直连（capture.ts lastPngBase64 模块变量）
  // 替代旧方案 broadcast('snip:pin-last') 两跳消息（渲染层转发），删死代码同时修好 F3 死链
    const okF3 = globalShortcut.register('F3', () => {
      try {
        const { pinLast } = require('./services/capture') as { pinLast: (c: IpcContext) => { ok: boolean } };
        pinLast(ipcContext);
      } catch (e) {
        startupLog('shortcuts: F3 pin failed ' + String((e as Error).message).slice(0, 150));
      }
    });
    if (!okF3) startupLog('shortcuts: F3 register failed (already taken), skipped');
  } catch {
    startupLog('shortcuts: F3 register threw, skipped');
  }
}

// ================== 引擎初始化 + Vault 自动恢复 ==================

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    // 启动器（scripts/launch.mjs）发现运行中的实例比最新构建旧：带着该参数再启动一次，
    // 这里走与托盘「退出」相同的正常退出流程（before-quit 保存状态），由启动器接着拉起新版本
    if (argv.includes('--minddock-restart')) {
      quitApp();
      return;
    }
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      registerAppProtocol();
      nativeTheme.themeSource = loadAppSettings(layout.configDir).theme;
  // IPC 桥：渲染进程通过 preload 白名单调用，业务实现在各 services；此处仅装配上下文
      registerIpc(broadcast, () => ipcContext);

  // mainWindow 用 defineProperty 动态取：避免窗口重建后引用失效（托盘/菜单里取最新值）
      ipcMain.on('md:subscribe-events', (e, channels: unknown) => {
        const id = e.sender.id;
        const subs = eventSubscriptions.get(id) ?? new Set<string>();
        if (Array.isArray(channels)) {
          for (const c of channels) if (typeof c === 'string') subs.add(c);
        }
        eventSubscriptions.set(id, subs);
        if (!subscriptionTracked.has(id)) {
          subscriptionTracked.add(id);
          e.sender.once('destroyed', () => {
            eventSubscriptions.delete(id);
            subscriptionTracked.delete(id);
          });
        }
      });

  // 窗口重建兜底：主窗口被关闭（托盘常驻语义仅 hide）后再次唤起时重新创建
      mainWindow = createMainWindow();
      tray = createTray();
      registerShortcuts();

  // Dock 卡片自动打开（WorkTop 对齐行为）：dev 环境用 MINDDOCK_AUTOCARDS 指定卡片类型；替代任务栏时随 autohide 时序收起
  // 打开卡片后主窗口隐藏语义：Dock 替代任务栏时不弹主界面；详见 cards.ts 与 dockWindow 的时序约定
      try {
        const { cardOpen } = require('./services/cards') as { cardOpen: (c: IpcContext, k: 'dock') => unknown };
        cardOpen(ipcContext, 'dock');
      } catch (e) {
        startupLog(`dock auto-open failed: ${(e as Error).message}`);
      }

      await bootstrap();
    } catch (e) {
      fatal(e);
    }
  });

  app.on('window-all-closed', () => {
  // 卡片布局：关闭前保存（多窗口场景）
  });

  app.on('before-quit', () => {
    quitting = true;
    globalShortcut.unregisterAll();
    vaultService?.shutdown();
    const { closeAllCards } = require('./services/cards') as { closeAllCards: () => void };
    closeAllCards();
  // 替代任务栏 + Dock 关闭时恢复任务栏：除 closeAllCards 外还要显式恢复 Shell_TrayWnd（dock closed 语义）
    const { restoreTaskbar } = require('./services/taskbar') as { restoreTaskbar: () => void };
    restoreTaskbar();
    void mcpService.stop(); // 关掉 MCP 监听端口（退出流程不等它）
  });
}

async function bootstrap(): Promise<void> {
  startupLog('bootstrap: engine initialize start');
  await engine.initialize(layout.dbDir);
  startupLog('bootstrap: engine initialized');

  ai.broadcast = broadcast;
  const { safeStorage } = await import('electron');
  engine.setAiKeyDecryptor((enc) => {
    try {
      return safeStorage.decryptString(Buffer.from(enc, 'base64'));
    } catch {
      return enc;
    }
  });
  // AI Key 本地持久化恢复：userData/ai.key.enc（safeStorage 加密），代码与仓库不含密钥
  try {
    const aiKeyFile = path.join(app.getPath('userData'), 'ai.key.enc');
    if (fs.existsSync(aiKeyFile)) engine.aiKeySet(fs.readFileSync(aiKeyFile, 'utf8'));
  } catch {
    /* 无本地密钥则保持未配置 */
  }

  vaultService = new VaultService(new EngineVaultPort(), {
    onStatus: (s) => {
      broadcast('vault:changed', s);
      if (s.busy === false && (s as { ops?: number }).ops && (s as { ops?: number }).ops! > 0) {
        triggerOutgoingSync(() => ipcContext);
      }
    },
  });
  ai.bindVault(vaultService);
  ipcContext.vault = vaultService;

  if (isDev && process.env.MINDDOCK_AUTOCARDS) {
    const kinds = process.env.MINDDOCK_AUTOCARDS.split(',').map((s) => s.trim()).filter(Boolean) as CardKind[];
    setTimeout(() => {
      const { cardOpen } = require('./services/cards') as { cardOpen: (c: IpcContext, k: CardKind) => unknown };
      for (const k of kinds) {
        try { cardOpen(ipcContext, k); } catch { /* ignore */ }
      }
    }, 1200);
  }

  // 保险库主密钥解锁：口令由 guard.key（safeStorage）解出注入运行期，不落盘不进日志
  try {
    const guard = path.join(layout.vaultRootDir, 'guard.key');
    if (fs.existsSync(guard)) {
      const password = safeStorage.decryptString(fs.readFileSync(guard));
      const ok = await (engine as unknown as { unlockMasterKeys: (p: string) => Promise<boolean> }).unlockMasterKeys(password);
      startupLog(`bootstrap: guard.key master keys unlock ${ok ? 'ok' : 'failed'}`);
    }
  } catch (e) {
    startupLog('bootstrap: guard unlock failed ' + String((e as Error).message).slice(0, 150));
  }

  // 自动恢复上次 Vault：仅当根目录有落账记录（v4.2「全部笔记」结构：vault root = 数据目录/全部笔记）
  const indexFile = path.join(layout.indexDir, 'vault-index', 'vault-index.sqlite');
  if (fs.existsSync(indexFile)) {
    const lastRoot = lastVaultRoot();
    if (lastRoot) {
      try {
        await vaultService.initialize(layout.vaultDir, path.join(layout.indexDir, 'vault-index'));
        startupLog(`bootstrap: vault initialized at ${layout.vaultDir}`);
      } catch (e) {
        startupLog('bootstrap: vault init failed: ' + String((e as Error).message).slice(0, 150));
      }
    }
  }

  broadcast('vault:changed', vaultService?.status() ?? {});
  scheduleAutoSyncNow();
  // MCP 服务（其它 Agent 经 MCP 读写笔记）：按设置启停；笔记库在请求到来时现取（上面已就绪）
  try {
    await mcpService.apply();
  } catch (e) {
    startupLog('bootstrap: mcp apply failed ' + String((e as Error).message).slice(0, 150));
  }
  // 自动更新：正式打包态启动 10 秒后检查一次，之后每 4 小时检查；发现新版本自动下载
  initUpdater(broadcast, (m) => startupLog(m));
  startupLog('bootstrap: done');
}

function lastVaultRoot(): string | null {
  try {
    const idx = new (require('node:sqlite') as { DatabaseSync: new (f: string) => { prepare(s: string): { get(...p: unknown[]): unknown }; close(): void } }).DatabaseSync(
      path.join(layout.indexDir, 'vault-index', 'vault-index.sqlite'),
    );
    const row = idx.prepare("SELECT value FROM kv WHERE key = 'vault_root'").get() as { value?: string } | undefined;
    idx.close();
    return row?.value ?? null;
  } catch {
    return null;
  }
}


