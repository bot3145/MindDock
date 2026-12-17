// 交互动效规范（交互动效提示词.md）共享实现
// useTilt（聚光倾斜 ≤4°）/ useCountUp（数据唤醒）/ SlideCapsule（液态玻璃选中）/ GooeyDefs（粘性融合滤镜）
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** 聚光（提示词 2）：跟随光标的径向光斑 --mx/--my + 卡片 ≤4° 3D 倾斜，移出平滑复原 */
export function useTilt<T extends HTMLElement>(maxDeg = 4) {
  const ref = useRef<T | null>(null);
  const onMove = useCallback((e: React.PointerEvent) => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width;
    const py = (e.clientY - r.top) / r.height;
    el.style.setProperty('--mx', `${Math.round(px * 100)}%`);
    el.style.setProperty('--my', `${Math.round(py * 100)}%`);
    el.classList.add('tilt-live');
    el.style.setProperty('--tilt-y', `${((px - 0.5) * 2 * maxDeg).toFixed(2)}deg`);
    el.style.setProperty('--tilt-x', `${(-(py - 0.5) * 2 * maxDeg).toFixed(2)}deg`);
  }, [maxDeg]);
  const onLeave = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.classList.remove('tilt-live');
    el.style.setProperty('--tilt-x', '0deg');
    el.style.setProperty('--tilt-y', '0deg');
  }, []);
  return { ref, onPointerMove: onMove, onPointerLeave: onLeave };
}

/** 数据唤醒（提示词 6）：指标从 0 平滑递增至目标值（900ms easeOut）
 *  桌面卡片窗口沉在桌面层、通常被其它窗口挡住：此时页面是 hidden，Chromium 不执行 requestAnimationFrame，
 *  动画永远不会推进（实测数字一直停在 0）。所以不可见时直接显示目标值，回到可见后若还没到位再补动画。 */
export function useCountUp(target: number, duration = 900): number {
  const [v, setV] = useState(0);
  const fromRef = useRef(0);
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden');

  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => {
    if (target === 0) {
      fromRef.current = 0;
      setV(0);
      return;
    }
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce || !visible || fromRef.current === target) {
      fromRef.current = target;
      setV(target);
      return;
    }
    const t0 = performance.now();
    const start = fromRef.current;
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      setV(Math.round(start + (target - start) * eased));
      if (p < 1) raf = requestAnimationFrame(tick);
      else fromRef.current = target;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, duration, visible]);
  return v;
}

/**
 * 液态玻璃选中（提示词 1）：玻璃胶囊滑向当前项，移动中沿方向拉长，到位弹回。
 * 容器需 position:relative（.capsule-layer）；激活项元素带 .active 类。
 */
export function SlideCapsule(p: { containerRef: React.RefObject<HTMLElement | null>; activeKey: string; deps?: unknown[] }): React.ReactElement {
  const capRef = useRef<HTMLDivElement | null>(null);
  const [on, setOn] = useState(false);
  const lastTop = useRef<number | null>(null);

  useLayoutEffect(() => {
    const container = p.containerRef.current;
    const cap = capRef.current;
    if (!container || !cap) return;
    const active = container.querySelector('.active') as HTMLElement | null;
    if (!active) {
      setOn(false);
      lastTop.current = null;
      return;
    }
    const cr = container.getBoundingClientRect();
    const ar = active.getBoundingClientRect();
    const top = ar.top - cr.top;
    const h = ar.height;
    const prev = lastTop.current;
    cap.style.top = '0px';
    cap.style.height = `${h - 6}px`;
    // 移动方向拉伸：竖向位移越大，scaleY 越大，到位回弹（--spring 曲线自带过冲）
    if (prev !== null && Math.abs(top - prev) > 4) {
      const stretch = Math.min(1.35, 1 + Math.abs(top - prev) / 220);
      cap.classList.add('stretch-y');
      cap.style.transform = `translateY(${top + 3}px) scaleY(${stretch})`;
      requestAnimationFrame(() => {
        cap.style.transform = `translateY(${top + 3}px) scaleY(1)`;
        window.setTimeout(() => cap.classList.remove('stretch-y'), 300);
      });
    } else {
      cap.style.transform = `translateY(${top + 3}px) scaleY(1)`;
    }
    lastTop.current = top;
    setOn(true);
    // deps 由调用方给（激活项变化时重算）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.activeKey, ...(p.deps ?? [])]);

  return <div ref={capRef} className={`glass-capsule ${on ? 'on' : ''}`} aria-hidden />;
}

/** 粘性融合（提示词 10）：SVG gooey 滤镜定义（挂一次即可，filter: url(#md-gooey)） */
export function GooeyDefs(): React.ReactElement {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden>
      <defs>
        <filter id="md-gooey">
          <feGaussianBlur in="SourceGraphic" stdDeviation="6" result="blur" />
          <feColorMatrix
            in="blur"
            mode="matrix"
            values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 19 -8"
            result="goo"
          />
          <feComposite in="SourceGraphic" in2="goo" operator="atop" />
        </filter>
      </defs>
    </svg>
  );
}

/** 信息流加载（提示词 8）：条目依次浮现的容器（子元素 stagger 60ms） */
export function useStagger(count: number, keyDeps?: unknown[]): string {
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    setNonce((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count, ...(keyDeps ?? [])]);
  return `stagger-${nonce % 2 ? 'a' : 'b'}`;
}
