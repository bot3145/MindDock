// 渲染进程共享类型（从 shared/types 选取；渲染进程不 import shared 里 main-only 的类型）
export interface VaultStatus {
  initialized: boolean;
  root: string;
  noteCount: number;
  folderCount: number;
  resourceCount: number;
  conflicts?: number;
  lastScanMs?: number;
}

export interface SyncStatus {
  state: string;
  lastTime: number;
  error: string | null;
}

export interface AiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string;
  toolName?: string;
}
