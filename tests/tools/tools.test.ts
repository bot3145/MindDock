// tests/tools/tools.test.ts — M13 导入工具单测（vitest，node 环境）。
// 覆盖：
//  - 备份目录在写入前生成且内容完整（含二次运行重名加序号）
//  - wikilink 转换（唯一匹配→转换、多义/缺失→保留+warning 计数、别名/锚点/嵌入/路径式）
//  - lite 凭据剥离合并（已有小节追加、去重、缺失小节新增、凭据.md 缺失时合成）
//  - --dry-run 三个工具均零写入
//  - 原目录零修改（迁移前后逐字节 sha256 对比，只读红线）
//  - 冲突改名不覆盖（a.md → a-2.md）
// 注意：删除一律走 removeTreeSync（手动递归），禁用 fs.rmSync（Node 24 非 ASCII 路径死锁）。
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrateLite } from '../../tools/migrate-lite/index';
import { runObsidianImport } from '../../tools/obsidian-vault/index';
import { runMdFolderImport } from '../../tools/md-folder/index';
import { removeTreeSync, snapshotDir, snapshotsEqual } from '../../tools/lib/common';

// ---------- 临时目录 ----------

const tmpRoots: string[] = [];
function tmp(): string {
  const base = path.join(process.cwd(), '.tmp-tests');
  fs.mkdirSync(base, { recursive: true });
  const d = fs.mkdtempSync(path.join(base, 'wd-tools-'));
  tmpRoots.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpRoots) removeTreeSync(d);
});

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, data] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }
}
function rf(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
}
function rb(root: string, rel: string): Buffer {
  return fs.readFileSync(path.join(root, ...rel.split('/')));
}
function existsIn(root: string, rel: string): boolean {
  return fs.existsSync(path.join(root, ...rel.split('/')));
}
function backupDirs(base: string, dstName: string): string[] {
  return fs.readdirSync(base).filter((n) => n.startsWith(`${dstName}-backup-`));
}

// ---------- 样本数据 ----------

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);

function makeMdSrc(base: string): string {
  const src = path.join(base, 'md-src');
  writeFiles(src, {
    'notes/a.md': '# A\n\n内容A\n',
    'notes/sub/b.md': '# B\n',
    'assets/img.png': PNG_BYTES,
    '.hidden/x.md': '不应被复制\n',
  });
  return src;
}

function makeObsidianSrc(base: string): string {
  const src = path.join(base, 'obsidian-src');
  writeFiles(src, {
    'a.md': '见 [[b]] 与 [[b|别名]] 与 [[b#小节]]\n嵌入 ![[pic.png]]\n缺失 [[missing]]\n多义 [[dup]]\n路径式 [[sub/c]]\n',
    'b.md': '# B\n',
    'sub/note.md': '子目录笔记引用 [[b]]\n',
    'sub/c.md': '# C\n',
    'sub/dup.md': '# dup1\n',
    'other/dup.md': '# dup2\n',
    'pic.png': PNG_BYTES,
    '.obsidian/app.json': '{}\n',
  });
  return src;
}

function makeLiteSrc(base: string): string {
  const src = path.join(base, 'lite-src');
  writeFiles(src, {
    '待办.md': '- [ ] 任务一 #工作 @2026-11-21\n\n- [x] 任务二 @2026-11-20\n',
    '导航.md': '# 导航\n\n## 技术\n\n- [示例](https://example.com)\n',
    '速记.md': '## 11-21 10:00\n速记内容\n',
    '资产.md':
      '# 资产\n\n## 服务器A\n\n- 主机: 1.2.3.4\n- 凭据: {"id":"a1","type":"password"}\n\n' +
      '## 服务器B\n\n- 主机: 5.6.7.8\n- 凭据: {"id":"b1"}\n\n' +
      '## 服务器C\n\n- 主机: 9.9.9.9\n- 凭据: {"id":"c1"}\n',
    '凭据.md': '# 凭据\n\n## 服务器A\n\n- 凭据: {"id":"a0"}\n\n## 服务器C\n\n- 凭据: {"id":"c1"}\n',
    '密钥/云端API.md': '# 云端API\nkey: 示例\n',
    '密钥/杂项.txt': 'plain text 内容\n',
    '密钥/子/inner.md': '# 内层密钥\n',
    '对话/会话/s1.jsonl': '{"id":"s1","msgs":[]}\n',
    '对话/会话/s2.json': '{"id":"s2","msgs":[]}\n',
    '设置.json': '{}\n',
    'cache/c.bin': Buffer.from([1, 2, 3]),
  });
  return src;
}

// ---------- md-folder ----------

describe('md-folder 导入', () => {
  it('目录树+附件复制、隐藏目录跳过、备份先于写入且内容完整、源目录零修改', () => {
    const base = tmp();
    const src = makeMdSrc(base);
    const dst = path.join(base, 'vault');
    writeFiles(dst, { 'old.md': '旧内容\n' });
    const srcBefore = snapshotDir(src);

    const res = runMdFolderImport({ src, dst, log: () => {} });

    expect(res.dryRun).toBe(false);
    expect(res.backupPath).not.toBeNull();
    expect(res.backupPath).toContain(`${path.basename(dst)}-backup-`);
    // 备份完整：包含目标原有文件
    expect(rf(res.backupPath as string, 'old.md')).toBe('旧内容\n');
    // 导入结果：目录树保持、附件字节一致、原有文件保留
    expect(rf(dst, 'notes/a.md')).toBe('# A\n\n内容A\n');
    expect(rf(dst, 'notes/sub/b.md')).toBe('# B\n');
    expect(rb(dst, 'assets/img.png')).toEqual(PNG_BYTES);
    expect(existsIn(dst, 'old.md')).toBe(true);
    // 隐藏目录不导入
    expect(existsIn(dst, '.hidden/x.md')).toBe(false);
    expect(res.counts).toMatchObject({ notes: 2, attachments: 1, renamed: 0 });
    // 源目录零修改（逐字节哈希）
    expect(res.srcUnchanged).toBe(true);
    expect(snapshotsEqual(srcBefore, snapshotDir(src))).toBe(true);
  });

  it('目标已存在同名文件 → 冲突改名不覆盖', () => {
    const base = tmp();
    const src = makeMdSrc(base);
    writeFiles(src, { 'a.md': '根级A\n' });
    const dst = path.join(base, 'vault');
    writeFiles(dst, { 'a.md': '已存在\n' });

    const res = runMdFolderImport({ src, dst, log: () => {} });

    expect(rf(dst, 'a.md')).toBe('已存在\n'); // 不覆盖
    expect(rf(dst, 'a-2.md')).toBe('根级A\n'); // 改名落盘
    expect(res.counts.renamed).toBe(1);
    expect(res.notes).toContain('a-2.md');
  });

  it('源目录不存在 → 报错', () => {
    const base = tmp();
    expect(() =>
      runMdFolderImport({ src: path.join(base, 'no-such-dir'), dst: path.join(base, 'v'), log: () => {} }),
    ).toThrow();
  });
});

// ---------- obsidian-vault ----------

describe('obsidian-vault 导入', () => {
  it('wikilink 转换：唯一匹配转换、多义/缺失保留并计 warning、别名/锚点/嵌入/路径式正确', () => {
    const base = tmp();
    const src = makeObsidianSrc(base);
    const dst = path.join(base, 'vault');
    const srcBefore = snapshotDir(src);

    const res = runObsidianImport({ src, dst, log: () => {} });

    const a = rf(dst, 'a.md');
    expect(a).toContain('[b](b.md)'); // 唯一匹配 → 相对链接
    expect(a).toContain('[别名](b.md)'); // 别名
    expect(a).toContain('[b](b.md#小节)'); // 锚点保留
    expect(a).toContain('![](pic.png)'); // 嵌入 → 标准图片语法
    expect(a).toContain('[[missing]]'); // 缺失 → 保留原文
    expect(a).toContain('[[dup]]'); // 多义 → 保留原文
    expect(a).toContain('[c](sub/c.md)'); // 路径式目标
    expect(rf(dst, 'sub/note.md')).toContain('../b.md'); // 跨目录相对路径
    // 附件复制、配置目录不迁移
    expect(rb(dst, 'pic.png')).toEqual(PNG_BYTES);
    expect(existsIn(dst, '.obsidian/app.json')).toBe(false);
    // warning 计数：缺失 1 + 多义 1
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings.join('\n')).toContain('未找到目标');
    expect(res.warnings.join('\n')).toContain('多义');
    expect(res.counts).toMatchObject({ notes: 6, attachments: 1 });
    expect(res.srcUnchanged).toBe(true);
    expect(snapshotsEqual(srcBefore, snapshotDir(src))).toBe(true);
  });
});

// ---------- migrate-lite ----------

describe('migrate-lite 迁移', () => {
  it('五个数据文件→导入自Lite/、凭据剥离合并、密钥与会话转换、其余跳过', () => {
    const base = tmp();
    const src = makeLiteSrc(base);
    const dst = path.join(base, 'vault');
    const srcBefore = snapshotDir(src);

    const res = runMigrateLite({ src, dst, log: () => {} });

    const lite = (rel: string): string => path.join(dst, '导入自Lite', ...rel.split('/'));
    // 顶层文件逐字节保留
    expect(fs.readFileSync(lite('待办.md'), 'utf8')).toBe('- [ ] 任务一 #工作 @2026-11-21\n\n- [x] 任务二 @2026-11-20\n');
    expect(fs.readFileSync(lite('导航.md'), 'utf8')).toContain('- [示例](https://example.com)');
    expect(fs.readFileSync(lite('速记.md'), 'utf8')).toContain('## 11-21 10:00');
    // 资产：内联凭据行已剥离，其余字段保留
    const assets = fs.readFileSync(lite('资产.md'), 'utf8');
    expect(assets).not.toContain('- 凭据:');
    expect(assets).not.toContain('"id":"a1"');
    expect(assets).toContain('- 主机: 1.2.3.4');
    expect(assets).toContain('- 主机: 5.6.7.8');
    expect(assets).toContain('- 主机: 9.9.9.9');
    expect(assets).toContain('## 服务器B');
    // 凭据合并：A 小节追加新凭据；C 小节与既有条目去重；B 无小节 → 末尾新增
    const creds = fs.readFileSync(lite('凭据.md'), 'utf8');
    expect(creds).toContain('- 凭据: {"id":"a0"}\n- 凭据: {"id":"a1","type":"password"}');
    expect(creds).toContain('## 服务器B');
    expect((creds.match(/"id":"c1"/g) ?? []).length).toBe(1);
    // 密钥：md 逐字、txt 转围栏笔记、子目录递归
    expect(fs.readFileSync(lite('密钥/云端API.md'), 'utf8')).toContain('key: 示例');
    const misc = fs.readFileSync(lite('密钥/杂项.md'), 'utf8');
    expect(misc).toContain('```txt');
    expect(misc).toContain('plain text 内容');
    expect(existsIn(dst, '导入自Lite/密钥/杂项.txt')).toBe(false);
    expect(fs.readFileSync(lite('密钥/子/inner.md'), 'utf8')).toContain('# 内层密钥');
    // 会话：jsonl / json → 围栏笔记
    expect(fs.readFileSync(lite('对话/会话/s1.md'), 'utf8')).toContain('```jsonl');
    expect(fs.readFileSync(lite('对话/会话/s1.md'), 'utf8')).toContain('{"id":"s1","msgs":[]}');
    expect(fs.readFileSync(lite('对话/会话/s2.md'), 'utf8')).toContain('```json');
    // 非迁移对象：跳过
    expect(existsIn(dst, '导入自Lite/设置.json')).toBe(false);
    expect(existsIn(dst, '导入自Lite/cache')).toBe(false);
    expect(res.counts).toMatchObject({ notes: 10, skipped: 2 });
    expect(res.srcUnchanged).toBe(true);
    expect(snapshotsEqual(srcBefore, snapshotDir(src))).toBe(true);
  });

  it('凭据.md 缺失但资产含内联凭据 → 合成独立凭据笔记', () => {
    const base = tmp();
    const src = path.join(base, 'lite-src');
    writeFiles(src, {
      '资产.md': '# 资产\n\n## 主机X\n\n- 主机: h\n- 凭据: {"id":"x1"}\n',
    });
    const dst = path.join(base, 'vault');

    const res = runMigrateLite({ src, dst, log: () => {} });

    const creds = rf(dst, '导入自Lite/凭据.md');
    expect(creds).toContain('# 凭据');
    expect(creds).toContain('## 主机X');
    expect(creds).toContain('- 凭据: {"id":"x1"}');
    expect(rf(dst, '导入自Lite/资产.md')).not.toContain('- 凭据:');
    expect(res.counts.notes).toBe(2); // 资产.md + 合成的凭据.md
  });
});

// ---------- dry-run ----------

describe('--dry-run 零写入', () => {
  it('三个工具 dry-run 均不写盘、不建备份、目标内容原样', () => {
    const base = tmp();
    const cases: { name: string; run: (src: string, dst: string, log: (l: string) => void) => { dryRun: boolean; backupPath: string | null; counts: { notes: number; attachments: number } } }[] = [
      { name: 'md-folder', run: (s, d, log) => runMdFolderImport({ src: s, dst: d, dryRun: true, log }) },
      { name: 'obsidian-vault', run: (s, d, log) => runObsidianImport({ src: s, dst: d, dryRun: true, log }) },
      { name: 'migrate-lite', run: (s, d, log) => runMigrateLite({ src: s, dst: d, dryRun: true, log }) },
    ];
    const makers: Record<string, (b: string) => string> = {
      'md-folder': makeMdSrc,
      'obsidian-vault': makeObsidianSrc,
      'migrate-lite': makeLiteSrc,
    };
    for (const c of cases) {
      const src = makers[c.name](base);
      const dst = path.join(base, `dry-dst-${c.name}`);
      writeFiles(dst, { 'keep.md': '保持不变\n' });
      const dstBefore = snapshotDir(dst);
      const logs: string[] = [];
      const res = c.run(src, dst, (l) => logs.push(l));
      expect(res.dryRun, c.name).toBe(true);
      expect(res.backupPath, c.name).toBeNull();
      expect(backupDirs(base, path.basename(dst)), c.name).toHaveLength(0);
      expect(fs.readdirSync(dst), c.name).toEqual(['keep.md']);
      expect(rf(dst, 'keep.md'), c.name).toBe('保持不变\n');
      expect(snapshotsEqual(dstBefore, snapshotDir(dst)), c.name).toBe(true);
      // 计划非空且打印了计划
      expect(res.counts.notes + res.counts.attachments, c.name).toBeGreaterThan(0);
      expect(logs.some((l) => l.includes('[dry-run]')), c.name).toBe(true);
    }
  });
});

// ---------- 备份序号 ----------

describe('备份目录命名', () => {
  it('同一秒内二次迁移 → 备份目录自动加序号，两次备份都在', () => {
    const base = tmp();
    const src = makeMdSrc(base);
    const dst = path.join(base, 'vault');
    writeFiles(dst, { 'keep.md': 'k\n' });

    runMdFolderImport({ src, dst, log: () => {} });
    runMdFolderImport({ src, dst, log: () => {} });

    const dirs = backupDirs(base, path.basename(dst));
    expect(dirs.length).toBe(2);
    for (const d of dirs) {
      // 每个备份都完整包含目标当时的内容
      expect(existsIn(path.join(base, d), 'keep.md')).toBe(true);
    }
  });
});
