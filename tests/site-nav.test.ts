// 网站导航回归：浏览器书签 HTML 解析（Netscape 格式）、合并去重、排序、JSON 持久化
import { describe, expect, it } from 'vitest';
import { mergeSiteGroups, parseBookmarksHtml, parseBookmarksJson, sortSiteGroups, loadSiteGroups, saveSiteGroups, type SiteGroup } from '../src/../electron/services/siteNav';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SAMPLE = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
  <DT><H3>开发工具</H3>
  <DL><p>
    <DT><A HREF="https://github.com/" ADD_DATE="1700000000">GitHub</A>
    <DT><A HREF="https://gitlab.com/">GitLab &amp; Friends</A>
    <DT><H3>前端</H3>
    <DL><p>
      <DT><A HREF="https://react.dev/">React</A>
    </DL><p>
  </DL><p>
  <DT><H3>文档</H3>
  <DL><p>
    <DT><A HREF="https://developer.mozilla.org/">MDN</A>
  </DL><p>
  <DT><A HREF="https://example.com/">Example 散书签</A>
</DL><p>`;

describe('网站导航（siteNav）', () => {
  it('按书签文件夹分组；嵌套子文件夹归入第一层；根级散书签归「未分组」', () => {
    const g = parseBookmarksHtml(SAMPLE);
    const titles = g.map((x) => x.title);
    expect(titles).toContain('开发工具');
    expect(titles).toContain('文档');
    expect(titles).toContain('未分组');
    const dev = g.find((x) => x.title === '开发工具')!;
    // 嵌套「前端」文件夹的 React 归入第一层「开发工具」
    expect(dev.links.map((l) => l.label)).toEqual(expect.arrayContaining(['GitHub', 'GitLab & Friends', 'React']));
    expect(g.find((x) => x.title === '未分组')!.links[0]!.url).toBe('https://example.com/');
  });

  it('HTML 实体解码 + 链接按 url 去重', () => {
    const g = parseBookmarksHtml(SAMPLE);
    expect(g.find((x) => x.title === '开发工具')!.links.find((l) => l.label.includes('&'))!.label).toBe('GitLab & Friends');
    const dup = parseBookmarksHtml(SAMPLE + SAMPLE);
    expect(dup.find((x) => x.title === '开发工具')!.links.filter((l) => l.url === 'https://github.com/').length).toBe(1);
  });

  it('合并导入：同名组合并、新组追加、url 去重计数', () => {
    const existing: SiteGroup[] = [{ title: '开发工具', links: [{ label: 'GitHub', url: 'https://github.com/' }] }];
    const imported: SiteGroup[] = [
      { title: '开发工具', links: [{ label: 'GitHub', url: 'https://github.com/' }, { label: 'GitLab', url: 'https://gitlab.com/' }] },
      { title: '新分组', links: [{ label: 'React', url: 'https://react.dev/' }] },
    ];
    const [merged, added] = mergeSiteGroups(existing, imported);
    expect(added).toBe(2);
    expect(merged.find((x) => x.title === '开发工具')!.links.length).toBe(2);
    expect(merged.find((x) => x.title === '新分组')!.links.length).toBe(1);
  });

  it('分组排序：「未分组/未分类」恒排最后', () => {
    const sorted = sortSiteGroups([
      { title: '未分组', links: [] },
      { title: 'B', links: [] },
      { title: 'A', links: [] },
    ]);
    expect(sorted.map((x) => x.title)).toEqual(['A', 'B', '未分组']);
  });

  it('JSON 持久化往返', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdk-site-'));
    try {
      saveSiteGroups(dir, [{ title: '文档', links: [{ label: 'MDN', url: 'https://developer.mozilla.org/' }] }]);
      const loaded = loadSiteGroups(dir);
      expect(loaded).toEqual([{ title: '文档', links: [{ label: 'MDN', url: 'https://developer.mozilla.org/' }] }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('HTML 变体容错：小写标签 / 单引号 / DT 与 A 间空白 / 无 DT 前缀', () => {
    const variant = `<dl><p>
  <dt><h3 class="folder">工具</h3>
  <dl><p>
    <dt><a href='https://a.com/'>A 站</a>
    <dt>
    <a href="https://b.com/">B 站</a>
    <a href="https://c.com/">C 站</a>
  </dl><p>
</dl><p>`;
    const g = parseBookmarksHtml(variant);
    const tool = g.find((x) => x.title === '工具');
    expect(tool).toBeTruthy();
    expect(tool!.links.map((l) => l.label)).toEqual(['A 站', 'B 站', 'C 站']);
  });

  it('Chrome/Edge 原生 Bookmarks JSON：区名 + 区内第一层文件夹分组', () => {
    const json = JSON.stringify({
      roots: {
        bookmark_bar: {
          children: [
            { type: 'url', name: 'GitHub', url: 'https://github.com/' },
            { type: 'folder', name: '文档', children: [{ type: 'url', name: 'MDN', url: 'https://developer.mozilla.org/' }, { type: 'folder', name: '深', children: [{ type: 'url', name: 'Deep', url: 'https://deep.dev/' }] }] },
          ],
        },
        other: { children: [{ type: 'url', name: 'Example', url: 'https://example.com/' }] },
        synced: { children: [] },
      },
    });
    const g = parseBookmarksJson(json);
    expect(g.find((x) => x.title === '书签栏')!.links.map((l) => l.label)).toEqual(['GitHub']);
    const doc = g.find((x) => x.title === '文档')!;
    // 嵌套「深」文件夹归入第一层祖先「文档」
    expect(doc.links.map((l) => l.label)).toEqual(['MDN', 'Deep']);
    expect(g.find((x) => x.title === '其他书签')!.links[0]!.label).toBe('Example');
  });
});
