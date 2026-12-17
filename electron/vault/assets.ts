// 笔记的附件层级（「文档 → 附件」从属关系）：命名规则见 shared/assets.ts，这里是与链接转换相关的部分。
//   附件层级里的文件在正文中写 <笔记名>.assets/<文件名> 的相对链接；笔记改名后由 rewriteAssetsLinks 把链接改到新层级。
import { encodeLinkPath, posixDirOf, relPathBetween } from './linkconv';
import { assetsDirOf } from '../../shared/assets';

export { ASSETS_SUFFIX, noteStemOf, assetsDirOf, isAssetsDirName, isAssetsDir } from '../../shared/assets';

/** 附件层级里的文件 → 正文里应写的链接（相对笔记所在目录，仅编码会破坏 md 语法的字符） */
export function assetsLinkOf(noteRelPath: string, fileName: string): string {
  return encodeLinkPath(relPathBetween(posixDirOf(noteRelPath), `${assetsDirOf(noteRelPath)}/${fileName}`));
}

const MD_LINK_RE = /(!?)\[([^\]]*)\]\(([^)]*)\)/g;

function decodeLinkPath(p: string): string {
  try {
    return p.split('/').map((s) => decodeURIComponent(s)).join('/');
  } catch {
    return p;
  }
}

/**
 * 笔记改名后，把正文里指向旧附件层级的链接改到新层级（层级目录名随笔记名变化）。
 * 只替换「以旧层级目录名开头的相对链接」（原样或 % 编码写法都认）；其余链接一字不动。
 */
export function rewriteAssetsLinks(body: string, fromAssetsDir: string, toAssetsDir: string): string {
  if (fromAssetsDir === toAssetsDir) return body;
  const from = fromAssetsDir.slice(fromAssetsDir.lastIndexOf('/') + 1) + '/';
  const to = toAssetsDir.slice(toAssetsDir.lastIndexOf('/') + 1) + '/';
  return body.replace(MD_LINK_RE, (full, bang: string, text: string, target: string) => {
    const t = target.trim();
    let inner = t;
    if (inner.startsWith('<') && inner.endsWith('>')) inner = inner.slice(1, -1);
    // 外部链接 / 引擎内部链接 / 纯锚点 → 不动
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(inner) || inner.startsWith(':/') || inner.startsWith('#')) return full;
    const hashIdx = inner.indexOf('#');
    let anchor = '';
    if (hashIdx >= 0) {
      anchor = inner.slice(hashIdx);
      inner = inner.slice(0, hashIdx);
      if (!inner) return full;
    }
    const decoded = decodeLinkPath(inner);
    if (decoded !== from.slice(0, -1) && !decoded.startsWith(from)) return full;
    const rest = decoded.slice(from.length);
    const next = rest ? `${to}${rest}` : to.slice(0, -1);
    return `${bang}[${text}](${encodeLinkPath(next)}${anchor})`;
  });
}
