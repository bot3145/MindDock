// 文件保险库：openssl 兼容加解密、口令错拒绝、清单排序与加密优先、批量加密（校验后删明文）、换口令重加密、
// 导入、分组 = 子文件夹（移动 / 新建 / 改名 / 删除）、路径与分组名校验、旧版映射迁移。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  encryptText,
  decryptText,
  listFileVault,
  listVaultGroups,
  encryptFile,
  readFileVault,
  encryptAllPlain,
  reencryptAllFiles,
  importVaultFiles,
  assertVaultRel,
  assertGroupName,
  moveVaultFile,
  createVaultGroup,
  renameVaultGroup,
  deleteVaultGroup,
  deleteVaultFile,
  migrateLegacyFileGroups,
  writeVaultFile,
  renameVaultFile,
  importTextFile,
  createPreviewCache,
  readWithCache,
  SEARCH_HEAD_CHARS,
} from '../electron/services/fileVault';
import { execFileSync } from 'node:child_process';

let tmp = '';
let src = '';
beforeEach(() => {
  fs.mkdirSync(path.join(process.cwd(), '.tmp-tests'), { recursive: true });
  tmp = fs.mkdtempSync(path.join(process.cwd(), '.tmp-tests', 'fv-'));
  src = fs.mkdtempSync(path.join(process.cwd(), '.tmp-tests', 'fv-src-')); // 导入源放在保险库目录之外
});
afterEach(() => {
  for (const d of [tmp, src]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* Windows 占用 */
    }
  }
});

describe('文件保险库（openssl 兼容）', () => {
  it('加解密往返；口令错 → 拒绝；格式头正确', () => {
    const text = '# 凭据\n账号：root\n密码：p@ssw0rd-中文\n';
    const enc = encryptText(text, '我的口令');
    expect(enc.subarray(0, 8).toString()).toBe('Salted__');
    expect(enc.length % 16).toBe(0); // 8 头 + 8 盐 + 密文块对齐
    expect(decryptText(enc, '我的口令')).toBe(text);
    expect(() => decryptText(enc, '错误口令')).toThrow('口令错误');
    expect(() => decryptText(Buffer.from('not-encrypted-data-xxxxxxxxxxxx'), 'x')).toThrow('openssl');
  });

  it('与 openssl 命令互通（本机若有 openssl）', () => {
    const openssl = ['openssl', 'C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'].find((c) => {
      try {
        execFileSync(c, ['version'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    });
    if (!openssl) return; // 本机无 openssl 则跳过
    const text = '账号：root\n密码：p@ss\n';
    const enc = path.join(tmp, 'a.md.enc');
    const dec = path.join(tmp, 'a.out.md');
    fs.writeFileSync(enc, encryptText(text, '口令-abc'));
    // 外部用同一口令解密
    execFileSync(openssl, ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-md', 'sha256', '-in', enc, '-out', dec, '-pass', 'pass:口令-abc']);
    expect(fs.readFileSync(dec, 'utf8')).toBe(text);
    // 外部加密 → 应用解密
    const src = path.join(tmp, 'b.md');
    const enc2 = path.join(tmp, 'b.md.enc');
    fs.writeFileSync(src, 'hello\n');
    execFileSync(openssl, ['enc', '-aes-256-cbc', '-pbkdf2', '-md', 'sha256', '-in', src, '-out', enc2, '-pass', 'pass:口令-abc']);
    expect(decryptText(fs.readFileSync(enc2), '口令-abc')).toBe('hello\n');
  });

  it('清单：加密优先、按名排序；加密文件与读取', () => {
    fs.writeFileSync(path.join(tmp, '乙.md'), 'x');
    fs.writeFileSync(path.join(tmp, '甲.md'), 'y');
    fs.writeFileSync(path.join(tmp, '甲.md.enc'), encryptText('secret', 'p'));
    const list = listFileVault(tmp);
    expect(list.map((l) => `${l.name}:${l.encrypted ? 1 : 0}`)).toEqual(['甲:1', '乙:0']);
    expect(readFileVault(tmp, '甲.md.enc', 'p')).toBe('secret');
    expect(readFileVault(tmp, '乙.md', null)).toBe('x');
    expect(() => readFileVault(tmp, '甲.md.enc', null)).toThrow('主口令');
    // 加密明文（默认保留源文件）
    const out = encryptFile(tmp, '乙.md', 'p');
    expect(out).toBe('乙.md.enc');
    expect(fs.existsSync(path.join(tmp, '乙.md'))).toBe(true);
    expect(readFileVault(tmp, '乙.md.enc', 'p')).toBe('x');
    expect(listFileVault(tmp).every((l) => l.encrypted)).toBe(true);
  });

  it('批量加密并删除明文：解密校验通过才删；单个失败不影响其余，明文保持原样且不留临时文件', () => {
    fs.writeFileSync(path.join(tmp, '甲.md'), '账号：root\n密码：p@ss\n');
    fs.writeFileSync(path.join(tmp, '乙.md'), 'Token：abc\n');
    // 让「坏.md」的加密输出写不出来：同名 .md.enc 是个目录，改名顶替必然失败
    fs.writeFileSync(path.join(tmp, '坏.md'), '账号：bad\n');
    fs.mkdirSync(path.join(tmp, '坏.md.enc'));
    const r = encryptAllPlain(tmp, '口令', { keepPlain: false });
    expect(r.encrypted).toBe(2);
    expect(r.removed).toBe(2);
    expect(r.failed.map((x) => x.file)).toEqual(['坏.md']);
    expect(r.failed[0]!.error).toBeTruthy();
    // 成功的：明文已删，密文可用同一口令解开且与原文一致
    expect(fs.existsSync(path.join(tmp, '甲.md'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, '乙.md'))).toBe(false);
    expect(readFileVault(tmp, '甲.md.enc', '口令')).toBe('账号：root\n密码：p@ss\n');
    expect(readFileVault(tmp, '乙.md.enc', '口令')).toBe('Token：abc\n');
    // 失败的：明文原样保留，没有残留 .tmp
    expect(fs.existsSync(path.join(tmp, '坏.md'))).toBe(true);
    expect(fs.readFileSync(path.join(tmp, '坏.md'), 'utf8')).toBe('账号：bad\n');
    expect(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    // 再跑一次：只剩失败的这一个，仍失败，不抛异常
    expect(encryptAllPlain(tmp, '口令', { keepPlain: false })).toMatchObject({ encrypted: 0, removed: 0 });
    expect(encryptAllPlain(tmp, '口令', { keepPlain: false }).failed.map((x) => x.file)).toEqual(['坏.md']);
    // 目录不当作文件列出（清单里只有那个失败的明文）
    expect(listFileVault(tmp).map((x) => `${x.file}:${x.encrypted ? 1 : 0}`).sort()).toEqual(['坏.md:0', '甲.md.enc:1', '乙.md.enc:1'].sort());
  });

  it('默认保留明文（keepPlain 缺省）：只新增密文，明文仍在', () => {
    fs.writeFileSync(path.join(tmp, '丙.md'), 'hello\n');
    const r = encryptAllPlain(tmp, 'p');
    expect(r).toEqual({ encrypted: 1, removed: 0, failed: [] });
    expect(fs.existsSync(path.join(tmp, '丙.md'))).toBe(true);
    expect(readFileVault(tmp, '丙.md.enc', 'p')).toBe('hello\n');
  });

  it('换主口令：加密文件从旧口令换成新口令；旧口令解不开的保持原样并计入 failed；缺旧口令时什么都不动', () => {
    fs.writeFileSync(path.join(tmp, 'a.md.enc'), encryptText('hello\n', 'old'));
    const other = encryptText('other\n', 'someone-else');
    fs.writeFileSync(path.join(tmp, 'b.md.enc'), other);
    const r = reencryptAllFiles(tmp, 'old', 'new');
    expect(r.count).toBe(1);
    expect(r.failed.map((x) => x.file)).toEqual(['b.md.enc']);
    expect(decryptText(fs.readFileSync(path.join(tmp, 'a.md.enc')), 'new')).toBe('hello\n');
    expect(() => decryptText(fs.readFileSync(path.join(tmp, 'a.md.enc')), 'old')).toThrow('口令错误');
    // 没换成的文件一个字节都没动
    expect(fs.readFileSync(path.join(tmp, 'b.md.enc')).equals(other)).toBe(true);
    // 找回码会话没有旧口令 → 不动任何文件；新旧口令相同也不动
    expect(reencryptAllFiles(tmp, '', 'new')).toEqual({ count: 0, failed: [] });
    expect(reencryptAllFiles(tmp, 'new', 'new')).toEqual({ count: 0, failed: [] });
    expect(decryptText(fs.readFileSync(path.join(tmp, 'a.md.enc')), 'new')).toBe('hello\n');
  });

  it('导入文件：文本按口令加密入库、重名自动加 -2、原文件不动；.md.enc 原样入库但口令要对得上；非文本 / 二进制 / 超限拒绝', () => {
    const files: Record<string, Buffer> = {
      '账号笔记.md': Buffer.from('账号：root\n密码：p@ss\n'),
      '账号笔记.txt': Buffer.from('Token：abc\n'), // 与上面同名不同扩展 → 入库改名 -2
      '已加密.md.enc': encryptText('账号：enc\n', '口令'),
      '别的口令.md.enc': encryptText('x', 'other-pass'),
      '图片.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
      '二进制.md': Buffer.from([0x41, 0x00, 0x42, 0x00]),
      '带BOM.txt': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('账号：bom\n')]),
      'UTF16.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('账号：u16\n', 'utf16le')]),
      '超限.md': Buffer.alloc(2 * 1024 * 1024 + 1, 0x61),
    };
    for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(src, n), b);
    const r = importVaultFiles(tmp, Object.keys(files).map((n) => path.join(src, n)), '口令');
    expect(r.imported.map((x) => x.file)).toEqual(['账号笔记.md.enc', '账号笔记-2.md.enc', '已加密.md.enc', '带BOM.md.enc', 'UTF16.md.enc']);
    expect(r.failed.map((x) => x.file).sort()).toEqual(['别的口令.md.enc', '图片.png', '超限.md', '二进制.md'].sort());
    expect(r.failed.find((x) => x.file === '图片.png')!.error).toContain('只支持');
    expect(r.failed.find((x) => x.file === '二进制.md')!.error).toContain('二进制');
    expect(r.failed.find((x) => x.file === '超限.md')!.error).toContain('2 MB');
    expect(r.failed.find((x) => x.file === '别的口令.md.enc')!.error).toContain('口令');
    // 入库内容与原文件一致（BOM / UTF-16 已正确解码），全部可用同一口令解开
    expect(readFileVault(tmp, '账号笔记.md.enc', '口令')).toBe('账号：root\n密码：p@ss\n');
    expect(readFileVault(tmp, '账号笔记-2.md.enc', '口令')).toBe('Token：abc\n');
    expect(readFileVault(tmp, '已加密.md.enc', '口令')).toBe('账号：enc\n');
    expect(readFileVault(tmp, '带BOM.md.enc', '口令')).toBe('账号：bom\n');
    expect(readFileVault(tmp, 'UTF16.md.enc', '口令')).toBe('账号：u16\n');
    // 原文件只读不动
    expect(fs.readFileSync(path.join(src, '账号笔记.md'), 'utf8')).toBe('账号：root\n密码：p@ss\n');
    // 保险库目录里没有明文、没有临时文件，清单全部显示为已加密
    const left = fs.readdirSync(tmp);
    expect(left.filter((x) => /\.md$|\.tmp$/.test(x))).toEqual([]);
    expect(listFileVault(tmp).every((x) => x.encrypted)).toBe(true);
    expect(listFileVault(tmp).map((x) => x.name)).toEqual(['UTF16', '账号笔记', '账号笔记-2', '已加密', '带BOM'].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')));
  });

  it('导入到指定分组：文件落在 分组/ 子文件夹里，未分组的仍在根目录', () => {
    fs.writeFileSync(path.join(src, 'a.md'), '账号：a\n');
    fs.writeFileSync(path.join(src, 'b.md'), '账号：b\n');
    const r = importVaultFiles(tmp, [path.join(src, 'a.md')], 'p', '清安');
    expect(r.imported.map((x) => x.file)).toEqual(['清安/a.md.enc']);
    expect(importVaultFiles(tmp, [path.join(src, 'b.md')], 'p').imported.map((x) => x.file)).toEqual(['b.md.enc']);
    expect(listVaultGroups(tmp)).toEqual(['清安']);
    expect(readFileVault(tmp, '清安/a.md.enc', 'p')).toBe('账号：a\n');
    expect(() => importVaultFiles(tmp, [path.join(src, 'a.md')], 'p', '../x')).toThrow('分组名');
  });

  it('拖进来的是文件夹：只收第一层的 .md / .txt / .md.enc（不递归），空文件夹与不存在的路径计入 failed', () => {
    const folder = path.join(src, '笔记本A');
    fs.mkdirSync(path.join(folder, '子文件夹'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'x.md'), '账号：x\n');
    fs.writeFileSync(path.join(folder, 'y.txt'), '账号：y\n');
    fs.writeFileSync(path.join(folder, 'z.png'), 'nope');
    fs.writeFileSync(path.join(folder, '子文件夹', 'deep.md'), '账号：deep\n');
    fs.mkdirSync(path.join(src, '空文件夹'));
    const r = importVaultFiles(tmp, [folder, path.join(src, '空文件夹'), path.join(src, '不存在')], 'p', '组');
    expect(r.imported.map((x) => x.file).sort()).toEqual(['组/x.md.enc', '组/y.md.enc']);
    expect(r.failed.map((x) => `${x.file}:${x.error}`)).toEqual(['空文件夹:文件夹里没有 .md / .txt 文件（不递归子文件夹）', '不存在:文件不存在']);
    expect(readFileVault(tmp, '组/y.md.enc', 'p')).toBe('账号：y\n');
    expect(fs.existsSync(path.join(tmp, '组', 'deep.md.enc'))).toBe(false);
  });

  it('分组 = 子文件夹：清单带 group、.store 等点目录忽略、空分组也算分组、只看一层', () => {
    fs.writeFileSync(path.join(tmp, '根.md.enc'), encryptText('r', 'p'));
    fs.mkdirSync(path.join(tmp, '清安'));
    fs.writeFileSync(path.join(tmp, '清安', '甲.md.enc'), encryptText('a', 'p'));
    fs.mkdirSync(path.join(tmp, '空组'));
    fs.mkdirSync(path.join(tmp, '.store'));
    fs.writeFileSync(path.join(tmp, '.store', 'vault.json'), '{}');
    fs.mkdirSync(path.join(tmp, '清安', '更深层'));
    fs.writeFileSync(path.join(tmp, '清安', '更深层', '不列.md.enc'), encryptText('x', 'p'));
    const list = listFileVault(tmp);
    expect(list.map((x) => `${x.file}|${x.group}`)).toEqual(['根.md.enc|', '清安/甲.md.enc|清安']);
    expect(listVaultGroups(tmp)).toEqual(['清安', '空组'].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')));
  });

  it('移动到分组 / 分组间移动 / 回未分组：只换目录，密文一字节不变；目标重名自动加 -2', () => {
    const buf = encryptText('hello\n', 'p');
    fs.writeFileSync(path.join(tmp, 'a.md.enc'), buf);
    fs.mkdirSync(path.join(tmp, '清安'));
    fs.writeFileSync(path.join(tmp, '清安', 'a.md.enc'), encryptText('other', 'p'));
    const m1 = moveVaultFile(tmp, 'a.md.enc', '清安');
    expect(m1).toEqual({ file: '清安/a-2.md.enc', group: '清安' });
    expect(fs.readFileSync(path.join(tmp, '清安', 'a-2.md.enc')).equals(buf)).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'a.md.enc'))).toBe(false);
    expect(readFileVault(tmp, '清安/a-2.md.enc', 'p')).toBe('hello\n');
    // 分组 → 分组（文件名原样保留；目标重名才顺延）
    fs.mkdirSync(path.join(tmp, '网站'));
    expect(moveVaultFile(tmp, '清安/a-2.md.enc', '网站').file).toBe('网站/a-2.md.enc');
    // 分组 → 未分组（根目录已有别的文件不影响）
    expect(moveVaultFile(tmp, '网站/a-2.md.enc', '')).toEqual({ file: 'a-2.md.enc', group: '' });
    expect(fs.readFileSync(path.join(tmp, 'a-2.md.enc')).equals(buf)).toBe(true);
    // 原地不动；不存在的文件报错；越界路径报错
    expect(moveVaultFile(tmp, 'a-2.md.enc', '').file).toBe('a-2.md.enc');
    expect(() => moveVaultFile(tmp, '没有.md.enc', '清安')).toThrow('不存在');
    expect(() => moveVaultFile(tmp, '../a.md.enc', '清安')).toThrow();
    expect(listFileVault(tmp).map((x) => x.file).sort()).toEqual(['a-2.md.enc', '清安/a.md.enc']);
  });

  it('新建 / 改名 / 删除分组文件夹：改名后文件相对路径跟着变；删除分组把文件移回未分组、一个不删', () => {
    expect(createVaultGroup(tmp, '清安')).toEqual({ name: '清安', created: true });
    expect(createVaultGroup(tmp, '清安').created).toBe(false);
    expect(listVaultGroups(tmp)).toEqual(['清安']);
    fs.writeFileSync(path.join(tmp, '清安', 'a.md.enc'), encryptText('a', 'p'));
    expect(renameVaultGroup(tmp, '清安', '清安2')).toEqual({ count: 1 });
    expect(fs.existsSync(path.join(tmp, '清安2', 'a.md.enc'))).toBe(true);
    expect(listVaultGroups(tmp)).toEqual(['清安2']);
    // 改到已存在的名字 → 报错，原文件夹不动
    createVaultGroup(tmp, '网站');
    expect(() => renameVaultGroup(tmp, '清安2', '网站')).toThrow('已存在');
    expect(fs.existsSync(path.join(tmp, '清安2', 'a.md.enc'))).toBe(true);
    // 删除分组：文件回未分组，文件夹消失
    expect(deleteVaultGroup(tmp, '清安2')).toEqual({ moved: 1 });
    expect(fs.existsSync(path.join(tmp, 'a.md.enc'))).toBe(true);
    expect(fs.existsSync(path.join(tmp, '清安2'))).toBe(false);
    expect(deleteVaultGroup(tmp, '网站')).toEqual({ moved: 0 });
    expect(deleteVaultGroup(tmp, '不存在')).toEqual({ moved: 0 });
    // 删除文件：相对路径校验（越界一律拒绝）
    expect(() => deleteVaultFile(tmp, '../a.md.enc')).toThrow();
    expect(() => deleteVaultFile(tmp, '.store/a.md.enc')).toThrow();
    deleteVaultFile(tmp, 'a.md.enc');
    expect(fs.existsSync(path.join(tmp, 'a.md.enc'))).toBe(false);
  });

  it('路径与分组名校验：杜绝越界 / 系统目录 / 保留名 / 非法字符', () => {
    expect(assertVaultRel('a.md')).toBe('a.md');
    expect(assertVaultRel('清安\\a.md.enc')).toBe('清安/a.md.enc');
    for (const bad of ['../a.md', 'a/b/c.md', '.store/a.md', 'a.txt', '.a.md', '清安/.a.md', '/a.md', 'a.md/', '未分组/a.md']) {
      expect(() => assertVaultRel(bad), bad).toThrow();
    }
    expect(assertGroupName('清安')).toBe('清安');
    for (const bad of ['', '未分组', '.store', 'a/b', 'a\\b', 'a:b', 'x'.repeat(41)]) expect(() => assertGroupName(bad), bad).toThrow();
  });

  it('批量加密与换口令覆盖各分组文件夹里的文件', () => {
    fs.mkdirSync(path.join(tmp, '清安'));
    fs.writeFileSync(path.join(tmp, '清安', 'a.md'), 'a\n');
    fs.writeFileSync(path.join(tmp, 'b.md'), 'b\n');
    expect(encryptAllPlain(tmp, 'p', { keepPlain: false })).toMatchObject({ encrypted: 2, removed: 2, failed: [] });
    expect(readFileVault(tmp, '清安/a.md.enc', 'p')).toBe('a\n');
    expect(reencryptAllFiles(tmp, 'p', 'q')).toEqual({ count: 2, failed: [] });
    expect(readFileVault(tmp, 'b.md.enc', 'q')).toBe('b\n');
    expect(() => readFileVault(tmp, '清安/a.md.enc', 'p')).toThrow('口令');
  });

  it('旧版「文件→分组」映射迁移：映射里的文件移进对应文件夹；已不在的跳过；幂等', () => {
    fs.writeFileSync(path.join(tmp, 'a.md.enc'), encryptText('a', 'p'));
    fs.writeFileSync(path.join(tmp, 'b.md.enc'), encryptText('b', 'p'));
    expect(migrateLegacyFileGroups(tmp, { 'a.md.enc': '清安', '没有.md.enc': '网站', 'b.md.enc': '未分组' })).toEqual({ moved: 1, failed: [] });
    expect(fs.existsSync(path.join(tmp, '清安', 'a.md.enc'))).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'b.md.enc'))).toBe(true);
    expect(migrateLegacyFileGroups(tmp, { 'a.md.enc': '清安' })).toEqual({ moved: 0, failed: [] });
  });
});

// 凭据面板的卡片摘要 / 内容搜索 / 详情共用一份解密结果：同一解锁会话内每个文件只解一次
describe('解密结果缓存（主进程内存，按 文件|大小|修改时间 失效）', () => {
  it('同一会话内每个文件只解一次；文件变了自动失效；clear / prune 后不再返回', () => {
    const abs = path.join(tmp, 'a.md.enc');
    fs.writeFileSync(abs, encryptText('secret-a', 'p'));
    fs.writeFileSync(path.join(tmp, 'b.md'), 'plain-b');
    // 修改时间取整到毫秒：下面要用 utimes 把它原样写回去（utimes 只保毫秒精度，带小数的原始值写回去会对不上）
    const fixed = new Date(2026, 0, 1);
    fs.utimesSync(abs, fixed, fixed);
    const st = fs.statSync(abs);
    const cache = createPreviewCache(tmp);
    expect(cache.get('a.md.enc')).toBeUndefined();
    expect(readWithCache(tmp, cache, 'a.md.enc', 'p')).toBe('secret-a');
    expect(cache.size()).toBe('secret-a'.length);
    // 缓存命中：把文件换成同样大小、同样修改时间的坏密文，仍返回记住的明文 —— 说明没有再去读盘解密
    fs.writeFileSync(abs, Buffer.alloc(st.size, 7));
    fs.utimesSync(abs, fixed, fixed);
    expect(cache.keyOf('a.md.enc')).toBe(`${st.size}|${st.mtimeMs}`);
    expect(readWithCache(tmp, cache, 'a.md.enc', 'p')).toBe('secret-a');
    // 修改时间变了 → 缓存失效 → 重新解密（坏密文 → 报错，不会把旧明文当成新内容）
    fs.utimesSync(abs, st.atime, new Date(st.mtimeMs + 2000));
    expect(cache.get('a.md.enc')).toBeUndefined();
    expect(() => readWithCache(tmp, cache, 'a.md.enc', 'p')).toThrow();
    // 明文文件同样走缓存，不需要口令
    expect(readWithCache(tmp, cache, 'b.md', null)).toBe('plain-b');
    // 文件被重写（大小 / 时间变了）→ 重新解密，拿到的是新内容
    fs.writeFileSync(abs, encryptText('secret-a2', 'p'));
    expect(readWithCache(tmp, cache, 'a.md.enc', 'p')).toBe('secret-a2');
    // prune：不在清单里的条目（已删除 / 移走）从内存里丢掉；clear：全部丢掉
    cache.prune(['b.md']);
    expect(cache.get('a.md.enc')).toBeUndefined();
    expect(cache.get('b.md')).toBe('plain-b');
    cache.clear();
    expect(cache.get('b.md')).toBeUndefined();
    expect(cache.size()).toBe(0);
    // 文件已删除：不命中，也不抛
    fs.unlinkSync(path.join(tmp, 'b.md'));
    expect(cache.get('b.md')).toBeUndefined();
  });

  it('搜索 haystack 只取每个文件开头一段并转小写；同一份明文只算一次', () => {
    const cache = createPreviewCache(tmp);
    const text = 'A'.repeat(SEARCH_HEAD_CHARS + 10) + '\nTOKEN-XYZ\n' + 'b'.repeat(50);
    const hay = cache.hay('x.md.enc', text);
    expect(hay.length).toBe(SEARCH_HEAD_CHARS);
    expect(hay).toBe(text.slice(0, SEARCH_HEAD_CHARS).toLowerCase());
    expect(cache.hay('x.md.enc', text)).toBe(hay); // 第二次直接返回同一个字符串
    expect(hay.includes('token-xyz')).toBe(false); // 超出开头一段的内容不参与内容搜索
  });

  it('总量超限时清空重来；单个超大文件不进缓存（每次现读）', () => {
    fs.writeFileSync(path.join(tmp, 'a.md.enc'), 'a');
    fs.writeFileSync(path.join(tmp, 'b.md.enc'), 'b');
    fs.writeFileSync(path.join(tmp, 'big.md.enc'), 'c');
    const cache = createPreviewCache(tmp, 1000);
    const ka = cache.keyOf('a.md.enc');
    cache.put('a.md.enc', ka, 'x'.repeat(600));
    cache.put('b.md.enc', cache.keyOf('b.md.enc'), 'y'.repeat(600)); // 600 + 600 > 1000：清空后只留这一个
    expect(cache.get('a.md.enc')).toBeUndefined();
    expect(cache.get('b.md.enc')).toBe('y'.repeat(600));
    expect(cache.size()).toBe(600);
    cache.put('big.md.enc', cache.keyOf('big.md.enc'), 'z'.repeat(5000));
    expect(cache.get('big.md.enc')).toBeUndefined();
    // 同一个文件重新放入时，旧的那份不再计数
    cache.put('a.md.enc', ka, 'x'.repeat(300));
    cache.put('a.md.enc', ka, 'x'.repeat(200));
    expect(cache.size()).toBe(800);
  });
});

// 在笔记本里直接编辑凭据文档：保存 = 加密覆盖（原子替换、校验一致）、新建、改名
describe('凭据文档直接编辑（writeVaultFile / renameVaultFile）', () => {
  it('保存：新文件加密落地、覆盖保存后能解回最新内容，磁盘上没有明文和临时文件', () => {
    const out = writeVaultFile(tmp, '工作/账号.md.enc', '第一版 content-1', 'pw');
    expect(out).toBe('工作/账号.md.enc');
    expect(decryptText(fs.readFileSync(path.join(tmp, '工作', '账号.md.enc')), 'pw')).toBe('第一版 content-1');
    const out2 = writeVaultFile(tmp, '工作/账号.md.enc', '第二版 content-2 —— 更长的内容\n第二行', 'pw');
    expect(out2).toBe('工作/账号.md.enc');
    expect(readFileVault(tmp, '工作/账号.md.enc', 'pw')).toBe('第二版 content-2 —— 更长的内容\n第二行');
    // 磁盘上只有密文：含明文片段的文件一个都没有，也没有残留的临时文件
    const files = fs.readdirSync(path.join(tmp, '工作'));
    expect(files).toEqual(['账号.md.enc']);
    expect(fs.readFileSync(path.join(tmp, '工作', '账号.md.enc')).includes(Buffer.from('content-2'))).toBe(false);
  });

  it('保存时传明文 .md 路径：写出 .md.enc 并清掉同名明文', () => {
    fs.mkdirSync(path.join(tmp, '分组'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '分组', '旧.md'), '旧明文');
    const out = writeVaultFile(tmp, '分组/旧.md', '新内容', 'pw');
    expect(out).toBe('分组/旧.md.enc');
    expect(fs.readdirSync(path.join(tmp, '分组'))).toEqual(['旧.md.enc']);
    expect(listFileVault(tmp).map((x) => x.file)).toEqual(['分组/旧.md.enc']);
  });

  it('保存：超过 2 MB 拒绝；非法路径拒绝；都不会留下半截文件', () => {
    expect(() => writeVaultFile(tmp, 'a.md.enc', 'x'.repeat(2 * 1024 * 1024 + 1), 'pw')).toThrow(/2 MB/);
    expect(() => writeVaultFile(tmp, '../a.md.enc', 'x', 'pw')).toThrow();
    expect(fs.existsSync(path.join(tmp, 'a.md.enc'))).toBe(false);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('改名：同分组内改文件名、密文不变；目标重名报错不覆盖；跨目录名被拒', () => {
    writeVaultFile(tmp, '分组/甲.md.enc', '内容甲', 'pw');
    writeVaultFile(tmp, '分组/乙.md.enc', '内容乙', 'pw');
    const before = fs.readFileSync(path.join(tmp, '分组', '甲.md.enc'));
    const r = renameVaultFile(tmp, '分组/甲.md.enc', '丙');
    expect(r).toBe('分组/丙.md.enc');
    expect(fs.readFileSync(path.join(tmp, '分组', '丙.md.enc')).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(tmp, '分组', '甲.md.enc'))).toBe(false);
    expect(() => renameVaultFile(tmp, '分组/丙.md.enc', '乙')).toThrow(/同名/);
    expect(readFileVault(tmp, '分组/乙.md.enc', 'pw')).toBe('内容乙');
    expect(() => renameVaultFile(tmp, '分组/丙.md.enc', 'x/y')).toThrow();
    expect(() => renameVaultFile(tmp, '分组/丙.md.enc', '   ')).toThrow(/不能为空/);
    // 改回原名：原样返回
    expect(renameVaultFile(tmp, '分组/丙.md.enc', '丙')).toBe('分组/丙.md.enc');
  });

  it('新建：同名自动顺延，内容为空也能解回', () => {
    const a = importTextFile(tmp, '新建凭据', '', 'pw', '组');
    const b = importTextFile(tmp, '新建凭据', '', 'pw', '组');
    expect(a).toBe('组/新建凭据.md.enc');
    expect(b).toBe('组/新建凭据-2.md.enc');
    expect(readFileVault(tmp, a, 'pw')).toBe('');
  });
});
