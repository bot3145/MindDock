// tools/migrate-lite/index.ts
import fs2 from "node:fs";
import path2 from "node:path";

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
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// electron/vault/cas.ts
import { createHash } from "node:crypto";
function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

// electron/vault/linkconv.ts
function posixDirOf(relPath) {
  const i = relPath.lastIndexOf("/");
  return i < 0 ? "" : relPath.slice(0, i);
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
function fencedNote(lang, text) {
  const runs = [...text.matchAll(/`{3,}/g)].map((m) => m[0].length);
  const fence = "`".repeat(Math.max(3, (runs.length ? Math.max(...runs) : 2) + 1));
  const body = text.endsWith("\n") ? text : `${text}
`;
  return `${fence}${lang}
${body}${fence}
`;
}
function replaceExt(relPath, ext) {
  const i = relPath.lastIndexOf(".");
  const stem = i > relPath.lastIndexOf("/") ? relPath.slice(0, i) : relPath;
  return `${stem}.${ext}`;
}
function fileExt(relPath) {
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i + 1).toLowerCase() : "";
}

// tools/migrate-lite/index.ts
var LITE_ROOT = "导入自Lite";
var LITE_TOP_FILES = ["待办.md", "导航.md", "速记.md", "资产.md", "凭据.md"];
var LITE_DIRS = ["密钥", "对话"];
var CRED_LINE_RE = /^\s*-\s*凭据:\s*(\{.*\})\s*$/;
var SECTION_RE = /^##\s+(.+?)\s*$/;
function stripInlineCredentials(content) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const out = [];
  const stripped = [];
  let asset = "";
  for (const line of lines) {
    const m = CRED_LINE_RE.exec(line);
    if (m) {
      const json = m[1].trim();
      stripped.push({ asset: asset || "(未命名)", line: `- 凭据: ${json}` });
      continue;
    }
    const h = SECTION_RE.exec(line);
    if (h) asset = h[1];
    out.push(line);
  }
  return { content: out.join(eol), stripped };
}
function mergeCredentialsInto(content, items) {
  if (items.length === 0) return content;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const headers = [];
  lines.forEach((l, i) => {
    const m = SECTION_RE.exec(l);
    if (m) headers.push({ name: m[1], idx: i });
  });
  const afterMap = /* @__PURE__ */ new Map();
  const newSections = /* @__PURE__ */ new Map();
  for (const item of items) {
    const sec = headers.find((h) => h.name === item.asset);
    if (!sec) {
      const list2 = newSections.get(item.asset) ?? [];
      if (!list2.includes(item.line)) list2.push(item.line);
      newSections.set(item.asset, list2);
      continue;
    }
    const nextIdx = headers.find((h) => h.idx > sec.idx)?.idx ?? lines.length;
    let dup = false;
    for (let i = sec.idx + 1; i < nextIdx; i++) {
      if (lines[i].trim() === item.line) {
        dup = true;
        break;
      }
    }
    if (dup) continue;
    let lastCred = -1;
    for (let i = nextIdx - 1; i > sec.idx; i--) {
      if (/^-\s*凭据:/.test(lines[i].trim())) {
        lastCred = i;
        break;
      }
    }
    let at;
    if (lastCred >= 0) {
      at = lastCred;
    } else {
      at = sec.idx;
      if (sec.idx + 1 < nextIdx && lines[sec.idx + 1].trim() === "") at = sec.idx + 1;
    }
    const list = afterMap.get(at) ?? [];
    list.push(item.line);
    afterMap.set(at, list);
  }
  const out = [...lines];
  for (const at of [...afterMap.keys()].sort((a, b) => b - a)) {
    out.splice(at + 1, 0, ...afterMap.get(at));
  }
  if (newSections.size > 0) {
    while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
    for (const [name, credLines] of newSections) {
      out.push("", `## ${name}`, "", ...credLines);
    }
  }
  let result = out.join(eol);
  if (newSections.size > 0 && !result.endsWith(eol)) result += eol;
  return result;
}
function renderCredentialNote(items) {
  const groups = [];
  for (const it of items) {
    let g = groups.find((x) => x.name === it.asset);
    if (!g) {
      g = { name: it.asset, lines: [] };
      groups.push(g);
    }
    if (!g.lines.includes(it.line)) g.lines.push(it.line);
  }
  let out = "# 凭据\n";
  for (const g of groups) out += `
## ${g.name}

${g.lines.join("\n")}
`;
  return out;
}
function readTextAbs(abs) {
  try {
    if (!fs2.statSync(abs).isFile()) return null;
  } catch {
    return null;
  }
  return fs2.readFileSync(abs, "utf8");
}
function buildLitePlan(ctx) {
  const { srcDir, log } = ctx;
  const plan = [];
  let skipped = 0;
  const assetsRaw = readTextAbs(path2.join(srcDir, "资产.md"));
  let stripped = [];
  let assetsContent = null;
  if (assetsRaw !== null) {
    const r = stripInlineCredentials(assetsRaw);
    assetsContent = r.content;
    stripped = r.stripped;
    if (stripped.length > 0) log(`[lite] 资产.md 内联凭据 ${stripped.length} 条，已剥离并待合并进 凭据.md`);
  }
  let credHandled = false;
  for (const name of LITE_TOP_FILES) {
    if (name === "资产.md") {
      if (assetsRaw === null || assetsContent === null) {
        skipped++;
        continue;
      }
      plan.push(
        stripped.length > 0 ? { kind: "note", relPath: `${LITE_ROOT}/资产.md`, content: assetsContent, from: "资产.md（剥离内联凭据）" } : { kind: "note", relPath: `${LITE_ROOT}/资产.md`, absSource: path2.join(srcDir, "资产.md"), from: "资产.md" }
      );
      continue;
    }
    if (name === "凭据.md") {
      credHandled = true;
      const raw2 = readTextAbs(path2.join(srcDir, "凭据.md"));
      if (raw2 === null) {
        if (stripped.length > 0) {
          plan.push({
            kind: "note",
            relPath: `${LITE_ROOT}/凭据.md`,
            content: renderCredentialNote(stripped),
            from: "凭据.md（由资产内联凭据合成）"
          });
        } else {
          skipped++;
        }
        continue;
      }
      plan.push({
        kind: "note",
        relPath: `${LITE_ROOT}/凭据.md`,
        content: mergeCredentialsInto(raw2, stripped),
        from: "凭据.md" + (stripped.length > 0 ? "（合并资产内联凭据）" : "")
      });
      continue;
    }
    const raw = readTextAbs(path2.join(srcDir, name));
    if (raw === null) {
      skipped++;
      continue;
    }
    plan.push({ kind: "note", relPath: `${LITE_ROOT}/${name}`, absSource: path2.join(srcDir, name), from: name });
  }
  if (!credHandled && stripped.length > 0) {
    plan.push({
      kind: "note",
      relPath: `${LITE_ROOT}/凭据.md`,
      content: renderCredentialNote(stripped),
      from: "凭据.md（由资产内联凭据合成）"
    });
  }
  const keysDir = path2.join(srcDir, "密钥");
  if (fs2.existsSync(keysDir) && fs2.statSync(keysDir).isDirectory()) {
    for (const rel of listFilesRecursive(keysDir, { skipHidden: true })) {
      const ext = fileExt(rel);
      const fromAbs = path2.join(keysDir, ...rel.split("/"));
      if (ext === "md") {
        plan.push({ kind: "note", relPath: `${LITE_ROOT}/密钥/${rel}`, absSource: fromAbs, from: `密钥/${rel}` });
      } else if (ext === "txt") {
        const raw = fs2.readFileSync(fromAbs, "utf8");
        plan.push({
          kind: "note",
          relPath: replaceExt(`${LITE_ROOT}/密钥/${rel}`, "md"),
          content: fencedNote("txt", raw),
          from: `密钥/${rel}`
        });
      } else {
        skipped++;
      }
    }
  }
  const sessDir = path2.join(srcDir, "对话", "会话");
  if (fs2.existsSync(sessDir) && fs2.statSync(sessDir).isDirectory()) {
    const entries = fs2.readdirSync(sessDir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const e of entries) {
      if (!e.isFile()) continue;
      const m = /^(.+)\.(jsonl|json)$/i.exec(e.name);
      if (!m) {
        skipped++;
        continue;
      }
      const raw = fs2.readFileSync(path2.join(sessDir, e.name), "utf8");
      const lang = m[2].toLowerCase();
      plan.push({
        kind: "note",
        relPath: `${LITE_ROOT}/对话/会话/${sanitizeSegment(m[1])}.md`,
        content: fencedNote(lang, raw),
        from: `对话/会话/${e.name}`
      });
    }
  }
  for (const e of fs2.readdirSync(srcDir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!LITE_DIRS.includes(e.name)) skipped++;
    } else if (e.isFile()) {
      if (!LITE_TOP_FILES.includes(e.name)) skipped++;
    }
  }
  return { plan, skipped };
}
function runMigrateLite(opts) {
  return runImport({
    tool: "migrate-lite",
    src: opts.src,
    dst: opts.dst,
    dryRun: opts.dryRun,
    log: opts.log,
    buildPlan: buildLitePlan
  });
}
function main(argv) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (e) {
    console.error("用法：node tools/migrate-lite/index.mjs --src <lite数据目录> --dst <vault目录> [--dry-run]");
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  try {
    const res = runMigrateLite({ src: args.src, dst: args.dst, dryRun: args.dryRun });
    console.log(
      `[done] 笔记 ${res.counts.notes}，改名 ${res.counts.renamed}，跳过 ${res.counts.skipped}` + (res.warnings.length > 0 ? `，警告 ${res.warnings.length}` : "")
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
  mergeCredentialsInto,
  renderCredentialNote,
  runMigrateLite,
  stripInlineCredentials
};
