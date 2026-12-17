// CAS 内容哈希（ADR-7 细则 2）：sha256(file) → 映射表比对，判定「谁改了谁」。
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export async function hashFile(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const s = createReadStream(absPath);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

export function bodyHash(body: string): string {
  return sha256Hex(Buffer.from(body, 'utf8'));
}

// cas 缓存命中：size+mtime 都没变 → 复用旧 hash，免重哈希
export interface CasEntry {
  hash: string;
  size: number;
  mtime: number;
}

export function casHit(entry: CasEntry | undefined, size: number, mtime: number): string | null {
  if (entry && entry.size === size && entry.mtime === mtime) return entry.hash;
  return null;
}

export function splitName(fileName: string): { stem: string; ext: string } {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return { stem: fileName, ext: '' };
  return { stem: fileName.slice(0, dot), ext: fileName.slice(dot + 1).toLowerCase() };
}

export function isNoteFile(fileName: string): boolean {
  return path.extname(fileName).toLowerCase() === '.md';
}

export function isConflictFile(fileName: string): boolean {
  return /\.conflict(-\d+)?\.md$/i.test(fileName);
}
