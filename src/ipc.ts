// 渲染进程 API 封装：类型化 invoke + 错误展开
async function unpack<T>(p: Promise<unknown>): Promise<T> {
  const r = (await p) as T | { __error: string };
  if (r && typeof r === 'object' && '__error' in r) {
    throw new Error((r as { __error: string }).__error);
  }
  return r as T;
}

export async function call<T>(cmd: string, args?: unknown): Promise<T> {
  return unpack<T>(window.api.invoke(cmd, args));
}

export interface DirEntry {
  name: string;
  relPath: string;
  kind: 'folder' | 'note' | 'file';
  /** 修改时间/字节量（文件与笔记；v4.1.1 列表日期/大小展示用） */
  mtime?: number;
  size?: number;
}

// 可直接在右侧编辑器打开的文本条目（md 为 note；txt 等纯文本 file 也走编辑器而非只读预览）
export function isTextEntry(kind: DirEntry['kind'], relPath: string): boolean {
  if (kind === 'note') return true;
  if (kind !== 'file') return false;
  const ext = relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase();
  return ext === 'txt';
}

export interface SyncStatusT {
  state: string;
  lastTime: number;
  error: string | null;
}

export interface VaultStatus { initialized: boolean; root: string; noteCount: number; folderCount: number; resourceCount: number; conflicts?: number }
export interface SyncStatus { state: string; lastTime: number; error: string | null }

// 工作台应用条目（与 Dock DockAppInfo 同构：id = 路径 sha1）
export interface PadAppT {
  id: string;
  name: string;
  path: string;
  /** 分类 = 来源文件夹下的第一层子文件夹名 */
  group: string;
  target?: string;
}

// 应用级设置（壳层偏好，主进程 app-settings.json；与引擎 sync.* 分工）
export type ThemePref = 'light' | 'dark' | 'system';
export interface AppSettingsT {
  theme: ThemePref;
  autoSyncSec: number;
  autoSyncOnOutgoing: boolean;
  enableGlobalHotkeys: boolean;
  /** 长截图：框选后自动向下滚动（鼠标移开即暂停，滚到底自动保存） */
  scrollAuto: boolean;
  /** MCP 服务：让其它 Agent 经 MCP 读写笔记（仅本机回环 + 访问令牌） */
  mcpEnabled: boolean;
  mcpPort: number;
  /** MCP 只读：写入类工具一律拒绝 */
  mcpReadOnly: boolean;
}

/** MCP 服务状态（与主进程 services/mcpServer 同构） */
export interface McpStatusT {
  /** 设置里的开关 */
  enabled: boolean;
  /** 服务是否真的在监听（被占用等情况下 enabled 但未运行） */
  running: boolean;
  port: number;
  /** 实际监听地址（未运行为 null） */
  url: string | null;
  /** 访问令牌（本机设置页展示 / 复制用；不出本机） */
  token: string;
  readOnly: boolean;
  /** 令牌是否经 safeStorage 加密落盘（false = 系统密钥环不可用，重启后会换新令牌） */
  tokenPersistent: boolean;
  /** 端口改过但还没重启 MindDock（重启后生效），设置页据此提示 */
  pendingPort: boolean;
  error: string | null;
}

// 待办/卡片条目（与 shared/types.ts 对应，渲染侧独立声明避免跨进程类型耦合）
export interface TodoRowT { relPath: string; line: number; text: string; done: boolean; due: string | null }

// —— 保险库 / 凭据（与主进程 services/vaultStore 同构）——
export interface VaultFieldT { k: string; v: string; secret: boolean }
/** AI 解析出的凭据条目（lockbox_ai_parse_md 返回 / lockbox_ai_import_items 接收） */
export interface VaultEntryT {
  id: string;
  title: string;
  group: string;
  fields: VaultFieldT[];
  notes: string;
  /** 凭据类型（shared/vaultKinds 的 id）；缺省 = 按字段推断 */
  kind?: string;
  createdAt: number;
  updatedAt: number;
}

/** 保险库里的文件（.md.enc 已按主口令加密）；group = 所属文件分组，缺省「未分组」 */
export interface VaultFileT {
  name: string;
  file: string;
  encrypted: boolean;
  size: number;
  group?: string;
}
export interface VaultMailT { host: string; port: number; security: 'ssl' | 'starttls' | 'plain'; user: string; from?: string }
export interface VaultStatusT {
  configured: boolean;
  unlocked: boolean;
  /** 不加密模式（v4.5）：凭据文件明文落盘、没有主口令（unlocked 恒为 true） */
  plain: boolean;
  /** 经找回码解锁、尚未设置新主口令 */
  mustSetPasscode: boolean;
  email: string | null;
  mailReady: boolean;
  until: number | null;
  /** 能解开的凭据条数（= 卡片数） */
  entryCount: number | null;
  /** 解不开的旧条目文件数（保险库重新初始化前写入的，只能清除） */
  orphanEntries: number | null;
  /** 已开启 Windows Hello（指纹 / 人脸 / PIN）快捷解锁 */
  helloEnabled: boolean;
}

export interface UpdaterStatusT {
  supported: boolean;
  state: 'unsupported' | 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error';
  currentVersion: string;
  version: string | null;
  percent: number;
  message: string | null;
  lastCheck: number | null;
}

export const api = {
  appInfo: () => call<{ version: string; platform: string; dataDir: string }>('app_info'),
  updaterStatus: () => call<UpdaterStatusT>('updater_status'),
  updaterCheck: () => call<UpdaterStatusT>('updater_check'),
  updaterInstall: () => call<{ ok: boolean; error?: string }>('updater_install'),
  vaultStatus: () => call<{ initialized: boolean; root: string; noteCount: number; folderCount: number; resourceCount: number; conflicts?: number }>('vault_status'),
  vaultChooseDir: () => call<string | null>('vault_choose_dir'),
  vaultInit: (root: string) => call<{ initialized: boolean; root: string; noteCount: number }>('vault_init', { root }),
  vaultList: (relPath: string) => call<{ entries: DirEntry[] }>('vault_list', { relPath }),
  noteRead: (relPath: string) => call<string>('note_read', { relPath }),
  noteCreate: (parent: string, title: string, body = '') => call<{ relPath: string }>('note_create', { parent, title, body }),
  noteSave: (relPath: string, body: string) => call<{ ok: boolean }>('note_save', { relPath, body }),
  noteRename: (relPath: string, title: string) => call<{ relPath: string }>('note_rename', { relPath, title }),
  noteDelete: (relPath: string) => call<{ ok: boolean }>('note_delete', { relPath }),
  folderCreate: (parent: string, title: string) => call<{ relPath: string }>('folder_create', { parent, title }),
  folderRename: (relPath: string, title: string) => call<{ relPath: string }>('folder_rename', { relPath, title }),
  folderDelete: (relPath: string) => call<{ ok: boolean }>('folder_delete', { relPath }),
  // 导入外部文件 / 文件夹到笔记本目录（拖 / 粘贴到目录树的某个笔记本）：同名不覆盖，自动改成 -2 / -3；返回落地的相对路径
  importExternal: (paths: string[], target: string) => call<{ ok: boolean; imported: string[] }>('import_external', { paths, target }),
  // 在主窗口执行一次「粘贴」（目录树右键「粘贴文件到这里」）：页面照常收到 paste 事件并落到当前目录
  mainPaste: () => call<{ ok: boolean }>('main_paste'),
  fileDelete: (relPath: string) => call<{ ok: boolean }>('file_delete', { relPath }),
  fileRename: (relPath: string, title: string) => call<{ relPath: string }>('file_rename', { relPath, title }),
  vaultMove: (relPath: string, newParent: string) => call<{ relPath: string }>('vault_move', { relPath, newParent }),
  fileReveal: (relPath: string) => call<{ ok: boolean }>('file_reveal', { relPath }),
  fileRead: (relPath: string) => call<{ base64: string; size: number; name: string }>('file_read', { relPath }),
  fileOpenLocal: (relPath: string) => call<{ ok: boolean; error: string | null }>('file_open_local', { relPath }),
  // —— 内联媒体：选文件（pick：true/'image' 仅图片，'file' 任意文件）；文件一律放进这篇笔记的附件层级（<笔记名>.assets）；
  //    粘贴/拖入（images 强制按图片；files 按扩展名分流），返回可直接插入的 md 片段 ——
  mediaInsert: (
    noteRelPath: string,
    opts: { pick: true | 'image' | 'file' } | { images: { name: string; b64: string }[] } | { files: { name: string; b64: string }[] },
  ) => call<{ snippets: string[] }>('media_insert', { noteRelPath, ...opts }),
  // 笔记内图片读取（相对笔记目录/相对 vault 根，允许越界到数据目录根：截图/ 在 vault 上一级）
  mediaRead: (src: string) => call<{ base64: string; mime: string }>('media_read', { src }),
  search: (query: string) => call<{ hits: { relPath: string; title: string; snippet: string }[] }>('search', { query }),
  // —— 私密笔记本（口令锁）——
  privateFoldersGet: () => call<{ list: string[] }>('private_folders_get'),
  privateFoldersSet: (relPath: string, on: boolean) => call<{ list: string[] }>('private_folders_set', { relPath, on }),
  // —— 版本管理（笔记历史）——
  noteEngineId: (relPath: string) => call<{ id: string | null }>('note_engine_id', { relPath }),
  noteRevisions: (id: string) => call<{ revs: { id: string; time: number }[] }>('note_revisions', { id }),
  noteRevisionBody: (id: string, index: number) => call<{ title: string; body: string }>('note_revision_body', { id, index }),
  noteRestoreRevision: (id: string, reverseIndex: number) => call<{ ok: boolean }>('note_revision_restore', { id, reverseIndex }),
  syncConfigure: (targetId: number, config: Record<string, string>) => call<{ ok: boolean }>('sync_configure', { targetId, config }),
  syncNow: () => call<{ ok: boolean; error: string | null }>('sync_now'),
  syncStatus: () => call<SyncStatusT>('sync_status'),
  syncConfigGet: () => call<{ targetId: number; path: string; username: string }>('sync_config_get'),
  syncTargets: () => call<{ none: number; filesystem: number; joplinServer: number }>('sync_targets'),
  // —— 应用设置 + 数据目录迁移（v4.1 设置面板）——
  settingsGet: () => call<AppSettingsT>('settings_get'),
  settingsSet: (patch: Partial<AppSettingsT>) => call<AppSettingsT>('settings_set', { patch }),
  vaultMigrate: (root: string) => call<{ files: number; bytes: number; root: string; noteCount: number }>('vault_migrate', { root }),
  // —— 保险库 / 凭据：主口令派生密钥加密落盘；解锁状态由主进程强制校验 ——
  lockboxStatus: () => call<VaultStatusT>('lockbox_status'),
  lockboxSetup: (input: { passcode: string; email: string; mail: VaultMailT | null; mailPassword: string | null; plain?: boolean }) =>
    call<
      | { ok: true; recoveryCode: string; mailed: boolean; mailError?: string; encryptedFiles?: number; encryptFailed?: number }
      | { ok: false; error: string }
    >('lockbox_setup', input),
  // 切换存储方式（v4.5）：on=true 改成不加密（文件明文、无口令）；on=false 改回加密（要重新给主口令 / 找回邮箱 / 发信邮箱）
  lockboxSetPlain: (input: { on: boolean; passcode?: string; email?: string; mail?: VaultMailT | null; mailPassword?: string | null }) =>
    call<{ ok: boolean; error?: string; filesConverted?: number; filesFailed?: number; entriesConverted?: number; recoveryCode?: string; mailed?: boolean; mailError?: string }>('lockbox_set_plain', input),
  // 不加密 → 加密（保留原设置）：用原主口令解回原数据密钥、重新加密明文条目/分组；原找回邮箱与找回码保持不变
  lockboxRestoreEncrypted: (passcode: string) =>
    call<{ ok: boolean; error?: string; entriesConverted?: number }>('lockbox_restore_encrypted', { passcode }),
  // encryptedFiles / encryptFailed：解锁的同时主进程把凭据文件夹里的明文按主口令加密的个数（失败 = 明文保持原样）
  lockboxUnlock: (passcode: string) => call<{ ok: boolean; error?: string; until?: number; encryptedFiles?: number; encryptFailed?: number }>('lockbox_unlock', { passcode }),
  lockboxRecover: (code: string) => call<{ ok: boolean; error?: string; until?: number }>('lockbox_recover', { code }),
  lockboxLock: () => call<{ ok: boolean }>('lockbox_lock'),
  // —— Windows Hello（指纹 / 人脸 / PIN）本机快捷解锁 ——
  lockboxHelloAvailable: () => call<{ available: boolean }>('lockbox_hello_available'),
  lockboxHelloEnable: () => call<{ ok: boolean; error?: string }>('lockbox_hello_enable'),
  lockboxHelloDisable: () => call<{ ok: boolean }>('lockbox_hello_disable'),
  lockboxHelloUnlock: () =>
    call<{ ok: boolean; error?: string; until?: number; encryptedFiles?: number; encryptFailed?: number }>('lockbox_hello_unlock'),
  // reencrypted / reencryptFailed：改口令后文件保险库里跟着换成新口令的加密文件个数
  lockboxSetPasscode: (passcode: string) => call<{ ok: boolean; error?: string; reencrypted?: number; reencryptFailed?: number }>('lockbox_set_passcode', { passcode }),
  lockboxRecoveryCode: () => call<{ code: string | null }>('lockbox_recovery_code'),
  lockboxMailGet: () => call<{ mail: VaultMailT | null; email: string; passwordSaved: boolean } | null>('lockbox_mail_get'),
  lockboxMailSet: (input: { email?: string; mail?: VaultMailT; mailPassword?: string | null }) =>
    call<{ ok: boolean; error?: string }>('lockbox_mail_set', input),
  lockboxResendRecovery: (mailPassword?: string) =>
    call<{ ok: boolean; error?: string; cooldownSec?: number }>('lockbox_resend_recovery', mailPassword ? { mailPassword } : {}),
  lockboxList: () => call<VaultEntryT[]>('lockbox_list'),
  lockboxRead: (id: string) => call<VaultEntryT>('lockbox_read', { id }),
  lockboxWrite: (entry: { id?: string; title: string; group?: string; fields: VaultFieldT[]; notes?: string; kind?: string }) =>
    call<VaultEntryT>('lockbox_write', { entry }),
  lockboxDelete: (id: string) => call<{ ok: boolean }>('lockbox_delete', { id }),
  lockboxGroupRename: (from: string, to: string) => call<{ count: number }>('lockbox_group_rename', { from, to }),
  lockboxGroupDelete: (group: string) => call<{ count: number }>('lockbox_group_delete', { group }),
  // 分组名单（含空分组）与新建分组：建组只登记名字，不需要新增凭据
  lockboxGroups: () => call<string[]>('lockbox_groups'),
  lockboxGroupCreate: (name: string) => call<{ name: string; created: boolean }>('lockbox_group_create', { name }),
  // 重新扫描凭据源文件夹（保险库\凭据\*.md）：确定性解析导入新条目（同名跳过，不用 AI）
  lockboxRescanSource: () => call<{ imported: number; skipped: number; files: number }>('lockbox_rescan_source'),
  // 清除解不开的旧凭据记录：只删确认解不开的条目文件，可读条目与文件卡片不动
  lockboxPurgeOrphans: () => call<{ removed: number; kept: number }>('lockbox_purge_orphans'),
  // —— 文件保险库：保险库\凭据\<分组>\<name>.md.enc（一个分组一个子文件夹，按主口令加密，openssl 兼容） ——
  lockboxFiles: () => call<VaultFileT[]>('lockbox_files'),
  // 单个文件的全文（打开详情时才取）
  lockboxFileRead: (file: string) => call<{ text: string }>('lockbox_file_read', { file }),
  // 全部文件的卡片摘要（每个文件开头一段；主进程里同一解锁会话只解密一次）。errors = 解不开的文件 → 原因
  lockboxFilePreviews: () => call<{ heads: Record<string, string>; errors: Record<string, string> }>('lockbox_file_previews'),
  // 按内容搜索（在主进程里查，全文不出主进程）：返回内容里含关键词的文件相对路径；文件名 / 分组由界面自己过滤
  lockboxFileSearch: (q: string) => call<{ files: string[] }>('lockbox_file_search', { q }),
  lockboxFileEncrypt: (file: string, keepPlain = true) => call<{ ok: boolean; file: string }>('lockbox_file_encrypt', { file, keepPlain }),
  // 把文件移到分组（= 换子文件夹）：group 传 null/空/「未分组」= 回到未分组；返回移动后的相对路径
  lockboxFileSetGroup: (file: string, group: string | null) => call<{ file: string; group: string }>('lockbox_file_set_group', { file, group }),
  // 删除文件分组：组内文件回到「未分组」，删掉空文件夹（文件一个都不删）
  lockboxFileGroupDelete: (name: string) => call<{ cleared: number }>('lockbox_file_group_delete', { name }),
  // 全部明文按主口令加密并删除明文（逐个解密校验后才删）；failed = 校验没过、明文原样保留的文件名
  lockboxFileEncryptAll: () => call<{ ok: boolean; count: number; removed?: number; failed?: string[] }>('lockbox_file_encrypt_all'),
  // 导入文件到保险库（系统对话框多选）：.md / .txt 当文本按主口令加密入库，.md.enc 原样入库；原文件不动，重名自动改名；group 可指定分组
  lockboxFileImport: (group?: string | null) =>
    call<{ ok: boolean; canceled?: boolean; imported: { name: string; file: string }[]; failed: { file: string; error: string }[] }>('lockbox_file_import', {
      group: group ?? '',
    }),
  // 按已知路径导入保险库（笔记本树里把文件拖 / 粘贴到保险库时用）：不弹对话框，同样按主口令加密入库
  lockboxFileImportPaths: (paths: string[], group?: string | null) =>
    call<{ ok: boolean; canceled?: boolean; imported: { name: string; file: string }[]; failed: { file: string; error: string }[] }>('lockbox_file_import_paths', {
      paths,
      group: group ?? '',
    }),
  lockboxFileDelete: (file: string) => call<{ ok: boolean }>('lockbox_file_delete', { file }),
  // —— 在笔记本里直接查看 / 编辑凭据文档 ——
  // 保存：内容由主进程按主口令加密后写回（先写临时文件、解密校验一致才顶替旧文件；明文不落盘）；返回实际路径
  lockboxFileWrite: (file: string, text: string) => call<{ ok: boolean; file: string }>('lockbox_file_write', { file, text }),
  // 新建一份凭据文档到某个分组（空 / 「未分组」= 不分组），重名自动加 -2；返回相对路径
  lockboxFileCreate: (group: string | null, name: string, text = '') =>
    call<{ ok: boolean; file: string }>('lockbox_file_create', { group: group ?? '', name, text }),
  // 凭据文档改名（同一个分组内）；目标重名会报错
  lockboxFileRename: (file: string, name: string) => call<{ ok: boolean; file: string }>('lockbox_file_rename', { file, name }),
  // 选择一个文本文件读入（SSH 私钥等）：用户经系统对话框挑选，返回文件名与文本
  lockboxReadTextFile: (title?: string) => call<{ canceled: boolean; name?: string; text?: string }>('lockbox_read_text_file', { title }),
  mailTest: (mail: VaultMailT, password: string, to?: string) => call<{ ok: boolean; error?: string }>('mail_test', { mail, password, to }),
  aiConfigGet: () => call<{ config: { baseUrl: string; model: string; temperature: number; maxRounds: number; allowWrite: boolean; systemExtra: string }; hasKey: boolean; keyHint: string | null }>('ai_config_get'),
  // AI 会话历史（v4.2：按日期落盘 AI/会话/，重启可查）
  aiHistoryGet: (date?: string) => call<{ entries: { ts: number; role: string; text: string }[] }>('ai_history_get', { date }),
  aiHistoryAppend: (entry: { ts: number; role: string; text: string }) => call<{ ok: boolean }>('ai_history_append', { entry }),
  aiConfigSet: (config: Record<string, unknown>) => call<{ ok: boolean }>('ai_config_set', { config }),
  aiKeySet: (key: string) => call<{ ok: boolean }>('ai_key_set', { key }),
  aiKeyClear: () => call<{ ok: boolean }>('ai_key_clear'),
  aiSend: (sessionId: string, text: string) => call<{ ok: boolean; error?: string; undoIds?: string[] }>('ai_send', { sessionId, text }),
  aiStop: () => call<{ ok: boolean }>('ai_stop'),
  // —— MCP 服务：其它 Agent 经 MCP 读写笔记（加密内容不在范围内）——
  mcpStatus: () => call<McpStatusT>('mcp_status'),
  // 改 MCP 设置并立即生效（开 / 关、端口、只读）；返回最新状态
  mcpSet: (patch: { enabled?: boolean; port?: number; readOnly?: boolean }) => call<McpStatusT>('mcp_set', patch),
  // 重新生成访问令牌（旧令牌立即失效；已接入的 Agent 需更新配置）
  mcpTokenRegenerate: () => call<McpStatusT>('mcp_token_regenerate'),
  cardsDragStart: (kind: string) => call<{ ok: boolean }>('cards_drag_start', { kind }),
  cardsDragMove: (kind: string, dx: number, dy: number) => call<{ ok: boolean }>('cards_drag_move', { kind, dx, dy }),
  cardsDragEnd: (kind: string) => call<{ ok: boolean }>('cards_drag_end', { kind }),
  cardsExpandToggle: (kind: string) => call<{ ok: boolean; expanded: boolean }>('cards_expand_toggle', { kind }),
  cardsSetLocked: (kind: string, locked: boolean) => call<{ ok: boolean }>('cards_set_locked', { kind, locked }),
  dockScan: () => call<{ id: string; name: string; path: string; group: string; target?: string }[]>('dock_scan'),
  dockIcons: (paths: string[]) => call<{ icons: Record<string, string> }>('dock_icons', { paths }),
  dockToggle: (path: string, maximized = false) => call<{ action: 'launched' | 'minimized' | 'restored' }>('dock_toggle', { path, maximized }),
  dockRunning: (names: string[] = []) =>
    call<{ names: string[]; procs: { name: string; pid: number; path?: string }[] }>('dock_running', { names }),
  dockReveal: (path: string) => call<{ ok: boolean }>('dock_reveal', { path }),
  dockAutoHide: (hidden: boolean) => call<{ ok: boolean; hidden: boolean }>('dock_autohide', { hidden }),
  dockSetInteractive: (flag: boolean) => unpack<{ ok: boolean; interactive: boolean }>(window.api.dockSetInteractive(flag)),
  // Dock「替代任务栏」（WorkTop replaceTaskbar）：隐藏 Shell_TrayWnd，Dock 按整屏 + 边距 0 定位；关闭 Dock / 退出时主进程自动恢复
  dockReplaceTaskbar: (on: boolean) => call<{ ok: boolean; on: boolean; visible: boolean }>('dock_replace_taskbar', { on }),
  // Dock 玻璃底板：主进程取底板下方的壁纸，模糊并与冰蓝白着色混合（PNG dataURL）；null = 不可用
  dockWallpaperBlur: (req: { left: number; top: number; w: number; h: number; theme: 'light' | 'dark' }) =>
    call<{ ok: boolean; url: string | null; screenRect: { x: number; y: number; w: number; h: number } | null }>(
      'dock_wallpaper_blur',
      req,
    ),
  mainOpen: () => call<{ ok: boolean }>('main_open'),
  mainOpenSettings: () => call<{ ok: boolean }>('main_open_settings'),
  // —— 主窗口控制（无边框标题栏的自绘按钮）——
  mainWindowMinimize: () => call<{ ok: boolean }>('main_window_minimize'),
  mainWindowToggleMax: () => call<{ ok: boolean; maximized: boolean }>('main_window_toggle_max'),
  mainWindowClose: () => call<{ ok: boolean }>('main_window_close'),
  // —— 应用导航 / 网站导航（全屏 Launchpad）+ 文件夹来源（子文件夹自动分类）——
  launchpadOpen: (kind: 'apps' | 'nav' | 'keys') => call<{ ok: boolean }>('main_open_launch', { kind }),
  mainWindowRestore: () => call<{ ok: boolean }>('main_window_restore'),
  padGetSource: () => call<{ root: string }>('pad_get_source'),
  padChooseSource: () => call<{ root: string; apps: PadAppT[] } | null>('pad_choose_source'),
  padSetSource: (root: string) => call<{ root: string; apps: PadAppT[] }>('pad_set_source', { root }),
  padScanSource: () => call<{ root: string; apps: PadAppT[] }>('pad_scan_source'),
  // 应用导航编辑（真实文件层）
  padRenameGroup: (root: string, from: string, to: string) => call<{ ok: boolean }>('pad_rename_group', { root, from, to }),
  padAddGroup: (root: string, name: string) => call<{ ok: boolean }>('pad_add_group', { root, name }),
  padDeleteGroup: (root: string, name: string) => call<{ ok: boolean }>('pad_delete_group', { root, name }),
  padMoveApp: (root: string, appPath: string, toGroup: string) => call<{ ok: boolean }>('pad_move_app', { root, appPath, toGroup }),
  padTrashApp: (appPath: string) => call<{ ok: boolean }>('pad_trash_app', { appPath }),
  padAddApp: (root: string, group: string) => call<{ added: number }>('pad_add_app', { root, group }),
  padRenameApp: (appPath: string, newName: string) => call<{ ok: boolean }>('pad_rename_app', { appPath, newName }),
  // 网站导航编辑（书签导入 + 分组/链接 CRUD）
  siteGroupsGet: () => call<{ groups: { title: string; links: { label: string; url: string }[] }[] }>('site_groups_get'),
  siteGroupsSet: (groups: { title: string; links: { label: string; url: string }[] }[]) =>
    call<{ ok: boolean; groups: { title: string; links: { label: string; url: string }[] }[] }>('site_groups_set', { groups }),
  siteImportHtml: () =>
    call<{ imported: number; error?: string; groups: { title: string; links: { label: string; url: string }[] }[] }>('site_import_html'),
  // 一键导入：主进程自动发现 Chrome/Edge 各 profile 的原生 Bookmarks，免手动选文件
  siteImportAuto: () =>
    call<{
      imported: number;
      error?: string;
      sources: string[];
      groups: { title: string; links: { label: string; url: string }[] }[];
    }>('site_import_auto'),
  // 一键清空全部网站分组与书签（重新导入用）
  siteClear: () => call<{ ok: boolean; groups: { title: string; links: { label: string; url: string }[] }[] }>('site_clear'),
  // 批量获取站点 favicon（完整 dataURL，按 hostname 键）；主进程磁盘缓存于 dataDir/site-favicons/。
  // 只返回已缓存的（立即）；pending = 正在后台抓取的网站，抓到后经 site-favicon-ready 事件送达
  siteFavicons: (hosts: string[]) => call<{ icons: Record<string, string>; pending: string[] }>('site_favicons', { hosts }),
  // 网站导航背景图（自定义；未设置时页面用与应用导航一致的冰蓝玻璃样式）
  siteBgGet: () => call<{ dataUrl: string | null }>('site_bg_get'),
  siteBgChoose: () => call<{ ok: boolean; canceled?: boolean; error?: string; dataUrl: string | null }>('site_bg_choose'),
  siteBgClear: () => call<{ ok: boolean; dataUrl: null }>('site_bg_clear'),
  // 保险库文件（AES-256-GCM 透明加密，存 数据目录/保险库/）
  safeList: () => call<{ entries: { name: string; bytes: number; mtime: number }[]; available: boolean }>('safe_list'),
  safeWrite: (name: string, dataB64: string) => call<{ ok: boolean; error?: string }>('safe_write', { name, dataB64 }),
  safeRead: (name: string) => call<{ dataB64?: string; error?: string }>('safe_read', { name }),
  safeDelete: (name: string) => call<{ ok: boolean }>('safe_delete', { name }),
  appQuit: () => call<{ ok: boolean }>('app_quit'),
  // Dock「＋添加」：系统对话框选 .exe/.lnk/.url；取消 → null
  dockAdd: () => call<{ id: string; name: string; path: string; group: string; target?: string } | null>('dock_add'),
  cardsResize: (kind: string, w: number, h: number, position?: 'bottom' | 'left' | 'right' | 'top') =>
    call<{ ok: boolean }>('card_resize', { kind, w, h, position }),
  openExternal: (url: string) => call<{ ok: boolean }>('open_external', { url }),
  clipboard: (text: string) => call<{ ok: boolean }>('clipboard_write', { text }),
  // —— 卡片系统（M6）——
  cardsOpen: (kind: string) => call<{ ok: boolean }>('cards_open', { kind }),
  cardsClose: (kind: string) => call<{ ok: boolean }>('cards_close', { kind }),
  cardsGetLayout: () => call<Record<string, { x: number; y: number; w: number; h: number }>>('cards_get_layout'),
  cardsSetLayout: (rects: Record<string, { x: number; y: number; w: number; h: number }>) => call<{ ok: boolean }>('cards_set_layout', { rects }),
  cardsTodoList: () => call<{ rows: TodoRowT[] }>('cards_todo_list'),
  cardsTodoToggle: (relPath: string, line: number) => call<{ ok: boolean }>('cards_todo_toggle', { relPath, line }),
  cardsTodoAdd: (text: string, due?: string) => call<{ ok: boolean; relPath?: string }>('cards_todo_add', { text, due }),
  cardsNavGroups: () => call<{ groups: { title: string; links: { label: string; url: string }[] }[] }>('cards_nav_groups'),
  cardsOpenNote: (relPath: string) => call<{ ok: boolean }>('cards_open_note', { relPath }),
  aiUndo: (undoId: string) => call<string>('ai_undo', { undoId }),
  ocrImage: (pngBase64: string) => call<{ text: string; lang: string }>('ocr_image', { pngBase64 }),
  // —— 截图套件（M10）——
  snipStart: () => call<{ ok: boolean }>('snip_start'),
  snipBackground: () => call<{ pngBase64: string; width: number; height: number; scaleFactor: number } | null>('snip_background'),
  snipFinish: (args: { pngBase64: string; pin?: boolean; noteRelPath?: string }) =>
    call<{ relPath?: string; pinned?: boolean; noteAppended?: boolean }>('snip_finish', args),
  snipCancel: () => call<{ ok: boolean }>('snip_cancel'),
  snipGrabRegion: (rect: { x: number; y: number; w: number; h: number }) => call<{ pngBase64: string }>('snip_grab_region', { rect }),
  snipCopyImage: (pngBase64: string) => call<{ ok: boolean }>('snip_copy_image', { pngBase64 }),
  snipSaveAs: (pngBase64: string, defaultName: string) => call<{ ok: boolean; canceled?: boolean; filePath?: string }>('snip_save_as', { pngBase64, defaultName }),
  // 长截图：先框选区域（scroll_start 开选区窗）→ scroll_begin 开始定时抓取选区 → 渲染页就绪 → 完成（落 数据目录/截图/）/ 取消
  scrollStart: () => call<{ ok: boolean }>('scroll_start'),
  scrollBegin: (rect: { x: number; y: number; width: number; height: number }) =>
    call<{ ok: boolean; error?: string }>('scroll_begin', { rect }),
  scrollReady: () => call<{ ok: boolean }>('scroll_ready'),
  scrollFinish: (pngBase64: string) => call<{ relPath?: string }>('scroll_finish', { pngBase64 }),
  scrollStop: () => call<{ ok: boolean }>('scroll_stop'),
  // 长截图自动滚动：开关（随设置持久化，下次沿用）/ 继续（光标放回选区中心）/ 暂停（仅本次会话；stitch = 拼接没接上）
  scrollSetAuto: (auto: boolean) => call<{ ok: boolean; auto: boolean; paused: boolean }>('scroll_set_auto', { auto }),
  scrollResume: () => call<{ ok: boolean }>('scroll_resume'),
  scrollPause: (reason: 'user' | 'stitch' = 'user') => call<{ ok: boolean }>('scroll_pause', { reason }),
  pinImage: (id: string) => call<{ pngBase64: string } | null>('pin_image', { id }),
  pinResize: (id: string, width: number, height: number) => call<{ ok: boolean }>('pin_resize', { id, width, height }),
  pinSetOpacity: (id: string, opacity: number) => call<{ ok: boolean }>('pin_set_opacity', { id, opacity }),
  pinClose: (id: string) => call<{ ok: boolean }>('pin_close', { id }),
};
