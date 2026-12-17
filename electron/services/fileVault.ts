// 文件保险库（按口令加密整个文件，openssl 兼容格式）。
//   目录：数据目录/保险库/凭据/            ← 凭据总目录（.store/ 是加密元数据，扫描时忽略）
//         ├── <name>.md(.enc)             ← 未分组的文件
//         └── <分组名>/<name>.md(.enc)    ← 一个分组一个子文件夹：分组 = 文件夹（磁盘即事实源，资源管理器里直接能看到归类）
//   格式：openssl enc -aes-256-cbc -pbkdf2 -md sha256 兼容
//         = "Salted__" + 8B salt + AES-256-CBC(PKCS7) 密文；key/iv = PBKDF2-SHA256(pass, salt, 10000, 48)
//   外部查看：openssl enc -d -aes-256-cbc -pbkdf2 -md sha256 -in X.md.enc -out X.md（输同一口令）
//   口令错误 → 解密失败（填充校验不过），文件无法打开。
// 红线：口令只在主进程内存会话中持有，不落盘、不进日志。
// 保险库里的文件一律按主口令加密：解锁时主进程自动把明文加密；删除明文前逐个解密校验，校验不过的明文原样保留。
// 导入：用户选文件（.md / .txt 当文本，.md.enc 原样）→ 入库即按主口令加密 → 原文件只读不动，重名自动加 -2 / -3。
// 路径约定：file 字段一律是相对 凭据/ 的路径（"a.md.enc" 或 "分组/a.md.enc"），由 assertVaultRel 校验，杜绝越界。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAGIC = Buffer.from('Salted__', 'utf8');
const ITER = 10000; // openssl enc -pbkdf2 的默认迭代次数
export const ENC_SUFFIX = '.enc';
/** 分组文件夹最多嵌套一层；名字不允许路径分隔符 / 盘符 / 点开头（.store 等系统目录） */
const GROUP_NAME_RE = /^[^/\\.:*\?"<>|]{1,40}$/;

/** 加密文本为 openssl 兼容格式 */
export function encryptText(text: string, pass: string): Buffer {
  const salt = crypto.randomBytes(8);
  const kdf = crypto.pbkdf2Sync(pass, salt, ITER, 48, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-cbc', kdf.subarray(0, 32), kdf.subarray(32, 48));
  return Buffer.concat([MAGIC, salt, cipher.update(Buffer.from(text, 'utf8')), cipher.final()]);
}

/** 解密 openssl 兼容格式；口令错或文件损坏抛错 */
export function decryptText(buf: Buffer, pass: string): string {
  if (buf.length < 32 || !buf.subarray(0, 8).equals(MAGIC)) throw new Error('不是 openssl 加密格式（缺少 Salted__ 头）');
  const salt = buf.subarray(8, 16);
  const kdf = crypto.pbkdf2Sync(pass, salt, ITER, 48, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-cbc', kdf.subarray(0, 32), kdf.subarray(32, 48));
  try {
    return Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('口令错误或文件已损坏');
  }
}

export interface FileVaultItem {
  name: string; // 不含扩展名的展示名（文件名去 .md / .md.enc）
  file: string; // 相对 凭据/ 的路径（"a.md.enc" 或 "分组/a.md.enc"）
  group: string; // 所属分组 = 所在子文件夹名；'' = 未分组（直接放在 凭据/ 下）
  encrypted: boolean;
  size: number;
}

export interface FileOpFailure {
  file: string;
  error: string;
}

const errMsg = (e: unknown): string => String((e as Error)?.message ?? e);

/** 分组名校验（也是子文件夹名校验）：不合法直接抛错 */
export function assertGroupName(name: string): string {
  const g = String(name ?? '').trim();
  if (!g) throw new Error('分组名不能为空');
  if (g === '未分组') throw new Error('「未分组」是保留名（直接放在凭据目录下的文件）');
  if (!GROUP_NAME_RE.test(g)) throw new Error('分组名 1–40 个字符，不能含 / \\ : * ? " < > | 或以点开头');
  return g;
}

/** 保险库内相对路径校验：只认 "a.md(.enc)" 或 "分组/a.md(.enc)"，分组名再单独校验 */
export function assertVaultRel(file: string): string {
  const f = String(file ?? '').replace(/\\/g, '/');
  const m = /^(?:([^/]+)\/)?([^/]+\.md(?:\.enc)?)$/.exec(f);
  if (!m) throw new Error('非法文件名');
  if (m[1]) assertGroupName(m[1]);
  const base = m[2]!;
  if (base.startsWith('.')) throw new Error('非法文件名');
  return f;
}

const isVaultFileName = (f: string): boolean => /\.md(\.enc)?$/i.test(f) && !f.startsWith('.');

/** 一个目录内的 md（明文）与 md.enc（加密）清单；同名两者都有时以加密为准 */
function listVaultDir(absDir: string, group: string): FileVaultItem[] {
  const out = new Map<string, FileVaultItem>();
  for (const d of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (!d.isFile()) continue;
    const f = d.name;
    if (!isVaultFileName(f)) continue;
    const enc = /\.md\.enc$/i.test(f);
    const name = f.replace(/(\.md\.enc|\.md)$/i, '');
    const st = fs.statSync(path.join(absDir, f));
    const cur = out.get(name);
    // 加密优先；其次是更大的那个（避免 0 字节占位遮住有内容的）
    if (!cur || (enc && !cur.encrypted) || (enc === cur.encrypted && st.size > cur.size)) {
      out.set(name, { name, file: group ? `${group}/${f}` : f, group, encrypted: enc, size: st.size });
    }
  }
  return [...out.values()];
}

/** 列出 凭据/ 下全部文件：根目录（未分组）+ 各分组子文件夹（只看一层；点开头的目录如 .store 忽略） */
export function listFileVault(dir: string): FileVaultItem[] {
  if (!fs.existsSync(dir)) return [];
  const out = [...listVaultDir(dir, '')];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    out.push(...listVaultDir(path.join(dir, d.name), d.name));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

/** 全部分组 = 凭据/ 下的一层子文件夹（含空文件夹；点开头的目录忽略） */
export function listVaultGroups(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const names: string[] = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (d.isDirectory() && !d.name.startsWith('.')) names.push(d.name);
  }
  return names.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
}

/** 分组在磁盘上的目录 */
export function groupDir(dir: string, group: string): string {
  return group ? path.join(dir, assertGroupName(group)) : dir;
}

/** 写出加密文件：先写临时文件（与目标同目录），解密回来与原文逐字一致才改名顶替；校验不过则清掉临时文件并抛错（不动原文件） */
function writeEncrypted(dir: string, out: string, text: string, pass: string): string {
  assertVaultRel(out);
  const abs = path.join(dir, path.dirname(out));
  fs.mkdirSync(abs, { recursive: true });
  const base = path.basename(out);
  const tmp = path.join(abs, `.${base}.tmp`);
  try {
    fs.writeFileSync(tmp, encryptText(text, pass));
    if (decryptText(fs.readFileSync(tmp), pass) !== text) throw new Error('加密结果解密校验不一致');
    fs.renameSync(tmp, path.join(abs, base));
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 临时文件本就不存在 */
    }
    throw e;
  }
  return out;
}

/** 把明文 .md 加密为 .md.enc（已存在则覆盖）；keepPlain=false 时删除明文（删除前已解密校验）；返回加密文件相对路径 */
export function encryptFile(dir: string, file: string, pass: string, keepPlain = true): string {
  const rel = assertVaultRel(file);
  const text = fs.readFileSync(path.join(dir, rel), 'utf8');
  const out = writeEncrypted(dir, rel.replace(/\.md$/i, '.md.enc'), text, pass);
  if (!keepPlain) fs.unlinkSync(path.join(dir, rel));
  return out;
}

export interface EncryptAllResult {
  encrypted: number;
  removed: number;
  failed: FileOpFailure[];
}

/** 全部明文 .md 按口令加密（含各分组文件夹）；keepPlain=false 时删除明文（逐个解密校验后才删）。单个失败不影响其余 */
export function encryptAllPlain(dir: string, pass: string, opts: { keepPlain?: boolean } = {}): EncryptAllResult {
  const keepPlain = opts.keepPlain !== false;
  const r: EncryptAllResult = { encrypted: 0, removed: 0, failed: [] };
  for (const it of listFileVault(dir)) {
    if (it.encrypted) continue;
    try {
      encryptFile(dir, it.file, pass, keepPlain);
      r.encrypted++;
      if (!keepPlain) r.removed++;
    } catch (e) {
      r.failed.push({ file: it.file, error: errMsg(e) });
    }
  }
  return r;
}

/** 换主口令：把全部 .md.enc 从旧口令换成新口令（解密 → 校验 → 原子替换）；旧口令解不开的文件保持原样并计入 failed */
export function reencryptAllFiles(dir: string, oldPass: string, newPass: string): { count: number; failed: FileOpFailure[] } {
  const r = { count: 0, failed: [] as FileOpFailure[] };
  if (!oldPass || !newPass || oldPass === newPass) return r;
  for (const it of listFileVault(dir)) {
    if (!it.encrypted) continue;
    try {
      const text = decryptText(fs.readFileSync(path.join(dir, it.file)), oldPass);
      writeEncrypted(dir, it.file, text, newPass);
      r.count++;
    } catch (e) {
      r.failed.push({ file: it.file, error: errMsg(e) });
    }
  }
  return r;
}

/** 不覆盖已有文件：返回可用的 <name>（同目录重名依次加 -2 / -3） */
function uniqueBase(absDir: string, name: string): string {
  const taken = (n: string) => fs.existsSync(path.join(absDir, `${n}.md.enc`)) || fs.existsSync(path.join(absDir, `${n}.md`));
  if (!taken(name)) return name;
  for (let i = 2; i < 1000; i++) if (!taken(`${name}-${i}`)) return `${name}-${i}`;
  return `${name}-${Date.now()}`;
}

/** 写明文文件（不加密模式）：先写临时文件（与目标同目录）再改名顶替，中途失败不动旧文件 */
export function writePlainFile(dir: string, out: string, text: string): string {
  assertVaultRel(out);
  const abs = path.join(dir, path.dirname(out));
  fs.mkdirSync(abs, { recursive: true });
  const base = path.basename(out);
  const tmp = path.join(abs, `.${base}.tmp`);
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, path.join(abs, base));
  return out;
}

/** 全部加密文件解密成明文 .md 并删除密文（不加密模式切换用）。口令对不上 / 没有口令的文件保持原样并计入 failed */
export function decryptAllFiles(dir: string, pass: string | null): { decrypted: number; failed: FileOpFailure[] } {
  const r = { decrypted: 0, failed: [] as FileOpFailure[] };
  for (const it of listFileVault(dir)) {
    if (!it.encrypted) continue;
    try {
      if (!pass) throw new Error('没有主口令，解不开');
      const text = decryptText(fs.readFileSync(path.join(dir, it.file)), pass);
      const out = it.file.replace(/\.md\.enc$/i, '.md');
      writePlainFile(dir, out, text);
      fs.unlinkSync(path.join(dir, it.file));
      r.decrypted++;
    } catch (e) {
      r.failed.push({ file: it.file, error: errMsg(e) });
    }
  }
  return r;
}

/** 导入一份文本：按口令加密为 <分组>/<name>.md.enc（解密校验后才落定）；plain = 不加密模式，直接存成明文 .md */
export function importTextFile(dir: string, name: string, text: string, pass: string, group = '', plain = false): string {
  const abs = groupDir(dir, group);
  fs.mkdirSync(abs, { recursive: true });
  const base = `${uniqueBase(abs, name)}`;
  const out = group ? `${group}/${base}` : base;
  return plain ? writePlainFile(dir, `${out}.md`, text) : writeEncrypted(dir, `${out}.md.enc`, text, pass);
}

/** 导入一个已加密文件：原样入库为 <分组>/<name>.md.enc；先用口令解一遍，口令对不上就不入库。
 *  不加密模式（有口令的会话）解成明文 .md 入库；不加密模式又拿不到口令时没法验证，直接拒收 */
export function importEncryptedFile(dir: string, name: string, buf: Buffer, pass: string | null, group = '', plain = false): string {
  if (!pass) throw new Error(plain ? '不加密模式下只收明文文件（.md / .txt）；已加密的文件请在加密模式解锁后导入' : '需要主口令才能验证加密文件');
  const text = decryptText(buf, pass);
  if (plain) return importTextFile(dir, name, text, pass, group, true);
  const abs = groupDir(dir, group);
  fs.mkdirSync(abs, { recursive: true });
  const base = `${uniqueBase(abs, name)}.md.enc`;
  const tmp = path.join(abs, `.${base}.tmp`);
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, path.join(abs, base));
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 临时文件本就不存在 */
    }
    throw e;
  }
  return group ? `${group}/${base}` : base;
}

export interface ImportResult {
  imported: { name: string; file: string }[];
  failed: FileOpFailure[];
}

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

/** 导入单个文件（已校验存在）；plain = 不加密模式（存明文 .md） */
function importOneFile(dir: string, absPath: string, pass: string | null, group: string, plain = false): { name: string; file: string } {
  const shown = path.basename(absPath);
  if (!/\.md\.enc$/i.test(absPath) && !/\.(md|txt)$/i.test(absPath)) throw new Error('只支持文本文件（.md / .txt）或已加密的 .md.enc');
  const st = fs.statSync(absPath);
  if (!st.isFile()) throw new Error('不是文件');
  if (st.size > MAX_IMPORT_BYTES) throw new Error('文件超过 2 MB');
  const buf = fs.readFileSync(absPath);
  const base = shown.replace(/\.(md\.enc|md|txt)$/i, '').trim().slice(0, 80) || '导入文件';
  const out = /\.md\.enc$/i.test(absPath)
    ? importEncryptedFile(dir, base, buf, pass, group, plain)
    : importTextFile(dir, base, decodeText(buf), pass ?? '', group, plain);
  return { name: out.replace(/\.md(\.enc)?$/i, '').split('/').pop()!, file: out };
}

/** 把用户选的文件导入保险库（可指定分组）：.md / .txt 当文本入库（加密模式按口令加密，不加密模式存明文），.md.enc 原样入库；
 *  传进来的是文件夹时只收它第一层的 .md / .txt / .md.enc（不递归，避免把整棵目录树拖进来）。
 *  单个失败不影响其余（失败原因返回给界面）；原文件只读不动，不留临时文件。 */
export function importVaultFiles(dir: string, files: string[], pass: string | null, group = '', plain = false): ImportResult {
  if (group) assertGroupName(group);
  const r: ImportResult = { imported: [], failed: [] };
  const take = (absPath: string, shown: string) => {
    try {
      r.imported.push(importOneFile(dir, absPath, pass, group, plain));
    } catch (e) {
      r.failed.push({ file: shown, error: errMsg(e) });
    }
  };
  for (const f of files) {
    const shown = path.basename(f);
    try {
      if (!fs.existsSync(f)) throw new Error('文件不存在');
      if (fs.statSync(f).isDirectory()) {
        const inner = fs
          .readdirSync(f)
          .filter((n) => /\.(md\.enc|md|txt)$/i.test(n) && !n.startsWith('.'))
          .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
        if (inner.length === 0) throw new Error('文件夹里没有 .md / .txt 文件（不递归子文件夹）');
        for (const n of inner) take(path.join(f, n), `${shown}/${n}`);
        continue;
      }
      take(f, shown);
    } catch (e) {
      r.failed.push({ file: shown, error: errMsg(e) });
    }
  }
  return r;
}

/** 文本解码：识别 UTF-8 / UTF-16 BOM；含 NUL 字节视为二进制（加密后没法当文本查看，直接拒绝） */
function decodeText(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return buf.subarray(2).swap16().toString('utf16le');
  if (buf.subarray(0, 8192).includes(0)) throw new Error('不是文本文件（内容含二进制数据）');
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

/** 读取并解密 .md.enc；明文 .md 直接读 */
export function readFileVault(dir: string, file: string, pass: string | null): string {
  const p = path.join(dir, assertVaultRel(file));
  if (/\.enc$/i.test(file)) {
    if (!pass) throw new Error('需要主口令才能解密（经找回码进入的会话没有口令）');
    return decryptText(fs.readFileSync(p), pass);
  }
  return fs.readFileSync(p, 'utf8');
}

/** 删除一个文件（相对路径校验，杜绝越界）；空掉的分组文件夹保留（空分组也是分组） */
export function deleteVaultFile(dir: string, file: string): void {
  fs.unlinkSync(path.join(dir, assertVaultRel(file)));
}

/** 移动文件到分组（toGroup = '' 表示回到未分组）：只改目录不改内容，密文与路径无关；目标重名自动加 -2 */
export function moveVaultFile(dir: string, file: string, toGroup: string): { file: string; group: string } {
  const rel = assertVaultRel(file);
  const g = toGroup ? assertGroupName(toGroup) : '';
  const fromGroup = rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : '';
  if (fromGroup === g) return { file: rel, group: g };
  const srcAbs = path.join(dir, rel);
  if (!fs.existsSync(srcAbs)) throw new Error('文件不存在');
  const dstDir = groupDir(dir, g);
  fs.mkdirSync(dstDir, { recursive: true });
  const base = path.basename(rel);
  const stem = base.replace(/\.md(\.enc)?$/i, '');
  const ext = base.slice(stem.length);
  // 文件名原样保留（名字里的 -2 可能本来就是用户取的）；只有目标目录里重名时才顺延
  const outRel = `${uniqueBase(dstDir, stem)}${ext}`;
  fs.renameSync(srcAbs, path.join(dstDir, outRel));
  return { file: g ? `${g}/${outRel}` : outRel, group: g };
}

/** 单份凭据文档的内容上限（与导入一致） */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/** 新建 / 覆盖保存一份凭据文档（笔记本里直接编辑后的保存）。
 *  加密模式：按主口令加密写成 <分组>/<name>.md.enc —— 先写临时文件、解密回来与原文逐字一致才顶替旧文件，中途失败不动旧文件；
 *            同名的明文 .md（尚未加密的旧文件）在加密文件落地后删除 —— 保险库里不留明文。
 *  不加密模式（plain）：直接写明文 <分组>/<name>.md，同名的 .md.enc 一并清掉。返回落地的相对路径。 */
export function writeVaultFile(dir: string, file: string, text: string, pass: string, plain = false): string {
  const rel = assertVaultRel(file);
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new Error('内容超过 2 MB，无法保存到保险库');
  const out = plain ? writePlainFile(dir, rel.replace(/\.md(\.enc)?$/i, '.md'), text) : writeEncrypted(dir, rel.replace(/\.md$/i, '.md.enc'), text, pass);
  if (out !== rel) {
    try {
      fs.unlinkSync(path.join(dir, rel));
    } catch {
      /* 没有同名（另一种形态的）文件 */
    }
  }
  if (plain) {
    // 明文落地后，同名的旧密文也清掉（否则列表里「加密优先」会继续显示旧内容）
    try {
      fs.unlinkSync(path.join(dir, out.replace(/\.md$/i, '.md.enc')));
    } catch {
      /* 没有旧密文 */
    }
  }
  return out;
}

/** 同一分组内给凭据文档改名（扩展名不变，密文不动）；目标已同名则报错，不覆盖。返回新的相对路径 */
export function renameVaultFile(dir: string, file: string, newName: string): string {
  const rel = assertVaultRel(file);
  const base = path.basename(rel);
  const ext = /\.md(?:\.enc)?$/i.test(base) ? base.slice(base.search(/\.md(?:\.enc)?$/i)) : '';
  const group = rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : '';
  const name = String(newName ?? '').trim();
  if (!name) throw new Error('名称不能为空');
  if (name.includes('/') || name.includes('\\')) throw new Error('名称不能包含 / 或 \\');
  const next = assertVaultRel(`${group ? group + '/' : ''}${name}${ext}`);
  if (next === rel) return rel;
  const dst = path.join(dir, next);
  if (fs.existsSync(dst)) throw new Error('同一个分组里已经有同名的凭据文档');
  if (!fs.existsSync(path.join(dir, rel))) throw new Error('文件不存在');
  fs.renameSync(path.join(dir, rel), dst);
  return next;
}

/** 新建分组 = 建一个（空）子文件夹；已存在则原样返回 */
export function createVaultGroup(dir: string, group: string): { name: string; created: boolean } {
  const g = assertGroupName(group);
  const abs = groupDir(dir, g);
  if (fs.existsSync(abs)) return { name: g, created: false };
  fs.mkdirSync(abs, { recursive: true });
  return { name: g, created: true };
}

/** 分组改名 = 文件夹改名（里面的文件跟着走，file 相对路径前缀随之变化）；目标已存在则报错 */
export function renameVaultGroup(dir: string, from: string, to: string): { count: number } {
  const f = assertGroupName(from);
  const t = assertGroupName(to);
  if (f === t) return { count: 0 };
  const src = groupDir(dir, f);
  if (!fs.existsSync(src)) return { count: 0 };
  if (fs.existsSync(groupDir(dir, t))) throw new Error(`分组「${t}」已存在`);
  fs.renameSync(src, groupDir(dir, t));
  return { count: listVaultDir(groupDir(dir, t), t).length };
}

/** 删除分组：组内文件移回未分组（根目录，重名自动加 -2），再删空文件夹。文件一个都不删 */
export function deleteVaultGroup(dir: string, group: string): { moved: number } {
  const g = assertGroupName(group);
  const abs = groupDir(dir, g);
  if (!fs.existsSync(abs)) return { moved: 0 };
  let moved = 0;
  for (const it of listVaultDir(abs, g)) {
    try {
      moveVaultFile(dir, it.file, '');
      moved++;
    } catch {
      /* 单个移动失败（如被占用）不阻塞：文件留在原处，文件夹非空则下面报错 */
    }
  }
  const left = fs.readdirSync(abs).filter((f) => !f.startsWith('.'));
  if (left.length > 0) throw new Error(`分组里还有 ${left.length} 个文件没能移出（可能正被占用），已中止删除`);
  fs.rmSync(abs, { recursive: true, force: true });
  return { moved };
}

/** 旧版「文件→分组」映射（file-groups.enc）迁移到文件夹布局：把映射里的文件物理移进对应分组文件夹。
 *  幂等：文件已不在根目录（已迁移 / 已删除）就跳过。返回迁移个数。 */
export function migrateLegacyFileGroups(dir: string, map: Record<string, string>): { moved: number; failed: FileOpFailure[] } {
  const r = { moved: 0, failed: [] as FileOpFailure[] };
  for (const [file, group] of Object.entries(map ?? {})) {
    try {
      if (!fs.existsSync(path.join(dir, file))) continue; // 已迁移 / 已删除
      const g = String(group ?? '');
      const res = moveVaultFile(dir, file, !g || g === '未分组' ? '' : g); // 旧映射里的「未分组」= 根目录
      if (res.file !== file) r.moved++; // 本来就在目标目录的不算
    } catch (e) {
      r.failed.push({ file, error: errMsg(e) });
    }
  }
  return r;
}

// ---------- 解密结果缓存（只在调用方内存里；锁定 / 换口令 / 会话到期由调用方清空） ----------
// 凭据面板的卡片摘要、内容搜索、详情都要明文。以前每打开一次面板、每改动一个文件，就把全部文件各解一遍
//（每个文件一次同步 PBKDF2），文件一多主进程被整段占住。这里按「文件 | 大小 | 修改时间」记住解密结果：
// 同一解锁会话内每个文件只解一次；文件被改动 / 换口令重加密后键变了，自动失效。
export interface PreviewCache {
  /** 命中且文件未变 → 明文；否则 undefined */
  get(file: string): string | undefined;
  /** 读取前先取键：读完再用这个键入缓存，避免「读的旧内容、记的新键」 */
  keyOf(file: string): string;
  put(file: string, key: string, text: string): void;
  /** 内容搜索用的 haystack（小写、只取开头一段）：首次用到时按 text 现算并记住 */
  hay(file: string, text: string): string;
  clear(): void;
  /** 丢掉不在这份清单里的条目（文件被删除 / 移走后，旧路径的明文不再留在内存里） */
  prune(files: string[]): void;
  /** 当前缓存的明文字符数（测试 / 诊断用） */
  size(): number;
}

/** 搜索只看每个文件开头的这么多字符：凭据文件远小于此，超长文件的全文搜索在主进程里会拖慢每一次按键 */
export const SEARCH_HEAD_CHARS = 64 * 1024;

export function createPreviewCache(dir: string, maxChars = 32 * 1024 * 1024): PreviewCache {
  const map = new Map<string, { key: string; text: string; hay?: string }>();
  let chars = 0;
  const keyOf = (file: string): string => {
    const st = fs.statSync(path.join(dir, file));
    return `${st.size}|${st.mtimeMs}`;
  };
  return {
    get(file) {
      const e = map.get(file);
      if (!e) return undefined;
      try {
        return keyOf(file) === e.key ? e.text : undefined;
      } catch {
        return undefined; // 文件已不在
      }
    },
    keyOf,
    put(file, key, text) {
      if (text.length > maxChars) return; // 超大文件不占缓存，每次现读
      const prev = map.get(file);
      if (prev) chars -= prev.text.length;
      if (chars + text.length > maxChars) {
        map.clear(); // 整体超限：清空重来（会话内的缓存，重新解一遍即可）
        chars = 0;
      }
      map.set(file, { key, text });
      chars += text.length;
    },
    hay(file, text) {
      const e = map.get(file);
      if (e && e.text === text) return (e.hay ??= text.slice(0, SEARCH_HEAD_CHARS).toLowerCase());
      return text.slice(0, SEARCH_HEAD_CHARS).toLowerCase();
    },
    clear() {
      map.clear();
      chars = 0;
    },
    prune(files) {
      const keep = new Set(files);
      for (const k of [...map.keys()]) {
        if (keep.has(k)) continue;
        chars -= map.get(k)!.text.length;
        map.delete(k);
      }
    },
    size: () => chars,
  };
}

/** 读一个文件的明文并记入缓存（已缓存且未变 → 直接返回，不再解密） */
export function readWithCache(dir: string, cache: PreviewCache, file: string, pass: string | null): string {
  const hit = cache.get(file);
  if (hit !== undefined) return hit;
  const key = cache.keyOf(file);
  const text = readFileVault(dir, file, pass);
  cache.put(file, key, text);
  return text;
}
