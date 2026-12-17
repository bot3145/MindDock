// tools/lib/common.ts — M13 导入工具公共库（migrate-lite / obsidian-vault / md-folder 共用）。
// 红线实现（AGENTS.md §5）：
//  - 迁移脚本只读原目录：runImport 前后各做一次全目录 sha256 快照，不一致即告警
//  - 写入前强制备份：目标目录存在 → 整目录复制到 `<目标>-backup-YYYYMMDD-HHmmss`
//  - 冲突不覆盖：目标已存在同名文件 → disambiguate 自动改名（a.md → a-2.md），绝不覆盖
//  - 删除一律手动递归（unlinkSync/rmdirSync）：本机 Node 24 的 fs.rmSync 对非 ASCII
//    路径会死锁/静默失败，全程禁用 rmSync
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256Hex } from '../../electron/vault/cas';
import { posixDirOf } from '../../electron/vault/linkconv';
import { disambiguate, sanitizeRelPath } from '../../electron/vault/naming';

// ---------- CLI 参数 ----------

export interface CliArgs {
  src: string;
  dst: string;
  dryRun: boolean;
}

// 支持 `--src X` 与 `--src=X` 两种写法；--dry-run 为布尔开关
export function parseCliArgs(argv: readonly string[]): CliArgs {
  let src = '';
  let dst = '';
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const takeValue = (name: string): string | null => {
      if (a === name) {
        i++;
        return argv[i] ?? null;
      }
      if (a.startsWith(name + '=')) return a.slice(name.length + 1);
      return null;
    };
    const s = takeValue('--src');
    if (s !== null) { src = s; continue; }
    const d = takeValue('--dst');
    if (d !== null) { dst = d; continue; }
    if (a === '--dry-run') { dryRun = true; continue; }
    throw new Error(`无法识别的参数：${a}`);
  }
  if (!src || !dst) throw new Error('缺少 --src 或 --dst 参数');
  return { src, dst, dryRun };
}

// 源/目标合法性：源必须是已存在目录；二者不能相同、不能互为父子（避免自我复制/破坏）
export function assertValidPair(srcDir: string, dstDir: string): void {
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
    throw new Error(`源目录不存在或不是目录：${srcDir}`);
  }
  if (fs.existsSync(dstDir) && !fs.statSync(dstDir).isDirectory()) {
    throw new Error(`目标已存在且不是目录：${dstDir}`);
  }
  const s = path.resolve(srcDir);
  const d = path.resolve(dstDir);
  if (s === d) throw new Error('源目录与目标目录不能相同');
  const relSD = path.relative(s, d);
  if (relSD !== '' && !relSD.startsWith('..') && !path.isAbsolute(relSD)) {
    throw new Error('目标目录不能位于源目录内部');
  }
  const relDS = path.relative(d, s);
  if (relDS !== '' && !relDS.startsWith('..') && !path.isAbsolute(relDS)) {
    throw new Error('源目录不能位于目标目录内部');
  }
}

// 直接以 CLI 运行（而非被测试/其他模块 import）时返回 true
export function isDirectRun(moduleUrl: string): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return moduleUrl === pathToFileURL(path.resolve(arg)).href;
  } catch {
    return false;
  }
}

// ---------- 目录遍历 / 复制 / 删除 ----------

// 递归列出目录下所有文件，返回 POSIX 风格相对路径（按名称排序保证确定性）。
// skipHidden（默认 true）跳过 `.` 开头的文件与目录（.obsidian / .git 等）。
// 符号链接一律跳过（不跟随，避免越界）。
export function listFilesRecursive(rootDir: string, opts?: { skipHidden?: boolean }): string[] {
  const skipHidden = opts?.skipHidden ?? true;
  const out: string[] = [];
  const walk = (rel: string): void => {
    const abs = rel ? path.join(rootDir, ...rel.split('/')) : rootDir;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      if (skipHidden && e.name.startsWith('.')) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(childRel);
      else if (e.isFile()) out.push(childRel);
    }
  };
  walk('');
  return out;
}

// 手动递归复制目录（含隐藏文件；空目录不保留——备份以文件完整性为准）
export function copyDirSync(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const rel of listFilesRecursive(srcDir, { skipHidden: false })) {
    const from = path.join(srcDir, ...rel.split('/'));
    const to = path.join(dstDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

// 手动递归删除：文件 unlinkSync、目录自底向上 rmdirSync。
// 禁用 fs.rmSync（Node 24 + 非 ASCII 路径会死锁/静默失败）。
export function removeTreeSync(target: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(target);
  } catch {
    return; // 不存在即视为已删除
  }
  if (st.isFile() || st.isSymbolicLink()) {
    fs.unlinkSync(target);
    return;
  }
  for (const e of fs.readdirSync(target, { withFileTypes: true })) {
    removeTreeSync(path.join(target, e.name));
  }
  fs.rmdirSync(target);
}

// ---------- 备份（写入前强制） ----------

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function timestampStamp(d: Date = new Date()): string {
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  );
}

// 目标目录存在 → 在写入前把整个目标目录复制到 `<目标>-backup-YYYYMMDD-HHmmss/`
// （同一秒内多次运行自动加序号）。目标不存在 → 无需备份，返回 null。
export function makeBackupDir(dstDir: string): string | null {
  if (!fs.existsSync(dstDir)) return null;
  const base = `${dstDir}-backup-${timestampStamp()}`;
  let backup = base;
  for (let i = 2; fs.existsSync(backup); i++) backup = `${base}-${i}`;
  copyDirSync(dstDir, backup);
  return backup;
}

// ---------- 源目录零修改校验（只读红线） ----------

// 全目录逐字节哈希快照：POSIX 相对路径 → sha256（含隐藏文件）
export function snapshotDir(dir: string): Map<string, string> | null {
  if (!fs.existsSync(dir)) return null;
  const map = new Map<string, string>();
  for (const rel of listFilesRecursive(dir, { skipHidden: false })) {
    map.set(rel, sha256Hex(fs.readFileSync(path.join(dir, ...rel.split('/')))));
  }
  return map;
}

export function snapshotsEqual(a: Map<string, string> | null, b: Map<string, string> | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

// ---------- 写入计划与执行 ----------

export interface PlannedFile {
  kind: 'note' | 'attachment';
  relPath: string; // 目标 POSIX 相对路径（含文件名）
  absSource?: string; // 提供时按字节原样复制（内容不变的文件首选，保证逐字节保真）
  content?: string; // 否则按 UTF-8 写入该文本
  from?: string; // 计划说明：来源标识（日志展示用）
}

export interface ExecOutcome {
  backupPath: string | null;
  placed: { kind: 'note' | 'attachment'; planned: string; final: string }[];
  renamed: number; // 因冲突自动改名的数量（不覆盖红线）
}

// 执行写入计划：先统一解析最终路径（冲突改名，dry-run 同样解析保证「计划即所得」），
// 非 dry-run 时先备份目标目录、再落盘。
export function executePlan(
  plan: PlannedFile[],
  dstDir: string,
  dryRun: boolean,
  log: (line: string) => void,
): ExecOutcome {
  const used = new Set<string>();
  if (fs.existsSync(dstDir)) {
    for (const rel of listFilesRecursive(dstDir, { skipHidden: false })) used.add(rel);
  }
  const placed: { kind: 'note' | 'attachment'; planned: string; final: string; file: PlannedFile }[] = [];
  let renamed = 0;
  for (const f of plan) {
    const safe = sanitizeRelPath(f.relPath);
    const dir = posixDirOf(safe);
    const base = dir ? safe.slice(dir.length + 1) : safe;
    const finalBase = disambiguate(base, (c) => used.has(dir ? `${dir}/${c}` : c));
    const finalRel = dir ? `${dir}/${finalBase}` : finalBase;
    if (finalBase !== base) renamed++;
    used.add(finalRel);
    placed.push({ kind: f.kind, planned: safe, final: finalRel, file: f });
  }

  if (dryRun) {
    for (const p of placed) log(`[dry-run] ${p.final}${p.file.from ? `  ← ${p.file.from}` : ''}`);
    log('[dry-run] 未写入任何文件');
    return {
      backupPath: null,
      placed: placed.map(({ kind, planned, final }) => ({ kind, planned, final })),
      renamed,
    };
  }

  // 备份先于任何写入（红线：写入目标前强制备份）
  const backupPath = makeBackupDir(dstDir);
  if (backupPath) log(`[backup] 目标目录已存在，已完整备份到 ${backupPath}`);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const p of placed) {
    const abs = path.join(dstDir, ...p.final.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (p.file.absSource !== undefined) fs.copyFileSync(p.file.absSource, abs);
    else fs.writeFileSync(abs, p.file.content ?? '', 'utf8');
    log(`[write] ${p.final}`);
  }
  return {
    backupPath,
    placed: placed.map(({ kind, planned, final }) => ({ kind, planned, final })),
    renamed,
  };
}

// ---------- 统一入口 ----------

export interface ImportResult {
  tool: string;
  dryRun: boolean;
  srcDir: string;
  dstDir: string;
  backupPath: string | null; // dry-run 或目标不存在时为 null
  notes: string[]; // 实际（或计划）落盘的笔记相对路径（冲突改名后）
  attachments: string[];
  warnings: string[];
  counts: { notes: number; attachments: number; skipped: number; renamed: number };
  srcUnchanged: boolean; // 源目录迁移前后逐字节一致（只读红线）
}

export interface RunImportOptions {
  tool: string;
  src: string;
  dst: string;
  dryRun?: boolean;
  log?: (line: string) => void;
  buildPlan: (ctx: {
    srcDir: string;
    warnings: string[];
    log: (line: string) => void;
  }) => { plan: PlannedFile[]; skipped: number };
}

// 三个导入工具共用的骨架：校验 → 快照 → 建计划 → 执行（先备份）→ 快照比对
export function runImport(opts: RunImportOptions): ImportResult {
  const srcDir = path.resolve(opts.src);
  const dstDir = path.resolve(opts.dst);
  const dryRun = opts.dryRun ?? false;
  const log = opts.log ?? ((line: string) => console.log(line));
  assertValidPair(srcDir, dstDir);
  const warnings: string[] = [];
  const before = snapshotDir(srcDir);
  const { plan, skipped } = opts.buildPlan({ srcDir, warnings, log });
  log(`[plan] ${opts.tool}: 待写入 ${plan.length} 个文件${dryRun ? '（dry-run，不写入）' : ''}`);
  const outcome = executePlan(plan, dstDir, dryRun, log);
  const after = snapshotDir(srcDir);
  const srcUnchanged = snapshotsEqual(before, after);
  if (!srcUnchanged) warnings.push('源目录内容在迁移前后发生了变化（违反只读红线）');
  const notes = outcome.placed.filter((p) => p.kind === 'note').map((p) => p.final);
  const attachments = outcome.placed.filter((p) => p.kind === 'attachment').map((p) => p.final);
  return {
    tool: opts.tool,
    dryRun,
    srcDir,
    dstDir,
    backupPath: outcome.backupPath,
    notes,
    attachments,
    warnings,
    counts: { notes: notes.length, attachments: attachments.length, skipped, renamed: outcome.renamed },
    srcUnchanged,
  };
}

// ---------- 文本小工具 ----------

// 非 md 源文件（.txt / .jsonl / .json）转笔记：原文逐字包进围栏代码块（零丢失、可搜索）
export function fencedNote(lang: string, text: string): string {
  const runs = [...text.matchAll(/`{3,}/g)].map((m) => m[0].length);
  const fence = '`'.repeat(Math.max(3, (runs.length ? Math.max(...runs) : 2) + 1));
  const body = text.endsWith('\n') ? text : `${text}\n`;
  return `${fence}${lang}\n${body}${fence}\n`;
}

// 'a/b/c.txt' → 'a/b/c.md'（仅替换最后一个扩展名）
export function replaceExt(relPath: string, ext: string): string {
  const i = relPath.lastIndexOf('.');
  const stem = i > relPath.lastIndexOf('/') ? relPath.slice(0, i) : relPath;
  return `${stem}.${ext}`;
}

export function fileExt(relPath: string): string {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}

export function pathBasename(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1);
}
