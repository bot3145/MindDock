import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileViewerRenderers } from '@file-viewer/vite-plugin';

// 渲染进程构建；主进程/preload 由 scripts/build-main.mjs（esbuild）负责
export default defineConfig({
  plugins: [react(), fileViewerRenderers({ copyAssets: true })],
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    watch: {
      // 开发期 Electron userData（.dev-userdata）位于项目根目录内，应用运行时会写入并被锁定的
      // 临时文件（*.tmp）；vite 的文件监视器对其 fs.watch 会抛 EBUSY 并导致 dev server 进程退出。
      // 其余为测试/构建产物目录，同样不属于源码，无需监视。
      // ⚠️ 原子写入类编辑器/Agent 会先写隐藏临时目录再 rename（形如 `.File.tsx.<pid>.<uuid>.tmpdir/File.tsx.tmp`），
      // glob 的 `**` 默认不进点开头目录段，必须显式 `.*.tmpdir` 模式，否则 fs.watch(EBUSY) 直接崩掉 dev server。
      ignored: [
        '**/.dev-userdata/**',
        '**/.tmp-tests/**',
        '**/.buildtmp/**',
        '**/dist-electron/**',
        '**/dist/**',
        '**/.*.tmpdir/**',
        '**/.*.tmpdir/*.tmp',
        '**/*.tmp',
      ],
    },
  },
  build: {
    outDir: 'dist',
    chunkSizeWarningLimit: 1600,
  },
});
