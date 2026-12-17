// 类型检查：@joplin/lib 以 .ts 源直发，其内部类型问题（2400+）不属于本仓库修复范围。
// 本脚本过滤 node_modules 行后，仅对本仓库代码报错退出非零（保持自身代码 strict）。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const r = spawnSync('npx', ['tsc', '--noEmit'], { cwd: root, encoding: 'utf8', shell: true });
const out = (r.stdout ?? '') + (r.stderr ?? '');
const realErrors = out.split('\n').filter((l) => l.includes('error TS') && !l.includes('node_modules'));
if (realErrors.length > 0) {
  console.error(realErrors.join('\n'));
  console.error(`\n[typecheck] 本仓库代码存在 ${realErrors.length} 个类型错误`);
  process.exit(1);
}
console.log('[typecheck] 本仓库代码类型检查通过（lib 内部错误已过滤）');
