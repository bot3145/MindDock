// 应用级设置（v4.1 设置面板）：JSON 落 dataDir/app-settings.json（同 cards-layout.json 模式）。
// 与引擎 Setting（sync.* 等）分工：这里只存壳层偏好（主题/自动同步间隔等）。
// 注意：不落密钥类数据（AI Key 走 safeStorage，见 ipc.ts ai_key_set）。
import fs from 'node:fs';
import path from 'node:path';

export type ThemePref = 'light' | 'dark' | 'system';

export interface AppSettings {
  /** 主题偏好：light/dark/system（system 跟随 Windows 深浅色） */
  theme: ThemePref;
  /** 自动同步间隔秒；0 = 关闭（仅手动） */
  autoSyncSec: number;
  /** 本地改动对账后自动触发同步（watcher → NAS 上行准实时） */
  autoSyncOnOutgoing: boolean;
  /** 全局热键（F1 截图 / F3 贴图）总开关；false = 不注册，避免占用他人热键 */
  enableGlobalHotkeys: boolean;
  /** 长截图：框选后自动向下滚动（鼠标移开即暂停，滚到底自动保存）；false = 只在用户手动滚动时拼接 */
  scrollAuto: boolean;
  /** MCP 服务（让其它 Agent 经 MCP 读写笔记）：是否开启。只监听本机回环地址，请求须带访问令牌 */
  mcpEnabled: boolean;
  /** MCP 监听端口（被占用时自动往后试） */
  mcpPort: number;
  /** MCP 只读：开启后 MCP 只能读取 / 搜索，写入类工具一律拒绝 */
  mcpReadOnly: boolean;
}

const DEFAULTS: AppSettings = {
  theme: 'light',
  autoSyncSec: 0,
  autoSyncOnOutgoing: false,
  enableGlobalHotkeys: true,
  scrollAuto: true,
  mcpEnabled: true,
  mcpPort: 47210,
  mcpReadOnly: false,
};

const CLAMPS = { autoSyncMin: 0, autoSyncMax: 3600, mcpPortMin: 1024, mcpPortMax: 65535 } as const;

let cache: AppSettings | null = null;

function fileOf(dataDir: string): string {
  return path.join(dataDir, 'app-settings.json');
}

export function loadAppSettings(dataDir: string): AppSettings {
  if (cache) return cache;
  let s: Partial<AppSettings> = {};
  try {
    s = JSON.parse(fs.readFileSync(fileOf(dataDir), 'utf-8')) as Partial<AppSettings>;
  } catch {
    /* 首次/损坏 → 默认 */
  }
  const theme = s.theme === 'dark' || s.theme === 'system' || s.theme === 'light' ? s.theme : DEFAULTS.theme;
  let autoSyncSec = Number(s.autoSyncSec);
  if (!Number.isFinite(autoSyncSec)) autoSyncSec = DEFAULTS.autoSyncSec;
  autoSyncSec = Math.max(CLAMPS.autoSyncMin, Math.min(CLAMPS.autoSyncMax, Math.round(autoSyncSec)));
  cache = {
    theme,
    autoSyncSec,
    autoSyncOnOutgoing: typeof s.autoSyncOnOutgoing === 'boolean' ? s.autoSyncOnOutgoing : DEFAULTS.autoSyncOnOutgoing,
    enableGlobalHotkeys: typeof s.enableGlobalHotkeys === 'boolean' ? s.enableGlobalHotkeys : DEFAULTS.enableGlobalHotkeys,
    scrollAuto: typeof s.scrollAuto === 'boolean' ? s.scrollAuto : DEFAULTS.scrollAuto,
    mcpEnabled: typeof s.mcpEnabled === 'boolean' ? s.mcpEnabled : DEFAULTS.mcpEnabled,
    mcpPort: clampMcpPort(s.mcpPort, DEFAULTS.mcpPort),
    mcpReadOnly: typeof s.mcpReadOnly === 'boolean' ? s.mcpReadOnly : DEFAULTS.mcpReadOnly,
  };
  return cache;
}

function clampMcpPort(v: unknown, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(CLAMPS.mcpPortMin, Math.min(CLAMPS.mcpPortMax, Math.round(n)));
}

export function saveAppSettings(dataDir: string, patch: Partial<AppSettings>): AppSettings {
  const cur = loadAppSettings(dataDir);
  const next: AppSettings = { ...cur };
  if (patch.theme === 'dark' || patch.theme === 'system' || patch.theme === 'light') next.theme = patch.theme;
  if (patch.autoSyncSec !== undefined) {
    let v = Number(patch.autoSyncSec);
    if (!Number.isFinite(v)) v = cur.autoSyncSec;
    next.autoSyncSec = Math.max(CLAMPS.autoSyncMin, Math.min(CLAMPS.autoSyncMax, Math.round(v)));
  }
  if (patch.autoSyncOnOutgoing !== undefined) next.autoSyncOnOutgoing = !!patch.autoSyncOnOutgoing;
  if (patch.enableGlobalHotkeys !== undefined) next.enableGlobalHotkeys = !!patch.enableGlobalHotkeys;
  if (patch.scrollAuto !== undefined) next.scrollAuto = !!patch.scrollAuto;
  if (patch.mcpEnabled !== undefined) next.mcpEnabled = !!patch.mcpEnabled;
  if (patch.mcpPort !== undefined) next.mcpPort = clampMcpPort(patch.mcpPort, cur.mcpPort);
  if (patch.mcpReadOnly !== undefined) next.mcpReadOnly = !!patch.mcpReadOnly;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(fileOf(dataDir), JSON.stringify(next, null, 2), 'utf-8');
  cache = next;
  return next;
}

export function invalidateAppSettingsCache(): void {
  cache = null;
}

/** 主题偏好 → BrowserWindow 底色（避免暗色下窗口生成瞬间的白闪） */
export function themeBackgroundColor(pref: ThemePref): string {
  // 深色底与 styles.css 的 :root[data-theme='dark'] --app-bg 深色端一致（冰蓝深色，不是纯黑）
  if (pref === 'dark') return '#0c1624';
  if (pref === 'light') return '#f6f7fa';
  return process.platform === 'win32' && require('electron').nativeTheme.shouldUseDarkColors ? '#0c1624' : '#f6f7fa';
}
