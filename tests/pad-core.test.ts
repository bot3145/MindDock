// 工作台（Pad）扫描核心回归：子文件夹自动分类、噪音过滤、去重、排序、来源校验
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { padCategoryOf, scanPadCore, sortPadGroups, padIdOf, type PadApp } from '../src/../electron/services/padCore';

function tmpTree(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mdk-pad-'));
  fs.mkdirSync(path.join(root, '网络工具'));
  fs.mkdirSync(path.join(root, '开发工具'));
  fs.mkdirSync(path.join(root, '开发工具', '子目录'));
  fs.writeFileSync(path.join(root, '网络工具', 'Chrome.lnk'), '');
  fs.writeFileSync(path.join(root, '网络工具', 'Clash.url'), '');
  fs.writeFileSync(path.join(root, '开发工具', 'VSCode.exe'), '');
  fs.writeFileSync(path.join(root, '开发工具', '子目录', 'Git.exe'), '');
  fs.writeFileSync(path.join(root, '开发工具', 'Uninstall VSCode.exe'), '');
  fs.writeFileSync(path.join(root, '7-Zip.lnk'), '');
  fs.writeFileSync(path.join(root, '说明.txt'), '');
  return root;
}

const identity = (p: string): string => p;

describe('工作台扫描（scanPadCore）', () => {
  it('第一层子文件夹名成为分类；嵌套文件归入顶层祖先分类', async () => {
    const root = tmpTree();
    try {
      const apps = await scanPadCore(root, identity);
      const groupOf = (name: string): string => apps.find((a) => a.name === name)?.group ?? '';
      expect(groupOf('Chrome')).toBe('网络工具');
      expect(groupOf('VSCode')).toBe('开发工具');
      expect(groupOf('Git')).toBe('开发工具'); // 嵌套在 开发工具/子目录 下，归顶层分类
      expect(groupOf('7-Zip')).toBe('未分类'); // 根级散文件
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('卸载器/说明文档被过滤，仅收集 .lnk/.url/.exe', async () => {
    const root = tmpTree();
    try {
      const apps = await scanPadCore(root, identity);
      const names = apps.map((a) => a.name);
      expect(names).not.toContain('Uninstall VSCode');
      expect(names).not.toContain('说明');
      expect(names).toEqual(expect.arrayContaining(['Chrome', 'Clash', 'VSCode', 'Git', '7-Zip']));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('分组排序：分类字典序、「未分类」恒排最后', () => {
    expect(sortPadGroups(['未分类', '开发工具', '网络工具'])).toEqual(['开发工具', '网络工具', '未分类']);
  });

  it('分类规则：根级文件 → 未分类；深层文件 → 第一层段', () => {
    expect(padCategoryOf('D:\\Apps\\Chrome.lnk', 'D:\\Apps')).toBe('未分类');
    expect(padCategoryOf('D:\\Apps\\a\\b\\c\\x.exe', 'D:\\Apps')).toBe('a');
  });

  it('id 与路径小写敏感一致（同文件同 id，大小写不同路径同 id）', () => {
    expect(padIdOf('D:\\Apps\\Chrome.lnk')).toBe(padIdOf('d:\\apps\\chrome.lnk'));
  });

  it('来源不存在/不是文件夹 → 抛错', async () => {
    await expect(scanPadCore('D:\\__mdk_not_exist__', identity)).rejects.toThrow();
  });
});
