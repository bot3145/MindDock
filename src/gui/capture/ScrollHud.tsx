// 长截图 HUD（屏幕一角的小窗，v4.4 起不抢焦点；v4.5 加实时预览与自动滚动控制）：主进程定时推来「选区矩形」的帧
// （snip:scroll-frame），这里按行签名找上一帧 / 新一帧的重叠、把新滚出来的内容增量拼到画布上；右侧预览实时显示已拼接
// 的长图。完成时合成 PNG → scroll_finish 落 数据目录/截图/。找重叠的算法在 shared/scrollStitch（纯函数，有单测）；
// 帧的抓取、指纹去重、自动滚动都在主进程。
// 旧版在这里每来一帧就对整张画布重算全部行签名，图越长越卡；现在只算新一帧，画布只读追加处那一小条。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../ipc';
import { appendedRows, findScrollOffset, frameRows, MAX_STITCH_HEIGHT, type RowSig } from '../../../shared/scrollStitch';

interface Frame {
  pngBase64: string;
  index: number;
}

interface Stitch {
  canvas: HTMLCanvasElement;
  width: number;
  height: number; // 已拼接的高度（物理像素）
  frameHeight: number;
  prevRows: RowSig[]; // 上一帧的行签名
}

/** 主进程推来的自动滚动状态 */
interface AutoState {
  auto: boolean;
  paused: boolean;
  reason: string | null;
}

const MAX_MESSAGE = `已达到长度上限（${MAX_STITCH_HEIGHT}px），请点「完成保存」`;
const NO_MATCH_MESSAGE = '没接上：请小步滚动（每次不超过选区高度的一半），并确认框住的是会滚动的内容';

/** 拼接决定日志（排障 / 真机 E2E 用：每来一帧记一条，只留最近 200 条；不参与界面） */
const LOG: Record<string, unknown>[] = [];
declare global {
  interface Window {
    __scrollHudLog?: Record<string, unknown>[];
  }
}
const log = (row: Record<string, unknown>): void => {
  LOG.push({ t: Date.now(), ...row });
  if (LOG.length > 200) LOG.splice(0, LOG.length - 200);
};
if (typeof window !== 'undefined') window.__scrollHudLog = LOG;

function hintOf(a: AutoState): string {
  if (!a.auto) return '手动滚动：到目标窗口里滚动即可自动拼接';
  if (!a.paused) return '自动滚动中 · 鼠标在选区里动即暂停 · 滚到底自动保存';
  if (a.reason === 'mouse') return '鼠标在选区里：已暂停自动滚动（手动滚动照样拼接），点「继续」接着自动滚';
  if (a.reason === 'blocked') return '选区被其它窗口挡住了：把挡住的窗口移开，再点「继续」';
  if (a.reason === 'stalled') return '画面没有滚动：确认框住的是会滚动的内容，或手动滚动';
  if (a.reason === 'stitch') return '自动滚动没接上：已暂停，请手动小步滚动，或重新框选更高的区域';
  return '已暂停：可手动滚动，或点「继续」';
}

export function ScrollHud(): React.ReactElement {
  const stitchRef = useRef<Stitch | null>(null);
  const decodeRef = useRef<HTMLCanvasElement | null>(null); // 复用：解码每一帧并取像素
  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const busyRef = useRef(false);
  const savingRef = useRef(false);
  const framesRef = useRef(0); // 已拼上的帧数
  const pushedRef = useRef(0); // 主进程推来的帧数（含首帧）
  const missRef = useRef(0); // 连续对不上的帧数
  const autoRef = useRef<AutoState>({ auto: true, paused: false, reason: null });
  const [height, setHeight] = useState(0);
  const [frames, setFrames] = useState(0);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');
  const [auto, setAuto] = useState<AutoState>({ auto: true, paused: false, reason: null });
  const msgTimer = useRef<number | null>(null);

  const flash = useCallback((m: string, ms = 3200) => {
    setMsg(m);
    if (msgTimer.current) window.clearTimeout(msgTimer.current);
    msgTimer.current = window.setTimeout(() => setMsg(''), ms);
  }, []);

  /** 右侧预览：把已拼接的长图等比缩进预览框（顶部对齐，看得到现在拼到哪） */
  const drawPreview = useCallback((st: Stitch) => {
    const c = previewRef.current;
    if (!c) return;
    const cw = c.clientWidth;
    const ch = c.clientHeight;
    if (!cw || !ch) return;
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(cw * dpr);
    const ph = Math.round(ch * dpr);
    if (c.width !== pw || c.height !== ph) {
      c.width = pw;
      c.height = ph;
    }
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    const s = Math.min(cw / st.width, ch / st.height);
    const dw = st.width * s;
    const dh = st.height * s;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(st.canvas, (cw - dw) / 2, 0, dw, dh);
  }, []);

  const handleFrame = useCallback(
    async (pngBase64: string) => {
      if (busyRef.current || savingRef.current) return;
      busyRef.current = true;
      pushedRef.current++;
      try {
        const img = new Image();
        img.src = `data:image/png;base64,${pngBase64}`;
        await img.decode();
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        if (!decodeRef.current) decodeRef.current = document.createElement('canvas');
        const fc = decodeRef.current;
        if (fc.width !== w || fc.height !== h) {
          fc.width = w;
          fc.height = h;
        }
        const fctx = fc.getContext('2d', { willReadFrequently: true });
        if (!fctx) throw new Error('无法创建画布');
        fctx.drawImage(img, 0, 0);
        const rows = frameRows(fctx.getImageData(0, 0, w, h).data, w, h);

        let st = stitchRef.current;
        if (!st || st.width !== w || st.frameHeight !== h) {
          // 首帧（或选区尺寸变了）：画布 = 这一帧
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          canvas.getContext('2d')!.drawImage(img, 0, 0);
          stitchRef.current = st = { canvas, width: w, height: h, frameHeight: h, prevRows: rows };
          framesRef.current = 1;
          setFrames(1);
          setHeight(h);
          drawPreview(st);
          log({ what: 'first', w, h });
          return;
        }
        if (st.height >= MAX_STITCH_HEIGHT) {
          flash(MAX_MESSAGE);
          return;
        }
        const m = findScrollOffset(st.prevRows, rows);
        if (!m) {
          // 画面变了但对不上：多半是滚得太快（超过选区高度的一半），或框选的是不滚动的区域。
          // 平滑滚动动画没停稳时抓到的半路帧也会对不上，所以连续两帧对不上才算数
          missRef.current++;
          log({ what: 'miss', w, h, miss: missRef.current });
          const a = autoRef.current;
          if (a.auto && !a.paused) {
            if (missRef.current >= 2) {
              // 自动滚动一步跨过了选区能对上的范围：先停下自动滚动（本次会话），交给用户手动小步滚
              void api.scrollPause('stitch');
              flash('自动滚动没接上：已暂停，请手动小步滚动，或重新框选更高的区域', 6000);
            }
          } else {
            flash(NO_MATCH_MESSAGE);
          }
          return;
        }
        const { y, height: newRows } = appendedRows(h, m);
        if (newRows <= 0 || y < 0 || y + newRows > h) return;
        if (st.height + newRows > MAX_STITCH_HEIGHT) {
          flash(MAX_MESSAGE);
          return;
        }
        // 画布加高，只把新一滚出来的那一竖条接到底部
        const grown = document.createElement('canvas');
        grown.width = w;
        grown.height = st.height + newRows;
        const gctx = grown.getContext('2d')!;
        gctx.drawImage(st.canvas, 0, 0);
        gctx.drawImage(fc, 0, y, w, newRows, 0, st.height, w, newRows);
        st.canvas = grown;
        st.height += newRows;
        st.prevRows = rows;
        missRef.current = 0;
        framesRef.current++;
        setFrames(framesRef.current);
        setHeight(st.height);
        drawPreview(st);
        log({ what: 'append', offset: m.offset, diff: m.diff, newRows, height: st.height, frames: framesRef.current });
      } catch (e) {
        flash('拼接出错：' + String((e as Error).message));
      } finally {
        busyRef.current = false;
      }
    },
    [drawPreview, flash],
  );

  const stop = useCallback(
    async (save: boolean) => {
      const st = stitchRef.current;
      if (save) {
        if (!st || savingRef.current) return;
        savingRef.current = true;
        setSaving(true);
        setMsg('正在保存…');
        try {
          // 一帧都没拼上时保存首帧；拼上了保存整张长图
          const png = st.canvas.toDataURL('image/png').split(',')[1] ?? '';
          await api.scrollFinish(png); // 主进程落盘后关闭本窗口，并在主界面提示保存位置
          return;
        } catch (e) {
          setMsg('保存失败：' + String((e as Error).message));
          savingRef.current = false;
          setSaving(false);
          return;
        }
      }
      await api.scrollStop();
    },
    [],
  );

  /** 主进程滚到底了：合成整张长图保存。若主进程推了好多帧、这里却一帧都没接上，就别存一张只有首帧的图 ——
   *  停下自动滚动（本次会话）交给用户接手 */
  const onAutoFinish = useCallback(() => {
    const st = stitchRef.current;
    if (pushedRef.current > 1 && (!st || st.height <= st.frameHeight)) {
      void api.scrollPause('stitch');
      flash('已滚到底，但自动滚动没接上：请手动小步滚动，或重新框选更高的区域', 6000);
      return;
    }
    setMsg('已滚到底，正在保存…');
    void stop(true);
  }, [flash, stop]);

  // 页面就绪后告诉主进程：补发首帧、显示窗口、开始定时抓取
  useEffect(() => {
    const off = window.api.onEvent((ev) => {
      if (ev.channel === 'snip:scroll-frame') {
        const p = (ev.payload ?? {}) as Frame;
        void handleFrame(p.pngBase64);
      } else if (ev.channel === 'snip:scroll-auto') {
        const p = (ev.payload ?? {}) as AutoState;
        autoRef.current = { auto: !!p.auto, paused: !!p.paused, reason: p.reason ?? null };
        setAuto({ ...autoRef.current });
      } else if (ev.channel === 'snip:scroll-finish') {
        onAutoFinish();
      }
    }, ['snip:scroll-frame', 'snip:scroll-auto', 'snip:scroll-finish']);
    void api.scrollReady();
    return () => {
      off();
      if (msgTimer.current) window.clearTimeout(msgTimer.current);
    };
  }, [handleFrame, onAutoFinish]);

  // 本窗口被点过（有焦点）时 Esc = 取消；平时焦点留在目标窗口上，用「取消」按钮
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void stop(false);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [stop]);

  return (
    <div className="scrollhud no-drag">
      <div className="scrollhud-main">
        <div className="scrollhud-row">
          <span className={'scrollhud-dot' + (auto.auto && !auto.paused ? '' : ' idle')} />
          <span className="scrollhud-label">长截图</span>
          <span className="scrollhud-stat">{height > 0 ? `${height}px · ${frames} 帧` : '等待首帧…'}</span>
        </div>
        <div className="scrollhud-hint">{hintOf(auto)}</div>
        <div className="scrollhud-row scrollhud-buttons">
          <button onClick={() => void stop(true)} disabled={saving || height === 0}>
            {saving ? '保存中…' : '完成保存'}
          </button>
          <button onClick={() => void stop(false)}>取消</button>
          {auto.auto && auto.paused && (
            <button className="scrollhud-primary" title="继续自动滚动" onClick={() => void api.scrollResume()}>
              继续
            </button>
          )}
          {auto.auto && !auto.paused && (
            <button title="暂停自动滚动（手动滚动照样拼接）" onClick={() => void api.scrollPause('user')}>
              暂停
            </button>
          )}
          <button
            title="自动向下滚动（鼠标在选区里动即暂停，滚到底自动保存）；关闭后只在手动滚动时拼接。下次长截图沿用此设置"
            onClick={() => void api.scrollSetAuto(!auto.auto)}
          >
            自动滚动：{auto.auto ? '开' : '关'}
          </button>
        </div>
        {msg && <div className="scrollhud-msg">{msg}</div>}
      </div>
      <canvas ref={previewRef} className="scrollhud-preview" title="已拼接内容的预览" />
    </div>
  );
}
