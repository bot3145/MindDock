// 待办截止日期约定（桌面主进程 + 渲染层共用；移动端同口径实现见 mobile/src/core/todos.ts）
//
// 日期写在待办行末尾（与 AI 工具 todo_add 的 due 参数同一格式）：
//   - [ ] 交报告 @2026-12-07
// 兼容识别的写法：@12-07（当年）/ @12月7日 / 📅 2026-12-07（Obsidian Tasks）/ due:2026-12-07（Tasks.md）。
//
// 新增待办时可在正文前写一个日期词，由 parseDueInput 转成 @日期 写入文件：
//   今天 / 明天 / 后天 / 大后天 / 3天后 / 周三 / 下周一 / 12-07 / 2026-12-07 / 12月7日

export interface TodoDueSplit {
  /** 去掉日期标记后的正文 */
  text: string;
  /** YYYY-MM-DD；没有可识别的日期则为 null */
  due: string | null;
}

export interface ParsedTodoInput {
  text: string;
  due: string | null;
}

export interface CalCell {
  /** YYYY-MM-DD；补位单元格为 null */
  date: string | null;
  day: number;
  inMonth: boolean;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Date → YYYY-MM-DD（本地时区） */
export function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** YYYY-MM-DD → Date（当天 0 点）；格式或日期非法返回 null */
export function parseYmd(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 加 n 天（保留年月日，避开跨月/跨年与夏令时问题） */
export function addDays(d: Date, n: number): Date {
  const r = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  r.setDate(r.getDate() + n);
  return r;
}

function validYmd(y: number, mo: number, day: number): string | null {
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  const dt = new Date(y, mo - 1, day);
  // 2 月 30 日这类会被 Date 自动进位，借此判定非法
  if (dt.getMonth() !== mo - 1 || dt.getDate() !== day) return null;
  return ymd(dt);
}

// 行尾日期标记。必须带 @ / 📅 / due: 前缀，避免把「版本 1.2」这类正文误判成日期。
const DUE_RE = /\s*(?:@|📅\s*|due:)\s*(?:(\d{4})\s*[-/.年]\s*)?(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?\s*$/i;

/** 拆分待办正文与截止日期；无年份的写法按 year（默认当年）补全 */
export function splitTodoDue(raw: string, year: number = new Date().getFullYear()): TodoDueSplit {
  const m = DUE_RE.exec(raw);
  if (!m) return { text: raw.trim(), due: null };
  const due = validYmd(m[1] ? Number(m[1]) : year, Number(m[2]), Number(m[3]));
  if (!due) return { text: raw.trim(), due: null };
  return { text: raw.slice(0, m.index).trim(), due };
}

const WEEK_CN: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
const REL_DAYS: Record<string, number> = { 今天: 0, 今日: 0, 明天: 1, 后天: 2, 大后天: 3 };

/** 单个日期词 → YYYY-MM-DD；认不出返回 null */
function dueFromWord(w: string, today: Date): string | null {
  if (w in REL_DAYS) return ymd(addDays(today, REL_DAYS[w]));
  let m = /^(\d+)天后$/.exec(w);
  if (m) return ymd(addDays(today, Number(m[1])));
  m = /^(下{1,2})?(?:周|星期|礼拜)([一二三四五六日天])$/.exec(w);
  if (m) {
    const target = WEEK_CN[m[2]];
    if (target === undefined) return null;
    let diff = (target - today.getDay() + 7) % 7;
    if (m[1]) diff += 7 * m[1].length; // 下周X = 从下周一起算的那个 X
    return ymd(addDays(today, diff));
  }
  m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(w);
  if (m) return validYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})月(\d{1,2})日?$/.exec(w) ?? /^(\d{1,2})[-/.](\d{1,2})$/.exec(w);
  if (m) {
    // 不写年份：今年该日已过则视为明年
    let d = validYmd(today.getFullYear(), Number(m[1]), Number(m[2]));
    if (d !== null && d < ymd(today)) d = validYmd(today.getFullYear() + 1, Number(m[1]), Number(m[2]));
    return d;
  }
  // 以 @日期 / 📅日期 / due:日期 开头
  if (!/^(📅|@|due:)/i.test(w)) return null;
  return splitTodoDue(w.replace(/^(📅|@|due:)\s*/i, '@'), today.getFullYear()).due;
}

/**
 * 新增待办的输入：首个空白前的词若是日期词，则提取为截止日期，其余为正文。
 * 只有一个词时整体当正文（例如正文就叫「明天」）。now 仅用于测试注入。
 */
export function parseDueInput(input: string, now: Date = new Date()): ParsedTodoInput {
  const s = input.trim();
  if (!s) return { text: '', due: null };
  const sp = s.search(/\s+/);
  if (sp < 0) return { text: s, due: null };
  const head = s.slice(0, sp);
  const rest = s.slice(sp).trim();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const due = dueFromWord(head, today);
  return due ? { text: rest, due } : { text: s, due: null };
}

/** 是否逾期：未完成且截止日早于 today（YYYY-MM-DD 字符串可直接比较） */
export function isOverdue(due: string | null, today: string, done: boolean): boolean {
  return !done && due !== null && due < today;
}

/** 截止日的短显示：同年 M/D，跨年 YYYY/M/D */
export function formatDue(due: string, today: string): string {
  const d = parseYmd(due);
  if (!d) return due;
  const sameYear = due.slice(0, 4) === today.slice(0, 4);
  return sameYear ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** 待办排序：未完成在前；有日期的按日期升序，逾期自然排最前；无日期的排最后；同组保持原有顺序 */
export function sortTodos<T extends { due: string | null; done: boolean }>(rows: T[]): T[] {
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      if (a.r.done !== b.r.done) return a.r.done ? 1 : -1;
      if (a.r.done) return a.i - b.i; // 已完成组保持原顺序
      if (a.r.due === b.r.due) return a.i - b.i;
      if (a.r.due === null) return 1;
      if (b.r.due === null) return -1;
      return a.r.due < b.r.due ? -1 : 1;
    })
    .map((x) => x.r);
}

/** 月视图单元格（周一起始），首尾用 date=null 补位到整周 */
export function monthGrid(anchor: Date): { y: number; m: number; cells: CalCell[] } {
  const y = anchor.getFullYear();
  const m = anchor.getMonth();
  const lead = (new Date(y, m, 1).getDay() + 6) % 7;
  const days = new Date(y, m + 1, 0).getDate();
  const cells: CalCell[] = [];
  for (let i = 0; i < lead; i++) cells.push({ date: null, day: 0, inMonth: false });
  for (let d = 1; d <= days; d++) cells.push({ date: `${y}-${pad2(m + 1)}-${pad2(d)}`, day: d, inMonth: true });
  while (cells.length % 7 !== 0) cells.push({ date: null, day: 0, inMonth: false });
  return { y, m, cells };
}
