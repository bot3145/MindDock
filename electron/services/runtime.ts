// 运行形态判定（主窗口与卡片窗口共用，避免各处各写一份 isPackaged）
//   - 正式：安装包（app.isPackaged），或从源码目录以 MINDDOCK_LAUNCH=release 运行已构建的 dist/
//           （桌面快捷方式 → scripts/launch.mjs 走这条：打开即最新构建，不依赖 Vite，不开 DevTools）
//   - 开发：其余情况（npm run dev）→ 渲染页加载 Vite 开发服务器
import { app } from 'electron';

export function isReleaseRuntime(): boolean {
  return app.isPackaged || process.env.MINDDOCK_LAUNCH === 'release';
}

/** 渲染页基地址：正式 = app:// 协议（dist/），开发 = Vite dev server */
export function rendererBaseUrl(): string {
  if (isReleaseRuntime()) return 'app://bundle/index.html';
  return process.env.MINDDOCK_RENDERER_URL ?? 'http://127.0.0.1:5173';
}
