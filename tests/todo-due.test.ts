// 待办截止日期（shared/todoDue.ts）：行尾日期解析 / 新增输入的日期词 / 排序 / 月视图网格
import { describe, expect, it } from 'vitest';
import {
  addDays,
  formatDue,
  isOverdue,
  monthGrid,
  parseDueInput,
  parseYmd,
  sortTodos,
  splitTodoDue,
  ymd,
} from '../shared/todoDue';

// 固定「今天」为 2026-12-07（周一），所有相对日期都相对它计算
const NOW = new Date(2026, 11, 7, 15, 30);
const TODAY = '2026-12-07';

describe('splitTodoDue：待办行尾的截止日期', () => {
  it('本应用写入格式 @YYYY-MM-DD', () => {
    expect(splitTodoDue('交报告 @2026-12-07', 2026)).toEqual({ text: '交报告', due: '2026-12-07' });
    expect(splitTodoDue('交报告@2026-12-07', 2026)).toEqual({ text: '交报告', due: '2026-12-07' });
  });

  it('兼容写法：@12-07（当年）/ @12月7日 / 📅 / due:', () => {
    expect(splitTodoDue('交报告 @12-07', 2026).due).toBe('2026-12-07');
    expect(splitTodoDue('交报告 @12月7日', 2026).due).toBe('2026-12-07');
    expect(splitTodoDue('交报告 📅 2026-12-07').due).toBe('2026-12-07');
    expect(splitTodoDue('交报告 📅2026-12-07').due).toBe('2026-12-07');
    expect(splitTodoDue('交报告 due:2026-12-07').due).toBe('2026-12-07');
    expect(splitTodoDue('交报告 due:2026/12/07').due).toBe('2026-12-07');
  });

  it('没有日期标记的正文原样返回', () => {
    expect(splitTodoDue('发布 1.2 版本')).toEqual({ text: '发布 1.2 版本', due: null });
    expect(splitTodoDue('联系 @zhangsan')).toEqual({ text: '联系 @zhangsan', due: null });
    expect(splitTodoDue('版本 2026')).toEqual({ text: '版本 2026', due: null });
  });

  it('日期在中间而不是行尾：不算截止日期', () => {
    expect(splitTodoDue('@2026-12-07 开会讨论').due).toBeNull();
  });

  it('非法日期（13 月 / 2 月 30 日）不识别', () => {
    expect(splitTodoDue('x @2026-13-01').due).toBeNull();
    expect(splitTodoDue('x @2026-02-30').due).toBeNull();
    expect(splitTodoDue('x @2026-12-32').due).toBeNull();
  });
});

describe('parseDueInput：新增待办时开头的日期词', () => {
  it('相对日期', () => {
    expect(parseDueInput('今天 开周会', NOW)).toEqual({ text: '开周会', due: '2026-12-07' });
    expect(parseDueInput('明天 交报告', NOW)).toEqual({ text: '交报告', due: '2026-12-08' });
    expect(parseDueInput('后天 体检', NOW)).toEqual({ text: '体检', due: '2026-12-09' });
    expect(parseDueInput('大后天 取件', NOW)).toEqual({ text: '取件', due: '2026-12-10' });
    expect(parseDueInput('3天后 复查', NOW)).toEqual({ text: '复查', due: '2026-12-10' });
  });

  it('星期：本周还没到的取本周，已过的取下周；「下周X」固定取下周', () => {
    expect(parseDueInput('周三 打球', NOW).due).toBe('2026-12-09'); // 今天周一 → 本周三
    expect(parseDueInput('周一 例会', NOW).due).toBe('2026-12-07'); // 当天
    expect(parseDueInput('周日 休息', NOW).due).toBe('2026-12-13'); // 本周日
    expect(parseDueInput('下周一 例会', NOW).due).toBe('2026-12-14');
    expect(parseDueInput('下周三 打球', NOW).due).toBe('2026-12-16');
    expect(parseDueInput('星期五 聚餐', NOW).due).toBe('2026-12-11');
  });

  it('绝对日期：带年份 / 不带年份（今年已过则算明年）', () => {
    expect(parseDueInput('2026-12-25 圣诞聚会', NOW)).toEqual({ text: '圣诞聚会', due: '2026-12-25' });
    expect(parseDueInput('2027/01/05 开工', NOW).due).toBe('2027-01-05');
    expect(parseDueInput('12-25 圣诞聚会', NOW).due).toBe('2026-12-25');
    expect(parseDueInput('1月5日 开工', NOW).due).toBe('2027-01-05'); // 今年 1 月 5 日已过
    expect(parseDueInput('@12-25 聚会', NOW).due).toBe('2026-12-25');
  });

  it('日期词后面没有正文 / 认不出日期词：整体当正文，不带日期', () => {
    expect(parseDueInput('明天', NOW)).toEqual({ text: '明天', due: null });
    expect(parseDueInput('交报告', NOW)).toEqual({ text: '交报告', due: null });
    expect(parseDueInput('周八 开会', NOW)).toEqual({ text: '周八 开会', due: null });
    expect(parseDueInput('   ', NOW)).toEqual({ text: '', due: null });
    // 「发布 1.2」开头的词不是日期，但正文中间的「1.2」也不应被误当成日期
    expect(parseDueInput('发布 1.2 版本', NOW)).toEqual({ text: '发布 1.2 版本', due: null });
  });
});

describe('日期工具', () => {
  it('ymd / parseYmd / addDays 跨月跨年', () => {
    expect(ymd(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(parseYmd('2026-12-07')?.getDay()).toBe(1);
    expect(parseYmd('2026-12-7')).toBeNull();
    expect(parseYmd('2026-13-01')).not.toBeNull(); // 只校验格式；越界由 Date 进位
    expect(ymd(addDays(new Date(2026, 11, 31), 1))).toBe('2027-01-01');
    expect(ymd(addDays(new Date(2026, 2, 1), -1))).toBe('2026-02-28');
  });

  it('isOverdue：未完成且早于今天；今天到期不算逾期，已完成不算逾期', () => {
    expect(isOverdue('2026-12-06', TODAY, false)).toBe(true);
    expect(isOverdue('2026-12-07', TODAY, false)).toBe(false);
    expect(isOverdue('2026-12-08', TODAY, false)).toBe(false);
    expect(isOverdue('2026-12-01', TODAY, true)).toBe(false);
    expect(isOverdue(null, TODAY, false)).toBe(false);
  });

  it('formatDue：同年只显示月日，跨年带年份', () => {
    expect(formatDue('2026-12-25', TODAY)).toBe('12/25');
    expect(formatDue('2027-01-05', TODAY)).toBe('2027/1/5');
  });

  it('monthGrid：周一起始，首尾补位到整周', () => {
    const g = monthGrid(new Date(2026, 11, 7)); // 2026-12-01 是周二 → 前面补 1 格
    expect(g).toMatchObject({ y: 2026, m: 11 });
    expect(g.cells).toHaveLength(35);
    expect(g.cells[0]).toMatchObject({ date: null, inMonth: false });
    expect(g.cells[1]).toMatchObject({ date: '2026-12-01', day: 1, inMonth: true });
    expect(g.cells[31]).toMatchObject({ date: '2026-12-31', day: 31, inMonth: true });
    expect(g.cells[32]?.date).toBeNull();

    const feb = monthGrid(new Date(2027, 1, 1)); // 2027-02-01 是周一 → 不补位，28 天正好 4 周
    expect(feb.cells).toHaveLength(28);
    expect(feb.cells[0]?.date).toBe('2027-02-01');
  });
});

describe('sortTodos：未完成在前，有日期的按日期升序，无日期的排最后', () => {
  it('排序结果稳定，同组保持原有顺序', () => {
    const row = (text: string, due: string | null, done = false) => ({ text, due, done });
    const sorted = sortTodos([
      row('无日期B', null),
      row('已完成', '2026-12-01', true),
      row('后天', '2026-12-09'),
      row('无日期A', null),
      row('已逾期', '2026-12-05'),
      row('今天', '2026-12-07'),
    ]);
    expect(sorted.map((r) => r.text)).toEqual(['已逾期', '今天', '后天', '无日期B', '无日期A', '已完成']);
  });

  it('不改动传入的数组', () => {
    const input = [{ text: 'b', due: '2026-12-09', done: false }, { text: 'a', due: '2026-12-05', done: false }];
    const out = sortTodos(input);
    expect(out.map((r) => r.text)).toEqual(['a', 'b']);
    expect(input.map((r) => r.text)).toEqual(['b', 'a']);
  });
});
