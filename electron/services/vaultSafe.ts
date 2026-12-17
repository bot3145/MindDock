// 保险库文件加密存储（v4.2）：数据目录/保险库/ 下的文件透明加密落盘。
// - 格式：magic "MDVK1" | iv(12B) | tag(16B) | AES-256-GCM ciphertext；文件名原名 + .enc
// - 密钥：随机 32B 数据密钥经 Electron safeStorage 加密存 密钥/safe.key（机器绑定，跨机需重置）
// - 首次写入自动生成密钥；safeStorage 不可用时报错（不落明文）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeStorage } from 'electron';

const MAGIC = Buffer.from('MDVK1');
const KEY_FILE = 'safe.key';

function dirOf(mdRoot: string): string {
  return path.join(mdRoot, '保险库');
}

function keyFileOf(keysDir: string): string {
  return path.join(keysDir, KEY_FILE);
}

/** 取（或首次生成）数据密钥；返回 null = safeStorage 不可用/密钥损坏 */
function dataKey(keysDir: string): Buffer | null {
  const file = keyFileOf(keysDir);
  try {
    if (fs.existsSync(file)) {
      const dec = safeStorage.decryptString(fs.readFileSync(file));
      // decryptString 存的是 base64 文本形态的 32B 密钥
      const key = Buffer.from(dec, 'base64');
      return key.length === 32 ? key : null;
    }
    if (!safeStorage.isEncryptionAvailable()) return null;
    const key = crypto.randomBytes(32);
    fs.mkdirSync(keysDir, { recursive: true });
    fs.writeFileSync(file, safeStorage.encryptString(key.toString('base64')));
    return key;
  } catch {
    return null;
  }
}

function encName(name: string): string {
  return name + '.enc';
}

function decName(file: string): string {
  return file.endsWith('.enc') ? file.slice(0, -4) : file;
}

export interface SafeEntry {
  name: string;
  bytes: number;
  mtime: number;
}

export function safeList(mdRoot: string): { entries: SafeEntry[]; available: boolean } {
  const dir = dirOf(mdRoot);
  fs.mkdirSync(dir, { recursive: true });
  const entries: SafeEntry[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.enc')) continue;
    const st = fs.statSync(path.join(dir, f));
    entries.push({ name: decName(f), bytes: Math.max(0, st.size - MAGIC.length - 12 - 16), mtime: st.mtimeMs });
  }
  return { entries, available: safeStorage.isEncryptionAvailable() };
}

export function safeWrite(mdRoot: string, keysDir: string, name: string, dataB64: string): { ok: boolean; error?: string } {
  const key = dataKey(keysDir);
  if (!key) return { ok: false, error: '保险库密钥不可用（safeStorage 不可用或密钥损坏），无法加密写入' };
  const clean = path.basename(name).replace(/[\\/:*?"<>|]/g, '_').trim();
  if (!clean) return { ok: false, error: '文件名为空或含非法字符' };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(dataB64, 'base64')), cipher.final()]);
  const tag = cipher.getAuthTag();
  const dir = dirOf(mdRoot);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, encName(clean)), Buffer.concat([MAGIC, iv, tag, ct]));
  return { ok: true };
}

export function safeRead(mdRoot: string, keysDir: string, name: string): { dataB64?: string; error?: string } {
  const key = dataKey(keysDir);
  if (!key) return { error: '保险库密钥不可用（safeStorage 不可用或密钥损坏）' };
  const file = path.join(dirOf(mdRoot), encName(path.basename(name)));
  if (!fs.existsSync(file)) return { error: '文件不存在' };
  const raw = fs.readFileSync(file);
  if (raw.length < MAGIC.length + 12 + 16 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) {
    return { error: '文件不是有效的保险库加密格式' };
  }
  const iv = raw.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = raw.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const ct = raw.subarray(MAGIC.length + 28);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    return { dataB64: plain.toString('base64') };
  } catch {
    return { error: '解密失败（密钥不匹配或文件已损坏）' };
  }
}

export function safeDelete(mdRoot: string, name: string): { ok: boolean } {
  const file = path.join(dirOf(mdRoot), encName(path.basename(name)));
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });
  return { ok: true };
}
