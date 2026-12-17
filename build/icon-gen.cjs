"use strict";

// .buildtmp/icon-gen.ts
var zlib = require("zlib");
var fs = require("fs");
var SIZE = 512;
var SS = 4;
var W = SIZE * SS;
var canvas = Array.from({ length: W }, () => Array.from({ length: W }, () => [0, 0, 0, 0]));
function blend(dst, src) {
  const a = src[3];
  if (a >= 1) {
    dst[0] = src[0];
    dst[1] = src[1];
    dst[2] = src[2];
    dst[3] = 1;
    return;
  }
  const da = dst[3] * (1 - a) + a;
  if (da <= 0) return;
  dst[0] = (src[0] * a + dst[0] * dst[3] * (1 - a)) / da;
  dst[1] = (src[1] * a + dst[1] * dst[3] * (1 - a)) / da;
  dst[2] = (src[2] * a + dst[2] * dst[3] * (1 - a)) / da;
  dst[3] = da;
}
function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.max(x0 + r, Math.min(x, x1 - r));
  const cy = Math.max(y0 + r, Math.min(y, y1 - r));
  const inCornerZone = (x < x0 + r || x > x1 - r) && (y < y0 + r || y > y1 - r);
  if (!inCornerZone) return true;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
function inCircle(x, y, cx, cy, r) {
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
function inSeg(x, y, x0, y0, x1, y1, halfW) {
  const dx = x1 - x0, dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((x - x0) * dx + (y - y0) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const px = x0 + t * dx, py = y0 + t * dy;
  return (x - px) ** 2 + (y - py) ** 2 <= halfW * halfW;
}
var PAD = 40;
var RAD = 116;
var C = 256;
var bubble = { cx: C, cy: 216, r: 118 };
var bubbleRect = { x0: C - 128, y0: 216, x1: C + 128, y1: 300 };
var tail = { x0: 200, y0: 300, x1: 172, y1: 368 };
var lines = [
  { x0: C - 62, y0: 186, x1: C + 62, y1: 186 },
  { x0: C - 62, y0: 232, x1: C + 34, y1: 232 }
];
var dockBar = { x0: 148, y0: 386, x1: 364, y1: 428, r: 21 };
function draw(px, py) {
  const x = px / SS, y = py / SS;
  let color;
  if (inRoundedRect(x, y, PAD, PAD, SIZE - PAD, SIZE - PAD, RAD)) {
    const t = (x + y) / (SIZE * 2);
    color = [
      Math.round(79 + (30 - 79) * t),
      Math.round(163 + (95 - 163) * t),
      Math.round(255 + (192 - 255) * t)
    ];
  } else {
    return [0, 0, 0, 0];
  }
  let out = [color[0] / 255, color[1] / 255, color[2] / 255, 1];
  if (y < SIZE * 0.52 && inRoundedRect(x, y, PAD, PAD, SIZE - PAD, SIZE - PAD, RAD)) {
    const a = 0.3 * (1 - y / (SIZE * 0.52));
    blend(out, [1, 1, 1, a]);
  }
  const edgeOut = inRoundedRect(x, y, PAD - 5, PAD - 5, SIZE - PAD + 5, SIZE - PAD + 5, RAD + 5);
  if (!edgeOut) {
  }
  const inOuter = inRoundedRect(x, y, PAD - 6, PAD - 6, SIZE - PAD + 6, SIZE - PAD + 6, RAD + 6);
  const inInnerEdge = inRoundedRect(x, y, PAD + 1, PAD + 1, SIZE - PAD - 1, SIZE - PAD - 1, RAD - 1);
  if (inOuter && !inInnerEdge) blend(out, [1, 1, 1, 0.5]);
  const inBubble = inCircle(x, y, bubble.cx, bubble.cy, bubble.r) || inRoundedRect(x, y, bubbleRect.x0, bubbleRect.y0, bubbleRect.x1, bubbleRect.y1, 10);
  const inTail = inSeg(x, y, tail.x0, tail.y0, tail.x1, tail.y1, 16);
  if (inBubble || inTail) blend(out, [1, 1, 1, 0.96]);
  if (inBubble) {
    for (const l of lines) {
      if (inSeg(x, y, l.x0, l.y0, l.x1, l.y1, 13)) blend(out, [0.24, 0.5, 0.88, 1]);
    }
  }
  if (inRoundedRect(x, y, dockBar.x0, dockBar.y0, dockBar.x1, dockBar.y1, dockBar.r)) blend(out, [1, 1, 1, 0.85]);
  if (inRoundedRect(x, y, dockBar.x0, dockBar.y0, dockBar.x1, dockBar.y1, dockBar.r)) {
    for (const dx of [188, 256, 324]) {
      if (inCircle(x, y, dx, 407, 11)) blend(out, [0.24, 0.5, 0.88, 1]);
    }
  }
  return out;
}
var rowBytes = [];
for (let y = 0; y < SIZE; y++) {
  const row = Buffer.alloc(1 + SIZE * 4);
  row[0] = 0;
  for (let x = 0; x < SIZE; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const p = draw(x * SS + sx, y * SS + sy);
        r += p[0];
        g += p[1];
        b += p[2];
        a += p[3];
      }
    }
    const n = SS * SS;
    const o = 1 + x * 4;
    row[o] = Math.round(r / n * 255);
    row[o + 1] = Math.round(g / n * 255);
    row[o + 2] = Math.round(b / n * 255);
    row[o + 3] = Math.round(a / n * 255);
  }
  rowBytes.push(row);
}
function crc32(buf) {
  let c;
  const table = [];
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 4294967295;
  for (const byte of buf) crc = table[(crc ^ byte) & 255] ^ crc >>> 8;
  return (crc ^ 4294967295) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
var ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8;
ihdr[9] = 6;
var idat = zlib.deflateSync(Buffer.concat(rowBytes), { level: 9 });
var png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", idat),
  chunk("IEND", Buffer.alloc(0))
]);
fs.writeFileSync(__dirname + "/icon.png", png);
console.log("icon.png written:", png.length, "bytes");
