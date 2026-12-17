// electron-builder afterAllArtifactBuild 钩子：安装包生成后修正完整性标签。
// 详见 scripts/fix-integrity.mjs 的说明。
import { setMediumIntegrity } from './fix-integrity.mjs';

export default async function afterAllArtifactBuild(context) {
  const paths = context?.artifactPaths ?? [];
  for (const p of paths) setMediumIntegrity(p);
}
