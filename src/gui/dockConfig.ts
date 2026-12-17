// Dock 纯配置逻辑（从 Dock.tsx 抽出，便于 vitest node 环境单测；无 React/DOM 依赖）
// - DockConfig 读写口径：v3；builtin 白名单清洗；apps 去重；appsPinned 显式管理标记
// - autoScore：未显式固定时的自动推荐打分（照 WorkTop scoreOf 口径）
export interface DockApp {
  id: string;
  name: string;
  path: string;
  group: string;
  target?: string;
}

export type BuiltinId = 'todo' | 'nav' | 'keys' | 'ai' | 'settings';

/** 贴边位置（对应任务栏位置，见主进程 cardResize 定位） */
export type DockPosition = 'bottom' | 'left' | 'right' | 'top';

/** 底板样式：classic = 全透明无底板（默认，v4.1.2 起）；glass = 冰蓝磨砂玻璃底板（v4.2，参考 binglan.win） */
export type DockStyle = 'classic' | 'glass';

export interface BuiltinDef {
  id: BuiltinId;
  name: string;
  /** 打开对应卡片；无 card 时走 action */
  card?: string;
  action?: 'settings' | 'launch-apps' | 'launch-nav' | 'launch-keys';
  bg: string;
}

// 「时间 · 日历 · 待办」合并为一张卡（卡片种类 clock）；Dock 入口沿用 todo 这个 id，
// 这样旧配置里的默认入口不需要迁移；旧的 clock 入口在 normalizeConfig 里被清洗掉。
export const BUILTINS: BuiltinDef[] = [
  { id: 'todo', name: '时间 · 日历 · 待办', card: 'clock', bg: 'linear-gradient(150deg,#6fe08c,#22a04c)' },
  { id: 'nav', name: '网站导航', action: 'launch-nav', bg: 'linear-gradient(150deg,#6ec0f0,#1f7fb8)' },
  { id: 'keys', name: '凭据', action: 'launch-keys', bg: 'linear-gradient(150deg,#a8abb4,#5b6068)' },
  { id: 'ai', name: 'AI 助手', card: 'ai', bg: 'linear-gradient(150deg,#b79cff,#6d4be0)' },
  { id: 'settings', name: '设置', action: 'settings', bg: 'linear-gradient(150deg,#adb4c2,#666e7d)' },
];

export interface DockConfig {
  v: number;
  autohide: boolean;
  /** 替代 Windows 任务栏（WorkTop replaceTaskbar）：隐藏任务栏，Dock 贴整屏底边（边距 0） */
  replaceTaskbar: boolean;
  /** 图标尺寸 px（WorkTop 默认 46） */
  size: number;
  /** 固定到 Dock 的应用 id；未显式管理过时空数组 = 自动挑选 */
  apps: string[];
  /** 用户已显式管理过应用列表（增删 / 排序）：true 时 apps 为空就是真的空，不再回到自动推荐 */
  appsPinned: boolean;
  /** 内置功能快捷入口（分隔条右侧） */
  builtin: BuiltinId[];
  /** 底板样式：classic 无底板 / glass 冰蓝玻璃底板 */
  style: DockStyle;
  /** 贴边位置（对应任务栏位置）；渲染仍为横向，竖向方向仅定位 */
  position: DockPosition;
}

export const DOCK_CFG_DEFAULTS: DockConfig = {
  v: 3,
  autohide: true,
  replaceTaskbar: false,
  size: 46,
  apps: [],
  appsPinned: false,
  builtin: ['todo', 'nav', 'keys', 'ai'],
  position: 'bottom',
  style: 'classic',
};

export const BUILTIN_IDS: ReadonlySet<string> = new Set<string>(BUILTINS.map((b) => b.id));
export const BUILTIN_BY_ID: ReadonlyMap<BuiltinId, BuiltinDef> = new Map(BUILTINS.map((b) => [b.id, b]));

/** 配置清洗：非法字段回落默认值；apps 去重；旧版无 appsPinned 但 apps 非空 → 视为显式管理 */
export function normalizeConfig(raw: DockConfig): DockConfig {
  const builtin = Array.isArray(raw.builtin)
    ? raw.builtin.filter((id): id is BuiltinId => typeof id === 'string' && BUILTIN_IDS.has(id))
    : DOCK_CFG_DEFAULTS.builtin;
  // 【修复·删了又回来】旧版配置没有 appsPinned 字段：只要 apps 非空即视为用户已显式管理过，
  // 否则删空判断走不到显式分支，自动推荐会把删掉的应用重新加回来。
  const apps = Array.isArray(raw.apps) ? [...new Set(raw.apps.filter((x): x is string => typeof x === 'string'))] : [];
  return {
    ...DOCK_CFG_DEFAULTS,
    ...raw,
    v: 3,
    replaceTaskbar: !!raw.replaceTaskbar,
    size: Number.isFinite(raw.size) ? Math.min(58, Math.max(38, Math.round(raw.size))) : DOCK_CFG_DEFAULTS.size,
    apps,
    appsPinned: !!raw.appsPinned || apps.length > 0,
    builtin,
    position: raw.position === 'left' || raw.position === 'right' || raw.position === 'top' ? raw.position : 'bottom',
    style: raw.style === 'glass' ? 'glass' : 'classic',
  };
}

/** 自动挑选打分（照 WorkTop scoreOf 口径；用户固定列表后不再使用） */
export function autoScore(a: DockApp): number {
  const POPULAR = /(微信|wechat|qq(?!音乐)|钉钉|dingtalk|飞书|lark|edge|chrome|firefox|notion|obsidian|typora|wps|office|word|excel|powerpoint|visual studio code|^code$|steam|spotify|网易云|qq音乐|bilibili|哔哩|百度网盘|阿里云盘|夸克|迅雷|everything|7-zip|winrar|bandizip|potplayer|vlc|clash|v2ray|telegram|discord|slack|zoom|teams|postman|navicat|dbeaver|git|python|node|utools|snipaste|pixpin|tim|foxmail|搜狗|百度|notepad|sublime|webstorm|idea|pycharm|docker|mobaxterm|xshell|finalshell|termius|tabby|warp|wezterm|alacritty|windowsterminal|terminal)/i;
  const UNINSTALL = /(uninstall|卸载|readme|说明|帮助|help|website|documentation|^docs?$|manual|license|许可|手册|changelog|changes|update|更新|修复|repair)/i;
  const NOISE = /(^(run|control panel|services|system|settings|task manager|device manager|disk management|cmd|powershell)$|运行|控制面板|windows |microsoft visual studio|visual studio|sdk|kits|powershell|command prompt|developer |odbc|verifier|documentation for|sample |wsl|hyper-v|registry editor|event viewer|performance monitor|task scheduler|task cleanup|disk cleanup|dfrgui|iscsi|memory diagnostics|magnify|narrator|voiceaccess|livecaptions|on-screen keyboard|steps recorder|computer management|component services|print management|recoverydrive|resource monitor|security configuration|system configuration|system information|administrative tools|system tools|accessibility|character map|install manager|application frame|install additional|tools for )/i;
  let s = 0;
  if (a.group && a.group !== '公共') s += 15;
  if (!a.group) s += 8;
  if (/explorer\.exe$/i.test(a.path)) s += 80;
  if (POPULAR.test(a.name) && !UNINSTALL.test(a.name)) s += 40;
  if (NOISE.test(a.name)) s -= 100;
  if (UNINSTALL.test(a.name)) s -= 200;
  return s;
}
