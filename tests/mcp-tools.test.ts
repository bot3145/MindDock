// MCP 工具层单测：真实临时目录 + 内存引擎（与 vault.test.ts 同一套前置），走 VaultService 的 UI 写路径。
// 重点是边界：路径守卫、私密笔记本（加密内容）不开放、只读模式拒写、删除须确认。
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { VaultService } from '../electron/vault/vault';
import { MemoryEngine } from './vault/memory-engine';
import { assertVaultRelPath, callMcpTool, MCP_TOOLS, McpToolError, MCP_MAX_READ_CHARS, type McpToolContext } from '../electron/services/mcpTools';

let tmp: string;
let svc: VaultService;
let readOnly = false;

beforeEach(async () => {
  const base = path.join(process.cwd(), '.tmp-tests');
  fs.mkdirSync(base, { recursive: true });
  tmp = fs.mkdtempSync(path.join(base, 'mdk-mcp-'));
  readOnly = false;
  svc = new VaultService(new MemoryEngine(), {}, { watch: false });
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
const ctx = (): McpToolContext => ({ vault: svc, readOnly });
const call = (name: string, args: Record<string, unknown> = {}) => callMcpTool(ctx(), name, args);
const denied = (p: Promise<unknown>): Promise<void> => expect(p).rejects.toBeInstanceOf(McpToolError);

describe('MCP 工具：浏览 / 读取', () => {
  it('list_notes：笔记本与笔记分列，私密笔记本与附件层级不出现，其它文件计为附件', async () => {
    wf('工作/a.md', '# a');
    wf('工作/b.md', '# b');
    wf('工作/游记.md', '# 游记');
    wf('工作/游记.assets/pic.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    wf('工作/data.pdf', '%PDF-1.4');
    wf('私密/x.md', '# 秘密');
    await svc.reconcileNow();
    svc.index.kvSet('private_folders', JSON.stringify(['私密']));
    const root = (await call('list_notes', {})) as { folders: { name: string; path: string }[]; notes: unknown[]; attachments: number };
    expect(root.folders).toEqual([{ name: '工作', path: '工作' }]);
    expect(root.notes).toEqual([]);
    expect(root.attachments).toBe(0);
    const sub = (await call('list_notes', { path: '工作' })) as { folders: unknown[]; notes: { name: string; path: string }[]; attachments: number };
    expect([...sub.notes.map((n) => n.name)].sort()).toEqual(['a', 'b', '游记']);
    expect(sub.folders).toEqual([]); // 游记.assets 是附件层级，不列为笔记本
    expect(sub.attachments).toBe(1);
    // 反斜杠按 / 处理
    expect(((await call('list_notes', { path: '工作\\' })) as { notes: unknown[] }).notes.length).toBe(3);
  });

  it('read_note：返回标题与全文；超长截断并标记；不存在 / 非 md 报错', async () => {
    wf('笔记/长.md', '# 标题\n\n' + 'x'.repeat(MCP_MAX_READ_CHARS + 10));
    const r = (await call('read_note', { path: '笔记/长.md' })) as { title: string; content: string; truncated: boolean; chars: number };
    expect(r.title).toBe('长');
    expect(r.truncated).toBe(true);
    expect(r.content.length).toBe(MCP_MAX_READ_CHARS);
    expect(r.chars).toBeGreaterThan(MCP_MAX_READ_CHARS);
    await denied(call('read_note', { path: '笔记/没有.md' }));
    wf('笔记/a.txt', '纯文本');
    await expect(call('read_note', { path: '笔记/a.txt' })).rejects.toThrow(/只支持 \.md/);
  });

  it('search_notes：按标题与正文命中，私密笔记本的结果被剔除，limit 生效', async () => {
    wf('项目/需求.md', '# 需求\n\nkeyword ALPHA');
    wf('项目/设计.md', '# 设计\n\nkeyword BETA');
    wf('项目/杂项.md', '# 杂项\n\n无关内容');
    wf('私密/隐秘.md', '# 隐秘\n\nkeyword GAMMA');
    await svc.reconcileNow();
    svc.index.kvSet('private_folders', JSON.stringify(['私密']));
    const r = (await call('search_notes', { query: 'keyword' })) as { hits: { path: string; title: string; snippet: string }[] };
    expect(r.hits.map((h) => h.path).sort()).toEqual(['项目/设计.md', '项目/需求.md']);
    expect(r.hits[0]!.title).not.toMatch(/\.md$/);
    const one = (await call('search_notes', { query: 'keyword', limit: 1 })) as { hits: unknown[] };
    expect(one.hits.length).toBe(1);
  });
});

describe('MCP 工具：写入', () => {
  it('write_note：新建与覆盖都落盘并对账进引擎（索引里有这篇笔记）', async () => {
    const a = (await call('write_note', { path: '工作/计划.md', content: '# 计划\n\n第一版' })) as { created: boolean; path: string };
    expect(a).toEqual({ ok: true, created: true, path: '工作/计划.md', chars: expect.any(Number) });
    expect(rf('工作/计划.md')).toBe('# 计划\n\n第一版');
    expect(svc.index.getMapByPath('工作/计划.md')?.kind).toBe('note');
    const b = (await call('write_note', { path: '工作/计划.md', content: '# 计划\n\n第二版' })) as { created: boolean };
    expect(b.created).toBe(false);
    expect(rf('工作/计划.md')).toContain('第二版');
  });

  it('append_note：已有笔记末尾追加，不存在的笔记新建', async () => {
    wf('日志.md', '第一行');
    await call('append_note', { path: '日志.md', text: '第二行' });
    expect(rf('日志.md')).toBe('第一行\n第二行\n');
    const r = (await call('append_note', { path: '新/日志2.md', text: '内容' })) as { created: boolean };
    expect(r.created).toBe(true);
    expect(rf('新/日志2.md')).toBe('内容\n');
  });

  it('create_note：按标题新建，重名自动加 -2，不覆盖已有笔记', async () => {
    wf('工作/笔记.md', '原有');
    const a = (await call('create_note', { parent: '工作', title: '笔记', content: '新内容' })) as { path: string };
    expect(a.path).toBe('工作/笔记-2.md');
    expect(rf('工作/笔记.md')).toBe('原有');
    expect(rf('工作/笔记-2.md')).toBe('新内容');
    const b = (await call('create_note', { title: '根目录新篇' })) as { path: string };
    expect(b.path).toBe('根目录新篇.md');
  });

  it('rename / move / folder / delete 走 UI 写路径', async () => {
    wf('甲/a.md', 'A');
    const rn = (await call('rename_note', { path: '甲/a.md', title: 'b' })) as { path: string };
    expect(rn.path).toBe('甲/b.md');
    expect(fs.existsSync(path.join(tmp, '甲', 'b.md'))).toBe(true);
    await call('create_folder', { parent: '', title: '乙' });
    const mv = (await call('move_entry', { path: '甲/b.md', newParent: '乙' })) as { path: string };
    expect(mv.path).toBe('乙/b.md');
    expect(rf('乙/b.md')).toBe('A');
    // 移到笔记库根目录：当前版本不支持（对账会把笔记按引擎里的旧路径放回去），必须给出可读原因
    await expect(call('move_entry', { path: '乙/b.md', newParent: '' })).rejects.toThrow(/不支持直接移到笔记库根目录/);
    await expect(call('move_entry', { path: '乙/b.md', newParent: '没有这个笔记本' })).rejects.toThrow(/目标笔记本不存在/);
    expect(fs.existsSync(path.join(tmp, '乙', 'b.md'))).toBe(true);
    const rf2 = (await call('rename_folder', { path: '乙', title: '丙' })) as { path: string };
    expect(rf2.path).toBe('丙');
    await call('delete_note', { path: '丙/b.md' });
    expect(fs.existsSync(path.join(tmp, '丙', 'b.md'))).toBe(false);
  });

  it('delete_folder：必须 confirm=true；里面有私密笔记本的笔记本不能经 MCP 删', async () => {
    wf('甲/a.md', 'A');
    await expect(call('delete_folder', { path: '甲' })).rejects.toThrow(/confirm=true/);
    await expect(call('delete_folder', { path: '甲', confirm: false })).rejects.toThrow(/confirm=true/);
    expect(fs.existsSync(path.join(tmp, '甲', 'a.md'))).toBe(true);
    wf('乙/私密/s.md', 'S');
    svc.index.kvSet('private_folders', JSON.stringify(['乙/私密']));
    await expect(call('delete_folder', { path: '乙', confirm: true })).rejects.toThrow(/私密笔记本/);
    expect(fs.existsSync(path.join(tmp, '乙', '私密', 's.md'))).toBe(true);
    await call('delete_folder', { path: '甲', confirm: true });
    expect(fs.existsSync(path.join(tmp, '甲'))).toBe(false);
  });

  it('只读模式：写入类工具一律拒绝，读取 / 搜索 / 待办清单照常', async () => {
    wf('甲/a.md', '# A\n\n- [ ] TODO-ONE 待办一\n');
    await svc.reconcileNow();
    readOnly = true;
    const writes: [string, Record<string, unknown>][] = [
      ['write_note', { path: '甲/a.md', content: 'x' }],
      ['append_note', { path: '甲/a.md', text: 'x' }],
      ['create_note', { title: 'x' }],
      ['delete_note', { path: '甲/a.md' }],
      ['rename_note', { path: '甲/a.md', title: 'x' }],
      ['move_entry', { path: '甲/a.md', newParent: '' }],
      ['create_folder', { title: 'x' }],
      ['rename_folder', { path: '甲', title: 'x' }],
      ['delete_folder', { path: '甲', confirm: true }],
      ['todo_add', { text: 'x' }],
      ['todo_toggle', { path: '甲/a.md', line: 2 }],
    ];
    for (const [name, args] of writes) {
      await expect(call(name, args), `${name} 应被只读模式拒绝`).rejects.toThrow(/只读/);
    }
    expect(rf('甲/a.md')).toBe('# A\n\n- [ ] TODO-ONE 待办一\n');
    expect(((await call('read_note', { path: '甲/a.md' })) as { content: string }).content).toContain('待办一');
    expect(((await call('todo_list', {})) as { todos: unknown[] }).todos.length).toBe(1);
    expect(((await call('search_notes', { query: 'TODO-ONE' })) as { hits: unknown[] }).hits.length).toBe(1);
    expect(((await call('vault_status', {})) as { readOnly: boolean }).readOnly).toBe(true);
  });
});

describe('MCP 边界：路径守卫与私密笔记本', () => {
  it('assertVaultRelPath：拒绝绝对路径 / .. / 空段 / 控制字符，反斜杠规范化', () => {
    expect(assertVaultRelPath('工作/需求.md')).toBe('工作/需求.md');
    expect(assertVaultRelPath(' 工作\\需求.md ')).toBe('工作/需求.md');
    expect(assertVaultRelPath('')).toBe('');
    for (const bad of ['/etc/passwd', 'C:\\Windows\\x.md', '../x.md', 'a/../b.md', 'a//b.md', './a.md', 'a/./b.md', 'a\0b', 42, null, undefined]) {
      expect(() => assertVaultRelPath(bad), String(bad)).toThrow(McpToolError);
    }
  });

  it('私密笔记本（加密内容）：读 / 写 / 列目录 / 移动 / 待办切换一律拒绝，列表与待办结果里不出现', async () => {
    wf('私密/账号.md', '# 账号\n\n- [ ] 私密待办\n');
    await svc.reconcileNow();
    svc.index.kvSet('private_folders', JSON.stringify(['私密']));
    await expect(call('read_note', { path: '私密/账号.md' })).rejects.toThrow(/私密笔记本/);
    await denied(call('write_note', { path: '私密/账号.md', content: 'x' }));
    await denied(call('list_notes', { path: '私密' }));
    await denied(call('move_entry', { path: '私密/账号.md', newParent: '' }));
    await denied(call('move_entry', { path: 'a.md', newParent: '私密' }));
    await denied(call('create_note', { parent: '私密', title: 'x' }));
    await denied(call('todo_toggle', { path: '私密/账号.md', line: 2 }));
    expect(((await call('list_notes', {})) as { folders: unknown[] }).folders).toEqual([]);
    expect(((await call('todo_list', {})) as { todos: unknown[] }).todos).toEqual([]);
  });

  it('笔记库未初始化：给出明确原因', async () => {
    const r = await callMcpTool({ vault: null, readOnly: false }, 'vault_status', {});
    expect(r.initialized).toBe(false);
    await expect(callMcpTool({ vault: null, readOnly: false }, 'list_notes', {})).rejects.toThrow(/尚未初始化/);
  });
});

describe('MCP 工具：待办', () => {
  it('todo_add → todo_list → todo_toggle', async () => {
    const a = (await call('todo_add', { text: '写周报', due: '2026-12-20' })) as { path: string; line: number };
    expect(a.path).toBe('待办.md');
    expect(rf('待办.md')).toBe('- [ ] 写周报 @2026-12-20\n');
    await call('todo_add', { text: '复盘' });
    const list = (await call('todo_list', {})) as { todos: { path: string; line: number; text: string; done: boolean; due: string | null }[] };
    expect(list.todos.map((t) => [t.text, t.done, t.due])).toEqual([
      ['写周报', false, '2026-12-20'],
      ['复盘', false, null],
    ]);
    await call('todo_toggle', { path: '待办.md', line: 0 });
    const after = (await call('todo_list', { includeDone: true })) as { todos: { done: boolean }[] };
    expect(after.todos.map((t) => t.done)).toEqual([true, false]);
    expect(((await call('todo_list', {})) as { todos: unknown[] }).todos.length).toBe(1);
    await expect(call('todo_toggle', { path: '待办.md', line: 0 }), '已完成的那行应能切回未完成').resolves.toBeTruthy();
    await expect(call('todo_toggle', { path: '待办.md', line: 99 })).rejects.toThrow(/不是待办/);
    await expect(call('todo_add', { text: 'x', due: '12/20' })).rejects.toThrow(/YYYY-MM-DD/);
    await expect(call('todo_add', { text: '' })).rejects.toThrow(/不能为空/);
  });
});

describe('MCP 工具清单', () => {
  it('工具名唯一且都有 schema；参数缺失 / 未知工具给出可读错误', async () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of MCP_TOOLS) expect(t.inputSchema.type).toBe('object');
    await expect(call('read_note', {})).rejects.toThrow(/参数 path/);
    await expect(call('write_note', { path: 'a.md' })).rejects.toThrow(/参数 content/);
    await expect(call('no_such_tool', {})).rejects.toThrow(/未知工具/);
  });
});
