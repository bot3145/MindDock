import { defineConfig } from 'vitest/config';

// @joplin/lib 为 CJS 包（无 exports 字段）：内联转换以获得正确的默认导出互操作
// 类型断言绕过 vitest 2.x 的配置类型收窄
const inlineDeps = [/@joplin[/\\]lib/] as never;

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 60000,
    // 单文件串行，避免并发写同一临时目录
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    deps: { inline: inlineDeps },
  },
  define: {
    'process.env.NODE_ENV': '"test"',
  },
});
