# MindDock 知坞

MindDock 知坞是一个明文笔记工作台：笔记与附件以 Markdown 文件的形式保存在本机，桌面端基于 Electron + React + TypeScript 构建，同步与数据引擎使用 [@joplin/lib](https://github.com/laurent22/joplin/tree/dev/packages/lib)。

> 本仓库只包含桌面端源码。移动端与服务端不在开源范围内。

## 功能

- 明文笔记：文件夹即笔记本，Markdown 文件可以直接用其它编辑器打开
- 文件预览：内置 PDF、Office、CAD、Typst 等格式的查看器
- 截图：区域截图与长截图拼接，支持 OCR 文字识别
- 凭据保险库：主口令加密保存，支持 Windows Hello（指纹 / 人脸 / PIN）快捷解锁
- 文件保险库：用主口令加密指定的 Markdown 文件
- 同步：Joplin Server 或本地目录
- MCP 服务与 AI 辅助
- 自动更新：启动后自动检查 GitHub Releases 上的新版本，下载完成后重启安装

## 下载

在 [Releases](https://github.com/bot3145/MindDock/releases) 下载 Windows 安装包。

## 从源码构建

环境要求：Node.js 20.19 或更高版本。

```bash
npm install
npm run build      # 编译主进程与渲染层
npm run dist       # 生成 Windows 安装包
```

其它命令：`npm run dev` 开发调试，`npm test` 运行单元测试，`npm run typecheck` 类型检查。

## 许可证

本项目的引擎内核来自 `@joplin/lib`（AGPL-3.0-or-later），因此本项目整体以 [GNU Affero General Public License v3](LICENSE) 或更高版本发布。内置的第三方组件及其许可证信息，见 `public/` 下各组件自带的 LICENSE / NOTICE 文件。
