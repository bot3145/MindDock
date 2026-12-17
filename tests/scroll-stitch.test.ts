// 长截图拼接（shared/scrollStitch）：用合成画面验证「找滚动量 + 追加新行」——
// 普通滚动、带固定表头 / 页脚、带空白行、没滚动、滚太多、内容重复时的判定。
import { describe, it, expect } from 'vitest';
import { appendedRows, findScrollOffset, frameRows, rowSig, type RowSig } from '../shared/scrollStitch';

// 合成画面：第 c 行「内容行」的像素由内容行号决定（每行内容都不一样，且行内有横向纹理）
const W = 60;
const H = 200;
const HEADER = 12; // 固定表头行数
const FOOTER = 10; // 固定页脚行数

function contentPixel(c: number, x: number): [number, number, number] {
  const v = (c * 7919 + x * 131 + ((c * x) % 97)) % 256;
  return [v, (v * 3 + c) % 256, (v + x * 7) % 256];
}

/** 生成一帧的像素：顶部 HEADER 行表头、底部 FOOTER 行页脚，中间是内容行 [offset, offset + 中间高度) */
function frameAt(offset: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(W * H * 4);
  const put = (y: number, x: number, rgb: [number, number, number]) => {
    const i = (y * W + x) * 4;
    data[i] = rgb[0];
    data[i + 1] = rgb[1];
    data[i + 2] = rgb[2];
    data[i + 3] = 255;
  };
  const mid = H - HEADER - FOOTER;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (y < HEADER) put(y, x, [200 + (x % 20), 40, 40]); // 固定表头
      else if (y >= H - FOOTER) put(y, x, [30, 30, 180 + (x % 30)]); // 固定页脚
      else put(y, x, contentPixel(offset + (y - HEADER), x));
    }
  }
  return data;
}

const rowsAt = (offset: number): RowSig[] => frameRows(frameAt(offset), W, H);

describe('findScrollOffset（长截图找重叠）', () => {
  it('普通滚动：滚动量 = 新内容行数，追加的是新一帧底部那一条（不含页脚）', () => {
    const prev = rowsAt(0);
    const next = rowsAt(37);
    const m = findScrollOffset(prev, next)!;
    expect(m).not.toBeNull();
    expect(m.offset).toBe(37);
    expect(m.staticTop).toBeGreaterThanOrEqual(HEADER - 2);
    expect(m.staticBottom).toBeGreaterThanOrEqual(FOOTER - 2);
    const strip = appendedRows(H, m);
    // 追加条 = 新一帧滚动区的最后 37 行 = 内容行 [mid - 37, mid)
    expect(strip.height).toBe(37);
    expect(strip.y + strip.height).toBe(H - m.staticBottom);
  });

  it('连续多帧：三帧拼起来等于整段内容', () => {
    let prev = rowsAt(0);
    let total = 0;
    for (const off of [50, 130]) {
      const m = findScrollOffset(prev, rowsAt(off))!;
      expect(m).not.toBeNull();
      total += m.offset;
      prev = rowsAt(off);
    }
    expect(total).toBe(130);
  });

  it('画面没滚动（完全一样）/ 只有一点点无关变化：判定为没接上，不追加', () => {
    const prev = rowsAt(0);
    expect(findScrollOffset(prev, rowsAt(0))).toBeNull();
    const data = frameAt(0);
    // 表头上改一个像素（相当于光标闪烁）
    data[(2 * W + 3) * 4] = 0;
    expect(findScrollOffset(prev, frameRows(data, W, H))).toBeNull();
  });

  it('滚动太多（超过选区滚动区的一半）：判定为没接上', () => {
    const prev = rowsAt(0);
    expect(findScrollOffset(prev, rowsAt(120))).toBeNull();
  });

  it('新一帧整帧空白（比如画面切到了空白页）：不认为发生了滚动', () => {
    const prev = rowsAt(0);
    const data = new Uint8ClampedArray(W * H * 4).fill(255); // 整帧白底
    const next = frameRows(data, W, H);
    expect(findScrollOffset(prev, next)).toBeNull();
  });

  it('行签名：同一行数据相同 → 签名相同；不同行 → 不同', () => {
    const a = frameAt(0);
    const b = frameAt(0);
    expect(Array.from(rowSig(a, 40, W))).toEqual(Array.from(rowSig(b, 40, W)));
    expect(Array.from(rowSig(a, 40, W))).not.toEqual(Array.from(rowSig(a, 41, W)));
  });

  // —— 稀疏画面（白底 + 细字，真实网页 / 编辑器的大致形态）：纯色占大头，最容易被「假对上」 ——
  const SW = 300;
  const SH = 240;
  const LINE = 20; // 行高
  const GLYPH = 12; // 字高
  /** 第 c 行文字：白底上按行号撒的深色字点（每行内容不同），行间留白 */
  function textFrame(offset: number, mark?: { y: number; x: number }): Uint8ClampedArray {
    const data = new Uint8ClampedArray(SW * SH * 4).fill(255);
    const dark = (y: number, x: number) => {
      const i = (y * SW + x) * 4;
      data[i] = 30;
      data[i + 1] = 30;
      data[i + 2] = 30;
    };
    for (let c = Math.floor(offset / LINE); c * LINE < offset + SH; c++) {
      for (let g = 0; g < GLYPH; g++) {
        for (let k = 0; k < 22; k++) {
          const x = 8 + ((c * 977 + g * 131 + k * 53) % (SW - 16));
          dark(c * LINE - offset + g, x);
        }
      }
    }
    if (mark) {
      for (let g = 0; g < GLYPH; g++) dark(mark.y + g, mark.x); // 一个「光标」
    }
    return data;
  }
  const textRows = (offset: number, mark?: { y: number; x: number }): RowSig[] => frameRows(textFrame(offset, mark), SW, SH);

  it('稀疏画面：两帧完全一样 / 只差一个光标闪烁 → 没滚动，不追加', () => {
    const prev = textRows(0);
    expect(findScrollOffset(prev, textRows(0))).toBeNull();
    expect(findScrollOffset(prev, textRows(0, { y: 150, x: 100 }))).toBeNull();
    // 带光标的那一帧是上一帧、不带的是新一帧：同样不算滚动
    expect(findScrollOffset(textRows(0, { y: 150, x: 100 }), prev)).toBeNull();
  });

  it('稀疏画面：真的滚了 → 滚动量准确，连续几帧累计正确', () => {
    let prev = textRows(0);
    let total = 0;
    for (const off of [80, 160, 240]) {
      const m = findScrollOffset(prev, textRows(off))!;
      expect(m).not.toBeNull();
      expect(m.offset).toBe(off - total);
      total += m.offset;
      prev = textRows(off);
    }
    expect(total).toBe(240);
  });
});
