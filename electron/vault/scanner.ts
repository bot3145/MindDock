// Vault 扫描：递归遍历目录 → FsSnapshot（含哈希，cas 缓存命中免重哈希）
import fs from 'node:fs';
import path from 'node:path';
import { hashFile, casHit, type CasEntry } from './cas';
import { RESERVED_TOP_DIRS } from '../services/dataRoot';
import type { FsSnapshot } from './mapper';

export interface ScanOptions {
  ignore: (relPath: string, isDir: boolean) => boolean;
  // relPath → 旧 cas 条目（size+mtime 命中则免重哈希）
  getCas: (relPath: string) => CasEntry | undefined;
  onProgress?: (n: number) => void;
}

export async function scanVault(root: string, opts: ScanOptions): Promise<FsSnapshot> {
  const dirs: FsSnapshot['dirs'] = [];
  const files: FsSnapshot['files'] = [];
  let n = 0;

  const walk = async (absDir: string, rel: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch {
      return; // 目录被并发删除
    }
    const jobs: Promise<void>[] = [];
    for (const e of entries) {
      const name = e.name;
      const childAbs = path.join(absDir, name);
      const childRel = rel ? `${rel}/${name}` : name;
      if (e.isDirectory()) {
        if (opts.ignore(childRel, true)) continue;
        dirs.push({ relPath: childRel });
        jobs.push(walk(childAbs, childRel));
      } else if (e.isFile()) {
        if (opts.ignore(childRel, false)) continue;
        jobs.push(scanFile(childAbs, childRel, opts, files, () => opts.onProgress?.(++n)));
      }
    }
    await Promise.all(jobs);
  };

  await walk(root, '');
  // 确定性顺序（并发 readdir 的完成顺序不稳定）
  dirs.sort((a, b) => a.relPath.localeCompare(b.relPath));
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { dirs, files };
}

async function scanFile(
  abs: string,
  rel: string,
  opts: ScanOptions,
  out: FsSnapshot['files'],
  tick: () => void,
): Promise<void> {
  try {
    const st = await fs.promises.stat(abs);
    const cached = opts.getCas(rel);
    let hash = casHit(cached, st.size, st.mtimeMs);
    if (!hash) hash = await hashFile(abs);
    out.push({ relPath: rel, size: st.size, mtime: st.mtimeMs, hash });
    tick();
  } catch {
    // 并发删除，跳过
  }
}

export const DEFAULT_IGNORE_DIRS = new Set([
  '.git', '.obsidian', '.stfolder', '.stversions', '.trash', 'node_modules',
  '$RECYCLE.BIN', 'System Volume Information', '.minddock-tmp',
]);

export function defaultIgnore(relPath: string, isDir: boolean): boolean {
  const segs = relPath.split('/');
  // 以 . 开头的目录默认忽略（.git/.obsidian/.sync/.resource 等隐藏目录，含其下全部内容）
  if (isDir && segs.some((s) => s.startsWith('.'))) return true;
  for (const seg of segs) {
    if (seg.startsWith('.') && DEFAULT_IGNORE_DIRS.has(seg)) return true;
  }
  // 数据目录分层（v4.3）：顶层保留目录（全部笔记/截图/保险库/待办/密钥/导航/系统 及旧版程序目录名）
  // 是保留目录，不作为笔记本（整个子树忽略）
  if (RESERVED_TOP_DIRS.includes(segs[0] ?? '')) return true;
  const base = segs[segs.length - 1];
  if (!isDir) {
    if (base.startsWith('~$')) return true; // Office 锁文件
    if (base.endsWith('.tmp')) return true;
  }
  if (isDir && segs.includes('_attachments')) return false; // 允许（资源兜底目录）
  return false;
}
