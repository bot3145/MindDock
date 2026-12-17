// linkconv：相对链接生成与编码 —— 与移动端 src/core/mdLinks.ts 同算法（双端同口径）
import { describe, expect, it } from 'vitest';
import { encodeLinkPath, posixDirOf, relPathBetween } from '../../electron/vault/linkconv';

const decode = (p: string): string => p.split('/').map((s) => decodeURIComponent(s)).join('/');

describe('linkconv：笔记相对链接（posixDirOf / relPathBetween）', () => {
  it('笔记所在目录（POSIX）', () => {
    expect(posixDirOf('韩国人.md')).toBe('');
    expect(posixDirOf('个人笔记本/韩国人.md')).toBe('个人笔记本');
  });

  it('子目录笔记 → 相册/附件 需回退一级；根笔记直连', () => {
    expect(relPathBetween('', '相册/a.png')).toBe('相册/a.png');
    expect(relPathBetween('个人笔记本', '相册/a.png')).toBe('../相册/a.png');
    expect(relPathBetween('个人笔记本', '附件/合同.pdf')).toBe('../附件/合同.pdf');
    expect(relPathBetween('a/b', 'a/b/c.md')).toBe('c.md');
  });

  it('根目录笔记引用数据目录层的 截图/（vault 上一级）', () => {
    expect(relPathBetween('', '../截图/s.png')).toBe('../截图/s.png');
  });
});

describe('linkconv：encodeLinkPath（最小编码）', () => {
  it('只编码破坏 md 链接的字符，CJK 原样', () => {
    expect(encodeLinkPath('../附件/合同 v1(终稿).pdf')).toBe('../附件/合同%20v1%28终稿%29.pdf');
    expect(encodeLinkPath('相册/图-1.png')).toBe('相册/图-1.png');
  });

  it('#（锚点截断）与反斜杠（转义符）必须编码；字面 % 编码为 %25', () => {
    expect(encodeLinkPath('附件/a#b\\c.md')).toBe('附件/a%23b%5Cc.md');
    expect(encodeLinkPath('附件/100%.pdf')).toBe('附件/100%25.pdf');
  });

  it('非 ASCII 空白（全角空格）走 UTF-8 编码，不产生非法的 %3000', () => {
    const out = encodeLinkPath('附件/合同　终稿.pdf');
    expect(out).toBe('附件/合同%E3%80%80终稿.pdf');
    expect(out).not.toContain('%3000');
  });

  it('编解码往返逐字节一致（引擎往返幂等红线）', () => {
    for (const p of ['相册/图 1.png', '附件/合同 v1(终稿).pdf', '附件/a#b\\c.md', '附件/合同　终稿.pdf', '附件/100%.pdf']) {
      const enc = encodeLinkPath(p);
      expect(decode(enc)).toBe(p);
      expect(encodeLinkPath(decode(enc))).toBe(enc);
    }
  });
});
