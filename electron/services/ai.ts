// AI 服务（M9）：BYOK OpenAI 兼容接口 + 工具集（读写笔记/待办/资产/导航）+ 写入撤销
// 安全边界（ADR-4）：保险库（加密笔记本）不出现在工具集与上下文；密钥经 safeStorage 加密后存盘，不进日志
// 撤销：每次写操作前快照原内容，undoId 内存保存（进程生命周期内有效）
import { engine } from '../engine/engine';
import { VaultService } from '../vault/vault';
import { posixDirOf } from '../vault/linkconv';
import { scanTodoRows } from './todos';
import type { AiConfig, AiConfigView, AiMessage, AiToolEvent } from '../../shared/types';

// AI 默认接入 DeepSeek 个人版（OpenAI 兼容）；Key 经 safeStorage 加密存本地 ai.key.enc，代码与仓库不含密钥
const DEFAULT_CONFIG: AiConfig = {
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  temperature: 0.7,
  maxRounds: 8,
  allowWrite: true,
  systemExtra: '',
};

const TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'note_read',
      description: '读取 Vault 内一篇笔记的明文内容（相对路径，不含开头 ./）',
      parameters: { type: 'object', properties: { path: { type: 'string', description: '如 项目/需求.md' } }, required: ['path'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'note_write',
      description: '写入/覆盖一篇笔记内容（先落 Vault 文件，支持撤销）',
      parameters: { type: 'object', properties: { path: { type: 'string' }, body: { type: 'string' } }, required: ['path', 'body'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'note_append',
      description: '向笔记末尾追加内容',
      parameters: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } }, required: ['path', 'text'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'note_search',
      description: '全文搜索 Vault 笔记',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'todo_list',
      description: '列出全部未完成待办（扫描笔记中的 - [ ] 条目）',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'todo_toggle',
      description: '切换某条待办完成状态（按笔记路径与行号定位，支持撤销）',
      parameters: { type: 'object', properties: { path: { type: 'string' }, line: { type: 'number' } }, required: ['path', 'line'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'todo_add',
      description: '在待办笔记（待办.md）末尾追加一条待办',
      parameters: { type: 'object', properties: { text: { type: 'string' }, due: { type: 'string', description: 'YYYY-MM-DD 可选' } }, required: ['text'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'vault_notebook_read',
      description: '读取保险库凭据笔记本（需已解锁；本工具不输出明文密码字段）',
      parameters: { type: 'object', properties: {} },
    },
  },
];

export class AiService {
  private vault: VaultService | null = null;
  private key: string | null = null; // safeStorage 加密后的 base64
  private config: AiConfig = { ...DEFAULT_CONFIG };
  private sessions = new Map<string, { title: string; messages: AiMessage[] }>();
  private undoSnapshots = new Map<string, { relPath: string; body: string }>();
  private abort: AbortController | null = null;
  broadcast: ((channel: string, payload: unknown) => void) | null = null;

  bindVault(vault: VaultService): void {
    this.vault = vault;
  }

  setKey(enc: string | null): void {
    this.key = enc;
  }

  configView(): AiConfigView {
    return {
      config: { ...this.config },
      hasKey: !!this.key,
      keyHint: this.key ? '已配置（safeStorage 加密）' : null,
    };
  }

  setConfig(patch: Record<string, unknown>): void {
    this.config = { ...this.config };
    for (const k of Object.keys(DEFAULT_CONFIG) as (keyof AiConfig)[]) {
      if (patch[k] !== undefined) {
        (this.config as unknown as Record<string, unknown>)[k] = patch[k];
      }
    }
  }

  private keyDecryptor: ((enc: string) => string) | null = null;

  setKeyDecryptor(fn: (enc: string) => string): void {
    this.keyDecryptor = fn;
  }

  private keyFromStorage(): string | null {
    if (!this.key) return null;
    // 没有解密器时绝不能把 safeStorage 密文当 Key 发出去（曾经导致 API 401）
    if (!this.keyDecryptor) return null;
    try {
      const plain = this.keyDecryptor(this.key);
      return plain && plain !== this.key ? plain : null;
    } catch {
      return null;
    }
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
  }
  undo(undoId: string): string {
    const snap = this.undoSnapshots.get(undoId);
    if (!snap) return '撤销失败：快照不存在';
    void this.vault?.updateNoteBodyUI(snap.relPath, snap.body);
    this.undoSnapshots.delete(undoId);
    return `已撤销对 ${snap.relPath} 的修改`;
  }

  private toolEvent(ev: AiToolEvent): void {
    this.broadcast?.('ai:tool', ev);
  }

  /** 执行工具；返回结果文本。保险库内容不进入上下文（ADR-4） */
  private async runTool(name: string, args: Record<string, unknown>): Promise<{ result: string; undoId?: string }> {
    const v = this.vault;
    if (!v) return { result: 'Vault 未初始化' };
    switch (name) {
      case 'note_read': {
        const rel = String(args.path);
        try {
          return { result: v.readNoteBody(rel).slice(0, 8000) };
        } catch {
          return { result: `笔记不存在: ${rel}` };
        }
      }
      case 'note_write': {
        if (!this.config.allowWrite) return { result: '写入被禁用（allowWrite=false）' };
        const rel = String(args.path);
        const body = String(args.body);
        const undoId = 'u' + Date.now() + Math.random().toString(36).slice(2, 6);
        this.undoSnapshots.set(undoId, { relPath: rel, body: v.readNoteBody(rel) });
        await v.updateNoteBodyUI(rel, body);
        return { result: `已写入 ${rel}（undoId=${undoId}）`, undoId };
      }
      case 'note_append': {
        if (!this.config.allowWrite) return { result: '写入被禁用' };
        const rel = String(args.path);
        const undoId = 'u' + Date.now() + Math.random().toString(36).slice(2, 6);
        const old = v.readNoteBody(rel);
        this.undoSnapshots.set(undoId, { relPath: rel, body: old });
        await v.updateNoteBodyUI(rel, old + '\n' + String(args.text));
        return { result: `已追加（undoId=${undoId}）`, undoId };
      }
      case 'note_search': {
        const hits = v.index.searchNotes(String(args.query), 20);
        return { result: hits.map((h) => `${h.relPath}: ${h.snippet}`).join('\n') || '无结果' };
      }
      case 'todo_list': {
        // 扫描全部笔记中的未完成 checkbox（复用导出的扫描函数）；有截止日期的一并给出
        const out = scanTodoRows(v)
          .filter((r) => !r.done)
          .map((r) => `${r.relPath}:${r.line} ${r.text}${r.due ? `（截止 ${r.due}）` : ''}`);
        return { result: out.slice(0, 100).join('\n') || '无未完成待办' };
      }
      case 'todo_toggle': {
        if (!this.config.allowWrite) return { result: '写入被禁用' };
        const rel = String(args.path);
        const line = Number(args.line);
        const body = v.readNoteBody(rel);
        const lines = body.split('\n');
        if (!lines[line]?.match(/^(\s*)- \[ \] /)) return { result: '该行不是未完成待办' };
        const undoId = 'u' + Date.now() + Math.random().toString(36).slice(2, 6);
        this.undoSnapshots.set(undoId, { relPath: rel, body });
        lines[line] = lines[line].replace('- [ ]', '- [x]');
        await v.updateNoteBodyUI(rel, lines.join('\n'));
        return { result: `已完成（undoId=${undoId}）`, undoId };
      }
      case 'todo_add': {
        if (!this.config.allowWrite) return { result: '写入被禁用' };
        const text = String(args.text);
        const due = args.due ? ' @' + String(args.due) : '';
        // 找或建 待办.md
        const existing = v.index.listMap().find((r) => r.kind === 'note' && /(^|\/)待办\.md$/i.test(r.relPath));
        const rel = existing?.relPath ?? '待办.md';
        const undoId = 'u' + Date.now() + Math.random().toString(36).slice(2, 6);
        const old = (() => {
          try {
            return v.readNoteBody(rel);
          } catch {
            return '';
          }
        })();
        this.undoSnapshots.set(undoId, { relPath: rel, body: old });
        await v.updateNoteBodyUI(rel, (old ? old.replace(/\n*$/, '\n') : '') + `- [ ] ${text}${due}\n`);
        return { result: `已添加到 ${rel}（undoId=${undoId}）`, undoId };
      }
      case 'vault_notebook_read': {
        // ADR-4 边界：保险库仅返回「有哪些条目」的元信息，正文（含密码）不进入 AI 上下文
        const notes = await engine.rawVaultNotes();
        return { result: `保险库条目（仅元信息，内容不进入上下文）：\n${notes.map((n) => `- ${n.title}`).join('\n') || '（空）'}` };
      }
      default:
        return { result: `未知工具: ${name}` };
    }
  }

  async send(sessionId: string, text: string): Promise<{ ok: boolean; error?: string; undoIds?: string[] }> {
    if (!this.key) return { ok: false, error: '未配置 API Key（设置 → AI）' };
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { title: text.slice(0, 20), messages: [] };
      this.sessions.set(sessionId, session);
    }
    session.messages.push({ role: 'user', content: text });
    const undoIds: string[] = [];
    this.abort = new AbortController();

    const sysPrompt = [
      '你是 MindDock 知坞（明文笔记工作台）的 AI 助手。',
      '用户数据在明文 Vault 中，可用工具读写笔记与待办。',
      '写操作前先读取原内容；回答使用中文。',
      this.config.systemExtra,
    ].filter(Boolean).join('\n');

    try {
      for (let round = 0; round < this.config.maxRounds; round++) {
        const res = await fetch(this.config.baseUrl.replace(/\/$/, '') + '/chat/completions', {
          method: 'POST',
          signal: this.abort.signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.keyFromStorage()}` },
          body: JSON.stringify({
            model: this.config.model,
            temperature: this.config.temperature,
            messages: [
              { role: 'system', content: sysPrompt },
              ...session.messages.filter((m) => m.role !== 'system'),
            ],
            tools: TOOL_SCHEMAS,
          }),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          throw new Error(`API ${res.status}: ${errText.slice(0, 300)}`);
        }
        const data = (await res.json()) as {
          choices: { message: { role: string; content?: string; tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[] } }[];
        };
        const choice = data.choices?.[0]?.message;
        if (!choice) throw new Error('API 返回为空');

        if (choice.tool_calls?.length) {
          session.messages.push({ role: 'assistant', content: choice.content ?? '', toolCalls: choice.tool_calls.map((tc) => ({ id: tc.id, name: tc.function.name, args: JSON.parse(tc.function.arguments || '{}') })) });
          for (const tc of choice.tool_calls) {
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(tc.function.arguments || '{}');
            } catch {
              // 参数解析失败
            }
            this.toolEvent({ sessionId, phase: 'start', callId: tc.id, name: tc.function.name, args });
            let result = '';
            try {
              const r = await this.runTool(tc.function.name, args);
              result = r.result;
              if (r.undoId) undoIds.push(r.undoId);
            } catch (e) {
              result = `工具执行失败: ${(e as Error).message}`;
            }
            this.toolEvent({ sessionId, phase: 'done', callId: tc.id, name: tc.function.name, ok: !result.startsWith('工具执行失败'), result: result.slice(0, 500), undoId: undoIds[undoIds.length - 1] ?? null });
            session.messages.push({ role: 'tool', toolCallId: tc.id, toolName: tc.function.name, content: result });
          }
          continue; // 下一轮让模型消费工具结果
        }

        // 最终回答
        const content = choice.content ?? '';
        this.broadcast?.('ai:delta', { sessionId, text: content });
        session.messages.push({ role: 'assistant', content });
        this.broadcast?.('ai:done', { sessionId, content });
        return { ok: true, undoIds };
      }
      return { ok: false, error: `超出最大轮数（${this.config.maxRounds}）`, undoIds };
    } catch (e) {
      const msg = (e as Error).name === 'AbortError' ? '已停止' : (e as Error).message;
      this.broadcast?.('ai:error', { sessionId, message: msg });
      return { ok: false, error: msg, undoIds };
    } finally {
      this.abort = null;
    }
  }

  sessionsList(): { id: string; title: string; count: number }[] {
    return [...this.sessions.entries()].map(([id, s]) => ({ id, title: s.title, count: s.messages.length }));
  }

  history(sessionId: string): AiMessage[] {
    return this.sessions.get(sessionId)?.messages ?? [];
  }

  newSession(): string {
    const id = 's' + Date.now().toString(36);
    this.sessions.set(id, { title: '', messages: [] });
    return id;
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

// 工具函数：目录级辅助（导出便于测试）
export { posixDirOf };

// ================== 待办扫描/切换 ==================
// 实现已移到 services/todos.ts（AI 助手工具、待办卡片、MCP 服务共用，且不依赖引擎模块）；这里保留原导出名
export { scanTodoRows, toggleTodoRow } from './todos';
