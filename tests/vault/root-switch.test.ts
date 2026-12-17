// 换数据路径回归（修「修改数据路径未生效」）：
// 1) 任何 initialize 都落账 vault_root（启动期不再静默回退 AppData）
// 2) 同根重启映射保留（不误清）
// 3) 换根初始化：旧映射作废走重建收编，引擎条目零回收，笔记导出到新根
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { VaultService } from '../../electron/vault/vault';
import { MemoryEngine } from './memory-engine';

let base: string;
let engine: MemoryEngine;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(process.cwd(), '.tmp-tests', 'mdk-root-'));
  engine = new MemoryEngine();
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// initialize 的首轮对账在后台跑：小目录等其结束再显式对账
async function settle(): Promise<void> {
  await sleep(250);
}

describe('Vault 换根/落账（数据路径修复）', () => {
  it('首次初始化落账 vault_root；同根重启映射保留', async () => {
    const rootA = path.join(base, 'va');
    const idx = path.join(base, 'index');
    const a = new VaultService(engine, {}, { watch: false });
    await a.initialize(rootA, idx);
    await settle();
    fs.writeFileSync(path.join(rootA, '笔记.md'), 'v1');
    await a.reconcileNow();
    expect(a.index.kvGet('vault_root')).toBe(rootA);
    const row = a.index.getMapByPath('笔记.md');
    expect(row).not.toBeNull();
    a.shutdown();

    // 同根重启：映射必须保留（不得误清）
    const b = new VaultService(engine, {}, { watch: false });
    await b.initialize(rootA, idx);
    await settle();
    expect(b.index.kvGet('vault_root')).toBe(rootA);
    expect(b.index.getMapByPath('笔记.md')?.id).toBe(row!.id);
    const r = await b.reconcileNow();
    expect(r.ops).toBe(0);
    b.shutdown();
  });

  it('点开头目录默认忽略：不扫描、不导入、引擎条目零产生', async () => {
    const root = path.join(base, 'dot-ignore');
    const idx = path.join(base, 'index-dot');
    fs.mkdirSync(path.join(root, '.sync'), { recursive: true });
    fs.mkdirSync(path.join(root, '.resource'), { recursive: true });
    fs.writeFileSync(path.join(root, '.sync', 'x.dat'), 'sync-blob');
    fs.writeFileSync(path.join(root, '.resource', 'y.bin'), 'res-blob');
    fs.writeFileSync(path.join(root, '正常笔记.md'), '正常内容');
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules');

    const svc = new VaultService(engine, {}, { watch: false });
    await svc.initialize(root, idx);
    await settle();
    await svc.reconcileNow();

    const snap = await engine.snapshot();
    // 只导入正常 md；.sync/.resource 目录与其内容不入引擎（点开头「文件」按现规则仍算资源）
    expect(snap.folders.map((f) => f.title)).toEqual([]);
    expect(snap.notes.map((n) => n.title)).toEqual(['正常笔记']);
    expect(snap.resources.map((r) => r.title)).toEqual(['.gitignore']);
    expect(svc.index.getMapByPath('.sync')).toBeNull();
    expect(svc.index.getMapByPath('.resource/y.bin')).toBeNull();
    expect(svc.index.getMapByPath('正常笔记.md')).not.toBeNull();
    // 磁盘文件原样保留（红线：忽略 ≠ 删除）
    expect(fs.existsSync(path.join(root, '.sync', 'x.dat'))).toBe(true);
    svc.shutdown();
  });

  it('换根初始化：旧映射作废、引擎条目零回收、笔记导出到新根', async () => {
    const rootA = path.join(base, 'vb-a');
    const rootB = path.join(base, 'vb-b');
    const idx = path.join(base, 'index-vb');
    const a = new VaultService(engine, {}, { watch: false });
    await a.initialize(rootA, idx);
    await settle();
    fs.writeFileSync(path.join(rootA, '旧笔记.md'), '旧内容');
    await a.reconcileNow();
    expect(a.index.getMapByPath('旧笔记.md')).not.toBeNull();
    a.shutdown();

    // 引擎侧直接造一条笔记（模拟引擎已有数据、新根为空目录的换路径场景）
    await engine.createNote(null, '引擎笔记', '引擎正文');

    // 换根：同一索引库、新根目录
    const b = new VaultService(engine, {}, { watch: false });
    await b.initialize(rootB, idx);
    await settle();
    expect(b.index.kvGet('vault_root')).toBe(rootB);
    const r = await b.reconcileNow();
    // 引擎条目一个都不能少（旧映射缺失绝不允许触发 trashNote/trashFolder）
    const snap = await engine.snapshot();
    expect(snap.notes.filter((n) => !(n as { trashed?: boolean }).trashed).map((n) => n.title).sort()).toEqual(['引擎笔记', '旧笔记']);
    // 新根下两篇笔记均落盘
    expect(fs.existsSync(path.join(rootB, '引擎笔记.md'))).toBe(true);
    expect(fs.readFileSync(path.join(rootB, '旧笔记.md'), 'utf8')).toBe('旧内容');
    expect(r.conflicts).toBe(0);
    b.shutdown();
  });
});
