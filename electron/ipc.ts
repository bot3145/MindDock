// IPC 命令注册表：主进程侧全部业务能力，按模块分组
// 渲染进程禁止直连 @joplin/lib 与文件系统（写路径铁律 / 架构分层）
import { app, dialog, shell, safeStorage, BrowserWindow, clipboard, desktopCapturer, nativeImage, nativeTheme, screen } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { engine, ai, SYNC_TARGET_NONE, SYNC_TARGET_FILESYSTEM, SYNC_TARGET_JOPLIN_SERVER } from './engine/engine';
import { EngineVaultPort } from './engine/vaultPort';
import { VaultService } from './vault/vault';
import { navGroups } from './services/assets';
import { scanTodoRows, toggleTodoRow } from './services/ai';
import { cardOpen, cardClose, cardGetLayout, cardSetLayout, cardDragStart, cardDragMove, cardDragEnd, cardExpandToggle, cardSetLocked, getOpenCard, setDockReplaceTaskbar } from './services/cards';
import { isTaskbarVisible, restoreTaskbar, setTaskbarHidden } from './services/taskbar';
import {
  snipStart,
  snipBackground,
  snipFinish,
  snipCancel,
  withSnipDialog,
  pinImage,
  pinResize,
  pinSetOpacity,
  pinClose,
  pinLast,
  scrollStart,
  scrollBegin,
  scrollReady,
  scrollFinish,
  scrollStop,
  scrollSetAuto,
  scrollResume,
  scrollPause,
  snipRemember,
  type ScrollRect,
} from './services/capture';
import { loadAppSettings, saveAppSettings, themeBackgroundColor, type AppSettings } from './services/appSettings';
import { setPendingMigration, initDataRoot, type DataLayout } from './services/dataRoot';
import {
  initVaultStore,
  vaultDelete,
  vaultDeleteGroup,
  vaultClearLegacyFileGroups,
  hasLegacyFileGroups,
  vaultLegacyFileGroups,
  vaultGroupCreate,
  vaultGroups,
  vaultImportSourceDir,
  vaultList,
  vaultLock,
  vaultMailSettings,
  vaultRead,
  vaultSessionPass,
  vaultSessionGen,
  vaultRecover,
  vaultRecoveryCode,
  vaultRenameGroup,
  vaultResendRecovery,
  vaultSetMail,
  vaultSetPasscode,
  vaultSetPlain,
  vaultRestoreEncrypted,
  vaultHelloCanEnable,
  vaultHelloEnable,
  vaultHelloDisable,
  vaultHelloEnabled,
  vaultHelloUnlock,
  vaultIsPlain,
  vaultSetup,
  vaultStatus,
  vaultUnlock,
  vaultWrite,
  vaultPurgeOrphans,
  type SecretBox,
  type VaultMailSettings,
} from './services/vaultStore';
import { sendMail } from './services/mailer';
import {
  listFileVault,
  listVaultGroups,
  encryptFile,
  encryptAllPlain,
  reencryptAllFiles,
  importVaultFiles,
  assertVaultRel,
  assertGroupName,
  moveVaultFile,
  createVaultGroup,
  renameVaultGroup,
  deleteVaultGroup,
  deleteVaultFile,
  migrateLegacyFileGroups,
  writeVaultFile,
  renameVaultFile,
  importTextFile,
  createPreviewCache,
  readWithCache,
  SEARCH_HEAD_CHARS,
  type PreviewCache,
} from './services/fileVault';
import { assetsDirOf, assetsLinkOf } from './vault/assets';
import { McpService, type McpTokenStore } from './services/mcpService';
import { getUpdaterStatus, checkForUpdates as checkForUpdatesNow, installUpdate } from './services/updater';
import type { SyncStatus, CardKind, CardRect, DockPosition } from '../shared/types';

export interface IpcContext {
  vault: VaultService | null;
  mainWindow: BrowserWindow | null;
  /** 兼容字段 = 数据目录根（新代码请用 paths 专用子目录） */
  dataDir: string;
  paths: DataLayout;
  broadcast: (channel: string, payload: unknown) => void;
}

type Handler = (ctx: IpcContext, args: Record<string, unknown>) => Promise<unknown> | unknown;

const handlers: Record<string, Handler> = {};

function cmd(name: string, fn: Handler): void {
  handlers[name] = fn;
}

// ============ 应用 ============
cmd('app_info', (ctx) => ({
  version: app.getVersion(),
  platform: process.platform,
  dataDir: ctx.paths.mdRoot,
}));

// ============ 自动更新（electron-updater → GitHub Releases）============
cmd('updater_status', () => getUpdaterStatus());
cmd('updater_check', () => checkForUpdatesNow());
cmd('updater_install', () => installUpdate());

cmd('window_minimize', (ctx) => ctx.mainWindow?.minimize());
cmd('window_toggle_max', (ctx) => {
  const w = ctx.mainWindow;
  if (!w) return;
  if (w.isMaximized()) w.unmaximize();
  else w.maximize();
});

// ============ Vault（M1 写路径铁律入口）============
cmd('vault_status', (ctx) => ctx.vault?.status() ?? { initialized: false, root: '', noteCount: 0, folderCount: 0, resourceCount: 0 });

cmd('vault_init', async (ctx, args) => {
  const root = String(args.root); // 数据目录（用户选择）
  const vaultDir = path.join(root, '全部笔记'); // v4.2：vault root = 数据目录/全部笔记（新建笔记本都收在这里）
  const vault = ctx.vault ?? new VaultService(new EngineVaultPort(), {
    onStatus: (s) => ctx.broadcast('vault:changed', s),
  });
  await engine.initialize(ctx.paths.dbDir);
  await vault.initialize(vaultDir, path.join(ctx.paths.indexDir, 'vault-index'));
  let restartHint: string | undefined;
  if (path.resolve(root) !== path.resolve(ctx.paths.mdRoot)) {
    // 首启改选数据目录：笔记已在所选目录/全部笔记；写指针 + pendingFrom，重启时搬迁程序数据并删默认目录
    setPendingMigration(app.getPath('userData'), root, ctx.paths.mdRoot);
    restartHint = '程序数据将在下次启动时完成迁移，建议尽快重启应用';
  } else {
    initDataRoot(app.getPath('userData'), root, false);
  }
  ctx.vault = vault;
  ai.bindVault(vault);
  return { ...vault.status(), restartHint };
});

cmd('vault_choose_dir', async (ctx) => {
  const r = await dialog.showOpenDialog(ctx.mainWindow!, { properties: ['openDirectory', 'createDirectory'], title: '选择数据目录（笔记与全部功能数据）' });
  return r.canceled ? null : r.filePaths[0];
});

// ============ 目录树 / 笔记（M3，读 fs 明文形态）============
interface DirEntry {
  name: string;
  relPath: string;
  kind: 'folder' | 'note' | 'file';
  mtime?: number;
  size?: number;
}

cmd('vault_list', (ctx, args) => {
  const rel = String(args.relPath ?? '');
  if (!ctx.vault || !ctx.vault.root) return { entries: [] as DirEntry[] };
  const abs = path.join(ctx.vault.root, ...rel.split('/').filter(Boolean));
  if (!fs.existsSync(abs)) return { entries: [] as DirEntry[] };
  const entries: DirEntry[] = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (ctx.vault.ignore(childRel, e.isDirectory())) continue;
    if (e.isDirectory()) {
      entries.push({ name: e.name, relPath: childRel, kind: 'folder' });
    } else if (e.name.toLowerCase().endsWith('.md')) {
      const st = fs.statSync(path.join(abs, e.name));
      entries.push({ name: e.name.slice(0, -3), relPath: childRel, kind: 'note', mtime: st.mtimeMs, size: st.size });
    } else {
      const st = fs.statSync(path.join(abs, e.name));
      entries.push({ name: e.name, relPath: childRel, kind: 'file', mtime: st.mtimeMs, size: st.size });
    }
  }
  entries.sort((a, b) => (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1) || a.name.localeCompare(b.name, 'zh'));
  return { entries };
});

cmd('note_read', (ctx, args) => {
  const rel = String(args.relPath);
  return ctx.vault!.readNoteBody(rel);
});

cmd('note_create', async (ctx, args) => {
  const parent = String(args.parent ?? '');
  const title = String(args.title);
  const r = await ctx.vault!.createNoteUI(parent, title, String(args.body ?? ''));
  return r;
});

cmd('note_save', async (ctx, args) => {
  await ctx.vault!.updateNoteBodyUI(String(args.relPath), String(args.body));
  return { ok: true };
});

cmd('note_rename', async (ctx, args) => {
  const r = await ctx.vault!.renameNoteUI(String(args.relPath), String(args.title));
  return r;
});

cmd('note_delete', async (ctx, args) => {
  await ctx.vault!.deleteNoteUI(String(args.relPath));
  return { ok: true };
});

cmd('folder_create', async (ctx, args) => {
  const rel = await ctx.vault!.createFolderUI(String(args.parent ?? ''), String(args.title));
  return { relPath: rel };
});

cmd('folder_rename', async (ctx, args) => {
  const rel = await ctx.vault!.renameFolderUI(String(args.relPath), String(args.title));
  return { relPath: rel };
});

cmd('folder_delete', async (ctx, args) => {
  await ctx.vault!.deleteFolderUI(String(args.relPath));
  return { ok: true };
});

cmd('file_rename', async (ctx, args) => {
  const rel = await ctx.vault!.renameFileUI(String(args.relPath), String(args.title));
  return { relPath: rel };
});

cmd('vault_move', async (ctx, args) => {
  const rel = await ctx.vault!.moveEntryUI(String(args.relPath), String(args.newParent));
  return { relPath: rel };
});

// ============ 卡片系统（M4）============
// 导入外部文件 / 文件夹到笔记本的某个目录：目标里已有同名条目时不覆盖（直接覆盖会把同名的笔记冲掉），自动改成 -2 / -3
cmd('import_external', async (ctx, args) => {
  const paths = (args.paths as string[]) ?? [];
  const imported = await ctx.vault!.importExternalUI(paths, String(args.target ?? ''));
  return { ok: true, imported };
});
// 在主窗口里执行一次「粘贴」编辑命令（目录树右键「粘贴文件到这里」）：真正的 paste 事件照常派发给页面，
// 由页面的粘贴处理决定落到哪个目录 —— 剪贴板里没有文件时什么也不会发生
cmd('main_paste', (ctx) => {
  if (!ctx.mainWindow || ctx.mainWindow.isDestroyed()) throw new Error('主窗口不可用');
  ctx.mainWindow.webContents.paste();
  return { ok: true };
});

cmd('file_delete', async (ctx, args) => {
  const rel = String(args.relPath);
  const abs = path.join(ctx.vault!.root, ...rel.split('/'));
  if (fs.statSync(abs).isDirectory()) {
    await ctx.vault!.removeDirSettled(rel); // 让监听器放手并确认目录真的消失（Windows 待删除状态）
  } else {
    const { removeFileAbs } = await import('./vault/files');
    removeFileAbs(abs);
  }
  await ctx.vault!.reconcileNow();
  return { ok: true };
});

cmd('file_reveal', (ctx, args) => {
  const rel = String(args.relPath);
  shell.showItemInFolder(path.join(ctx.vault!.root, ...rel.split('/')));
  return { ok: true };
});

// 卡片浏览器（M5 fileView）：file-viewer 渲染 Vault 内附件；路径必须先做越界校验（只回 base64，不经 webContents）
cmd('file_read', (ctx, args) => {
  const rel = String(args.relPath);
  const rootAbs = path.resolve(ctx.vault!.root);
  const abs = path.resolve(rootAbs, ...rel.split('/'));
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) throw new Error('路径越出数据目录范围');
  const buf = fs.readFileSync(abs);
  return { base64: buf.toString('base64'), size: buf.length, name: rel.slice(rel.lastIndexOf('/') + 1) };
});

// 图片缓存：同路径同 mtime 直接复用内存 base64，避免「贴图 Vault 未刷新」的时序问题
cmd('file_open_local', async (ctx, args) => {
  const rel = String(args.relPath);
  const rootAbs = path.resolve(ctx.vault!.root);
  const abs = path.resolve(rootAbs, ...rel.split('/'));
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) throw new Error('路径越出数据目录范围');
  const err = await shell.openPath(abs);
  return { ok: !err, error: err || null };
});

// ============ 内联媒体（插图 / 附件 / 网页链接）============
// 文件跟着文档走：上传 / 粘贴 / 拖入的图片和附件一律放进「这篇笔记自己的附件层级」——
// 与笔记同目录的 <笔记名>.assets 文件夹（如 个人笔记本/游记.md → 个人笔记本/游记.assets/），
// 笔记内写 ![照片](游记.assets/照片.png)；这一层随笔记重命名 / 移动 / 删除一起走（vault/assets.ts，与移动端同口径）。
// 保留原文件名，同名时加 -2 / -3 序号，绝不覆盖；落盘后立即对账 → 登记为引擎资源，同步出去两端都能按需下载。
const MEDIA_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', heic: 'image/heic', tif: 'image/tiff', tiff: 'image/tiff',
};
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'ico', 'tif', 'tiff'];

/** 同名文件自动加后缀，绝不覆盖已有文件 */
function uniqueFileName(dirAbs: string, name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let cand = name;
  let i = 2;
  while (fs.existsSync(path.join(dirAbs, cand))) cand = `${stem}-${i++}${ext}`;
  return cand;
}

/** md 链接文本里的方括号转义，避免文件名含 [ ] 时破坏语法 */
function mdLabel(s: string): string {
  return s.replace(/([[\]])/g, '\\$1');
}

cmd('media_insert', async (ctx, args) => {
  if (!ctx.vault || !ctx.vault.root) throw new Error('Vault 未初始化');
  const noteRel = String(args.noteRelPath ?? '');
  // pick: true/'image' = 仅图片选择器；'file' = 任意文件（图片仍按插图处理）；缺省 = 粘贴图片通道
  const pick: 'image' | 'file' | null = args.pick === true || args.pick === 'image' ? 'image' : args.pick === 'file' ? 'file' : null;
  const items: { name: string; b64: string }[] = [];

  if (pick) {
    const imageOnly = pick === 'image';
    const opts = {
      title: imageOnly ? '插入图片' : '插入附件（图片将按插图处理）',
      properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
      filters: imageOnly
        ? [{ name: '图片', extensions: IMAGE_EXTS }]
        : [{ name: '所有文件', extensions: ['*'] }, { name: '图片', extensions: IMAGE_EXTS }],
    };
    const r = ctx.mainWindow ? await dialog.showOpenDialog(ctx.mainWindow, opts) : await dialog.showOpenDialog(opts);
    if (r.canceled) return { snippets: [] };
    for (const fp of r.filePaths) {
      try {
        items.push({ name: path.basename(fp), b64: fs.readFileSync(fp).toString('base64') });
      } catch {
        // 单个文件读不了（被占用/无权限）就跳过，不中断其余文件
      }
    }
  } else {
    // files：按扩展名分流（拖入/粘贴的任意文件）；images：强制按图片处理（纯图片通道）
    const files = (args.files as { name?: string; b64?: string }[] | undefined) ?? [];
    const images = (args.images as { name?: string; b64?: string }[] | undefined) ?? [];
    for (const it of [...files, ...images]) {
      const b64 = typeof it?.b64 === 'string' ? it.b64.replace(/^data:[^;]+;base64,/, '') : '';
      if (!b64) continue;
      items.push({ name: String(it.name ?? `粘贴图片-${Date.now()}.png`), b64 });
    }
  }

  const snippets: string[] = [];
  const byExt = pick === 'file' || Array.isArray(args.files);
  // 目标 = 这篇笔记的附件层级（<笔记名>.assets 文件夹，尚不存在则创建）
  const dirAbs = path.join(ctx.vault.root, ...assetsDirOf(noteRel).split('/'));
  fs.mkdirSync(dirAbs, { recursive: true });
  for (const it of items) {
    const rawName = path.basename(it.name);
    const ext = rawName.slice(rawName.lastIndexOf('.') + 1).toLowerCase();
    const image = byExt ? IMAGE_EXTS.includes(ext) : true;
    const safe = rawName.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 120)
      || (image ? `图片-${Date.now()}.png` : `附件-${Date.now()}`);
    const name = uniqueFileName(dirAbs, safe);
    fs.writeFileSync(path.join(dirAbs, name), Buffer.from(it.b64, 'base64'));
    // 笔记内写 <笔记名>.assets/<文件名> 的相对链接（仅编码空格 / 括号等会破坏 md 语法的字符）
    const link = assetsLinkOf(noteRel, name);
    snippets.push(image ? `![${mdLabel(name)}](${link})` : `[📎 ${mdLabel(name)}](${link})`);
  }
  if (snippets.length > 0) await ctx.vault.reconcileNow();
  return { snippets };
});

// 笔记内媒体读取：以 vault 根为基准解析相对路径（可含 ..，截图/ 位于 vault 上一级），
// 边界放宽到「数据目录」根；越界一律拒绝。只回 base64，不经 webContents。
cmd('media_read', (ctx, args) => {
  if (!ctx.vault || !ctx.vault.root) throw new Error('Vault 未初始化');
  const src = String(args.src ?? '');
  if (!src || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src)) throw new Error('仅支持 Vault 相对路径');
  const vaultRoot = path.resolve(ctx.vault.root);
  const dataRoot = path.resolve(ctx.paths.mdRoot);
  const abs = path.resolve(vaultRoot, ...src.split('/'));
  if (abs !== dataRoot && !abs.startsWith(dataRoot + path.sep)) throw new Error('媒体路径越出数据目录范围');
  const buf = fs.readFileSync(abs);
  const ext = abs.slice(abs.lastIndexOf('.') + 1).toLowerCase();
  return { base64: buf.toString('base64'), mime: MEDIA_MIME[ext] ?? 'application/octet-stream' };
});

// ============ 笔记历史快照（基于 Joplin RevisionService）============
cmd('note_engine_id', (ctx, args) => {
  const rel = String(args.relPath);
  const row = ctx.vault?.index.getMapByPath(rel);
  return { id: row && row.kind === 'note' ? row.id : null };
});
cmd('note_revisions', async (_ctx, args) => {
  const revs = await engine.noteRevisions(String(args.id));
  return { revs };
});
cmd('note_revision_body', async (_ctx, args) => {
  const out = await engine.noteRevisionBody(String(args.id), Number(args.index));
  return out;
});
cmd('note_revision_restore', async (_ctx, args) => {
  await engine.restoreNoteRevision(String(args.id), Number(args.reverseIndex));
  return { ok: true };
});

// ============ 保险库笔记本（E2EE 条目，UI 直读加密态，不经 E2EE 流程）============
cmd('private_folders_get', (ctx) => {
  if (!ctx.vault) return { list: [] };
  const raw = ctx.vault.index.kvGet('private_folders');
  let list: string[] = [];
  try { list = raw ? (JSON.parse(raw) as string[]) : []; } catch { list = []; }
  return { list };
});

cmd('private_folders_set', (ctx, args) => {
  if (!ctx.vault) throw new Error('Vault 未初始化');
  const rel = String(args.relPath);
  const on = !!args.on;
  const raw = ctx.vault.index.kvGet('private_folders');
  let list: string[] = [];
  try { list = raw ? (JSON.parse(raw) as string[]) : []; } catch { list = []; }
  const next = on ? [...new Set([...list, rel])] : list.filter((p) => p !== rel);
  ctx.vault.index.kvSet('private_folders', JSON.stringify(next));
  return { list: next };
});

// ============ 全文搜索（M3）：Vault FTS + 引擎兜底 ============
cmd('search', (ctx, args) => {
  const q = String(args.query ?? '').trim();
  if (!q || !ctx.vault) return { hits: [] };
  const hits = ctx.vault.index.searchNotes(q, 50);
  return { hits: hits.map((h) => ({ ...h, title: h.title.replace(/\.md$/i, '') })) };
});

// ============ 同步（M2）============
let lastSyncStatus: SyncStatus = { state: 'disabled', lastTime: 0, error: null };

cmd('sync_configure', async (ctx, args) => {
  const targetId = Number(args.targetId);
  const config = (args.config ?? {}) as Record<string, string>;
  await engine.configureSync(targetId, config);
  lastSyncStatus = { state: 'idle', lastTime: 0, error: null };
  ctx.broadcast('sync:status', lastSyncStatus);
  return { ok: true };
});

cmd('sync_now', async (ctx) => {
  lastSyncStatus = { ...lastSyncStatus, state: 'syncing' };
  ctx.broadcast('sync:status', lastSyncStatus);
  const r = await engine.syncOnce();
// 自动同步计时器：上行有改动时按 autoSyncSec 排队同步；vault 变更即重置，避免与对账互相踩踏
  if (r.ok && ctx.vault) {
    try {
      await ctx.vault.reconcileNow();
    } catch {
/* 占位：具体同步由引擎 syncOnce 完成 */
    }
  }
  lastSyncStatus = { state: r.ok ? 'succeeded' : 'error', lastTime: Date.now(), error: r.error };
  ctx.broadcast('sync:status', lastSyncStatus);
  return r;
});

cmd('sync_status', () => lastSyncStatus);
cmd('sync_config_get', () => engine.syncConfigView());

cmd('sync_targets', () => ({
  none: SYNC_TARGET_NONE,
  filesystem: SYNC_TARGET_FILESYSTEM,
  joplinServer: SYNC_TARGET_JOPLIN_SERVER,
}));

// ============ 应用设置（主题/自动同步 + 热键开关，v4.1 设置面板直读）============
// 应用设置承载：主题、自动同步间隔、Joplin Server 目标参数等；watcher 与同步定时器读这里，
// NAS 手动同步入口 syncOnce 也在这一组；改动即广播 vault 参数更新，无需重启。

let autoSyncTimer: ReturnType<typeof setInterval> | null = null;
let outgoingTimer: ReturnType<typeof setTimeout> | null = null;

/** 读取应用设置 + 广播同步参数更新；变更写入后引擎与同步定时器按新值执行 */
async function syncAndReconcile(ctx: IpcContext): Promise<void> {
  const r = await engine.syncOnce();
  if (r.ok && ctx.vault) await ctx.vault.reconcileNow();
  lastSyncStatus = { state: r.ok ? 'succeeded' : 'error', lastTime: Date.now(), error: r.error };
  ctx.broadcast('sync:status', lastSyncStatus);
}

/** 粗粒度白名单：settings_get / settings_set 只暴露这些键，其余走引擎默认 */
function scheduleAutoSync(ctx: IpcContext): void {
  const s = loadAppSettings(ctx.paths.configDir);
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
    autoSyncTimer = null;
  }
  if (s.autoSyncSec > 0) {
    autoSyncTimer = setInterval(() => {
      void syncAndReconcile(ctx).catch(() => {});
    }, s.autoSyncSec * 1000);
    autoSyncTimer.unref?.();
  }
}

/** 自动同步：上行 ops>0 时延迟 2s 再触发一次 syncOnce（连到 NAS）*/
export function triggerOutgoingSync(getCtx: () => IpcContext): void {
  const s = loadAppSettings(getCtx().paths.configDir);
  if (!s.autoSyncOnOutgoing) return;
  if (outgoingTimer) clearTimeout(outgoingTimer);
  outgoingTimer = setTimeout(() => {
    outgoingTimer = null;
    void syncAndReconcile(getCtx()).catch(() => {});
  }, 2000);
  outgoingTimer.unref?.();
}

cmd('settings_get', (ctx) => loadAppSettings(ctx.paths.configDir));

cmd('settings_set', async (ctx, args) => {
  const before = loadAppSettings(ctx.paths.configDir);
  const patch = (args.patch ?? {}) as Partial<AppSettings>;
  const next = saveAppSettings(ctx.paths.configDir, patch);
  if (patch.theme !== undefined && patch.theme !== before.theme) {
// 应用级原生外观：主题（nativeTheme）+ 窗口背景色 + 标题栏语言等跟随设置
    nativeTheme.themeSource = next.theme;
    ctx.mainWindow?.setBackgroundColor(themeBackgroundColor(next.theme));
    ctx.broadcast('theme:changed', { theme: next.theme });
  }
  scheduleAutoSync(ctx);
  // MCP 的开关 / 端口 / 只读改了就立即对齐服务状态（设置面板经 settings_set 保存时也会走到这里）
  if (patch.mcpEnabled !== undefined || patch.mcpPort !== undefined || patch.mcpReadOnly !== undefined) {
    await mcpService.apply();
  }
  return next;
});

cmd('vault_migrate', async (ctx, args) => {
  const target = String(args.root); // 新数据目录（用户选择）
  if (!ctx.vault) throw new Error('数据目录服务未就绪');
  const newVaultDir = path.join(target, '全部笔记'); // v4.2：vault root = 数据目录/全部笔记
  fs.mkdirSync(newVaultDir, { recursive: true });
  const r = await ctx.vault.migrateTo(newVaultDir);
  // 数据目录迁移：迁笔记（复制即备份）+ 程序数据随迁（pendingFrom = 旧数据目录根，重启时搬走程序数据，旧目录保留为备份）
  setPendingMigration(app.getPath('userData'), target, ctx.paths.mdRoot);
  return { ...r, noteCount: ctx.vault.status().noteCount, restartHint: '程序数据将在下次启动时完成迁移，建议尽快重启应用' };
});

// ============ 保险库 / 凭据（vaultStore：主口令派生密钥加密落盘；找回码经邮箱送达）============
// 解锁状态由 vaultStore 在主进程内强制校验：未解锁时 list/read/write 直接报错，不依赖界面遮挡。
// 邮箱的 SMTP 密码用 safeStorage（系统密钥环）加密保管，只为免输；失效时重新输入即可，不影响数据。
const safeBox: SecretBox = {
  encrypt: (s) => safeStorage.encryptString(s),
  decrypt: (b) => {
    try {
      return safeStorage.decryptString(b);
    } catch {
      return null;
    }
  },
};
let vaultDirInited = '';
// 文件预览缓存：凭据面板的卡片摘要 / 内容搜索 / 详情都要明文。以前每打开一次面板、每改一个文件就把全部文件
// 各解一遍（每个文件一次同步 PBKDF2，主进程整段被占住，所有窗口一起卡），而且全文都发到渲染进程里。
// 现在明文只留在主进程内存：同一解锁会话内每个文件只解一次，渲染进程只拿卡片摘要和搜索结果，
// 打开详情时才取单个文件的全文。会话代号一变（上锁 / 会话到期 / 重新解锁）缓存立即作废。
let filePreviews: PreviewCache | null = null;
let filePreviewsDir = '';
let filePreviewsGen = -1;
function previewCache(ctx: IpcContext): PreviewCache {
  if (!filePreviews || filePreviewsDir !== ctx.paths.keysDir) {
    filePreviews = createPreviewCache(ctx.paths.keysDir);
    filePreviewsDir = ctx.paths.keysDir;
    filePreviewsGen = -1;
  }
  const gen = vaultSessionGen();
  if (filePreviewsGen !== gen) {
    filePreviews.clear();
    filePreviewsGen = gen;
  }
  return filePreviews;
}
/** 加密文件在「拿不到主口令」时的准确原因（自动上锁后 / 找回码会话），面板与读取命令共用 */
function noPassReason(): string {
  return vaultStatus().unlocked ? '需要主口令才能解密（经找回码进入的会话没有口令），请用主口令重新解锁' : '保险库已锁定，请先输入主口令';
}
function ensureVault(ctx: IpcContext): void {
  const keysDir = ctx.paths.keysDir;
  if (vaultDirInited !== keysDir) {
    initVaultStore(keysDir, safeStorage.isEncryptionAvailable() ? safeBox : null);
    vaultDirInited = keysDir;
  }
}
/** 界面传来的 SMTP 设置 → 严格校验后的配置（不合法返回 null） */
function asMail(m: unknown): VaultMailSettings | null {
  if (!m || typeof m !== 'object') return null;
  const o = m as Record<string, unknown>;
  const security = o.security === 'ssl' || o.security === 'starttls' || o.security === 'plain' ? o.security : 'ssl';
  const port = Number(o.port);
  const host = String(o.host ?? '').trim();
  const user = String(o.user ?? '').trim();
  if (!host || !Number.isFinite(port) || port <= 0 || !user) return null;
  const from = String(o.from ?? '').trim();
  return { host, port: Math.round(port), security, user, ...(from ? { from } : {}) };
}
const optStr = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v));

/** 用主口令解锁 / 首次建库之后：保险库里的文件一律按主口令加密 —— 把明文 md 全部加密并删除明文（逐个解密校验后才删，失败的保持原样）。
 *  经找回码进入的会话没有主口令，这里不动任何文件；不加密模式（v4.5）本来就是明文，也不动。 */
function autoEncryptVaultFiles(keysDir: string): { encryptedFiles: number; encryptFailed: number } {
  if (vaultIsPlain() || !vaultSessionPass()) return { encryptedFiles: 0, encryptFailed: 0 };
  const r = encryptAllPlain(keysDir, vaultSessionPass()!, { keepPlain: false });
  return { encryptedFiles: r.encrypted, encryptFailed: r.failed.length };
}
cmd('lockbox_status', (ctx) => {
  ensureVault(ctx);
  return vaultStatus();
});
cmd('lockbox_setup', async (ctx, args) => {
  ensureVault(ctx);
  const r = await vaultSetup({
    passcode: String(args.passcode ?? ''),
    email: String(args.email ?? ''),
    mail: asMail(args.mail),
    mailPassword: args.mailPassword ? String(args.mailPassword) : null,
    plain: args.plain === true, // 不加密模式：不要口令 / 邮箱，文件明文落盘
  });
  return r.ok ? { ...r, ...autoEncryptVaultFiles(ctx.paths.keysDir) } : r;
});
// 切换存储方式：不加密 ⇄ 加密（改回加密要重新给主口令 / 找回邮箱 / 发信邮箱，等同首次设置）
cmd('lockbox_set_plain', async (ctx, args) => {
  ensureVault(ctx);
  return vaultSetPlain(args.on === true, {
    passcode: String(args.passcode ?? ''),
    email: String(args.email ?? ''),
    mail: asMail(args.mail),
    mailPassword: args.mailPassword ? String(args.mailPassword) : null,
  }, ctx.paths.keysDir);
});
// 不加密 → 加密（保留原设置）：原主口令解回原数据密钥后重新加密明文条目 / 分组，原找回邮箱与找回码不变
cmd('lockbox_restore_encrypted', async (ctx, args) => {
  ensureVault(ctx);
  return vaultRestoreEncrypted(String(args.passcode ?? ''));
});
cmd('lockbox_unlock', async (ctx, args) => {
  ensureVault(ctx);
  const r = await vaultUnlock(String(args.passcode ?? ''));
  return r.ok ? { ...r, ...autoEncryptVaultFiles(ctx.paths.keysDir) } : r;
});
// —— Windows Hello（指纹 / 人脸 / PIN）本机快捷解锁（仅 PC 端） ——
// 系统验证由主进程唤起 bin/win/minddock-hello-verify.exe（WinRT UserConsentVerifier：弹 Windows Hello 对话框）。
// 只有拿到 RESULT=Verified 才会解封本机 safeStorage 里封存的主口令；渲染层过不了系统验证就解锁不了。
/** 验证助手 exe 路径：打包后在 resources/ 下；源码运行（MINDDOCK_LAUNCH=release 等）在 app/bin/win 下 */
function helloHelperPath(): string {
  const name = 'minddock-hello-verify.exe';
  return app.isPackaged ? path.join(process.resourcesPath, name) : path.join(app.getAppPath(), 'bin', 'win', name);
}
interface HelloHelperRun { out: string; code: number | null; spawnError?: string; timedOut?: boolean }
function runHelloHelper(args: string[], timeoutMs: number): Promise<HelloHelperRun> {
  return new Promise((resolve) => {
    const exe = helloHelperPath();
    if (!fs.existsSync(exe)) {
      resolve({ out: '', code: null, spawnError: '缺少 Windows Hello 验证组件（minddock-hello-verify.exe）' });
      return;
    }
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ out: '', code: null, spawnError: '启动 Windows Hello 验证失败：' + (e as Error).message });
      return;
    }
    let out = '';
    let done = false;
    const finish = (r: HelloHelperRun): void => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } finish({ out, code: null, timedOut: true }); }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.on('error', (e: Error) => finish({ out, code: null, spawnError: '启动 Windows Hello 验证失败：' + e.message }));
    child.on('close', (code) => finish({ out, code }));
  });
}
function helloValue(out: string, key: string): string | undefined {
  const m = new RegExp('^' + key + '=(.+)$', 'm').exec(out);
  return m ? m[1]!.trim() : undefined;
}
function helloFailureText(out: string, r: HelloHelperRun): string {
  const err = helloValue(out, 'ERROR');
  if (err) return 'Windows Hello 验证失败：' + err;
  if (r.spawnError) return r.spawnError;
  if (r.timedOut) return 'Windows Hello 验证超时';
  const res = helloValue(out, 'RESULT');
  switch (res) {
    case 'Canceled': return '已取消 Windows Hello 验证';
    case 'DeviceNotPresent': return '这台电脑没有可用的 Windows Hello 验证设备';
    case 'NotConfiguredForUser': return '当前 Windows 账户还没有设置 Windows Hello（指纹 / 人脸 / PIN）';
    case 'DisabledByPolicy': return 'Windows Hello 被系统策略禁用';
    case 'DeviceBusy': return 'Windows Hello 设备正忙，请稍后再试';
    case 'RetriesExhausted': return 'Windows Hello 验证重试次数过多，请稍后再试或改用主口令';
    default: return 'Windows Hello 验证未通过';
  }
}
/** 弹一次 Windows Hello 验证（指纹 / 人脸 / PIN）；只有 Verified 才算通过 */
async function helloVerify(reason: string): Promise<{ ok: boolean; error?: string }> {
  const r = await runHelloHelper([reason], 150000);
  const res = helloValue(r.out, 'RESULT');
  if (res === 'Verified' && r.code === 0) return { ok: true };
  return { ok: false, error: helloFailureText(r.out, r) };
}
cmd('lockbox_hello_available', async () => {
  const r = await runHelloHelper(['--check'], 15000);
  return { available: helloValue(r.out, 'AVAIL') === 'Available' };
});
cmd('lockbox_hello_enable', async (ctx) => {
  ensureVault(ctx);
  const can = vaultHelloCanEnable();
  if (!can.ok) return can;
  const v = await helloVerify('开启 MindDock 指纹解锁');
  if (!v.ok) return v;
  return vaultHelloEnable();
});
cmd('lockbox_hello_disable', (ctx) => {
  ensureVault(ctx);
  return vaultHelloDisable();
});
cmd('lockbox_hello_unlock', async (ctx) => {
  ensureVault(ctx);
  if (!vaultHelloEnabled()) return { ok: false, error: '尚未开启指纹解锁' };
  const v = await helloVerify('解锁 MindDock 保险库');
  if (!v.ok) return v;
  const r = await vaultHelloUnlock();
  return r.ok ? { ...r, ...autoEncryptVaultFiles(ctx.paths.keysDir) } : r;
});
cmd('lockbox_recover', async (ctx, args) => {
  ensureVault(ctx);
  return vaultRecover(String(args.code ?? ''));
});
cmd('lockbox_lock', (ctx) => {
  ensureVault(ctx);
  vaultLock();
  return { ok: true };
});
cmd('lockbox_set_passcode', async (ctx, args) => {
  ensureVault(ctx);
  const oldPass = vaultSessionPass(); // 改口令前先留一份：文件保险库是按主口令加密的，要跟着换
  const r = await vaultSetPasscode(String(args.passcode ?? ''));
  if (!r.ok) return r;
  // 旧口令能解开的加密文件全部换成新口令（解密校验后原子替换）；经找回码进来、没有旧口令时文件保持原样
  const newPass = vaultSessionPass();
  const f = oldPass && newPass ? reencryptAllFiles(ctx.paths.keysDir, oldPass, newPass) : { count: 0, failed: [] };
  return { ...r, reencrypted: f.count, reencryptFailed: f.failed.length };
});
cmd('lockbox_recovery_code', () => ({ code: vaultRecoveryCode() }));
cmd('lockbox_mail_get', () => vaultMailSettings());
cmd('lockbox_mail_set', async (_ctx, args) => {
  const patch: Parameters<typeof vaultSetMail>[0] = {};
  if (args.email !== undefined) patch.email = String(args.email);
  if (args.mail !== undefined) {
    const m = asMail(args.mail);
    if (!m) return { ok: false, error: 'SMTP 服务器 / 端口 / 账号未填写完整' };
    patch.mail = m;
  }
  // 只在填了新密码时更新（留空 = 保持已保存的那份）
  if (args.mailPassword) patch.mailPassword = String(args.mailPassword);
  return vaultSetMail(patch);
});
cmd('lockbox_resend_recovery', async (_ctx, args) => vaultResendRecovery(args.mailPassword ? String(args.mailPassword) : undefined));
cmd('lockbox_list', (ctx) => {
  ensureVault(ctx);
  return vaultList();
});
cmd('lockbox_read', (ctx, args) => {
  ensureVault(ctx);
  return vaultRead(String(args.id));
});
cmd('lockbox_write', (ctx, args) => {
  ensureVault(ctx);
  return vaultWrite(args.entry as Parameters<typeof vaultWrite>[0]);
});
cmd('lockbox_delete', (ctx, args) => {
  ensureVault(ctx);
  return vaultDelete(String(args.id));
});
// 分组改名：登记名单 + 磁盘上的分组文件夹一起改（文件夹里的文件跟着走）
cmd('lockbox_group_rename', (ctx, args) => {
  ensureVault(ctx);
  const from = String(args.from ?? '');
  const to = String(args.to ?? '');
  const r = vaultRenameGroup(from, to);
  try {
    renameVaultGroup(ctx.paths.keysDir, from, to);
  } catch (e) {
    // 名单已改但文件夹改名失败（如目标已存在）：把名单改回去，别让两处分叉
    try {
      vaultRenameGroup(to, from);
    } catch {
      /* 回滚失败只能留给用户手动处理 */
    }
    throw e;
  }
  return r;
});
cmd('lockbox_group_delete', (ctx, args) => {
  ensureVault(ctx);
  return vaultDeleteGroup(String(args.group));
});
// 分组名单 = 旧版凭据条目的登记名单 ∪ 磁盘上的分组文件夹（含空文件夹）
cmd('lockbox_groups', (ctx) => {
  ensureVault(ctx);
  const names = new Set<string>(vaultGroups());
  for (const g of listVaultGroups(ctx.paths.keysDir)) names.add(g);
  return [...names].sort((a, b) => (a === '未分组' ? 1 : 0) - (b === '未分组' ? 1 : 0) || a.localeCompare(b, 'zh-Hans-CN'));
});
// 新建分组：登记名单 + 建一个空的分组文件夹
cmd('lockbox_group_create', (ctx, args) => {
  ensureVault(ctx);
  const name = assertGroupName(String(args.name ?? ''));
  const r = vaultGroupCreate(name);
  const f = createVaultGroup(ctx.paths.keysDir, name);
  return { name, created: r.created || f.created };
});
// 文件对话框前置：先把主窗口带离最小化/置前台；对话框【不挂父窗口】——
// 本应用主窗口是无边框（frameless）窗口，Electron 在 frameless 父窗口上弹模态文件框会立即返回“取消”（表现为点了没反应）
async function pickFileDialog(ctx: IpcContext, opts: Electron.OpenDialogOptions) {
  try {
    if (ctx.mainWindow) {
      if (ctx.mainWindow.isMinimized()) ctx.mainWindow.restore();
      ctx.mainWindow.show();
      ctx.mainWindow.focus();
    }
  } catch {
    /* 带不上前台也无妨 */
  }
  return dialog.showOpenDialog(opts);
}
// ============ 文件保险库：保险库\凭据\<分组>\<name>.md.enc（一个分组一个子文件夹，按主口令加密，openssl 兼容） ============
/** 旧版「文件→分组」映射（file-groups.enc）一次性迁移成分组文件夹：把映射里的文件物理移进对应文件夹，然后删掉映射。
 *  幂等：没映射文件直接返回；未解锁时拿不到密钥，留到下次解锁后再迁。 */
function migrateLegacyGroups(ctx: IpcContext): void {
  if (!hasLegacyFileGroups()) return;
  let map: Record<string, string>;
  try {
    map = vaultLegacyFileGroups();
  } catch {
    return; // 未解锁
  }
  const r = migrateLegacyFileGroups(ctx.paths.keysDir, map);
  if (r.failed.length === 0) vaultClearLegacyFileGroups();
}
cmd('lockbox_files', (ctx) => {
  ensureVault(ctx);
  migrateLegacyGroups(ctx);
  // 未分组（直接放在 凭据/ 下）在界面上一律显示为「未分组」
  return listFileVault(ctx.paths.keysDir).map((it) => ({ ...it, group: it.group || '未分组' }));
});
// 把文件移到分组（group 为空 / 「未分组」= 回到未分组）：只是换目录，密文与路径无关
cmd('lockbox_file_set_group', (ctx, args) => {
  ensureVault(ctx);
  if (!vaultStatus().unlocked) throw new Error('保险库已锁定，请先输入主口令');
  const g = String(args?.group ?? '');
  return moveVaultFile(ctx.paths.keysDir, String(args?.file ?? ''), !g || g === '未分组' ? '' : assertGroupName(g));
});
// 删除文件分组：组内文件回到「未分组」，删掉空文件夹，登记名单移除该名（文件一个都不删）
cmd('lockbox_file_group_delete', (ctx, args) => {
  ensureVault(ctx);
  if (!vaultStatus().unlocked) throw new Error('保险库已锁定，请先输入主口令');
  const name = assertGroupName(String(args?.name ?? ''));
  const r = deleteVaultGroup(ctx.paths.keysDir, name);
  try {
    vaultDeleteGroup(name); // 只是从登记名单里去掉（旧版条目若恰好同名也会被删，条目视图已下线，无影响）
  } catch {
    /* 名单里没有就算了 */
  }
  return { cleared: r.moved };
});
cmd('lockbox_file_read', (ctx, args) => {
  ensureVault(ctx);
  const file = assertVaultRel(String(args?.file ?? ''));
  const pass = vaultSessionPass();
  // 自动上锁后 / 找回码会话都拿不到主口令：给准确的原因，别让用户以为文件坏了
  if (/\.enc$/i.test(file) && !pass) throw new Error(noPassReason());
  return { text: readWithCache(ctx.paths.keysDir, previewCache(ctx), file, pass) };
});
// 卡片摘要：全部文件各取开头一段（每文件每会话只解密一次，结果留在主进程内存；每解几个文件让出一次事件循环，
// 主进程不会被整段占住）。拿不到主口令的加密文件把原因放进 errors，不影响其余文件。
const PREVIEW_HEAD_CHARS = 600;
cmd('lockbox_file_previews', async (ctx) => {
  ensureVault(ctx);
  const pass = vaultSessionPass();
  const cache = previewCache(ctx);
  const list = listFileVault(ctx.paths.keysDir).map((it) => it.file);
  cache.prune(list);
  const heads: Record<string, string> = {};
  const errors: Record<string, string> = {};
  let decrypted = 0;
  for (let i = 0; i < list.length; i++) {
    const file = list[i];
    try {
      if (/\.enc$/i.test(file) && !pass) throw new Error(noPassReason());
      if (cache.get(file) === undefined) decrypted++;
      heads[file] = readWithCache(ctx.paths.keysDir, cache, file, pass).slice(0, PREVIEW_HEAD_CHARS);
    } catch (e) {
      errors[file] = (e as Error).message || String(e);
    }
    if (decrypted > 0 && i % 4 === 3) await new Promise<void>((r) => setImmediate(r));
  }
  return { heads, errors };
});
// 内容搜索：在主进程里按缓存的明文查（文件名 / 分组由界面自己过滤），只回命中的文件路径 —— 全文不出主进程
cmd('lockbox_file_search', (ctx, args) => {
  ensureVault(ctx);
  const q = String(args?.q ?? '').trim().toLowerCase();
  if (!q) return { files: [] as string[] };
  const pass = vaultSessionPass();
  const cache = previewCache(ctx);
  const files: string[] = [];
  for (const it of listFileVault(ctx.paths.keysDir)) {
    try {
      const text = readWithCache(ctx.paths.keysDir, cache, it.file, pass);
      if (cache.hay(it.file, text).includes(q)) files.push(it.file);
    } catch {
      /* 解不开的文件（没有主口令）不参与内容搜索 */
    }
  }
  return { files };
});
cmd('lockbox_file_encrypt', (ctx, args) => {
  ensureVault(ctx);
  if (vaultIsPlain()) throw new Error('当前是不加密模式：文件本来就是明文。要改回加密请在「邮箱、找回码与主口令」里切换存储方式');
  const pass = vaultSessionPass();
  if (!pass) throw new Error('需要主口令（经找回码进入的会话不能加密文件），请用主口令重新解锁');
  const file = assertVaultRel(String(args?.file ?? ''));
  if (!/\.md$/i.test(file)) throw new Error('只能加密 .md 明文文件');
  const out = encryptFile(ctx.paths.keysDir, file, pass, args?.keepPlain !== false);
  return { ok: true, file: out };
});
// 全部明文按主口令加密并删除明文：每个文件解密校验通过才删，校验不过的明文原样保留（文件名放进 failed）
cmd('lockbox_file_encrypt_all', (ctx) => {
  ensureVault(ctx);
  if (vaultIsPlain()) throw new Error('当前是不加密模式：文件本来就是明文。要改回加密请切换存储方式');
  const pass = vaultSessionPass();
  if (!pass) throw new Error('需要主口令（经找回码进入的会话不能加密文件），请用主口令重新解锁');
  const r = encryptAllPlain(ctx.paths.keysDir, pass, { keepPlain: false });
  return { ok: true, count: r.encrypted, removed: r.removed, failed: r.failed.map((x) => x.file) };
});
/** 导入到保险库的公共逻辑：group 可为空（未分组）。不加密模式存明文，不需要主口令 */
function importIntoVault(ctx: IpcContext, paths: string[], group: string) {
  const pass = vaultSessionPass();
  const plain = vaultIsPlain();
  if (!plain && !pass) throw new Error('需要主口令（经找回码进入的会话不能加密文件），请用主口令重新解锁');
  const g = !group || group === '未分组' ? '' : assertGroupName(group);
  return { ok: true, canceled: false, ...importVaultFiles(ctx.paths.keysDir, paths, pass, g, plain) };
}
// 导入文件到保险库：系统对话框多选 → .md / .txt 当文本入库（加密模式按主口令加密，不加密模式存明文），.md.enc 原样入库；原文件不动，重名自动改名
cmd('lockbox_file_import', async (ctx, args) => {
  ensureVault(ctx);
  if (!vaultSessionPass() && !vaultIsPlain()) throw new Error('需要主口令（经找回码进入的会话不能加密文件），请用主口令重新解锁');
  const r = await pickFileDialog(ctx, {
    title: vaultIsPlain() ? '选择要放进保险库的文件（导入后明文保存，原文件不动）' : '选择要放进保险库的文件（导入后按主口令加密保存，原文件不动）',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '文本文件 / 已加密文件（.md / .txt / .md.enc）', extensions: ['md', 'txt', 'enc'] }],
  });
  if (r.canceled || r.filePaths.length === 0) return { ok: true, canceled: true, imported: [], failed: [] };
  return importIntoVault(ctx, r.filePaths, String(args?.group ?? ''));
});
// 按已知路径导入（笔记本树里把文件拖 / 粘贴到保险库时用）：不弹对话框；只收 .md / .txt / .md.enc，其余计 failed
cmd('lockbox_file_import_paths', (ctx, args) => {
  ensureVault(ctx);
  const paths = Array.isArray(args?.paths) ? args.paths.map((x) => String(x)) : [];
  if (paths.length === 0) return { ok: true, canceled: false, imported: [], failed: [] };
  return importIntoVault(ctx, paths, String(args?.group ?? ''));
});
// 清除解不开的旧凭据记录（保险库重新初始化之前写入的）：只删确认解不开的条目文件，可读条目与文件卡片不动
cmd('lockbox_purge_orphans', (ctx) => {
  ensureVault(ctx);
  return vaultPurgeOrphans();
});
cmd('lockbox_file_delete', (ctx, args) => {
  ensureVault(ctx);
  if (!vaultStatus().unlocked) throw new Error('保险库已锁定，请先输入主口令'); // 锁定态只看得到文件名，不给删
  deleteVaultFile(ctx.paths.keysDir, String(args?.file ?? ''));
  return { ok: true };
});
// —— 在笔记本里直接查看 / 编辑凭据文档（不用打开凭据面板）：内容只在主进程里按主口令加密后落盘，明文不落盘 ——
// 保存 / 新建内容：writeEncrypted 先写临时文件并解密校验，一致才顶替旧文件；同名明文 .md 一并清掉。
// 不加密模式（v4.5）：直接写明文 .md，不需要主口令
cmd('lockbox_file_write', (ctx, args) => {
  ensureVault(ctx);
  const pass = vaultSessionPass();
  const plain = vaultIsPlain();
  if (!plain && !pass) throw new Error(noPassReason());
  const file = writeVaultFile(ctx.paths.keysDir, String(args?.file ?? ''), String(args?.text ?? ''), pass ?? '', plain);
  return { ok: true, file };
});
// 新建一份凭据文档到某个分组（group 为空 / 「未分组」= 不分组）；重名自动加 -2。返回相对路径
cmd('lockbox_file_create', (ctx, args) => {
  ensureVault(ctx);
  const pass = vaultSessionPass();
  const plain = vaultIsPlain();
  if (!plain && !pass) throw new Error(noPassReason());
  const g = String(args?.group ?? '');
  const file = importTextFile(ctx.paths.keysDir, String(args?.name ?? '新建凭据'), String(args?.text ?? ''), pass ?? '', !g || g === '未分组' ? '' : assertGroupName(g), plain);
  return { ok: true, file };
});
// 凭据文档改名（同一个分组内，密文不动）；目标重名报错，不覆盖
cmd('lockbox_file_rename', (ctx, args) => {
  ensureVault(ctx);
  if (!vaultStatus().unlocked) throw new Error('保险库已锁定，请先输入主口令');
  const file = renameVaultFile(ctx.paths.keysDir, String(args?.file ?? ''), String(args?.name ?? ''));
  return { ok: true, file };
});
// 选择一个文本文件读入（SSH 私钥等）：路径经系统对话框由用户挑选，只读文本、有大小上限，不写盘不记录路径
// 重新扫描凭据源文件夹（保险库\凭据\*.md）：确定性解析导入新条目（同名跳过，不用 AI）
cmd('lockbox_rescan_source', (ctx) => {
  ensureVault(ctx);
  return vaultImportSourceDir();
});
cmd('lockbox_read_text_file', async (ctx, args) => {
  ensureVault(ctx);
  const r = await pickFileDialog(ctx, {
    title: String(args?.title ?? '选择密钥文件'),
    properties: ['openFile'],
    filters: [{ name: '全部文件', extensions: ['*'] }],
  });
  if (r.canceled || !r.filePaths[0]) return { canceled: true };
  const file = r.filePaths[0];
  const text = fs.readFileSync(file, 'utf8');
  return { canceled: false, name: path.basename(file), text: text.length > 262144 ? text.slice(0, 262144) : text };
});
// 设置邮箱时的连通性测试（不保存任何配置）
cmd('mail_test', async (_ctx, args) => {
  const mail = asMail(args.mail);
  if (!mail) return { ok: false, error: 'SMTP 服务器 / 端口 / 账号未填写完整' };
  const to = String(args.to ?? '').trim() || mail.user;
  return sendMail({ ...mail, password: String(args.password ?? '') }, {
    to,
    subject: 'MindDock 知坞：邮箱连接测试',
    html: '<p>这是一封测试邮件：MindDock 知坞已经可以用这个邮箱发信了。</p><p style="color:#888">以后忘记保险库主口令时，找回码会发送到这个邮箱。</p>',
  });
});

// ============ 保险库文件（v4.2：AES-256-GCM 透明加密，存 数据目录/保险库/）============
cmd('safe_list', async (ctx) => {
  const { safeList } = await import('./services/vaultSafe');
  return safeList(ctx.paths.mdRoot);
});

cmd('safe_write', async (ctx, args) => {
  const { safeWrite } = await import('./services/vaultSafe');
  return safeWrite(ctx.paths.mdRoot, ctx.paths.vaultRootDir, String(args.name), String(args.dataB64 ?? ''));
});

cmd('safe_read', async (ctx, args) => {
  const { safeRead } = await import('./services/vaultSafe');
  return safeRead(ctx.paths.mdRoot, ctx.paths.vaultRootDir, String(args.name));
});

cmd('safe_delete', async (ctx, args) => {
  const { safeDelete } = await import('./services/vaultSafe');
  return safeDelete(ctx.paths.mdRoot, String(args.name));
});

// （旧的「保险库笔记本」接口 vault_notebook_* 已由上面的 vaultStore 保险库取代）

// ============ MCP 服务（v4.5）：其它 Agent 经 MCP 读写明文笔记；加密内容（保险库 / 私密笔记本）不在范围内 ============
// 令牌经 safeStorage 加密存 配置/mcp-token.enc（与 AI Key 同一套保管方式）；日志与设置页之外不出现令牌明文
const mcpTokenStore: McpTokenStore = {
  load: (): string | null => {
    try {
      const enc = fs.readFileSync(path.join(currentCtx!.paths.configDir, 'mcp-token.enc'), 'utf8').trim();
      if (!enc) return null;
      return safeStorage.decryptString(Buffer.from(enc, 'base64'));
    } catch {
      return null;
    }
  },
  save: (token: string): void => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('safeStorage 不可用');
    fs.mkdirSync(currentCtx!.paths.configDir, { recursive: true });
    fs.writeFileSync(path.join(currentCtx!.paths.configDir, 'mcp-token.enc'), safeStorage.encryptString(token).toString('base64'), 'utf8');
  },
  get persistent(): boolean {
    return safeStorage.isEncryptionAvailable();
  },
};

export const mcpService = new McpService({
  configDir: () => currentCtx?.paths.configDir ?? '',
  vault: () => currentCtx?.vault ?? null,
  tokenStore: mcpTokenStore,
  version: () => app.getVersion(),
  log: (m) => console.log(m),
});

cmd('mcp_status', () => mcpService.status());

// 改 MCP 设置并立即生效：开关 / 端口 / 只读（落 app-settings.json，与设置面板的其它项同一份）
cmd('mcp_set', async (_ctx, args) => {
  const patch: Partial<AppSettings> = {};
  if (args.enabled !== undefined) patch.mcpEnabled = !!args.enabled;
  if (args.port !== undefined) patch.mcpPort = Number(args.port);
  if (args.readOnly !== undefined) patch.mcpReadOnly = !!args.readOnly;
  saveAppSettings(currentCtx!.paths.configDir, patch);
  await mcpService.apply();
  return mcpService.status();
});

cmd('mcp_token_regenerate', () => {
  mcpService.regenerateToken();
  return mcpService.status();
});

// ============ AI（M9：BYOK）============
cmd('ai_config_get', () => engine.aiConfigView());

// —— —— AI 会话历史（v4.2：按日期落盘 AI/会话/YYYY-MM-DD.json）—— ——
cmd('ai_history_get', (ctx, args) => {
  const date = String(args.date ?? new Date().toISOString().slice(0, 10));
  const file = path.join(ctx.paths.aiDir, `${date}.json`);
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown[];
    return { entries: Array.isArray(arr) ? (arr as { ts: number; role: string; text: string }[]).slice(-200) : [] };
  } catch {
    return { entries: [] };
  }
});

cmd('ai_history_append', (ctx, args) => {
  const entry = args.entry as { ts?: number; role?: string; text?: string };
  if (!entry || typeof entry.text !== 'string' || !entry.text.trim()) return { ok: false };
  const date = new Date(entry.ts ?? Date.now()).toISOString().slice(0, 10);
  const file = path.join(ctx.paths.aiDir, `${date}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let arr: unknown[] = [];
  try {
    arr = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown[];
    if (!Array.isArray(arr)) arr = [];
  } catch {
    /* 首次/损坏 → 重建 */
  }
  arr.push({ ts: entry.ts ?? Date.now(), role: String(entry.role ?? 'user'), text: String(entry.text).slice(0, 20000) });
  if (arr.length > 2000) arr = arr.slice(-2000);
  fs.writeFileSync(file, JSON.stringify(arr, null, 2), 'utf8');
  return { ok: true };
});

cmd('ai_config_set', (_ctx, args) => {
  engine.aiConfigSet(args.config as Record<string, unknown>);
  return { ok: true };
});

cmd('ai_key_set', (_ctx, args) => {
  const key = String(args.key);
  if (!safeStorage.isEncryptionAvailable()) throw new Error('safeStorage 不可用');
  const enc = safeStorage.encryptString(key).toString('base64');
  engine.aiKeySet(enc);
  // 本地持久化（userData/ai.key.enc，safeStorage 加密）：重启自动恢复；仓库与代码不含密钥
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'ai.key.enc'), enc, 'utf8');
  } catch {
    /* 写盘失败则只保留内存态 */
  }
  return { ok: true };
});

cmd('ai_key_clear', () => {
  engine.aiKeySet(null);
  try {
    fs.unlinkSync(path.join(app.getPath('userData'), 'ai.key.enc'));
  } catch {
    /* 本来就没有 */
  }
  return { ok: true };
});

cmd('ai_send', async (_ctx, args) => engine.aiSend(String(args.sessionId), String(args.text)));

cmd('ai_stop', () => {
  engine.aiStop();
  return { ok: true };
});

// ============ OCR（M10）============
cmd('ocr_image', async (ctx, args) => {
  const { ocrImage } = await import('./services/ocr');
  const buf = Buffer.from(String(args.pngBase64), 'base64');
  return ocrImage(buf, 'chi_sim+eng', ctx.paths.cacheDir); // 语言包缓存随 系统/缓存 统一
});

// ============ Dock（M11）============
cmd('dock_scan', async () => {
  const { scanStartMenu } = await import('./services/dock');
  return scanStartMenu();
});

cmd('dock_toggle', async (_ctx, args) => {
  const { toggleApp } = await import('./services/dock');
  return toggleApp(String(args.path), !!args.maximized);
});

cmd('dock_running', async (_ctx, args) => {
  const [{ isDockHidden }, { listRunningProcessesGated }] = await Promise.all([
    import('./services/dockWindow'),
    import('./services/dock'),
  ]);
// 运行态查询：spawn tasklist 一次性拿全量进程，再按候选 exe 名匹配（10s 轮询 + 隐藏态门控）。
// 【15b】names 参数：渲染层传候选 exe 名；同名进程只有路径也对得上才算运行中，杜绝同名误标。
  const names = Array.isArray(args?.names) ? args.names.map((n: unknown) => String(n)) : [];
  const procs = await listRunningProcessesGated(isDockHidden(), names);
  return { names: procs.map((p) => p.name), procs };
});

cmd('dock_reveal', async (_ctx, args) => {
  const { revealApp } = await import('./services/dock');
  revealApp(String(args.path));
  return { ok: true };
});

// Dock 图标提取：Electron 兜底与 PowerShell jumbo 管线统一走 services/dock，磁盘缓存 + 内存复用。
cmd('dock_autohide', async (_ctx, args) => {
  const { setDockHidden } = await import('./services/dockWindow');
  const win = getOpenCard('dock');
  if (!win) return { ok: false, hidden: false };
  return setDockHidden(win, !!args.hidden);
});

// Dock 穿透切换：交互/穿透双态（批次 1a）。flag=true → 可交互；false → 整窗穿透（forward 鼠标事件）。
// 命令只对当前 dock 窗口生效；多窗口时以 dockWindow 维护的当前窗口为准（见 dockWindow.setDockInteractive）。
cmd('dock_set_interactive', async (_ctx, args) => {
  const { setDockInteractive } = await import('./services/dockWindow');
  const win = getOpenCard('dock');
  if (!win) return { ok: false, interactive: false };
  return setDockInteractive(win, !!args.flag);
});

// Dock 玻璃底板：取「底板正下方的壁纸」强模糊并与冰蓝白着色混合（见 services/dockGlass.ts）。
// 渲染层只传底板相对窗口客户区的位置，屏幕坐标由这里用窗口 getContentBounds 换算。
cmd('dock_wallpaper_blur', async (_ctx, args) => {
  const { renderWallpaperPlate } = await import('./services/dockGlass');
  const win = getOpenCard('dock');
  if (!win || win.isDestroyed()) return { ok: false, url: null, screenRect: null };
  return renderWallpaperPlate(win, {
    left: Number(args.left) || 0,
    top: Number(args.top) || 0,
    w: Math.max(8, Number(args.w) || 0),
    h: Math.max(8, Number(args.h) || 0),
    theme: args.theme === 'dark' ? 'dark' : 'light',
  });
});

// Dock 替代任务栏（WorkTop replaceTaskbar，dock.rs taskbar_hide/show 同语义）：隐藏 Shell_TrayWnd。
// 关 cards.ts 的关闭卡片同步恢复任务栏 + 计数清 0 语义对齐；切换走 await（主进程同步置位再定位）。
// 退出/关闭 Dock 恢复：cards.ts closed 事件 / app_quit / before-quit 都会 restoreTaskbar，防任务栏永久消失。
cmd('dock_replace_taskbar', (_ctx, args) => {
  const on = !!args.on;
  const ok = setTaskbarHidden(on);
  setDockReplaceTaskbar(ok && on);
  return { ok, on: ok && on, visible: isTaskbarVisible() };
});

// 固定应用快速启动（应用导航 / 开始菜单快捷方式）：Dock 点击同一目标语义。
cmd('main_open', (ctx) => {
  const w = ctx.mainWindow;
  if (w && !w.isDestroyed()) {
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  }
  return { ok: !!w };
});

cmd('main_open_settings', (ctx) => {
  const w = ctx.mainWindow;
  if (w && !w.isDestroyed()) {
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
    ctx.broadcast('menu:open-settings', {});
  }
  return { ok: !!w };
});

// ============ 工作区页面（应用导航 / 网站导航 / 凭据）============
// 这三页在主窗口工具栏以下的工作区内展示，不再是全屏启动台：
// 主窗口只负责前置 / 显示，不再最大化（窗口尺寸自始至终不变，也就不需要关闭时还原）。
// launchSavedBounds 仅保留给旧的全屏形态（渲染层内嵌时不会调用 main_window_restore）。
let launchSavedBounds: { x: number; y: number; width: number; height: number } | null = null;
cmd('main_open_launch', (ctx, args) => {
  const k = String(args.kind ?? 'apps');
  const kind = k === 'nav' || k === 'keys' ? k : 'apps';
  const w = ctx.mainWindow;
  if (w && !w.isDestroyed()) {
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  }
  ctx.broadcast('menu:open-launch', { kind });
  return { ok: !!w, kind };
});

// ============ 主窗口控制（无边框标题栏：最小化 / 最大化切换 / 关闭）============
// 关闭沿用窗口 close 事件的语义：隐藏到托盘而不是退出（退出走托盘菜单 / app_quit）
cmd('main_window_minimize', (ctx) => {
  const w = ctx.mainWindow;
  if (w && !w.isDestroyed()) w.minimize();
  return { ok: !!w };
});
cmd('main_window_toggle_max', (ctx) => {
  const w = ctx.mainWindow;
  if (w && !w.isDestroyed()) {
    if (w.isMaximized()) w.unmaximize();
    else w.maximize();
  }
  return { ok: !!w, maximized: !!(w && !w.isDestroyed() && w.isMaximized()) };
});
// 最大化状态变化的通知在 main.ts 里随窗口 maximize / unmaximize 事件广播（window:maximized-changed）
cmd('main_window_close', (ctx) => {
  const w = ctx.mainWindow;
  if (w && !w.isDestroyed()) w.close(); // close 事件里隐藏到托盘
  return { ok: !!w };
});

cmd('main_window_restore', (ctx) => {
  const w = ctx.mainWindow;
  if (w && !w.isDestroyed() && launchSavedBounds) {
    const b = launchSavedBounds;
    launchSavedBounds = null;
    try {
      if (w.isMaximized()) w.unmaximize();
      w.setBounds(b);
    } catch {
    /* 还原失败忽略 */
    }
  }
  return { ok: true };
});

// ============ 应用导航卡（Pad：加载文件夹 → 按子文件夹自动分类）============
cmd('pad_get_source', async (ctx) => {
  const { loadPadSource } = await import('./services/pad');
  return { root: loadPadSource(ctx.paths.navDir) };
});

// 系统对话框选文件夹（子文件夹 = 分类）→ 保存来源并扫描
cmd('pad_choose_source', async (ctx) => {
  const r = await dialog.showOpenDialog(ctx.mainWindow!, {
    properties: ['openDirectory', 'createDirectory'],
    title: '选择应用文件夹（子文件夹将作为分类）',
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const { savePadSource, scanPad } = await import('./services/pad');
  const root = r.filePaths[0]!;
  savePadSource(ctx.paths.navDir, root);
  return { root, apps: await scanPad(root) };
});

// 拖拽/手动指定文件夹路径 → 校验、保存并扫描
cmd('pad_set_source', async (ctx, args) => {
  const root = String(args.root ?? '').trim();
  if (!root) throw new Error('文件夹路径为空');
  const { savePadSource, scanPad } = await import('./services/pad');
  savePadSource(ctx.paths.navDir, root);
  return { root, apps: await scanPad(root) };
});

cmd('pad_scan_source', async (ctx) => {
  const { loadPadSource, scanPad } = await import('./services/pad');
  const root = loadPadSource(ctx.paths.navDir);
  if (!root) return { root: '', apps: [] };
  return { root, apps: await scanPad(root) };
});

// —— 应用导航编辑（真实文件层：分类 = 子文件夹）——
cmd('pad_rename_group', async (_ctx, args) => {
  const { renameGroup } = await import('./services/pad');
  await renameGroup(String(args.root), String(args.from), String(args.to));
  return { ok: true };
});

cmd('pad_add_group', async (_ctx, args) => {
  const { addGroup } = await import('./services/pad');
  await addGroup(String(args.root), String(args.name));
  return { ok: true };
});

cmd('pad_delete_group', async (_ctx, args) => {
  const { deleteGroup } = await import('./services/pad');
  await deleteGroup(String(args.root), String(args.name));
  return { ok: true };
});

cmd('pad_move_app', async (_ctx, args) => {
  const { moveApp } = await import('./services/pad');
  await moveApp(String(args.root), String(args.appPath), String(args.toGroup));
  return { ok: true };
});

cmd('pad_trash_app', async (_ctx, args) => {
  const { trashApp } = await import('./services/pad');
  await trashApp(String(args.appPath));
  return { ok: true };
});

// 系统对话框选 .lnk/.url/.exe（可多选）→ 复制进指定分类
cmd('pad_add_app', async (ctx, args) => {
  const root = String(args.root);
  const group = String(args.group ?? '未分类');
  const r = await dialog.showOpenDialog(ctx.mainWindow!, {
    title: `添加应用到「${group}」`,
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '应用 / 快捷方式', extensions: ['exe', 'lnk', 'url'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (r.canceled || r.filePaths.length === 0) return { added: 0 };
  const { addAppsToGroup } = await import('./services/pad');
  return { added: await addAppsToGroup(root, group, r.filePaths) };
});

cmd('pad_rename_app', async (_ctx, args) => {
  const { renameApp } = await import('./services/pad');
  await renameApp(String(args.appPath), String(args.newName));
  return { ok: true };
});

// —— 网站导航编辑（浏览器书签导入 + 分组/链接 CRUD，存 dataDir/site-nav.json）——
cmd('site_groups_get', async (ctx) => {
  const { loadSiteGroups } = await import('./services/siteNav');
  return { groups: loadSiteGroups(ctx.paths.navDir) };
});

// 一键清空全部网站分组与书签（重新导入用）；不触碰浏览器本身的书签
cmd('site_clear', async (ctx) => {
  const { saveSiteGroups } = await import('./services/siteNav');
  saveSiteGroups(ctx.paths.navDir, []);
  return { ok: true, groups: [] };
});

// 批量获取站点 favicon（完整 dataURL，host 键）；缓存于 dataDir/site-favicons/
// 只读盘、立即返回：缓存命中的图标直接给出；还没缓存的网站转为后台抓取，
// 抓到一个就广播一个（site-favicon-ready），页面上的图标渐进出现，不必等网络请求。
// 同一个网站只会有一个后台任务在抓（在抓集合），重复打开页面不会叠加请求。
const faviconFetching = new Set<string>();
cmd('site_favicons', async (ctx, args) => {
  const { getFavicons, fetchFaviconsInBackground } = await import('./services/siteFavicon');
  const hosts = (Array.isArray(args.hosts) ? args.hosts : []).map(String).filter(Boolean).slice(0, 600);
  const r = await getFavicons(ctx.paths.navDir, hosts);
  const toFetch = r.pending.filter((h) => !faviconFetching.has(h));
  if (toFetch.length > 0) {
    toFetch.forEach((h) => faviconFetching.add(h));
    const navDir = ctx.paths.navDir;
    void fetchFaviconsInBackground(navDir, toFetch, (host, dataUrl) => {
      ctx.broadcast('site-favicon-ready', { host, dataUrl });
    })
      .catch(() => {
        /* 后台抓取整体失败 → 下次打开页面重试 */
      })
      .finally(() => {
        toFetch.forEach((h) => faviconFetching.delete(h));
      });
  }
  return { icons: r.icons, pending: r.pending };
});

// 一键导入：自动发现本机 Chrome/Edge 各 profile 的原生 Bookmarks（免手动找文件）→ 全部解析合并
cmd('site_import_auto', async (ctx) => {
  const { discoverBrowserBookmarks, parseBookmarksJson, mergeSiteGroups, loadSiteGroups, saveSiteGroups, sortSiteGroups } =
    await import('./services/siteNav');
  const found = discoverBrowserBookmarks();
  const sources: string[] = [];
  let acc: { title: string; links: { label: string; url: string }[] }[] = [];
  for (const f of found) {
    try {
      const raw = fs.readFileSync(f.file, 'utf8');
      const parsed = parseBookmarksJson(raw);
      if (parsed.length === 0) continue;
      acc = mergeSiteGroups(acc, parsed)[0];
      sources.push(`${f.label}（${parsed.reduce((n2, g) => n2 + g.links.length, 0)} 条）`);
    } catch {
    /* 单个 profile 读取失败 → 跳过 */
    }
  }
  if (acc.length === 0) {
    return {
      imported: 0,
      groups: sortSiteGroups(loadSiteGroups(ctx.paths.navDir)),
      sources: [],
      error: '未发现 Chrome/Edge 书签（未安装或没有任何书签），可点「从文件导入」选择导出的书签 HTML',
    };
  }
  const [merged, added] = mergeSiteGroups(loadSiteGroups(ctx.paths.navDir), acc);
  const sorted = sortSiteGroups(merged);
  saveSiteGroups(ctx.paths.navDir, sorted);
  return { imported: added, groups: sorted, sources };
});

// —— 网站导航背景图：单独存 navDir/site-nav-bg.json（不与分组数据混存，导入 / 清空书签不会动它）——
// 背景图文件复制到 navDir/site-nav-bg.<ext>：原图片被移动 / 删除后仍然有效
const SITE_BG_JSON = 'site-nav-bg.json';
function siteBgFile(navDir: string): string {
  return path.join(navDir, SITE_BG_JSON);
}
function loadSiteBg(navDir: string): { file: string } | null {
  try {
    const v = JSON.parse(fs.readFileSync(siteBgFile(navDir), 'utf8')) as { file?: unknown };
    if (typeof v.file === 'string' && v.file && fs.existsSync(v.file)) return { file: v.file };
  } catch {
    /* 未设置 / 损坏 → 无背景图 */
  }
  return null;
}
function saveSiteBg(navDir: string, file: string | null): void {
  try {
    fs.mkdirSync(navDir, { recursive: true });
    fs.writeFileSync(siteBgFile(navDir), JSON.stringify(file ? { file } : {}, null, 2), 'utf8');
  } catch {
    /* 持久化失败不致命 */
  }
}
/** 背景图给渲染层前的最长边：背景是铺满显示的，2560px 足够清晰，体积比原图小一个数量级。
 *  原图（实测 3MB 的 PNG）转成 dataURL 有 4MB，写进 CSS 的 url() 会超出浏览器对样式值的长度限制，
 *  整条 background-image 被丢弃 —— 表现就是「设置了背景图但页面没有变化」。 */
const SITE_BG_MAX_EDGE = 2560;
function siteBgDataUrl(file: string): string | null {
  try {
    let img = nativeImage.createFromPath(file);
    if (img.isEmpty()) return null;
    const { width, height } = img.getSize();
    const longest = Math.max(width, height);
    if (longest > SITE_BG_MAX_EDGE) {
      const k = SITE_BG_MAX_EDGE / longest;
      img = img.resize({ width: Math.round(width * k), height: Math.round(height * k), quality: 'good' });
    }
    // 背景图不需要透明通道：转成 JPEG，体积比 PNG 小得多（几 MB → 几百 KB）
    return 'data:image/jpeg;base64,' + img.toJPEG(86).toString('base64');
  } catch {
    return null;
  }
}
cmd('site_bg_get', async (ctx) => {
  const bg = loadSiteBg(ctx.paths.navDir);
  if (!bg) return { dataUrl: null };
  return { dataUrl: siteBgDataUrl(bg.file) };
});
cmd('site_bg_choose', async (ctx) => {
  const r = await dialog.showOpenDialog(ctx.mainWindow!, {
    title: '选择网站导航的背景图',
    properties: ['openFile'],
    filters: [
      { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true, dataUrl: null };
  const src = r.filePaths[0]!;
  const img = nativeImage.createFromPath(src);
  if (img.isEmpty()) return { ok: false, error: '无法读取该图片文件', dataUrl: null };
  // 复制到数据目录（统一转成 PNG，避免依赖原文件的格式与位置）
  const dest = path.join(ctx.paths.navDir, 'site-nav-bg.png');
  fs.writeFileSync(dest, img.toPNG());
  saveSiteBg(ctx.paths.navDir, dest);
  return { ok: true, dataUrl: siteBgDataUrl(dest) };
});
cmd('site_bg_clear', async (ctx) => {
  saveSiteBg(ctx.paths.navDir, null);
  // 设置记录清掉后，复制进数据目录的图片文件也一并删除。
  // 文件名是固定的（site_bg_choose 始终写这一个），直接按固定名删，不依赖路径字符串比较。
  try {
    fs.unlinkSync(path.join(ctx.paths.navDir, 'site-nav-bg.png'));
  } catch {
    /* 文件不存在 / 删除失败不影响功能 */
  }
  return { ok: true, dataUrl: null };
});

cmd('site_groups_set', async (ctx, args) => {
  const { saveSiteGroups, sortSiteGroups } = await import('./services/siteNav');
  const groups = (args.groups ?? []) as { title: string; links: { label: string; url: string }[] }[];
  const clean = groups
    .filter((g) => g && typeof g.title === 'string' && Array.isArray(g.links))
    .map((g) => ({
      title: String(g.title),
      links: g.links.filter((l) => l && typeof l.url === 'string' && l.url.trim()).map((l) => ({ label: String(l.label ?? l.url), url: String(l.url) })),
    }));
  saveSiteGroups(ctx.paths.navDir, sortSiteGroups(clean));
  return { ok: true, groups: sortSiteGroups(clean) };
});

// 系统对话框选书签文件（HTML 导出 或 Chrome/Edge 原生 Bookmarks JSON）→ 解析合并 → 持久化
cmd('site_import_html', async (ctx) => {
// 默认打开 Chrome/Edge 的 profile 目录：原生 Bookmarks 文件（无扩展名）直接可见可选
  const candidates = [
    path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'User Data', 'Default'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Edge', 'User Data', 'Default'),
  ];
  const defaultPath = candidates.find((p) => fs.existsSync(p));
  const r = await dialog.showOpenDialog(ctx.mainWindow!, {
    title: '导入浏览器书签（HTML 导出 / Bookmarks JSON）',
    defaultPath,
    properties: ['openFile', 'showHiddenFiles'],
    filters: [
      { name: '书签文件 (HTML / JSON)', extensions: ['html', 'htm', 'json'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths[0]) return { imported: 0, groups: [] };
  const file = r.filePaths[0]!;
  const raw = fs.readFileSync(file, 'utf8');
  const { parseBookmarksHtml, parseBookmarksJson, mergeSiteGroups, loadSiteGroups, saveSiteGroups, sortSiteGroups } =
    await import('./services/siteNav');
  const isJson = /\.json$/i.test(file) || raw.trimStart().startsWith('{');
  const imported = isJson ? parseBookmarksJson(raw) : parseBookmarksHtml(raw);
  console.log(`[site_import] file=${file} json=${isJson} groups=${imported.length} links=${imported.reduce((n, g) => n + g.links.length, 0)}`);
  if (imported.length === 0) {
    return {
      imported: 0,
      groups: sortSiteGroups(loadSiteGroups(ctx.paths.navDir)),
      error: '无法识别书签文件：请选择浏览器导出的书签 HTML，或 Chrome/Edge 用户目录下的 Bookmarks 文件',
    };
  }
  const [merged, added] = mergeSiteGroups(loadSiteGroups(ctx.paths.navDir), imported);
  const sorted = sortSiteGroups(merged);
  saveSiteGroups(ctx.paths.navDir, sorted);
  return { imported: added, groups: sorted };
});

cmd('app_quit', () => {
  restoreTaskbar();
  app.quit();
  return { ok: true };
});

// Dock 真实应用图标（WorkTop 风格）：系统图标提取 → PNG；主进程磁盘缓存（【11】【12】）
cmd('dock_icons', async (ctx, args) => {
  // 契约不变（{ icons: { path: base64 } }）；提取与缓存下沉到 services/dock，
  // 缓存目录随数据目录统一（系统/缓存/dock-icons），不再用 userData 根。
  const { getDockIcons } = await import('./services/dock');
  return getDockIcons(ctx.paths.cacheDir, (args.paths as string[]) ?? []);
});

// Dock「＋添加」：系统对话框选 .exe/.lnk/.url → 返回 DockApp 条目（渲染层持久化到自选列表）
cmd('dock_add', async (ctx) => {
  const r = await dialog.showOpenDialog(ctx.mainWindow!, {
    title: '添加到 Dock',
    properties: ['openFile'],
    filters: [
    { name: '应用 / 快捷方式', extensions: ['exe', 'lnk', 'url'] },
    { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const { addCustomApp } = await import('./services/dock');
  return addCustomApp(r.filePaths[0]);
});

cmd('open_external', (_ctx, args) => {
  let url = String(args.url);
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  shell.openExternal(url);
  return { ok: true };
});

cmd('clipboard_write', (_ctx, args) => {
  clipboard.writeText(String(args.text));
  return { ok: true };
});

// ============ 待办卡片（M6）============
// —— —— 待办（笔记内 checkbox 形态，AI 工具同源）—— ——
cmd('cards_nav_groups', (ctx) => {
  if (!ctx.vault || !ctx.vault.root) return { groups: [] };
  return { groups: navGroups(ctx.vault) };
});

// —— —— 待办清单：全部 checkbox 行（含已完成与截止日期；待办卡「清单 / 日历」模式共用） —— ——
cmd('cards_todo_list', (ctx) => {
  if (!ctx.vault || !ctx.vault.root) return { rows: [] };
  return { rows: scanTodoRows(ctx.vault) };
});

cmd('cards_todo_toggle', async (ctx, args) => {
  if (!ctx.vault) throw new Error('Vault 未初始化');
  const ok = await toggleTodoRow(ctx.vault, String(args.relPath), Number(args.line));
  return { ok };
});

cmd('cards_todo_add', async (ctx, args) => {
  const v = ctx.vault;
  if (!v) throw new Error('Vault 未初始化');
  const text = String(args.text ?? '').trim();
  if (!text) return { ok: false };
  // 截止日期只接受 YYYY-MM-DD（渲染层把「明天 / 周三 / 12-07」解析成该格式）；格式不符一律按无日期处理
  const dueRaw = String(args.due ?? '').trim();
  const due = /^\d{4}-\d{2}-\d{2}$/.test(dueRaw) ? ' @' + dueRaw : '';
  const existing = v.index.listMap().find((r) => r.kind === 'note' && /(^|\/)待办\.md$/i.test(r.relPath));
  if (existing) {
    const old = v.readNoteBody(existing.relPath);
    await v.updateNoteBodyUI(existing.relPath, (old ? old.replace(/\n*$/, '\n') : '') + `- [ ] ${text}${due}\n`);
    return { ok: true, relPath: existing.relPath };
  }
  const r = await v.createNoteUI('', '待办', `- [ ] ${text}${due}\n`);
  return { ok: true, relPath: r.relPath };
});

// —— —— 笔记统计卡片（M6）—— ——
cmd('cards_open', (ctx, args) => cardOpen(ctx, String(args.kind) as CardKind));
cmd('cards_close', (ctx, args) => cardClose(ctx, String(args.kind) as CardKind));
cmd('cards_get_layout', (ctx) => cardGetLayout(ctx));
cmd('cards_set_layout', (ctx, args) => cardSetLayout(ctx, (args.rects ?? {}) as Record<string, CardRect>));
cmd('cards_drag_start', (_ctx, args) => cardDragStart(_ctx, String(args.kind) as CardKind));
cmd('cards_drag_move', (_ctx, args) => cardDragMove(_ctx, String(args.kind) as CardKind, Number(args.dx), Number(args.dy)));
cmd('cards_drag_end', (_ctx, args) => cardDragEnd(_ctx, String(args.kind) as CardKind));
cmd('cards_expand_toggle', async (_ctx, args) => cardExpandToggle(_ctx, String(args.kind) as CardKind));
cmd('cards_set_locked', (_ctx, args) => cardSetLocked(_ctx, String(args.kind) as CardKind, !!args.locked));

/** 卡片通用小工具：读笔记体 + 相对路径链接 + 打开设置面板 */
cmd('cards_open_note', (ctx, args) => {
  ctx.broadcast('menu:open-card', { relPath: String(args.relPath) });
  const w = ctx.mainWindow;
  if (w && !w.isDestroyed()) {
    w.show();
    w.focus();
  }
  return { ok: true };
});

// —— —— AI 工具调用（M9 见 services/ai.ts）—— ——
cmd('ai_undo', (_ctx, args) => ai.undo(String(args.undoId)));

// —— —— 截图卡片（M10）—— ——
cmd('snip_start', async (ctx) => snipStart(ctx));
cmd('snip_background', () => snipBackground());
cmd('snip_finish', async (ctx, args) =>
  snipFinish(ctx, {
    pngBase64: String(args.pngBase64 ?? ''),
    pin: !!args.pin,
    noteRelPath: args.noteRelPath ? String(args.noteRelPath) : undefined,
  }),
);
cmd('snip_cancel', (ctx) => snipCancel(ctx));
// 保存截图：主窗口经文件对话框落盘（默认文件名带时间戳；写入 PNG 原始字节）
cmd('snip_grab_region', async (_ctx, args) => {
  const rect = (args.rect ?? {}) as { x: number; y: number; w: number; h: number };
  const display = screen.getPrimaryDisplay();
  const sf = display.scaleFactor || 1;
  const size = display.size;
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(size.width * sf), height: Math.round(size.height * sf) },
  });
  const primary = sources.find((s) => s.display_id === String(display.id)) ?? sources[0];
  if (!primary) throw new Error('未找到可保存的截图窗口内容');
  const x = Math.max(0, Math.round((rect.x ?? 0) * sf));
  const y = Math.max(0, Math.round((rect.y ?? 0) * sf));
  const w = Math.max(1, Math.round((rect.w ?? 1) * sf));
  const h = Math.max(1, Math.round((rect.h ?? 1) * sf));
  const crop = primary.thumbnail.crop({
    x: Math.min(x, primary.thumbnail.getSize().width - 1),
    y: Math.min(y, primary.thumbnail.getSize().height - 1),
    width: Math.min(w, primary.thumbnail.getSize().width - x),
    height: Math.min(h, primary.thumbnail.getSize().height - y),
  });
  return { pngBase64: crop.toPNG().toString('base64') };
});
cmd('snip_copy_image', (_ctx, args) => {
  const img = nativeImage.createFromBuffer(Buffer.from(String(args.pngBase64), 'base64'));
  clipboard.writeImage(img);
  return { ok: true };
});
// 「另存为」对话框会让截图覆盖窗失焦：这期间不触发「失焦即取消」；对话框打开期间覆盖窗先藏起来
// （置顶的全屏覆盖窗会盖住原生对话框：看得见点不着，表现为「另存为时选不了文件夹、还停在截图状态」）
cmd('snip_save_as', async (_ctx, args) =>
  withSnipDialog(async () => {
    const b64 = String(args.pngBase64);
    const png = Buffer.from(b64, 'base64');
    const r = await dialog.showSaveDialog({
      defaultPath: String(args.defaultName ?? `截图-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
      title: '截图另存为',
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, png);
    snipRemember(b64); // F3 可以再贴这一张
    return { ok: true, filePath: r.filePath };
  }),
);
// 长截图：框选区域 → 开始定时抓取 → 渲染页就绪 → 完成 / 取消
cmd('scroll_start', (ctx) => scrollStart(ctx));
cmd('scroll_begin', (ctx, args) => scrollBegin(ctx, (args.rect ?? {}) as ScrollRect));
cmd('scroll_ready', () => scrollReady());
cmd('scroll_finish', (ctx, args) => scrollFinish(ctx, String(args.pngBase64 ?? '')));
cmd('scroll_stop', (ctx) => scrollStop(ctx));
// 自动滚动：开关（随设置持久化）/ 继续（光标放回选区中心）/ 暂停（仅本次会话）
cmd('scroll_set_auto', (ctx, args) => scrollSetAuto(ctx, !!args.auto));
cmd('scroll_resume', () => scrollResume());
cmd('scroll_pause', (_ctx, args) => scrollPause(args.reason === 'stitch' ? 'stitch' : 'user'));
cmd('pin_image', (_ctx, args) => pinImage(String(args.id)));
cmd('pin_resize', (_ctx, args) => pinResize(String(args.id), Number(args.width), Number(args.height)));
cmd('pin_set_opacity', (_ctx, args) => pinSetOpacity(String(args.id), Number(args.opacity)));
cmd('pin_close', (ctx, args) => pinClose(ctx, String(args.id)));
cmd('pin_last', (ctx) => pinLast(ctx));
cmd('card_resize', (ctx, args) => {
  const { cardResize } = require('./services/cards') as {
    cardResize: (c: typeof ctx, k: string, w: number, h: number, position?: DockPosition) => { ok: boolean };
  };
  const pos = String(args.position ?? 'bottom') as DockPosition;
  const valid = pos === 'left' || pos === 'right' || pos === 'top' ? pos : 'bottom';
  return cardResize(ctx, String(args.kind), Number(args.w), Number(args.h), valid);
});

export function registerIpc(broadcast: (channel: string, payload: unknown) => void, getContext: () => IpcContext): void {
  currentCtx = getContext();
  import('electron').then(({ ipcMain }) => {
    ipcMain.handle('md:invoke', async (_e, cmdName: string, args: Record<string, unknown>) => {
      const h = handlers[cmdName];
      if (!h) throw new Error(`未知命令: ${cmdName}`);
      try {
        return await h(getContext(), args ?? {});
      } catch (err) {
        return { __error: String((err as Error).message ?? err) };
      }
    });
// 调度：同步定时器与卡片启动后自检在 bootstrap 末尾注册（main.ts），启动日志见 scheduleAutoSyncNow()。
// 引擎与 vault 的就绪顺序：先引擎后 vault；dev 环境 autoCards 由环境变量驱动（v4.1.3 起）。
    void broadcast;
  });
}

/** 卡片启动调度：vault bootstrap 完成后由 main.ts 调用；按布局重建卡片并广播，失败仅记日志不中断启动 */
export function scheduleAutoSyncNow(): void {
  if (currentCtx) scheduleAutoSync(currentCtx);
}

let currentCtx: IpcContext | null = null;

export { handlers };

