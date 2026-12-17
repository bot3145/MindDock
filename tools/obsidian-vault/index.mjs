// tools/obsidian-vault/index.ts
import fs2 from "node:fs";
import path2 from "node:path";

// electron/vault/linkconv.ts
function posixDirOf(relPath) {
  const i = relPath.lastIndexOf("/");
  return i < 0 ? "" : relPath.slice(0, i);
}
function relPathBetween(fromDir, toPath) {
  const fromParts = fromDir ? fromDir.split("/") : [];
  const toParts = toPath.split("/");
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common++;
  }
  const up = fromParts.length - common;
  const downs = toParts.slice(common);
  const parts = [...Array(up).fill(".."), ...downs];
  return parts.length ? parts.join("/") : ".";
}

// tools/lib/common.ts
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// electron/vault/cas.ts
import { createHash } from "node:crypto";
function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

// electron/vault/naming.ts
var ILLEGAL_MAP = {
  "\\": "＼",
  "/": "／",
  ":": "：",
  "*": "＊",
  "?": "？",
  '"': "＂",
  "<": "＜",
  ">": "＞",
  "|": "｜"
};
var RESERVED = /* @__PURE__ */ new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9"
]);
function sanitizeSegment(name) {
  let out = "";
  for (const ch of name) {
    if (ILLEGAL_MAP[ch]) out += ILLEGAL_MAP[ch];
    else if (ch.charCodeAt(0) < 32) out += "_";
    else out += ch;
  }
  out = out.replace(/[ .]+$/u, "");
  const stem = out.split(".")[0].toUpperCase();
  if (RESERVED.has(stem)) out = "_" + out;
  if (!out) out = "_";
  return out;
}
function sanitizeRelPath(relPath) {
  return relPath.split("/").filter((s) => s.length > 0 && s !== "." && s !== "..").map(sanitizeSegment).join("/");
}
function disambiguate(name, exists) {
  if (!exists(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; i < 1e4; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!exists(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

// tools/lib/common.ts
function parseCliArgs(argv) {
  let src = "";
  let dst = "";
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const takeValue = (name) => {
      if (a === name) {
        i++;
        return argv[i] ?? null;
      }
      if (a.startsWith(name + "=")) return a.slice(name.length + 1);
      return null;
    };
    const s = takeValue("--src");
    if (s !== null) {
      src = s;
      continue;
    }
    const d = takeValue("--dst");
    if (d !== null) {
      dst = d;
      continue;
    }
    if (a === "--dry-run") {
      dryRun = true;
      continue;
    }
    throw new Error(`无法识别的参数：${a}`);
  }
  if (!src || !dst) throw new Error("缺少 --src 或 --dst 参数");
  return { src, dst, dryRun };
}
function assertValidPair(srcDir, dstDir) {
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
    throw new Error(`源目录不存在或不是目录：${srcDir}`);
  }
  if (fs.existsSync(dstDir) && !fs.statSync(dstDir).isDirectory()) {
    throw new Error(`目标已存在且不是目录：${dstDir}`);
  }
  const s = path.resolve(srcDir);
  const d = path.resolve(dstDir);
  if (s === d) throw new Error("源目录与目标目录不能相同");
  const relSD = path.relative(s, d);
  if (relSD !== "" && !relSD.startsWith("..") && !path.isAbsolute(relSD)) {
    throw new Error("目标目录不能位于源目录内部");
  }
  const relDS = path.relative(d, s);
  if (relDS !== "" && !relDS.startsWith("..") && !path.isAbsolute(relDS)) {
    throw new Error("源目录不能位于目标目录内部");
  }
}
function isDirectRun(moduleUrl) {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return moduleUrl === pathToFileURL(path.resolve(arg)).href;
  } catch {
    return false;
  }
}
function listFilesRecursive(rootDir, opts) {
  const skipHidden = opts?.skipHidden ?? true;
  const out = [];
  const walk = (rel) => {
    const abs = rel ? path.join(rootDir, ...rel.split("/")) : rootDir;
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      if (skipHidden && e.name.startsWith(".")) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(childRel);
      else if (e.isFile()) out.push(childRel);
    }
  };
  walk("");
  return out;
}
function copyDirSync(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const rel of listFilesRecursive(srcDir, { skipHidden: false })) {
    const from = path.join(srcDir, ...rel.split("/"));
    const to = path.join(dstDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}
function pad2(n) {
  return String(n).padStart(2, "0");
}
function timestampStamp(d = /* @__PURE__ */ new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}
function makeBackupDir(dstDir) {
  if (!fs.existsSync(dstDir)) return null;
  const base = `${dstDir}-backup-${timestampStamp()}`;
  let backup = base;
  for (let i = 2; fs.existsSync(backup); i++) backup = `${base}-${i}`;
  copyDirSync(dstDir, backup);
  return backup;
}
function snapshotDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const map = /* @__PURE__ */ new Map();
  for (const rel of listFilesRecursive(dir, { skipHidden: false })) {
    map.set(rel, sha256Hex(fs.readFileSync(path.join(dir, ...rel.split("/")))));
  }
  return map;
}
function snapshotsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}
function executePlan(plan, dstDir, dryRun, log) {
  const used = /* @__PURE__ */ new Set();
  if (fs.existsSync(dstDir)) {
    for (const rel of listFilesRecursive(dstDir, { skipHidden: false })) used.add(rel);
  }
  const placed = [];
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
    for (const p of placed) log(`[dry-run] ${p.final}${p.file.from ? `  ← ${p.file.from}` : ""}`);
    log("[dry-run] 未写入任何文件");
    return {
      backupPath: null,
      placed: placed.map(({ kind, planned, final }) => ({ kind, planned, final })),
      renamed
    };
  }
  const backupPath = makeBackupDir(dstDir);
  if (backupPath) log(`[backup] 目标目录已存在，已完整备份到 ${backupPath}`);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const p of placed) {
    const abs = path.join(dstDir, ...p.final.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (p.file.absSource !== void 0) fs.copyFileSync(p.file.absSource, abs);
    else fs.writeFileSync(abs, p.file.content ?? "", "utf8");
    log(`[write] ${p.final}`);
  }
  return {
    backupPath,
    placed: placed.map(({ kind, planned, final }) => ({ kind, planned, final })),
    renamed
  };
}
function runImport(opts) {
  const srcDir = path.resolve(opts.src);
  const dstDir = path.resolve(opts.dst);
  const dryRun = opts.dryRun ?? false;
  const log = opts.log ?? ((line) => console.log(line));
  assertValidPair(srcDir, dstDir);
  const warnings = [];
  const before = snapshotDir(srcDir);
  const { plan, skipped } = opts.buildPlan({ srcDir, warnings, log });
  log(`[plan] ${opts.tool}: 待写入 ${plan.length} 个文件${dryRun ? "（dry-run，不写入）" : ""}`);
  const outcome = executePlan(plan, dstDir, dryRun, log);
  const after = snapshotDir(srcDir);
  const srcUnchanged = snapshotsEqual(before, after);
  if (!srcUnchanged) warnings.push("源目录内容在迁移前后发生了变化（违反只读红线）");
  const notes = outcome.placed.filter((p) => p.kind === "note").map((p) => p.final);
  const attachments = outcome.placed.filter((p) => p.kind === "attachment").map((p) => p.final);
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
    srcUnchanged
  };
}
function pathBasename(relPath) {
  return relPath.slice(relPath.lastIndexOf("/") + 1);
}

// tools/obsidian-vault/index.ts
function encodeLinkPath(p) {
  return p.replace(/[\s()"<>%]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
}
var WIKI_RE = /(!?)\[\[([^\[\]]+?)\]\]/g;
function stemOf(relPath) {
  const base = pathBasename(relPath);
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(0, i) : base;
}
function isMdFile(relPath) {
  return relPath.toLowerCase().endsWith(".md");
}
function matchByTarget(target, files) {
  if (target.includes("/")) {
    const exact = files.filter((f) => f === target);
    if (exact.length > 0) return exact;
    const withMd = files.filter((f) => f === target + ".md");
    if (withMd.length > 0) return withMd;
    const suffix = files.filter((f) => f.endsWith("/" + target));
    if (suffix.length > 0) return suffix;
    const suffixMd = files.filter((f) => f.endsWith("/" + target + ".md"));
    if (suffixMd.length > 0) return suffixMd;
    const lower = target.toLowerCase();
    const ciSuffix = files.filter((f) => f.toLowerCase().endsWith("/" + lower));
    if (ciSuffix.length > 0) return ciSuffix;
    return files.filter((f) => f.toLowerCase().endsWith("/" + lower + ".md"));
  }
  const withExt = files.filter((f) => pathBasename(f) === target);
  if (withExt.length > 0) return withExt;
  const ciExt = files.filter((f) => pathBasename(f).toLowerCase() === target.toLowerCase());
  if (ciExt.length > 0) return ciExt;
  if (!target.includes(".")) {
    const mdStem = files.filter((f) => isMdFile(f) && stemOf(f) === target);
    if (mdStem.length > 0) return mdStem;
    const mdStemCi = files.filter((f) => isMdFile(f) && stemOf(f).toLowerCase() === target.toLowerCase());
    if (mdStemCi.length > 0) return mdStemCi;
    const anyStem = files.filter((f) => stemOf(f) === target);
    if (anyStem.length > 0) return anyStem;
  }
  return [];
}
function resolveWikiTarget(target, noteDir, files) {
  const inSubtree = (f) => noteDir === "" || f.startsWith(noteDir + "/");
  const matches = matchByTarget(target, files);
  const sub = matches.filter(inSubtree);
  if (sub.length === 1) return { file: sub[0], reason: "missing" };
  if (sub.length > 1) return { file: null, reason: "ambiguous" };
  if (matches.length === 1) return { file: matches[0], reason: "missing" };
  if (matches.length > 1) return { file: null, reason: "ambiguous" };
  return { file: null, reason: "missing" };
}
function convertWikilinks(md, noteRel, files) {
  let changed = false;
  let unresolved = 0;
  let ambiguous = 0;
  const noteDir = posixDirOf(noteRel);
  const text = md.replace(WIKI_RE, (full, bang, inner) => {
    let target = inner;
    let alias = "";
    const pipe = inner.indexOf("|");
    if (pipe >= 0) {
      target = inner.slice(0, pipe);
      alias = inner.slice(pipe + 1).trim();
    }
    target = target.trim();
    let anchor = "";
    const hash = target.indexOf("#");
    if (hash >= 0) {
      anchor = target.slice(hash + 1);
      target = target.slice(0, hash).trim();
    }
    if (!target) return full;
    const m = resolveWikiTarget(target, noteDir, files);
    if (!m.file) {
      if (m.reason === "ambiguous") ambiguous++;
      else unresolved++;
      return full;
    }
    const rel = relPathBetween(noteDir, m.file);
    let label = alias;
    if (!label && bang !== "!") {
      const base = target.split("/").pop() ?? target;
      label = base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
    }
    const anchorPart = anchor ? "#" + encodeLinkPath(anchor) : "";
    changed = true;
    return `${bang}[${label}](${encodeLinkPath(rel)}${anchorPart})`;
  });
  return { text, changed, unresolved, ambiguous };
}
function buildObsidianPlan(ctx) {
  const { srcDir, warnings } = ctx;
  const files = listFilesRecursive(srcDir, { skipHidden: true });
  const plan = [];
  let unresolvedTotal = 0;
  let ambiguousTotal = 0;
  for (const rel of files) {
    const abs = path2.join(srcDir, ...rel.split("/"));
    if (isMdFile(rel)) {
      const raw = fs2.readFileSync(abs, "utf8");
      const conv = convertWikilinks(raw, rel, files);
      unresolvedTotal += conv.unresolved;
      ambiguousTotal += conv.ambiguous;
      plan.push(
        conv.changed ? { kind: "note", relPath: rel, content: conv.text, from: rel } : { kind: "note", relPath: rel, absSource: abs, from: rel }
      );
    } else {
      plan.push({ kind: "attachment", relPath: rel, absSource: abs, from: rel });
    }
  }
  if (unresolvedTotal > 0) warnings.push(`${unresolvedTotal} 个 wikilink 未找到目标，已保留原文`);
  if (ambiguousTotal > 0) warnings.push(`${ambiguousTotal} 个 wikilink 目标多义，已保留原文`);
  return { plan, skipped: 0 };
}
function runObsidianImport(opts) {
  return runImport({
    tool: "obsidian-vault",
    src: opts.src,
    dst: opts.dst,
    dryRun: opts.dryRun,
    log: opts.log,
    buildPlan: buildObsidianPlan
  });
}
function main(argv) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (e) {
    console.error("用法：node tools/obsidian-vault/index.mjs --src <obsidian仓库目录> --dst <vault目录> [--dry-run]");
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  try {
    const res = runObsidianImport({ src: args.src, dst: args.dst, dryRun: args.dryRun });
    console.log(
      `[done] 笔记 ${res.counts.notes}，附件 ${res.counts.attachments}，改名 ${res.counts.renamed}` + (res.warnings.length > 0 ? `，警告 ${res.warnings.length}` : "")
    );
    for (const w of res.warnings) console.error(`[warn] ${w}`);
    if (res.dryRun) console.log("[dry-run] 完成计划推演，未写入任何文件");
    else if (res.backupPath) console.log(`[backup] ${res.backupPath}`);
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.stack ?? e.message : String(e));
    return 1;
  }
}
if (isDirectRun(import.meta.url)) process.exitCode = main(process.argv.slice(2));
export {
  convertWikilinks,
  resolveWikiTarget,
  runObsidianImport
};
