import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../ipc';
import type { TodoRowT } from '../../ipc';
import { CardFrame } from './CardFrame';
import { useCountUp } from '../motion';
import { addDays, formatDue, monthGrid, parseDueInput, parseYmd, sortTodos, ymd } from '../../../shared/todoDue';

// 时间 · 日历 · 待办 合并卡（v3.4 ClockWidget + TodoWidget 语义 + 设计稿万年历）：
// - 顶部：大时间（整分刷新）/ 日期行 / 统计；右上角切换「清单 / 日历」
// - 日历模式（默认）：默认「周」视图——本周 7 天纵向排列，每天的待办直接列在当天那一行；
//   可切「月」视图——月网格按天显示待办数量，点某天在下方看当天清单。两种视图下方都列出逾期与未排期的待办
// - 清单模式：全部待办按日期排序，显示到期日（逾期标红）
// - 点击待办行切换完成状态；底部输入框新增（写入「待办.md」）。日历模式下新增的待办默认归到选中的那天；
//   正文前可以写日期词（今天 / 明天 / 周三 / 下周一 / 12-07）指定日期
// 截止日期写在待办行末尾（- [ ] 交报告 @2026-12-07），与 AI 工具、移动端同一约定，见 shared/todoDue.ts。
const MODE_KEY = 'md_clock_mode';
const SCOPE_KEY = 'md_clock_scope';
const WEEK = ['一', '二', '三', '四', '五', '六', '日'];
const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

type Mode = 'list' | 'calendar';
type Scope = 'week' | 'month';

export function ClockCard(): React.ReactElement {
  const [now, setNow] = useState(() => new Date());
  const [mode, setMode] = useState<Mode>(() => (localStorage.getItem(MODE_KEY) === 'list' ? 'list' : 'calendar'));
  const [scope, setScope] = useState<Scope>(() => (localStorage.getItem(SCOPE_KEY) === 'month' ? 'month' : 'week'));
  const [view, setView] = useState(() => new Date()); // 周 / 月视图的锚点（可翻页）
  const [sel, setSel] = useState(() => ymd(new Date())); // 选中的日期：新增待办的目标日 / 月视图的当天清单
  const [showDone, setShowDone] = useState(false);
  const [rows, setRows] = useState<TodoRowT[]>([]);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const today = ymd(new Date());

  // 【15d】只显示 HH:MM：整分对齐触发（setTimeout 到下一整分）后再每 60s 刷新，
  // 不再逐秒唤醒；卸载时两个定时器一并清理。
  useEffect(() => {
    let interval: number | undefined;
    const start = () => {
      setNow(new Date());
      interval = window.setInterval(() => setNow(new Date()), 60_000);
    };
    // +50ms 余量，避免恰好落在整分边界前被触发
    const untilNextMinute = 60_000 - (Date.now() % 60_000) + 50;
    const timeout = window.setTimeout(start, untilNextMinute);
    return () => {
      window.clearTimeout(timeout);
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const r = await api.cardsTodoList();
      setRows(r.rows);
    } catch {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    const off = window.api.onEvent((ev) => {
      if (ev.channel === 'vault:changed') void reload();
    }, ['vault:changed']);
    return off;
  }, [reload]);

  // 日历模式要放下整周（或整月）网格：窗口偏矮时自动加高一次（已经够高或用户手动调过尺寸则不动）
  useEffect(() => {
    if (mode !== 'calendar' || window.innerHeight >= 500) return;
    void api.cardsResize('clock', Math.max(window.innerWidth, 320), 520).catch(() => {
      // 主进程不可用时保持原尺寸，内容仍可滚动
    });
  }, [mode]);

  const open = useMemo(() => rows.filter((r) => !r.done), [rows]);
  const doneCount = rows.length - open.length;
  const overdue = useMemo(() => open.filter((r) => r.due !== null && r.due < today), [open, today]);
  const undated = useMemo(() => open.filter((r) => r.due === null), [open]);
  const count = useCountUp(open.length);

  /** 某一天的待办（未完成在前）；「已完成」开关关闭时不含已完成项 */
  const rowsOn = useCallback(
    (date: string): TodoRowT[] => sortTodos(rows.filter((r) => r.due === date && (showDone || !r.done))),
    [rows, showDone],
  );

  const week = useMemo(() => {
    const start = addDays(view, -((view.getDay() + 6) % 7)); // 本周一
    return Array.from({ length: 7 }, (_, i) => addDays(start, i));
  }, [view]);
  const weekLabel = `${week[0].getMonth() + 1}月${week[0].getDate()}日 – ${week[6].getMonth() + 1}月${week[6].getDate()}日`;
  const grid = useMemo(() => monthGrid(view), [view]);

  /** 月网格角标：每个日期的未完成 / 已完成数 */
  const dayStats = useMemo(() => {
    const m = new Map<string, { open: number; done: number }>();
    for (const r of rows) {
      if (!r.due) continue;
      const s = m.get(r.due) ?? { open: 0, done: 0 };
      if (r.done) s.done += 1;
      else s.open += 1;
      m.set(r.due, s);
    }
    return m;
  }, [rows]);

  const listRows = useMemo(() => sortTodos(showDone ? rows : open), [rows, open, showDone]);
  const selRows = useMemo(() => (sel ? rowsOn(sel) : []), [rowsOn, sel]);
  const selDate = sel ? parseYmd(sel) : null;
  const selLabel = selDate ? `${selDate.getMonth() + 1}月${selDate.getDate()}日 周${WEEKDAY[selDate.getDay()]}` : sel;
  const overdueRows = useMemo(() => sortTodos(overdue), [overdue]);

  const p = (n: number) => String(n).padStart(2, '0');

  const toggle = async (row: TodoRowT) => {
    await api.cardsTodoToggle(row.relPath, row.line);
    void reload();
  };

  const add = async () => {
    const raw = text.trim();
    if (!raw) return;
    const parsed = parseDueInput(raw);
    // 日历模式：没写日期词的新待办默认归到选中的那一天
    const due = parsed.due ?? (mode === 'calendar' ? sel : null);
    setText('');
    await api.cardsTodoAdd(parsed.text, due ?? undefined);
    void reload();
  };

  const switchMode = (m: Mode) => {
    setMode(m);
    localStorage.setItem(MODE_KEY, m);
  };
  const switchScope = (s: Scope) => {
    setScope(s);
    localStorage.setItem(SCOPE_KEY, s);
  };

  const shift = (delta: number) =>
    setView((v) => (scope === 'month' ? new Date(v.getFullYear(), v.getMonth() + delta, 1) : addDays(v, delta * 7)));
  const goToday = () => {
    const n = new Date();
    setView(n);
    setSel(ymd(n));
  };

  /** 一条待办：点击切换完成；withDue 时在右侧显示到期日（逾期标红） */
  const line = (r: TodoRowT, i: number, withDue: boolean) => {
    const late = !r.done && r.due !== null && r.due < today;
    return (
      <div style={{ '--i': i } as React.CSSProperties} key={`${r.relPath}:${r.line}`}>
        <div className={`todo-item${r.done ? ' done' : ''}`} onClick={() => void toggle(r)} title={r.relPath}>
          <span className="todo-box">{r.done ? '☑' : '☐'}</span>
          <span className="todo-text">{r.text}</span>
          {withDue && r.due && (
            <span className={`todo-due${late ? ' over' : ''}`} title={`截止 ${r.due}`}>
              {late ? '逾期 ' : ''}
              {formatDue(r.due, today)}
            </span>
          )}
        </div>
      </div>
    );
  };

  const placeholder =
    mode === 'calendar' ? `新增 ${selLabel.replace(/ 周.$/, '')} 的待办，回车确认` : '新增待办，回车确认（可写「明天 交报告」指定日期）';

  return (
    <CardFrame beam title="时间 · 日历 · 待办" kind="clock" className="clock-card">
      <div className="dc-head no-drag">
        <span className="dc-time">
          {p(now.getHours())}:{p(now.getMinutes())}
        </span>
        <span className="todo-mode">
          <button className={mode === 'list' ? 'on' : ''} title="清单模式：全部待办按日期排序" onClick={() => switchMode('list')}>
            清单
          </button>
          <button
            className={mode === 'calendar' ? 'on' : ''}
            title="日历模式：按周 / 月查看每一天的待办"
            onClick={() => switchMode('calendar')}
          >
            日历
          </button>
        </span>
      </div>
      <div className="dc-date">
        {now.getFullYear()} 年 {now.getMonth() + 1} 月 {now.getDate()} 日 星期{WEEKDAY[now.getDay()]}
      </div>
      <div className="todo-chips no-drag">
        <span className="w-chip">待办 {count}</span>
        <button
          className={`w-chip ok todo-chip-btn${showDone ? ' on' : ''}`}
          title={showDone ? '隐藏已完成' : '显示已完成'}
          onClick={() => setShowDone((v) => !v)}
        >
          已完成 {doneCount}
        </button>
        {overdue.length > 0 && <span className="w-chip warn">逾期 {overdue.length}</span>}
        {undated.length > 0 && <span className="w-chip">未排期 {undated.length}</span>}
      </div>

      {mode === 'calendar' && (
        <div className="tc-nav no-drag">
          <span className="todo-mode tc-scope">
            <button className={scope === 'week' ? 'on' : ''} title="周视图：本周每一天的待办" onClick={() => switchScope('week')}>
              周
            </button>
            <button className={scope === 'month' ? 'on' : ''} title="月视图：整月概览，点某天看当天清单" onClick={() => switchScope('month')}>
              月
            </button>
          </span>
          <button className="dc-nav" title={scope === 'week' ? '上一周' : '上一月'} onClick={() => shift(-1)}>
            ‹
          </button>
          <span className="tc-label">{scope === 'week' ? weekLabel : `${grid.y} 年 ${grid.m + 1} 月`}</span>
          <button className="dc-nav" title={scope === 'week' ? '下一周' : '下一月'} onClick={() => shift(1)}>
            ›
          </button>
          <button className="tc-today" title="回到本周 / 本月并选中今天" onClick={goToday}>
            今天
          </button>
        </div>
      )}

      {mode === 'calendar' && scope === 'week' && (
        <div className="tw">
          {week.map((d) => {
            const date = ymd(d);
            const items = rowsOn(date);
            const doneHere = rows.filter((r) => r.due === date && r.done).length;
            return (
              <div key={date} className={`tw-day${date === today ? ' today' : ''}${sel === date ? ' sel' : ''}`}>
                <button className="tw-date" title={`选中 ${date}（新增的待办归到这一天）`} onClick={() => setSel(date)}>
                  <span className="tw-wd">{WEEK[(d.getDay() + 6) % 7]}</span>
                  <span className="tw-dn">{d.getDate()}</span>
                </button>
                <div className="tw-items">
                  {items.length === 0 && <span className="tw-empty">{doneHere > 0 ? `已完成 ${doneHere} 项` : '—'}</span>}
                  {items.map((r, i) => line(r, i, false))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {mode === 'calendar' && scope === 'month' && (
        <div className="todo-cal">
          <div className="todo-cal-grid">
            {WEEK.map((w) => (
              <span key={w} className="todo-cal-week">
                {w}
              </span>
            ))}
            {grid.cells.map((c, i) => {
              if (!c.date) return <span key={`e${i}`} className="todo-cal-day empty" />;
              const date = c.date;
              const st = dayStats.get(date);
              const n = st?.open ?? 0;
              const selected = sel === date;
              const cls = ['todo-cal-day', date === today ? 'today' : '', selected ? 'sel' : '', n > 0 && date < today ? 'past' : '']
                .filter(Boolean)
                .join(' ');
              return (
                <button
                  key={date}
                  className={cls}
                  title={st ? `${date}：未完成 ${st.open}，已完成 ${st.done}` : date}
                  onClick={() => setSel(date)}
                >
                  <span className="todo-cal-d">{c.day}</span>
                  {n > 0 ? <i className="todo-cal-n">{n}</i> : st ? <i className="todo-cal-done" /> : null}
                </button>
              );
            })}
          </div>
          <div className="todo-day-head">
            <span>{selLabel}</span>
            {sel === today && <span className="w-chip">今天</span>}
            <span className="todo-day-count">{selRows.length} 项</span>
          </div>
          <div className="todo-list">
            {selRows.length === 0 && <div className="card-empty">这一天没有待办</div>}
            {selRows.map((r, i) => line(r, i, false))}
          </div>
        </div>
      )}

      {mode === 'calendar' && overdueRows.length > 0 && (
        <>
          <div className="todo-sec-head">逾期待办 · {overdueRows.length}</div>
          <div className="todo-list">{overdueRows.map((r, i) => line(r, i, true))}</div>
        </>
      )}
      {mode === 'calendar' && undated.length > 0 && (
        <>
          <div className="todo-sec-head">未排期 · {undated.length}</div>
          <div className="todo-list">{undated.map((r, i) => line(r, i, false))}</div>
        </>
      )}

      {mode === 'list' && (
        <div className="todo-list stagger-in">
          {loading && [0, 1, 2].map((i) => <div key={i} className="skel row" />)}
          {!loading && listRows.length === 0 && <div className="card-empty">无未完成待办</div>}
          {listRows.map((r, i) => line(r, i, true))}
        </div>
      )}

      <div className="todo-add no-drag">
        <input
          value={text}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void add();
          }}
        />
        <button title="添加待办" onClick={() => void add()}>
          ＋
        </button>
      </div>
    </CardFrame>
  );
}
