// Dock 冰蓝玻璃底板 · 取样与合成（对照 binglan.win 演示视频重做）
//
// 为什么放在主进程：卡片窗口是透明 BrowserWindow，页面里的 backdrop-filter 只能模糊「页面自身」
// 的内容，摸不到桌面壁纸；系统亚克力（setBackgroundMaterial）作用于整个直角窗口，套不到圆角胶囊上。
//
// 做法（与 Windows Acrylic 的 Tint / Luminosity 同一思路）：
//   1. 取系统壁纸，裁出「底板正下方那块」（按底板所在显示器、填充模式折算）；
//   2. 缩小 + 三轮盒式模糊（近似高斯）——强模糊，只留下壁纸的大致明暗和色相；
//   3. 与冰蓝白着色混合：成品 = 模糊壁纸 × (1 − a) + 着色 × a。
//      a 取得较大，所以无论壁纸深浅，底板都是明亮的冰蓝玻璃；壁纸只透出淡淡的色相变化。
// 本应用关闭了硬件加速（main.ts），合成在主进程用 CPU 做；取样图只有一两百像素宽，
// 带缓存 + 同参数请求合并，不会随悬停反复计算。
import { BrowserWindow, nativeImage, screen } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

/** 取样图缩小倍数 */
const DOWNSCALE = 3;
/** 盒式模糊半径序列（作用在缩小图上；三轮叠加后约等于 18px 的高斯模糊） */
const BLUR_RADII = [6, 6, 5];
/** 冰蓝白着色：浅色主题偏白，深色主题略深一档，但都是明亮的冰蓝玻璃 */
const TINT = {
  light: { r: 236, g: 246, b: 255, a: 0.8 },
  dark: { r: 206, g: 224, b: 242, a: 0.76 },
} as const;

export interface PlateRequest {
  /** 底板左上角相对窗口客户区的位置（CSS px） */
  left: number;
  top: number;
  w: number;
  h: number;
  theme: 'light' | 'dark';
}
export interface PlateResult {
  ok: boolean;
  url: string | null;
  /** 底板在屏幕上的物理像素矩形（诊断 / 实拍核对用） */
  screenRect: { x: number; y: number; w: number; h: number } | null;
}

interface Entry { key: string; dataUrl: string }
let entry: Entry | null = null;
let inflight: Promise<Entry | null> | null = null;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** 注册表里的壁纸路径（HKCU\Control Panel\Desktop → Wallpaper） */
function wallpaperFromRegistry(): string | null {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Control Panel\\Desktop', '/v', 'Wallpaper'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const m = /Wallpaper\s+REG_SZ\s+(.+)/.exec(out);
    const p = m ? m[1].trim() : '';
    return p && fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

/** 壁纸文件：优先注册表值；拿不到时退回 Windows 的转码壁纸缓存 */
function resolveWallpaperFile(): string | null {
  const reg = wallpaperFromRegistry();
  if (reg) return reg;
  const fallback = path.join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper');
  try {
    return fs.existsSync(fallback) ? fallback : null;
  } catch {
    return null;
  }
}

/** 盒式模糊（原地修改）：横向一趟 + 纵向一趟，滑动窗口累加 */
function boxBlur(data: Uint8ClampedArray, w: number, h: number, radius: number): void {
  const tmp = new Uint8ClampedArray(data.length);
  const div = radius * 2 + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    let r = 0, g = 0, b = 0;
    for (let x = -radius; x <= radius; x++) {
      const i = row + clamp(x, 0, w - 1) * 4;
      r += data[i]; g += data[i + 1]; b += data[i + 2];
    }
    for (let x = 0; x < w; x++) {
      const o = row + x * 4;
      tmp[o] = r / div; tmp[o + 1] = g / div; tmp[o + 2] = b / div; tmp[o + 3] = 255;
      const ai = row + clamp(x + radius + 1, 0, w - 1) * 4;
      const ri = row + clamp(x - radius, 0, w - 1) * 4;
      r += data[ai] - data[ri];
      g += data[ai + 1] - data[ri + 1];
      b += data[ai + 2] - data[ri + 2];
    }
  }
  for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0;
    for (let y = 0; y <= radius; y++) {
      const i = clamp(y, 0, h - 1) * w * 4 + x * 4;
      r += tmp[i]; g += tmp[i + 1]; b += tmp[i + 2];
    }
    for (let y = 0; y < h; y++) {
      const o = y * w * 4 + x * 4;
      data[o] = r / div; data[o + 1] = g / div; data[o + 2] = b / div; data[o + 3] = 255;
      const ai = clamp(y + radius + 1, 0, h - 1) * w * 4 + x * 4;
      const ri = clamp(y - radius, 0, h - 1) * w * 4 + x * 4;
      r += tmp[ai] - tmp[ri];
      g += tmp[ai + 1] - tmp[ri + 1];
      b += tmp[ai + 2] - tmp[ri + 2];
    }
  }
}

/** 生成底板图：模糊壁纸 + 冰蓝白着色 → PNG dataURL；拿不到壁纸时 url 为 null（渲染层用纯色兜底） */
export function renderWallpaperPlate(win: BrowserWindow, req: PlateRequest): Promise<PlateResult> {
  // 客户区相对位置 → 屏幕逻辑坐标（DIP），由主进程换算，避免依赖 window.screenX
  // （混合缩放的多屏下它的口径不一致）
  const cb = win.getContentBounds();
  const rect = { x: cb.x + req.left, y: cb.y + req.top, width: req.w, height: req.h };
  let scale = 1;
  let bx = 0;
  let by = 0;
  let physW = 0;
  let physH = 0;
  let screenRect: PlateResult['screenRect'] = null;
  try {
    // 取底板中心点所在的显示器（与 Dock 跟随光标显示器的定位口径一致）
    const d = screen.getDisplayNearestPoint({ x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) });
    scale = d.scaleFactor;
    bx = d.bounds.x;
    by = d.bounds.y;
    physW = Math.round(d.bounds.width * scale);
    physH = Math.round(d.bounds.height * scale);
    const p = screen.dipToScreenPoint({ x: rect.x, y: rect.y });
    screenRect = { x: p.x, y: p.y, w: Math.round(rect.width * scale), h: Math.round(rect.height * scale) };
  } catch {
    /* 诊断信息拿不到不影响出图 */
  }
  if (!physW || !physH) {
    const d = screen.getPrimaryDisplay();
    scale = d.scaleFactor;
    physW = Math.round(d.bounds.width * scale);
    physH = Math.round(d.bounds.height * scale);
  }

  const file = resolveWallpaperFile();
  if (!file) return Promise.resolve({ ok: false, url: null, screenRect });
  let mtime = 0;
  try { mtime = Math.round(fs.statSync(file).mtimeMs); } catch { /* 取不到就按 0 缓存 */ }
  const key = [
    file, mtime, req.theme, scale, physW, physH,
    Math.round(rect.x - bx), Math.round(rect.y - by), Math.round(rect.width), Math.round(rect.height),
  ].join('|');
  if (entry && entry.key === key) return Promise.resolve({ ok: true, url: entry.dataUrl, screenRect });
  const run = inflight ?? new Promise<Entry | null>((resolve) => {
    try {
      const img = nativeImage.createFromPath(file);
      if (img.isEmpty()) { resolve(null); return; }
      const full = img.getSize();
      // 壁纸按「填充」铺满该显示器：折算出底板矩形在壁纸原图里的对应区域
      const cover = Math.max(physW / full.width, physH / full.height);
      const ox = (full.width * cover - physW) / 2;
      const oy = (full.height * cover - physH) / 2;
      const cx = clamp(Math.round(((rect.x - bx) * scale + ox) / cover), 0, full.width - 8);
      const cy = clamp(Math.round(((rect.y - by) * scale + oy) / cover), 0, full.height - 8);
      const cw = clamp(Math.round((rect.width * scale) / cover), 8, full.width - cx);
      const ch = clamp(Math.round((rect.height * scale) / cover), 8, full.height - cy);
      const small = img.crop({ x: cx, y: cy, width: cw, height: ch }).resize({ width: Math.max(24, Math.round(req.w / DOWNSCALE)) });
      if (small.isEmpty()) { resolve(null); return; }
      const size = small.getSize();
      const src = small.toBitmap(); // BGRA：Windows/Electron 的位图内存顺序是 B,G,R,A
      const w = size.width, h = size.height;
      const px = new Uint8ClampedArray(w * h * 4);
      const stride = Math.floor(src.length / h); // toBitmap 可能带行尾填充
      for (let y = 0; y < h; y++) {
        const row = y * stride;
        for (let x = 0; x < w; x++) {
          const s = row + x * 4;
          const d = (y * w + x) * 4;
          // 转成 RGBA 再着色：toBitmap 给的是 BGRA，直接当 RGBA 用会把冰蓝涂成米橘色
          px[d] = src[s + 2];
          px[d + 1] = src[s + 1];
          px[d + 2] = src[s];
          px[d + 3] = src[s + 3];
        }
      }
      for (const r of BLUR_RADII) boxBlur(px, w, h, r);
      // 与冰蓝白着色混合
      const tint = TINT[req.theme];
      for (let i = 0; i < px.length; i += 4) {
        px[i] = px[i] * (1 - tint.a) + tint.r * tint.a;
        px[i + 1] = px[i + 1] * (1 - tint.a) + tint.g * tint.a;
        px[i + 2] = px[i + 2] * (1 - tint.a) + tint.b * tint.a;
      }
      // createFromBitmap 同样按 BGRA 解释，所以写回前再转一次
      for (let i = 0; i < px.length; i += 4) {
        const r = px[i];
        px[i] = px[i + 2];
        px[i + 2] = r;
      }
      const out = nativeImage.createFromBitmap(Buffer.from(px.buffer, px.byteOffset, px.byteLength), { width: w, height: h });
      if (out.isEmpty()) { resolve(null); return; }
      const e: Entry = { key, dataUrl: 'data:image/png;base64,' + out.toPNG().toString('base64') };
      entry = e;
      resolve(e);
    } catch {
      resolve(null);
    }
  }).finally(() => { inflight = null; });
  inflight = run;
  return run.then((e) => ({ ok: !!e, url: e ? e.dataUrl : null, screenRect }));
}

/** 供诊断：当前缓存 key */
export function wallpaperPlateCacheKey(): string | null {
  return entry ? entry.key : null;
}
