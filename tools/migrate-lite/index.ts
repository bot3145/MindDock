// tools/migrate-lite/index.ts — M13：旧 lite 数据目录 → MindDock Vault 迁移。
//
// lite 数据目录（D:\Projects\MindDock知坞\WorkTop\lite\data 形态）：
//   待办.md    — `- [ ] 文本 #标签 @YYYY-MM-DD` 行
//   导航.md    — `# 导航` + `## 分类` + `- [标题](url)`
//   速记.md    — `## MM-DD HH:mm`（或完整日期）分节
//   资产.md    — `# 资产` + `## 资产名` + `- 主机: x` `- 端口: x` `- 分组: x` `- 项目: x`
//                `- 备注: x` `- 状态: up|down · ISO时间` `- 链接: [label](url)` `- 凭据: {JSON}`
//   凭据.md    — `## 资产名` + `- 凭据: {JSON}`
//   密钥/*.md|txt、对话/会话/*.jsonl（兼容 .json）
//
// 迁移规则：
//   - 每个数据文件 → Vault 内一个笔记，统一放 `导入自Lite/`（密钥逐个放 `导入自Lite/密钥/`，
//     会话逐个放 `导入自Lite/对话/会话/`）
//   - 资产中的内联 `- 凭据: {JSON}` 行剥离，合并进 `凭据.md` 笔记（凭据.md 不存在则合成）；
//     与既有条目完全相同的凭据行去重，不重复写入
//   - 非 .md 源文件（.txt / .jsonl / .json）→ 同名 .md 笔记，原文逐字包进围栏代码块（零丢失）
//   - 其余文件（设置.json、cache/、tokens/ 等）不迁移，仅计数跳过
//   - 写入前把整个目标目录备份到 `<目标>-backup-YYYYMMDD-HHmmss/`；冲突改名不覆盖
//   - 源目录只读，前后 sha256 快照校验
//
// CLI：node tools/migrate-lite/index.mjs --src <lite数据目录> --dst <vault目录> [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeSegment } from '../../electron/vault/naming';
import {
  fencedNote,
  fileExt,
  isDirectRun,
  listFilesRecursive,
  parseCliArgs,
  replaceExt,
  runImport,
  type ImportResult,
  type PlannedFile,
} from '../lib/common';

const LITE_ROOT = '导入自Lite';
const LITE_TOP_FILES = ['待办.md', '导航.md', '速记.md', '资产.md', '凭据.md'] as const;
const LITE_DIRS = ['密钥', '对话'] as const;

// 资产/凭据文件中的内联凭据行：`- 凭据: {JSON}`
const CRED_LINE_RE = /^\s*-\s*凭据:\s*(\{.*\})\s*$/;
const SECTION_RE = /^##\s+(.+?)\s*$/;

export interface CredItem {
  asset: string; // 所属资产名（## 小节标题），无小节时为 '(未命名)'
  line: string; // 规范化后的凭据行 `- 凭据: {JSON}`
}

// 从资产 md 中剥离内联凭据行；返回剥离后的正文与收集到的凭据项
export function stripInlineCredentials(content: string): { content: string; stripped: CredItem[] } {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const out: string[] = [];
  const stripped: CredItem[] = [];
  let asset = '';
  for (const line of lines) {
    const m = CRED_LINE_RE.exec(line);
    if (m) {
      const json = m[1].trim();
      stripped.push({ asset: asset || '(未命名)', line: `- 凭据: ${json}` });
      continue;
    }
    const h = SECTION_RE.exec(line);
    if (h) asset = h[1];
    out.push(line);
  }
  return { content: out.join(eol), stripped };
}

// 把（资产内联剥离出的）凭据项合并进凭据 md：
//  - 已有同名 `## 资产名` 小节 → 追加 `- 凭据: {JSON}` 行（与既有行完全相同则去重跳过）
//  - 无同名小节 → 文件末尾追加新小节
// 除插入/追加外其余行逐字保留；CRLF/LF 跟随原文件
export function mergeCredentialsInto(content: string, items: readonly CredItem[]): string {
  if (items.length === 0) return content;
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const headers: { name: string; idx: number }[] = [];
  lines.forEach((l, i) => {
    const m = SECTION_RE.exec(l);
    if (m) headers.push({ name: m[1], idx: i });
  });

  const afterMap = new Map<number, string[]>(); // 在该行之后插入
  const newSections = new Map<string, string[]>(); // 需在末尾新增的小节
  for (const item of items) {
    const sec = headers.find((h) => h.name === item.asset);
    if (!sec) {
      const list = newSections.get(item.asset) ?? [];
      if (!list.includes(item.line)) list.push(item.line);
      newSections.set(item.asset, list);
      continue;
    }
    const nextIdx = headers.find((h) => h.idx > sec.idx)?.idx ?? lines.length;
    let dup = false;
    for (let i = sec.idx + 1; i < nextIdx; i++) {
      if (lines[i].trim() === item.line) { dup = true; break; }
    }
    if (dup) continue;
    // 插入位置：该小节最后一条凭据行之后；无凭据行则在小节标题后的空行之后
    let lastCred = -1;
    for (let i = nextIdx - 1; i > sec.idx; i--) {
      if (/^-\s*凭据:/.test(lines[i].trim())) { lastCred = i; break; }
    }
    let at: number;
    if (lastCred >= 0) {
      at = lastCred;
    } else {
      at = sec.idx;
      if (sec.idx + 1 < nextIdx && lines[sec.idx + 1].trim() === '') at = sec.idx + 1;
    }
    const list = afterMap.get(at) ?? [];
    list.push(item.line);
    afterMap.set(at, list);
  }

  const out = [...lines];
  for (const at of [...afterMap.keys()].sort((a, b) => b - a)) {
    out.splice(at + 1, 0, ...(afterMap.get(at) as string[]));
  }
  if (newSections.size > 0) {
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
    for (const [name, credLines] of newSections) {
      out.push('', `## ${name}`, '', ...credLines);
    }
  }
  let result = out.join(eol);
  if (newSections.size > 0 && !result.endsWith(eol)) result += eol;
  return result;
}

// 凭据.md 不存在时，用剥离出的内联凭据合成独立凭据笔记
export function renderCredentialNote(items: readonly CredItem[]): string {
  const groups: { name: string; lines: string[] }[] = [];
  for (const it of items) {
    let g = groups.find((x) => x.name === it.asset);
    if (!g) {
      g = { name: it.asset, lines: [] };
      groups.push(g);
    }
    if (!g.lines.includes(it.line)) g.lines.push(it.line);
  }
  let out = '# 凭据\n';
  for (const g of groups) out += `\n## ${g.name}\n\n${g.lines.join('\n')}\n`;
  return out;
}

function readTextAbs(abs: string): string | null {
  try {
    if (!fs.statSync(abs).isFile()) return null;
  } catch {
    return null;
  }
  return fs.readFileSync(abs, 'utf8');
}

function buildLitePlan(ctx: { srcDir: string; warnings: string[]; log: (line: string) => void }): {
  plan: PlannedFile[];
  skipped: number;
} {
  const { srcDir, log } = ctx;
  const plan: PlannedFile[] = [];
  let skipped = 0;

  // ---- 1) 顶层五个数据文件 ----
  const assetsRaw = readTextAbs(path.join(srcDir, '资产.md'));
  let stripped: CredItem[] = [];
  let assetsContent: string | null = null;
  if (assetsRaw !== null) {
    const r = stripInlineCredentials(assetsRaw);
    assetsContent = r.content;
    stripped = r.stripped;
    if (stripped.length > 0) log(`[lite] 资产.md 内联凭据 ${stripped.length} 条，已剥离并待合并进 凭据.md`);
  }
  let credHandled = false;
  for (const name of LITE_TOP_FILES) {
    if (name === '资产.md') {
      if (assetsRaw === null || assetsContent === null) { skipped++; continue; }
      plan.push(
        stripped.length > 0
          ? { kind: 'note', relPath: `${LITE_ROOT}/资产.md`, content: assetsContent, from: '资产.md（剥离内联凭据）' }
          : { kind: 'note', relPath: `${LITE_ROOT}/资产.md`, absSource: path.join(srcDir, '资产.md'), from: '资产.md' },
      );
      continue;
    }
    if (name === '凭据.md') {
      credHandled = true;
      const raw = readTextAbs(path.join(srcDir, '凭据.md'));
      if (raw === null) {
        if (stripped.length > 0) {
          plan.push({
            kind: 'note',
            relPath: `${LITE_ROOT}/凭据.md`,
            content: renderCredentialNote(stripped),
            from: '凭据.md（由资产内联凭据合成）',
          });
        } else {
          skipped++;
        }
        continue;
      }
      plan.push({
        kind: 'note',
        relPath: `${LITE_ROOT}/凭据.md`,
        content: mergeCredentialsInto(raw, stripped),
        from: '凭据.md' + (stripped.length > 0 ? '（合并资产内联凭据）' : ''),
      });
      continue;
    }
    const raw = readTextAbs(path.join(srcDir, name));
    if (raw === null) { skipped++; continue; }
    plan.push({ kind: 'note', relPath: `${LITE_ROOT}/${name}`, absSource: path.join(srcDir, name), from: name });
  }
  if (!credHandled && stripped.length > 0) {
    // 兜底：资产.md 含内联凭据但 lite 目录缺失 凭据.md 时合成凭据笔记
    plan.push({
      kind: 'note',
      relPath: `${LITE_ROOT}/凭据.md`,
      content: renderCredentialNote(stripped),
      from: '凭据.md（由资产内联凭据合成）',
    });
  }

  // ---- 2) 密钥/*.md|txt（递归，保持子目录结构）----
  const keysDir = path.join(srcDir, '密钥');
  if (fs.existsSync(keysDir) && fs.statSync(keysDir).isDirectory()) {
    for (const rel of listFilesRecursive(keysDir, { skipHidden: true })) {
      const ext = fileExt(rel);
      const fromAbs = path.join(keysDir, ...rel.split('/'));
      if (ext === 'md') {
        plan.push({ kind: 'note', relPath: `${LITE_ROOT}/密钥/${rel}`, absSource: fromAbs, from: `密钥/${rel}` });
      } else if (ext === 'txt') {
        const raw = fs.readFileSync(fromAbs, 'utf8');
        plan.push({
          kind: 'note',
          relPath: replaceExt(`${LITE_ROOT}/密钥/${rel}`, 'md'),
          content: fencedNote('txt', raw),
          from: `密钥/${rel}`,
        });
      } else {
        skipped++;
      }
    }
  }

  // ---- 3) 对话/会话/*.jsonl（兼容 .json；每个会话文件 → 一个笔记）----
  const sessDir = path.join(srcDir, '对话', '会话');
  if (fs.existsSync(sessDir) && fs.statSync(sessDir).isDirectory()) {
    const entries = fs
      .readdirSync(sessDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (!e.isFile()) continue;
      const m = /^(.+)\.(jsonl|json)$/i.exec(e.name);
      if (!m) { skipped++; continue; }
      const raw = fs.readFileSync(path.join(sessDir, e.name), 'utf8');
      const lang = m[2].toLowerCase();
      plan.push({
        kind: 'note',
        relPath: `${LITE_ROOT}/对话/会话/${sanitizeSegment(m[1])}.md`,
        content: fencedNote(lang, raw),
        from: `对话/会话/${e.name}`,
      });
    }
  }

  // ---- 4) 其余文件/目录不迁移，计数跳过 ----
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!(LITE_DIRS as readonly string[]).includes(e.name)) skipped++;
    } else if (e.isFile()) {
      if (!(LITE_TOP_FILES as readonly string[]).includes(e.name)) skipped++;
    }
  }

  return { plan, skipped };
}

export function runMigrateLite(opts: {
  src: string;
  dst: string;
  dryRun?: boolean;
  log?: (line: string) => void;
}): ImportResult {
  return runImport({
    tool: 'migrate-lite',
    src: opts.src,
    dst: opts.dst,
    dryRun: opts.dryRun,
    log: opts.log,
    buildPlan: buildLitePlan,
  });
}

// ---------- CLI ----------

function main(argv: readonly string[]): number {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (e) {
    console.error('用法：node tools/migrate-lite/index.mjs --src <lite数据目录> --dst <vault目录> [--dry-run]');
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  try {
    const res = runMigrateLite({ src: args.src, dst: args.dst, dryRun: args.dryRun });
    console.log(
      `[done] 笔记 ${res.counts.notes}，改名 ${res.counts.renamed}，跳过 ${res.counts.skipped}` +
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
