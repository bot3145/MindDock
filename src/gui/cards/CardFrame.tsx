import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../ipc';

// 卡片通用外框（v4.1.2）：
// - 卡身默认完全透明，无 hover / focus 变色（用户验收要求）；内容不可选中
// - 桌面层：主进程 koffi→user32 的 HWND_BOTTOM；锁定后额外加 WS_EX_NOACTIVATE
// - 锁定态：整卡 pointer-events:none（只留锁按钮），不可选中/拖动/缩放，无 hover 变色
// - ⤢ 点击原位放大 morph（主进程动画）
// - JS 拖动 + 弹性吸附（主进程 snapRect 磁吸）+ 右下缩放手柄（增量 cardsResize）
const lockKey = (kind: string) => `md_card_lock_${kind}`;

export function CardFrame(p: { title: string; kind: string; children: React.ReactNode; className?: string; beam?: boolean }): React.ReactElement {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const dragging = useRef(false);
  const resizing = useRef(false);
  const resizeBase = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const baseRef = useRef<{ x: number; y: number } | null>(null);
  const pending = useRef<{ dx: number; dy: number } | null>(null);
  const rafRef = useRef(0);
  const resizeRaf = useRef(0);
  const resizePending = useRef<{ cx: number; cy: number } | null>(null);
  const [locked, setLocked] = useState(() => localStorage.getItem(lockKey(p.kind)) === '1');

  const toggleLock = useCallback(() => {
    setLocked((v) => {
      localStorage.setItem(lockKey(p.kind), v ? '0' : '1');
      return !v;
    });
  }, [p.kind]);

  // 锁定态同步给主进程：加 WS_EX_NOACTIVATE（点击不激活/不抬升）并保持桌面层沉底。
  // 首次挂载也同步一次（持久化在 localStorage 的锁定状态重启后仍生效）。
  useEffect(() => {
    void api.cardsSetLocked(p.kind, locked).catch(() => {
      /* 主进程不可用时仅保留渲染层锁定样式 */
    });
  }, [p.kind, locked]);

  const flush = useCallback((kind: string) => {
    rafRef.current = 0;
    const d = pending.current;
    if (!d) return;
    pending.current = null;
    void api.cardsDragMove(kind, d.dx, d.dy);
  }, []);

  const onTitlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (locked) return; // 锁定禁拖；内容由 .locked pointer-events:none 一并禁用
      if ((e.target as HTMLElement).closest('button')) return;
      if (e.button !== 0) return;
      const el = shellRef.current;
      if (!el) return;
      dragging.current = true;
      el.classList.add('dragging');
      el.classList.remove('snap-elastic');
      baseRef.current = { x: e.clientX, y: e.clientY };
      void api.cardsDragStart(p.kind).then((r) => {
        if (!r.ok) {
          dragging.current = false;
          el.classList.remove('dragging');
        }
      });
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [p.kind, locked],
  );

  const onTitlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!dragging.current || !baseRef.current) return;
      pending.current = { dx: e.clientX - baseRef.current.x, dy: e.clientY - baseRef.current.y };
      if (!rafRef.current) rafRef.current = requestAnimationFrame(() => flush(p.kind));
    },
    [flush, p.kind],
  );

  const onTitlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (!dragging.current) return;
      dragging.current = false;
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      const el = shellRef.current;
      e.currentTarget.releasePointerCapture(e.pointerId);
      void api.cardsDragEnd(p.kind).then(() => {
        if (el) {
          el.classList.remove('dragging');
          el.classList.add('snap-elastic');
          window.setTimeout(() => el.classList.remove('snap-elastic'), 260);
        }
      });
    },
    [p.kind],
  );

  // —— 右下缩放手柄：pointer 增量缩放（主进程 cardResize 逐帧 setBounds）——
  const onGripDown = useCallback(
    (e: React.PointerEvent) => {
      if (locked || e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      const el = shellRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      resizeBase.current = { x: e.clientX, y: e.clientY, w: r.width, h: r.height };
      resizing.current = true;
      el.style.transition = 'none';
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [locked],
  );

  // rAF 合帧：拖拽缩放时每帧最多下发一次 cardsResize IPC，避免每个 pointermove 都重绘
  const flushResize = useCallback(() => {
    resizeRaf.current = 0;
    const pt = resizePending.current;
    const base = resizeBase.current;
    if (!pt || !base || !resizing.current) return;
    resizePending.current = null;
    void api.cardsResize(p.kind, base.w + (pt.cx - base.x), base.h + (pt.cy - base.y));
  }, [p.kind]);

  const onGripMove = useCallback(
    (e: React.PointerEvent) => {
      if (!resizing.current || !resizeBase.current) return;
      resizePending.current = { cx: e.clientX, cy: e.clientY };
      if (resizeRaf.current) return; // 本帧已排程，合并后续 move
      resizeRaf.current = requestAnimationFrame(flushResize);
    },
    [flushResize],
  );

  const onGripUp = useCallback(
    (e: React.PointerEvent) => {
      if (!resizing.current) return;
      // 取消未执行的帧，并以最新指针位置补发最终一帧（保证收尾尺寸准确）
      if (resizeRaf.current) {
        cancelAnimationFrame(resizeRaf.current);
        resizeRaf.current = 0;
      }
      const pt = resizePending.current;
      const base = resizeBase.current;
      if (pt && base) void api.cardsResize(p.kind, base.w + (pt.cx - base.x), base.h + (pt.cy - base.y));
      resizePending.current = null;
      resizing.current = false;
      resizeBase.current = null;
      e.currentTarget.releasePointerCapture(e.pointerId);
      const el = shellRef.current;
      if (el) el.style.transition = '';
    },
    [p.kind],
  );

  // 卸载时清理未执行的缩放宽 rAF
  useEffect(
    () => () => {
      if (resizeRaf.current) cancelAnimationFrame(resizeRaf.current);
    },
    [],
  );

  const toggleExpand = useCallback(async () => {
    const el = shellRef.current;
    const r = await api.cardsExpandToggle(p.kind);
    el?.classList.toggle('expanded', !!r.expanded);
  }, [p.kind]);

  return (
    <div
      ref={shellRef}
      className={`card-shell spotlight ${p.beam ? 'beam' : ''}${locked ? ' locked' : ''} ${p.className ?? ''}`}
    >
      <div
        className="card-titlebar"
        onPointerDown={onTitlePointerDown}
        onPointerMove={onTitlePointerMove}
        onPointerUp={onTitlePointerUp}
        onPointerCancel={onTitlePointerUp}
      >
        <span className="card-grip-dots" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <span className="card-title">{p.title}</span>
        <span className="card-tb-btns no-drag">
          <button
            className={`card-btn ${locked ? 'locked' : ''}`}
            title={locked ? '解锁卡片（恢复交互）' : '锁定卡片（固定在桌面层，不可选中/移动/缩放）'}
            onClick={toggleLock}
          >
            {locked ? '🔒' : '🔓'}
          </button>
          <button className="card-btn" title="展开 / 收起" onClick={() => void toggleExpand()}>
            ⤢
          </button>
          <button className="card-btn card-close" title="关闭" onClick={() => void api.cardsClose(p.kind)}>
            ×
          </button>
        </span>
      </div>
      <div className="card-body">{p.children}</div>
      <div
        className="rs-grip no-drag"
        title="拖动缩放卡片"
        onPointerDown={onGripDown}
        onPointerMove={onGripMove}
        onPointerUp={onGripUp}
        onPointerCancel={onGripUp}
      />
    </div>
  );
}
