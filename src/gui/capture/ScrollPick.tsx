// 长截图第一步：框选要滚动截取的区域（全屏透明覆盖窗，与截图框选同一种交互：暗罩 + 十字线 + 选区外压暗）。
// 松开鼠标即开始（scroll_begin）：选区外侧挂一圈红色边框，默认自动向下滚动拼接（见 capture.ts）。
// Esc / 切到别的窗口 = 取消。坐标是相对本窗口左上角的逻辑像素，窗口铺满主屏，所以也就是相对主屏左上角的坐标，
// 主进程按缩放比换算成物理像素去裁剪。
import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../ipc';

interface Point {
  x: number;
  y: number;
}

const MIN_W = 40;
const MIN_H = 80;

export function ScrollPick(): React.ReactElement {
  const [start, setStart] = useState<Point | null>(null);
  const [cur, setCur] = useState<Point | null>(null);
  const [mouse, setMouse] = useState<Point | null>(null);
  const [tooSmall, setTooSmall] = useState(false);
  // 是否自动滚动（设置里的开关；HUD 上的按钮可随时改）：决定提示语怎么说
  const [auto, setAuto] = useState(true);
  const dragging = useRef(false);
  const pickRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void api.scrollStop();
    };
    window.addEventListener('keydown', h);
    pickRef.current?.focus();
    void api
      .settingsGet()
      .then((s) => setAuto(s.scrollAuto))
      .catch(() => undefined);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    dragging.current = true;
    setTooSmall(false);
    setStart({ x: e.clientX, y: e.clientY });
    setCur({ x: e.clientX, y: e.clientY });
  };
  const onMove = (e: React.MouseEvent) => {
    setMouse({ x: e.clientX, y: e.clientY });
    if (dragging.current) setCur({ x: e.clientX, y: e.clientY });
  };
  const onUp = async () => {
    if (!dragging.current) return;
    dragging.current = false;
    const a = start;
    const b = cur;
    setStart(null);
    setCur(null);
    if (!a || !b) return;
    const x = Math.round(Math.min(a.x, b.x));
    const y = Math.round(Math.min(a.y, b.y));
    const width = Math.round(Math.abs(a.x - b.x));
    const height = Math.round(Math.abs(a.y - b.y));
    if (width < MIN_W || height < MIN_H) {
      setTooSmall(true);
      window.setTimeout(() => setTooSmall(false), 2200);
      return;
    }
    try {
      const r = await api.scrollBegin({ x, y, width, height });
      if (r.error) {
        setTooSmall(true);
        window.setTimeout(() => setTooSmall(false), 2200);
      }
    } catch {
      setTooSmall(true);
      window.setTimeout(() => setTooSmall(false), 2200);
    }
  };

  const sel = start && cur
    ? {
        left: Math.min(start.x, cur.x),
        top: Math.min(start.y, cur.y),
        width: Math.abs(start.x - cur.x),
        height: Math.abs(start.y - cur.y),
      }
    : null;

  return (
    <div
      ref={pickRef}
      tabIndex={-1}
      className="snip-root"
      onMouseDown={onDown}
      onMouseMove={onMove}
      onMouseUp={() => void onUp()}
    >
      {/* 还没框选：整屏暗罩 + 十字线；框选中 / 框选后：选区保持原亮度，选区外压暗（选区外侧的大投影）—— 一眼看清要截的是哪块 */}
      {!sel && (
        <>
          <div className="snip-mask" />
          {mouse && (
            <>
              <div className="snip-guide-v" style={{ left: mouse.x }} />
              <div className="snip-guide-h" style={{ top: mouse.y }} />
            </>
          )}
        </>
      )}
      {sel && (
        <>
          <div
            className="snip-selection scrollpick-selection"
            style={{ left: sel.left, top: sel.top, width: sel.width, height: sel.height }}
          />
          <div
            className="snip-size"
            style={{
              left: sel.left + sel.width + 6,
              top: Math.max(4, sel.top + sel.height - 18),
            }}
          >
            {Math.round(sel.width)} × {Math.round(sel.height)}
          </div>
        </>
      )}
      <div className="snip-hint snip-hint-strong" style={{ left: '50%', top: 14, transform: 'translateX(-50%)' }}>
        {tooSmall
          ? `框选的区域太小（至少 ${MIN_W} × ${MIN_H}），请重新框选 · Esc 取消`
          : auto
            ? '长截图：按住鼠标框选要滚动截取的内容（不要框住固定的表头 / 页脚），松开后自动向下滚动并拼接 · Esc 取消'
            : '长截图：按住鼠标框选要滚动截取的内容（不要框住固定的表头 / 页脚），松开后自己滚动即可拼接 · Esc 取消'}
      </div>
    </div>
  );
}
