// preload：白名单 IPC 桥（contextIsolation 开启）
// 渲染进程唯一入口：window.api.invoke(cmd, args) + window.api.onEvent(cb) + window.api.pathForFile(file)
import { contextBridge, ipcRenderer, webUtils } from 'electron';

const validChannels = new Set([
  'vault:changed',
  'sync:status',
  'theme:changed',
  'ai:delta',
  'ai:tool',
  'ai:done',
  'ai:error',
  'cards:positions',
  'snip:capture-ready',
  'snip:scroll-frame',
  'snip:scroll-progress',
  'snip:scroll-done',
  'snip:scroll-cancelled',
  'snip:scroll-auto', // 长截图自动滚动的状态（开关 / 暂停 / 原因）→ HUD
  'snip:scroll-finish', // 长截图自动滚到底：让 HUD 合成长图并保存
  'snip:failed',
  'dock:autoshow',
  'menu:open-card',
  'menu:open-settings',
  'menu:open-launch',
  'window:maximized-changed', // 主窗口最大化 / 还原（无边框标题栏的按钮图标切换）
  'site-favicon-ready', // 网站图标后台抓取完成（host + dataURL）
  'app:toast', // 主进程发给主界面的提示（长截图保存位置等）
  'updater:status', // 自动更新状态（检查 / 下载进度 / 下载完成）
]);

contextBridge.exposeInMainWorld('api', {
  invoke: (cmd: string, args?: unknown) => ipcRenderer.invoke('md:invoke', cmd, args),
  // channels：本窗口关心的通道（默认白名单全集，兼容旧调用）；主进程按订阅表过滤广播
  onEvent: (cb: (ev: { channel: string; payload: unknown }) => void, channels?: string[]) => {
    const wanted = channels && channels.length > 0 ? channels.filter((c) => validChannels.has(c)) : Array.from(validChannels);
    try {
      ipcRenderer.send('md:subscribe-events', wanted);
    } catch {
      /* 订阅登记失败不影响本地监听 */
    }
    const listener = (_e: unknown, ev: { channel: string; payload: unknown }) => {
      if (validChannels.has(ev.channel) && wanted.includes(ev.channel)) cb(ev);
    };
    ipcRenderer.on('md:event', listener);
    return () => ipcRenderer.removeListener('md:event', listener);
  },
  // Dock 可见态交互/穿透（透明边缘不挡桌面点击）：渲染层 strip/弹层状态翻转时上报
  dockSetInteractive: (flag: boolean) => ipcRenderer.invoke('md:invoke', 'dock_set_interactive', { flag }),
  // 拖进窗口的文件 → 本机绝对路径（Electron 32 起 File.path 已移除，必须经 webUtils 取）
  pathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
});
