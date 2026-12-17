// tools/obsidian-vault/index.ts — M13：Obsidian vault → MindDock Vault 导入。
//
// 规则：
//  - 递归读取 .md，保持目录树原样落到目标；跳过 `.obsidian/` 等隐藏目录（`.` 开头）与符号链接
//  - 非 md 文件原样字节复制（作为附件，保持目录树）——嵌入/链接指向它们才有意义
//  - [[wikilink]] 转相对 md 链接：
//      * 目标按文件名匹配（带扩展名精确匹配；无扩展名优先 .md 同名 stem，再任意文件 stem，
//        大小写不敏感兜底），路径式目标（含 /）支持 vault 根相对与后缀匹配
//      * 匹配范围优先「笔记同目录/子目录」内唯一目标；该范围无结果时回退全 vault 唯一目标；
//        多义或缺失 → 保留原文并计入 warning
//      * `[[目标|别名]]` → `[别名](相对路径)`；`[[目标#锚点]]` 锚点保留（空格编码为 %20）；
//        `![[...]]` 嵌入 → `![](相对路径)`；`[[#锚点]]` 纯页内锚点保留
//  - `.obsidian` 等配置不迁移
//  - 写入前把整个目标目录备份到 `<目标>-backup-YYYYMMDD-HHmmss/`；冲突改名不覆盖；--dry-run 支持
//  - 源目录只读，前后 sha256 快照校验
//
// CLI：node tools/obsidian-vault/index.mjs --src <obsidian仓库目录> --dst <vault目录> [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import { posixDirOf, relPathBetween } from '../../electron/vault/linkconv';
import {
  isDirectRun,
  listFilesRecursive,
  parseCliArgs,
  pathBasename,
  runImport,
  type ImportResult,
  type PlannedFile,
} from '../lib/common';

// 与 electron/vault/linkconv.ts 内部 encodeLinkPath 同规则（该函数未导出，此处等价复刻）：
// 仅编码破坏 md 链接解析的字符（空格/括号/引号/% 等），CJK 保持原样
function encodeLinkPath(p: string): string {
  return p.replace(/[\s()"<>%]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

const WIKI_RE = /(!?)\[\[([^\[\]]+?)\]\]/g;

function stemOf(relPath: string): string {
  const base = pathBasename(relPath);
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(0, i) : base;
}

function isMdFile(relPath: string): boolean {
  return relPath.toLowerCase().endsWith('.md');
}

// 目标串 → 全 vault 候选文件（相对路径）列表
function matchByTarget(target: string, files: readonly string[]): string[] {
  if (target.includes('/')) {
    // 路径式目标：vault 根相对精确 → 补 .md → 后缀匹配 → 大小写不敏感兜底
    const exact = files.filter((f) => f === target);
    if (exact.length > 0) return exact;
    const withMd = files.filter((f) => f === target + '.md');
    if (withMd.length > 0) return withMd;
    const suffix = files.filter((f) => f.endsWith('/' + target));
    if (suffix.length > 0) return suffix;
    const suffixMd = files.filter((f) => f.endsWith('/' + target + '.md'));
    if (suffixMd.length > 0) return suffixMd;
    const lower = target.toLowerCase();
    const ciSuffix = files.filter((f) => f.toLowerCase().endsWith('/' + lower));
    if (ciSuffix.length > 0) return ciSuffix;
    return files.filter((f) => f.toLowerCase().endsWith('/' + lower + '.md'));
  }
  const withExt = files.filter((f) => pathBasename(f) === target);
  if (withExt.length > 0) return withExt;
  const ciExt = files.filter((f) => pathBasename(f).toLowerCase() === target.toLowerCase());
  if (ciExt.length > 0) return ciExt;
  if (!target.includes('.')) {
    const mdStem = files.filter((f) => isMdFile(f) && stemOf(f) === target);
    if (mdStem.length > 0) return mdStem;
    const mdStemCi = files.filter((f) => isMdFile(f) && stemOf(f).toLowerCase() === target.toLowerCase());
    if (mdStemCi.length > 0) return mdStemCi;
    const anyStem = files.filter((f) => stemOf(f) === target);
    if (anyStem.length > 0) return anyStem;
  }
  return [];
}

// 解析 wikilink 目标：优先笔记同目录/子目录内唯一匹配，其次全 vault 唯一匹配；
// 多义返回 ambiguous，无匹配返回 missing（调用方保留原文并记 warning）
export function resolveWikiTarget(
  target: string,
  noteDir: string,
  files: readonly string[],
): { file: string | null; reason: 'missing' | 'ambiguous' } {
  const inSubtree = (f: string): boolean => noteDir === '' || f.startsWith(noteDir + '/');
  const matches = matchByTarget(target, files);
  const sub = matches.filter(inSubtree);
  if (sub.length === 1) return { file: sub[0], reason: 'missing' };
  if (sub.length > 1) return { file: null, reason: 'ambiguous' };
  if (matches.length === 1) return { file: matches[0], reason: 'missing' };
  if (matches.length > 1) return { file: null, reason: 'ambiguous' };
  return { file: null, reason: 'missing' };
}

// [[wikilink]] → 相对 md 链接转换（不可解析的原样保留）
export function convertWikilinks(
  md: string,
  noteRel: string,
  files: readonly string[],
): { text: string; changed: boolean; unresolved: number; ambiguous: number } {
  let changed = false;
  let unresolved = 0;
  let ambiguous = 0;
  const noteDir = posixDirOf(noteRel);
  const text = md.replace(WIKI_RE, (full, bang: string, inner: string) => {
    let target = inner;
    let alias = '';
    const pipe = inner.indexOf('|');
    if (pipe >= 0) {
      target = inner.slice(0, pipe);
      alias = inner.slice(pipe + 1).trim();
    }
    target = target.trim();
    let anchor = '';
    const hash = target.indexOf('#');
    if (hash >= 0) {
      anchor = target.slice(hash + 1);
      target = target.slice(0, hash).trim();
    }
    if (!target) return full; // [[#锚点]] 纯页内锚点 → 保留
    const m = resolveWikiTarget(target, noteDir, files);
    if (!m.file) {
      if (m.reason === 'ambiguous') ambiguous++;
      else unresolved++;
      return full;
    }
    const rel = relPathBetween(noteDir, m.file);
    let label = alias;
    if (!label && bang !== '!') {
      // 普通链接缺省用目标名（去 .md）；嵌入 ![[...]] 按规范转为空 alt：![](相对路径)
      const base = target.split('/').pop() ?? target;
      label = base.toLowerCase().endsWith('.md') ? base.slice(0, -3) : base;
    }
    const anchorPart = anchor ? '#' + encodeLinkPath(anchor) : '';
    changed = true;
    return `${bang}[${label}](${encodeLinkPath(rel)}${anchorPart})`;
  });
  return { text, changed, unresolved, ambiguous };
}

function buildObsidianPlan(ctx: { srcDir: string; warnings: string[]; log: (line: string) => void }): {
  plan: PlannedFile[];
  skipped: number;
} {
  const { srcDir, warnings } = ctx;
  const files = listFilesRecursive(srcDir, { skipHidden: true });
  const plan: PlannedFile[] = [];
  let unresolvedTotal = 0;
  let ambiguousTotal = 0;
  for (const rel of files) {
    const abs = path.join(srcDir, ...rel.split('/'));
    if (isMdFile(rel)) {
      const raw = fs.readFileSync(abs, 'utf8');
      const conv = convertWikilinks(raw, rel, files);
      unresolvedTotal += conv.unresolved;
      ambiguousTotal += conv.ambiguous;
      plan.push(
        conv.changed
          ? { kind: 'note', relPath: rel, content: conv.text, from: rel }
          : { kind: 'note', relPath: rel, absSource: abs, from: rel },
      );
    } else {
      plan.push({ kind: 'attachment', relPath: rel, absSource: abs, from: rel });
    }
  }
  if (unresolvedTotal > 0) warnings.push(`${unresolvedTotal} 个 wikilink 未找到目标，已保留原文`);
  if (ambiguousTotal > 0) warnings.push(`${ambiguousTotal} 个 wikilink 目标多义，已保留原文`);
  return { plan, skipped: 0 };
}

export function runObsidianImport(opts: {
  src: string;
  dst: string;
  dryRun?: boolean;
  log?: (line: string) => void;
}): ImportResult {
  return runImport({
    tool: 'obsidian-vault',
    src: opts.src,
    dst: opts.dst,
    dryRun: opts.dryRun,
    log: opts.log,
    buildPlan: buildObsidianPlan,
  });
}

// ---------- CLI ----------

function main(argv: readonly string[]): number {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (e) {
    console.error('用法：node tools/obsidian-vault/index.mjs --src <obsidian仓库目录> --dst <vault目录> [--dry-run]');
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  try {
    const res = runObsidianImport({ src: args.src, dst: args.dst, dryRun: args.dryRun });
    console.log(
      `[done] 笔记 ${res.counts.notes}，附件 ${res.counts.attachments}，改名 ${res.counts.renamed}` +
        (res.warnings.length > 0 ? `，警告 ${res.warnings.length}` : ''),
    );
    for (const w of res.warnings) console.error(`[warn] ${w}`);
    if (res.dryRun) console.log('[dry-run] 完成计划推演，未写入任何文件');
    else if (res.backupPath) console.log(`[backup] ${res.backupPath}`);
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    return 1;
  }
}

if (isDirectRun(import.meta.url)) process.exitCode = main(process.argv.slice(2));
