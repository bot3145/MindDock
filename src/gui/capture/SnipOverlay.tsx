// 截图覆盖窗（M10，照旧版 WorkTop SnipWindow 交互重做）：
// - 透明窗直接框选「实时屏幕」（无冻结背景），选区边框 + 8 向手柄，十字定位线
// - 工具：选区 V / 矩形 R / 椭圆 E / 箭头 A / 画笔 P / 马克笔 H / 文字 T / 马赛克 M（撤销/重做、填充开关）
// - 动作：复制到剪贴板 Enter / 另存为 PNG Ctrl+S / 保存贴图 / OCR(O) / 插入笔记
// - 完成捕获：隐藏 UI → 实时抓取选区（标注像素已合成在屏幕上，直接包含）→ 裁剪
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../ipc';

type Tool = 'select' | 'rect' | 'ellipse' | 'arrow' | 'pen' | 'marker' | 'text' | 'mosaic';

interface Point { x: number; y: number }
interface Rect { x: number; y: number; w: number; h: number }
interface Sel { x0: number; y0: number; x1: number; y1: number }
interface Annotation { tool: Exclude<Tool, 'select'>; color: string; size: number; points: Point[]; fill?: boolean; text?: string }

interface Bg { pngBase64: string; width: number; height: number; scaleFactor: number }

const COLORS = ['#ff453a', '#ff9f0a', '#ffd60a', '#30d158', '#409cff', '#f5f5f7'];
const WIDTHS = [2, 3, 5, 8];
const TOOLS: { id: Tool; label: string; key: string }[] = [
  { id: 'select', label: '选区', key: 'V' },
  { id: 'rect', label: '矩形', key: 'R' },
  { id: 'ellipse', label: '椭圆', key: 'E' },
  { id: 'arrow', label: '箭头', key: 'A' },
  { id: 'pen', label: '画笔', key: 'P' },
  { id: 'marker', label: '马克笔', key: 'H' },
  { id: 'text', label: '文字', key: 'T' },
  { id: 'mosaic', label: '马赛克', key: 'M' },
];
const HANDLES: Point[] = [
  { x: 0, y: 0 }, { x: 0.5, y: 0 }, { x: 1, y: 0 },
  { x: 1, y: 0.5 }, { x: 1, y: 1 }, { x: 0.5, y: 1 },
  { x: 0, y: 1 }, { x: 0, y: 0.5 },
];
const PROBE = 40;
const SAMPLE = 6;

function normRect(s: Sel): Rect {
  return { x: Math.min(s.x0, s.x1), y: Math.min(s.y0, s.y1), w: Math.abs(s.x1 - s.x0), h: Math.abs(s.y1 - s.y0) };
}

export function SnipOverlay(): React.ReactElement {
  const [bg, setBg] = useState<Bg | null>(null); // 马赛克取样源（隐藏快照）
  const [sel, setSel] = useState<Sel | null>(null);
  const [tool, setTool] = useState<Tool>('select');
  const [color, setColor] = useState(COLORS[0]);
  const [widthIdx, setWidthIdx] = useState(2);
  const [fill, setFill] = useState(false);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [redoStack, setRedoStack] = useState<Annotation[]>([]);
  const [textInput, setTextInput] = useState<{ x: number; y: number; value: string } | null>(null);
  const [pin, setPin] = useState(false);
  const [notePath, setNotePath] = useState(() => localStorage.getItem('md_current_note') ?? '');
  const [ocrText, setOcrText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  // 十字定位线 / 提示框跟随鼠标：直接改 style，不走 React 状态。
  // 本应用关闭了硬件加速，全屏覆盖层每移动一次鼠标就整体重渲染会明显卡顿。
  const guideVRef = useRef<HTMLDivElement | null>(null);
  const guideHRef = useRef<HTMLDivElement | null>(null);
  const hintRef = useRef<HTMLDivElement | null>(null);

  const annRef = useRef<HTMLCanvasElement>(null);
  const draftRef = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement>(null); // 马赛克取样源（隐藏）
  const drawingRef = useRef(false);
  const originRef = useRef<Point | null>(null);
  const pointsRef = useRef<Point[]>([]);
  const selDragRef = useRef<{ kind: 'new' | 'move' | 'resize'; start: Point; original: Rect | null } | null>(null);
  const annotationsRef = useRef<Annotation[]>([]);
  annotationsRef.current = annotations;
  const selRef = useRef<Sel | null>(null);
  selRef.current = sel;
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const colorRef = useRef(color);
  colorRef.current = color;
  const widthIdxRef = useRef(widthIdx);
  widthIdxRef.current = widthIdx;
  const fillRef = useRef(fill);
  fillRef.current = fill;

  const s = bg?.scaleFactor ?? 1;
  const canvasPxW = bg ? Math.round(bg.width * s) : 0;
  const canvasPxH = bg ? Math.round(bg.height * s) : 0;

  // —— 马赛克段（从隐藏快照取样）——
  const mosaicSegment = (ctx: CanvasRenderingContext2D, a: Point, b: Point, sizeIdx: number, sc: number) => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth) return;
    const size = (24 + sizeIdx * 6) * sc;
    const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / ((24 + sizeIdx * 6) / 2)));
    for (let i = 0; i < steps; i++) {
      const cx = (a.x + ((b.x - a.x) * i) / Math.max(1, steps - 1)) * sc;
      const cy = (a.y + ((b.y - a.y) * i) / Math.max(1, steps - 1)) * sc;
      const rx = cx - size / 2;
      const ry = cy - size / 2;
      const n = Math.max(2, Math.round(size / (10 * sc)));
      const tmp = document.createElement('canvas');
      tmp.width = n;
      tmp.height = n;
      const tctx = tmp.getContext('2d');
      if (!tctx) continue;
      tctx.drawImage(img, rx, ry, size, size, 0, 0, n, n);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, n, n, rx, ry, size, size);
      ctx.imageSmoothingEnabled = true;
    }
  };

  // —— 单个标注渲染（标注层与草稿层共用）——
  const paintAnnotation = useCallback(
    (ctx: CanvasRenderingContext2D, a: Annotation) => {
      const sc = s;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.globalAlpha = a.tool === 'marker' ? 0.4 : 1;
      ctx.strokeStyle = a.color;
      ctx.fillStyle = a.color;
      const lw = a.size * sc;
      ctx.lineWidth = lw;
      if (a.tool === 'text' && a.text) {
        ctx.textBaseline = 'middle';
        ctx.font = `${Math.round((14 + a.size * 3) * sc)}px 'Segoe UI', 'Microsoft YaHei', sans-serif`;
        ctx.fillText(a.text, a.points[0].x * sc, a.points[0].y * sc);
        ctx.globalAlpha = 1;
        return;
      }
      if (a.tool === 'mosaic') {
        for (let i = 1; i < a.points.length; i++) mosaicSegment(ctx, a.points[i - 1], a.points[i], a.size, sc);
        if (a.points.length === 1) mosaicSegment(ctx, a.points[0], a.points[0], a.size, sc);
        ctx.globalAlpha = 1;
        return;
      }
      if (a.points.length === 1) {
        ctx.beginPath();
        ctx.arc(a.points[0].x * sc, a.points[0].y * sc, lw / 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
        return;
      }
      const x = a.points[0].x * sc;
      const y = a.points[0].y * sc;
      const w = (a.points[1].x - a.points[0].x) * sc;
      const h = (a.points[1].y - a.points[0].y) * sc;
      if (a.tool === 'rect') {
        if (a.fill) ctx.fillRect(x, y, w, h);
        ctx.strokeRect(x, y, w, h);
      } else if (a.tool === 'ellipse') {
        ctx.beginPath();
        ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
        if (a.fill) ctx.fill();
        ctx.stroke();
      } else if (a.tool === 'arrow') {
        const ang = Math.atan2(h, w);
        const head = Math.max(8, lw * 3);
        const ex = x + w;
        const ey = y + h;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(ex, ey);
        ctx.lineTo(ex - head * Math.cos(ang - Math.PI / 6), ey - head * Math.sin(ang - Math.PI / 6));
        ctx.moveTo(ex, ey);
        ctx.lineTo(ex - head * Math.cos(ang + Math.PI / 6), ey - head * Math.sin(ang + Math.PI / 6));
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(a.points[0].x * sc, a.points[0].y * sc);
        for (const p of a.points.slice(1)) ctx.lineTo(p.x * sc, p.y * sc);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },
    [s],
  );

  // —— 标注层重绘（annotations 驱动，撤销/重做友好）——
  useEffect(() => {
    const ctx = annRef.current?.getContext('2d');
    if (!ctx || canvasPxW === 0) return;
    ctx.clearRect(0, 0, canvasPxW, canvasPxH);
    for (const a of annotationsRef.current) paintAnnotation(ctx, a);
  }, [annotations, canvasPxW, canvasPxH, paintAnnotation]);

  // —— 拉取整屏快照（马赛克取样源；主进程在覆盖窗创建前已抓好，带轻重试防 IPC 时序）——
  useEffect(() => {
    let dead = false;
    const poll = async () => {
      for (let i = 0; i < 12; i++) {
        if (dead) return;
        try {
          const r = await api.snipBackground();
          if (dead) return;
          if (r && r.pngBase64) {
            setBg(r);
            return;
          }
        } catch (e) {
          if (!dead) setStatus('IPC 失败：' + String((e as Error).message).slice(0, 140));
        }
        await new Promise((res) => setTimeout(res, 300));
      }
      if (!dead) setStatus('捕获初始化超时：未收到整屏快照');
    };
    void poll();
    return () => {
      dead = true;
    };
  }, []);

  // —— 键盘 ——
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      const key = e.key.toLowerCase();
      if (e.key === 'Escape') {
        void api.snipCancel();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === 'z' && !e.shiftKey) {
        e.preventDefault();
        setAnnotations((prev) => {
          if (!prev.length) return prev;
          const last = prev[prev.length - 1];
          setRedoStack((r) => [...r, last]);
          return prev.slice(0, -1);
        });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (key === 'y' || (key === 'z' && e.shiftKey))) {
        e.preventDefault();
        setRedoStack((r) => {
          if (!r.length) return r;
          const last = r[r.length - 1];
          setAnnotations((p) => [...p, last]);
          return r.slice(0, -1);
        });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === 's') {
        e.preventDefault();
        void action('save');
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        void action('copy');
        return;
      }
      if (key === 'o' && !e.ctrlKey && !e.metaKey) {
        void runOcr();
        return;
      }
      const t = TOOLS.find((x) => x.key.toLowerCase() === key);
      if (t) setTool(t.id);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // —— 完成捕获：隐藏 UI → 实时抓取选区 → PNG ——
  const grabSelection = useCallback(async (): Promise<string | null> => {
    const cur = selRef.current;
    if (!cur) return null;
    const r = normRect(cur);
    if (r.w < 4 || r.h < 4) return null;
    setCapturing(true); // CSS 隐藏选区框/工具条；标注层保留（像素已合成在屏幕上）
    await new Promise((res) => setTimeout(res, 130));
    try {
      const grabbed = await api.snipGrabRegion({ x: r.x, y: r.y, w: r.w, h: r.h });
      return grabbed.pngBase64;
    } finally {
      setCapturing(false);
    }
  }, []);

  // —— 另存为的默认文件名：截屏-YYYYMMDD-HHMMSS.png（与「保存贴图」落盘的命名同一口径） ——
  const defaultSaveName = useCallback((): string => {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `截屏-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`;
  }, []);

  const action = useCallback(
    async (kind: 'copy' | 'save') => {
      setBusy(true);
      try {
        const png = await grabSelection();
        if (!png) {
          setStatus('请先框选区域');
          return;
        }
        if (kind === 'copy') {
          await api.snipCopyImage(png);
          setStatus('已复制到剪贴板');
          if (!pin) setTimeout(() => void api.snipCancel(), 500);
          return;
        }
        // 另存为：原生对话框打开期间主进程把本覆盖窗藏起来（否则置顶的透明覆盖窗会盖住对话框、点不着），
        // 对话框关掉后再显示。取消 → 留在截图里可以继续操作；保存成功 → 把「已保存」提示停留片刻再退出截图
        const r = await api.snipSaveAs(png, defaultSaveName());
        if (r.ok) {
          setStatus(`已保存：${r.filePath}`);
          if (!pin) setTimeout(() => void api.snipCancel(), 1100);
        } else {
          setStatus('已取消另存 · 截图仍在，可继续标注 / 复制 / 另存（Esc 退出）');
        }
      } catch (e) {
        setStatus('失败：' + String((e as Error).message).slice(0, 120));
      } finally {
        setBusy(false);
      }
    },
    [defaultSaveName, grabSelection, pin],
  );

  const finishWithPin = useCallback(async () => {
    setBusy(true);
    try {
      const png = await grabSelection();
      if (!png) {
        setStatus('请先框选区域');
        return;
      }
      await api.snipFinish({ pngBase64: png, pin: true, noteRelPath: notePath.trim() || undefined });
      setStatus('已贴图 + 已存 截图/');
    } catch (e) {
      setStatus('失败：' + String((e as Error).message).slice(0, 120));
    } finally {
      setBusy(false);
    }
  }, [grabSelection, notePath]);

  const runOcr = useCallback(async () => {
    setBusy(true);
    try {
      const png = await grabSelection();
      if (!png) {
        setStatus('请先框选区域');
        return;
      }
      const r = await api.ocrImage(png);
      await api.clipboard(r.text);
      setOcrText(r.text || '（未识别到文字）');
      setStatus('识别结果已复制到剪贴板');
    } catch (e) {
      setStatus('OCR 失败：' + String((e as Error).message).slice(0, 120));
    } finally {
      setBusy(false);
    }
  }, [grabSelection]);

  // —— 鼠标：选区（新建/移动/缩放）与标注绘制 ——
  const hitHandle = (x: number, y: number, r: Rect): string | null => {
    const tol = 6;
    for (const hnd of HANDLES) {
      const hx = r.x + r.w * hnd.x;
      const hy = r.y + r.h * hnd.y;
      if (Math.abs(x - hx) <= tol && Math.abs(y - hy) <= tol) return `${hnd.x}${hnd.y}`;
    }
    return null;
  };

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const x = e.clientX;
    const y = e.clientY;
    const r = sel ? normRect(sel) : null;
    if (textInput) return;
    if (sel && r && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
      if (tool !== 'select') {
        drawingRef.current = true;
        originRef.current = { x, y };
        pointsRef.current = [{ x, y }];
        if (draftRef.current) draftRef.current.style.visibility = 'visible';
        // 草稿层首笔
        const dctx = draftRef.current?.getContext('2d');
        if (dctx && tool === 'mosaic') {
          const a: Annotation = { tool, color: colorRef.current, size: WIDTHS[widthIdxRef.current], points: [{ x, y }], fill: fillRef.current };
          paintAnnotation(dctx, a);
        }
        return;
      }
      selDragRef.current = { kind: 'move', start: { x, y }, original: r };
      return;
    }
    if (sel && r) {
      const hnd = hitHandle(x, y, r);
      if (hnd) {
        selDragRef.current = { kind: 'resize', start: { x, y }, original: r };
        return;
      }
    }
    selDragRef.current = { kind: 'new', start: { x, y }, original: null };
    setSel({ x0: x, y0: y, x1: x, y1: y });
  };

  const onMouseMove = (e: React.MouseEvent) => {
    const x = e.clientX;
    const y = e.clientY;
    if (!sel) {
      if (guideVRef.current) guideVRef.current.style.left = x + 'px';
      if (guideHRef.current) guideHRef.current.style.top = y + 'px';
      if (hintRef.current) {
        hintRef.current.style.left = x + 18 + 'px';
        hintRef.current.style.top = y + 18 + 'px';
      }
    }
    const drag = selDragRef.current;
    if (drag) {
      if (drag.kind === 'new') {
        setSel({ x0: drag.start.x, y0: drag.start.y, x1: x, y1: y });
        return;
      }
      if (drag.kind === 'move' && drag.original) {
        const dx = x - drag.start.x;
        const dy = y - drag.start.y;
        const o = drag.original;
        setSel({ x0: o.x + dx, y0: o.y + dy, x1: o.x + o.w + dx, y1: o.y + o.h + dy });
        return;
      }
      if (drag.kind === 'resize' && drag.original) {
        const o = drag.original;
        const before = selRef.current ? normRect(selRef.current) : o;
        const hnd = nearestHandle(before, x, y);
        let x0 = o.x;
        let y0 = o.y;
        let x1 = o.x + o.w;
        let y1 = o.y + o.h;
        if (hnd.includes('w')) x0 = x;
        if (hnd.includes('e')) x1 = x;
        if (hnd.includes('n')) y0 = y;
        if (hnd.includes('s')) y1 = y;
        setSel({ x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1) });
        return;
      }
    }
    if (drawingRef.current && originRef.current) {
      // 草稿层实时预览
      const dctx = draftRef.current?.getContext('2d');
      if (!dctx) return;
      dctx.clearRect(0, 0, canvasPxW, canvasPxH);
      pointsRef.current.push({ x, y });
      const a: Annotation = { tool: toolRef.current as Annotation['tool'], color: colorRef.current, size: WIDTHS[widthIdxRef.current], points: [...pointsRef.current], fill: fillRef.current };
      if (a.tool === 'rect' || a.tool === 'ellipse') {
        a.points = [originRef.current, { x, y }];
      }
      if (a.tool === 'mosaic') {
        const last = pointsRef.current[pointsRef.current.length - 2] ?? originRef.current;
        mosaicSegment(dctx, last, { x, y }, widthIdxRef.current, s);
        const a2: Annotation = { ...a, points: [] };
        void a2;
        return;
      }
      paintAnnotation(dctx, a);
    }
  };

  const onMouseUp = () => {
    const drag = selDragRef.current;
    selDragRef.current = null;
    if (drag && drag.kind === 'new') {
      const r = normRect(selRef.current!);
      if (r.w < 4 || r.h < 4) setSel(null);
    }
    if (!drawingRef.current) return;
    drawingRef.current = false;
    const pts = [...pointsRef.current];
    pointsRef.current = [];
    originRef.current = null;
    if (draftRef.current) draftRef.current.style.visibility = 'hidden';
    if (toolRef.current === 'text') return;
    const a: Annotation = { tool: toolRef.current as Annotation['tool'], color: colorRef.current, size: WIDTHS[widthIdxRef.current], points: pts, fill: fillRef.current };
    if ((a.tool === 'rect' || a.tool === 'ellipse') && pts.length >= 2) a.points = [pts[0], pts[pts.length - 1]];
    setAnnotations((prev) => [...prev, a]);
    setRedoStack([]);
    const dctx = draftRef.current?.getContext('2d');
    if (dctx && canvasPxW) dctx.clearRect(0, 0, canvasPxW, canvasPxH);
  };

  const onDoubleClick = useCallback(async () => {
    if (!bg) return;
    setBusy(true);
    try {
      // 双击：全屏复制（旧版 snip_copy_full 语义）
      const grabbed = await api.snipGrabRegion({ x: 0, y: 0, w: bg.width, h: bg.height });
      await api.snipCopyImage(grabbed.pngBase64);
      setStatus('已复制全屏到剪贴板');
    } catch (e) {
      setStatus('失败：' + String((e as Error).message).slice(0, 120));
    } finally {
      setBusy(false);
    }
  }, [bg]);

  const commitText = () => {
    if (!textInput || !textInput.value) {
      setTextInput(null);
      return;
    }
    const a: Annotation = {
      tool: 'text',
      color,
      size: WIDTHS[widthIdx],
      points: [{ x: textInput.x, y: textInput.y }],
      text: textInput.value,
    };
    setAnnotations((prev) => [...prev, a]);
    setRedoStack([]);
    setTextInput(null);
  };

  const rect = sel ? normRect(sel) : null;
  const hasSel = !!rect && rect.w > 4 && rect.h > 4;
  const vw = bg?.width ?? window.innerWidth;
  const vh = bg?.height ?? window.innerHeight;
  const toolbarW = 720;
  const toolbarTop = rect ? (rect.y + rect.h + 12 + 72 > vh ? Math.max(6, rect.y - 84) : rect.y + rect.h + 12) : 0;
  const toolbarLeft = rect ? Math.max(8, Math.min(rect.x + rect.w / 2 - toolbarW / 2, Math.max(8, vw - toolbarW - 10))) : 0;
  const nearestHandle = (r: Rect, x: number, y: number): string => {
    const cx = x < r.x + r.w / 2 ? 'w' : 'e';
    const cy = y < r.y + r.h / 2 ? 'n' : 's';
    return cy + cx;
  };

  if (!bg) {
    return (
      <div className="snip-root">
        <div className="snip-fallback">
          <div>正在捕获屏幕…</div>
          <button onClick={() => void api.snipCancel()}>取消</button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={'snip-root' + (capturing ? ' capturing' : '')}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onDoubleClick={() => void onDoubleClick()}
    >
      <img ref={imgRef} src={`data:image/png;base64,${bg.pngBase64}`} alt="" style={{ display: 'none' }} draggable={false} />
      {/* 两块全屏画布始终挂载（按下即画第一笔时引用必须已就绪），但内容为空时用 visibility 退出合成：
          本应用关闭了硬件加速，空的全屏画布也要整屏合成，是拖动鼠标卡顿的主要来源 */}
      <canvas ref={annRef} className="snip-canvas" width={canvasPxW} height={canvasPxH} style={{ visibility: annotations.length ? 'visible' : 'hidden' }} />
      <canvas ref={draftRef} className="snip-canvas" width={canvasPxW} height={canvasPxH} style={{ visibility: 'hidden' }} />
      {!rect && (
        <>
          <div className="snip-mask" />
          <div ref={guideVRef} className="snip-guide-v" />
          <div ref={guideHRef} className="snip-guide-h" />
          <div ref={hintRef} className="snip-hint">
            拖拽框选 · Esc 取消 · 双击全屏复制
          </div>
        </>
      )}
      {sel && (
        <div
          className={'snip-selection' + (tool === 'select' ? ' movable' : '')}
          style={{ left: rect!.x, top: rect!.y, width: rect!.w, height: rect!.h }}
          title="Enter 复制 · Ctrl+S 另存 · Esc 取消"
        >
          {tool === 'select' &&
            HANDLES.map((hnd, i) => (
              <div key={i} className="snip-handle" style={{ left: `calc(${hnd.x * 100}% - 4px)`, top: `calc(${hnd.y * 100}% - 4px)` }} />
            ))}
        </div>
      )}
      {rect && (
        <div className="snip-size" style={{ left: rect.x, top: Math.max(2, rect.y - 22) }}>
          {Math.round(rect.w)} × {Math.round(rect.h)}
        </div>
      )}
      {textInput && (
        <input
          className="snip-text-input"
          style={{ left: textInput.x, top: textInput.y - 14, color, fontSize: (14 + WIDTHS[widthIdx] * 3) + 'px' }}
          autoFocus
          value={textInput.value}
          placeholder="输入文字后回车"
          onChange={(e) => setTextInput({ ...textInput, value: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitText();
            if (e.key === 'Escape') setTextInput(null);
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onBlur={commitText}
        />
      )}
      {rect && hasSel && (
        <div className="snip-toolbar no-drag" style={{ left: toolbarLeft, top: toolbarTop }} onMouseDown={(e) => e.stopPropagation()}>
          <div className="snip-tools">
            {TOOLS.map((t) => (
              <button key={t.id} className={tool === t.id ? 'active' : ''} title={`${t.label} (${t.key})`} onClick={() => setTool(t.id)}>
                {t.label}
              </button>
            ))}
            <span className="snip-sep" />
            {COLORS.map((c) => (
              <button key={c} className={`snip-color ${color === c ? 'active' : ''}`} style={{ background: c }} onClick={() => setColor(c)} />
            ))}
            <span className="snip-sep" />
            {WIDTHS.map((w, i) => (
              <button key={w} className={`snip-w ${widthIdx === i ? 'active' : ''}`} onClick={() => setWidthIdx(i)}>
                <span style={{ display: 'inline-block', width: w + 2, height: w + 2, borderRadius: '50%', background: 'currentColor' }} />
              </button>
            ))}
            {(tool === 'rect' || tool === 'ellipse') && (
              <label className="snip-fill-toggle">
                <input type="checkbox" checked={fill} onChange={(e) => setFill(e.target.checked)} />
                填充
              </label>
            )}
            <span className="snip-sep" />
            <button title="撤销 (Ctrl+Z)" onClick={() => setAnnotations((prev) => {
              if (!prev.length) return prev;
              const last = prev[prev.length - 1];
              setRedoStack((r) => [...r, last]);
              return prev.slice(0, -1);
            })}>↶</button>
            <button title="重做 (Ctrl+Y)" disabled={!redoStack.length} onClick={() => setRedoStack((r) => {
              if (!r.length) return r;
              const last = r[r.length - 1];
              setAnnotations((p) => [...p, last]);
              return r.slice(0, -1);
            })}>↷</button>
          </div>
          <div className="snip-actions">
            <input className="snip-note-input" placeholder="插入笔记路径（可选）" value={notePath} onChange={(e) => setNotePath(e.target.value)} />
            <label className="snip-pin-toggle">
              <input type="checkbox" checked={pin} onChange={(e) => setPin(e.target.checked)} />
              贴图 (F3 重贴)
            </label>
            <button onClick={() => void runOcr()} disabled={busy} title="识别文字 (O)">识别文字</button>
            <button onClick={() => void finishWithPin()} disabled={busy} title="落 数据目录/截图 + 可选贴图">保存贴图</button>
            <button className="snip-primary" onClick={() => void action('copy')} disabled={busy} title="复制到剪贴板 (Enter)">复制 ✓</button>
            <button onClick={() => void action('save')} disabled={busy} title="另存为 PNG (Ctrl+S)">另存</button>
            <button onClick={() => void api.snipCancel()}>取消 (Esc)</button>
          </div>
          <div className="snip-status">{status ?? '拖拽框选 · 工具快捷键 V/R/E/A/P/H/T/M · 选区内标注 · 边框拖动移动 · 手柄缩放 · 双击全屏复制'}</div>
        </div>
      )}
      {ocrText !== null && (
        <div className="snip-ocr no-drag" onMouseDown={(e) => e.stopPropagation()}>
          <div className="snip-ocr-head">
            识别结果（已复制到剪贴板）
            <span className="spacer" />
            <button onClick={() => setOcrText(null)}>关闭</button>
            {notePath.trim() && (
              <button onClick={() => {
                void api.noteRead(notePath.trim()).then((old) => {
                  void api.noteSave(notePath.trim(), `${old.replace(/\s*$/, '')}\n\n\`\`\`\n${ocrText}\n\`\`\`\n`);
                  setOcrText(null);
                });
              }}>追加到笔记</button>
            )}
          </div>
          <pre className="snip-ocr-body">{ocrText}</pre>
        </div>
      )}
      {status && <div className="snip-msg no-drag">{status}</div>}
    </div>
  );
}
