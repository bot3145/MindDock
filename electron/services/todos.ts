// 待办扫描 / 切换（笔记里的 checkbox 行）：AI 助手工具、待办卡片、MCP 服务三处共用，与 AI 模型调用无关。
import type { VaultService } from '../vault/vault';
import type { TodoRow } from '../../shared/types';
import { splitTodoDue } from '../../shared/todoDue';

/** 扫描全部笔记中的 checkbox 行（含已完成；AI 工具 todo_list 取 !done 子集）。
 *  行尾的 @日期 / 📅日期 / due:日期 解析为 due，text 为去掉标记后的正文（见 shared/todoDue.ts）。 */
export function scanTodoRows(v: VaultService): TodoRow[] {
  const out: TodoRow[] = [];
  const rows = v.index.listMap().filter((r) => r.kind === 'note');
  const year = new Date().getFullYear();
  for (const row of rows) {
    try {
      const body = v.readNoteBody(row.relPath);
      const lines = body.split('\n');
      lines.forEach((l, i) => {
        const m = /^(\s*)- \[( |x|X)\] (.+)$/.exec(l);
        if (!m) return;
        const due = splitTodoDue(m[3], year);
        out.push({ relPath: row.relPath, line: i, text: due.text || m[3].trim(), done: m[2].toLowerCase() === 'x', due: due.due });
      });
    } catch {
      // 跳过不可读笔记
    }
  }
  return out.slice(0, 200);
}

/** 切换某行待办状态（双向）；返回是否成功改写 */
export async function toggleTodoRow(v: VaultService, relPath: string, line: number): Promise<boolean> {
  const body = v.readNoteBody(relPath);
  const lines = body.split('\n');
  if (!lines[line]) return false;
  if (/^(\s*)- \[ \] /.test(lines[line])) {
    lines[line] = lines[line].replace('- [ ]', '- [x]');
  } else if (/^(\s*)- \[[xX]\] /.test(lines[line])) {
    lines[line] = lines[line].replace(/- \[[xX]\]/, '- [ ]');
  } else {
    return false;
  }
  await v.updateNoteBodyUI(relPath, lines.join('\n'));
  return true;
}

/** 在待办笔记（已有的那篇 待办.md，没有就在根目录新建）末尾追加一条待办；due 为 '' 表示无截止日期 */
export async function addTodoRow(v: VaultService, text: string, due: string): Promise<{ relPath: string; line: number }> {
  const suffix = due ? ' @' + due : '';
  const existing = v.index.listMap().find((r) => r.kind === 'note' && /(^|\/)待办\.md$/i.test(r.relPath));
  const rel = existing?.relPath ?? '待办.md';
  let old = '';
  try {
    old = v.readNoteBody(rel);
  } catch {
    old = '';
  }
  const next = (old ? old.replace(/\n*$/, '\n') : '') + `- [ ] ${text}${suffix}\n`;
  await v.updateNoteBodyUI(rel, next);
  return { relPath: rel, line: next.split('\n').length - 2 };
}
