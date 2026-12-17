// 凭据类型（主进程校验 + 渲染层显示共用；与 electron/services/vaultStore 的 VaultEntry.kind 对应）
//
// 类型来源优先级：用户在编辑器里明确选择（kind 落盘） > 按字段名 / 字段值 / 标题推断（inferKind）。
// 这里只做纯函数，不依赖 React / Electron；列表里的「链接可跳转」「账号 / 密码列」也从字段里按同一规则提取。

export interface EntryKindDef {
  id: string;
  label: string;
  icon: string;
}

export const ENTRY_KINDS: readonly EntryKindDef[] = [
  { id: 'login', label: '网站登录', icon: '🌐' },
  { id: 'email', label: '邮箱', icon: '✉️' },
  { id: 'wifi', label: 'Wi-Fi', icon: '📶' },
  { id: 'card', label: '银行卡', icon: '💳' },
  { id: 'license', label: '软件许可', icon: '🧾' },
  { id: 'server', label: '服务器', icon: '🖥️' },
  { id: 'identity', label: '身份信息', icon: '🪪' },
  { id: 'key', label: '密钥', icon: '🗝️' },
  { id: 'token', label: '令牌', icon: '🎫' },
  { id: 'note', label: '私密笔记', icon: '📝' },
  { id: 'account', label: '账号密码', icon: '👤' },
  { id: 'other', label: '其他', icon: '🔑' },
];

export interface KindField {
  k: string;
  v: string;
  secret: boolean;
}

export interface KindEntry {
  title: string;
  fields: KindField[];
  notes?: string;
  kind?: string;
}

const FALLBACK: EntryKindDef = ENTRY_KINDS[ENTRY_KINDS.length - 1]!;

export const isKnownKind = (id: unknown): id is string => typeof id === 'string' && ENTRY_KINDS.some((k) => k.id === id);

/** 落盘前归一：空串 / 未知 id → ''（表示「自动识别」，不存） */
export function normalizeKind(id: unknown): string {
  return isKnownKind(id) ? id : '';
}

export function kindDef(id: string | undefined): EntryKindDef {
  return ENTRY_KINDS.find((k) => k.id === id) ?? FALLBACK;
}

const URL_RE = /^(https?:\/\/|www\.)\S+$/i;
const HOST_ONLY_RE = /^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/\S*)?$/i;
const IP_RE = /^(\d{1,3}\.){3}\d{1,3}(:\d{1,5})?(\/\S*)?$/;
const LINK_KEY_RE = /网址|链接|url|网站|site|host|主页|首页|地址|域名|domain/i;
/** 一段文本里出现的所有链接（备注、自由文本字段） */
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`）)】\]}，。；、]+|www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"'`）)】\]}，。；、]*)?/gi;

/** 字段值像链接 → 返回可直接在浏览器打开的 URL。
 *  敏感字段一般不当链接；但旧版导入把所有字段都标成了敏感，所以字段名本身像链接（网址 / 链接 / url…）且值是网址的照样识别。 */
export function urlOfField(f: KindField): string | null {
  const v = (f?.v ?? '').trim();
  if (!v) return null;
  const linkKey = LINK_KEY_RE.test(f.k ?? '');
  if (f.secret && !linkKey) return null;
  if (URL_RE.test(v)) return /^https?:/i.test(v) ? v : `https://${v}`;
  if (linkKey && (HOST_ONLY_RE.test(v) || IP_RE.test(v))) return `https://${v}`;
  return null;
}

/** 文本里的全部链接（去重、补 https://） */
export function urlsIn(text: string | undefined): string[] {
  const out: string[] = [];
  for (const m of (text ?? '').match(URL_IN_TEXT_RE) ?? []) {
    const url = /^https?:/i.test(m) ? m : `https://${m}`;
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

/** 把一段文本切成「普通片段 / 链接」序列：备注等自由文本渲染成可点击链接用 */
export function linkify(text: string | undefined): Array<string | { url: string }> {
  const s = text ?? '';
  const out: Array<string | { url: string }> = [];
  let last = 0;
  for (const m of s.matchAll(URL_IN_TEXT_RE)) {
    const i = m.index ?? 0;
    if (i > last) out.push(s.slice(last, i));
    out.push({ url: /^https?:/i.test(m[0]) ? m[0] : `https://${m[0]}` });
    last = i + m[0].length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

export interface EntryLink {
  url: string;
  /** 来自哪个字段（备注里抓到的链接没有字段） */
  field?: KindField;
}

/** 一条凭据里的全部链接：先是链接字段（按顺序），再是备注里出现的链接；按 url 去重 */
export function linksOf(e: KindEntry): EntryLink[] {
  const out: EntryLink[] = [];
  const seen = new Set<string>();
  for (const f of e.fields ?? []) {
    const url = urlOfField(f);
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push({ url, field: f });
    }
  }
  for (const url of urlsIn(e.notes)) {
    if (!seen.has(url)) {
      seen.add(url);
      out.push({ url });
    }
  }
  return out;
}

/** 第一个链接（兼容旧调用） */
export function linkOf(e: KindEntry): { url: string; field: KindField } | null {
  const l = linksOf(e)[0];
  return l && l.field ? { url: l.url, field: l.field } : l ? { url: l.url, field: { k: '链接', v: l.url, secret: false } } : null;
}

/** 列表「账号」列：第一个非敏感、非链接、有值的字段 */
export function accountOf(e: KindEntry): KindField | null {
  return (e.fields ?? []).find((f) => !f.secret && f.v && !urlOfField(f)) ?? null;
}

/** 链接显示用：有主机名就显示主机名，否则原样 */
export function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host || url;
  } catch {
    return url;
  }
}

/** 用户没选类型时，按字段名 / 字段值 / 标题推断 */
export function inferKind(e: KindEntry): string {
  if (isKnownKind(e.kind)) return e.kind;
  const fields = e.fields ?? [];
  const hasNotes = !!(e.notes ?? '').trim();
  if (fields.length === 0) return hasNotes ? 'note' : 'other';
  const text = `${e.title ?? ''} ${fields.map((f) => f.k).join(' ')}`.toLowerCase();
  const has = (re: RegExp) => re.test(text);
  if (has(/ssid|wi-?fi|无线|网络名|网络密码/)) return 'wifi';
  if (has(/卡号|cvv|cvc|安全码|有效期|银行卡|信用卡|card/)) return 'card';
  if (has(/身份证|证件|护照|驾照|驾驶证/)) return 'identity';
  // 密钥 / 令牌：只看敏感字段的名字（标题里的「服务器」等不参与），且字段名里带「密码 / 许可」的不算
  const secretNames = fields.filter((f) => f.secret && f.v).map((f) => f.k.toLowerCase()).join(' ');
  const secretIs = (re: RegExp) => re.test(secretNames) && !/密码|口令|许可|license|序列号/.test(secretNames);
  if (secretIs(/令牌|token|api[- ]?(密钥|key)|访问令牌/)) return 'token';
  if (secretIs(/私钥|private[- ]?key|密钥|\bkey\b/)) return 'key';
  if (has(/许可|license|序列号|激活码|注册码|授权码|serial/)) return 'license';
  if (has(/主机|服务器|\bip\b|ssh|端口|port|host|server|数据库|database/)) return 'server';
  if (has(/邮箱|e-?mail|mail/)) return 'email';
  if (linksOf(e).length > 0) return 'login';
  if (fields.some((f) => f.secret && f.v)) return 'account';
  return hasNotes && fields.every((f) => !f.v) ? 'note' : 'other';
}

// ---------- 旧版凭据（WorkTop lite → 凭据.md → 导入保险库）----------
// 旧版把一条凭据整段塞在一个字段里：`凭据: {"id":"…","type":"password","label":"密码","username":"root","secret":"ENC:v1:…","expires":"…"}`
// 这里把它解析成结构化字段：id 没有实际意义直接丢掉；type 映射为凭据类型；username → 账号；secret → 以 label 命名的敏感字段。
export interface LegacyCred {
  type: string;
  label: string;
  username: string;
  secret: string;
  expires?: string;
}

/** 字段值是旧版凭据 JSON（至少含 secret / username 之一）→ 解析结果；否则 null */
export function parseLegacyCred(v: unknown): LegacyCred | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s.startsWith('{')) return null;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const str = (k: string) => (typeof j[k] === 'string' ? (j[k] as string).trim() : '');
  if (!('secret' in j) && !('username' in j)) return null;
  return {
    type: str('type').toLowerCase(),
    label: str('label'),
    username: str('username'),
    secret: str('secret'),
    expires: str('expires') || undefined,
  };
}

/** 旧版 type → 凭据类型 id */
export function kindFromLegacyType(type: string, e?: KindEntry): string {
  if (/private[- ]?key|ssh[- ]?key/.test(type)) return 'key';
  if (/token|api[- ]?key|access[- ]?key/.test(type)) return 'token';
  if (/password|passwd/.test(type)) return e && linksOf(e).length > 0 ? 'login' : 'account';
  return isKnownKind(type) ? type : 'other';
}

/** 旧版密文信封（WorkTop lite 加密后的 secret）：没有旧版密钥只能原样展示 / 复制 */
export function isEncEnvelope(v: string): boolean {
  return /^ENC:v1:\S+$/.test((v ?? '').trim());
}

/** 旧版凭据字段 → 结构化字段（就地改传入条目；返回是否发生了转换） */
export function normalizeLegacyEntry<T extends KindEntry>(e: T): boolean {
  let changed = false;
  const out: KindField[] = [];
  for (const f of e.fields ?? []) {
    const c = parseLegacyCred(f.v);
    if (!c) {
      out.push(f);
      continue;
    }
    changed = true;
    if (c.username && !out.some((x) => x.k === '账号')) out.push({ k: '账号', v: c.username, secret: false });
    if (c.secret) out.push({ k: c.label || '密码', v: c.secret, secret: true });
    if (c.expires) {
      const line = `有效期至 ${c.expires}`;
      if (!(e.notes ?? '').includes(line)) e.notes = [e.notes ?? '', line].filter(Boolean).join('\n');
    }
    if (!e.kind) e.kind = kindFromLegacyType(c.type, { ...e, fields: out });
  }
  if (changed) e.fields = out;
  return changed;
}
