// 网站导航数据（Launchpad 编辑用）：浏览器书签 HTML 导入 + 分组/链接 CRUD 持久化。
// 存储于 dataDir/site-nav.json；parse/merge 为纯函数可单测。
import fs from 'node:fs';
import path from 'node:path';

export interface SiteLink {
  label: string;
  url: string;
}
export interface SiteGroup {
  title: string;
  links: SiteLink[];
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).trim();
}

/**
 * 解析浏览器导出的书签 HTML（Netscape 格式：DL/DT/H3 嵌套）。
 * 容忍常见变体：标签大小写、HREF 单/双引号、DT 与 A/H3 之间空白、属性次序、无 DT 前缀。
 * 分组 = 书签文件夹：取「第一层文件夹名」为组；嵌套子文件夹的链接也归入该组；
 * 根级散书签归「未分组」。
 */
export function parseBookmarksHtml(html: string): SiteGroup[] {
  const map = new Map<string, SiteLink[]>();
  const put = (group: string, link: SiteLink) => {
    const list = map.get(group) ?? [];
    if (!list.some((l) => l.url === link.url)) list.push(link);
    map.set(group, list);
  };
  const stack: string[] = [''];
  let pendingFolder: string | null = null;
  const token =
    /<h3\b[^>]*>([\s\S]*?)<\/h3\s*>|<dl\b[^>]*>|<\/dl\s*>|<a\b[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = token.exec(html)) !== null) {
    if (m[1] !== undefined) {
      pendingFolder = decodeEntities(stripTags(m[1])).trim() || '未命名文件夹';
    } else if (/^<dl/i.test(m[0])) {
      stack.push(pendingFolder ?? '');
      pendingFolder = null;
    } else if (/^<\/dl/i.test(m[0])) {
      if (stack.length > 1) stack.pop();
      pendingFolder = null;
    } else if (m[2] !== undefined || m[3] !== undefined) {
      const url = decodeEntities(m[2] ?? m[3] ?? '').trim();
      const label = stripTags(m[4] ?? '') || url;
      if (!url) continue;
      // 组 = 栈中第一个非空文件夹名（第一层文件夹）；嵌套子文件夹归入其顶层祖先；根级书签 → 未分组
      const group = stack.find((s, i) => i > 0 && s) ?? '未分组';
      put(group, { label, url });
    }
  }
  const groups: SiteGroup[] = [...map.entries()]
    .filter(([title, links]) => title && links.length > 0)
    .map(([title, links]) => ({ title, links }));
  return groups.length > 0 ? groups : [];
}

interface BookmarkJsonNode {
  type?: string;
  name?: string;
  url?: string;
  children?: BookmarkJsonNode[];
}

/**
 * 解析 Chrome / Edge 原生书签 JSON（profile 目录下的 Bookmarks 文件）。
 * 三个根区：书签栏 / 其他书签 / 移动设备书签；分组 = 区内第一层文件夹名，
 * 根区散书签归入区名；嵌套文件夹归入其第一层祖先。
 */
export function parseBookmarksJson(text: string): SiteGroup[] {
  let root: { roots?: Record<string, BookmarkJsonNode> };
  try {
    root = JSON.parse(text) as { roots?: Record<string, BookmarkJsonNode> };
  } catch {
    return [];
  }
  const sections: [string, BookmarkJsonNode | undefined][] = [
    ['书签栏', root.roots?.bookmark_bar],
    ['其他书签', root.roots?.other],
    ['移动设备书签', root.roots?.synced],
  ];
  const map = new Map<string, SiteLink[]>();
  const put = (group: string, link: SiteLink) => {
    const list = map.get(group) ?? [];
    if (!list.some((l) => l.url === link.url)) list.push(link);
    map.set(group, list);
  };
  const walkFolder = (folder: BookmarkJsonNode, top: string): void => {
    for (const child of folder.children ?? []) {
      if (child.type === 'url' && child.url) {
        put(top, { label: String(child.name ?? child.url), url: String(child.url) });
      } else if (child.type === 'folder' && child.children) {
        walkFolder(child, top); // 深层子文件夹仍归第一层祖先
      }
    }
  };
  for (const [sectionName, node] of sections) {
    if (!node?.children) continue;
    for (const child of node.children) {
      if (child.type === 'url' && child.url) {
        put(sectionName, { label: String(child.name ?? child.url), url: String(child.url) });
      } else if (child.type === 'folder' && child.children) {
        walkFolder(child, String(child.name ?? '未命名文件夹'));
      }
    }
  }
  return [...map.entries()]
    .filter(([title, links]) => title && links.length > 0)
    .map(([title, links]) => ({ title, links }));
}

/** 合并导入：同名组合并链接（按 url 去重），新组追加；返回（合并结果, 新增条数） */
export function mergeSiteGroups(existing: SiteGroup[], imported: SiteGroup[]): [SiteGroup[], number] {
  const out: SiteGroup[] = existing.map((g) => ({ title: g.title, links: [...g.links] }));
  let added = 0;
  for (const ig of imported) {
    let g = out.find((x) => x.title === ig.title);
    if (!g) {
      g = { title: ig.title, links: [] };
      out.push(g);
    }
    for (const l of ig.links) {
      if (!g.links.some((x) => x.url === l.url)) {
        g.links.push(l);
        added++;
      }
    }
  }
  return [out, added];
}

export interface DiscoveredBookmarks {
  /** 展示名：Chrome / Edge · Profile 1 … */
  label: string;
  file: string;
}

/**
 * 自动发现本机浏览器原生书签文件（Chrome / Edge 全 profile 的 `Bookmarks`，无扩展名 JSON）。
 * 不弹对话框即可一键导入；文件不存在/不可读的 profile 自动跳过。
 */
export function discoverBrowserBookmarks(): DiscoveredBookmarks[] {
  const out: DiscoveredBookmarks[] = [];
  const local = process.env.LOCALAPPDATA ?? '';
  if (!local) return out;
  const targets: [string, string][] = [
    ['Chrome', path.join(local, 'Google', 'Chrome', 'User Data')],
    ['Edge', path.join(local, 'Microsoft', 'Edge', 'User Data')],
  ];
  for (const [browser, base] of targets) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue; // 浏览器未安装 → 跳过
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (!(e.name === 'Default' || /^Profile \d+$/i.test(e.name))) continue;
      const file = path.join(base, e.name, 'Bookmarks');
      try {
        if (!fs.existsSync(file)) continue;
      } catch {
        continue;
      }
      out.push({ label: e.name === 'Default' ? browser : `${browser} · ${e.name}`, file });
    }
  }
  return out;
}

/** 分组排序：未分组/未分类恒排最后 */
export function sortSiteGroups(groups: SiteGroup[]): SiteGroup[] {
  return [...groups].sort((a, b) => {
    const al = a.title === '未分组' || a.title === '未分类' ? 1 : 0;
    const bl = b.title === '未分组' || b.title === '未分类' ? 1 : 0;
    return al - bl || a.title.localeCompare(b.title, 'zh-Hans-CN');
  });
}

function fileOf(dataDir: string): string {
  return path.join(dataDir, 'site-nav.json');
}

export function loadSiteGroups(dataDir: string): SiteGroup[] {
  try {
    const v = JSON.parse(fs.readFileSync(fileOf(dataDir), 'utf8')) as { groups?: unknown };
    if (Array.isArray(v.groups)) {
      return v.groups
        .filter((g) => g && typeof (g as SiteGroup).title === 'string' && Array.isArray((g as SiteGroup).links))
        .map((g) => ({
          title: String((g as SiteGroup).title),
          links: (g as SiteGroup).links
            .filter((l) => l && typeof l.url === 'string')
            .map((l) => ({ label: String(l.label ?? l.url), url: String(l.url) })),
        }));
    }
  } catch {
    /* 首次/损坏 → 空 */
  }
  return [];
}

export function saveSiteGroups(dataDir: string, groups: SiteGroup[]): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(fileOf(dataDir), JSON.stringify({ groups }, null, 2), 'utf8');
  } catch {
    /* 持久化失败不致命 */
  }
}
