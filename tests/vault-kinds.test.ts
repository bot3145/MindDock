// 凭据类型（shared/vaultKinds）：用户指定优先、按字段推断、链接 / 账号提取 —— 凭据列表「类型 / 链接 / 账号」列的数据来源
import { describe, expect, it } from 'vitest';
import {
  ENTRY_KINDS,
  accountOf,
  hostOf,
  inferKind,
  isEncEnvelope,
  kindDef,
  kindFromLegacyType,
  linkOf,
  linkify,
  linksOf,
  normalizeKind,
  normalizeLegacyEntry,
  parseLegacyCred,
  urlOfField,
  urlsIn,
  type KindEntry,
} from '../shared/vaultKinds';

const f = (k: string, v: string, secret = false) => ({ k, v, secret });
const entry = (title: string, fields: KindEntry['fields'], notes = ''): KindEntry => ({ title, fields, notes });

describe('凭据类型推断', () => {
  it('用户指定的类型优先；未知 / 空类型归一为空串（回到自动识别）', () => {
    expect(inferKind({ title: '随便', fields: [f('账号', 'a'), f('密码', 'p', true)], kind: 'wifi' })).toBe('wifi'); // 指定优先于推断
    expect(normalizeKind('email')).toBe('email');
    expect(normalizeKind('')).toBe('');
    expect(normalizeKind('not-a-kind')).toBe('');
    expect(normalizeKind(undefined)).toBe('');
  });

  it('按字段名 / 标题 / 字段值推断常见类型', () => {
    expect(inferKind(entry('GitHub', [f('网址', 'https://github.com'), f('账号', 'alice'), f('密码', 'pw', true)]))).toBe('login');
    expect(inferKind(entry('公司 VPN', [f('链接', 'gitlab.example.com'), f('密码', 'pw', true)]))).toBe('login'); // 无协议头的域名也算链接
    expect(inferKind(entry('QQ邮箱', [f('账号', '123@qq.com'), f('密码', 'pw', true)]))).toBe('email');
    expect(inferKind(entry('办公室网络', [f('SSID', 'Office-5G'), f('密码', 'pw', true)]))).toBe('wifi');
    expect(inferKind(entry('招行信用卡', [f('卡号', '6225'), f('CVV', '123', true), f('有效期', '12/29')]))).toBe('card');
    expect(inferKind(entry('JetBrains', [f('许可证密钥', 'ABCD', true)]))).toBe('license');
    expect(inferKind(entry('GitLab(内网)', [f('主机', '10.0.0.5'), f('账号', 'root'), f('密码', 'pw', true)]))).toBe('server');
    expect(inferKind(entry('路由器后台', [f('IP', '192.168.1.1'), f('密码', 'pw', true)]))).toBe('server');
    expect(inferKind(entry('身份证', [f('身份证号', '110101'), f('姓名', '张三')]))).toBe('identity');
    expect(inferKind(entry('NAS', [f('账号', 'admin'), f('密码', 'pw', true)]))).toBe('account');
    expect(inferKind(entry('服务器密钥', [f('账号', 'root'), f('SSH 私钥', '-----BEGIN', true)]))).toBe('key');
    expect(inferKind(entry('开放平台', [f('AppID', 'wx1'), f('API 密钥', 'k', true)]))).toBe('token');
    expect(inferKind(entry('备忘', [], '只有备注没有字段'))).toBe('note');
    expect(inferKind(entry('空条目', []))).toBe('other');
    expect(inferKind(entry('碎片', [f('备注', '一段文字')]))).toBe('other');
  });

  it('类型表每项都有 id / 标签 / 图标，未知 id 回落到「其他」', () => {
    for (const k of ENTRY_KINDS) {
      expect(k.id).toBeTruthy();
      expect(k.label).toBeTruthy();
      expect(k.icon).toBeTruthy();
      expect(kindDef(k.id)).toBe(k);
    }
    expect(kindDef('nope').id).toBe('other');
    expect(kindDef(undefined).id).toBe('other');
  });
});

describe('列表列提取：链接 / 账号', () => {
  it('链接字段：http(s) / www. 开头的值，或字段名含「网址 / 链接 / url」且值是域名；敏感字段不当链接', () => {
    expect(urlOfField(f('网址', 'https://example.com/a?b=1'))).toBe('https://example.com/a?b=1');
    expect(urlOfField(f('官网', 'www.example.com'))).toBe('https://www.example.com');
    expect(urlOfField(f('链接', 'example.com/path'))).toBe('https://example.com/path');
    expect(urlOfField(f('备注', 'example.com'))).toBeNull(); // 字段名不像链接 → 不猜
    expect(urlOfField(f('密码', 'https://not-a-link', true))).toBeNull();
    expect(urlOfField(f('网址', '   '))).toBeNull();
  });

  it('linkOf 取第一个链接字段；accountOf 取第一个非敏感、非链接、有值的字段', () => {
    const e = entry('GitLab', [f('账号', 'root'), f('网址', 'https://gitlab.local'), f('密码', 'pw', true)]);
    expect(linkOf(e)?.url).toBe('https://gitlab.local');
    expect(accountOf(e)?.v).toBe('root');
    expect(accountOf(entry('x', [f('网址', 'a.com'), f('密码', 'pw', true)]))).toBeNull();
    expect(linkOf(entry('x', [f('账号', 'a')]))).toBeNull();
  });

  it('hostOf：有主机名显示主机名，解析不了原样返回', () => {
    expect(hostOf('https://gitlab.example.com:8443/x')).toBe('gitlab.example.com:8443');
    expect(hostOf('not a url')).toBe('not a url');
  });
});

describe('链接识别：字段里的链接（含旧版导入时被标成敏感的网址字段）+ 备注 / 自由文本里的链接', () => {
  const e = (fields: KindEntry['fields'], notes = ''): KindEntry => ({ title: 't', fields, notes });

  it('linksOf：链接字段按顺序 + 备注里的链接，去重；敏感字段只有字段名像链接才算', () => {
    const x = e(
      [
        { k: '账号', v: 'alice', secret: false },
        { k: '网址', v: 'https://example.com/login', secret: true }, // 旧版导入：全部字段 secret:true
        { k: '密码', v: 'https://not-a-link.example', secret: true }, // 敏感 + 字段名不像链接 → 不当链接
        { k: '备用地址', v: '10.0.0.5:8443/console', secret: false }, // 地址 + IP:端口 → 补 https://
        { k: 'www', v: 'www.example.org', secret: false },
      ],
      '官网 https://example.com/login 备用 www.foo.bar/x 已有 https://example.com/login',
    );
    expect(linksOf(x).map((l) => l.url)).toEqual(['https://example.com/login', 'https://10.0.0.5:8443/console', 'https://www.example.org', 'https://www.foo.bar/x']);
    expect(linksOf(x)[0].field?.k).toBe('网址');
    expect(linksOf(x)[3].field).toBeUndefined();
    expect(linkOf(x)?.url).toBe('https://example.com/login');
    expect(linksOf(e([{ k: '密码', v: 'p@ss', secret: true }]))).toEqual([]);
  });

  it('urlsIn / linkify：中文标点截断、补协议头、保留普通片段', () => {
    expect(urlsIn('见 https://a.io/x，然后 www.b.io/y。')).toEqual(['https://a.io/x', 'https://www.b.io/y']);
    expect(urlsIn(undefined)).toEqual([]);
    expect(linkify('前 www.b.io/y 后')).toEqual(['前 ', { url: 'https://www.b.io/y' }, ' 后']);
    expect(linkify('')).toEqual([]);
  });

  it('有链接的凭据推断为「网站登录」；旧版 password 类型 + 链接字段同理', () => {
    expect(inferKind(e([{ k: '账号', v: 'u', secret: false }, { k: '网址', v: 'https://x.io', secret: true }, { k: '密码', v: 'p', secret: true }]))).toBe('login');
    expect(kindFromLegacyType('password', e([{ k: '网址', v: 'https://x.io', secret: true }]))).toBe('login');
  });
});

describe('旧版凭据（凭据.md 的 `凭据: {JSON}`）解析', () => {
  const json = (o: Record<string, unknown>) => JSON.stringify(o);

  it('parseLegacyCred：含 secret / username 的 JSON 才算凭据；id 不进入结果', () => {
    const c = parseLegacyCred(json({ id: 'a0b1c2d3e4f5', type: 'password', label: '密码', username: 'root', secret: 'ENC:v1:AAAA:BBBB:CCCC' }));
    expect(c).toEqual({ type: 'password', label: '密码', username: 'root', secret: 'ENC:v1:AAAA:BBBB:CCCC', expires: undefined });
    expect(parseLegacyCred(json({ id: 'x', note: '只是个对象' }))).toBeNull(); // 没有 secret / username → 不当凭据
    expect(parseLegacyCred('not json')).toBeNull();
    expect(parseLegacyCred('[1,2]')).toBeNull();
    expect(parseLegacyCred('{"broken":')).toBeNull();
    expect(parseLegacyCred(undefined)).toBeNull();
  });

  it('normalizeLegacyEntry：凭据 JSON → 账号 + 以 label 命名的敏感字段；id 丢弃；type 映射为凭据类型；expires 进备注', () => {
    const e: KindEntry = {
      title: '海外云 Ubuntu',
      fields: [{ k: '凭据', v: json({ id: 'deadbeef', type: 'password', label: '密码', username: 'ubuntu', secret: 'ENC:v1:s:i:c', expires: '2027-01-01' }), secret: true }],
      notes: '',
    };
    expect(normalizeLegacyEntry(e)).toBe(true);
    expect(e.fields).toEqual([
      { k: '账号', v: 'ubuntu', secret: false },
      { k: '密码', v: 'ENC:v1:s:i:c', secret: true },
    ]);
    expect(JSON.stringify(e.fields)).not.toContain('deadbeef');
    expect(e.kind).toBe('account');
    expect(e.notes).toBe('有效期至 2027-01-01');
    // 列表列提取随之可用
    expect(accountOf(e)?.v).toBe('ubuntu');
    expect(linkOf(e)).toBeNull();
    expect(inferKind(e)).toBe('account');
  });

  it('normalizeLegacyEntry：私钥 / 令牌类型；已有账号字段不重复；无 label 的 secret 字段叫「密码」；普通字段原样保留', () => {
    const mk = (fields: KindEntry['fields'], title = ''): KindEntry => ({ title, fields });
    const key = mk([{ k: '凭据', v: json({ id: '1', type: 'private-key', label: '', username: '', secret: 'ENC:v1:a:b:c' }), secret: true }]);
    normalizeLegacyEntry(key);
    expect(key.fields).toEqual([{ k: '密码', v: 'ENC:v1:a:b:c', secret: true }]);
    expect(key.kind).toBe('key');
    const tok = mk([{ k: '账号', v: 'ops', secret: false }, { k: '凭据', v: json({ id: '2', type: 'token', label: '访问令牌', username: 'ops', secret: 'tok' }), secret: true }]);
    normalizeLegacyEntry(tok);
    expect(tok.fields.map((x) => x.k)).toEqual(['账号', '访问令牌']); // 已有账号 → 不重复加
    expect(tok.kind).toBe('token');
    const plain = mk([{ k: '网址', v: 'https://x.io', secret: false }, { k: '备注', v: '普通文本', secret: false }]);
    expect(normalizeLegacyEntry(plain)).toBe(false);
    expect(plain.fields.length).toBe(2);
    expect(plain.kind).toBeUndefined();
  });

  it('kindFromLegacyType / isEncEnvelope', () => {
    expect(kindFromLegacyType('password', { title: 't', fields: [{ k: '网址', v: 'https://a.com', secret: false }] })).toBe('login');
    expect(kindFromLegacyType('password')).toBe('account');
    expect(kindFromLegacyType('api-key')).toBe('token');
    expect(kindFromLegacyType('wifi')).toBe('wifi');
    expect(kindFromLegacyType('whatever')).toBe('other');
    expect(isEncEnvelope('ENC:v1:AAAA:BBBB:CCCC')).toBe(true);
    expect(isEncEnvelope('plain-password')).toBe(false);
    expect(isEncEnvelope('')).toBe(false);
  });
});
