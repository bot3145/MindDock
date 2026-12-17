// 数据目录统一解析（v4.3：数据目录 = 用户设置的文件夹，用户数据与程序数据分层）：
//   <数据目录>/
//   ├── 全部笔记/                  ← vault root：新建笔记本都在这里（笔记本 = 文件夹）
//   ├── 截图/                      ← 截图落盘（用户可见，笔记内以相对链接引用）
//   ├── 保险库/                    ← E2EE 加密笔记保险库（文件级 AES-GCM 加密存储）
//   ├── 待办/                      ← 预留
//   ├── 密钥/                      ← guard.key（safeStorage 主密钥口令）+ safe.key
//   ├── 导航/                      ← site-nav.json + pad-source.json + site-favicons/
//   └── 系统/                      ← 程序数据（不属于用户数据，可整体删除重建）
//       ├── 配置/                  ← app-settings.json + cards-layout.json + dock-position.json
//       ├── 数据库/                ← engine profileDir（database.sqlite + settings.json + resources/）
//       ├── 索引/                  ← vault-index（可重建）
//       ├── AI/会话/               ← AI 会话历史 JSON（按日期落盘）
//       ├── 缓存/                  ← dock-icons + tmp + cache + tessdata-cache
//       └── 日志/                  ← startup.log
// 定位：指针文件 userData/minddock-pointer.json（Electron userData 里唯一遗留物）。
// 自动迁移（一次性，启动最早处执行，engine 未初始化无句柄冲突）：
//   - 老用户（无指针 + 旧内部库存在）：数据目录 = 旧 vault root，根下非保留条目归入 全部笔记/，
//     旧内部数据按映射搬入 系统/ 等目录，旧内部目录删除
//   - v4.2 平铺用户（已有指针，程序数据在数据目录顶层）：数据库/索引/配置/AI/缓存/日志 一次性并入 系统/
//   - 全新用户：mdRoot = D:\MindDockData（FirstRun 可改选）
//   - 目录迁移（数据目录页）：vault_migrate 迁笔记 + 写新指针 + pendingFrom；重启时搬剩余程序数据（旧目录保留为备份）
import fs from 'node:fs';
import path from 'node:path';

export interface DataLayout {
  /** 数据目录根（用户设置的文件夹） */
  mdRoot: string;
  /** vault root = 数据目录/全部笔记（新建笔记本都收在这里） */
  vaultDir: string;
  /** 截图落盘目录 = 数据目录/截图（不属于笔记库） */
  shotDir: string;
  /** 程序数据根 = 数据目录/系统（数据库/索引/配置/AI/缓存/日志） */
  sysDir: string;
  dbDir: string;
  indexDir: string;
  configDir: string;
  keysDir: string;
  navDir: string;
  aiDir: string;
  cacheDir: string;
  logsDir: string;
  /** 保险库根（加密文件所在） */
  vaultRootDir: string;
  /** vault 顶层保留目录（引擎/扫描器忽略，不作为笔记本） */
  reserved: string[];
}

/** vault 顶层保留目录名：这些名字不会被当作笔记本（截图与 MindDock/截图 旧路径兼容） */
export const RESERVED_TOP_DIRS = ['全部笔记', '截图', '保险库', '待办', '密钥', '导航', '系统', 'MindDock', 'AI', '配置', '数据库', '索引', '缓存', '日志'];

const VAULT_DIR_NAME = '全部笔记';
/** 用户可见数据目录（不是笔记也保留在数据目录顶层） */
const USER_DIR_NAMES = ['截图', '保险库', '待办', '密钥', '导航'] as const;
const SYS_DIR_NAME = '系统';
/** v4.2 平铺在数据目录顶层的程序数据目录（v4.3 起并入 系统/） */
const FLAT_SYSTEM_DIRS = ['配置', '数据库', '索引', 'AI', '缓存', '日志'] as const;
const POINTER_NAME = 'minddock-pointer.json';
export const DEFAULT_NEW_ROOT = 'D:\\MindDockData';

interface PointerFile {
  mdRoot: string;
  /** 目录迁移未完成的程序数据来源（重启时搬迁后删除） */
  pendingFrom?: string;
}

function readPointer(userData: string): PointerFile | null {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(userData, POINTER_NAME), 'utf8')) as PointerFile;
    if (p && typeof p.mdRoot === 'string' && p.mdRoot) return p;
  } catch {
    /* 无指针/损坏 → null */
  }
  return null;
}

function writePointer(userData: string, pf: PointerFile): void {
  try {
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(path.join(userData, POINTER_NAME), JSON.stringify(pf, null, 2), 'utf8');
  } catch {
    /* 指针写失败不致命（下次按解析规则重算） */
  }
}

/** 旧内部库 vault-index kv 读 vault_root（迁移期专用：此时引擎/索引服务未初始化） */
function readLegacyVaultRoot(legacyDir: string): string | null {
  try {
    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (f: string) => { prepare(s: string): { get(...p: unknown[]): unknown }; close(): void } };
    const db = new DatabaseSync(path.join(legacyDir, 'vault-index', 'vault-index.sqlite'));
    const row = db.prepare("SELECT value FROM kv WHERE key = 'vault_root'").get() as { value?: string } | undefined;
    db.close();
    return typeof row?.value === 'string' && row.value ? row.value : null;
  } catch {
    return null;
  }
}

/** rename 优先，跨盘回退复制+删除 */
function movePath(src: string, dst: string): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch {
    fs.cpSync(src, dst, { recursive: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

/** 把 src 并入 dst（dst 已存在同名目录时逐项递归合并，目标同名文件以 src 覆盖） */
function mergeInto(src: string, dst: string): void {
  if (!fs.existsSync(src)) return;
  if (!fs.existsSync(dst)) {
    movePath(src, dst);
    return;
  }
  const srcIsDir = fs.statSync(src).isDirectory();
  if (!srcIsDir || !fs.statSync(dst).isDirectory()) {
    fs.rmSync(dst, { recursive: true, force: true });
    movePath(src, dst);
    return;
  }
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    mergeInto(path.join(src, e.name), path.join(dst, e.name));
  }
  fs.rmSync(src, { recursive: true, force: true });
}

/** 数据目录是否已出现 v4.2 平铺程序数据（只有确认是程序数据才搬，避免误动用户同名文件夹） */
function hasFlatSystemData(mdRoot: string): boolean {
  return (
    fs.existsSync(path.join(mdRoot, SYS_DIR_NAME)) ||
    fs.existsSync(path.join(mdRoot, '数据库', 'database.sqlite')) ||
    fs.existsSync(path.join(mdRoot, '配置', 'app-settings.json')) ||
    fs.existsSync(path.join(mdRoot, '索引', 'vault-index'))
  );
}

/** v4.2 平铺布局 → v4.3：数据目录顶层的程序数据一次性并入 系统/（幂等） */
function consolidateSystemDirs(mdRoot: string, sysDir: string): void {
  if (!hasFlatSystemData(mdRoot)) return;
  for (const name of FLAT_SYSTEM_DIRS) mergeInto(path.join(mdRoot, name), path.join(sysDir, name));
}

/** 旧内部数据按分类搬入新布局子目录 */
function moveLegacyData(legacyDir: string, userData: string, layout: DataLayout): void {
  const map: Array<[string, string]> = [
    ['database.sqlite', layout.dbDir],
    ['settings.json', layout.dbDir],
    ['resources', layout.dbDir],
    ['vault-index', layout.indexDir],
    ['guard.key', layout.vaultRootDir],
    ['app-settings.json', layout.configDir],
    ['cards-layout.json', layout.configDir],
    ['dock-position.json', layout.configDir],
    ['pad-source.json', layout.navDir],
    ['site-nav.json', layout.navDir],
    ['site-favicons', layout.navDir],
    ['tmp', layout.cacheDir],
    ['cache', layout.cacheDir],
    ['startup.log', layout.logsDir],
  ];
  for (const [name, to] of map) {
    const src = path.join(legacyDir, name);
    if (fs.existsSync(src)) movePath(src, path.join(to, name));
  }
  // userData 根下散落的缓存
  movePath(path.join(userData, 'dock-icons'), path.join(layout.cacheDir, 'dock-icons'));
  movePath(path.join(userData, 'tessdata-cache'), path.join(layout.cacheDir, 'tessdata-cache'));
}

function ensureDirs(layout: DataLayout): void {
  for (const dir of [layout.mdRoot, layout.sysDir, layout.vaultDir, layout.shotDir, layout.dbDir, layout.indexDir, layout.configDir, layout.keysDir, layout.vaultRootDir, layout.navDir, layout.aiDir, layout.cacheDir, layout.logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // 数据目录顶层：保险库（E2EE 加密存储）与 待办（预留）
  fs.mkdirSync(path.join(layout.mdRoot, '保险库'), { recursive: true });
  fs.mkdirSync(path.join(layout.mdRoot, '待办'), { recursive: true });
  // 旧版截图目录（vault 内）：空则清掉；有内容保留（旧笔记相对链接仍指向该处）
  const legacyShot = path.join(layout.vaultDir, '截图');
  try {
    if (fs.existsSync(legacyShot) && fs.readdirSync(legacyShot).length === 0) fs.rmdirSync(legacyShot);
  } catch {
    /* 清理失败不致命 */
  }
}

/** v4.4 凭据布局迁移：旧「密钥\」文件夹（保险库凭据存储 + guard.key + safe.key）并入顶层 保险库\（幂等）。
 *  保险库目录内全部是加密文件/密文/系统密钥环密文，外部程序无法直接解读；迁移只做搬移，密文一字不改。 */
function consolidateKeysIntoVault(mdRoot: string): void {
  const oldKeys = path.join(mdRoot, '密钥');
  if (!fs.existsSync(oldKeys)) return;
  const vault = path.join(mdRoot, '保险库');
  fs.mkdirSync(vault, { recursive: true });
  mergeInto(path.join(oldKeys, '保险库'), path.join(vault, '凭据'));
  movePath(path.join(oldKeys, 'guard.key'), path.join(vault, 'guard.key'));
  movePath(path.join(oldKeys, 'safe.key'), path.join(vault, 'safe.key'));
  try {
    if (fs.readdirSync(oldKeys).length === 0) fs.rmdirSync(oldKeys);
  } catch {
    /* 清理失败不致命（目录里还有用户自己的文件时保留） */
  }
}

function layoutOf(mdRoot: string, canMigrate = true): DataLayout {
  const sysDir = path.join(mdRoot, SYS_DIR_NAME);
  const layout: DataLayout = {
    mdRoot,
    vaultDir: path.join(mdRoot, VAULT_DIR_NAME),
    shotDir: path.join(mdRoot, '截图'),
    sysDir,
    dbDir: path.join(sysDir, '数据库'),
    indexDir: path.join(sysDir, '索引'),
    configDir: path.join(sysDir, '配置'),
    /** 保险库根：凭据加密存储 + guard.key/safe.key（目录内全部是加密文件/密文/系统密钥环密文，外部程序无法直接解读） */
    vaultRootDir: path.join(mdRoot, '保险库'),
    /** 凭据源文件夹：用户维护的凭据 md 笔记（应用扫描导入后加密入库，源文件保留） */
    keysDir: path.join(mdRoot, '保险库', '凭据'),
    navDir: path.join(mdRoot, '导航'),
    aiDir: path.join(sysDir, 'AI', '会话'),
    cacheDir: path.join(sysDir, '缓存'),
    logsDir: path.join(sysDir, '日志'),
    reserved: RESERVED_TOP_DIRS,
  };
  // 旧平铺程序目录先并入 系统/，再建目录（避免先建空目录后走合并路径）
  if (canMigrate) consolidateSystemDirs(mdRoot, sysDir);
  consolidateKeysIntoVault(mdRoot);
  ensureDirs(layout);
  return layout;
}

/** 数据目录根下的非保留条目（笔记/笔记本文件夹）归入 全部笔记/（一次性升级，幂等） */
function moveNotesIntoVault(mdRoot: string, vaultDir: string): void {
  // 已迁移/已有内容 → 跳过（vault 可能是 ensureDirs 刚建的空目录，空时才继续搬）
  if (fs.existsSync(vaultDir) && fs.readdirSync(vaultDir).length > 0) return;
  fs.mkdirSync(vaultDir, { recursive: true });
  for (const e of fs.readdirSync(mdRoot, { withFileTypes: true })) {
    if (RESERVED_TOP_DIRS.includes(e.name)) continue;
    movePath(path.join(mdRoot, e.name), path.join(vaultDir, e.name));
  }
}

/** 旧内部库是否含有数据（决定是否走老用户迁移） */
function legacyHasData(legacyDir: string): boolean {
  return fs.existsSync(path.join(legacyDir, 'database.sqlite')) || fs.existsSync(path.join(legacyDir, 'vault-index'));
}

/** 目录是否已经是「数据目录」形态（含程序数据 子目录）——用于旧结构判别 */
function looksLikeDataRoot(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, SYS_DIR_NAME)) ||
    fs.existsSync(path.join(dir, '数据库')) ||
    fs.existsSync(path.join(dir, '配置'))
  );
}

/**
 * 旧用户的程序数据根：旧版把程序数据放在 <vault_root>\MindDock 下（initDataRoot 的 nestedMindDock），
 * 而 vault_root 本身是笔记所在目录。若直接拿 vault_root 当数据根，会把 vault_root 下的用户目录
 * （含 MindDock 本体）误当成「散落笔记」搬进 全部笔记/，造成目录结构错乱。
 */
function resolveLegacyDataRoot(vaultRoot: string): string {
  if (looksLikeDataRoot(vaultRoot)) return vaultRoot;
  const nested = path.join(vaultRoot, 'MindDock');
  if (fs.existsSync(nested) && (looksLikeDataRoot(nested) || fs.existsSync(path.join(nested, VAULT_DIR_NAME)))) {
    return nested;
  }
  return vaultRoot;
}

/**
 * 解析数据目录布局（main 启动最早处调用；含一次性迁移与重启期 pending 搬迁）。
 * @param userData Electron userData（指针文件与旧内部目录所在）
 * @param canMigrate 是否允许搬移/写指针（未取到单实例锁时为 false：只解析路径，避免与运行中实例抢数据库）
 */
export function resolveDataLayout(userData: string, canMigrate = true): DataLayout {
  let pf = readPointer(userData);
  const legacyDir = path.join(userData, 'minddock');

  if (!canMigrate) {
    // 第二实例：不迁移、不写指针（即将退出），只在已解析路径上确保目录存在
    return layoutOf(pf?.mdRoot ?? DEFAULT_NEW_ROOT, false);
  }

  if (!pf && legacyHasData(legacyDir)) {
    // 老用户一次性迁移：数据目录 = 旧程序数据根（vault_root 或其下的 MindDock/，见 resolveLegacyDataRoot）
    const oldVaultRoot = readLegacyVaultRoot(legacyDir);
    const mdRoot =
      oldVaultRoot && fs.existsSync(oldVaultRoot) ? resolveLegacyDataRoot(oldVaultRoot) : DEFAULT_NEW_ROOT;
    try {
      const layout = layoutOf(mdRoot);
      moveLegacyData(legacyDir, userData, layout);
      fs.rmSync(legacyDir, { recursive: true, force: true });
      // 兼容旧截图路径：旧 vault 内 MindDock/截图 → 数据目录/截图（消除双层 MindDock，截图升到顶层）
      const oldShot = path.join(mdRoot, 'MindDock', '截图');
      if (fs.existsSync(oldShot)) mergeInto(oldShot, layout.shotDir);
      try {
        const leftover = path.join(mdRoot, 'MindDock');
        if (fs.existsSync(leftover) && fs.readdirSync(leftover).length === 0) fs.rmdirSync(leftover);
      } catch {
        /* 清理失败不致命 */
      }
      // 根下散落笔记/笔记本归入 全部笔记/
      moveNotesIntoVault(mdRoot, layout.vaultDir);
      pf = { mdRoot };
      writePointer(userData, pf);
      return layout;
    } catch (e) {
      // 迁移失败（如目标目录权限不足、被占用）绝不阻断启动：已搬走的内容留在原地，
      // 回退到默认数据目录并记录，下次启动可在设置里改选数据目录。
      console.error('[dataRoot] 旧数据迁移失败，已回退到默认数据目录：', e);
      pf = { mdRoot: DEFAULT_NEW_ROOT };
      writePointer(userData, pf);
    }
  }

  if (!pf) {
    // 全新用户：默认数据目录（FirstRun 可改选，改选后经 vaultInit 写指针）
    pf = { mdRoot: DEFAULT_NEW_ROOT };
    writePointer(userData, pf);
  }

  // 目录迁移的剩余步骤：笔记已由 vault.migrateTo 搬入新根；这里搬程序数据与顶层用户目录
  // 旧数据目录保留为备份（复制即备份语义，与设置页提示一致），不再删除
  if (pf.pendingFrom && path.resolve(pf.pendingFrom) !== path.resolve(pf.mdRoot)) {
    const from = pf.pendingFrom;
    const sysTo = path.join(pf.mdRoot, SYS_DIR_NAME);
    // 已是 系统/ 布局 → 整目录并入；同时兼容 v4.2 平铺的程序目录
    mergeInto(path.join(from, SYS_DIR_NAME), sysTo);
    for (const name of FLAT_SYSTEM_DIRS) mergeInto(path.join(from, name), path.join(sysTo, name));
    // 数据目录顶层的用户可见目录（密钥/导航/保险库/待办/截图）
    for (const name of USER_DIR_NAMES) mergeInto(path.join(from, name), path.join(pf.mdRoot, name));
    delete pf.pendingFrom;
    writePointer(userData, pf);
  }

  if (!fs.existsSync(pf.mdRoot)) fs.mkdirSync(pf.mdRoot, { recursive: true });
  const layout = layoutOf(pf.mdRoot);
  // 根下散落笔记归入 全部笔记/（v4.2「全部笔记」结构一次性升级；已存在则跳过）
  moveNotesIntoVault(layout.mdRoot, layout.vaultDir);
  return layout;
}

/** 目录迁移第二步的入口（vault_migrate 成功后调用）：写新指针 + pendingFrom（重启搬程序数据） */
export function setPendingMigration(userData: string, newMdRoot: string, oldMdRoot: string): void {
  const pf = readPointer(userData) ?? { mdRoot: newMdRoot };
  pf.mdRoot = newMdRoot;
  if (path.resolve(newMdRoot) === path.resolve(oldMdRoot)) delete pf.pendingFrom; // 原地迁移无需搬
  else pf.pendingFrom = oldMdRoot;
  writePointer(userData, pf);
}

/** 首启/改选数据目录（vaultInit）：写指针并返回布局 */
export function initDataRoot(userData: string, chosenDir: string, nestedMindDock: boolean): DataLayout {
  const mdRoot = nestedMindDock ? path.join(chosenDir, 'MindDock') : chosenDir;
  fs.mkdirSync(mdRoot, { recursive: true });
  writePointer(userData, { mdRoot });
  return layoutOf(mdRoot);
}
