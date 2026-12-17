// VaultService —— 映射层编排器（M1 核心）
// 职责：
//   1. 初始化/指定 Vault 目录；watcher 启动；对账循环
//   2. 执行 mapper 产出的操作计划（fs ⇄ 引擎条目 ⇄ 索引库三处落账）
//   3. 写路径铁律的入口：UI 一切笔记/目录操作先落 Vault 文件，再由对账同步进库
//   4. 影子 blob：资源入库时在引擎 resourceDir 生成 {id}.{ext}（硬链接，跨卷复制）
//   5. 冲突：远端/被删版本一律落 *.conflict.md，绝不覆盖用户文件
// 可测试性：引擎经 EnginePort 接口注入，单测用内存引擎。
import fs from 'node:fs';
import path from 'node:path';
import { VaultIndex, type CasRow, type MapRow } from './indexdb';
import { reconcile, type EngineSnapshot, type FsSnapshot, type Op, type ReconcileOptions } from './mapper';
import { scanVault, defaultIgnore } from './scanner';
import { VaultWatcher } from './watcher';
import { atomicWrite, conflictCopyPath, hardlinkOrCopy, existsAbs, removeFileAbs, removeDirAbs } from './files';
import { sha256Hex, hashFile } from './cas';
import { sanitizeSegment, disambiguate as disambiguateName } from './naming';
import { mdToEngine, engineToMd, posixDirOf } from './linkconv';
import { assetsDirOf, rewriteAssetsLinks } from './assets';

// —— 引擎端口（electron/engine 实现；单测用内存实现）——
export interface EnginePort {
  /** 引擎身份 id（数据库重建后变化） */
  getClientId(): string;
  snapshot(): Promise<EngineSnapshot>;
  createFolder(parentId: string | null, title: string): Promise<string>;
  renameFolder(id: string, title: string): Promise<void>;
  trashFolder(id: string): Promise<void>;
  createNote(parentId: string | null, title: string, body: string): Promise<string>;
  updateNote(id: string, patch: { title?: string; body?: string; parentId?: string }): Promise<void>;
  trashNote(id: string): Promise<void>;
  ensureResource(absPath: string, id: string | null, title: string, mime: string): Promise<string>;
  renameResource(id: string, title: string): Promise<void>;
  deleteResource(id: string): Promise<void>;
  resourceAbsPath(id: string): Promise<string | null>; // 引擎 resourceDir 的 blob 路径
}

export interface VaultEvents {
  onStatus?(status: { busy: boolean; noteCount: number; folderCount: number; resourceCount: number; conflicts: number; lastScanMs: number; scanned?: number; ops?: number }): void;
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip', mp3: 'audio/mpeg', mp4: 'video/mp4',
  json: 'application/json', html: 'text/html', css: 'text/css', js: 'text/javascript', csv: 'text/csv',
};

function stemOf(relPath: string): string {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/** 该路径是否存在且是目录 */
function isNoteAssetsDir(abs: string): boolean {
  try {
    return fs.statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/** 目录内（含子目录）是否有笔记文件 */
function containsMarkdown(abs: string): boolean {
  const stack = [abs];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      if (e.isDirectory()) stack.push(path.join(cur, e.name));
      else if (e.name.toLowerCase().endsWith('.md')) return true;
    }
  }
  return false;
}

export class VaultService {
  root = '';
  /** 索引库所在目录（initialize 时记录，迁移换根后重建索引用） */
  indexDir = '';
  index = new VaultIndex();
  watcher: VaultWatcher;
  private watchEnabled = true;
  private busy = false;
  private rebuildMode_ = false;
  private queued = false;
  private queuedWaiters_: Array<(v: { ops: number; conflicts: number }) => void> = [];
  lastOps: Op[] = [];
  private lastScanMs = 0;
  private lastConflicts = 0;

  constructor(
    private engine: EnginePort,
    private events: VaultEvents = {},
    opts: { watch?: boolean } = {},
  ) {
    this.watchEnabled = opts.watch ?? true;
    this.watcher = new VaultWatcher(() => this.reconcileInBackground(), 300, (rel, isDir) => this.ignore(rel, isDir));
  }

  /** 初始化：指定 Vault 目录（不存在则创建），索引库位于 dataDir */
  async initialize(root: string, dataDir: string): Promise<void> {
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    this.root = root;
    this.indexDir = dataDir;
    this.index.open(path.join(dataDir, 'vault-index.sqlite'));
    // 根目录变更（换 Vault）→ 旧映射全部作废走重建收编：
    // 旧映射路径指向旧根，直接对账会把新根下缺失的旧条目误判为「fs 已删」而回收引擎条目
    if (this.index.kvGet('vault_root') !== root) {
      this.index.wipe();
    }
    this.index.kvSet('vault_root', root); // 任何初始化都落账根目录，杜绝启动期静默回退
    // 引擎身份变更检测：clientId 变化（数据库被删重建）或索引残留但无记录 → 重建模式
    // 重建模式 = 索引可整体清空（ADR-7：索引层可从 Vault 重建），fs 是唯一事实源
    const knownId = this.index.kvGet('engine_client_id');
    const currentId = this.engine.getClientId();
    const hasRows = this.index.listMap().length > 0;
    this.rebuildMode_ = hasRows && (!knownId || knownId !== currentId);
    if (this.watchEnabled) this.watcher.start(root);
    // 首轮对账放后台：初始化立即返回（大目录全量扫描可长达分钟级，
    // 完成后经 onStatus('vault:changed') 通知 UI 刷新）
    this.reconcileInBackground();
  }

  /** 后台对账（无人等待结果）：失败只记日志，不产生未处理的 rejection（服务已关闭 / 索引库已关时会发生） */
  private reconcileInBackground(): void {
    void this.reconcileNow().catch((e: unknown) => console.error('[vault] background reconcile failed:', String((e as Error)?.message ?? e)));
  }

  shutdown(): void {
    this.watcher.stop();
    this.index.close();
  }

  /** 数据目录一键迁移（功能清单 8-8 / TODO 2.2）：整目录复制 → 逐项校验 → 换根重建索引。
   *  红线对齐：旧目录原样保留（复制即备份），校验不过不切换；索引层按 ADR-7 可 wipe 重建。 */
  async migrateTo(
    newRoot: string,
    onProgress?: (m: string) => void,
  ): Promise<{ files: number; bytes: number; root: string }> {
    if (!this.root) throw new Error('当前未初始化数据目录');
    const oldRoot = this.root;
    if (path.resolve(newRoot) === path.resolve(oldRoot)) throw new Error('新目录与当前目录相同');
    if (fs.existsSync(newRoot) && fs.readdirSync(newRoot).length > 0) {
      throw new Error('目标目录非空，请选择空目录');
    }
    // 对账排空（busy 则排队等待），避免迁移期间 watcher/对账并发写
    await this.reconcileNow();
    onProgress?.('复制文件到新目录…');
    fs.mkdirSync(newRoot, { recursive: true });
    let files = 0;
    let bytes = 0;
    let vFiles = 0;
    let vBytes = 0;
    const walk = (dir: string, rel: string, into: string, copy: boolean): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.mdk-')) continue; // 临时文件不迁不校验
        const src = path.join(dir, e.name);
        const dst = path.join(into, ...rel.split('/').filter(Boolean), e.name);
        const relNext = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (copy) fs.mkdirSync(dst, { recursive: true });
          walk(src, relNext, into, copy);
        } else if (copy) {
          fs.copyFileSync(src, dst);
          files++;
          bytes += fs.statSync(src).size;
        } else {
          vFiles++;
          vBytes += fs.statSync(src).size;
        }
      }
    };
    walk(oldRoot, '', newRoot, true);
    onProgress?.('校验目标目录…');
    walk(newRoot, '', newRoot, false);
    if (vFiles !== files || vBytes !== bytes) {
      throw new Error(`校验失败（源 ${files} 文件/${bytes}B ≠ 目标 ${vFiles} 文件/${vBytes}B）。旧目录未动，未切换根。`);
    }
    onProgress?.('切换根目录并重建索引…');
    this.watcher.stop();
    this.index.close();
    await this.initialize(newRoot, this.indexDir);
    return { files, bytes, root: newRoot };
  }

  status() {
    if (!this.index.isOpen || !this.root) {
      return { initialized: false, root: '', noteCount: 0, folderCount: 0, resourceCount: 0, conflicts: 0, lastScanMs: 0 };
    }
    const rows = this.index.listMap();
    return {
      initialized: this.root !== '' && this.index.isOpen,
      root: this.root,
      noteCount: rows.filter((r) => r.kind === 'note').length,
      folderCount: rows.filter((r) => r.kind === 'folder').length,
      resourceCount: rows.filter((r) => r.kind === 'resource').length,
      conflicts: this.lastConflicts,
      lastScanMs: this.lastScanMs,
    };
  }

  ignore = (relPath: string, isDir: boolean): boolean => defaultIgnore(relPath, isDir);

  private sanitize = (seg: string): string => sanitizeSegment(seg);

  private disambiguate = (name: string, exists: (c: string) => boolean): string => disambiguateName(name, exists);

  private abs(relPath: string): string {
    return path.join(this.root, ...relPath.split('/'));
  }

  /** 对账入口：串行化。busy 期间的新请求合并为一次排队轮，并**等待该轮真实结果**
   *  （旧实现立即返回 {ops:0}，调用方拿到空结果误判"无事发生"——主测试套件 15 失败的根因） */
  async reconcileNow(): Promise<{ ops: number; conflicts: number }> {
    if (this.busy) {
      this.queued = true;
      return new Promise<{ ops: number; conflicts: number }>((resolve) => {
        this.queuedWaiters_.push(resolve);
      });
    }
    this.busy = true;
    try {
      return await this.runReconcile();
    } finally {
      this.busy = false;
      if (this.queued) {
        this.queued = false;
        const waiters = this.queuedWaiters_.splice(0);
        setImmediate(() => {
          void this.reconcileNow().then(
            (r2) => {
              for (const w of waiters) w(r2);
            },
            () => {
              for (const w of waiters) w({ ops: 0, conflicts: this.lastConflicts });
            },
          );
        });
      }
    }
  }

  private async runReconcile(): Promise<{ ops: number; conflicts: number }> {
    const scanStart = Date.now();
    if (this.rebuildMode_) {
      this.index.wipe();
      this.rebuildMode_ = false;
    }
    // 1. fs 扫描（cas 缓存命中免重哈希）
    console.log('[vault] reconcile: scan start', this.root);
    const fsSnap = await scanVault(this.root, {
      ignore: this.ignore,
      getCas: (relPath) => {
        const c = this.index.getCas(relPath);
        return c ? { hash: c.hash, size: c.size, mtime: c.mtime } : undefined;
      },
      onProgress: (n) => {
        if (n % 200 === 0) {
          console.log('[vault] reconcile: scanned', n);
          this.events.onStatus?.({ ...this.status(), busy: true, scanned: n });
        }
      },
    });
    console.log('[vault] reconcile: scan done, files =', fsSnap.files.length, 'dirs =', fsSnap.dirs.length, Date.now() - scanStart, 'ms');
    // 2. 三方快照
    const engineSnap = await this.engine.snapshot();
    console.log('[vault] reconcile: engine snapshot done, notes =', engineSnap.notes.length);
    const plan = reconcile(fsSnap, { rows: this.index.listMap(), cas: this.index.listCas() }, engineSnap, this.reconcileOptions());
    // 3. 执行
    console.log('[vault] reconcile: plan ops =', plan.ops.length, 'conflicts =', plan.conflicts);
    await this.executePlan(plan.ops, fsSnap);
    console.log('[vault] reconcile: done', Date.now() - scanStart, 'ms');
    this.lastOps = plan.ops;
    this.index.kvSet('engine_client_id', this.engine.getClientId());
    this.lastScanMs = Date.now() - scanStart;
    this.lastConflicts = plan.conflicts;
    // ops 随事件透出：自动同步上行联动据此判断「本轮有本地改动」
    this.events.onStatus?.({ ...this.status(), busy: false, ops: plan.ops.length });
    return { ops: plan.ops.length, conflicts: plan.conflicts };
  }

  private reconcileOptions(): ReconcileOptions {
    return {
      ignore: this.ignore,
      sanitize: this.sanitize,
      disambiguate: this.disambiguate,
      fsFileBody: (relPath: string) => {
        try {
          return fs.readFileSync(this.abs(relPath), 'utf8');
        } catch {
          return null;
        }
      },
      fsToEngine: (raw: string, noteRelPath: string) => this.mdToEngineBody(raw, noteRelPath),
    };
  }

  // —— 链接解析器（相对路径 ⇄ vault 路径 ⇄ id）——
  private resolver = {
    resolveFromNoteDir: (noteRelPath: string, linkTarget: string): MapRow | null => {
      const base = posixDirOf(noteRelPath);
      const parts = base ? base.split('/') : [];
      for (const seg of linkTarget.split('/')) {
        if (seg === '' || seg === '.') continue;
        if (seg === '..') parts.pop();
        else parts.push(seg);
      }
      const target = parts.join('/');
      const row = this.index.getMapByPath(target);
      if (row && (row.kind === 'note' || row.kind === 'resource')) return row;
      return null;
    },
    vaultPathById: (id: string): string | null => {
      return this.index.getMapById(id)?.relPath ?? null;
    },
  };

  private mdToEngineBody(md: string, noteRelPath: string): string {
    return mdToEngine(md, noteRelPath, this.resolver);
  }

  private engineBodyToFs(body: string, noteRelPath: string): string {
    return engineToMd(body, noteRelPath, this.resolver);
  }

  // ================== 计划执行 ==================
  private async executePlan(ops: Op[], fsSnap: FsSnapshot): Promise<void> {
    if (ops.length === 0) return;
    const fsFilesByPath = new Map(fsSnap.files.map((f) => [f.relPath, f]));
    // 执行顺序：目录 → 资源 → 笔记（笔记体的链接转换依赖资源映射就位）
    const folderOpsFirst = (a: Op, b: Op) => {
      const rank = (o: Op) => (o.type.includes('Folder') ? 0 : o.type.includes('Resource') ? 1 : 2);
      return rank(a) - rank(b);
    };
    const sorted = [...ops].sort(folderOpsFirst);
    // 笔记两阶段：先全部入库（保证映射齐全），再统一做相对链接 → :/{id} 转换
    const pendingConvert: { id: string; relPath: string }[] = [];
    for (const op of sorted) {
      try {
          await this.applyOp(op, fsFilesByPath, pendingConvert);
      } catch (e) {
        // 单条失败不中断整体对账（下轮收敛）
        console.error('[vault] op failed:', op.type, e);
      }
    }
    for (const p of pendingConvert) {
      try {
        const raw = fs.readFileSync(this.abs(p.relPath), 'utf8');
        const converted = this.mdToEngineBody(raw, p.relPath);
        if (converted !== raw) {
          await this.engine.updateNote(p.id, { body: converted });
            const cas = this.index.getCas(p.relPath);
          if (cas) this.index.setCas({ ...cas, ehash: sha256Hex(Buffer.from(converted, 'utf8')) });
        }
      } catch (e) {
        console.error('[vault] convert failed:', p.relPath, e);
      }
    }
    // Windows delete-pending 加固：有删除/改名操作后，文件名可能短暂残留（句柄未释放），
    // 补一轮延迟对账吸收时序噪声（幂等，多余轮次为空计划）
    if (ops.some((o) => /delete|trash|rename/i.test(o.type))) {
      setTimeout(() => this.reconcileInBackground(), 500).unref?.();
    }
  }

  private folderIdByRelPath(relPath: string): string | null {
    if (relPath === '') return null; // 根
    return this.index.getMapByPath(relPath)?.id ?? null;
  }

  private async applyOp(op: Op, fsFilesByPath: Map<string, FsSnapshot['files'][number]>, pendingConvert: { id: string; relPath: string }[]): Promise<void> {
    const absP = (rel: string) => this.abs(rel);
    switch (op.type) {
      // —— 目录 ——
      case 'renameFolder': {
        const oldAbs = absP(op.oldRelPath);
        const newAbs = absP(op.newRelPath);
        if (existsAbs(oldAbs)) fs.renameSync(oldAbs, newAbs);
        this.index.renamePathPrefix(op.oldRelPath, op.newRelPath);
        this.index.upsertMap({ id: op.id, kind: 'folder', relPath: op.newRelPath, origPath: op.newRelPath });
        await this.engine.renameFolder(op.id, op.newTitle);
        break;
      }
      case 'createFolder': {
        let id = op.adoptEngineId ?? null;
        if (!id) {
          const parentId = this.folderIdByRelPath(op.parentRelPath);
          id = await this.engine.createFolder(parentId, op.title);
        }
        fs.mkdirSync(absP(op.relPath), { recursive: true });
        this.index.upsertMap({ id, kind: 'folder', relPath: op.relPath, origPath: op.relPath });
        break;
      }
      case 'mkdirFromEngine': {
        const rel = op.parentRelPath ? `${op.parentRelPath}/${this.sanitize(op.title)}` : this.sanitize(op.title);
        fs.mkdirSync(absP(rel), { recursive: true });
        this.index.upsertMap({ id: op.id, kind: 'folder', relPath: rel, origPath: rel });
        break;
      }
      case 'adoptFolder': {
        // 目录已存在（索引重建场景）：仅建映射
        this.index.upsertMap({ id: op.id, kind: 'folder', relPath: op.relPath, origPath: op.relPath });
        break;
      }
      case 'trashFolder': {
        await this.engine.trashFolder(op.id);
        // 级联清理子树映射
        for (const row of this.index.getMapByPrefix(op.relPath)) {
          this.index.deleteMapById(row.id);
          this.index.deleteCas(row.relPath);
          this.index.deleteNoteFts(row.relPath);
        }
        this.index.deleteMapById(op.id);
        this.index.deleteCas(op.relPath);
        this.index.deleteNoteFts(op.relPath);
        break;
      }

      // —— 笔记 ——
      case 'upsertNote': {
        if (op.oldRelPath && op.oldRelPath !== op.relPath) this.index.deleteCas(op.oldRelPath);
        const raw = fs.readFileSync(absP(op.relPath), 'utf8');
        const rawHash = sha256Hex(Buffer.from(raw, 'utf8'));
        // 阶段一：先用原文入库（此时其他笔记的映射可能尚未建齐），阶段二统一转换链接
        let id = op.id;
        if (id) {
          await this.engine.updateNote(id, { body: raw, title: op.title });
          pendingConvert.push({ id, relPath: op.relPath });
        } else {
          const parentId = this.folderIdByRelPath(op.parentRelPath);
          id = await this.engine.createNote(parentId, op.title, raw);
          pendingConvert.push({ id, relPath: op.relPath });
        }
        const st = fs.statSync(absP(op.relPath));
        this.index.upsertMap({ id, kind: 'note', relPath: op.relPath, origPath: op.relPath });
        this.index.setCas({ relPath: op.relPath, id, hash: rawHash, ehash: rawHash, size: st.size, mtime: st.mtimeMs });
        this.index.upsertNoteFts(op.relPath, rawHash, op.title, raw);
        break;
      }
      case 'adoptNote': {
        // 引擎已有该条目而索引丢失（索引重建场景）：仅建映射与 cas，不写文件
        const st = fs.statSync(absP(op.relPath));
        const raw = fs.readFileSync(absP(op.relPath), 'utf8');
        const hash = sha256Hex(Buffer.from(raw, 'utf8'));
        this.index.upsertMap({ id: op.id, kind: 'note', relPath: op.relPath, origPath: op.relPath });
        this.index.setCas({ relPath: op.relPath, id: op.id, hash, ehash: sha256Hex(Buffer.from(op.engineBody, 'utf8')), size: st.size, mtime: st.mtimeMs });
        this.index.upsertNoteFts(op.relPath, hash, stemOf(op.relPath), raw);
        break;
      }
      case 'renameNote': {
        const oldAbs = absP(op.oldRelPath);
        const newAbs = absP(op.newRelPath);
        // fs 重命名可能已由用户完成（外部 rename 场景），仅当旧文件还在时才移动
        let raw: string;
        if (existsAbs(oldAbs)) {
          raw = fs.readFileSync(oldAbs, 'utf8');
          fs.renameSync(oldAbs, newAbs);
        } else {
          raw = fs.readFileSync(newAbs, 'utf8');
        }
        // 笔记的附件层级跟着改名（本机 UI 改名已由 renameNoteUI 处理；这里兜住其他端发起、同步过来的改名）
        const oldAssets = assetsDirOf(op.oldRelPath);
        const newAssets = assetsDirOf(op.newRelPath);
        if (oldAssets !== newAssets && isNoteAssetsDir(absP(oldAssets)) && !existsAbs(absP(newAssets))) {
          fs.renameSync(absP(oldAssets), absP(newAssets));
          const next = rewriteAssetsLinks(raw, oldAssets, newAssets);
          if (next !== raw) {
            raw = next;
            atomicWrite(newAbs, raw);
          }
        }
        const oldCas = this.index.getCas(op.oldRelPath);
        this.index.renamePathPrefix(op.oldRelPath, op.newRelPath);
        this.index.upsertMap({ id: op.id, kind: 'note', relPath: op.newRelPath, origPath: op.newRelPath });
        const parentId = this.folderIdByRelPath(posixDirOf(op.newRelPath));
        await this.engine.updateNote(op.id, { title: op.newTitle, parentId: parentId ?? undefined });
        const st = fs.statSync(newAbs);
        const hash = sha256Hex(Buffer.from(raw, 'utf8'));
        this.index.setCas({ relPath: op.newRelPath, id: op.id, hash, ehash: oldCas?.ehash ?? null, size: st.size, mtime: st.mtimeMs });
        this.index.renameNoteFts(op.oldRelPath, op.newRelPath, hash, op.newTitle, raw);
        break;
      }
      case 'trashNote': {
        await this.engine.trashNote(op.id);
        this.index.deleteMapById(op.id);
        this.index.deleteCas(op.relPath);
        this.index.deleteNoteFts(op.relPath);
        break;
      }
      case 'writeNoteFromEngine': {
        if (op.oldRelPath && op.oldRelPath !== op.relPath) this.index.deleteCas(op.oldRelPath);
        const fsBody = this.engineBodyToFs(op.body, op.relPath);
        atomicWrite(absP(op.relPath), fsBody);
        const st = fs.statSync(absP(op.relPath));
        const hash = sha256Hex(Buffer.from(fsBody, 'utf8'));
        this.index.upsertMap({ id: op.id, kind: 'note', relPath: op.relPath, origPath: op.relPath });
        this.index.setCas({ relPath: op.relPath, id: op.id, hash, ehash: sha256Hex(Buffer.from(op.body, 'utf8')), size: st.size, mtime: st.mtimeMs });
        this.index.upsertNoteFts(op.relPath, hash, stemOf(op.relPath), fsBody);
        break;
      }
      case 'conflictNote': {
        // 远端版本落 conflict 副本；本地版本回写引擎，cas 记本地
        if (op.oldRelPath && op.oldRelPath !== op.relPath) this.index.deleteCas(op.oldRelPath);
        const localRaw = fs.readFileSync(absP(op.relPath), 'utf8');
        const conflictAbs = conflictCopyPath(absP(op.relPath));
        const conflictBase = conflictAbs.slice(conflictAbs.lastIndexOf(path.sep) + 1);
        const dirRel = posixDirOf(op.relPath);
        const conflictRel = dirRel ? `${dirRel}/${conflictBase}` : conflictBase;
        atomicWrite(conflictAbs, this.engineBodyToFs(op.engineBody, conflictRel));
        const engineBody = this.mdToEngineBody(localRaw, op.relPath);
        await this.engine.updateNote(op.id, { body: engineBody });
        const st = fs.statSync(absP(op.relPath));
        const hash = sha256Hex(Buffer.from(localRaw, 'utf8'));
        this.index.setCas({ relPath: op.relPath, id: op.id, hash, ehash: sha256Hex(Buffer.from(engineBody, 'utf8')), size: st.size, mtime: st.mtimeMs });
        this.index.upsertNoteFts(op.relPath, hash, stemOf(op.relPath), localRaw);
        break;
      }
      case 'deleteNoteFile': {
        const f = absP(op.relPath);
        if (existsAbs(f)) {
          const cas = this.index.getCas(op.relPath);
          const changed = fsFilesByPath.has(op.relPath) && cas && fsFilesByPath.get(op.relPath)!.hash !== cas.hash;
          if (changed) {
            fs.renameSync(f, conflictCopyPath(f));
          } else {
            removeFileAbs(f);
          }
        }
        this.index.deleteMapById(op.id);
        this.index.deleteCas(op.oldRelPath ?? op.relPath);
        this.index.deleteNoteFts(op.relPath);
        break;
      }
      case 'cleanupMap': {
        this.index.deleteMapById(op.id);
        this.index.deleteCas(op.relPath);
        this.index.deleteNoteFts(op.relPath);
        break;
      }

      // —— 资源 ——
      case 'upsertResource': {
        if (op.oldRelPath && op.oldRelPath !== op.relPath) this.index.deleteCas(op.oldRelPath);
        const f = fsFilesByPath.get(op.relPath);
        const absFile = absP(op.relPath);
        const ext = op.relPath.slice(op.relPath.lastIndexOf('.') + 1).toLowerCase();
        const id = await this.engine.ensureResource(absFile, op.id, op.title, MIME_BY_EXT[ext] ?? 'application/octet-stream');
        this.index.upsertMap({ id, kind: 'resource', relPath: op.relPath, origPath: op.relPath });
        if (f) this.index.setCas({ relPath: op.relPath, id, hash: f.hash, ehash: null, size: f.size, mtime: f.mtime });
        break;
      }
      case 'adoptResource': {
        const st = fs.statSync(absP(op.relPath));
        const h = await hashFile(absP(op.relPath));
        this.index.upsertMap({ id: op.id, kind: 'resource', relPath: op.relPath, origPath: op.relPath });
        this.index.setCas({ relPath: op.relPath, id: op.id, hash: h, ehash: null, size: st.size, mtime: st.mtimeMs });
        break;
      }
      case 'renameResource': {
        const oldAbs = absP(op.oldRelPath);
        const newAbs = absP(op.newRelPath);
        if (existsAbs(oldAbs)) fs.renameSync(oldAbs, newAbs);
        this.index.renamePathPrefix(op.oldRelPath, op.newRelPath);
        this.index.upsertMap({ id: op.id, kind: 'resource', relPath: op.newRelPath, origPath: op.newRelPath });
        await this.engine.renameResource(op.id, op.newRelPath.slice(op.newRelPath.lastIndexOf('/') + 1, op.newRelPath.lastIndexOf('.')));
        break;
      }
      case 'deleteResource': {
        await this.engine.deleteResource(op.id);
        this.index.deleteMapById(op.id);
        this.index.deleteCas(op.relPath);
        break;
      }
      case 'deleteResourceFile': {
        const f = absP(op.relPath);
        if (existsAbs(f)) {
          const cas = this.index.getCas(op.oldRelPath ?? op.relPath);
          const changed = fsFilesByPath.has(op.relPath) && cas && fsFilesByPath.get(op.relPath)!.hash !== cas.hash;
          if (changed) {
            fs.renameSync(f, conflictCopyPath(f));
          } else {
            removeFileAbs(f);
          }
        }
        this.index.deleteMapById(op.id);
        this.index.deleteCas(op.oldRelPath ?? op.relPath);
        break;
      }
      case 'writeResourceFromEngine': {
        const blobAbs = await this.engine.resourceAbsPath(op.id);
        if (blobAbs && existsAbs(blobAbs)) {
          hardlinkOrCopy(blobAbs, absP(op.relPath));
          const st = fs.statSync(absP(op.relPath));
          const h = await hashFile(absP(op.relPath));
          this.index.upsertMap({ id: op.id, kind: 'resource', relPath: op.relPath, origPath: op.relPath });
          this.index.setCas({ relPath: op.relPath, id: op.id, hash: h, ehash: null, size: st.size, mtime: st.mtimeMs });
        }
        break;
      }
    }
  }

  // ================== UI 写路径（先落文件 → 立即对账）==================
  async createNoteUI(parentRelPath: string, title: string, body = ''): Promise<{ relPath: string }> {
    const parent = parentRelPath ?? '';
    let rel = (parent ? `${parent}/` : '') + this.sanitize(title) + '.md';
    const existsCheck = (c: string) => existsAbs(this.abs(c));
    rel = this.disambiguate(rel, existsCheck);
    atomicWrite(this.abs(rel), body);
    await this.reconcileNow();
    return { relPath: rel };
  }

  async updateNoteBodyUI(relPath: string, fsBody: string): Promise<void> {
    atomicWrite(this.abs(relPath), fsBody);
    await this.reconcileNow();
  }

  async renameNoteUI(relPath: string, newTitle: string): Promise<{ relPath: string }> {
    const dir = posixDirOf(relPath);
    let newRel = (dir ? `${dir}/` : '') + this.sanitize(newTitle) + '.md';
    newRel = this.disambiguate(newRel, (c) => existsAbs(this.abs(c)) && c !== relPath);
    // 附件层级随笔记改名：<旧名>.assets → <新名>.assets
    const oldAssets = assetsDirOf(relPath);
    const newAssets = assetsDirOf(newRel);
    const hasAssets = isNoteAssetsDir(this.abs(oldAssets));
    if (hasAssets && oldAssets !== newAssets && existsAbs(this.abs(newAssets))) throw new Error('同名笔记的附件文件夹已存在');
    fs.renameSync(this.abs(relPath), this.abs(newRel));
    if (hasAssets && oldAssets !== newAssets) fs.renameSync(this.abs(oldAssets), this.abs(newAssets));
    // 第一步对账：内容未变，引擎按内容识别为「重命名」（条目 id 与历史保留）
    await this.reconcileNow();
    // 第二步：正文里指向附件层级的链接随层级目录名更新（内容变化 → 普通更新）
    if (hasAssets && oldAssets !== newAssets) {
      const body = fs.readFileSync(this.abs(newRel), 'utf8');
      const next = rewriteAssetsLinks(body, oldAssets, newAssets);
      if (next !== body) {
        atomicWrite(this.abs(newRel), next);
        await this.reconcileNow();
      }
    }
    return { relPath: newRel };
  }

  async deleteNoteUI(relPath: string): Promise<void> {
    removeFileAbs(this.abs(relPath));
    // 附件层级属于这篇笔记：笔记删除时一并删除（层级里出现笔记文件说明它其实是笔记本 → 保留）
    const assets = assetsDirOf(relPath);
    if (isNoteAssetsDir(this.abs(assets)) && !containsMarkdown(this.abs(assets))) await this.removeDirSettled(assets);
    await this.reconcileNow();
  }

  async createFolderUI(parentRelPath: string, title: string): Promise<string> {
    let rel = (parentRelPath ? `${parentRelPath}/` : '') + this.sanitize(title);
    rel = this.disambiguate(rel, (c) => existsAbs(this.abs(c)));
    fs.mkdirSync(this.abs(rel), { recursive: true });
    await this.reconcileNow();
    return rel;
  }

  async renameFolderUI(relPath: string, newTitle: string): Promise<string> {
    const dir = posixDirOf(relPath);
    let newRel = (dir ? `${dir}/` : '') + this.sanitize(newTitle);
    newRel = this.disambiguate(newRel, (c) => existsAbs(this.abs(c)) && c !== relPath);
    fs.renameSync(this.abs(relPath), this.abs(newRel));
    await this.reconcileNow();
    return newRel;
  }

  /** 附件/任意文件重命名（保留原扩展名） */
  async renameFileUI(relPath: string, newTitle: string): Promise<string> {
    const dir = posixDirOf(relPath);
    const ext = relPath.slice(relPath.lastIndexOf('.'));
    let newRel = (dir ? `${dir}/` : '') + this.sanitize(newTitle) + (ext || '');
    newRel = this.disambiguate(newRel, (c) => existsAbs(this.abs(c)) && c !== relPath);
    fs.renameSync(this.abs(relPath), this.abs(newRel));
    await this.reconcileNow();
    return newRel;
  }

  /** 移动条目（笔记/附件/整个笔记本）到目标目录（拖拽）：fs 改路径 → 对账按哈希识别 rename。笔记的附件层级跟着一起走 */
  async moveEntryUI(relPath: string, newParentRel: string): Promise<string> {
    const base = relPath.slice(relPath.lastIndexOf('/') + 1);
    if (newParentRel === relPath || newParentRel.startsWith(relPath + '/')) throw new Error('不能移动到自身子目录');
    const newRel = (newParentRel ? `${newParentRel}/` : '') + base;
    if (newRel === relPath) return relPath;
    if (existsAbs(this.abs(newRel))) throw new Error('目标位置已存在同名条目');
    const isNote = base.toLowerCase().endsWith('.md');
    const oldAssets = isNote ? assetsDirOf(relPath) : '';
    const hasAssets = isNote && isNoteAssetsDir(this.abs(oldAssets));
    const newAssets = hasAssets ? assetsDirOf(newRel) : '';
    if (hasAssets && existsAbs(this.abs(newAssets))) throw new Error('目标位置已存在同名笔记的附件文件夹');
    fs.mkdirSync(this.abs(newParentRel), { recursive: true });
    fs.renameSync(this.abs(relPath), this.abs(newRel));
    if (hasAssets) fs.renameSync(this.abs(oldAssets), this.abs(newAssets));
    await this.reconcileNow();
    return newRel;
  }

  async deleteFolderUI(relPath: string): Promise<void> {
    await this.removeDirSettled(relPath);
    await this.reconcileNow();
  }

  /**
   * 删除目录并确认它真的消失。Windows 下被监听中的目录会停在「待删除」状态——删除接口返回成功、
   * 目录却仍然可见（列表里还在），直到监听器放手。所以先让监听器停止监听它，删完再等一小会儿，仍在就补删一次。
   */
  async removeDirSettled(relPath: string): Promise<void> {
    const abs = this.abs(relPath);
    if (!existsAbs(abs)) return;
    this.watcher.unwatch(abs);
    removeDirAbs(abs);
    for (let i = 0; i < 40 && existsAbs(abs); i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (i % 10 === 9) {
        this.watcher.unwatch(abs);
        try {
          fs.rmdirSync(abs);
        } catch {
          // 仍被占用：继续等
        }
      }
    }
    if (existsAbs(abs)) console.error('[vault] dir still present after delete (in use by another program):', relPath);
  }

  /** 拖入文件/文件夹导入（M4）：复制进 Vault 原名+原目录树。目标里已有同名条目时不覆盖（覆盖会把同名笔记 / 附件冲掉），
   *  自动改成 -2 / -3；返回导入后的相对路径（界面据此提示） */
  async importExternalUI(srcAbsPaths: string[], targetRelDir: string): Promise<string[]> {
    const imported: string[] = [];
    for (const src of srcAbsPaths) {
      const dstRel = uniqueRel((rel) => this.abs(rel), targetRelDir, path.basename(src));
      const dst = this.abs(dstRel);
      const st = await fs.promises.stat(src);
      if (st.isDirectory()) {
        await copyDirRecursive(src, dst);
      } else {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        await fs.promises.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
      }
      imported.push(dstRel);
    }
    await this.reconcileNow();
    return imported;
  }

  /** 读笔记（fs 明文形态） */
  readNoteBody(relPath: string): string {
    return fs.readFileSync(this.abs(relPath), 'utf8');
  }

  /** 读附件（fs 明文形态） */
  readResourceBuffer(relPath: string): Buffer {
    return fs.readFileSync(this.abs(relPath));
  }
}

/** 导入落点：目标目录里已有同名条目 → 依次试 -2 / -3（不覆盖已有内容） */
function uniqueRel(absOf: (rel: string) => string, parentRel: string, base: string): string {
  const mk = (stem: string) => {
    const dot = base.lastIndexOf('.');
    const name = dot > 0 ? `${base.slice(0, dot)}${stem}${base.slice(dot)}` : `${base}${stem}`;
    return parentRel ? `${parentRel}/${name}` : name;
  };
  if (!fs.existsSync(absOf(mk('')))) return mk('');
  for (let i = 2; i < 1000; i++) if (!fs.existsSync(absOf(mk(`-${i}`)))) return mk(`-${i}`);
  return mk(`-${Date.now()}`);
}

async function copyDirRecursive(src: string, dst: string): Promise<void> {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of await fs.promises.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) await copyDirRecursive(s, d);
    else await fs.promises.copyFile(s, d);
  }
}

export type { CasRow };
