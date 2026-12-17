// 笔记的附件层级（shared/assets.ts + vault/assets.ts）：命名规则与链接改写
import { describe, it, expect } from 'vitest';
import { assetsDirOf, isAssetsDir, isAssetsDirName, noteStemOf } from '../../shared/assets';
import { assetsLinkOf, rewriteAssetsLinks } from '../../electron/vault/assets';

describe('附件层级：命名规则', () => {
  it('根目录笔记 → <名字>.assets；子目录笔记 → <目录>/<名字>.assets', () => {
    expect(assetsDirOf('待办.md')).toBe('待办.assets');
    expect(assetsDirOf('个人笔记本/游记.md')).toBe('个人笔记本/游记.assets');
    expect(noteStemOf('a/b/笔记.MD')).toBe('笔记');
  });
  it('目录名识别：<笔记名>.assets 是附件层级，普通文件夹不是', () => {
    expect(isAssetsDirName('游记.assets')).toBe(true);
    expect(isAssetsDirName('assets')).toBe(false);
    expect(isAssetsDirName('.assets')).toBe(false);
    expect(isAssetsDir('个人笔记本/游记.assets')).toBe(true);
    expect(isAssetsDir('个人笔记本/资料')).toBe(false);
  });
});

describe('附件层级：正文链接', () => {
  it('附件层级里的文件 → <笔记名>.assets/<文件名>，仅编码破坏语法的字符', () => {
    expect(assetsLinkOf('个人笔记本/游记.md', '照片.png')).toBe('游记.assets/照片.png');
    expect(assetsLinkOf('待办.md', '合同 v1(终稿).pdf')).toBe('待办.assets/合同%20v1%28终稿%29.pdf');
  });

  it('笔记改名：指向旧层级的链接改到新层级，其余链接一字不动', () => {
    const body = [
      '# 游记',
      '![照片](旧名.assets/照片.png)',
      '[合同](旧名.assets/合同%20v1.pdf)',
      '![编码](%E6%97%A7%E5%90%8D.assets/%E7%85%A7%E7%89%87.png "title")'.replace(' "title"', ''),
      '[别的笔记](其他.md)',
      '[外链](https://example.com/旧名.assets/x.png)',
      '[同级](旧名/照片.png)',
      '[引擎](:/0123456789abcdef0123456789abcdef)',
      '[旧布局](照片.png)',
    ].join('\n');
    const out = rewriteAssetsLinks(body, '旧名.assets', '新名.assets');
    expect(out).toContain('![照片](新名.assets/照片.png)');
    expect(out).toContain('[合同](新名.assets/合同%20v1.pdf)');
    expect(out).toContain('![编码](新名.assets/照片.png)'); // % 编码写法也认，重写为最小编码
    expect(out).toContain('[别的笔记](其他.md)');
    expect(out).toContain('[外链](https://example.com/旧名.assets/x.png)');
    expect(out).toContain('[同级](旧名/照片.png)');
    expect(out).toContain('[引擎](:/0123456789abcdef0123456789abcdef)');
    expect(out).toContain('[旧布局](照片.png)');
    // 除外部链接外，不再有任何指向旧层级的链接
    expect(out.replace(/\]\(https?:\/\/[^)]*\)/g, '](url)')).not.toContain('旧名.assets');
  });

  it('前后层级相同 → 原样返回（同一引用）', () => {
    const body = '![a](x.assets/a.png)';
    expect(rewriteAssetsLinks(body, 'x.assets', 'x.assets')).toBe(body);
  });
});
