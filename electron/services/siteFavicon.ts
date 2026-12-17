// 网站导航 favicon 抓取与磁盘缓存（主进程）：
// - 依次尝试多个常见位置：/favicon.ico、根页面里声明的图标（<link rel="icon">）、/favicon.png，
//   先 https 后 http；魔数校验图片，>512KB 跳过
// - 缓存：dataDir/site-favicons/<sha256-32>.bin 图片原始字节 + index.json（host → {hash, ts, mime}）
// - 命中缓存不重抓；渲染层拿完整 dataURL（mime 按魔数判定）
// - 抓不到的网站记入 failed（host → 失败时间），FAIL_RETRY_MS 内不再重试 ——
//   否则每次打开网站页都会对这些网站重新联网等待，页面迟迟出不来图标（实测 128 个失败站点让一次取图拖到 60 秒以上）
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

interface FaviconEntry {
  hash: string;
  ts: number;
  mime: string;
}

/** 抓取失败记录：host → 上次失败的时间戳 */
type FaviconFailed = Record<string, number>;
type FaviconManifest = Record<string, FaviconEntry>;

const TIMEOUT_MS = 5000;
const MAX_BYTES = 512 * 1024;
const MIN_BYTES = 100;
/** 抓取失败后隔多久再试一次（网站换了图标或临时网络问题，隔几天重试足够） */
const FAIL_RETRY_MS = 3 * 24 * 60 * 60 * 1000;
/** 根页面里 <link rel="icon"> 的超时：只是拿图标地址，不必等太久 */
const HTML_TIMEOUT_MS = 4000;

function dirOf(dataDir: string): string {
  return path.join(dataDir, 'site-favicons');
}

function fileOf(dataDir: string, hash: string): string {
  return path.join(dataDir, 'site-favicons', `${hash}.bin`);
}

interface IndexFile {
  icons: FaviconManifest;
  failed: FaviconFailed;
}

function indexOf(dataDir: string): string {
  return path.join(dirOf(dataDir), 'index.json');
}

/** 读索引：兼容旧格式（顶层直接就是 host → {hash, ts, mime}） */
function readIndex(dataDir: string): IndexFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return { icons: {}, failed: {} };
    const obj = parsed as Record<string, unknown>;
    // 新格式：{ icons: {...}, failed: {...} }
    if (obj.icons && typeof obj.icons === 'object') {
      return { icons: (obj.icons as FaviconManifest) ?? {}, failed: (obj.failed as FaviconFailed) ?? {} };
    }
    // 旧格式：顶层即图标表
    const icons: FaviconManifest = {};
    for (const [k, v] of Object.entries(obj)) {
      const e = v as FaviconEntry | null;
      if (e && typeof e.hash === 'string' && typeof e.mime === 'string') icons[k] = e;
    }
    return { icons, failed: {} };
  } catch {
    return { icons: {}, failed: {} };
  }
}

function writeIndex(dataDir: string, idx: IndexFile): void {
  try {
    fs.writeFileSync(indexOf(dataDir), JSON.stringify(idx, null, 2), 'utf8');
  } catch {
    /* 索引写失败不致命 */
  }
}

/** URL → hostname（小写）；非法 URL 返回空串 */
export function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 魔数判图片类型 → mime；非图返回空串 */
function sniffMime(buf: Buffer): string {
  if (buf.length < 8) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return 'image/x-icon';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii').toLowerCase().includes('<svg')) return 'image/svg+xml';
  // webp: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) MindDock/4.1' };

/** 下载一个图标地址；非图 / 过大 / 失败返回 null */
async function downloadIcon(url: string): Promise<{ buf: Buffer; mime: string } | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow', headers: UA });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < MIN_BYTES || buf.length > MAX_BYTES) return null;
    const mime = sniffMime(buf);
    return mime ? { buf, mime } : null;
  } catch {
    return null;
  }
}

/** 从根页面 HTML 里找图标地址：<link rel="icon"|"shortcut icon"|"apple-touch-icon" href="…"> */
function iconLinksInHtml(html: string, base: string): string[] {
  const out: string[] = [];
  const re = /<link\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < 6) {
    const tag = m[0];
    const rel = /\brel\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]?.toLowerCase() ?? '';
    if (!/\b(icon|apple-touch-icon|mask-icon)\b/.test(rel)) continue;
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (!href) continue;
    try {
      out.push(new URL(href, base).toString());
    } catch {
      /* 非法地址 → 跳过 */
    }
  }
  // 优先方形的 png / ico（apple-touch-icon 多为 180px 方图，清晰度好）
  return out.sort((a, b) => Number(/\.png(?:$|\?)/i.test(b)) - Number(/\.png(?:$|\?)/i.test(a)));
}

/** 抓取一个网站的图标：/favicon.ico → 根页面声明的图标 → /favicon.png；https 失败再试 http */
async function fetchFavicon(host: string): Promise<{ buf: Buffer; mime: string } | null> {
  for (const scheme of ['https', 'http'] as const) {
    const origin = `${scheme}://${host}`;
    let got = await downloadIcon(`${origin}/favicon.ico`);
    if (got) return got;
    // 根页面里声明的图标（很多网站不把图标放在 /favicon.ico）
    let html = '';
    try {
      const res = await fetch(`${origin}/`, {
        signal: AbortSignal.timeout(HTML_TIMEOUT_MS),
        redirect: 'follow',
        headers: { ...UA, Accept: 'text/html,application/xhtml+xml' },
      });
      if (res.ok) html = (await res.text()).slice(0, 400_000);
    } catch {
      html = '';
    }
    for (const u of iconLinksInHtml(html, `${origin}/`)) {
      got = await downloadIcon(u);
      if (got) return got;
    }
    got = await downloadIcon(`${origin}/favicon.png`);
    if (got) return got;
  }
  return null;
}

/**
 * 批量获取 favicon。
 * - cached：缓存命中的图标（完整 dataURL）—— 纯读盘，立即返回
 * - failed：这次确认抓不到的网站（已记录，FAIL_RETRY_MS 内不再重试）
 * - pending：正在后台抓取的网站；抓到后经 site-favicon-ready 广播给渲染层，页面不必等网络请求
 */
export interface FaviconsResult {
  icons: Record<string, string>;
  pending: string[];
}

export async function getFavicons(dataDir: string, hosts: string[]): Promise<FaviconsResult> {
  const dir = dirOf(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const idx = readIndex(dataDir);
  const icons: Record<string, string> = {};
  const missing: string[] = [];
  const now = Date.now();
  for (const raw of hosts) {
    const key = raw.toLowerCase();
    if (!key) continue;
    const e = idx.icons[key];
    if (e) {
      try {
        const buf = fs.readFileSync(fileOf(dataDir, e.hash));
        if (buf.length > 0) {
          icons[key] = `data:${e.mime};base64,${buf.toString('base64')}`;
          continue;
        }
      } catch {
        /* 缓存文件缺失 → 重新抓 */
      }
    }
    // 上次抓取失败且还在冷却期内：不再联网，直接当作无图标
    const failedAt = idx.failed[key];
    if (typeof failedAt === 'number' && now - failedAt < FAIL_RETRY_MS) continue;
    missing.push(key);
  }
  return { icons, pending: missing };
}

/**
 * 后台抓取缺失的图标并落盘。逐个完成逐个通过 onReady 通知，页面上的图标渐进出现。
 * 抓不到的写入 failed（带时间戳），下次不再重复等待网络。
 */
export async function fetchFaviconsInBackground(
  dataDir: string,
  hosts: string[],
  onReady: (host: string, dataUrl: string) => void,
): Promise<{ fetched: number; failed: number }> {
  if (hosts.length === 0) return { fetched: 0, failed: 0 };
  const dir = dirOf(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  let fetched = 0;
  let failed = 0;
  const CONCURRENCY = 8;
  let next = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, hosts.length) }, async () => {
    while (next < hosts.length) {
      const host = hosts[next++]!.toLowerCase();
      const got = await fetchFavicon(host);
      // 每次落盘前重读索引：多个 worker 并发写同一个文件，不能各自拿着旧副本覆盖对方
      const cur = readIndex(dataDir);
      if (got) {
        const hash = createHash('sha256').update(got.buf).digest('hex').slice(0, 32);
        try {
          fs.writeFileSync(fileOf(dataDir, hash), got.buf);
        } catch {
          /* 写缓存失败不致命 */
        }
        cur.icons[host] = { hash, ts: Date.now(), mime: got.mime };
        delete cur.failed[host];
        fetched++;
        writeIndex(dataDir, cur);
        onReady(host, `data:${got.mime};base64,${got.buf.toString('base64')}`);
      } else {
        cur.failed[host] = Date.now();
        failed++;
        writeIndex(dataDir, cur);
      }
    }
  });
  await Promise.all(workers);
  return { fetched, failed };
}
