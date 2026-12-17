// 打包产物完整性标签修正（Windows）
//
// 背景：本项目所在目录（及其新建文件）可能带 Low 完整性标签（Mandatory Label\Low Mandatory Level）。
// Chromium/Electron 的 Windows 沙箱无法在低完整性进程里初始化，浏览器进程会直接 CHECK 失败自杀
// （退出码 0x80000003 STATUS_BREAKPOINT，进程在加载任何 JS 之前就消失，Windows 随后弹出
//  「应用程序已停止工作」之类的系统提示——表现为「桌面快捷方式点了没反应 / 被系统拦截」）。
//
// 修法：把打包输出（win-unpacked 目录树 + 安装包 exe）的完整性标签改回 Medium（普通用户程序的默认值）。
// 只处理打包产物，不动源码目录本身的标签。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** icacls 静默执行；失败只告警不抛出（不影响打包产物生成） */
function icacls(args) {
  const r = spawnSync('icacls', args, { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    const detail = ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(0, 3).join(' / ');
    console.warn('[integrity] icacls 失败:', args.join(' '), '->', detail || ('exit ' + r.status));
  }
  return r.status === 0;
}

/**
 * 把目标（文件或目录树）的完整性标签设为 Medium。
 * @param {string} target 文件或目录
 */
export function setMediumIntegrity(target) {
  if (!target) return false;
  if (process.platform !== 'win32') return false;
  if (!fs.existsSync(target)) return false;
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    // 目录自身 + 继承标记（(OI)(CI)：目录里以后新建的文件也保持 Medium）
    icacls([target, '/setintegritylevel', '(OI)(CI)M', '/Q', '/C']);
    // 目录树内已存在的所有文件
    icacls([target, '/setintegritylevel', 'M', '/T', '/Q', '/C']);
  } else {
    icacls([target, '/setintegritylevel', 'M', '/Q', '/C']);
  }
  console.log('[integrity] 已设为 Medium 完整性:', path.basename(target));
  return true;
}
