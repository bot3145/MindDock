// md 内链接/媒体路径解析（渲染进程纯函数，与移动端 src/core/mdLinks.ts 同口径）
// - resolveNoteLink：笔记内相对链接 → vault 根相对路径（可含 .. 越界到数据目录根，如 ../截图/x.png）
// - buildLinkMarkdown：「标题 URL」或裸域名 → [标题](URL)

/** md 链接路径解码（%20 等）；坏编码原样返回 */
export function decodeLinkPath(p: string): string {
  try {
    return p.split('/').map((s) => decodeURIComponent(s)).join('/');
  } catch {
    return p;
  }
}

/** 笔记内链接 → vault 根相对路径；外部链接（http:/data:/mailto:）与纯锚点返回 null */
export function resolveNoteLink(noteRelPath: string, link: string): string | null {
  const raw = link.trim();
  if (!raw || raw.startsWith('#')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return null;
  let inner = raw;
  if (inner.startsWith('<') && inner.endsWith('>')) inner = inner.slice(1, -1);
  const hash = inner.indexOf('#');
  if (hash >= 0) inner = inner.slice(0, hash);
  if (!inner) return null;
  let p = decodeLinkPath(inner);
  if (p.startsWith('/')) p = p.slice(1); // 以 / 开头视为 vault 根绝对路径
  const dir = noteRelPath.includes('/') ? noteRelPath.slice(0, noteRelPath.lastIndexOf('/')) : '';
  const parts = dir ? dir.split('/') : [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      // 已到 vault 根仍要继续向上 → 保留 ..（截图/ 位于 vault 上一级）
      if (parts.length > 0) parts.pop();
      else parts.push('..');
    } else parts.push(seg);
  }
  return parts.join('/');
}

/** 是否外部地址（交给系统浏览器） */
export function isExternalHref(href: string): boolean {
  return /^(https?:|mailto:)/i.test(href.trim());
}

/** 网页链接输入 → md 片段：支持「标题 URL」「裸 URL/域名」两种写法；无法解析返回 null */
export function buildLinkMarkdown(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const parts = s.split(/\s+/);
  let text = '';
  let url = s;
  const last = parts[parts.length - 1];
  if (parts.length >= 2 && last !== undefined && /^[a-z][a-z0-9+.-]*:\/\//i.test(last)) {
    text = parts.slice(0, -1).join(' ');
    url = last;
  } else if (parts.length > 1) {
    return null; // 带空格但末尾不是 URL：多半是误输入
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    if (!/^[\w-]+(\.[\w-]+)+/.test(url)) return null;
    url = 'https://' + url.replace(/^\/+/, '');
  }
  if (!text) {
    try {
      text = new URL(url).hostname;
    } catch {
      text = url;
    }
  }
  return `[${text}](${url})`;
}
