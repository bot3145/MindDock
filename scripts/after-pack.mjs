// electron-builder afterPack 钩子：打包目录（win-unpacked）生成后修正完整性标签。
// 详见 scripts/fix-integrity.mjs 的说明。
import { setMediumIntegrity } from './fix-integrity.mjs';

export default async function afterPack(context) {
  const dir = context?.appOutDir;
  if (dir) setMediumIntegrity(dir);
}
