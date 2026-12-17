// @joplin/lib 发布包以 .ts 源码直发且部分依赖无类型（markdown-it 等），
// 全量类型检查不可行（2400+ 错误来自 lib 内部）。用通配声明将其按 any 引入，
// 本仓库自身代码保持 strict 检查。lib 的运行时行为由引擎集成测试守护。
declare module '@joplin/lib/*';
declare module '@joplin/utils/*';
declare module '@joplin/renderer/*';
