// 工作台（Pad）核心扫描逻辑：从用户选择的文件夹收集应用快捷方式，按第一层子文件夹自动分类。
// 纯 Node 实现（无 electron 依赖），主进程经 pad.ts 包装后调用；单测直接测本文件。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export interface PadApp {
  id: string;
  name: string;
  path: string;
  /** 分类 = root 下第一层子文件夹名；root 根级文件 → 未分类 */
  group: string;
  /** .lnk 解析出的目标 / .url 的 URL / .exe 自身 */
  target?: string;
}

/** id = 路径（小写）sha1，与 Dock 同口径（同一文件在 Dock/工作台同为一条） */
export function padIdOf(abs: string): string {
  return createHash('sha1').update(abs.toLowerCase()).digest('hex').slice(0, 40);
}

/** 噪音过滤：卸载器/安装器/说明文档不进工作台 */
export const PAD_NOISE = /(uninstall|setup|install|update|help|readme|license|eula|crash|report|卸载|安装|说明|帮助|更新|修复)/i;
const PAD_EXT = /\.(lnk|url|exe)$/i;

/** 分类规则：相对 root 的第一层路径段；根级散文件归「未分类」 */
export function padCategoryOf(abs: string, root: string): string {
  const rel = path.relative(root, abs);
  const parts = rel.split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts[0]! : '未分类';
}

/** 分类排序：名称字典序，「未分类」恒排最后 */
export function sortPadGroups(groups: string[]): string[] {
  return [...groups].sort((a, b) => {
    if (a === '未分类') return 1;
    if (b === '未分类') return -1;
    return a.localeCompare(b, 'zh-Hans-CN');
  });
}

/**
 * 扫描 root（递归）：收集 .lnk/.url/.exe → 按第一层子文件夹分组。
 * resolveFn 由调用方注入（主进程传 electron resolveTarget 解析 .lnk 目标；单测传原样返回）。
 */
export async function scanPadCore(
  root: string,
  resolveFn: (p: string) => string,
  walkLimit = 8,
): Promise<PadApp[]> {
  const absRoot = path.resolve(root);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(absRoot);
  } catch {
    throw new Error(`文件夹不存在：${absRoot}`);
  }
  if (!st.isDirectory()) throw new Error(`不是文件夹：${absRoot}`);

  const out: PadApp[] = [];
  const dirs: string[] = [absRoot];
  let next = 0;
  const workers = Array.from({ length: Math.min(walkLimit, dirs.length) }, async () => {
    while (next < dirs.length) {
      const dir = dirs[next++]!;
      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) dirs.push(abs);
        else if (PAD_EXT.test(e.name) && !PAD_NOISE.test(e.name.replace(PAD_EXT, ''))) {
          const name = e.name.replace(PAD_EXT, '');
          out.push({ id: padIdOf(abs), name, path: abs, group: padCategoryOf(abs, absRoot), target: resolveFn(abs) });
        }
      }
    }
  });
  await Promise.all(workers);

  // 去重（同路径）+ 分组排序
  const seen = new Set<string>();
  const uniq = out.filter((a) => {
    const k = a.path.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const groupOrder = new Map(sortPadGroups([...new Set(uniq.map((a) => a.group))]).map((g, i) => [g, i]));
  uniq.sort(
    (a, b) =>
      (groupOrder.get(a.group) ?? 0) - (groupOrder.get(b.group) ?? 0) ||
      a.name.localeCompare(b.name, 'zh-Hans-CN'),
  );
  return uniq;
}
