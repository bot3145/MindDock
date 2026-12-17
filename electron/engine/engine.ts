// 引擎层单例（M2 核心）：@joplin/lib 在 Electron main 进程的最小化初始化（app-cli 模式精简版）
// 红线：不修改 @joplin/lib；UI 经 IPC 访问本层；数据库可删除重建（索引层红线）。
import path from 'node:path';
import fs from 'node:fs';
import { d } from './interop';
import * as SettingNS from '@joplin/lib/models/Setting';
const Setting = d(SettingNS);
import * as BaseModelNS from '@joplin/lib/BaseModel';
const BaseModel = d(BaseModelNS);
import * as JoplinDatabaseNS from '@joplin/lib/JoplinDatabase';
const JoplinDatabase = d(JoplinDatabaseNS);
import * as FolderNS from '@joplin/lib/models/Folder';
const Folder = d(FolderNS);
import * as NoteNS from '@joplin/lib/models/Note';
const Note = d(NoteNS);
import * as ResourceNS from '@joplin/lib/models/Resource';
const Resource = d(ResourceNS);
import * as BaseItemNS from '@joplin/lib/models/BaseItem';
const BaseItem = d(BaseItemNS);
import { reg } from '@joplin/lib/registry';
import { loadKeychainServiceAndSettings } from '@joplin/lib/services/SettingUtils';
import * as TagNS from '@joplin/lib/models/Tag';
const Tag = d(TagNS);
import * as NoteTagNS from '@joplin/lib/models/NoteTag';
const NoteTag = d(NoteTagNS);
import * as MasterKeyNS from '@joplin/lib/models/MasterKey';
const MasterKey = d(MasterKeyNS);
import * as RevisionNS from '@joplin/lib/models/Revision';
import * as E2eeUtilsNS from '@joplin/lib/services/e2ee/utils';
import * as SyncInfoUtilsNS from '@joplin/lib/services/synchronizer/syncInfoUtils';
const Revision = d(RevisionNS);
const E2eeUtils = d(E2eeUtilsNS);
import * as KeychainServiceDriverDummyNS from '@joplin/lib/services/keychain/KeychainServiceDriver.dummy';
const KeychainServiceDriverDummy = d(KeychainServiceDriverDummyNS);
import * as SyncTargetRegistryNS from '@joplin/lib/SyncTargetRegistry';
const SyncTargetRegistry = d(SyncTargetRegistryNS);
import * as SyncTargetNoneNS from '@joplin/lib/SyncTargetNone';
const SyncTargetNone = d(SyncTargetNoneNS);
import * as SyncTargetFilesystemNS from '@joplin/lib/SyncTargetFilesystem';
const SyncTargetFilesystem = d(SyncTargetFilesystemNS);
import * as SyncTargetJoplinServerNS from '@joplin/lib/SyncTargetJoplinServer';
const SyncTargetJoplinServer = d(SyncTargetJoplinServerNS);
import * as SyncTargetOneDriveNS from '@joplin/lib/SyncTargetOneDrive';
const SyncTargetOneDrive = d(SyncTargetOneDriveNS);
import * as SyncTargetNextcloudNS from '@joplin/lib/SyncTargetNextcloud';
const SyncTargetNextcloud = d(SyncTargetNextcloudNS);
import * as SyncTargetWebDAVNS from '@joplin/lib/SyncTargetWebDAV';
const SyncTargetWebDAV = d(SyncTargetWebDAVNS);
import * as SyncTargetDropboxNS from '@joplin/lib/SyncTargetDropbox';
const SyncTargetDropbox = d(SyncTargetDropboxNS);
import * as SyncTargetAmazonS3NS from '@joplin/lib/SyncTargetAmazonS3';
const SyncTargetAmazonS3 = d(SyncTargetAmazonS3NS);
import * as SyncTargetJoplinServerSAMLNS from '@joplin/lib/SyncTargetJoplinServerSAML';
const SyncTargetJoplinServerSAML = d(SyncTargetJoplinServerSAMLNS);
import * as SearchEngineNS from '@joplin/lib/services/search/SearchEngine';
const SearchEngine = d(SearchEngineNS);
import * as KvStoreNS from '@joplin/lib/services/KvStore';
const KvStore = d(KvStoreNS);
import * as EncryptionServiceNS from '@joplin/lib/services/e2ee/EncryptionService';
const EncryptionService = d(EncryptionServiceNS);
import * as RevisionServiceNS from '@joplin/lib/services/RevisionService';
const RevisionService = d(RevisionServiceNS);
import * as DecryptionWorkerNS from '@joplin/lib/services/DecryptionWorker';
const DecryptionWorker = d(DecryptionWorkerNS);
import * as FsDriverNodeNS from '@joplin/lib/fs-driver-node';
const FsDriverNode = d(FsDriverNodeNS);
import * as FileApiDriverLocalNS from '@joplin/lib/file-api-driver-local';
const FileApiDriverLocal = d(FileApiDriverLocalNS);
import * as ResourceFetcherNS from '@joplin/lib/services/ResourceFetcher';
const ResourceFetcher = d(ResourceFetcherNS);
import * as timeNS from '@joplin/lib/time';
const time = d(timeNS);
import * as shimNS from '@joplin/lib/shim';
const shim = d(shimNS);
import * as BaseServiceNS from '@joplin/lib/services/BaseService';
const BaseService = d(BaseServiceNS);
import * as LoggerNS from '@joplin/utils/Logger';
const Logger = d(LoggerNS);
import { shimInit } from '@joplin/lib/shim-init-node';
import * as ShareServiceNS from '@joplin/lib/services/share/ShareService';
import * as ShareReducerNS from '@joplin/lib/services/share/reducer';
const ShareService = d(ShareServiceNS);
const { parseShareCache } = ShareReducerNS as unknown as { parseShareCache: (v: unknown) => never };
import { createStore } from 'redux';
import { DatabaseDriverNodeSqlite } from './nodeSqliteDriver';
import { AiService } from '../services/ai';
import type { FolderEntity, NoteEntity, ResourceEntity } from '@joplin/lib/services/database/types';

shimInit();

// —— 注册同步目标（仅本产品需要的子集）——
SyncTargetRegistry.addClass(SyncTargetNone);
SyncTargetRegistry.addClass(SyncTargetFilesystem);
SyncTargetRegistry.addClass(SyncTargetJoplinServer);
SyncTargetRegistry.addClass(SyncTargetOneDrive);
SyncTargetRegistry.addClass(SyncTargetNextcloud);
SyncTargetRegistry.addClass(SyncTargetWebDAV);
SyncTargetRegistry.addClass(SyncTargetDropbox);
SyncTargetRegistry.addClass(SyncTargetAmazonS3);
SyncTargetRegistry.addClass(SyncTargetJoplinServerSAML);

export const SYNC_TARGET_NONE = SyncTargetNone.id(); // 0
export const SYNC_TARGET_FILESYSTEM = SyncTargetFilesystem.id(); // 2（集成测试/本地目录同步）
export const SYNC_TARGET_JOPLIN_SERVER = SyncTargetJoplinServer.id(); // 9（默认目标）

export interface EngineInitResult {
  profileDir: string;
  resourceDir: string;
  databasePath: string;
  fresh: boolean;
}

class MindDockEngine {
  private initialized_ = false;
  private searchEngine_: { setDb(db: unknown): void; scheduleSyncTables(): void; search(query: string, options: { limit: number }): Promise<{ id: string; title: string; snippet?: string }[]> } | null = null;
  profileDir = '';
  resourceDir = '';
  databasePath = '';

  get isInitialized(): boolean {
    return this.initialized_;
  }

  /**
   * 初始化引擎。数据库可整体删除：引擎重建后，Vault 映射层会把全部明文文件重新入库（ADR-7 索引层红线）。
   */
  async initialize(profileDir: string): Promise<EngineInitResult> {
    if (this.initialized_) return { profileDir: this.profileDir, resourceDir: this.resourceDir, databasePath: this.databasePath, fresh: false };

    fs.mkdirSync(profileDir, { recursive: true });
    const resourceDir = path.join(profileDir, 'resources');
    const tempDir = path.join(profileDir, 'tmp');
    const cacheDir = path.join(profileDir, 'cache');
    for (const d of [resourceDir, tempDir, cacheDir]) fs.mkdirSync(d, { recursive: true });
    const databasePath = path.join(profileDir, 'database.sqlite');
    const fresh = !fs.existsSync(databasePath);

    Setting.setConstant('appName', 'minddock');
    Setting.setConstant('appId', 'net.minddock.zhuwu');
    Setting.setConstant('appType', 'desktop' as never);
    Setting.setConstant('env', 'prod' as never);
    Setting.setConstant('profileDir', profileDir);
    Setting.setConstant('rootProfileDir', profileDir);
    Setting.setConstant('isSubProfile', false);
    Setting.setConstant('resourceDirName', 'resources');
    Setting.setConstant('resourceDir', resourceDir);
    Setting.setConstant('tempDir', tempDir);
    Setting.setConstant('cacheDir', cacheDir);
    Setting.setConstant('pluginDataDir', path.join(profileDir, 'plugin-data'));
    Setting.setConstant('pluginDir', path.join(profileDir, 'plugins'));
    Setting.setConstant('homeDir', path.join(profileDir, 'home'));
    // 条目类注册（app-cli 同款：BaseItem 同步类 → 具体类，避免循环依赖的惰性装载）
    BaseItem.loadClass('Note', Note);
    BaseItem.loadClass('Folder', Folder);
    BaseItem.loadClass('Resource', Resource);
    BaseItem.loadClass('Tag', Tag);
    BaseItem.loadClass('NoteTag', NoteTag);
    BaseItem.loadClass('MasterKey', MasterKey);
    BaseItem.loadClass('Revision', Revision);
    Setting.setValue('sync.target', SYNC_TARGET_NONE);

    // 日志：lib 的 BaseService 需要全局 logger（test-utils 同款初始化）
    const logger = Logger.create('minddock');
    BaseService.logger_ = logger as never;
    const db = new JoplinDatabase(new DatabaseDriverNodeSqlite());
    db.setLogger(Logger.create('db') as never);
    await db.open({ name: databasePath });

    BaseModel.setDb(db);
    reg.setDb(db);
    // keychain 用 Dummy（BYOK 密钥走 Electron safeStorage，不经 Joplin keychain）
    await loadKeychainServiceAndSettings([KeychainServiceDriverDummy]);
    // 密钥存储禁用（不落盘、不进 keychain）
    Setting.setValue('encryption.enabled', false);
    // 同步层固定明文：本产品不做 Joplin 级 E2EE（文件级加密在「保险库」层）。
    // 清掉历史遗留的 syncInfoCache.e2ee / masterKeys：lib 的 getEncryptionEnabled() 读的是它，
    // 残留 e2ee=true 而密钥存储已禁用会让同步卡在「要加密却没有主口令/密钥」的状态。
    try {
      const rawSic = Setting.value('syncInfoCache') as string;
      if (rawSic) {
        const sic = JSON.parse(String(rawSic)) as { e2ee?: { value?: boolean; updatedTime?: number }; activeMasterKeyId?: { value?: string; updatedTime?: number }; masterKeys?: unknown[] };
        const staleE2ee = !!sic?.e2ee?.value || !!sic?.activeMasterKeyId?.value || (Array.isArray(sic?.masterKeys) && sic.masterKeys.length > 0);
        if (staleE2ee) {
          const now = Date.now();
          sic.e2ee = { value: false, updatedTime: now };
          sic.activeMasterKeyId = { value: '', updatedTime: now };
          sic.masterKeys = [];
          Setting.setValue('syncInfoCache', JSON.stringify(sic));
          await Setting.saveAll();
        }
      }
    } catch {
      /* 解析失败不阻塞初始化 */
    }

    // fsDriver 装配（app-cli main.js 同款四件套）
    const fsDriver = new FsDriverNode();
    Logger.fsDriver_ = fsDriver as never;
    Resource.fsDriver_ = fsDriver as never;
    EncryptionService.fsDriver_ = fsDriver as never;
    FileApiDriverLocal.fsDriver_ = fsDriver as never;

    // 服务装配（对齐 lib test-utils 的标准初始化）
    KvStore.instance().setDb(db);
    const encryptionService = new EncryptionService();
    BaseItem.encryptionService_ = encryptionService;
    Resource.encryptionService_ = encryptionService;
    BaseItem.revisionService_ = new RevisionService();
    const decryptionWorker = new DecryptionWorker();
    decryptionWorker.setEncryptionService(encryptionService);
    decryptionWorker.setKvStore(KvStore.instance());
    DecryptionWorker.instance_ = decryptionWorker;

    // ShareService：无 redux 界面的引擎环境用最小 store 兜底（共享功能不在本产品范围）
    const dummyStore = createStore(() => ({ shareService: { shares: [] } }));
    ShareService.instance().initialize(dummyStore as never, encryptionService);

    // 共享只读检查缓存（对齐 lib BaseApplication 的初始化，缺这一步会在同步目标为
    // Joplin Server 且已登录（sync.userId 已设）后，让所有 Note/Folder 保存抛
    // "Share state must be provided" —— 对账 createFolder/upsertNote 全部失败）。
    // 共享功能不在本产品范围：parseShareCache 对空值返回 shareInvitations: [] 的完整结构，
    // 检查函数据此判定"无共享"并放行。不要用 disableReadOnlyCheck 绕过（会关掉真正的只读保护）。
    BaseItem.syncShareCache = parseShareCache(Setting.value('sync.shareCache'));

    // 全文搜索引擎（FTS5，随库重建；lib 单例）
    this.searchEngine_ = SearchEngine.instance() as unknown as { setDb(db: unknown): void; scheduleSyncTables(): void; search(query: string, options: { limit: number }): Promise<{ id: string; title: string; snippet?: string }[]> };
    this.searchEngine_.setDb(db);

    time.setDateFormat(Setting.value('dateFormat'));
    time.setTimeFormat(Setting.value('timeFormat'));

    this.profileDir = profileDir;
    this.resourceDir = resourceDir;
    this.databasePath = databasePath;
    this.initialized_ = true;
    return { profileDir, resourceDir, databasePath, fresh };
  }

  /** 引擎重建（索引层红线验收）：关闭并删除数据库文件，重新初始化；单例服务一并复位 */
  async resetDatabase(): Promise<void> {
    if (!this.initialized_) return;
    this.initialized_ = false;
    try {
      Setting.cancelScheduleSave();
    } catch {
      // 忽略
    }
    try {
      await BaseModel.db()?.close?.();
    } catch {
      // 已关闭
    }
    // SQLite WAL 伴生文件一并删除
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(this.databasePath + suffix);
      } catch {
        // 忽略
      }
    }
  }

  // ================== 笔记/目录服务 ==================

  /** 开启控制台 debug 日志（同步问题诊断用） */
  enableConsoleDebug(): void {
    const g = Logger.create('minddock-debug');
    (g as unknown as { addTarget(t: unknown): void }).addTarget('console');
    (g as unknown as { setLevel(l: unknown): void }).setLevel(0);
    this.logger_ = g as never;
  }

  private logger_: never | null = null;

  getLogger(): never | null {
    return this.logger_;
  }

  /** 引擎身份标识（clientId 随数据库重建而变化）——映射层据此区分「引擎重建」与「同步删除」 */
  getClientId(): string {
    return String(Setting.value('clientId') ?? '');
  }

  async folderTree(): Promise<{ folders: { id: string; parentId: string; title: string }[] }> {
    const folders = (await Folder.all()) as FolderEntity[];
    return { folders: folders.map((f) => ({ id: String(f.id ?? ''), parentId: String(f.parent_id ?? ''), title: String(f.title ?? '') })) };
  }

  async notesInFolder(folderId: string | null): Promise<{ id: string; title: string; updatedTime: number; isTodo: boolean; todoCompleted: boolean }[]> {
    const notes = folderId
      ? ((await Note.previews(folderId, { limit: 500 })) as { id: string; title: string; updated_time: number; is_todo: number; todo_completed: number }[])
      : ((await Note.previews('', { limit: 500 })) as { id: string; title: string; updated_time: number; is_todo: number; todo_completed: number }[]);
    return notes.map((n) => ({
      id: String(n.id ?? ''),
      title: String(n.title ?? ''),
      updatedTime: n.updated_time ?? 0,
      isTodo: !!n.is_todo,
      todoCompleted: !!n.todo_completed,
    }));
  }

  async noteBody(id: string): Promise<string> {
    const n = (await Note.load(id)) as NoteEntity | null;
    return String(n?.body ?? '');
  }

  // —— 版本管理（笔记历史，Joplin RevisionService 已随引擎实例化）——
  async noteRevisions(id: string): Promise<{ id: string; time: number }[]> {
    const revs = (await Revision.allByType(BaseModel.TYPE_NOTE, id)) as { id: string; time: number }[];
    return revs.map((r) => ({ id: String(r.id), time: Number(r.time) }));
  }

  async noteRevisionBody(id: string, index: number): Promise<{ title: string; body: string }> {
    const revs = await Revision.allByType(BaseModel.TYPE_NOTE, id);
    if (!revs.length) throw new Error('该笔记没有历史版本');
    const svc = BaseItem.revisionService_;
    const out = (await svc.revisionNote(revs, index)) as { title?: string; body?: string };
    return { title: String(out.title ?? ''), body: String(out.body ?? '') };
  }

  /** reverseIndex：从最新往前数的下标（0 = 最新一版），Joplin restoreNoteById 语义 */
  async restoreNoteRevision(id: string, reverseIndex: number): Promise<void> {
    const svc = BaseItem.revisionService_;
    await svc.restoreNoteById(id, reverseIndex);
  }

  async createFolder(title: string, parentId: string | null): Promise<string> {
    const f = (await Folder.save({ title, parent_id: parentId ?? '' })) as FolderEntity;
    return String(f.id ?? '');
  }

  async renameFolder(id: string, title: string): Promise<void> {
    await Folder.save({ id, title, updated_time: Date.now() });
  }

  async trashFolder(id: string): Promise<void> {
    // deleteChildren: true —— 子笔记/子目录一并进回收站。否则子笔记仍活跃，
    // 同步目标即 Vault 目录本身，Joplin 同步会把它们原样重建回去（删除复活 bug）
    await Folder.delete(id, { deleteChildren: true, toTrash: true });
  }

  async createNote(title: string, parentId: string | null, body: string): Promise<string> {
    const n = (await Note.save({ title, parent_id: parentId ?? '', body })) as NoteEntity;
    return String(n.id ?? '');
  }

  async updateNote(id: string, patch: { title?: string; body?: string; parentId?: string }): Promise<void> {
    const p: Record<string, unknown> = { id, updated_time: Date.now() };
    if (patch.title !== undefined) p.title = patch.title;
    if (patch.body !== undefined) p.body = patch.body;
    if (patch.parentId !== undefined) p.parent_id = patch.parentId ?? '';
    await Note.save(p, { changeSource: 2 });
    if (patch.body !== undefined) this.searchEngine_?.scheduleSyncTables();
  }

  async trashNote(id: string): Promise<void> {
    await Note.delete(id, { toTrash: true });
  }

  async search(query: string, limit = 50): Promise<{ id: string; title: string; snippet: string }[]> {
    if (!this.searchEngine_) return [];
    this.searchEngine_.scheduleSyncTables();
    const results = (await this.searchEngine_!.search(query, { limit })) as { id: string; title: string; snippet?: string }[];
    return results.map((r) => ({ id: r.id, title: r.title ?? '', snippet: r.snippet ?? '' }));
  }

  // ================== 资源（附件）服务 ==================

  async ensureResource(absPath: string, id: string | null, title: string, mime: string): Promise<string> {
    const stat = fs.statSync(absPath);
    if (id && (await Resource.load(id))) {
      // 更新：覆写 blob + 元数据
      const blobPath = Resource.fullPath(await Resource.load(id));
      fs.copyFileSync(absPath, blobPath);
      await Resource.save({ id, title, file_extension: extOf(absPath), mime, updated_time: Date.now() }, { changeSource: 2 });
      return id;
      // eslint-disable-next-line
    }
    const r = (await Resource.save({
      title,
      mime,
      file_extension: extOf(absPath),
      filename: path.basename(absPath),
      size: stat.size,
    }, { changeSource: 2 })) as ResourceEntity;
    const blobPath = Resource.fullPath(r);
    if (!r?.id) throw new Error('resource create failed');
    try {
      fs.linkSync(absPath, blobPath); // 同卷硬链接（影子 blob，零冗余）
    } catch {
      fs.copyFileSync(absPath, blobPath); // 跨卷回退复制
    }
    return r.id;
  }

  async renameResource(id: string, title: string): Promise<void> {
    await Resource.save({ id, title, updated_time: Date.now() }, { changeSource: 2 });
  }

  async deleteResource(id: string): Promise<void> {
    // v4.1.3 数据完整性修复：BaseItem 上没有 remove()，旧代码导致附件删除永久失败
    // （对账每轮重试 deleteResource → "BaseItem.remove is not a function"）。
    // 正确入口是 Resource.delete → batchDelete（同时清元数据与 blob）。
    await (Resource as unknown as { delete(id: string, options?: unknown): Promise<void> }).delete(id);
  }

  async resourceAbsPath(id: string): Promise<string | null> {
    const r = (await Resource.load(id)) as ResourceEntity | null;
    if (!r) return null;
    const p = Resource.fullPath(r);
    return fs.existsSync(p) ? p : null;
  }

  // ================== 同步服务（M2）==================

  private syncing_ = false;

  /** 启用 E2EE（lib 标准流程）：生成主密钥（主口令加密）→ syncInfoCache Setting 落盘。
   *  注意：Joplin 的主密钥持久化在 Setting syncInfoCache（随 settings.json → settings 表），不在 master_keys 表；
   *  主口令绝不落盘（setupAndEnable 会写入 encryption.masterPassword Setting，此处显式清空，
   *  运行期口令由 guard.key（safeStorage）注入）。 */
  async enableE2EE(password: string): Promise<{ ok: boolean; masterKeyId: string }> {
    const svc = BaseItem.encryptionService_;
    if (!svc) throw new Error('EncryptionService 未初始化');
    const mk = await E2eeUtils.generateMasterKeyAndEnableEncryption(svc, password);
    const masterKeyId = String(mk.id ?? '');
    if (!masterKeyId) throw new Error('主密钥生成失败（空 id）');
    // 主口令不落盘：lib 会把它写入 encryption.masterPassword Setting，这里显式清空
    Setting.setValue('encryption.masterPassword', '');
    await Setting.saveAll();
    if (!Setting.value('syncInfoCache')) throw new Error('syncInfoCache 未落盘');
    return { ok: true, masterKeyId };
  }

  /** 启动期解锁主密钥：主口令由 guard.key（safeStorage）解出注入，仅存内存、不落盘不进日志 */
  async unlockMasterKeys(password: string): Promise<boolean> {
    // 红线：主口令只在内存。lib 的 loadMasterKeysFromSettings 从 Setting 读口令，
    // 故此处瞬态注入 → 加载完立即清空（finally），防 Setting.saveAll 把明文写进 settings 表。
    Setting.setValue('encryption.masterPassword', password);
    try {
      await E2eeUtils.loadMasterKeysFromSettings(BaseItem.encryptionService_);
      return true;
    } catch {
      return false;
    } finally {
      Setting.setValue('encryption.masterPassword', '');
      try {
        await Setting.saveAll();
      } catch {
        /* 落盘失败不致命：内存已清空 */
      }
    }
  }

  /** 强制全量重同步（E2EE 启用后把已上传的明文条目重新以密文覆盖） */
  async forceResync(): Promise<void> {
    await BaseItem.forceSyncAll();
  }

  /** E2EE 运行期诊断（不含任何口令/密钥明文） */
  e2eeDiag(): Record<string, unknown> {
    const svc = BaseItem.encryptionService_;
    const sic = Setting.value('syncInfoCache') as string;
    let parsed: { e2ee?: unknown; activeMasterKeyId?: unknown; masterKeys?: unknown[] } = {};
    try {
      parsed = JSON.parse(sic ?? '{}');
    } catch {
      /* ignore */
    }
    return {
      settingEnabled: Setting.value('encryption.enabled'),
      syncInfoE2ee: JSON.stringify(parsed.e2ee ?? null),
      syncInfoActive: JSON.stringify(parsed.activeMasterKeyId ?? null),
      syncInfoKeyCount: Array.isArray(parsed.masterKeys) ? parsed.masterKeys.length : -1,
      svcLoadedKeys: svc?.loadedMasterKeysCount?.() ?? -1,
      svcActiveId: String(svc?.activeMasterKeyId?.() ?? '').slice(0, 8),
      libGetEncryptionEnabled: (SyncInfoUtilsNS as unknown as { getEncryptionEnabled: () => boolean }).getEncryptionEnabled(),
      libActiveMasterKeyId: String((SyncInfoUtilsNS as unknown as { getActiveMasterKeyId: () => string }).getActiveMasterKeyId() ?? '').slice(0, 8),
    };
  }

  /** 当前同步目标配置摘要（不含口令）：供 UI 收缩展示「已配置」 */
  syncConfigView(): { targetId: number; path: string; username: string } {
    const targetId = Number(Setting.value('sync.target') ?? 0);
    const prefix = `sync.${targetId}`;
    return {
      targetId,
      path: String(Setting.value(`${prefix}.path`) ?? ''),
      username: targetId === SYNC_TARGET_JOPLIN_SERVER ? String(Setting.value(`${prefix}.username`) ?? '') : '',
    };
  }

  async configureSync(targetId: number, config: Record<string, string>): Promise<void> {
    Setting.setValue('sync.target', targetId);
    for (const [k, v] of Object.entries(config)) {
      if (k.startsWith('sync.')) Setting.setValue(k, v);
    }
    await Setting.saveAll();
  }

  async syncOnce(): Promise<{ ok: boolean; error: string | null; report?: unknown }> {
    if (this.syncing_) return { ok: false, error: 'sync already running' };
    const targetId = Setting.value('sync.target') as number;
    if (targetId === SYNC_TARGET_NONE) return { ok: true, error: null };
    this.syncing_ = true;
    try {
      // reg.syncTarget 为 lib 的标准实例化入口（缓存 + logger + db 注入）
      const target = reg.syncTarget(targetId);
      const synchronizer = await target.synchronizer();
      // 资源抓取器：随同步目标惰性装配，同步后触发一轮资源落盘
      if (!ResourceFetcher.instance_) {
        ResourceFetcher.instance_ = new ResourceFetcher(() => synchronizer.api());
        ResourceFetcher.instance().setLogger(Logger.create('resource-fetcher') as never);
        void ResourceFetcher.instance().start();
      }
      const report = await synchronizer.start({ syncSteps: undefined, context: undefined });
      const pr = (synchronizer as unknown as { progressReport_?: { uploaded?: number; downloaded?: number; errors?: unknown[]; itemsUploaded?: number; itemsDownloaded?: number } }).progressReport_;
      void ResourceFetcher.instance().scheduleAutoAddResources();
      this.searchEngine_?.scheduleSyncTables();
      return { ok: true, error: null, report: pr ?? null };
    } catch (e) {
      return { ok: false, error: String((e as Error).message ?? e) };
    } finally {
      this.syncing_ = false;
    }
  }

  get syncing(): boolean {
    return this.syncing_;
  }

  // ================== AI（M9，经 AiService 单例）==================
  aiConfigView() {
    return ai.configView();
  }
  aiConfigSet(patch: Record<string, unknown>) {
    ai.setConfig(patch);
  }
  aiKeySet(enc: string | null) {
    ai.setKey(enc);
  }
  setAiKeyDecryptor(fn: (enc: string) => string) {
    aiKeyDecryptor = fn;
    ai.setKeyDecryptor(fn); // 【修复】解密器必须真正交给 AiService：此前只存了模块变量，keyFromStorage 会把密文当 Key 发出去（API 401）
  }
  aiBroadcast(fn: (channel: string, payload: unknown) => void) {
    ai.broadcast = fn;
  }
  async aiSend(sessionId: string, text: string) {
    return ai.send(sessionId, text);
  }
  aiStop() {
    ai.stop();
  }

  // ================== 保险库笔记本（E2EE 条目，ADR-3，不出 Vault）==================
  /** 保险库 = 名为「保险库」的笔记本（不存在则惰性创建），条目只存引擎 DB（E2EE 可选开启），不出现在 Vault */
  async ensureVaultNotebook(): Promise<string> {
    const folders = (await Folder.all()) as FolderEntity[];
    const existing = folders.find((f) => f.title === '保险库');
    if (existing?.id) return existing.id;
    return this.createFolder('保险库', null);
  }

  async rawVaultNotes(): Promise<{ id: string; title: string; body: string }[]> {
    const folderId = await this.ensureVaultNotebook();
    const notes = (await Note.previews(folderId, { limit: 200 })) as { id: string; title: string }[];
    const out: { id: string; title: string; body: string }[] = [];
    for (const n of notes) {
      out.push({ id: n.id, title: n.title, body: await this.noteBody(n.id) });
    }
    return out;
  }

  async createVaultNote(title: string, body: string): Promise<string> {
    const folderId = await this.ensureVaultNotebook();
    return this.createNote(title, folderId, body);
  }

  // 保险库（E2EE）边界（ADR-3/ADR-4）：加密笔记本不出现在快照与 AI 上下文
  async isFolderEncrypted(folderId: string): Promise<boolean> {
    const f = (await Folder.load(folderId)) as FolderEntity & { encryption_enabled?: number };
    return !!f?.encryption_enabled;
  }

  async allFolders(): Promise<FolderEntity[]> {
    return (await Folder.all()) as FolderEntity[];
  }
}

function extOf(absPath: string): string {
  const base = path.basename(absPath);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export const engine = new MindDockEngine();
export const ai = new AiService();
let aiKeyDecryptor: ((enc: string) => string) | null = null;
export { BaseItem };
