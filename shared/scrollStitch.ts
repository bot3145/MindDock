// 长截图拼接（纯函数，不依赖 DOM / Electron：HUD 渲染页与单测共用）。
// 约定：一帧 = 逐行的「行签名」，每行签名 = 这一行每隔 SAMPLE 个像素取一个点的 (R+G+B)。
// 画面向下滚动 s 行后：上一帧行 r 的内容出现在新一帧的行 r - s。
// 选区里可能带着固定的表头 / 页脚（每帧同一行内容不变）：先把它们找出来，只在会滚动的区域里找重叠；
// 需要追加的新内容 = 新一帧滚动区的最后 s 行。

export const STITCH_SAMPLE = 6; // 行内采样步长（像素）
/** 两帧同一行的差异小于它 → 视为固定行（表头 / 页脚 / 空白边） */
const STATIC_ROW_DIFF = 8;
/** 认定重叠的平均每采样点差异上限 */
export const MATCH_DIFF = 26;
/** 两帧滚动区底部的差异低于它 = 没滚动（只有光标闪烁之类的小变化） */
const NO_SCROLL_DIFF = 10;
const MIN_SCROLL_AREA = 24;
/** 用于找重叠的条带高度（行） */
const BAND = 100;

export type RowSig = Int32Array;

/** 一行的签名 */
export function rowSig(data: Uint8ClampedArray, y: number, width: number, sample = STITCH_SAMPLE): RowSig {
  const n = Math.ceil(width / sample);
  const out = new Int32Array(n);
  const row = y * width * 4;
  for (let i = 0, x = 0; i < n; i++, x += sample) {
    out[i] = data[row + x * 4]! + data[row + x * 4 + 1]! + data[row + x * 4 + 2]!;
  }
  return out;
}

/** 整帧的行签名（RGBA 像素数据） */
export function frameRows(data: Uint8ClampedArray, width: number, height: number, sample = STITCH_SAMPLE): RowSig[] {
  const rows: RowSig[] = [];
  for (let y = 0; y < height; y++) rows.push(rowSig(data, y, width, sample));
  return rows;
}

function rowDiff(a: RowSig | undefined, b: RowSig | undefined): number {
  if (!a || !b || a.length !== b.length) return 255 * 3;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i]! - b[i]!);
  return s / a.length;
}

/** 条带平均差异 */
function bandDiff(prev: RowSig[], next: RowSig[], a: number, b: number, len: number): number {
  let s = 0;
  for (let i = 0; i < len; i++) s += rowDiff(prev[a + i], next[b + i]);
  return s / len;
}

/** 条带里有没有足够的内容（整条都是同一色 = 空白，重叠位置不可信） */
function bandHasInk(rows: RowSig[], a: number, len: number): boolean {
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let i = 0; i < len; i++) {
    const r = rows[a + i];
    if (!r) continue;
    for (let k = 0; k < r.length; k += 3) {
      sum += r[k]!;
      sumSq += r[k]! * r[k]!;
      n++;
    }
  }
  if (n < 8) return false;
  const mean = sum / n;
  return sumSq / n - mean * mean > 144; // 标准差 > 12
}

export interface ScrollMatch {
  /** 新一帧相对上一帧向下滚动的行数（= 需要追加的新内容行数） */
  offset: number;
  /** 重叠处的平均差异（越小越可信） */
  diff: number;
  /** 选区顶部固定不动的行数（表头） */
  staticTop: number;
  /** 选区底部固定不动的行数（页脚） */
  staticBottom: number;
}

/** 在「上一帧 → 新一帧」之间找滚动量；找不到可信的重叠返回 null（画面没滚动 / 滚动太多 / 整体变了） */
export function findScrollOffset(prev: RowSig[], next: RowSig[], maxDiff = MATCH_DIFF): ScrollMatch | null {
  const n = prev.length;
  if (n !== next.length || n < MIN_SCROLL_AREA * 2) return null;
  // 顶部 / 底部的固定行：两帧里同一行几乎一样（各最多占 40%，免得「没滚动」时把整帧都当成表头）
  const cap = Math.floor(n * 0.4);
  let top = 0;
  while (top < cap && rowDiff(prev[top], next[top]) < STATIC_ROW_DIFF) top++;
  let bottom = 0;
  while (bottom < cap - top && rowDiff(prev[n - 1 - bottom], next[n - 1 - bottom]) < STATIC_ROW_DIFF) bottom++;
  const area = n - top - bottom; // 会滚动的行数
  const bandLen = Math.min(BAND, Math.floor(area / 2));
  if (area - bandLen < 1) return null;
  const end = n - bottom; // 滚动区的最后一行（不含）
  const b0 = end - bandLen; // 主条带在上一帧里的起点（滚动区底部）
  if (!bandHasInk(prev, b0, bandLen)) return null; // 上一帧底部是空白：重叠位置不可信

  // 先排除「没滚动」：两帧滚动区底部几乎一样，只是光标闪烁 / 计时器跳字这类小变化。不先排除的话，
  // 大片纯色、字很稀的画面里随便挪一两行都能「对上」（纯色占了大头，平均差异很小），凭空拼出一条重复内容
  const still = bandDiff(prev, next, b0, b0, bandLen);
  if (still < NO_SCROLL_DIFF) return null;

  // 第一遍：只用间隔开的两行粗筛每个滚动量的差异（便宜）
  const coarse: { s: number; d: number }[] = [];
  for (let s = 1; s + bandLen <= area; s++) {
    if (b0 - s < top) break; // 再往上就越过表头了
    const d = rowDiff(prev[end - 1], next[end - 1 - s]) + rowDiff(prev[Math.max(b0, end - 24)], next[Math.max(b0, end - 24) - s]);
    coarse.push({ s, d });
  }
  if (coarse.length === 0) return null;
  coarse.sort((a, b) => a.d - b.d || a.s - b.s);

  // 第二遍：粗筛最好的几个候选用整条带复核（空白行多的时候单行容易误配），再取差异最小者
  let bestOffset = 0;
  let bestDiff = Infinity;
  for (const c of coarse.slice(0, 8)) {
    const s = c.s;
    let diff = bandDiff(prev, next, b0, b0 - s, bandLen);
    const b1 = b0 - bandLen; // 更靠上的第二条带交叉验证
    if (b1 - s >= top) diff = (diff + bandDiff(prev, next, b1, b1 - s, bandLen)) / 2;
    if (diff < bestDiff - 1e-9) {
      bestDiff = diff;
      bestOffset = s;
    }
  }
  // 对上的位置必须明显好于「没动」的位置，否则宁可不拼（漏一帧下次按两倍滚动量还能接上；拼错一帧图就坏了）
  if (!bestOffset || bestDiff > maxDiff || bestDiff >= still) return null;
  return { offset: bestOffset, diff: Math.round(bestDiff * 10) / 10, staticTop: top, staticBottom: bottom };
}

/** 新一帧里需要追加到长图上的那一竖条（像素坐标） */
export function appendedRows(frameHeight: number, m: ScrollMatch): { y: number; height: number } {
  return { y: frameHeight - m.staticBottom - m.offset, height: m.offset };
}

/** 长图高度上限（像素）：到了就停止追加，提示用户保存 */
export const MAX_STITCH_HEIGHT = 30000;
