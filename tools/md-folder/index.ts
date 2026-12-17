// tools/md-folder/index.ts — M13：散落 MD 目录 → MindDock Vault 导入。
//
// 规则：
//  - 递归读取，保持目录树原样落到目标
//  - *.md → 笔记（内容逐字节不变）；非 md 文件原样字节复制（作为附件）
//  - 跳过 `.` 开头的隐藏文件/目录（.git 等）与符号链接
//  - 写入前把整个目标目录备份到 `<目标>-backup-YYYYMMDD-HHmmss/`；冲突改名不覆盖；--dry-run 支持
//  - 源目录只读，前后 sha256 快照校验
//
// CLI：node tools/md-folder/index.mjs --src <md目录> --dst <vault目录> [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import {
  isDirectRun,
  listFilesRecursive,
  parseCliArgs,
  runImport,
  type ImportResult,
  type PlannedFile,
} from '../lib/common';

function buildMdFolderPlan(ctx: { srcDir: string; warnings: string[]; log: (line: string) => void }): {
  plan: PlannedFile[];
  skipped: number;
} {
  const { srcDir } = ctx;
  const plan: PlannedFile[] = [];
  for (const rel of listFilesRecursive(srcDir, { skipHidden: true })) {
    const abs = path.join(srcDir, ...rel.split('/'));
    const kind = rel.toLowerCase().endsWith('.md') ? 'note' : 'attachment';
    plan.push({ kind, relPath: rel, absSource: abs, from: rel });
  }
  return { plan, skipped: 0 };
}

export function runMdFolderImport(opts: {
  src: string;
  dst: string;
  dryRun?: boolean;
  log?: (line: string) => void;
}): ImportResult {
  return runImport({
    tool: 'md-folder',
    src: opts.src,
    dst: opts.dst,
    dryRun: opts.dryRun,
    log: opts.log,
    buildPlan: buildMdFolderPlan,
  });
}

// ---------- CLI ----------

function main(argv: readonly string[]): number {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (e) {
    console.error('用法：node tools/md-folder/index.mjs --src <md目录> --dst <vault目录> [--dry-run]');
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  try {
    const res = runMdFolderImport({ src: args.src, dst: args.dst, dryRun: args.dryRun });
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
