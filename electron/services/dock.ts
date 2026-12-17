// Dock 服务（M11 → v4.1.2 对齐 WorkTop）：
// - 开始菜单扫描（.lnk/.url），解析快捷方式真实目标（运行态匹配用）
// - 直启 / 运行中最小化恢复（user32 ShowWindow，见 winlayer.ts）
// - 运行中的进程名 + PID（tasklist），供 Dock 运行指示点与切换
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { app, shell } from 'electron';
import { focusMaximized, toggleAppWindows } from './winlayer';

const execFileAsync = promisify(execFile);

export interface DockAppInfo {
  id: string;
  name: string;
  path: string;
  group: string;
  /** 快捷方式解析出的真实目标（.lnk → target；.url → URL；.exe → 自身） */
  target?: string;
}

export interface RunningProcess {
  name: string;
  pid: number;
  /** 进程可执行文件全路径（【15b】尽力而为；权限不足/已退出时缺省） */
  path?: string;
}

const EXE_NOISE = /(uninstall|setup|install|update|help|readme|license|eula|crash|report)/i;

/** 解析快捷方式目标：.lnk → ShellLink.target；.url → URL=；其它原样返回 */
export function resolveTarget(p: string): string {
  try {
    if (/\.lnk$/i.test(p)) {
      const link = shell.readShortcutLink(p);
      return link.target || p;
    }
    if (/\.url$/i.test(p)) {
      const txt = fs.readFileSync(p, 'utf8');
      const m = /^\s*URL\s*=\s*(.+)\s*$/im.exec(txt);
      return m?.[1]?.trim() || p;
    }
  } catch {
    /* 损坏/权限不足的快捷方式：回退到路径本身 */
  }
  return p;
}

/**
 * 应用 id = 路径（小写）sha1 十六进制（恰 40 位）。
 * 原实现取 base64url 前 40 位：只编码约 30 字节，而开始菜单条目共享同一公共前缀
 * （C:\ProgramData\Microsoft\Windows\Start Menu\Programs\…），同一菜单下全部撞 id，被渲染层去重成一个
 * （实测 117 个快捷方式只剩 2 个）。自定义添加与扫描结果按同一路径仍得同一 id，保持去重口径。
 */
function appIdOf(abs: string): string {
  return createHash('sha1').update(abs.toLowerCase()).digest('hex').slice(0, 40);
}

/** 有界并发映射（异步遍历用：避免一次性开满目录句柄） */
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
}

/** 【11】开始菜单异步递归：readdirSync → fs.promises.readdir，主进程事件循环不被阻塞 */
async function listLnkRecursive(dir: string, group: string, out: DockAppInfo[]): Promise<void> {
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const subDirs: string[] = [];
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      subDirs.push(abs);
    } else if (/\.lnk$|\.url$/i.test(e.name)) {
      const name = e.name.replace(/\.lnk$|\.url$/i, '');
      if (EXE_NOISE.test(name)) continue;
      out.push({ id: appIdOf(abs), name, path: abs, group, target: resolveTarget(abs) });
    }
  }
  // 子目录有界并行（8），组名规则保持不变（顶层取目录名，其后继承）
  await mapLimit(subDirs, 8, (sub) => listLnkRecursive(sub, group || path.basename(sub), out));
}

/** 开始菜单扫描（公共 + 用户），explorer.exe 固定位 */
export async function scanStartMenu(): Promise<DockAppInfo[]> {
  const out: DockAppInfo[] = [];
  const programData = path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const appData = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  await listLnkRecursive(programData, '公共', out);
  await listLnkRecursive(appData, '', out);
  // 去重（同名同路径）
  const seen = new Set<string>();
  const uniq = out.filter((a) => {
    const k = a.path.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // explorer 固定位（WorkTop 口径：explorer 文件名对用户不友好，统一叫「文件管理器」）
  const windir = process.env.SystemRoot ?? 'C:\\Windows';
  const explorer = path.join(windir, 'explorer.exe');
  const hasExplorer = await fs.promises.access(explorer).then(() => true).catch(() => false);
  if (hasExplorer) {
    uniq.unshift({ id: 'explorer', name: '文件管理器', path: explorer, group: '', target: explorer });
  }
  return uniq;
}

// ==================== 【11】【12】图标磁盘缓存 ====================
/*
 * 图标链路：主进程提取 PNG → 按内容 sha256 落盘（系统/缓存/dock-icons/<hash>.png，数据目录统一），
 * 以 index.json 维护「源文件路径 → {hash, mtimeMs, size}」映射。
 * 二次调用命中（源文件 mtime/size 未变）直接读盘返回 base64，不再 getFileIcon；
 * 缓存文件缺失/损坏/源文件变更 → 重新提取并重建缓存。渲染层不再持久化图标二进制。
 */
const ICON_CACHE_DIRNAME = 'dock-icons';
const ICON_MANIFEST_NAME = 'index.json';
const ICON_HASH_LEN = 32;

interface IconCacheEntry {
  hash: string;
  /** 源文件 mtime（毫秒）与大小，用于判断缓存是否过期 */
  mtimeMs: number;
  size: number;
  /** 缓存版本：v1 Electron 直接提 .lnk（通用图标）；v2 .lnk→目标；v3 PowerShell Shell 管线 256px jumbo */
  v?: number;
}
type IconManifest = Record<string, IconCacheEntry>;

/** 图标提取口径版本：改提取策略时 +1，旧条目全部视为过期重提 */
// v7：StripBorder 剥单色边框层 + 色差裁切——修复「白框+黑底+中心小图形」画布
const ICON_CACHE_VERSION = 7;
/** jumbo 提取尺寸（现代应用普遍有 256px 档；老应用由 shell 缩放，44-48px 显示依旧锐利） */
const ICON_EXTRACT_SIZE = 256;
/** 单次 PowerShell 批量上限（分块推进） */
const PS_CHUNK = 24;

interface IconCacheState {
  dir: string;
  manifest: IconManifest;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}
let iconCache: IconCacheState | null = null;

function iconFileOf(cacheDir: string, hash: string): string {
  return path.join(cacheDir, ICON_CACHE_DIRNAME, `${hash}.png`);
}

async function getIconCache(cacheDir: string): Promise<IconCacheState> {
  if (iconCache?.dir === cacheDir) return iconCache;
  const dir = path.join(cacheDir, ICON_CACHE_DIRNAME);
  await fs.promises.mkdir(dir, { recursive: true });
  let manifest: IconManifest = {};
  try {
    const raw = await fs.promises.readFile(path.join(dir, ICON_MANIFEST_NAME), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as IconManifest;
  } catch {
    /* 清单缺失/损坏 → 从空开始，后续按需重建 */
  }
  iconCache = { dir, manifest, dirty: false, timer: null };
  return iconCache;
}

/** 清单写入去抖（500ms），避免批量图标时逐条落盘 */
function scheduleManifestWrite(state: IconCacheState): void {
  state.dirty = true;
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!state.dirty) return;
    state.dirty = false;
    const target = path.join(state.dir, ICON_MANIFEST_NAME);
    void fs.promises.writeFile(target, JSON.stringify(state.manifest), 'utf8').catch(() => { /* 清单写失败不致命 */ });
  }, 500);
  state.timer.unref?.();
}

/**
 * Dock/工作台图标：返回 { icons: { [源路径]: PNG base64 } }。
 * 提取管线（v3）：优先 PowerShell 批量走 Shell 图标管线（IShellItemImageFactory，与资源管理器同源，
 * .lnk 直接拿到原始应用图标、支持自定义 IconLocation / UWP 别名，256px 高清）；
 * PS 不可用或单项失败 → 回落 Electron getFileIcon（.lnk 解析目标）。结果按内容 sha256 落盘缓存。
 */
export async function getDockIcons(cacheDir: string, paths: string[]): Promise<{ icons: Record<string, string> }> {
  const state = await getIconCache(cacheDir);
  const icons: Record<string, string> = {};
  const CONCURRENCY = 8;

  // 1) 缓存命中的直接出图，收集未命中的
  const misses: { p: string; key: string }[] = [];
  await mapLimit(paths, CONCURRENCY, async (p) => {
    try {
      const key = p.toLowerCase();
      const entry = state.manifest[key];
      if (entry && entry.v === ICON_CACHE_VERSION) {
        let fresh = false;
        try {
          const st = await fs.promises.stat(p);
          fresh = st.mtimeMs === entry.mtimeMs && st.size === entry.size;
        } catch {
          fresh = false; // 源文件已删除 → 重新提取（通常也会失败，走 fallback）
        }
        if (fresh) {
          try {
            const png = await fs.promises.readFile(iconFileOf(cacheDir, entry.hash));
            if (png.length > 0) {
              icons[p] = png.toString('base64');
              return;
            }
          } catch {
            /* 缓存文件缺失/损坏 → 重新提取 */
          }
        }
      }
      misses.push({ p, key });
    } catch {
      /* 单项异常 → 跳过 */
    }
  });
  if (misses.length === 0) return { icons };

  // 2) 未命中项分块批量 jumbo 提取（单次 PS 进程处理整块），失败项 Electron 兜底
  const { extractIconsJumbo } = await import('./iconExtract');
  const tmpDir = app.getPath('temp');
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  for (let i = 0; i < misses.length; i += PS_CHUNK) {
    const chunk = misses.slice(i, i + PS_CHUNK);
    const items = chunk.map((m, j) => ({ path: m.p, out: path.join(tmpDir, `mdk-ic-${stamp}-${i + j}.png`), size: ICON_EXTRACT_SIZE }));
    let produced = new Set<string>();
    try {
      produced = await extractIconsJumbo(items);
    } catch {
      /* PS 不可用（非 Windows/超时）→ 全部走 Electron 兜底 */
    }
    await mapLimit(chunk, CONCURRENCY, async (m) => {
      const item = items.find((it) => it.path === m.p)!;
      try {
        let png: Buffer | null = null;
        if (produced.has(m.p.toLowerCase())) {
          try {
            png = await fs.promises.readFile(item.out);
          } catch {
            png = null;
          }
        }
        if (!png || png.length === 0) {
          // Electron 兜底：.lnk 返回通用快捷方式图标 → 解析目标提取
          let iconSource = m.p;
          if (/\.lnk$/i.test(m.p)) {
            const target = resolveTarget(m.p);
            if (target && target !== m.p && fs.existsSync(target)) iconSource = target;
          }
          const icon = await app.getFileIcon(iconSource, { size: 'large' });
          png = icon.toPNG();
        }
        if (!png || png.length === 0) return;
        const hash = createHash('sha256').update(png).digest('hex').slice(0, ICON_HASH_LEN);
        await fs.promises.writeFile(iconFileOf(cacheDir, hash), png).catch(() => { /* 同内容并发写冲突可忽略 */ });
        let mtimeMs = 0;
        let size = 0;
        try {
          const st = await fs.promises.stat(m.p);
          mtimeMs = st.mtimeMs;
          size = st.size;
        } catch {
          /* 取不到源状态时仍缓存内容 */
        }
        state.manifest[m.key] = { hash, mtimeMs, size, v: ICON_CACHE_VERSION };
        scheduleManifestWrite(state);
        icons[m.p] = png.toString('base64');
      } catch {
        // 无可提取图标 → 渲染层用字母 fallback
      } finally {
        await fs.promises.unlink(item.out).catch(() => { /* 临时文件清理失败不致命 */ });
      }
    });
  }
  return { icons };
}

const ADDABLE_EXT = /\.(exe|lnk|url)$/i;

/**
 * 用户手动添加的快捷方式（Dock「＋」按钮 / 应用选择器）。仅支持 .exe / .lnk / .url，
 * 与旧版 WorkTop dock_add_shortcut 同口径。id = 路径 sha1（见 appIdOf），与扫描结果同路径同 id 可去重。
 */
export function addCustomApp(appPath: string): DockAppInfo {
  const abs = path.resolve(appPath);
  if (!fs.existsSync(abs)) throw new Error(`文件不存在：${abs}`);
  if (!ADDABLE_EXT.test(abs)) throw new Error('仅支持 .exe / .lnk / .url 快捷方式');
  const name = path.basename(abs).replace(/\.(exe|lnk|url)$/i, '');
  return { id: appIdOf(abs), name, path: abs, group: '自定义', target: resolveTarget(abs) };
}

/* 自动挑选（默认推荐）：照旧版 WorkTop 的"像不像日常应用"打分，而不是按字母序。
   加分：常见日用/办公/开发工具；减分：系统工具、卸载项、说明文档。 */
const SYSTEM_NOISE = /(^(run|control panel|services|system|settings|task manager|device manager|disk management|cmd|powershell)$|运行|控制面板|windows |microsoft visual studio|visual studio|sdk|kits|powershell|command prompt|developer |odbc|verifier|documentation for|sample |wsl|hyper-v|registry editor|event viewer|performance monitor|task scheduler|disk cleanup|dfrgui|iscsi|memory diagnostics|magnify|narrator|voiceaccess|livecaptions|on-screen keyboard|steps recorder|computer management|component services|print management|recoverydrive|resource monitor|security configuration|system configuration|system information|administrative tools|system tools|accessibility|character map|install manager|application frame|install additional|tools for )/i;
const UNINSTALL = /(uninstall|卸载|readme|说明|帮助|help|website|documentation|^docs?$|manual|license|许可|手册|changelog|changes|update|更新|修复|repair)/i;
const POPULAR = /(微信|wechat|qq(?!音乐)|钉钉|dingtalk|飞书|lark|edge|chrome|firefox|notion|obsidian|typora|wps|office|word|excel|powerpoint|visual studio code|^code$|steam|spotify|网易云|qq音乐|bilibili|哔哩|百度网盘|阿里云盘|夸克|迅雷|everything|7-zip|winrar|bandizip|potplayer|vlc|clash|v2ray|telegram|discord|slack|zoom|teams|postman|navicat|dbeaver|git|python|node|utools|snipaste|pixpin|tim|foxmail|搜狗|百度|notepad|sublime|webstorm|idea|pycharm|docker|mobaxterm|xshell|finalshell|termius|tabby|warp|wezterm|alacritty|windowsterminal|terminal)/i;

function scoreOf(a: DockAppInfo): number {
  let score = 0;
  if (a.group && a.group !== '公共') score += 15;
  if (!a.group) score += 8;
  if (/explorer\.exe$/i.test(a.path)) score += 80;
  if (POPULAR.test(a.name) && !UNINSTALL.test(a.name)) score += 40;
  if (SYSTEM_NOISE.test(a.name)) score -= 100;
  if (UNINSTALL.test(a.name)) score -= 200;
  return score;
}

/** 默认推荐列表（用户未固定任何应用时使用） */
export function autoPick(apps: DockAppInfo[], limit = 10): DockAppInfo[] {
  const ranked = [...apps].sort((a, b) => {
    const d = scoreOf(b) - scoreOf(a);
    return d !== 0 ? d : a.name.localeCompare(b.name, 'zh-Hans-CN');
  });
  const positive = ranked.filter((a) => scoreOf(a) > 0);
  const pool = positive.length >= Math.min(limit, 4) ? positive : ranked.filter((a) => scoreOf(a) > -100);
  return pool.slice(0, limit);
}

/** 应用选择器排序：推荐分高的在前，便于快速找到常用应用 */
export function sortForPicker(apps: DockAppInfo[]): DockAppInfo[] {
  return [...apps].sort((a, b) => {
    const d = scoreOf(b) - scoreOf(a);
    return d !== 0 ? d : a.name.localeCompare(b.name, 'zh-Hans-CN');
  });
}

/** 扫描结果 + 用户自选合并（自定义排前面，同 id 去重）—— 与 WorkTop mergeCustomApps 同口径 */
export function mergeCustomApps(scanned: DockAppInfo[], custom: DockAppInfo[]): DockAppInfo[] {
  const seen = new Set<string>();
  const out: DockAppInfo[] = [];
  for (const a of [...custom, ...scanned]) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    out.push(a);
  }
  return out;
}

/** 运行中的应用进程（tasklist CSV：名字 + PID） */
export async function listRunningProcesses(): Promise<RunningProcess[]> {
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], { timeout: 8000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    const out: RunningProcess[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
      if (m) out.push({ name: m[1]!.toLowerCase(), pid: Number(m[2]) });
    }
    return out;
  } catch {
    return [];
  }
}

/** 兼容旧调用：只返回进程名 */
export async function runningProcesses(): Promise<string[]> {
  return (await listRunningProcesses()).map((p) => p.name);
}

/** 进程名白名单：仅允许 exe 基名字符，避免拼进 PowerShell/CIM 过滤语句时被注入 */
const PROC_NAME_RE = /^[a-z0-9_.-]+\.exe$/i;

/**
 * 【15b】按进程名查询可执行文件全路径（Get-CimInstance，单次过滤）。
 * tasklist 只给名字+PID，无法区分同名不同路径的应用；这里补齐 path（权限不足时缺省）。
 */
export async function processPathsFor(names: string[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const valid = [...new Set(names.map((n) => n.toLowerCase()).filter((n) => PROC_NAME_RE.test(n)))];
  if (valid.length === 0) return out;
  const filter = valid.map((n) => `Name='${n}'`).join(' OR ');
  const script = `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)" }`;
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^(\d+)\|(.+)$/.exec(line.trim());
      // 系统/他人进程 ExecutablePath 可能为空（权限不足）→ 跳过，渲染层按名字回退
      if (m && m[2]!.trim()) out.set(Number(m[1]), m[2]!.trim());
    }
  } catch {
    /* 路径查询失败 → 渲染层沿用 exe 名口径，不误报 */
  }
  return out;
}

/** tasklist 结果 + 指定进程名的执行路径（只为关心的应用 spawn 一次 PowerShell） */
export async function listRunningProcessesWithPaths(names: string[]): Promise<RunningProcess[]> {
  const procs = await listRunningProcesses();
  const wanted = procs.filter((p) => names.some((n) => n.toLowerCase() === p.name));
  if (wanted.length === 0) return procs;
  const paths = await processPathsFor(wanted.map((p) => p.name));
  return procs.map((p) => {
    const path = paths.get(p.pid);
    return path ? { ...p, path } : p;
  });
}

/** 上次真实运行态快照（dock 隐藏态门控用，见 listRunningProcessesGated） */
let lastRunningSnapshot: RunningProcess[] | null = null;

/**
 * 运行态查询门控（批次 1 规格 A）：
 * Dock 隐藏时直接返回上次快照，不 spawn tasklist；可见时真实查询并刷新快照。
 * 显示态恢复后由渲染层立即调用一次真实查询（dock_running 门控随之放行）。
 * 【15b】names 非空时额外补齐这些进程名的 exe 全路径（用于同名不同路径校验）。
 */
export async function listRunningProcessesGated(hidden: boolean, names: string[] = []): Promise<RunningProcess[]> {
  if (hidden && lastRunningSnapshot) return lastRunningSnapshot;
  const list = await listRunningProcessesWithPaths(names);
  lastRunningSnapshot = list;
  return list;
}

/** 快捷方式/路径 → 用于匹配 tasklist 的 exe 文件名（小写） */
export function exeNameOf(appPath: string): string {
  const target = resolveTarget(appPath);
  const base = path.basename(target).toLowerCase();
  if (/\.exe$/i.test(base)) return base;
  // .url / 无法解析的 .lnk：退回快捷方式文件名（去掉扩展名）
  return `${path.basename(appPath).replace(/\.(exe|lnk|url)$/i, '').toLowerCase()}.exe`;
}

function pidsFor(exe: string, procs: RunningProcess[]): number[] {
  return procs.filter((p) => p.name === exe).map((p) => p.pid);
}

export interface DockToggleResult {
  action: 'launched' | 'minimized' | 'restored';
}

/**
 * 点击 Dock 图标（WorkTop dock_toggle 语义：按「窗口」而非「进程」判断）：
 *   - 目标有可切换的窗口 → 最小化 / 恢复并前置
 *   - 没有窗口 → 启动。包括「进程常驻但没开窗口」：explorer 作为外壳常驻，没开资源管理器窗口时照样打开新窗口，
 *     托盘后台应用同理（原先按进程判断会直接返回 restored 而不启动）
 *   - maximized=true（双击）：启动后尽量把窗口最大化前置
 */
export async function toggleApp(appPath: string, maximized = false): Promise<DockToggleResult> {
  const exe = exeNameOf(appPath);
  const pids = pidsFor(exe, await listRunningProcesses());

  if (pids.length > 0) {
    if (maximized) {
      const ok = await focusMaximized(() => pids, 1200);
      if (ok) return { action: 'restored' };
    }
    const action = toggleAppWindows(pids);
    if (action) return { action };
  }

  const err = await shell.openPath(appPath);
  if (err) throw new Error(err);
  if (maximized) {
    void maximizeAfterLaunch(exe);
  }
  return { action: 'launched' };
}

/** 启动后轮询 tasklist，等目标进程出现后最大化前置 */
async function maximizeAfterLaunch(exe: string): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < 6000) {
    await new Promise((r) => setTimeout(r, 300));
    const pids = pidsFor(exe, await listRunningProcesses());
    if (pids.length === 0) continue;
    if (await focusMaximized(() => pids, 600)) return;
  }
}

/** 在文件夹中显示（Dock 右键） */
export function revealApp(appPath: string): void {
  const target = resolveTarget(appPath);
  shell.showItemInFolder(/\.exe$/i.test(target) ? target : appPath);
}

// 自动隐藏（5-1）：由 Dock 窗口自身 + 主进程光标轮询实现（见 services/dockWindow.ts）
export const DEFAULT_DOCK_CONFIG = { enabled: false, autohide: true, size: 46, position: 'bottom' as const, apps: [] as string[] };
