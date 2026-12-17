// MindDock 知坞 v4 — 主进程⇄渲染进程 IPC 契约（双方共用）
// 渲染进程禁止直连 @joplin/lib；一切数据经 preload 白名单 API（本文件类型）。

export type SyncState = 'idle' | 'starting' | 'syncing' | 'succeeded' | 'error' | 'disabled';

export interface FolderItem {
  id: string;
  title: string;
  relPath: string;
  parentId: string;
  noteCount?: number;
}

export interface NoteItem {
  id: string;
  title: string;
  relPath: string;
  parentId: string;
  updatedTime: number;
  isTodo?: boolean;
  todoCompleted?: boolean;
}

export interface NoteDetail extends NoteItem {
  body: string; // Vault 明文（相对链接形式）
  markupLanguage: number;
}

export interface ResourceItem {
  id: string;
  relPath: string;
  title: string;
  mime: string;
  size: number;
}

export interface SearchHit {
  id: string;
  title: string;
  relPath: string;
  snippet: string;
  score: number;
}

export interface SyncStatus {
  state: SyncState;
  lastTime: number;
  error: string | null;
  itemCount?: number;
}

export interface VaultStatus {
  initialized: boolean;
  root: string;
  noteCount: number;
  folderCount: number;
  resourceCount: number;
  lastScanMs: number;
}

export interface AssetLink {
  label: string;
  url: string;
}

export interface AssetCred {
  id: string;
  type: string;
  label: string;
  username: string;
  secret?: string;
  expires?: string;
}

export interface Asset {
  id: string;
  name: string;
  host: string;
  port: string;
  grp: string;
  project: string;
  note: string;
  links: AssetLink[];
  credentials: AssetCred[];
  lastStatus: string;
  lastCheck: string;
}

export interface KeyDocMeta {
  id: string;
  title: string;
  updatedTime: number;
}

export interface KeyDoc extends KeyDocMeta {
  body: string;
}

export interface AiConfig {
  baseUrl: string;
  model: string;
  temperature: number;
  maxRounds: number;
  allowWrite: boolean;
  systemExtra: string;
}

export interface AiConfigView {
  config: AiConfig;
  hasKey: boolean;
  keyHint: string | null;
}

export interface AiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string;
  toolCalls?: { id: string; name: string; args: Record<string, unknown> }[];
  toolCallId?: string;
  toolName?: string;
}

export interface AiToolEvent {
  sessionId: string;
  phase: 'start' | 'done';
  callId: string;
  name: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  result?: string;
  undoId?: string | null;
}

export interface AiSessionInfo {
  id: string;
  title: string;
  mtimeMs: number;
  count: number;
}

export interface TodoItem {
  noteId: string;
  line: number;
  done: boolean;
  text: string;
  tags: string[];
  due: string | null;
}

export interface CardRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DockAppInfo {
  id: string;
  name: string;
  path: string;
  group: string;
  /** 快捷方式解析出的真实目标（运行态匹配 / 最大化用） */
  target?: string;
}

/** Dock 贴边位置（对应系统任务栏位置） */
export type DockPosition = 'bottom' | 'left' | 'right' | 'top';

export interface DockConfig {
  enabled: boolean;
  autohide: boolean;
  size: number;
  position: DockPosition;
  apps: string[];
}

export interface SnipPreview {
  x: number;
  y: number;
  width: number;
  height: number;
  pngBase64: string;
}

export interface OcrResult {
  text: string;
  lang: string;
}

// —— 卡片系统（M6）——
// clock = 「时间 · 日历 · 待办」合并卡（时间 + 周/月日历 + 笔记里的 checkbox 待办）
export type CardKind = 'clock' | 'nav' | 'keys' | 'ai' | 'dock';

export interface TodoRow {
  relPath: string;
  line: number;
  /** 正文（已去掉行尾的 @日期 标记） */
  text: string;
  done: boolean;
  /** 截止日期 YYYY-MM-DD（来自行尾 @日期 / 📅 / due: 标记）；没有则 null */
  due: string | null;
}

export interface NavLink {
  label: string;
  url: string;
}

export interface NavGroup {
  title: string;
  links: NavLink[];
}

// —— 事件（main → renderer，经 preload onEvent 转发）——
export type MainEvent =
  | { channel: 'vault:changed'; status: VaultStatus }
  | { channel: 'sync:status'; status: SyncStatus }
  | { channel: 'ai:delta'; sessionId: string; text: string }
  | { channel: 'ai:tool'; event: AiToolEvent }
  | { channel: 'ai:done'; sessionId: string; content: string }
  | { channel: 'ai:error'; sessionId: string; message: string }
  | { channel: 'cards:positions'; rects: Record<string, CardRect> };
