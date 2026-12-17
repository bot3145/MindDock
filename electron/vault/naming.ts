// Vault 命名净化（ADR-7 细则 1）：Windows 非法字符净化，原名存映射表保证可逆。
// 规则：
//  - \ / : * ? " < > | 与 0x00-0x1F → 全角对应或下划线
//  - 结尾的空格/点（Windows 不允许）→ 去除
//  - Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）→ 前缀 `_`
//  - 空结果 → `_`

const ILLEGAL_MAP: Record<string, string> = {
  '\\': '＼',
  '/': '／',
  ':': '：',
  '*': '＊',
  '?': '？',
  '"': '＂',
  '<': '＜',
  '>': '＞',
  '|': '｜',
};

const RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

export function sanitizeSegment(name: string): string {
  let out = '';
  for (const ch of name) {
    if (ILLEGAL_MAP[ch]) out += ILLEGAL_MAP[ch];
    else if (ch.charCodeAt(0) < 0x20) out += '_';
    else out += ch;
  }
  // 去掉结尾空格/点
  out = out.replace(/[ .]+$/u, '');
  // 保留名（不带扩展名部分）
  const stem = out.split('.')[0].toUpperCase();
  if (RESERVED.has(stem)) out = '_' + out;
  if (!out) out = '_';
  return out;
}

export function sanitizeRelPath(relPath: string): string {
  return relPath
    .split('/')
    .filter((s) => s.length > 0 && s !== '.' && s !== '..')
    .map(sanitizeSegment)
    .join('/');
}

// 是否需要净化（原名可直接落盘则不净化，映射表不必记录）
export function needsSanitize(name: string): boolean {
  return sanitizeSegment(name) !== name;
}

// 同名冲突加序号后缀：note.md → note-2.md → note-3.md
export function disambiguate(name: string, exists: (candidate: string) => boolean): string {
  if (!exists(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 2; i < 10000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!exists(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}
