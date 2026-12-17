// 图片资源类型（vite 打包为 URL / 小图内联）。
// 必须放在**非模块**文件里：含 import/export 的文件是模块，其中的 declare module 不是环境声明。
declare module '*.png' {
  const src: string;
  export default src;
}
