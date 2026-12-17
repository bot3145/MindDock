// 跨实现互解验证（esbuild+node 直跑通道，shim 完整 = 引擎同款环境）：
//  ① 桌面 @joplin/lib EncryptionService 生成主密钥、加密条目（StringV1）/文件（FileV1）
//  ② 移动端实现（node:crypto 后端）解密 → 一致；反向亦然
//  ③ lib serializeForSync 信封 ↔ 移动端 parseServerItem/serializeForSyncItem 双向
// 运行：node tests/engine/cross-e2ee.mjs（由本脚本自打包后执行）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const outDir = path.join(appRoot, 'tests', 'engine', '.cross-build');
fs.mkdirSync(outDir, { recursive: true });

const esbuild = (await import('esbuild')).default;

// 侧 A：引擎环境（shim-init-node 完整初始化）+ 移动端实现（node:crypto 后端）——同一 bundle 内互操作
// @joplin/lib 与 engine-suite 一致走 external（运行时 require 编译产物，models/ 下齐全）；
// 移动端 core 的 RN 依赖用 stub 替换（e2ee 加密后端由 setCryptoBackend(node:crypto) 注入）。
const rnStub = path.join(appRoot, 'tests', 'engine', 'rn-stub.js');
fs.writeFileSync(rnStub, 'module.exports = new Proxy({}, { get: () => () => { throw new Error("RN stub"); } });\n');
esbuild.buildSync({
  entryPoints: [path.join(appRoot, 'tests', 'engine', 'cross-e2ee-bundle.ts')],
  bundle: true, platform: 'node', format: 'cjs',
  outfile: path.join(outDir, 'cross.cjs'),
  tsconfig: path.join(appRoot, 'tsconfig.json'),
  external: ['electron', '@joplin/lib'],
  alias: {
    'react-native': rnStub,
    'react-native-quick-crypto': rnStub,
    '@react-native-async-storage/async-storage': rnStub,
  },
  logLevel: 'silent',
});

const r = spawnSync(process.execPath, [path.join(outDir, 'cross.cjs')], { stdio: 'inherit' });
process.exit(r.status ?? 1);
