// 稳定复现验证：同一测试连跑 3 次，全部通过才算验收（CLAUDE.md 三、3）
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let pass = 0;
for (let i = 1; i <= 3; i++) {
  console.log(`\n===== 第 ${i}/3 次运行 =====`);
  const r = spawnSync('npx', ['vitest', 'run'], { cwd: root, stdio: 'inherit', shell: true });
  if (r.status === 0) pass++;
  else {
    console.error(`第 ${i} 次运行失败`);
    process.exit(1);
  }
}
console.log(`\n[x3] ${pass}/3 次全部通过 —— 稳定复现验收通过`);
