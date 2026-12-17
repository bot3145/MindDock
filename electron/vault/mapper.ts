// 对账引擎（M1 核心）：纯函数 diff，产出操作计划，由 vault.ts 执行。
// 思路：fs 扫描快照 ⇄ vault-index 映射快照 ⇄ 引擎条目快照，三方比对。
//   - fs 新增文件        → 建条目
//   - fs 改文件          → 更新条目
//   - fs 删文件          → 条目进回收站
//   - 引擎新增（同步到达）→ 写文件（已有同内容文件则收编）
//   - 引擎改（同步到达）  → 写文件
//   - 引擎删（同步删除）  → 删文件（有本地未同步改动 → 先落 conflict 副本）
//   - 双方都改            → 引擎（远端）版本落 *.conflict.md，本地版本继续生效
//   - 重命名（换路径同内容）→ 按内容哈希配对识别为 rename，保留链接；目录按子树签名识别
// 三方判定依据：cas.hash = fs 原始文件哈希；cas.ehash = 入库时引擎体哈希。二者独立判定改动方向。
// 本轮目录改名经 pathRewrites 换算子项路径（父目录改名时子项前缀已变）。
// 幂等：任意时刻重复执行收敛到一致状态；杀进程重启后重跑无损。
import type { CasRow, MapRow } from './indexdb';
import { posixDirOf } from './linkconv';
import { ASSETS_SUFFIX } from './assets';
import { bodyHash } from './cas';

// —— 快照类型 ——
export interface FsFileNode {
  relPath: string;
  size: number;
  mtime: number;
  hash: string;
}
export interface FsDirNode {
  relPath: string;
}
export interface FsSnapshot {
  dirs: FsDirNode[];
  files: FsFileNode[];
}

export interface EngineFolder {
  id: string;
  parentId: string;
  title: string;
}
export interface EngineNote {
  id: string;
  parentId: string;
  title: string;
  body: string;
}
export interface EngineResource {
  id: string;
  title: string;
  mime: string;
  blobHash?: string;
  /** 引擎里有没有这个附件的数据文件（false = 只有登记信息：尚未下载，或根本不是笔记附件）。缺省 = 未知 */
  hasBlob?: boolean;
}
export interface EngineSnapshot {
  folders: EngineFolder[];
  notes: EngineNote[];
  resources: EngineResource[];
}

export interface MapSnapshot {
  rows: MapRow[];
  cas: CasRow[];
}

// —— 操作计划 ——
// oldRelPath：映射/cas 当前所在路径（目录改名级联时 ≠ relPath）
export type Op =
  // 目录
  | { type: 'createFolder'; relPath: string; parentRelPath: string; title: string; adoptEngineId?: string }
  | { type: 'renameFolder'; id: string; oldRelPath: string; newRelPath: string; newTitle: string }
  | { type: 'trashFolder'; id: string; relPath: string }
  | { type: 'mkdirFromEngine'; id: string; parentRelPath: string; title: string }
  | { type: 'adoptFolder'; id: string; relPath: string }
  // 笔记
  | { type: 'upsertNote'; relPath: string; oldRelPath?: string; parentRelPath: string; title: string; id: string | null }
  | { type: 'adoptNote'; id: string; relPath: string; engineBody: string }
  | { type: 'renameNote'; id: string; oldRelPath: string; newRelPath: string; newTitle: string }
  | { type: 'trashNote'; id: string; relPath: string }
  | { type: 'writeNoteFromEngine'; id: string; relPath: string; oldRelPath?: string; body: string }
  | { type: 'conflictNote'; id: string; relPath: string; oldRelPath?: string; engineBody: string }
  | { type: 'deleteNoteFile'; id: string; relPath: string; oldRelPath?: string }
  | { type: 'cleanupMap'; id: string; relPath: string }
  // 资源
  | { type: 'upsertResource'; relPath: string; oldRelPath?: string; title: string; id: string | null }
  | { type: 'adoptResource'; id: string; relPath: string }
  | { type: 'renameResource'; id: string; oldRelPath: string; newRelPath: string }
  | { type: 'deleteResource'; id: string; relPath: string }
  | { type: 'deleteResourceFile'; id: string; relPath: string; oldRelPath?: string }
  | { type: 'writeResourceFromEngine'; id: string; relPath: string; title: string };

export interface ReconcilePlan {
  ops: Op[];
  conflicts: number;
  stats: { created: number; updated: number; renamed: number; trashed: number; written: number };
}

export type IgnoreFn = (relPath: string, isDir: boolean) => boolean;

export interface ReconcileOptions {
  ignore?: IgnoreFn;
  sanitize: (seg: string) => string;
  disambiguate: (name: string, exists: (c: string) => boolean) => string;
  // 读 fs 原文（文件可能消失 → null）
  fsFileBody: (relPath: string) => string | null;
  // fs 原文 → 引擎体（相对链接 → :/{id}），收编判定用
  fsToEngine: (raw: string, noteRelPath: string) => string;
}

function dirname(p: string): string {
  return posixDirOf(p);
}

function stemOf(p: string): string {
  const base = p.slice(p.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/** 目录名用完整末段（不剥「扩展名」：「游记.assets」必须原样作为引擎标题，其他端才能按标题重建出同名目录） */
function baseNameOf(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

/** 某个目录在引擎里可能被记成的标题：完整目录名，或旧版规则下去掉末段「扩展名」的形式 */
function folderTitlesOf(dirRelPath: string): string[] {
  const base = baseNameOf(dirRelPath);
  return base.includes('.') ? [base, stemOf(base)] : [base];
}

// 目录子树签名：子树内全部文件哈希排序拼接（识别目录重命名）
function dirSignatureFs(prefix: string, files: FsFileNode[]): string {
  const parts: string[] = [];
  for (const f of files) {
    if (f.relPath.startsWith(prefix + '/')) {
      parts.push(f.relPath.slice(prefix.length + 1) + ':' + f.hash);
    }
  }
  return parts.sort().join('|');
}

function dirSignatureDb(prefix: string, cas: CasRow[]): string {
  const parts: string[] = [];
  for (const c of cas) {
    if (c.relPath.startsWith(prefix + '/')) {
      parts.push(c.relPath.slice(prefix.length + 1) + ':' + c.hash);
    }
  }
  return parts.sort().join('|');
}

export function reconcile(fs: FsSnapshot, db: MapSnapshot, engine: EngineSnapshot, opts: ReconcileOptions): ReconcilePlan {
  const plan: Op[] = [];
  const stats = { created: 0, updated: 0, renamed: 0, trashed: 0, written: 0 };
  let conflicts = 0;

  const fsDirSet = new Set(fs.dirs.map((d) => d.relPath));
  const fsFilesByPath = new Map(fs.files.map((f) => [f.relPath, f]));

  const dbRowsByPath = new Map(db.rows.map((r) => [r.relPath, r]));
  const dbRowsById = new Map(db.rows.map((r) => [r.id, r]));
  const casByPath = new Map(db.cas.map((c) => [c.relPath, c]));

  const folderPathById = new Map<string, string>();
  for (const row of db.rows) {
    if (row.kind === 'folder') folderPathById.set(row.id, row.relPath);
  }
  const engineFolderById = new Map(engine.folders.map((f) => [f.id, f]));
  const engineNoteById = new Map(engine.notes.map((n) => [n.id, n]));
  const engineResById = new Map(engine.resources.map((r) => [r.id, r]));

  const consumedDbFolderPaths = new Set<string>();
  const consumedDbNotePaths = new Set<string>();
  const consumedDbResPaths = new Set<string>();
  // 本轮计划内已占用的落盘路径（文件/目录尚未真正写入，disambiguate 必须可见，
  // 防同名引擎新条目计划出相同 rel_path 撞 UNIQUE(rel_path)）
  const plannedPaths = new Set<string>();

  // 目录改名/删除后，子树由级联更新接管，抑制子项独立 op
  const suppressPrefix = (prefix: string) => {
    for (const row of db.rows) {
      if (row.relPath.startsWith(prefix + '/')) {
        if (row.kind === 'note') consumedDbNotePaths.add(row.relPath);
        if (row.kind === 'resource') consumedDbResPaths.add(row.relPath);
        if (row.kind === 'folder') consumedDbFolderPaths.add(row.relPath);
      }
    }
  };

  // 本轮目录改名的路径重写表（随 renameFolder op 实时增长）：
  // 子项/后续 pass 据此换算到 fs 现路径，执行器 renameFolder 的前缀级联覆盖其映射更新
  const pathRewrites: [string, string][] = [];
  const applyRewrites = (p: string): string => {
    let out = p;
    for (const [o, n] of pathRewrites) {
      if (out === o || out.startsWith(o + '/')) out = n + out.slice(o.length);
    }
    return out;
  };

  // ================== 目录 pass ==================
  const fsDirsSorted = [...fs.dirs]
    .filter((d) => !opts.ignore?.(d.relPath, true))
    .sort((a, b) => a.relPath.split('/').length - b.relPath.split('/').length || a.relPath.localeCompare(b.relPath));

  const unmatchedDbFolders: MapRow[] = [];
  for (const row of db.rows) {
    if (row.kind === 'folder' && !fsDirSet.has(row.relPath)) unmatchedDbFolders.push(row);
  }

  const mappedFolderIds = new Set(db.rows.filter((r) => r.kind === 'folder').map((r) => r.id));

  for (const dir of fsDirsSorted) {
    const existing = dbRowsByPath.get(dir.relPath);
    if (existing && existing.kind === 'folder') continue;
    // 路径未匹配 → 先试重命名配对（同父目录 + 子树签名一致）
    // 注意：fs 侧签名按新路径取（文件已在新目录下），db 侧按旧路径取
    const parent = dirname(dir.relPath);
    let matched: MapRow | null = null;
    const signature = dirSignatureFs(dir.relPath, fs.files);
    for (const cand of unmatchedDbFolders) {
      if (consumedDbFolderPaths.has(cand.relPath)) continue;
      if (dirname(cand.relPath) !== parent) continue;
      if (signature === dirSignatureDb(cand.relPath, db.cas)) {
        matched = cand;
        break;
      }
    }
    if (!matched && signature !== '') {
      // 跨目录搬家：原位置的同级候选没有，而别处有一个「原位置已消失、子树内容完全一致」的非空目录
      // （笔记移动时它的附件层级跟着走；用户在资源管理器里拖动整个笔记本同理）→ 认定为同一个目录，
      // 否则会被当成「删一个、建一个」，同步到其他端会丢这个目录的身份。
      const elsewhere = unmatchedDbFolders.filter(
        (c) => !consumedDbFolderPaths.has(c.relPath) && signature === dirSignatureDb(c.relPath, db.cas),
      );
      if (elsewhere.length === 1 && !fsDirSet.has(elsewhere[0]!.relPath)) matched = elsewhere[0]!;
    }
    if (matched) {
      consumedDbFolderPaths.add(matched.relPath);
      suppressPrefix(matched.relPath);
      plan.push({ type: 'renameFolder', id: matched.id, oldRelPath: matched.relPath, newRelPath: dir.relPath, newTitle: baseNameOf(dir.relPath) });
      pathRewrites.push([matched.relPath, dir.relPath]);
      stats.renamed++;
    } else {
      // 级联覆盖检查：该目录是否已由本轮某次 renameFolder 的前缀级联接管（父目录改名场景）
      const covered = [...dbRowsByPath.values()].some(
        (r) => r.kind === 'folder' && consumedDbFolderPaths.has(r.relPath) && applyRewrites(r.relPath) === dir.relPath
      );
      if (covered) continue;
      // 引擎已有同标题、同父目录、未映射的笔记本（同步先到）→ 收编
      const adopt = engine.folders.find((f) => !mappedFolderIds.has(f.id) && folderTitlesOf(dir.relPath).includes(f.title) && (folderPathById.get(f.parentId) ?? '') === parent);
      plan.push({ type: 'createFolder', relPath: dir.relPath, parentRelPath: parent, title: baseNameOf(dir.relPath), adoptEngineId: adopt?.id });
      stats.created++;
    }
  }

  for (const row of unmatchedDbFolders) {
    if (consumedDbFolderPaths.has(row.relPath)) continue;
    plan.push({ type: 'trashFolder', id: row.id, relPath: row.relPath });
    stats.trashed++;
  }

  // 引擎新目录（同步到达的笔记本）→ 建目录；目录已存在则直接收编（索引重建场景）
  for (const f of engine.folders) {
    if (mappedFolderIds.has(f.id)) continue;
    const parentRel = folderPathById.get(f.parentId) ?? '';
    const rel = parentRel ? `${parentRel}/${opts.sanitize(f.title)}` : opts.sanitize(f.title);
    if (fsDirSet.has(rel)) {
      plan.push({ type: 'adoptFolder', id: f.id, relPath: rel });
    } else {
      plannedPaths.add(rel); // 执行器按 title 派生同名目录，占位防后续计划撞名
      plan.push({ type: 'mkdirFromEngine', id: f.id, parentRelPath: parentRel, title: f.title });
      stats.written++;
    }
  }

  // 已匹配目录的引擎侧改名（同步到达的 title 变更）→ 改目录名
  for (const row of db.rows) {
    if (row.kind !== 'folder' || !fsDirSet.has(row.relPath) || consumedDbFolderPaths.has(row.relPath)) continue;
    const f = engineFolderById.get(row.id);
    if (!f) continue;
    // 引擎标题与目录名对不上才算「引擎侧改名」；旧版曾把标题记成去掉末段「扩展名」的形式，仍视为一致，不触发重命名
    const known = new Set([...folderTitlesOf(row.origPath ?? row.relPath), ...folderTitlesOf(row.relPath)]);
    if (!known.has(f.title)) {
      const parentRel = dirname(row.relPath);
      let newRel = parentRel ? `${parentRel}/${opts.sanitize(f.title)}` : opts.sanitize(f.title);
      newRel = opts.disambiguate(newRel, (c) => fsDirSet.has(c) && c !== row.relPath);
      plan.push({ type: 'renameFolder', id: row.id, oldRelPath: row.relPath, newRelPath: newRel, newTitle: f.title });
      pathRewrites.push([row.relPath, newRel]);
      stats.renamed++;
      consumedDbFolderPaths.add(row.relPath);
      suppressPrefix(row.relPath);
    }
  }

  // ================== 笔记 pass ==================
  const mdFiles = fs.files.filter((f) => f.relPath.toLowerCase().endsWith('.md') && !opts.ignore?.(f.relPath, false));
  // 引擎目录 → vault 路径：已映射用映射路径；未映射（同步新到）沿引擎父链推导
  const engineFolderPath = (folderId: string, seen = new Set<string>()): string => {
    const mapped = folderPathById.get(folderId);
    if (mapped !== undefined) return applyRewrites(mapped);
    const f = engine.folders.find((x) => x.id === folderId);
    if (!f || seen.has(folderId)) return '';
    seen.add(folderId);
    const parent = f.parentId ? engineFolderPath(f.parentId, seen) : '';
    const seg = opts.sanitize(f.title);
    return parent ? `${parent}/${seg}` : seg;
  };
  // db 行 → fs 现路径（含级联改写）；返回 null 表示 fs 上已不存在
  const noteFsPath = (row: MapRow): string | null => {
    const eff = applyRewrites(row.relPath);
    return fsFilesByPath.has(eff) ? eff : null;
  };
  const noteRowByFsPath = new Map<string, MapRow>();
  for (const row of db.rows) {
    if (row.kind !== 'note') continue;
    const eff = noteFsPath(row);
    if (eff) noteRowByFsPath.set(eff, row);
  }

  const unmatchedDbNotes: MapRow[] = [];
  for (const row of db.rows) {
    if (row.kind === 'note' && !noteFsPath(row)) unmatchedDbNotes.push(row);
  }

  // fs 新增/改名的 md（级联覆盖的行不算新增）
  for (const f of mdFiles) {
    if (noteRowByFsPath.has(f.relPath)) continue;
    const parent = dirname(f.relPath);
    const candidates = unmatchedDbNotes
      .filter((c) => !consumedDbNotePaths.has(c.relPath))
      .map((c) => ({ row: c, cas: casByPath.get(c.relPath) }))
      .filter((x) => x.cas && x.cas.hash === f.hash)
      .sort((a, b) => {
        const pa = dirname(a.row.relPath) === parent ? 0 : 1;
        const pb = dirname(b.row.relPath) === parent ? 0 : 1;
        return pa - pb || a.row.relPath.localeCompare(b.row.relPath);
      });
    if (candidates.length > 0) {
      const chosen = candidates[0].row;
      consumedDbNotePaths.add(chosen.relPath);
      plan.push({ type: 'renameNote', id: chosen.id, oldRelPath: chosen.relPath, newRelPath: f.relPath, newTitle: stemOf(f.relPath) });
      stats.renamed++;
    } else {
      plan.push({ type: 'upsertNote', relPath: f.relPath, parentRelPath: parent, title: stemOf(f.relPath), id: null });
      stats.created++;
    }
  }

  // 已按路径匹配的 md（含级联覆盖）：三方判定改动方向
  for (const f of mdFiles) {
    const row = noteRowByFsPath.get(f.relPath);
    if (!row || consumedDbNotePaths.has(row.relPath)) continue;
    const note = engineNoteById.get(row.id);
    if (!note) continue; // 引擎侧已删 → deleteNoteFile 分支在下方处理
    const cas = casByPath.get(row.relPath);
    const fileChanged = !cas || cas.hash !== f.hash;
    // 引擎侧是否也改过：引擎体哈希 vs 入库时记录的 ehash（不能因 fs 未变就早退）
    const engineDiff = cas ? bodyHash(note.body) !== (cas.ehash ?? null) : true;
    if (!fileChanged && !engineDiff) continue; // 两边都没变
    if (fileChanged && engineDiff) {
      // 双向都改 → 冲突：远端（引擎）版本落 *.conflict.md
      plan.push({ type: 'conflictNote', id: row.id, relPath: f.relPath, oldRelPath: row.relPath, engineBody: note.body });
      conflicts++;
      stats.updated++;
    } else if (engineDiff) {
      // 引擎改（同步到达）→ 写文件
      plan.push({ type: 'writeNoteFromEngine', id: row.id, relPath: f.relPath, oldRelPath: row.relPath, body: note.body });
      stats.written++;
    } else if (fileChanged) {
      // fs 改（引擎未变）→ 更新引擎
      plan.push({ type: 'upsertNote', relPath: f.relPath, oldRelPath: row.relPath, parentRelPath: dirname(f.relPath), title: stemOf(f.relPath), id: row.id });
      stats.updated++;
    }
  }

  // 引擎侧改名/移动（映射存在、文件还在、title/parent 变了）
  for (const row of db.rows) {
    if (row.kind !== 'note' || consumedDbNotePaths.has(row.relPath)) continue;
    const eff = noteFsPath(row);
    if (!eff) continue;
    const note = engineNoteById.get(row.id);
    if (!note) continue;
    const origStem = row.origPath ? stemOf(row.origPath) : stemOf(row.relPath);
    const parentPath = applyRewrites(folderPathById.get(note.parentId) ?? '');
    const expectedParent = dirname(eff);
    const titleChanged = note.title !== origStem && note.title !== stemOf(eff);
    const parentChanged = parentPath !== expectedParent;
    if (!titleChanged && !parentChanged) continue;
    const name = titleChanged ? opts.sanitize(note.title) : stemOf(eff);
    let newRel = (parentChanged ? (parentPath ? `${parentPath}/` : '') : `${expectedParent}/`) + name + '.md';
    newRel = opts.disambiguate(newRel, (c) => fsFilesByPath.has(c) && c !== eff);
    plan.push({ type: 'renameNote', id: row.id, oldRelPath: eff, newRelPath: newRel, newTitle: note.title });
    stats.renamed++;
    consumedDbNotePaths.add(row.relPath);
  }

  // 引擎新增（无映射）的笔记 → 先按「文件名 stem + 内容等价」收编（索引重建场景），否则写文件
  {
    const unmatchedFsMd = mdFiles.filter((f) => !noteRowByFsPath.has(f.relPath)).map((f) => f.relPath);
    const byStem = new Map<string, string[]>();
    for (const p of unmatchedFsMd) {
      const s = stemOf(p);
      if (!byStem.has(s)) byStem.set(s, []);
      byStem.get(s)!.push(p);
    }
    const adoptedFs = new Set<string>();
    for (const note of engine.notes) {
      if (dbRowsById.has(note.id)) continue;
      const parentPath = engineFolderPath(note.parentId);
      const stem = opts.sanitize(note.title);
      let adopted: string | null = null;
      for (const cand of byStem.get(stem) ?? []) {
        if (adoptedFs.has(cand)) continue;
        const raw = opts.fsFileBody(cand);
        if (raw !== null && opts.fsToEngine(raw, cand) === note.body) {
          adopted = cand;
          break;
        }
      }
      if (adopted) {
        adoptedFs.add(adopted);
        plan.push({ type: 'adoptNote', id: note.id, relPath: adopted, engineBody: note.body });
      } else {
        let rel = (parentPath ? `${parentPath}/` : '') + stem + '.md';
        rel = opts.disambiguate(rel, (c) => fsFilesByPath.has(c) || plannedPaths.has(c));
        plannedPaths.add(rel);
        plan.push({ type: 'writeNoteFromEngine', id: note.id, relPath: rel, body: note.body });
        stats.written++;
      }
    }
  }

  // 映射存在但文件没了（含级联后仍无文件的）→ 进回收站 / 清映射
  for (const row of unmatchedDbNotes) {
    if (consumedDbNotePaths.has(row.relPath)) continue;
    if (engineNoteById.has(row.id)) {
      plan.push({ type: 'trashNote', id: row.id, relPath: row.relPath });
    } else {
      plan.push({ type: 'cleanupMap', id: row.id, relPath: row.relPath });
    }
    stats.trashed++;
  }

  // 引擎侧已删（同步删除）但文件还在 → 删文件；有未同步改动先落 conflict 副本
  for (const row of db.rows) {
    if (row.kind !== 'note' || consumedDbNotePaths.has(row.relPath)) continue;
    if (engineNoteById.has(row.id)) continue;
    const eff = noteFsPath(row);
    if (!eff) continue;
    plan.push({ type: 'deleteNoteFile', id: row.id, relPath: eff, oldRelPath: row.relPath });
    stats.trashed++;
    consumedDbNotePaths.add(row.relPath);
  }

  // ================== 资源 pass ==================
  const otherFiles = fs.files.filter((f) => !f.relPath.toLowerCase().endsWith('.md') && !opts.ignore?.(f.relPath, false));
  const resFsPath = (row: MapRow): string | null => {
    const eff = applyRewrites(row.relPath);
    return fsFilesByPath.has(eff) ? eff : null;
  };
  const resRowByFsPath = new Map<string, MapRow>();
  for (const row of db.rows) {
    if (row.kind !== 'resource') continue;
    const eff = resFsPath(row);
    if (eff) resRowByFsPath.set(eff, row);
  }
  const unmatchedDbRes: MapRow[] = [];
  for (const row of db.rows) {
    if (row.kind === 'resource' && !resFsPath(row)) unmatchedDbRes.push(row);
  }

  for (const f of otherFiles) {
    const row = resRowByFsPath.get(f.relPath);
    if (row) {
      if (consumedDbResPaths.has(row.relPath)) continue;
      const cas = casByPath.get(row.relPath);
      if (cas && cas.hash === f.hash) continue;
      if (!engineResById.has(row.id)) continue; // 引擎已删 → 下方 deleteResourceFile
      plan.push({ type: 'upsertResource', relPath: f.relPath, oldRelPath: row.relPath, title: stemOf(f.relPath), id: row.id });
      stats.updated++;
      continue;
    }
    const candidates = unmatchedDbRes
      .filter((c) => !consumedDbResPaths.has(c.relPath))
      .map((c) => ({ row: c, cas: casByPath.get(c.relPath) }))
      .filter((x) => x.cas && x.cas.hash === f.hash)
      .sort((a, b) => a.row.relPath.localeCompare(b.row.relPath));
    if (candidates.length > 0) {
      const chosen = candidates[0].row;
      consumedDbResPaths.add(chosen.relPath);
      plan.push({ type: 'renameResource', id: chosen.id, oldRelPath: chosen.relPath, newRelPath: f.relPath });
      stats.renamed++;
    } else {
      plan.push({ type: 'upsertResource', relPath: f.relPath, title: stemOf(f.relPath), id: null });
      stats.created++;
    }
  }

  // 引擎侧资源改名（同步改 filename/title）→ 重命名文件
  for (const row of db.rows) {
    if (row.kind !== 'resource' || consumedDbResPaths.has(row.relPath)) continue;
    const eff = resFsPath(row);
    if (!eff) continue;
    const res = engineResById.get(row.id);
    if (!res) continue;
    const origStem = row.origPath ? stemOf(row.origPath) : stemOf(row.relPath);
    const ext = eff.slice(eff.lastIndexOf('.') + 1);
    // 引擎标题自带扩展名（移动端上传的资源 title = 文件名）时，剥掉再比对，避免把「照片.png」当成改名而改成「照片.png.png」
    const title = res.title && ext && res.title.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? res.title.slice(0, -(ext.length + 1)) : res.title;
    if (title && title !== origStem && title !== stemOf(eff)) {
      const parentRel = dirname(eff);
      let newRel = `${parentRel}/${opts.sanitize(title)}.${ext}`;
      newRel = opts.disambiguate(newRel, (c) => fsFilesByPath.has(c) && c !== eff);
      plan.push({ type: 'renameResource', id: row.id, oldRelPath: eff, newRelPath: newRel });
      stats.renamed++;
      consumedDbResPaths.add(row.relPath);
    }
  }

  for (const row of unmatchedDbRes) {
    if (consumedDbResPaths.has(row.relPath)) continue;
    if (engineResById.has(row.id)) {
      plan.push({ type: 'deleteResource', id: row.id, relPath: row.relPath });
    } else {
      plan.push({ type: 'deleteResourceFile', id: row.id, relPath: applyRewrites(row.relPath), oldRelPath: row.relPath });
    }
    stats.trashed++;
  }

  // 引擎新增（无映射）的资源 → 同 stem 且哈希一致的文件直接收编；否则写文件
  const mappedResIds = new Set(db.rows.filter((r) => r.kind === 'resource').map((r) => r.id));
  const resAdoptedFs = new Set<string>();
  for (const res of engine.resources) {
    if (mappedResIds.has(res.id)) continue;
    // 只有登记信息、没有数据文件的附件（尚未下载到，或根本不是笔记附件，如 Dock 图标）：
    // 本轮无事可做，也不能每轮都重排 —— 否则对账永不收敛，「有改动」信号会一轮轮触发同步
    if (res.hasBlob === false) continue;
    const title = res.title || res.id;
    const stem = opts.sanitize(title.includes('.') ? title.slice(0, title.lastIndexOf('.')) : title);
    const host = engine.notes.find((n) => n.body.includes(`:/${res.id}`));
    // 附件落入宿主笔记的附件层级（<笔记目录>/<笔记名>.assets/）；没有宿主笔记 → _attachments 兜底
    const hostDir = host ? engineFolderPath(host.parentId) : '';
    const parentPath = host
      ? (hostDir ? `${hostDir}/` : '') + opts.sanitize(host.title) + ASSETS_SUFFIX
      : '_attachments';
    const ext = extOfTitle(res.title, res.mime);
    let adopted: string | null = null;
    for (const f of otherFiles) {
      if (resAdoptedFs.has(f.relPath)) continue;
      // 已被映射行或本轮计划占用的文件不可再收编，否则 upsertMap 撞 UNIQUE(rel_path)
      if (resRowByFsPath.has(f.relPath) || plannedPaths.has(f.relPath)) continue;
      if (stemOf(f.relPath) !== stem) continue;
      // 文件在宿主笔记的附件层级里，或（旧布局）直接放在宿主笔记旁 → 可收编
      if (host && dirname(f.relPath) !== parentPath && dirname(f.relPath) !== hostDir) continue;
      if (res.blobHash && f.hash !== res.blobHash) continue;
      adopted = f.relPath;
      break;
    }
    if (adopted) {
      resAdoptedFs.add(adopted);
      plan.push({ type: 'adoptResource', id: res.id, relPath: adopted });
    } else {
      // 标题本身已带扩展名（移动端上传的资源 title = 文件名）时不重复追加
      const base = opts.sanitize(res.title || res.id);
      const name = ext && !base.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? `${base}.${ext}` : base;
      let rel = (parentPath ? `${parentPath}/` : '') + name;
      rel = opts.disambiguate(rel, (c) => fsFilesByPath.has(c) || plannedPaths.has(c));
      plannedPaths.add(rel);
      plan.push({ type: 'writeResourceFromEngine', id: res.id, relPath: rel, title: res.title || res.id });
      stats.written++;
    }
  }

  // 引擎侧已删的资源但文件还在 → 删文件
  for (const row of db.rows) {
    if (row.kind !== 'resource' || consumedDbResPaths.has(row.relPath)) continue;
    if (engineResById.has(row.id)) continue;
    const eff = resFsPath(row);
    if (!eff) continue;
    plan.push({ type: 'deleteResourceFile', id: row.id, relPath: eff, oldRelPath: row.relPath });
    stats.trashed++;
  }

  return { ops: plan, conflicts, stats };
}

function extOfTitle(title: string, mime: string): string {
  const dot = title.lastIndexOf('.');
  if (dot > 0 && dot < title.length - 1) return title.slice(dot + 1);
  const map: Record<string, string> = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
    'application/pdf': 'pdf', 'text/plain': 'txt', 'application/zip': 'zip',
  };
  return map[mime] ?? '';
}
