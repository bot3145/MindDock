// M1 Vault 映射层单测（验收标准：AGENTS.md §6 M1 + CLAUDE.md 稳定复现 ×3）
// 使用内存引擎（EnginePort 实现）+ 真实临时目录 + 真实 SQLite 索引库。
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { VaultService, type EnginePort } from '../../electron/vault/vault';
import type { EngineSnapshot } from '../../electron/vault/mapper';
import { sha256Hex } from '../../electron/vault/cas';
import { MemoryEngine } from './memory-engine';

let tmp: string;
let engine: MemoryEngine;
let svc: VaultService;

beforeEach(async () => {
  const base = path.join(process.cwd(), '.tmp-tests');
  fs.mkdirSync(base, { recursive: true });
  tmp = fs.mkdtempSync(path.join(base, 'mdk-vault-'));
  engine = new MemoryEngine();
  svc = new VaultService(engine, {}, { watch: false });
  await svc.initialize(tmp, path.join(tmp, '.minddock-tmp', 'index'));
});

function wf(rel: string, content: string | Buffer): void {
  const abs = path.join(tmp, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
function rf(rel: string): string {
  return fs.readFileSync(path.join(tmp, ...rel.split('/')), 'utf8');
}
function exists(rel: string): boolean {
  return fs.existsSync(path.join(tmp, ...rel.split('/')));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
// Windows delete-pending：删除/改名后等待 fs 状态稳定再断言
async function rmSettled(rel: string): Promise<void> {
  try { fs.unlinkSync(path.join(tmp, ...rel.split('/'))); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  for (let i = 0; i < 100; i++) {
    if (!exists(rel)) return;
    await sleep(20);
  }
  throw new Error('rm not settled: ' + rel);
}
async function renameSettled(a: string, b: string): Promise<void> {
  fs.renameSync(path.join(tmp, ...a.split('/')), path.join(tmp, ...b.split('/')));
  for (let i = 0; i < 100; i++) {
    if (exists(b) && !exists(a)) return;
    await sleep(20);
  }
  throw new Error('rename not settled: ' + a + ' -> ' + b);
}


describe('M1 Vault 映射层', () => {
  it('拖入外部文件 / 文件夹到笔记本目录：目标已有同名条目时不覆盖，自动改成 -2 / -3，并返回落地的相对路径', async () => {
    const srcDir = fs.mkdtempSync(path.join(tmp, '.import-src-'));
    fs.writeFileSync(path.join(srcDir, '笔记.md'), '新内容');
    fs.mkdirSync(path.join(srcDir, '资料'));
    fs.writeFileSync(path.join(srcDir, '资料', 'a.txt'), 'A');
    wf('工作/笔记.md', '原有内容'); // 目标里已有同名笔记：不能被拖进来的文件冲掉
    const imported = await svc.importExternalUI([path.join(srcDir, '笔记.md'), path.join(srcDir, '资料')], '工作');
    expect(imported).toEqual(['工作/笔记-2.md', '工作/资料']);
    expect(rf('工作/笔记.md')).toBe('原有内容');
    expect(rf('工作/笔记-2.md')).toBe('新内容');
    expect(rf('工作/资料/a.txt')).toBe('A');
  });
  it('首轮导入：fs → 引擎建条目 + 映射完整', async () => {
    wf('项目/work.md', '# work\n内容A');
    wf('项目/子组/plan.md', '计划正文');
    wf('项目/data.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const r = await svc.reconcileNow();
    expect(r.ops).toBeGreaterThan(0);
    expect(r.conflicts).toBe(0);
    // 引擎结构
    const snap = await engine.snapshot();
    expect(new Set(snap.folders.map((f: { title: string }) => f.title))).toEqual(new Set(['项目', '子组']));
    expect(new Set(snap.notes.map((n: { title: string }) => n.title))).toEqual(new Set(['plan', 'work']));
    expect(snap.resources.length).toBe(1);
    // 映射可查
    expect(svc.index.getMapByPath('项目/work.md')?.kind).toBe('note');
    expect(svc.index.getMapByPath('项目')?.kind).toBe('folder');
    expect(svc.index.getMapByPath('项目/data.png')?.kind).toBe('resource');
    // 二次对账幂等
    const r2 = await svc.reconcileNow();
    expect(r2.ops).toBe(0);
  });

  it('外部编辑（Obsidian 改文件）→ 引擎同步更新', async () => {
    wf('笔记.md', 'v1');
    await svc.reconcileNow();
    const id = svc.index.getMapByPath('笔记.md')!.id;
    // 外部改
    wf('笔记.md', 'v2 外部编辑');
    await svc.reconcileNow();
    const note = engine.notes.get(id)!;
    expect(note.body).toBe('v2 外部编辑');
    // cas 已更新 → 幂等
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('UI 写入 → 文件更新（先落 Vault 文件铁律）', async () => {
    wf('笔记.md', 'v1');
    await svc.reconcileNow();
    await svc.updateNoteBodyUI('笔记.md', '应用写入的新内容');
    expect(rf('笔记.md')).toBe('应用写入的新内容');
    const id = svc.index.getMapByPath('笔记.md')!.id;
    expect(engine.notes.get(id)!.body).toBe('应用写入的新内容');
  });

  it('外部重命名（同内容）→ 识别 rename，引擎 title 更新、链接保留', async () => {
    wf('旧名.md', '内容正文');
    await svc.reconcileNow();
    const id = svc.index.getMapByPath('旧名.md')!.id;
    await renameSettled('旧名.md', '新名.md');
    await svc.reconcileNow();
    expect(svc.index.getMapByPath('新名.md')?.id).toBe(id);
    expect(svc.index.getMapByPath('旧名.md')).toBeNull();
    expect(engine.notes.get(id)!.title).toBe('新名');
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('外部删除文件 → 引擎条目进回收站', async () => {
    wf('待删.md', '内容');
    await svc.reconcileNow();
    const id = svc.index.getMapByPath('待删.md')!.id;
    await rmSettled('待删.md');
    await svc.reconcileNow();
    expect(engine.notes.get(id)!.trashed).toBe(true);
    expect(svc.index.getMapByPath('待删.md')).toBeNull();
  });

  it('引擎新增（同步到达）→ 写文件，相对链接正确落盘', async () => {
    // 预置目录与附件
    wf('日记/2026.md', '既有笔记');
    wf('日记/img.png', Buffer.from([1, 2, 3]));
    await svc.reconcileNow();
    const resId = svc.index.getMapByPath('日记/img.png')!.id;
    // 模拟同步到达：引擎里新建一条含内部链接的笔记
    const nid = await engine.createNote(svc.index.getMapByPath('日记')!.id, '新到笔记', '引用 ![](:/' + resId + ') 与 [[]]');
    await svc.reconcileNow();
    const body = rf('日记/新到笔记.md');
    expect(body).toContain('img.png');
    expect(body).not.toContain(':/' + resId);
    expect(svc.index.getMapByPath('日记/新到笔记.md')?.id).toBe(nid);
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('引擎改笔记（同步到达）→ 覆写文件', async () => {
    wf('远端.md', '本地旧内容');
    await svc.reconcileNow();
    const id = svc.index.getMapByPath('远端.md')!.id;
    engine.notes.get(id)!.body = '远端新内容';
    await svc.reconcileNow();
    expect(rf('远端.md')).toBe('远端新内容');
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('双向都改 → 冲突副本落 *.conflict.md，本地版本生效不覆盖', async () => {
    wf('冲突.md', '本地修改');
    await svc.reconcileNow();
    const id = svc.index.getMapByPath('冲突.md')!.id;
    // 双向同时改
    wf('冲突.md', '本地修改-又改了');
    engine.notes.get(id)!.body = '远端修改';
    await svc.reconcileNow();
    expect(rf('冲突.md')).toBe('本地修改-又改了');
    expect(exists('冲突.conflict.md')).toBe(true);
    expect(rf('冲突.conflict.md')).toBe('远端修改');
    // 引擎被回写为本地版本，cas 记本地 → 幂等
    expect(engine.notes.get(id)!.body).toBe('本地修改-又改了');
    const r2 = await svc.reconcileNow();
    expect(r2.conflicts).toBe(0);
    // conflict 副本本身成为新笔记
    expect(engine.notes.has(svc.index.getMapByPath('冲突.conflict.md')!.id)).toBe(true);
  });

  it('引擎删除（同步删除）→ 文件被清理；文件有未同步改动则保留为冲突副本', async () => {
    wf('删我.md', '内容');
    wf('脏文件.md', '旧内容');
    await svc.reconcileNow();
    const id1 = svc.index.getMapByPath('删我.md')!.id;
    const id2 = svc.index.getMapByPath('脏文件.md')!.id;
    // 引擎侧删除
    engine.notes.get(id1)!.trashed = true;
    engine.notes.get(id2)!.trashed = true;
    // 脏文件同时被外部改过（有未同步改动）
    wf('脏文件.md', '外部改过');
    await svc.reconcileNow();
    expect(exists('删我.md')).toBe(false);
    expect(exists('脏文件.md')).toBe(false);
    expect(exists('脏文件.conflict.md')).toBe(true);
    expect(rf('脏文件.conflict.md')).toBe('外部改过');
    expect(svc.index.getMapByPath('删我.md')).toBeNull();
  });

  it('目录重命名 → 子树映射级联 + 引擎目录改名', async () => {
    wf('old/dir/note.md', '内容');
    await svc.reconcileNow();
    const folderId = svc.index.getMapByPath('old')!.id;
    await renameSettled('old', 'new');
    await svc.reconcileNow();
    expect(svc.index.getMapByPath('new')?.id).toBe(folderId);
    expect(svc.index.getMapByPath('new/dir/note.md')).not.toBeNull();
    expect(svc.index.getMapByPath('old/dir/note.md')).toBeNull();
    expect(engine.folders.get(folderId)!.title).toBe('new');
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('database.sqlite 删除 → 从 Vault 全量重建（引擎条目按 stem+hash 收编）', async () => {
    wf('重建/a.md', '内容甲');
    wf('重建/b.md', '内容乙');
    await svc.reconcileNow();
    const snap1 = await engine.snapshot();
    expect(snap1.notes.length).toBe(2);
    // 模拟引擎库被删重建：清空引擎 + 清空映射
    const oldIds = snap1.notes.map((n) => n.id);
    for (const id of oldIds) engine.notes.delete(id);
    for (const f of [...engine.folders.keys()]) engine.folders.delete(f);
    svc.index.wipe();
    await svc.reconcileNow();
    const snap2 = await engine.snapshot();
    expect(snap2.notes.length).toBe(2);
    expect(new Set(snap2.notes.map((n) => n.title))).toEqual(new Set(['a', 'b']));
    // 文件未被重复复制（不产生 a-2.md）
    expect(exists('重建/a-2.md')).toBe(false);
    expect(exists('重建/a.md')).toBe(true);
    expect(rf('重建/a.md')).toBe('内容甲');
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('杀进程重启（重建服务实例）→ 状态无损、无需重写文件', async () => {
    wf('持久/a.md', '内容');
    await svc.reconcileNow();
    const idBefore = svc.index.getMapByPath('持久/a.md')!.id;
    const filesBefore = fs.readdirSync(tmp);
    svc.shutdown();
    const svc2 = new VaultService(engine, {}, { watch: false });
    await svc2.initialize(tmp, path.join(tmp, '.minddock-tmp', 'index'));
    expect(svc2.index.getMapByPath('持久/a.md')?.id).toBe(idBefore);
    const r = await svc2.reconcileNow();
    expect(r.ops).toBe(0);
    expect(fs.readdirSync(tmp).sort()).toEqual(filesBefore.sort());
    svc2.shutdown();
  });

  it('UI 目录操作：建/改名/删除均经文件层', async () => {
    const rel = await svc.createFolderUI('', '新目录');
    expect(rel).toBe('新目录');
    expect(exists('新目录')).toBe(true);
    expect(svc.index.getMapByPath('新目录')?.kind).toBe('folder');
    const renamed = await svc.renameFolderUI('新目录', '改名目录');
    expect(renamed).toBe('改名目录');
    expect(exists('改名目录')).toBe(true);
    expect(svc.index.getMapByPath('新目录')).toBeNull();
    await svc.deleteFolderUI('改名目录');
    expect(exists('改名目录')).toBe(false);
    expect(svc.index.getMapByPath('改名目录')).toBeNull();
    expect((await engine.snapshot()).folders.length).toBe(0);
  });

  it('笔记链接双向转换：文件相对链接入库转 :/{id}，落盘转回相对路径', async () => {
    wf('docs/指南.md', '指南内容');
    wf('docs/img/logo.png', Buffer.from([9, 9]));
    wf('首页.md', '跳转 [指南](./docs/指南.md) 与 ![](./docs/img/logo.png)');
    await svc.reconcileNow();
    const homeId = svc.index.getMapByPath('首页.md')!.id;
    const noteId = svc.index.getMapByPath('docs/指南.md')!.id;
    const resId = svc.index.getMapByPath('docs/img/logo.png')!.id;
    const engineBody = engine.notes.get(homeId)!.body;
    expect(engineBody).toContain(`:/${noteId}`);
    expect(engineBody).toContain(`:/${resId}`);
    expect(engineBody).not.toContain('./docs');
    // 幂等：引擎体转回 fs 形态后哈希一致
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('非法文件名净化：Windows 保留字符落盘安全，原名可逆', async () => {
    // 模拟引擎侧同步来一个带非法字符的标题
    const id = await engine.createNote(null, 'what: is <this>?', '内容');
    await svc.reconcileNow();
    const row = svc.index.getMapById(id);
    expect(row).not.toBeNull();
    const fsName = row!.relPath.split('/').pop()!;
    expect(fsName).not.toMatch(/[\/:*?"<>|]/);
    expect(exists(row!.relPath)).toBe(true);
    expect(engine.notes.get(id)!.title).toBe('what: is <this>?');
  });
});

describe('笔记的附件层级（<笔记名>.assets）：跟着笔记走', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it('同步到达的附件 → 落进宿主笔记的附件层级，正文链接指向该层级', async () => {
    wf('日记/周一.md', '# 周一');
    await svc.reconcileNow();
    const folderId = svc.index.getMapByPath('日记')!.id;
    const resId = await engine.createResource('照片.png', 'image/png', PNG);
    const noteId = await engine.createNote(folderId, '周二', `日记正文 ![](:/${resId})`);
    await svc.reconcileNow();
    // 层级文件夹是在上一轮对账执行中才创建的（扫描发生在之前）→ 再对一轮把它登记为目录（真实运行由文件监听触发）
    await svc.reconcileNow();
    expect(exists('日记/周二.assets/照片.png')).toBe(true);
    expect(exists('日记/照片.png')).toBe(false);
    expect(exists('日记/周二.assets/照片.png.png')).toBe(false); // 标题自带扩展名时不重复追加
    expect(rf('日记/周二.md')).toContain('](周二.assets/照片.png)');
    expect(rf('日记/周二.md')).not.toContain(':/');
    expect(svc.index.getMapByPath('日记/周二.assets/照片.png')?.id).toBe(resId);
    expect(svc.index.getMapByPath('日记/周二.assets')?.kind).toBe('folder');
    // 层级目录在引擎里的标题 = 完整目录名（其他端据此重建出同名目录）
    expect(engine.folders.get(svc.index.getMapByPath('日记/周二.assets')!.id)!.title).toBe('周二.assets');
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('重命名笔记 → 附件层级跟着改名，正文链接更新，笔记与附件的引擎条目 id 不变', async () => {
    wf('项目/游记.md', '# 游记\n\n![照片](游记.assets/照片.png)\n[合同](游记.assets/合同.pdf)');
    wf('项目/游记.assets/照片.png', PNG);
    wf('项目/游记.assets/合同.pdf', Buffer.from('%PDF-1.4 x'));
    await svc.reconcileNow();
    const noteId = svc.index.getMapByPath('项目/游记.md')!.id;
    const resId = svc.index.getMapByPath('项目/游记.assets/照片.png')!.id;
    const pdfId = svc.index.getMapByPath('项目/游记.assets/合同.pdf')!.id;
    const folderId = svc.index.getMapByPath('项目/游记.assets')!.id;

    const r = await svc.renameNoteUI('项目/游记.md', '旅行记');
    expect(r.relPath).toBe('项目/旅行记.md');
    expect(exists('项目/旅行记.assets/照片.png')).toBe(true);
    expect(exists('项目/旅行记.assets/合同.pdf')).toBe(true);
    expect(exists('项目/游记.assets')).toBe(false);
    expect(rf('项目/旅行记.md')).toBe('# 游记\n\n![照片](旅行记.assets/照片.png)\n[合同](旅行记.assets/合同.pdf)');
    // 同步身份保留：仍是原来的条目（手机上不会出现「删一篇、多一篇」）
    expect(svc.index.getMapByPath('项目/旅行记.md')?.id).toBe(noteId);
    expect(svc.index.getMapByPath('项目/旅行记.assets/照片.png')?.id).toBe(resId);
    expect(svc.index.getMapByPath('项目/旅行记.assets/合同.pdf')?.id).toBe(pdfId);
    expect(svc.index.getMapByPath('项目/旅行记.assets')?.id).toBe(folderId);
    expect(engine.notes.get(noteId)!.title).toBe('旅行记');
    expect(engine.notes.get(noteId)!.body).toContain(`:/${resId}`);
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('其他端改名笔记（同步到达）→ 附件层级跟着改名、正文链接更新、条目 id 不变', async () => {
    wf('项目/游记.md', '![照片](游记.assets/照片.png)');
    wf('项目/游记.assets/照片.png', PNG);
    await svc.reconcileNow();
    const noteId = svc.index.getMapByPath('项目/游记.md')!.id;
    const resId = svc.index.getMapByPath('项目/游记.assets/照片.png')!.id;
    const folderId = svc.index.getMapByPath('项目/游记.assets')!.id;
    engine.notes.get(noteId)!.title = '远方改名';
    await svc.reconcileNow();
    expect(exists('项目/远方改名.md')).toBe(true);
    expect(exists('项目/远方改名.assets/照片.png')).toBe(true);
    expect(exists('项目/游记.assets')).toBe(false);
    expect(rf('项目/远方改名.md')).toBe('![照片](远方改名.assets/照片.png)');
    expect(svc.index.getMapByPath('项目/远方改名.md')?.id).toBe(noteId);
    // 改名后的层级目录在下一轮对账登记（真实运行由文件监听触发）
    await svc.reconcileNow();
    expect(svc.index.getMapByPath('项目/远方改名.assets')?.id).toBe(folderId);
    expect(svc.index.getMapByPath('项目/远方改名.assets/照片.png')?.id).toBe(resId);
    expect(engine.folders.get(folderId)!.title).toBe('远方改名.assets');
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('移动笔记 → 附件层级一起移动，正文链接不变', async () => {
    wf('甲/游记.md', '![照片](游记.assets/照片.png)');
    wf('甲/游记.assets/照片.png', PNG);
    wf('乙/占位.md', 'x');
    await svc.reconcileNow();
    const noteId = svc.index.getMapByPath('甲/游记.md')!.id;
    const resId = svc.index.getMapByPath('甲/游记.assets/照片.png')!.id;
    const r = await svc.moveEntryUI('甲/游记.md', '乙');
    expect(r).toBe('乙/游记.md');
    expect(exists('乙/游记.assets/照片.png')).toBe(true);
    expect(exists('甲/游记.assets')).toBe(false);
    expect(rf('乙/游记.md')).toBe('![照片](游记.assets/照片.png)');
    expect(svc.index.getMapByPath('乙/游记.md')?.id).toBe(noteId);
    expect(svc.index.getMapByPath('乙/游记.assets/照片.png')?.id).toBe(resId);
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('删除笔记 → 附件层级一并删除；没有附件层级的笔记不受影响', async () => {
    wf('带附件.md', '![照片](带附件.assets/照片.png)');
    wf('带附件.assets/照片.png', PNG);
    wf('无附件.md', '纯文字');
    await svc.reconcileNow();
    await svc.deleteNoteUI('无附件.md');
    expect(exists('无附件.md')).toBe(false);
    await svc.deleteNoteUI('带附件.md');
    expect(exists('带附件.md')).toBe(false);
    expect(exists('带附件.assets')).toBe(false);
    expect(svc.index.getMapByPath('带附件.assets/照片.png')).toBeNull();
    expect((await svc.reconcileNow()).ops).toBe(0);
  });

  it('开着文件监听删除目录 → 目录真的消失（Windows 待删除状态不再残留）', async () => {
    // 监听中的目录在 Windows 上会停在「待删除」状态：删除接口成功但目录仍然可见。本用例复现并验证收尾逻辑。
    const watched = new VaultService(engine, {}, { watch: true });
    await watched.initialize(tmp, path.join(tmp, '.minddock-tmp', 'index'));
    wf('被监听/子目录/笔记.md', '内容');
    wf('被监听/子目录/图片.png', PNG);
    wf('留下的.md', '不动');
    await watched.reconcileNow();
    await sleep(400); // 让监听器把新目录纳入监听
    await watched.deleteFolderUI('被监听');
    expect(exists('被监听')).toBe(false);
    expect(exists('留下的.md')).toBe(true);
    expect(watched.index.getMapByPath('被监听')).toBeNull();
    expect((await watched.reconcileNow()).ops).toBe(0);
    // 先停监听并等防抖中的对账落地，再关闭服务（否则会在关闭后触发一次无处安放的对账）
    watched.watcher.stop();
    await sleep(450);
    watched.shutdown();
  });

  it('只有登记信息、没有数据文件的附件（如 Dock 图标、尚未下载的资源）→ 不产生操作，对账收敛', async () => {
    wf('笔记.md', '内容');
    await svc.reconcileNow();
    await engine.createResourceMetaOnly('微信', 'image/png');
    await engine.createResourceMetaOnly('截图', 'image/png');
    // 以前：每轮都把它们当成「新到达的附件」重排（执行不了 → 永不收敛 → 不断触发同步）
    expect((await svc.reconcileNow()).ops).toBe(0);
    expect((await svc.reconcileNow()).ops).toBe(0);
    expect(exists('_attachments')).toBe(false);
    // 数据文件到了（同步下载完成）→ 正常处理：落入兜底目录
    const id = [...engine.resources.keys()].find((k) => engine.resources.get(k)!.title === '截图')!;
    engine.resources.get(id)!.data = PNG;
    await svc.reconcileNow();
    await svc.reconcileNow();
    expect(exists('_attachments/截图.png')).toBe(true);
    expect(svc.index.getMapByPath('_attachments/截图.png')?.id).toBe(id);
    expect((await svc.reconcileNow()).ops).toBe(0);
  });
});
