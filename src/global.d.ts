// 渲染进程 window.api 类型（与 electron/preload.ts 对应）
export interface Api {
  invoke: (cmd: string, args?: unknown) => Promise<unknown>;
  onEvent: (cb: (ev: { channel: string; payload: unknown }) => void, channels?: string[]) => () => void;
  /** Dock 交互态上报（true=接收鼠标，false=透明区穿透） */
  dockSetInteractive: (flag: boolean) => Promise<unknown>;
  /** 拖进窗口的文件 → 本机绝对路径（Electron 32 起 File.path 已移除，经 webUtils 取；取不到返回空串） */
  pathForFile: (file: File) => string;
}

declare global {
  interface Window {
    api: Api;
  }
}

export {};
