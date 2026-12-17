// 保险库（凭据加密存储，主进程服务）。
// 位置：数据目录/保险库/凭据/  → vault.json（元数据 + 数据密钥的两层包裹）+ entries/<id>.enc（每条凭据一个加密文件）+ smtp.pwd
//   数据密钥：随机 32 字节（AES-256-GCM），只在解锁期间存在于内存；落盘形态全部是被包裹的密文：
//     ① passWrap    = 数据密钥 ← 主口令派生密钥（scrypt）包裹   → 日常解锁
//     ② recoverWrap = 数据密钥 ← 找回码派生密钥（SHA-256）包裹   → 忘记口令时经邮箱找回（找回码设置时发到用户邮箱）
//     ③ codeData    = 找回码   ← 数据密钥包裹                    → 解锁后可查看 / 重发
//     ④ codeMail    = 找回码   ← 邮箱账号密码派生密钥包裹         → 锁定状态下也能重发找回码（系统密钥环失效时只需重新输入邮箱密码）
//   不依赖系统密钥环（safeStorage）保护数据密钥：换机 / 系统密钥环失效都不会丢数据；
//   safeStorage 只用来免输邮箱的 SMTP 密码（丢了重新输入即可）。
//   解锁状态在本服务内强制校验：界面锁不锁只是表现，未解锁时任何读写都被拒绝。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sendMail, type SmtpSecurity } from './mailer';
import { normalizeKind, normalizeLegacyEntry } from '../../shared/vaultKinds';
import { decryptAllFiles, encryptAllPlain, listFileVault, readFileVault } from './fileVault';

export interface VaultField {
  k: string;
  v: string;
  /** 敏感字段（界面默认打码、可一键复制） */
  secret: boolean;
}

export interface VaultEntry {
  id: string;
  title: string;
  group: string;
  fields: VaultField[];
  notes: string;
  /** 凭据类型（shared/vaultKinds 的 id）；缺省 = 界面按字段推断 */
  kind?: string;
  createdAt: number;
  updatedAt: number;
}

export interface VaultMailSettings {
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string;
  /** 发件地址；缺省 = user */
  from?: string;
}

/** 口令类秘密的保管：Electron 里用 safeStorage（机器绑定）；测试用明文盒 */
export interface SecretBox {
  encrypt(s: string): Buffer;
  decrypt(b: Buffer): string | null;
}

interface Wrapped {
  n: string;
  ct: string;
}

interface Meta {
  v: 1;
  /** 不加密模式（v4.5）：凭据条目与凭据文档都以明文落盘，没有主口令 / 找回码，保险库始终处于打开状态 */
  plain?: boolean;
  email: string;
  mail: VaultMailSettings | null;
  kdf: { salt: string; N: number; r: number; p: number };
  passWrap: Wrapped;
  recoverWrap: Wrapped;
  codeData: Wrapped;
  codeMail: Wrapped;
  createdAt: number;
  updatedAt: number;
}

export type VaultStatus = {
  configured: boolean;
  unlocked: boolean;
  /** 不加密模式：文件明文落盘、无主口令（此时 unlocked 恒为 true） */
  plain: boolean;
  /** 经找回码解锁、尚未设置新主口令（界面应提示立即设置） */
  mustSetPasscode: boolean;
  email: string | null;
  mailReady: boolean;
  until: number | null;
  /** 能用当前数据密钥解开的凭据条数（= 界面能显示的卡片数） */
  entryCount: number | null;
  /** 解不开的条目文件数：保险库被重新初始化（数据密钥更换）之前写入的旧记录，内容已无法恢复，只能清除 */
  orphanEntries: number | null;
  /** 已开启 Windows Hello（指纹 / 人脸 / PIN）快捷解锁 */
  helloEnabled: boolean;
};

const SESSION_MS = 10 * 60 * 1000;
const KDF = { N: 16384, r: 8, p: 1 };
/** 找回码字符集（Crockford base32：无 0/O、1/I/L 易混字符） */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const DEFAULT_GROUP = '未分组';

let dir = '';
let box: SecretBox | null = null;
let session: { key: Buffer; until: number; viaRecovery: boolean; pass?: string } | null = null;
// 解锁会话代号：每次 开启会话 / 上锁 / 会话到期 都 +1。调用方（文件预览缓存）据此判断手里的明文还能不能用 —— 代号变了就必须清掉
let sessionGen = 0;
let failStamps: number[] = [];
let mailStamps: number[] = [];

export function initVaultStore(sourceDir: string, secretBox: SecretBox | null): void {
  // 加密存储放源文件夹内的 .store（点开头目录，扫描器/同步均忽略）
  dir = path.join(sourceDir, '.store'); // 数据目录\保险库（v4.4：不再有 密钥\ 中间层，目录内全部是加密文件/密文/系统密钥环密文）
  box = secretBox;
  session = null;
  sessionGen++;
}

/** 当前解锁会话的代号（未解锁时也会随 上锁 / 到期 变化） */
export function vaultSessionGen(): number {
  isUnlocked(); // 顺带把到期的会话收掉，代号随之变化
  return sessionGen;
}

// ---------- 小工具 ----------
const b64 = (b: Buffer): string => b.toString('base64');
const b64d = (s: string): Buffer => Buffer.from(s, 'base64');
const now = () => Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function randomId(): string {
  return crypto.randomBytes(8).toString('hex');
}

function deriveKey(secret: string, salt: Buffer, kdf = KDF): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(Buffer.from(secret, 'utf8'), salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

function wrap(plain: Buffer, kek: Buffer): Wrapped {
  const n = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kek, n);
  const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return { n: b64(n), ct: b64(ct) };
}

function unwrap(w: Wrapped, kek: Buffer): Buffer | null {
  try {
    const raw = b64d(w.ct);
    const d = crypto.createDecipheriv('aes-256-gcm', kek, b64d(w.n));
    d.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]);
  } catch {
    return null;
  }
}

function randomRecoveryCode(): string {
  const chars: string[] = [];
  for (let i = 0; i < 25; i++) chars.push(CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]!);
  return chars.join('').match(/.{5}/g)!.join('-');
}

/** 用户输入的找回码归一化：大写、去掉分隔符、易混字母按 Crockford 规则还原 */
export function normalizeRecoveryCode(s: string): string {
  return s
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

const recoveryKek = (code: string): Buffer => crypto.createHash('sha256').update(`minddock-recover-v1:${normalizeRecoveryCode(code)}`).digest();
const mailKek = (user: string, password: string): Buffer => crypto.createHash('sha256').update(`minddock-mail-v1:${user}:${password}`).digest();

const metaFile = () => path.join(dir, 'vault.json');
const entriesDir = () => path.join(dir, 'entries');
const mailPwdFile = () => path.join(dir, 'smtp.pwd');

function readMeta(): Meta | null {
  try {
    const m = JSON.parse(fs.readFileSync(metaFile(), 'utf8')) as Meta;
    return m && m.v === 1 && m.passWrap && m.recoverWrap ? m : null;
  } catch {
    return null;
  }
}

function writeMeta(m: Meta): void {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = metaFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2), 'utf8');
  fs.renameSync(tmp, metaFile());
}

function readMailPassword(): string | null {
  if (!box) return null;
  try {
    const raw = fs.readFileSync(mailPwdFile());
    return box.decrypt(raw);
  } catch {
    return null;
  }
}

function writeMailPassword(password: string | null): void {
  if (password === null) {
    try {
      fs.unlinkSync(mailPwdFile());
    } catch {
      /* 不存在 */
    }
    return;
  }
  if (!box) return; // 没有安全保管手段就不存（发送时要求现输）
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(mailPwdFile(), box.encrypt(password));
}

// ---------- 会话 ----------
/** 不加密模式（元数据里的标记）：文件明文落盘，没有主口令，保险库始终打开 */
const isPlain = (): boolean => readMeta()?.plain === true;
export function vaultIsPlain(): boolean {
  return isPlain();
}

function isUnlocked(): boolean {
  if (isPlain()) return true; // 不加密模式：没有口令，也就没有锁
  if (!session) return false;
  if (now() >= session.until) {
    session = null;
    sessionGen++;
    return false;
  }
  return true;
}

function requireUnlocked(): Buffer {
  if (isPlain()) return Buffer.alloc(32); // 不加密模式下条目 / 分组是明文 JSON，用不到密钥
  if (!isUnlocked()) throw new Error('保险库已锁定，请先输入主口令');
  session!.until = now() + SESSION_MS; // 滑动续期
  return session!.key;
}

/** 当前会话的主口令明文（仅内存；经找回码进入、未解锁、不加密模式为 null —— 不加密模式没有会话对象） */
export function vaultSessionPass(): string | null {
  if (!isUnlocked()) return null;
  return session?.pass ?? null;
}

function startSession(key: Buffer, viaRecovery: boolean, pass?: string): number {
  const until = now() + SESSION_MS;
  // pass = 主口令明文，仅存内存，供文件保险库（openssl 兼容格式）加解密；找回码进入时没有
  session = { key, until, viaRecovery, pass };
  sessionGen++;
  return until;
}

/** 解锁失败节流：10 分钟内失败越多等得越久（scrypt 本身也已拖慢每次尝试） */
function noteFailure(): number {
  const t = now();
  failStamps = failStamps.filter((x) => t - x < 10 * 60 * 1000);
  failStamps.push(t);
  return failStamps.length >= 5 ? 2000 : 400;
}

export function vaultStatus(): VaultStatus {
  const m = readMeta();
  if (!m) return { configured: false, unlocked: false, plain: false, mustSetPasscode: false, email: null, mailReady: false, until: null, entryCount: null, orphanEntries: null, helloEnabled: false };
  const unlocked = isUnlocked();
  // 条数按「能解开的」算：保险库重新初始化后，旧密钥写的条目文件解不开，不能把它们算进凭据数
  const readable = unlocked ? vaultList().length : 0;
  const onDisk = unlocked ? listIds().length : 0;
  return {
    configured: true,
    unlocked,
    plain: !!m.plain,
    mustSetPasscode: unlocked && !!session && session!.viaRecovery,
    email: m.email || null,
    mailReady: !!m.mail && readMailPassword() !== null,
    until: unlocked && session ? session!.until : null,
    entryCount: unlocked ? readable : null,
    orphanEntries: unlocked ? Math.max(0, onDisk - readable) : null,
    helloEnabled: !m.plain && readHello() !== null,
  };
}

export function vaultLock(): void {
  session = null;
  sessionGen++;
}

// ---------- 初始化 / 解锁 / 找回 / 口令 ----------
export function isValidEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
}

export async function vaultSetup(input: {
  passcode: string;
  email: string;
  mail: VaultMailSettings | null;
  mailPassword: string | null;
  /** 不加密模式：不要口令 / 邮箱，文件明文落盘 */
  plain?: boolean;
}): Promise<{ ok: true; recoveryCode: string; mailed: boolean; mailError?: string } | { ok: false; error: string }> {
  if (readMeta()) return { ok: false, error: '保险库已经初始化过' };
  if (input.plain) {
    const t = now();
    writeMeta({
      v: 1,
      plain: true,
      email: '',
      mail: null,
      kdf: { salt: '', ...KDF },
      passWrap: { n: '', ct: '' },
      recoverWrap: { n: '', ct: '' },
      codeData: { n: '', ct: '' },
      codeMail: { n: '', ct: '' },
      createdAt: t,
      updatedAt: t,
    });
    writeMailPassword(null);
    removeHello();
    session = null;
    sessionGen++;
    return { ok: true, recoveryCode: '', mailed: false };
  }
  if (!input.passcode || input.passcode.length < 4) return { ok: false, error: '主口令至少 4 位' };
  if (!isValidEmail(input.email)) return { ok: false, error: '找回邮箱格式不正确' };
  if (!input.mail) return { ok: false, error: '需要配置发信邮箱（SMTP），用于发送找回码' };
  const key = crypto.randomBytes(32);
  const salt = crypto.randomBytes(16);
  const code = randomRecoveryCode();
  const meta: Meta = {
    v: 1,
    email: input.email.trim(),
    mail: input.mail,
    kdf: { salt: b64(salt), ...KDF },
    passWrap: wrap(key, await deriveKey(input.passcode, salt)),
    recoverWrap: wrap(key, recoveryKek(code)),
    codeData: wrap(Buffer.from(code, 'utf8'), key),
    codeMail: input.mailPassword ? wrap(Buffer.from(code, 'utf8'), mailKek(input.mail.user, input.mailPassword)) : { n: '', ct: '' },
    createdAt: now(),
    updatedAt: now(),
  };
  fs.mkdirSync(entriesDir(), { recursive: true });
  writeMeta(meta);
  writeMailPassword(input.mailPassword);
  removeHello();
  startSession(key, false, input.passcode);
  // 发送找回码邮件：失败不阻断初始化（界面会把找回码直接展示给用户，请其手动保存）。
  // 这封是用户本人设置时发的，不计入锁定界面的限频。
  let mailed = false;
  let mailError: string | undefined;
  if (input.mailPassword) {
    const r = await sendMail(
      { ...input.mail, password: input.mailPassword },
      recoveryMailMessage(meta.email, code, true),
    );
    mailed = r.ok;
    mailError = r.error;
  } else {
    mailError = '未填写邮箱密码，无法发送';
  }
  return { ok: true, recoveryCode: code, mailed, mailError };
}

export async function vaultUnlock(passcode: string): Promise<{ ok: boolean; error?: string; until?: number }> {
  const m = readMeta();
  if (!m) return { ok: false, error: '保险库尚未初始化' };
  if (isUnlocked()) return { ok: true, ...(session ? { until: session.until } : {}) };
  const key = unwrap(m.passWrap, await deriveKey(passcode, b64d(m.kdf.salt), m.kdf));
  if (!key) {
    await sleep(noteFailure());
    return { ok: false, error: '口令错误' };
  }
  failStamps = [];
  return { ok: true, until: startSession(key, false, passcode) };
}

/** 用找回码解锁（忘记口令时）。解锁后处于「待设置新口令」状态 */
export async function vaultRecover(code: string): Promise<{ ok: boolean; error?: string; until?: number }> {
  const m = readMeta();
  if (!m) return { ok: false, error: '保险库尚未初始化' };
  if (isPlain()) return { ok: false, error: '当前是不加密模式，没有主口令，也不需要找回' };
  const norm = normalizeRecoveryCode(code);
  if (norm.length < 20) return { ok: false, error: '找回码格式不正确' };
  const key = unwrap(m.recoverWrap, recoveryKek(norm));
  if (!key) {
    await sleep(noteFailure());
    return { ok: false, error: '找回码不正确' };
  }
  failStamps = [];
  return { ok: true, until: startSession(key, true) };
}

/** 设置 / 修改主口令（需已解锁）：换新的盐重新包裹数据密钥；经找回进来的状态在此清除 */
export async function vaultSetPasscode(newPasscode: string): Promise<{ ok: boolean; error?: string }> {
  const m = readMeta();
  if (!m) return { ok: false, error: '保险库尚未初始化' };
  if (isPlain()) return { ok: false, error: '当前是不加密模式，没有主口令；要改回加密请在设置里切换存储方式' };
  let key: Buffer;
  try {
    key = requireUnlocked();
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  if (!newPasscode || newPasscode.length < 4) return { ok: false, error: '主口令至少 4 位' };
  const salt = crypto.randomBytes(16);
  m.kdf = { salt: b64(salt), ...KDF };
  m.passWrap = wrap(key, await deriveKey(newPasscode, salt));
  m.updatedAt = now();
  writeMeta(m);
  session!.viaRecovery = false;
  session!.pass = newPasscode;
  // 已开启指纹解锁：封存的主口令跟着换新（否则指纹解锁还会拿旧口令去解，验不过）
  const h = readHello();
  if (h && box) {
    h.sealed = box.encrypt(newPasscode).toString('base64');
    fs.writeFileSync(helloPath(), JSON.stringify(h), 'utf8');
  }
  return { ok: true };
}

/** 切换存储方式（v4.5）。
 *  改成不加密（on=true）：保险库里全部加密文件按当前会话的主口令解成明文 .md，凭据条目 / 分组改存明文 JSON；
 *    之后没有主口令与找回码（经找回码进入的会话没有口令，解不开的加密文件保持原样并计入 filesFailed）。
 *  改回加密（on=false）：等同首次设置 —— 需要新的主口令、找回邮箱、发信邮箱；明文文件全部按新口令加密并删除明文。
 *  filesDir = 凭据文档目录（保险库/凭据）；不传时取 .store 的上级目录。 */
export async function vaultSetPlain(
  on: boolean,
  input?: { passcode: string; email: string; mail: VaultMailSettings | null; mailPassword: string | null },
  filesDir: string = path.dirname(dir),
): Promise<{ ok: boolean; error?: string; filesConverted?: number; filesFailed?: number; entriesConverted?: number; recoveryCode?: string; mailed?: boolean; mailError?: string }> {
  const m = readMeta();
  if (!m) return { ok: false, error: '保险库尚未初始化' };
  if (!!m.plain === on) return { ok: true, filesConverted: 0, filesFailed: 0, entriesConverted: 0 };
  if (on) {
    let key: Buffer;
    try {
      key = requireUnlocked();
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    const entries = vaultList();
    const groups = readGroups(key);
    const f = decryptAllFiles(filesDir, session?.pass ?? null);
    m.plain = true;
    m.updatedAt = now();
    writeMeta(m);
    for (const e of entries) {
      writeEntry(key, e);
      fs.rmSync(path.join(entriesDir(), `${e.id}.enc`), { force: true });
    }
    writeGroups(key, groups);
    fs.rmSync(path.join(dir, 'groups.enc'), { force: true });
    removeHello(); // 没有主口令了，指纹解锁登记一并作废
    session = null; // 没有口令了
    sessionGen++;
    return { ok: true, filesConverted: f.decrypted, filesFailed: f.failed.length, entriesConverted: entries.length };
  }
  // —— 改回加密 ——
  const inp = input ?? { passcode: '', email: '', mail: null, mailPassword: null };
  if (!inp.passcode || inp.passcode.length < 4) return { ok: false, error: '主口令至少 4 位' };
  if (!isValidEmail(inp.email)) return { ok: false, error: '找回邮箱格式不正确' };
  if (!inp.mail) return { ok: false, error: '需要配置发信邮箱（SMTP），用于发送找回码' };
  // SMTP 密码留空时沿用之前 safeStorage 里保存的那份（不加密模式下 smtp.pwd 不动）
  const mailPwd = inp.mailPassword || readMailPassword() || null;
  const entries = vaultList();
  const groups = readGroups(Buffer.alloc(32));
  const key = crypto.randomBytes(32);
  const salt = crypto.randomBytes(16);
  const code = randomRecoveryCode();
  const f = encryptAllPlain(filesDir, inp.passcode, { keepPlain: false });
  m.plain = false;
  m.email = inp.email.trim();
  m.mail = inp.mail;
  m.kdf = { salt: b64(salt), ...KDF };
  m.passWrap = wrap(key, await deriveKey(inp.passcode, salt));
  m.recoverWrap = wrap(key, recoveryKek(code));
  m.codeData = wrap(Buffer.from(code, 'utf8'), key);
  m.codeMail = mailPwd ? wrap(Buffer.from(code, 'utf8'), mailKek(inp.mail.user, mailPwd)) : { n: '', ct: '' };
  m.updatedAt = now();
  writeMeta(m);
  writeMailPassword(mailPwd);
  for (const e of entries) {
    writeEntry(key, e);
    fs.rmSync(path.join(entriesDir(), `${e.id}.json`), { force: true });
  }
  writeGroups(key, groups);
  fs.rmSync(path.join(dir, 'groups.json'), { force: true });
  removeHello();
  startSession(key, false, inp.passcode);
  let mailed = false;
  let mailError: string | undefined;
  if (mailPwd) {
    const r = await sendMail({ ...inp.mail, password: mailPwd }, recoveryMailMessage(m.email, code, true));
    mailed = r.ok;
    mailError = r.error;
  } else mailError = '未填写邮箱密码，无法发送';
  return { ok: true, filesConverted: f.encrypted, filesFailed: f.failed.length, entriesConverted: entries.length, recoveryCode: code, mailed, mailError };
}

/** 不加密 → 加密（保留原来的加密设置）：用原主口令解回原数据密钥后，
 *  把明文条目 / 分组按原数据密钥重新加密。原找回邮箱、找回码与主口令保持不变（不重新初始化），
 *  原主口令也能继续解开以前按口令加密的文件卡（.md.enc）。 */
export async function vaultRestoreEncrypted(passcode: string): Promise<{ ok: boolean; error?: string; entriesConverted?: number }> {
  const m = readMeta();
  if (!m) return { ok: false, error: '保险库尚未初始化' };
  if (!m.plain) return { ok: false, error: '当前已是加密模式' };
  if (!passcode) return { ok: false, error: '请输入原来的主口令' };
  if (!m.passWrap?.ct || !m.kdf?.salt) return { ok: false, error: '没有可恢复的原加密设置（该保险库从未用加密模式建过）' };
  const key = unwrap(m.passWrap, await deriveKey(passcode, b64d(m.kdf.salt), m.kdf));
  if (!key) {
    await sleep(noteFailure());
    return { ok: false, error: '原主口令不正确' };
  }
  const entries = vaultList();
  const groups = readGroups(Buffer.alloc(32));
  m.plain = false;
  m.updatedAt = now();
  writeMeta(m);
  for (const e of entries) {
    writeEntry(key, e);
    fs.rmSync(path.join(entriesDir(), `${e.id}.json`), { force: true });
  }
  writeGroups(key, groups);
  fs.rmSync(path.join(dir, 'groups.json'), { force: true });
  removeHello();
  failStamps = [];
  startSession(key, false, passcode);
  return { ok: true, entriesConverted: entries.length };
}

/** 当前找回码（需已解锁） */
export function vaultRecoveryCode(): string | null {
  try {
    const key = requireUnlocked();
    const m = readMeta();
    if (!m) return null;
    const code = unwrap(m.codeData, key);
    return code ? code.toString('utf8') : null;
  } catch {
    return null;
  }
}

// ---------- 邮箱设置 ----------
export function vaultMailSettings(): { mail: VaultMailSettings | null; email: string; passwordSaved: boolean } | null {
  const m = readMeta();
  if (!m) return null;
  // 不加密模式下也返回此前记录过的邮箱配置：只用于「改回加密」时回填，本身不会清掉这些记录
  return { mail: m.mail, email: m.email, passwordSaved: readMailPassword() !== null };
}

/** 修改找回邮箱 / SMTP（需已解锁）。传 mailPassword 时更新保存的密码并重发一封找回码邮件 */
export async function vaultSetMail(input: { email?: string; mail?: VaultMailSettings; mailPassword?: string }): Promise<{ ok: boolean; error?: string }> {
  const m = readMeta();
  if (!m) return { ok: false, error: '保险库尚未初始化' };
  if (isPlain()) return { ok: false, error: '当前是不加密模式，没有主口令与找回码' };
  let key: Buffer;
  try {
    key = requireUnlocked();
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  if (input.email !== undefined) {
    if (!isValidEmail(input.email)) return { ok: false, error: '找回邮箱格式不正确' };
    m.email = input.email.trim();
  }
  if (input.mail) m.mail = input.mail;
  if (input.mailPassword !== undefined) {
    if (!m.mail) return { ok: false, error: '请先填写 SMTP 服务器' };
    writeMailPassword(input.mailPassword || null);
    const code = unwrap(m.codeData, key);
    if (code && input.mailPassword) m.codeMail = wrap(code, mailKek(m.mail.user, input.mailPassword));
  }
  m.updatedAt = now();
  writeMeta(m);
  return { ok: true };
}

function recoveryMailMessage(email: string, code: string, firstTime: boolean): { to: string; subject: string; html: string; text: string } {
  const subject = firstTime ? 'MindDock 知坞：保险库主口令找回码' : 'MindDock 知坞：你的保险库找回码';
  const html = [
    `<p>你好，</p>`,
    `<p>${firstTime ? '你刚刚为 MindDock 知坞设置了保险库主口令。' : '你请求重新发送保险库找回码。'}</p>`,
    `<p>当你忘记主口令时，在「凭据 / 保险库 → 忘记密钥 → 通过邮箱找回」里输入下面的找回码即可重新进入，并设置新的主口令：</p>`,
    `<p style="font-size:22px;letter-spacing:2px;font-family:Consolas,monospace;background:#f2f4f8;padding:12px 16px;border-radius:8px;display:inline-block"><b>${code}</b></p>`,
    `<p style="color:#888">找回码等同于你的保险库访问权，请勿转发给他人。这封邮件来自你自己的电脑上的 MindDock 知坞（${new Date().toLocaleString('zh-CN')}）。</p>`,
  ].join('');
  const text = `MindDock 知坞 保险库找回码：${code}\n\n忘记主口令时，在「凭据 / 保险库 → 忘记密钥 → 通过邮箱找回」里输入它即可重新进入并设置新口令。\n找回码等同于你的保险库访问权，请勿转发给他人。`;
  return { to: email, subject, html, text };
}

/** 重发找回码邮件（锁定状态也可用）：优先用保存的邮箱密码，取不到时由调用方现要一个 */
export async function vaultResendRecovery(mailPassword?: string): Promise<{ ok: boolean; error?: string; cooldownSec?: number }> {
  const m = readMeta();
  if (!m || !m.mail) return { ok: false, error: '尚未配置发信邮箱' };
  const t = now();
  mailStamps = mailStamps.filter((x) => t - x < 60 * 60 * 1000);
  if (mailStamps.length >= 3) return { ok: false, error: '发送太频繁，请稍后再试', cooldownSec: Math.ceil((mailStamps[0]! + 60 * 60 * 1000 - t) / 1000) };
  const password = mailPassword ?? readMailPassword();
  if (!password) return { ok: false, error: '需要邮箱密码才能发信' };
  const code = unwrap(m.codeMail, mailKek(m.mail.user, password));
  if (!code) return { ok: false, error: '邮箱密码不正确，无法取出找回码' };
  const r = await sendMail({ ...m.mail, password }, recoveryMailMessage(m.email, code.toString('utf8'), false));
  if (!r.ok) return { ok: false, error: r.error };
  mailStamps.push(t);
  return { ok: true };
}

// ---------- 凭据条目 ----------
// 加密模式：.store/entries/<id>.enc（数据密钥 AES-256-GCM）；不加密模式：<id>.json 明文
function listIds(): string[] {
  try {
    return [
      ...new Set(
        fs
          .readdirSync(entriesDir())
          .filter((f) => /\.(enc|json)$/.test(f))
          .map((f) => f.replace(/\.(enc|json)$/, '')),
      ),
    ];
  } catch {
    return [];
  }
}

function entryFile(id: string): string {
  if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('无效的凭据 id');
  return path.join(entriesDir(), `${id}.${isPlain() ? 'json' : 'enc'}`);
}

function readEntry(key: Buffer, id: string): VaultEntry {
  if (isPlain()) {
    const e = JSON.parse(fs.readFileSync(entryFile(id), 'utf8')) as VaultEntry;
    e.id = id;
    normalizeLegacyEntry(e);
    return e;
  }
  const raw = fs.readFileSync(entryFile(id));
  const plain = unwrap({ n: b64(raw.subarray(0, 12)), ct: b64(raw.subarray(12)) }, key);
  if (!plain) throw new Error('凭据解密失败（数据密钥不匹配或文件损坏）');
  const e = JSON.parse(plain.toString('utf8')) as VaultEntry;
  e.id = id;
  // 旧版整段 JSON 的「凭据」字段 → 结构化字段（丢掉无意义的 id）；只在内存里转换，下次保存该条目时才落盘
  normalizeLegacyEntry(e);
  return e;
}

function writeEntry(key: Buffer, e: VaultEntry): void {
  fs.mkdirSync(entriesDir(), { recursive: true });
  const w = wrap(Buffer.from(JSON.stringify({ ...e, id: undefined }), 'utf8'), key);
  const file = entryFile(e.id);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, isPlain() ? Buffer.from(JSON.stringify({ ...e, id: undefined }), 'utf8') : Buffer.concat([b64d(w.n), b64d(w.ct)]));
  fs.renameSync(tmp, file);
}

function sanitizeFields(fields: unknown): VaultField[] {
  const out: VaultField[] = [];
  if (!Array.isArray(fields)) return out;
  for (const f of fields as Array<Record<string, unknown>>) {
    const k = String(f?.k ?? '').trim();
    const v = String(f?.v ?? '');
    if (!k && !v) continue;
    out.push({ k: k || '字段', v, secret: !!f?.secret || /密码|口令|凭据|密钥|secret|password|passwd|token|key/i.test(k) });
  }
  return out;
}

/** 列表（需已解锁）：按分组、名称排序 */
export function vaultList(): VaultEntry[] {
  const key = requireUnlocked();
  const out: VaultEntry[] = [];
  for (const id of listIds()) {
    try {
      out.push(readEntry(key, id));
    } catch {
      /* 单条损坏不拖垮列表 */
    }
  }
  return out.sort((a, b) => (a.group === DEFAULT_GROUP ? 1 : 0) - (b.group === DEFAULT_GROUP ? 1 : 0) || a.group.localeCompare(b.group, 'zh') || a.title.localeCompare(b.title, 'zh'));
}

export function vaultRead(id: string): VaultEntry {
  return readEntry(requireUnlocked(), id);
}

export function vaultWrite(input: { id?: string; title: string; group?: string; fields: VaultField[]; notes?: string; kind?: string }): VaultEntry {
  const key = requireUnlocked();
  const title = String(input.title ?? '').trim();
  if (!title) throw new Error('名称不能为空');
  const t = now();
  let e: VaultEntry;
  if (input.id) {
    e = readEntry(key, input.id);
    e.updatedAt = t;
  } else {
    e = { id: randomId(), title, group: DEFAULT_GROUP, fields: [], notes: '', createdAt: t, updatedAt: t };
  }
  e.title = title;
  e.group = String(input.group ?? '').trim() || DEFAULT_GROUP;
  // 用到的分组登记在册：以后把里面的凭据都移走，这个分组也还在（空分组可保存）
  const groups = readGroups(key);
  if (!groups.includes(e.group)) writeGroups(key, [...groups, e.group]);
  e.fields = sanitizeFields(input.fields);
  e.notes = String(input.notes ?? '');
  // 类型：调用方没传（如仅移动分组）→ 保留原值；传了就按白名单归一（'' / 未知 → 清除，回到自动识别）
  if (typeof input.kind === 'string') {
    const kind = normalizeKind(input.kind);
    if (kind) e.kind = kind;
    else delete e.kind;
  }
  writeEntry(key, e);
  return e;
}

/** 清除解不开的条目文件（保险库重新初始化之前写入的旧记录）：逐条先试解，解得开的一条不动，只删确认解不开的 */
export function vaultPurgeOrphans(): { removed: number; kept: number } {
  const key = requireUnlocked();
  let removed = 0;
  let kept = 0;
  for (const id of listIds()) {
    try {
      readEntry(key, id);
      kept++;
    } catch {
      try {
        fs.unlinkSync(entryFile(id));
        removed++;
      } catch {
        /* 已不存在 */
      }
    }
  }
  return { removed, kept };
}

export function vaultDelete(id: string): { ok: boolean } {
  requireUnlocked();
  try {
    fs.unlinkSync(entryFile(id));
  } catch {
    /* 已不存在 */
  }
  return { ok: true };
}

// ---------- 分组登记 ----------
// 分组原本只存在于条目里，没有凭据的分组存不下来。这里把分组名单单独加密落盘（groups.enc），
// 空分组也能保存；列表取「登记名单 ∪ 条目实际用到的分组」。
const groupsFile = (plain = isPlain()): string => path.join(dir, plain ? 'groups.json' : 'groups.enc');

function readGroups(key: Buffer): string[] {
  try {
    const raw = fs.readFileSync(groupsFile());
    const plain = isPlain() ? raw.toString('utf8') : unwrap({ n: b64(raw.subarray(0, 12)), ct: b64(raw.subarray(12)) }, key)?.toString('utf8');
    if (!plain) return [];
    const arr = JSON.parse(plain) as unknown;
    return Array.isArray(arr) ? [...new Set(arr.map((g) => String(g ?? '').trim()).filter(Boolean))] : [];
  } catch {
    return [];
  }
}

function writeGroups(key: Buffer, groups: string[]): void {
  fs.mkdirSync(dir, { recursive: true });
  const text = JSON.stringify([...new Set(groups)]);
  const file = groupsFile();
  const tmp = file + '.tmp';
  const w = wrap(Buffer.from(text, 'utf8'), key);
  fs.writeFileSync(tmp, isPlain() ? Buffer.from(text, 'utf8') : Buffer.concat([b64d(w.n), b64d(w.ct)]));
  fs.renameSync(tmp, file);
}

/** 分组名排序：命名分组按拼音在前，「未分组」永远最后 */
function sortGroupNames(names: string[]): string[] {
  return names.sort((a, b) => (a === DEFAULT_GROUP ? 1 : 0) - (b === DEFAULT_GROUP ? 1 : 0) || a.localeCompare(b, 'zh-Hans-CN'));
}

/** 全部分组名（需已解锁）：登记名单 + 条目实际用到的分组 */
export function vaultGroups(): string[] {
  const key = requireUnlocked();
  const set = new Set<string>(readGroups(key));
  for (const e of vaultList()) set.add(e.group);
  return sortGroupNames([...set]);
}

// ---------- 旧版「文件→分组」映射（file-groups.enc，2026-12-09 之前）：分组已改为「一个分组一个子文件夹」，磁盘即事实源。
// 这里只保留读取（供一次性迁移）与清除；迁移完成（或没有映射文件）后该文件不再产生。 ----------
const fileGroupsFile = () => path.join(dir, 'file-groups.enc');

function readFileGroups(key: Buffer): Record<string, string> {
  try {
    const raw = fs.readFileSync(fileGroupsFile());
    const plain = unwrap({ n: b64(raw.subarray(0, 12)), ct: b64(raw.subarray(12)) }, key);
    if (!plain) return {};
    const obj = JSON.parse(plain.toString('utf8')) as unknown;
    const out: Record<string, string> = {};
    if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) if (typeof v === 'string' && v) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/** 旧版文件分组映射（需已解锁）；没有映射文件时返回空对象 */
export function vaultLegacyFileGroups(): Record<string, string> {
  if (!fs.existsSync(fileGroupsFile())) return {};
  return readFileGroups(requireUnlocked());
}

/** 是否还存在旧版映射文件（迁移入口用它判断，未解锁也能问） */
export function hasLegacyFileGroups(): boolean {
  return fs.existsSync(fileGroupsFile());
}

/** 迁移完成后删除旧版映射文件 */
export function vaultClearLegacyFileGroups(): void {
  try {
    fs.unlinkSync(fileGroupsFile());
  } catch {
    /* 本就不存在 */
  }
}

// ================== 凭据源文件夹导入（保险库\凭据\*.md，确定性解析，不用 AI） ==================
export interface SourceCred {
  title: string;
  fields: VaultField[];
  notes: string;
}

/**
 * 确定性解析一篇凭据笔记（不过度拆分：一篇文档 = 一条凭据卡片）：
 *  - 标题 = `#` 文档标题，没有则用文件名（去扩展名）
 *  - `##` 小节不拆条，小节标题作为分隔行保留在备注里（保持原文结构）
 *  - `字段：值` / `- 字段: 值` 行 → 字段（全部标敏感：这是凭据笔记的默认语义）
 *  - 代码围栏与普通行 → 备注
 * 全程无 AI、无网络；同名标题在导入时自动跳过（幂等，重复扫描安全）。
 */
export function parseSourceCredFile(fileName: string, md: string): SourceCred[] {
  const base = fileName.replace(/\.md$/i, '').trim() || '凭据';
  let title = base;
  const fields: VaultField[] = [];
  const notes: string[] = [];
  let inCode = false;
  for (const raw0 of md.replace(/\r\n/g, '\n').split('\n')) {
    const t = raw0.trimEnd().trim();
    if (/^```/.test(t)) {
      inCode = !inCode;
      notes.push(t);
      continue;
    }
    if (!inCode && /^#\s+/.test(t)) {
      title = t.replace(/^#\s+/, '').trim() || base;
      continue;
    }
    if (!inCode && /^##\s+/.test(t)) {
      notes.push(t); // 小节标题保留为分隔行，不拆成多条
      continue;
    }
    if (!t) continue;
    const kv = inCode ? null : /^[-*]?\s*(.+?)[:：]\s*(.*)$/.exec(t);
    if (kv && kv[1] && kv[1].trim()) {
      fields.push({ k: kv[1].trim().slice(0, 40), v: (kv[2] ?? '').trim(), secret: true });
      continue;
    }
    notes.push(t);
  }
  return fields.length || notes.length ? [{ title, fields, notes: notes.join('\n') }] : [];
}

/** 扫描凭据源文件夹（保险库\凭据\ 下的 *.md 与已按主口令加密的 *.md.enc）并导入新条目（需已解锁）：同名标题跳过，幂等可重复调用；只读不改源文件 */
export function vaultImportSourceDir(): { imported: number; skipped: number; files: number } {
  const key = requireUnlocked();
  const srcDir = path.dirname(dir); // dir = <保险库>\凭据\.store，上级即源文件夹
  if (!fs.existsSync(srcDir)) return { imported: 0, skipped: 0, files: 0 };
  // 文件保险库解锁后会把明文加密成 .md.enc，所以两种都要认；.md.enc 用当前会话的主口令解密
  const files = listFileVault(srcDir);
  const existing = new Set(vaultList().map((e) => e.title));
  let imported = 0;
  let skipped = 0;
  for (const it of files) {
    let md = '';
    try {
      md = readFileVault(srcDir, it.file, vaultSessionPass());
    } catch {
      skipped++; // 口令对不上的加密文件（如换过口令的旧文件）跳过，不影响其余
      continue;
    }
    for (const item of parseSourceCredFile(it.name, md)) {
      if (existing.has(item.title)) {
        skipped++;
        continue;
      }
      const t = now();
      writeEntry(key, { id: randomId(), title: item.title, group: DEFAULT_GROUP, fields: item.fields, notes: item.notes, createdAt: t, updatedAt: t });
      existing.add(item.title);
      imported++;
    }
  }
  return { imported, skipped, files: files.length };
}

/** 新建分组（需已解锁）：只登记分组名，不需要新增凭据；已存在则原样返回 */
export function vaultGroupCreate(name: string): { name: string; created: boolean } {
  const key = requireUnlocked();
  const g = String(name ?? '').trim();
  if (!g) throw new Error('分组名不能为空');
  if (g.length > 40) throw new Error('分组名不能超过 40 个字符');
  if (vaultGroups().includes(g)) return { name: g, created: false };
  writeGroups(key, [...readGroups(key), g]);
  return { name: g, created: true };
}

export function vaultRenameGroup(from: string, to: string): { count: number } {
  const key = requireUnlocked();
  const target = String(to ?? '').trim();
  if (!target) throw new Error('分组名不能为空');
  if (target.length > 40) throw new Error('分组名不能超过 40 个字符');
  let count = 0;
  for (const e of vaultList()) {
    if (e.group !== from || from === target) continue;
    e.group = target;
    e.updatedAt = now();
    writeEntry(key, e);
    count++;
  }
  // 登记名单里同步改名（空分组也要跟着改）
  const groups = readGroups(key);
  if (groups.includes(from)) writeGroups(key, groups.map((g) => (g === from ? target : g)));
  else if (from !== target) writeGroups(key, [...groups, target]);
  return { count };
}

export function vaultDeleteGroup(group: string): { count: number } {
  requireUnlocked();
  let count = 0;
  for (const e of vaultList()) {
    if (e.group !== group) continue;
    vaultDelete(e.id);
    count++;
  }
  const key = requireUnlocked();
  const groups = readGroups(key);
  if (groups.includes(group)) writeGroups(key, groups.filter((g) => g !== group));
  return { count };
}

// ---------- Windows Hello（指纹 / 人脸 / PIN）本机快捷解锁 ----------
// 开启后：把主口令用系统安全存储（Electron safeStorage / Windows DPAPI，本机当前 Windows 用户可解）
// 封存在 .store/hello.dat。锁定界面点「指纹解锁」→ 主进程唤起 Windows Hello（系统对话框：指纹 / 人脸 / PIN）
// 并拿到 Verified → 解封主口令 → 走正常解锁路径。
// 边界：指纹只做本机快捷解锁；主口令 / 找回码仍是根凭据。数据文件被拷到别的机器后封存口令解不开。
interface HelloData {
  v: 1;
  sealed: string; // base64（safeStorage 加密的主口令）
  createdAt: number;
}
const helloPath = (): string => path.join(dir, 'hello.dat');

function readHello(): HelloData | null {
  try {
    const h = JSON.parse(fs.readFileSync(helloPath(), 'utf8')) as HelloData;
    if (h && h.v === 1 && typeof h.sealed === 'string' && h.sealed) return h;
    return null;
  } catch {
    return null;
  }
}

function removeHello(): void {
  try { fs.rmSync(helloPath(), { force: true }); } catch { /* 没有就忽略 */ }
}

/** 是否已开启指纹解锁（以 hello.dat 为准） */
export function vaultHelloEnabled(): boolean {
  const m = readMeta();
  return !!m && !m.plain && readHello() !== null;
}

/** 现在能否开启指纹解锁（加密模式 + 已解锁 + 当前是主口令会话 + 系统安全存储可用） */
export function vaultHelloCanEnable(): { ok: boolean; error?: string } {
  const m = readMeta();
  if (!m) return { ok: false, error: '保险库尚未初始化' };
  if (m.plain) return { ok: false, error: '不加密模式没有主口令，指纹解锁只在加密保存下可用' };
  if (!box) return { ok: false, error: '系统安全存储不可用，开启不了指纹解锁' };
  if (!isUnlocked() || !session?.pass) return { ok: false, error: '请先用主口令解锁后再开启指纹解锁' };
  return { ok: true };
}

/** 开启 / 重设指纹解锁：把当前主口令用系统安全存储封存（调用前主进程已通过 Windows Hello 验证） */
export function vaultHelloEnable(): { ok: boolean; error?: string } {
  const can = vaultHelloCanEnable();
  if (!can.ok) return can;
  const sealed = box!.encrypt(session!.pass!).toString('base64');
  const data: HelloData = { v: 1, sealed, createdAt: now() };
  fs.writeFileSync(helloPath(), JSON.stringify(data), 'utf8');
  return { ok: true };
}

/** 关闭指纹解锁（删掉本机封存的口令） */
export function vaultHelloDisable(): { ok: boolean } {
  removeHello();
  return { ok: true };
}

/** 指纹验证通过后：用本机封存的主口令正常解锁（与键盘输入口令走同一条路径，同样会加密凭据目录里的明文） */
export async function vaultHelloUnlock(): Promise<{ ok: boolean; error?: string; until?: number }> {
  const h = readHello();
  if (!h) return { ok: false, error: '尚未开启指纹解锁' };
  if (!box) return { ok: false, error: '系统安全存储不可用，请用主口令解锁' };
  let pass = '';
  try { pass = box.decrypt(Buffer.from(h.sealed, 'base64')) ?? ''; } catch { pass = ''; }
  if (!pass) {
    removeHello(); // 换机器 / Windows 账户变了：封存口令解不开，登记作废，用主口令重新开启
    return { ok: false, error: '本机保存的解锁信息已失效，请用主口令解锁后重新开启指纹解锁' };
  }
  const r = await vaultUnlock(pass);
  if (!r.ok) {
    removeHello(); // 主口令已在别处改过：登记作废
    return { ok: false, error: '本机保存的解锁信息已失效，请用主口令解锁后重新开启指纹解锁' };
  }
  return r;
}

