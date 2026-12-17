// MCP 工具层（v4.5）：让其它 Agent 经 MCP 读写「全部笔记」里的明文笔记与待办。纯逻辑、不依赖 electron —— 可单测。
// 边界：加密内容一律不在 MCP 范围内 ——
//   · 保险库（凭据 .md.enc / 条目 / guard.key）在 数据目录/保险库 下，不在笔记库根内，这里没有通向它的路径；
//   · 私密笔记本（private_folders 标记的笔记本）虽在笔记库里，但属于加密 / 受锁内容：路径守卫一律拒绝，
//     列表 / 搜索 / 待办的结果里也不出现。
// 路径守卫：只接受笔记库内的相对路径（拒绝绝对路径、..、空段），任何工具都先过守卫再落盘。
// 写入一律走 VaultService 的 UI 写路径（先落文件 → 立即对账进引擎），与界面编辑同一条链路：同步、版本历史都照常。
import fs from 'node:fs';
import path from 'node:path';
import type { VaultService } from '../vault/vault';
import { addTodoRow, scanTodoRows, toggleTodoRow } from './todos';

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

export interface McpToolContext {
  vault: VaultService | null;
  /** 只读模式：写入类工具一律拒绝 */
  readOnly: boolean;
}

export type McpToolResult = Record<string, unknown>;

export class McpToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpToolError';
  }
}

/** 单篇笔记经 MCP 返回的正文上限（字符） */
export const MCP_MAX_READ_CHARS = 200_000;
const PATH_MAX = 1024;

// ================== 路径守卫 ==================

/** 把 Agent 传入的路径规范成笔记库内的相对路径（/ 分隔）：空串 = 笔记库根目录；拒绝绝对路径、..、空段、控制字符；
 *  反斜杠按 / 处理（Agent 常按 Windows 习惯传路径） */
export function assertVaultRelPath(input: unknown, name = 'path'): string {
  if (input === undefined || input === null) throw new McpToolError(`参数 ${name} 缺失`);
  if (typeof input !== 'string') throw new McpToolError(`参数 ${name} 必须是字符串`);
  const raw = input.trim();
  if (!raw) return '';
  if (raw.length > PATH_MAX || /[\u0000-\u001f]/.test(raw)) throw new McpToolError('路径含有非法字符');
  // 末尾的 / 去掉（"工作/" 与 "工作" 同义）
  const rel = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) throw new McpToolError(`只接受笔记库内的相对路径：${raw}`);
  const segs = rel.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) throw new McpToolError(`路径不合法（不允许空段 / . / ..）：${raw}`);
  return segs.join('/');
}

function notePathOf(input: unknown): string {
  const rel = assertVaultRelPath(input);
  if (!rel) throw new McpToolError('参数 path 不能为空（要读 / 写的是一篇 .md 笔记）');
  if (!/\.md$/i.test(rel)) throw new McpToolError(`只支持 .md 笔记：${rel}`);
  return rel;
}

function privateFolders(v: VaultService): string[] {
  try {
    const raw = v.index.kvGet('private_folders');
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string' && !!p) : [];
  } catch {
    return [];
  }
}

function isUnder(rel: string, parent: string): boolean {
  return rel === parent || rel.startsWith(parent + '/');
}

function assertNotPrivate(v: VaultService, rel: string): void {
  for (const p of privateFolders(v)) {
    if (isUnder(rel, p)) throw new McpToolError('私密笔记本（加密内容）不通过 MCP 开放');
  }
}

function withoutPrivate<T>(v: VaultService, items: T[], pathOf: (t: T) => string): T[] {
  const priv = privateFolders(v);
  if (priv.length === 0) return items;
  return items.filter((t) => !priv.some((p) => isUnder(pathOf(t), p)));
}

// ================== 参数小工具 ==================

function needVault(ctx: McpToolContext): VaultService {
  const v = ctx.vault;
  if (!v || !v.root) throw new McpToolError('笔记库尚未初始化（请先在 MindDock 里完成数据目录设置）');
  return v;
}

function assertWritable(ctx: McpToolContext): void {
  if (ctx.readOnly) throw new McpToolError('MCP 处于只读模式：写入被拒绝（可在 MindDock 设置 → MCP 里关闭只读）');
}

function reqString(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== 'string') throw new McpToolError(`参数 ${name} 必须是字符串`);
  return v;
}

function reqNonEmpty(args: Record<string, unknown>, name: string): string {
  const v = reqString(args, name).trim();
  if (!v) throw new McpToolError(`参数 ${name} 不能为空`);
  return v;
}

function optString(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new McpToolError(`参数 ${name} 必须是字符串`);
  return v.trim();
}

function absOf(v: VaultService, rel: string): string {
  return path.join(v.root, ...rel.split('/'));
}

function stemOf(name: string): string {
  return name.replace(/\.md$/i, '');
}

// ================== 工具实现 ==================

async function listNotes(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  const v = needVault(ctx);
  const rel = args.path === undefined ? '' : assertVaultRelPath(args.path);
  assertNotPrivate(v, rel);
  const abs = absOf(v, rel);
  if (!fs.existsSync(abs)) throw new McpToolError(rel ? `目录不存在：${rel}` : '笔记库目录不存在');
  if (!fs.statSync(abs).isDirectory()) throw new McpToolError(`不是目录：${rel}（读笔记请用 read_note）`);
  const priv = privateFolders(v);
  const folders: { name: string; path: string }[] = [];
  const notes: { name: string; path: string; size: number; mtime: number }[] = [];
  let attachments = 0;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (v.ignore(childRel, e.isDirectory())) continue;
    if (priv.includes(childRel)) continue; // 私密笔记本：不出现
    if (e.isDirectory()) {
      if (e.name.endsWith('.assets')) continue; // 笔记的附件层级：内部结构，不列为笔记本
      folders.push({ name: e.name, path: childRel });
    } else if (e.name.toLowerCase().endsWith('.md')) {
      const st = fs.statSync(path.join(abs, e.name));
      notes.push({ name: stemOf(e.name), path: childRel, size: st.size, mtime: st.mtimeMs });
    } else {
      attachments++;
    }
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  notes.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  return { ok: true, path: rel, folders, notes, attachments };
}

async function readNote(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  const v = needVault(ctx);
  const rel = notePathOf(args.path);
  assertNotPrivate(v, rel);
  const abs = absOf(v, rel);
  if (!fs.existsSync(abs)) throw new McpToolError(`笔记不存在：${rel}`);
  if (!fs.statSync(abs).isFile()) throw new McpToolError(`不是笔记文件：${rel}`);
  const body = fs.readFileSync(abs, 'utf8');
  return {
    ok: true,
    path: rel,
    title: stemOf(rel.slice(rel.lastIndexOf('/') + 1)),
    content: body.length > MCP_MAX_READ_CHARS ? body.slice(0, MCP_MAX_READ_CHARS) : body,
    chars: body.length,
    truncated: body.length > MCP_MAX_READ_CHARS,
  };
}

async function writeNote(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const rel = notePathOf(args.path);
  assertNotPrivate(v, rel);
  if (typeof args.content !== 'string') throw new McpToolError('参数 content 必须是字符串（笔记全文，Markdown）');
  const existed = fs.existsSync(absOf(v, rel));
  await v.updateNoteBodyUI(rel, args.content);
  return { ok: true, path: rel, created: !existed, chars: args.content.length };
}

async function appendNote(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const rel = notePathOf(args.path);
  assertNotPrivate(v, rel);
  const text = reqString(args, 'text');
  if (!text.trim()) throw new McpToolError('参数 text 不能为空');
  const abs = absOf(v, rel);
  const existed = fs.existsSync(abs);
  const old = existed ? fs.readFileSync(abs, 'utf8') : '';
  const next = existed ? `${old.replace(/\n*$/, '\n')}${text}\n` : `${text}\n`;
  await v.updateNoteBodyUI(rel, next);
  return { ok: true, path: rel, created: !existed, chars: next.length };
}

async function createNote(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const parent = args.parent === undefined ? '' : assertVaultRelPath(args.parent);
  assertNotPrivate(v, parent);
  const title = reqNonEmpty(args, 'title');
  if (typeof args.content !== 'undefined' && typeof args.content !== 'string') throw new McpToolError('参数 content 必须是字符串');
  const r = await v.createNoteUI(parent, title, typeof args.content === 'string' ? args.content : '');
  return { ok: true, path: r.relPath, title };
}

async function deleteNote(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const rel = notePathOf(args.path);
  assertNotPrivate(v, rel);
  if (!fs.existsSync(absOf(v, rel))) throw new McpToolError(`笔记不存在：${rel}`);
  await v.deleteNoteUI(rel);
  return { ok: true, path: rel };
}

async function renameNote(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const rel = notePathOf(args.path);
  assertNotPrivate(v, rel);
  if (!fs.existsSync(absOf(v, rel))) throw new McpToolError(`笔记不存在：${rel}`);
  const r = await v.renameNoteUI(rel, reqNonEmpty(args, 'title'));
  assertNotPrivate(v, r.relPath);
  return { ok: true, path: r.relPath };
}

async function moveEntry(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const rel = assertVaultRelPath(args.path);
  const newParent = args.newParent === undefined ? '' : assertVaultRelPath(args.newParent);
  assertNotPrivate(v, rel);
  assertNotPrivate(v, newParent);
  if (!fs.existsSync(absOf(v, rel))) throw new McpToolError(`条目不存在：${rel}`);
  // 移到「笔记库根目录」在当前版本不可靠（对账会把笔记按引擎里的旧路径放回去），一律拒绝并要求指定笔记本
  if (!newParent) throw new McpToolError('newParent 必须是已有笔记本的路径（当前版本不支持直接移到笔记库根目录；请先移进某个笔记本）');
  if (!fs.existsSync(absOf(v, newParent)) || !fs.statSync(absOf(v, newParent)).isDirectory()) throw new McpToolError(`目标笔记本不存在：${newParent}`);
  const r = await v.moveEntryUI(rel, newParent);
  if (!fs.existsSync(absOf(v, r))) throw new McpToolError(`移动后目标位置没有文件：${r}（请重试）`);
  return { ok: true, path: r };
}

async function createFolder(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const parent = args.parent === undefined ? '' : assertVaultRelPath(args.parent);
  assertNotPrivate(v, parent);
  const r = await v.createFolderUI(parent, reqNonEmpty(args, 'title'));
  return { ok: true, path: r };
}

async function renameFolder(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const rel = assertVaultRelPath(args.path);
  assertNotPrivate(v, rel);
  if (!fs.existsSync(absOf(v, rel))) throw new McpToolError(`笔记本不存在：${rel}`);
  const r = await v.renameFolderUI(rel, reqNonEmpty(args, 'title'));
  return { ok: true, path: r };
}

async function deleteFolder(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const rel = assertVaultRelPath(args.path);
  assertNotPrivate(v, rel);
  // 笔记本里面有私密笔记本：整本删除会把加密内容一并删掉 —— 不通过 MCP 做
  const inner = privateFolders(v).find((p) => p.startsWith(rel + '/'));
  if (inner) throw new McpToolError(`笔记本里有私密笔记本（${inner}）：不通过 MCP 删除`);
  if (args.confirm !== true) throw new McpToolError('删除笔记本会连同里面的全部笔记一起删除：请传 confirm=true 确认');
  if (!fs.existsSync(absOf(v, rel))) throw new McpToolError(`笔记本不存在：${rel}`);
  await v.deleteFolderUI(rel);
  return { ok: true, path: rel };
}

async function searchNotes(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  const v = needVault(ctx);
  const query = reqNonEmpty(args, 'query');
  const limitRaw = Number(args.limit ?? 20);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.round(limitRaw))) : 20;
  const hits = withoutPrivate(
    v,
    v.index.searchNotes(query, Math.min(limit * 2, 200)),
    (h) => h.relPath,
  ).slice(0, limit);
  return { ok: true, hits: hits.map((h) => ({ path: h.relPath, title: stemOf(h.title), snippet: h.snippet })) };
}

async function todoList(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  const v = needVault(ctx);
  const includeDone = args.includeDone === true;
  const rows = withoutPrivate(v, scanTodoRows(v), (r) => r.relPath).filter((r) => includeDone || !r.done);
  return {
    ok: true,
    todos: rows.map((r) => ({ path: r.relPath, line: r.line, text: r.text, done: r.done, due: r.due })),
  };
}

async function todoToggle(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const rel = notePathOf(args.path);
  assertNotPrivate(v, rel);
  const line = Number(args.line);
  if (!Number.isInteger(line) || line < 0) throw new McpToolError('参数 line 必须是非负整数（笔记正文里该待办所在的行号，从 0 开始）');
  if (!(await toggleTodoRow(v, rel, line))) throw new McpToolError(`第 ${line} 行不是待办（- [ ] / - [x]）`);
  return { ok: true, path: rel, line };
}

async function todoAdd(ctx: McpToolContext, args: Record<string, unknown>): Promise<McpToolResult> {
  assertWritable(ctx);
  const v = needVault(ctx);
  const text = reqNonEmpty(args, 'text');
  const due = optString(args, 'due');
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw new McpToolError('参数 due 须为 YYYY-MM-DD');
  const r = await addTodoRow(v, text, due);
  return { ok: true, path: r.relPath, line: r.line };
}

async function vaultStatus(ctx: McpToolContext): Promise<McpToolResult> {
  const v = ctx.vault;
  const s = v ? v.status() : { initialized: false, root: '', noteCount: 0, folderCount: 0, resourceCount: 0 };
  return { ok: true, ...s, readOnly: ctx.readOnly };
}

// ================== 工具清单 ==================

const PATH_PROP = { type: 'string', description: '笔记库内的相对路径，/ 分隔，不含开头的 /（如 "工作/需求.md"；笔记本 = 文件夹）' };

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'list_notes',
    description: '列出某个目录（笔记本）下的子笔记本与笔记。path 省略或传空字符串 = 笔记库根目录。私密笔记本（加密内容）不会出现。',
    inputSchema: { type: 'object', properties: { path: PATH_PROP } },
  },
  {
    name: 'read_note',
    description: '读取一篇笔记的 Markdown 全文（明文）。超长正文会被截断并标记 truncated。',
    inputSchema: { type: 'object', properties: { path: PATH_PROP }, required: ['path'] },
  },
  {
    name: 'write_note',
    description: '新建或整篇覆盖一篇笔记（Markdown 全文）。覆盖前请先 read_note 确认内容。',
    inputSchema: {
      type: 'object',
      properties: { path: PATH_PROP, content: { type: 'string', description: '笔记全文（Markdown）' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'append_note',
    description: '在一篇笔记末尾追加一段文字（笔记不存在则新建）。',
    inputSchema: {
      type: 'object',
      properties: { path: PATH_PROP, text: { type: 'string', description: '要追加的内容' } },
      required: ['path', 'text'],
    },
  },
  {
    name: 'create_note',
    description: '按标题新建笔记（自动放到 parent 目录；重名时自动改名加 -2，不会覆盖）。返回实际路径。',
    inputSchema: {
      type: 'object',
      properties: { parent: PATH_PROP, title: { type: 'string' }, content: { type: 'string' } },
      required: ['title'],
    },
  },
  {
    name: 'delete_note',
    description: '删除一篇笔记（连同它的附件层级）。不可恢复，请先确认。',
    inputSchema: { type: 'object', properties: { path: PATH_PROP }, required: ['path'] },
  },
  {
    name: 'rename_note',
    description: '笔记改名（同一笔记本内）。',
    inputSchema: { type: 'object', properties: { path: PATH_PROP, title: { type: 'string', description: '新标题（不含 .md）' } }, required: ['path', 'title'] },
  },
  {
    name: 'move_entry',
    description: '把笔记或整个笔记本移动到另一个笔记本（newParent 必须是已有笔记本的路径）。',
    inputSchema: { type: 'object', properties: { path: PATH_PROP, newParent: PATH_PROP }, required: ['path', 'newParent'] },
  },
  {
    name: 'create_folder',
    description: '新建笔记本（= 文件夹）。',
    inputSchema: { type: 'object', properties: { parent: PATH_PROP, title: { type: 'string' } }, required: ['title'] },
  },
  {
    name: 'rename_folder',
    description: '笔记本改名。',
    inputSchema: { type: 'object', properties: { path: PATH_PROP, title: { type: 'string' } }, required: ['path', 'title'] },
  },
  {
    name: 'delete_folder',
    description: '删除整个笔记本及其中的全部笔记。必须传 confirm=true。',
    inputSchema: { type: 'object', properties: { path: PATH_PROP, confirm: { type: 'boolean' } }, required: ['path', 'confirm'] },
  },
  {
    name: 'search_notes',
    description: '全文搜索笔记（标题 + 正文），返回路径、标题与命中片段。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number', description: '最多返回条数（1–100，默认 20）' } },
      required: ['query'],
    },
  },
  {
    name: 'todo_list',
    description: '列出笔记里的 checkbox 待办（默认只列未完成；includeDone=true 含已完成）。',
    inputSchema: { type: 'object', properties: { includeDone: { type: 'boolean' } } },
  },
  {
    name: 'todo_toggle',
    description: '切换一条待办的完成 / 未完成状态（按笔记路径与行号定位）。',
    inputSchema: { type: 'object', properties: { path: PATH_PROP, line: { type: 'number', description: '待办所在行号（从 0 开始）' } }, required: ['path', 'line'] },
  },
  {
    name: 'todo_add',
    description: '新增一条待办（写进 待办.md，没有就新建）。',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, due: { type: 'string', description: '截止日期 YYYY-MM-DD（可选）' } }, required: ['text'] },
  },
  {
    name: 'vault_status',
    description: '笔记库概况：是否初始化、根目录、笔记 / 笔记本 / 附件数量、MCP 是否只读。',
    inputSchema: { type: 'object', properties: {} },
  },
];

/** 执行一个工具：成功返回结果对象（同时作为 structuredContent 与文本内容）；失败抛 McpToolError（→ isError） */
export async function callMcpTool(ctx: McpToolContext, name: string, args: Record<string, unknown>): Promise<McpToolResult> {
  switch (name) {
    case 'list_notes':
      return listNotes(ctx, args);
    case 'read_note':
      return readNote(ctx, args);
    case 'write_note':
      return writeNote(ctx, args);
    case 'append_note':
      return appendNote(ctx, args);
    case 'create_note':
      return createNote(ctx, args);
    case 'delete_note':
      return deleteNote(ctx, args);
    case 'rename_note':
      return renameNote(ctx, args);
    case 'move_entry':
      return moveEntry(ctx, args);
    case 'create_folder':
      return createFolder(ctx, args);
    case 'rename_folder':
      return renameFolder(ctx, args);
    case 'delete_folder':
      return deleteFolder(ctx, args);
    case 'search_notes':
      return searchNotes(ctx, args);
    case 'todo_list':
      return todoList(ctx, args);
    case 'todo_toggle':
      return todoToggle(ctx, args);
    case 'todo_add':
      return todoAdd(ctx, args);
    case 'vault_status':
      return vaultStatus(ctx);
    default:
      throw new McpToolError(`未知工具: ${name}`);
  }
}
