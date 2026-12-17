// 链接转换：Vault 明文相对链接 ⇄ Joplin 内部链接（:/id）
// - fs→engine（入库）：相对链接 → :/{id}（可解析时），保证同步出去的是标准 Joplin 条目
// - engine→fs（落盘）：:/{id} → 相对链接（可解析时），保证 Vault 文件 Obsidian 友好
// - 不可解析的链接原样保留，双向幂等
import type { MapRow } from './indexdb';

export interface LinkResolver {
  // 由「相对 note 所在目录的 POSIX 相对路径」解析 vault 内目标
  resolveFromNoteDir(noteRelPath: string, linkTarget: string): MapRow | null;
  // 由条目 id 取 vault 路径（无映射返回 null）
  vaultPathById(id: string): string | null;
}

export function posixDirOf(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i < 0 ? '' : relPath.slice(0, i);
}

export function relPathBetween(fromDir: string, toPath: string): string {
  const fromParts = fromDir ? fromDir.split('/') : [];
  const toParts = toPath.split('/');
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common++;
  }
  const up = fromParts.length - common;
  const downs = toParts.slice(common);
  const parts = [...Array(up).fill('..'), ...downs];
  return parts.length ? parts.join('/') : '.';
}

// 仅编码破坏 md 链接解析的字符（空格/括号/引号/%/#/反斜杠 等），CJK 保持原样，
// 保证 engineToMd(mdToEngine(x)) 与原文逐字节一致（幂等红线）。
// # 会截断成锚点、\ 会被当转义符，故一并编码；非 ASCII 空白（如全角空格）走 UTF-8 编码。
export function encodeLinkPath(p: string): string {
  return p.replace(/[\s()"<>%#\\]/g, (c) => {
    const code = c.charCodeAt(0);
    return code < 128 ? '%' + code.toString(16).toUpperCase().padStart(2, '0') : encodeURIComponent(c);
  });
}

function decodeLinkPath(p: string): string {
  try {
    return p.split('/').map((seg) => decodeURIComponent(seg)).join('/');
  } catch {
    return p;
  }
}

const MD_LINK_RE = /(!?)\[([^\]]*)\]\(([^)]*)\)/g;
const JOPLIN_LINK_RE = /(!?)\[([^\]]*)\]\(:\/([0-9a-fA-F]{32})\)/g;

function normalizeResolve(baseDir: string, target: string): string {
  const parts = (baseDir ? baseDir.split('/') : []);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

// fs → engine：把可解析的相对链接替换为 :/{id}
export function mdToEngine(md: string, noteRelPath: string, resolver: LinkResolver): string {
  return md.replace(MD_LINK_RE, (full, bang: string, _text: string, target: string) => {
    const t = target.trim();
    if (!t) return full;
    let inner = t;
    if (inner.startsWith('<') && inner.endsWith('>')) inner = inner.slice(1, -1);
    // 已是内部链接/外部链接/锚点 → 不动
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(inner) || inner.startsWith(':/') || inner.startsWith('#')) return full;
    // 分离锚点/标题
    const hashIdx = inner.indexOf('#');
    let anchor = '';
    if (hashIdx >= 0) {
      anchor = inner.slice(hashIdx);
      inner = inner.slice(0, hashIdx);
      if (!inner) return full; // 纯页内锚点
    }
    const decoded = decodeLinkPath(inner);
    const row = resolver.resolveFromNoteDir(noteRelPath, decoded);
    if (!row) return full;
    return `${bang}[${_text}](:/${row.id}${anchor})`;
  });
}

// engine → fs：把 :/{id} 替换为相对链接
export function engineToMd(md: string, noteRelPath: string, resolver: LinkResolver): string {
  return md.replace(JOPLIN_LINK_RE, (full, bang: string, text: string, id: string) => {
    const vaultPath = resolver.vaultPathById(id);
    if (!vaultPath) return full;
    const rel = relPathBetween(posixDirOf(noteRelPath), vaultPath);
    return `${bang}[${text}](${encodeLinkPath(rel)})`;
  });
}
