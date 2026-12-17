// Vault 文件操作原子化 + 冲突副本落盘
import fs from 'node:fs';
import path from 'node:path';

export function atomicWrite(absPath: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = absPath + `.mdk-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, absPath); // Windows 下 rename 可替换已存在文件
}

export function readTextIfExists(absPath: string): string | null {
  try {
    return fs.readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }
}

// 冲突副本：note.md → note.conflict.md（占用则 note.conflict-2.md…）
// 红线：冲突不覆盖，永远落新副本
export function conflictCopyPath(absPath: string): string {
  const dir = path.dirname(absPath);
  const base = path.basename(absPath);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot + 1) : '';
  for (let i = 1; i < 10000; i++) {
    const suffix = i === 1 ? '' : `-${i}`;
    const candidate = path.join(dir, `${stem}.conflict${suffix}.${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${stem}.conflict-${Date.now()}.${ext}`);
}

export function existsAbs(absPath: string): boolean {
  try {
    fs.accessSync(absPath);
    return true;
  } catch {
    return false;
  }
}

// 删除文件：本机 Node 24.9 的 rmSync 对非 ASCII 文件名会静默失败（实测），
// 统一走 unlinkSync；ENOENT 视为已删
export function removeFileAbs(absPath: string): void {
  try {
    fs.unlinkSync(absPath);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw e;
  }
}

// 删除目录：绝不使用 fs.rmSync（本机 Node 24.9 对非 ASCII 路径会死锁/静默失败，实测）。
// 纯手动递归：unlinkSync 文件 + 递归子目录 + rmdirSync
export function removeDirAbs(absDir: string): void {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    throw e;
  }
  for (const e of entries) {
    const child = path.join(absDir, e.name);
    if (e.isDirectory()) removeDirAbs(child);
    else removeFileAbs(child);
  }
  try {
    fs.rmdirSync(absDir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') console.error('[vault] rmdir failed:', absDir, code);
  }
}

// 同卷硬链接（影子 blob），跨卷回退复制
// 注意：本机 Node 24.9 的 fs.rmSync 对非 ASCII 路径会静默失败甚至内核级死锁（实测），
// 全部改用 unlinkSync + EEXIST 容错，绝不调用 rmSync。
export function hardlinkOrCopy(srcAbs: string, dstAbs: string): void {
  fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
  try {
    fs.unlinkSync(dstAbs);
  } catch {
    // 不存在 → 正常
  }
  try {
    fs.linkSync(srcAbs, dstAbs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      // 已有链接且指向同一内容则保留
      return;
    }
    fs.copyFileSync(srcAbs, dstAbs);
  }
}
