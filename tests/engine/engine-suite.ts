// M2 引擎集成测试（esbuild+node 直跑通道）
// 为什么不用 vitest：vitest worker 中 @joplin/lib 同步流程会原生崩溃（转换器环境差异），
// 独立 bundle 环境与 Electron main 一致（同为 CJS require 链），结果可信。
// 覆盖：引擎初始化 / Vault→引擎入库 / 同步往返（filesystem 目标，标准 Joplin 协议产物）/ 删库重建 / E2EE 边界
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';
import { engine, SYNC_TARGET_FILESYSTEM, SYNC_TARGET_JOPLIN_SERVER } from '../../electron/engine/engine';
import * as SettingNS from '@joplin/lib/models/Setting';
import { d } from '../../electron/engine/interop';
const Setting = d<SettingNS.Setting>(SettingNS);
import { EngineVaultPort } from '../../electron/engine/vaultPort';
import { VaultService } from '../../electron/vault/vault';
import { sha256Hex } from '../../electron/vault/cas';

let tmp: string;
let vaultDir: string;
let profileDir: string;
let svc: VaultService;

async function freshSetup(): Promise<void> {
  const base = path.join(process.cwd(), '.tmp-tests');
  fs.mkdirSync(base, { recursive: true });
  tmp = fs.mkdtempSync(path.join(base, 'mdk-eng-'));
  vaultDir = path.join(tmp, 'vault');
  profileDir = path.join(tmp, 'profile');
  fs.mkdirSync(vaultDir, { recursive: true });
  await engine.resetDatabase();
  await engine.initialize(profileDir);
  svc = new VaultService(new EngineVaultPort(), {}, { watch: false });
  await svc.initialize(vaultDir, path.join(vaultDir, '.minddock-tmp', 'index'));
}

function wf(rel: string, content: string | Buffer): void {
  const abs = path.join(vaultDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

async function testFullChain(): Promise<void> {
  await freshSetup();
  assert.ok(engine.isInitialized);
  assert.ok(fs.existsSync(engine.databasePath));
  wf('工作/需求.md', '# 需求\n正文内容');
  wf('工作/图.png', Buffer.from([1, 2, 3, 4]));
  const r = await svc.reconcileNow();
  assert.strictEqual(r.conflicts, 0);
  const tree = await engine.folderTree();
  assert.ok(tree.folders.some((f) => f.title === '工作'), 'folder created');
  const notes = await engine.notesInFolder(null);
  assert.ok(notes.some((n) => n.title === '需求'), 'note created');
  const snap = await new EngineVaultPort().snapshot();
  assert.ok(snap.notes.some((n) => n.title === '需求'));
  assert.strictEqual(snap.resources.length, 1);
  const noteId = svc.index.getMapByPath('工作/需求.md')!.id;
  assert.strictEqual(await engine.noteBody(noteId), '# 需求\n正文内容');
  console.log('  [ok] 引擎初始化 + Vault→引擎全链路入库');
}

async function testSyncRoundtrip(): Promise<void> {
  await freshSetup();
  wf('项目/计划.md', '计划正文 v1\n\n[附件](./附件.txt)');
  wf('项目/附件.txt', Buffer.from('hello resource'));
  await svc.reconcileNow();
  const syncDir = path.join(tmp, 'sync-target');
  await engine.configureSync(SYNC_TARGET_FILESYSTEM, { 'sync.2.path': syncDir });
  const up = await engine.syncOnce();
  assert.strictEqual(up.error, null);
  const targetFiles = fs.readdirSync(syncDir, { recursive: true }).map(String);
  assert.ok(targetFiles.some((f) => f.endsWith('.md')), 'joplin items on target');
  assert.ok(fs.existsSync(path.join(syncDir, 'info.json')), 'target initialized');

  // 端 B：全新 profile 同步下载
  const profileB = path.join(tmp, 'profile-b');
  await engine.initialize(profileB);
  await engine.configureSync(SYNC_TARGET_FILESYSTEM, { 'sync.2.path': syncDir });
  const down = await engine.syncOnce();
  assert.strictEqual(down.error, null);
  const treeB = await engine.folderTree();
  assert.ok(treeB.folders.some((f) => f.title === '项目'), 'folder synced to B');
  const notesB = await engine.notesInFolder(null);
  assert.ok(notesB.some((n) => n.title === '计划'), 'note synced to B');

  // 资源 blob 异步下载：轮询
  const resMeta = (await new EngineVaultPort().snapshot()).resources;
  assert.strictEqual(resMeta.length, 1);
  let blobOk = false;
  for (let i = 0; i < 100; i++) {
    blobOk = (await engine.resourceAbsPath(resMeta[0].id)) !== null;
    if (blobOk) break;
    await new Promise((r2) => setTimeout(r2, 100));
  }
  assert.ok(blobOk, 'resource blob downloaded');

  // 端 B 落 Vault：与端 A 同构
  const vaultB = new VaultService(new EngineVaultPort(), {}, { watch: false });
  await vaultB.initialize(path.join(tmp, 'vault-b'), path.join(tmp, 'vault-b', '.minddock-tmp', 'index'));
  await vaultB.reconcileNow();
  assert.ok(fs.existsSync(path.join(tmp, 'vault-b', '项目', '计划.md')));
  assert.strictEqual(fs.readFileSync(path.join(tmp, 'vault-b', '项目', '计划.md'), 'utf8'), '计划正文 v1\n\n[附件](附件.txt)');
  assert.ok(fs.existsSync(path.join(tmp, 'vault-b', '项目', '附件.txt')));
  assert.strictEqual(sha256Hex(fs.readFileSync(path.join(tmp, 'vault-b', '项目', '附件.txt'))), sha256Hex(Buffer.from('hello resource')));
  vaultB.shutdown();
  console.log('  [ok] 同步往返：双端经 filesystem 目标互通（标准 Joplin 协议）');
}

async function testTrashExclusion(): Promise<void> {
  await freshSetup();
  wf('临时.md', '内容');
  await svc.reconcileNow();
  const id = svc.index.getMapByPath('临时.md')!.id;
  fs.rmSync(path.join(vaultDir, '临时.md'), { force: true });
  try { fs.unlinkSync(path.join(vaultDir, '临时.md')); } catch { /* 已删 */ }
  await svc.reconcileNow();
  const snap = await new EngineVaultPort().snapshot();
  assert.ok(!snap.notes.some((n) => n.id === id), 'trashed note excluded');
  console.log('  [ok] 回收站条目不出现在 Vault 快照');
}

async function testDatabaseRebuild(): Promise<void> {
  await freshSetup();
  wf('重建/文件.md', '重建内容');
  wf('重建/img.png', Buffer.from([9, 9, 9]));
  await svc.reconcileNow();
  svc.shutdown();
  await engine.resetDatabase();
  assert.ok(!fs.existsSync(engine.databasePath), 'db deleted');
  await engine.initialize(profileDir);
  assert.strictEqual((await engine.folderTree()).folders.length, 0, 'fresh db empty');
  const svc2 = new VaultService(new EngineVaultPort(), {}, { watch: false });
  await svc2.initialize(vaultDir, path.join(vaultDir, '.minddock-tmp', 'index'));
  await svc2.reconcileNow();
  assert.ok((await engine.folderTree()).folders.some((f) => f.title === '重建'), 'folder rebuilt');
  assert.ok((await engine.notesInFolder(null)).some((n) => n.title === '文件'), 'note rebuilt');
  assert.strictEqual((await new EngineVaultPort().snapshot()).resources.length, 1, 'resource rebuilt');
  assert.ok(!fs.existsSync(path.join(vaultDir, '重建', '文件-2.md')), 'no duplicate files');
  svc2.shutdown();
  console.log('  [ok] database.sqlite 删除 → 引擎重建 → Vault 全量回填');
}

async function testE2eeBoundary(): Promise<void> {
  await freshSetup();
  const port = new EngineVaultPort();
  const normalId = await engine.createFolder('普通', null);
  const vaultId = await engine.createFolder('保险库', null);
  // 直接 SQL 层打 encryption_enabled 标记（模拟 E2EE 已启用的保险库）
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(engine.databasePath);
  db.prepare('UPDATE folders SET master_key_id = ? WHERE id = ?').run('test-master-key', vaultId);
  db.close();
  await engine.createNote('保险库里的秘密', vaultId, '机密内容');
  await engine.createNote('普通笔记', normalId, '普通内容');
  const snap = await port.snapshot();
  assert.ok(snap.folders.some((f) => f.title === '普通'));
  assert.ok(!snap.folders.some((f) => f.title === '保险库'), 'vault notebook excluded');
  assert.ok(!snap.notes.some((n) => n.title === '保险库里的秘密'), 'vault note excluded');
  assert.ok(snap.notes.some((n) => n.title === '普通笔记'));
  console.log('  [ok] E2EE 边界：加密笔记本不出现在 Vault 快照（ADR-4）');
}

async function testServerTargetShareCheck(): Promise<void> {
  // 回归（2026-11-26）：同步目标切到 Joplin Server 并登录后（sync.userId 已设），
  // lib 的 needsShareReadOnlyChecks 不再短路，要求 BaseItem.syncShareCache 存在。
  // 壳层引擎若未像 lib BaseApplication 那样初始化该缓存，所有 Note/Folder 保存都会抛
  // "Share state must be provided" → 对账 createFolder/upsertNote 全部失败。
  // 不依赖真实服务器：只需把设置项置为目标=Server + userId 非空即可触发该分支。
  await freshSetup();
  const prevTarget = Setting.value('sync.target');
  const prevUserId = Setting.value('sync.userId');
  try {
    Setting.setValue('sync.target', SYNC_TARGET_JOPLIN_SERVER);
    Setting.setValue('sync.userId', 'regression-user-id');
    wf('服务器目标/新目录/新笔记.md', '# 回归\n正文');
    const r = await svc.reconcileNow();
    assert.strictEqual(r.conflicts, 0);
    const snap = await new EngineVaultPort().snapshot();
    assert.ok(snap.folders.some((f) => f.title === '新目录'), 'folder created under Joplin Server target');
    assert.ok(snap.notes.some((n) => n.title === '新笔记'), 'note created under Joplin Server target');
    // 二次对账幂等（更新已有笔记同样走 save 路径）
    wf('服务器目标/新目录/新笔记.md', '# 回归\n改过的正文');
    const r2 = await svc.reconcileNow();
    assert.strictEqual(r2.conflicts, 0);
    const id = svc.index.getMapByPath('服务器目标/新目录/新笔记.md')!.id;
    assert.strictEqual(await engine.noteBody(id), '# 回归\n改过的正文');
  } finally {
    Setting.setValue('sync.target', prevTarget);
    Setting.setValue('sync.userId', prevUserId);
  }
  console.log('  [ok] Joplin Server 目标下建目录/建笔记/改笔记不触发 Share state 报错');
}

async function main() {
  console.log('M2 引擎集成测试（真实 @joplin/lib，esbuild+node 通道）');
  const cases = process.env.ENGINE_CASES ? process.env.ENGINE_CASES.split(',').map((n) => ({ testFullChain, testSyncRoundtrip, testTrashExclusion, testDatabaseRebuild, testE2eeBoundary, testServerTargetShareCheck } as any)[n]) : [testFullChain, testSyncRoundtrip, testTrashExclusion, testDatabaseRebuild, testE2eeBoundary, testServerTargetShareCheck];
  for (const c of cases) {
    await c();
  }
  console.log(`全部 ${cases.length} 项通过`);
  process.exit(0);
}

main().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});
