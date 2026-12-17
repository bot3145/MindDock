// 工作台/应用导航服务：用户选一个文件夹（子文件夹 = 分类），扫描应用并持久化来源目录。
// 逻辑主体在 padCore.ts（纯 Node，可单测）；这里做 electron 侧包装（.lnk 解析 + 来源落盘 + 编辑用文件操作）。
import fs from 'node:fs';
import path from 'node:path';
import { shell } from 'electron';
import { scanPadCore, type PadApp } from './padCore';
import { resolveTarget } from './dock';

export type { PadApp };

/** 来源目录落盘：dataDir/pad-source.json（同 cards-layout.json 模式） */
function sourceFile(dataDir: string): string {
  return path.join(dataDir, 'pad-source.json');
}

export function loadPadSource(dataDir: string): string {
  try {
    const v = JSON.parse(fs.readFileSync(sourceFile(dataDir), 'utf8')) as { root?: unknown };
    return typeof v.root === 'string' ? v.root : '';
  } catch {
    return '';
  }
}

export function savePadSource(dataDir: string, root: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(sourceFile(dataDir), JSON.stringify({ root }, null, 2), 'utf8');
  } catch {
    /* 持久化失败不致命 */
  }
}

/** 扫描（.lnk 目标用 shell 解析，与 Dock 同口径） */
export async function scanPad(root: string): Promise<PadApp[]> {
  return scanPadCore(root, (p) => resolveTarget(p));
}

/* ---------- 编辑操作（Launchpad 编辑模式：真实文件层，分类 = 子文件夹） ---------- */

/** 分类名清洗：不允许路径分隔与保留名 */
function safeName(name: string): string {
  const n = name.replace(/[\\/:*?"<>|]/g, '').trim();
  if (!n) throw new Error('名称为空或含非法字符');
  return n;
}

function groupDir(root: string, group: string): string {
  return group === '未分类' ? path.resolve(root) : path.join(path.resolve(root), safeName(group));
}

/** 目标同名时追加序号（a.lnk → a (2).lnk） */
function uniqueDest(dir: string, base: string): string {
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let dest = path.join(dir, base);
  let i = 2;
  while (fs.existsSync(dest)) {
    dest = path.join(dir, `${stem} (${i})${ext}`);
    i++;
  }
  return dest;
}

/** 重命名分类（子文件夹）；「未分类」为根目录虚拟组，禁止改名 */
export async function renameGroup(root: string, from: string, to: string): Promise<void> {
  if (from === '未分类') throw new Error('「未分类」是根目录散文件，不能改名');
  const src = groupDir(root, from);
  const dest = path.join(path.resolve(root), safeName(to));
  if (fs.existsSync(dest)) throw new Error(`分类「${to}」已存在`);
  await fs.promises.rename(src, dest);
}

/** 新建分类 */
export async function addGroup(root: string, name: string): Promise<void> {
  const dir = path.join(path.resolve(root), safeName(name));
  if (fs.existsSync(dir)) throw new Error(`分类「${name}」已存在`);
  await fs.promises.mkdir(dir, { recursive: true });
}

/** 删除分类（移入系统回收站，可恢复）；「未分类」禁止删除 */
export async function deleteGroup(root: string, name: string): Promise<void> {
  if (name === '未分类') throw new Error('「未分类」是根目录散文件，不能删除');
  const dir = groupDir(root, name);
  if (!fs.existsSync(dir)) throw new Error('分类不存在');
  try {
    await shell.trashItem(dir);
  } catch (e) {
    throw new Error((e as Error).message || '移入回收站失败');
  }
}

/** 移动应用到指定分类（真实移动文件） */
export async function moveApp(root: string, appPath: string, toGroup: string): Promise<void> {
  const src = path.resolve(appPath);
  if (!fs.existsSync(src)) throw new Error('应用文件不存在');
  if (!src.toLowerCase().startsWith(path.resolve(root).toLowerCase())) throw new Error('应用不在来源文件夹内');
  const dir = groupDir(root, toGroup);
  await fs.promises.mkdir(dir, { recursive: true });
  const dest = uniqueDest(dir, path.basename(src));
  await fs.promises.rename(src, dest);
}

/** 删除应用（移入系统回收站，可恢复） */
export async function trashApp(appPath: string): Promise<void> {
  try {
    await shell.trashItem(path.resolve(appPath));
  } catch (e) {
    throw new Error((e as Error).message || '移入回收站失败');
  }
}

/** 把选中的 .lnk/.url/.exe 复制进指定分类（复制而非移动，原处保留）；返回新增数 */
export async function addAppsToGroup(root: string, group: string, srcPaths: string[]): Promise<number> {
  const dir = groupDir(root, group);
  await fs.promises.mkdir(dir, { recursive: true });
  let added = 0;
  for (const srcPath of srcPaths) {
    const src = path.resolve(srcPath);
    if (!/\.(lnk|url|exe)$/i.test(src)) continue;
    const dest = uniqueDest(dir, path.basename(src));
    await fs.promises.copyFile(src, dest);
    added++;
  }
  return added;
}

/** 重命名应用（保留扩展名） */
export async function renameApp(appPath: string, newName: string): Promise<void> {
  const src = path.resolve(appPath);
  if (!fs.existsSync(src)) throw new Error('应用文件不存在');
  const clean = safeName(newName);
  const ext = path.extname(src);
  const dest = uniqueDest(path.dirname(src), clean + ext);
  await fs.promises.rename(src, dest);
}
