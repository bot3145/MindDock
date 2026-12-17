// 笔记的附件层级 —— 命名规则（主进程与界面共用；移动端副本见 mobile/src/core/assets.ts）。
//   笔记 <目录>/<名字>.md 的图片和附件只放在 <目录>/<名字>.assets/ 这一层里，正文写 <名字>.assets/<文件名> 的相对链接。
//   这一层随笔记重命名 / 移动 / 删除一起走；同步拉取的附件也落入宿主笔记的这一层。
//   文件是磁盘上的真实文件，可直接在资源管理器里打开（Typora 的「<文件名>.assets」约定，互相兼容）。
export const ASSETS_SUFFIX = '.assets';

/** 笔记文件名去掉 .md（不含目录） */
export function noteStemOf(noteRelPath: string): string {
  const base = noteRelPath.slice(noteRelPath.lastIndexOf('/') + 1);
  return base.toLowerCase().endsWith('.md') ? base.slice(0, -3) : base;
}

/** 笔记的附件层级目录（vault 相对路径；根目录笔记 → <名字>.assets） */
export function assetsDirOf(noteRelPath: string): string {
  const cut = noteRelPath.lastIndexOf('/');
  const dir = cut < 0 ? '' : noteRelPath.slice(0, cut);
  const name = noteStemOf(noteRelPath) + ASSETS_SUFFIX;
  return dir ? `${dir}/${name}` : name;
}

/** 一段目录名是否是附件层级（<笔记名>.assets） */
export function isAssetsDirName(name: string): boolean {
  return name.length > ASSETS_SUFFIX.length && name.toLowerCase().endsWith(ASSETS_SUFFIX);
}

/** vault 相对路径指向的是否是附件层级目录 */
export function isAssetsDir(relPath: string): boolean {
  return isAssetsDirName(relPath.slice(relPath.lastIndexOf('/') + 1));
}
