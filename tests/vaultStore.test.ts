// 保险库存储：加密落盘、解锁/锁定、找回码恢复、改口令、重发邮件
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {
  initVaultStore,
  normalizeRecoveryCode,
  vaultDelete,
  vaultDeleteGroup,
  vaultGroupCreate,
  vaultGroups,
  vaultImportSourceDir,
  vaultList,
  vaultLock,
  vaultPurgeOrphans,
  vaultMailSettings,
  vaultRead,
  vaultRecover,
  vaultRecoveryCode,
  vaultRenameGroup,
  vaultResendRecovery,
  vaultSetMail,
  vaultSetPasscode,
  vaultSetup,
  vaultStatus,
  vaultUnlock,
  vaultWrite,
  type SecretBox,
  type VaultMailSettings,
} from '../electron/services/vaultStore';
import { encryptText } from '../electron/services/fileVault';

const plainBox: SecretBox = { encrypt: (s) => Buffer.from(s, 'utf8'), decrypt: (b) => b.toString('utf8') };

let tmp = '';
const mails: string[] = [];
let server: net.Server | null = null;
let port = 0;

function fakeMailServer(): Promise<number> {
  return new Promise((resolve) => {
    server = net.createServer((sock) => {
      sock.setEncoding('utf8');
      sock.write('220 fake ESMTP\r\n');
      let inData = false;
      let buf = '';
      let body = '';
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (inData) {
            if (line === '.') {
              inData = false;
              mails.push(body);
              body = '';
              sock.write('250 queued\r\n');
            } else body += line + '\n';
            continue;
          }
          if (/^EHLO/i.test(line)) sock.write('250-fake\r\n250 AUTH PLAIN\r\n');
          else if (/^AUTH /i.test(line)) sock.write('235 ok\r\n');
          else if (/^(MAIL|RCPT)/i.test(line)) sock.write('250 ok\r\n');
          else if (/^DATA/i.test(line)) {
            inData = true;
            sock.write('354 go\r\n');
          } else if (/^QUIT/i.test(line)) {
            sock.write('221 bye\r\n');
            sock.end();
          } else sock.write('250 ok\r\n');
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve((server!.address() as net.AddressInfo).port));
  });
}

/** 解码邮件：连续的 base64 行（折行的正文）拼接后整体解码，避免把找回码从中间断开 */
const decodeMail = (raw: string): string => {
  const out: string[] = [];
  let acc: string[] = [];
  const flush = () => {
    if (acc.length > 0) out.push(Buffer.from(acc.join(''), 'base64').toString('utf8'));
    acc = [];
  };
  for (const l of raw.split('\n')) {
    if (/^[A-Za-z0-9+/=]+$/.test(l)) acc.push(l);
    else {
      flush();
      out.push(l);
    }
  }
  flush();
  return out.join('\n');
};
const codeFromMail = (raw: string): string | null => /([0-9A-Z]{5}(?:-[0-9A-Z]{5}){4})/.exec(decodeMail(raw))?.[1] ?? null;

const mail = (p: number): VaultMailSettings => ({ host: '127.0.0.1', port: p, security: 'plain', user: 'me@example.com' });
const PASS = 'correct-horse-电池';
const mailPwd = 'smtp-app-password';

beforeEach(async () => {
  fs.mkdirSync(path.join(process.cwd(), '.tmp-tests'), { recursive: true });
  tmp = fs.mkdtempSync(path.join(process.cwd(), '.tmp-tests', 'vault-'));
  mails.length = 0;
  port = await fakeMailServer();
  initVaultStore(tmp, plainBox);
});
afterEach(async () => {
  await new Promise((r) => server!.close(() => r(null)));
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows 占用：留给下一次清理 */
  }
});

const allDiskText = (): string => {
  const root = path.join(tmp, '保险库');
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out.push(fs.readFileSync(p).toString('latin1'));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.join('\n');
};

describe('保险库存储', () => {
  it('未初始化：status 未配置，任何读写都被拒绝', () => {
    expect(vaultStatus().configured).toBe(false);
    expect(() => vaultList()).toThrow('锁定');
  });

  it('初始化：邮件收到找回码；口令与数据密钥都不以明文落盘；默认已解锁', async () => {
    const r = await vaultSetup({ passcode: PASS, email: 'me@example.com', mail: mail(port), mailPassword: mailPwd });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.mailed).toBe(true);
    expect(mails.length).toBe(1);
    expect(codeFromMail(mails[0]!)).toBe(r.recoveryCode);
    const st = vaultStatus();
    expect(st.configured).toBe(true);
    expect(st.unlocked).toBe(true);
    expect(st.email).toBe('me@example.com');
    expect(st.mailReady).toBe(true);
    expect(st.entryCount).toBe(0);
    const disk = allDiskText();
    expect(disk).not.toContain(PASS);
    expect(disk).not.toContain(r.recoveryCode);
    expect(disk).not.toContain(r.recoveryCode.replace(/-/g, ''));
  });

  it('初始化校验：口令太短 / 邮箱格式错误 / 没有发信邮箱 / 重复初始化', async () => {
    expect((await vaultSetup({ passcode: 'ab', email: 'a@b.co', mail: mail(port), mailPassword: mailPwd })).ok).toBe(false);
    expect((await vaultSetup({ passcode: PASS, email: 'not-mail', mail: mail(port), mailPassword: mailPwd })).ok).toBe(false);
    expect((await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: null, mailPassword: mailPwd })).ok).toBe(false);
    const ok = await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    expect(ok.ok).toBe(true);
    expect((await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd })).ok).toBe(false);
  });

  it('增删改查：条目加密落盘（磁盘上搜不到名称和密码），列表按分组排序', async () => {
    await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    const a = vaultWrite({ title: 'GitLab(内网)', group: '服务器', fields: [{ k: '账号', v: 'root', secret: false }, { k: '密码', v: 'S3cret-密码!', secret: true }], notes: '备注一行' });
    const b = vaultWrite({ title: 'OKR宝塔', fields: [{ k: '凭据', v: 'user / pass', secret: true }] });
    const c = vaultWrite({ title: ' NAS ', group: '服务器', fields: [{ k: 'ip', v: '10.0.0.1', secret: false }] });
    expect(a.id).toMatch(/^[0-9a-f]{16}$/);
    expect(vaultList().map((e) => e.title)).toEqual(['GitLab(内网)', 'NAS', 'OKR宝塔']); // 服务器组在前，未分组在后
    expect(b.group).toBe('未分组');
    expect(c.title).toBe('NAS');
    const read = vaultRead(a.id);
    expect(read.fields[1]).toEqual({ k: '密码', v: 'S3cret-密码!', secret: true });
    const disk = allDiskText();
    expect(disk).not.toContain('GitLab');
    expect(disk).not.toContain('S3cret');
    // 更新
    vaultWrite({ id: a.id, title: 'GitLab(内网)', group: '服务器', fields: [{ k: '密码', v: 'new-pass', secret: true }] });
    expect(vaultRead(a.id).fields[0]!.v).toBe('new-pass');
    // 删除
    vaultDelete(a.id);
    expect(vaultList().map((e) => e.id)).not.toContain(a.id);
    // 自动识别敏感字段
    const auto = vaultWrite({ title: 'x', fields: [{ k: 'token', v: 't', secret: false }] });
    expect(vaultRead(auto.id).fields[0]!.secret).toBe(true);
  });

  it('凭据类型：指定则落盘并可读回；未传保留原值（如仅移动分组）；传空 / 未知则清除', async () => {
    await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    const e = vaultWrite({ title: 'GitHub', kind: 'login', fields: [{ k: '网址', v: 'https://github.com', secret: false }] });
    expect(vaultRead(e.id).kind).toBe('login');
    expect(vaultList()[0]!.kind).toBe('login');
    // 仅移动分组：没传 kind → 保留
    vaultWrite({ id: e.id, title: 'GitHub', group: '工作', fields: e.fields });
    expect(vaultRead(e.id).kind).toBe('login');
    expect(vaultRead(e.id).group).toBe('工作');
    // 传空串 = 回到自动识别
    vaultWrite({ id: e.id, title: 'GitHub', fields: e.fields, kind: '' });
    expect(vaultRead(e.id).kind).toBeUndefined();
    // 未知 id 不落盘
    const bad = vaultWrite({ title: 'x', kind: 'not-a-kind', fields: [] });
    expect(vaultRead(bad.id).kind).toBeUndefined();
    // 新建时不传 → 也没有
    expect(vaultWrite({ title: 'y', fields: [] }).kind).toBeUndefined();
  });

  it('锁定后拒绝访问；口令错误被拒且变慢；正确口令解锁', async () => {
    await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    vaultWrite({ title: 'T', fields: [] });
    vaultLock();
    expect(vaultStatus().unlocked).toBe(false);
    expect(() => vaultList()).toThrow('锁定');
    const t0 = Date.now();
    const bad = await vaultUnlock('wrong');
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('口令错误');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
    const ok = await vaultUnlock(PASS);
    expect(ok.ok).toBe(true);
    expect(vaultList().length).toBe(1);
  });

  it('忘记口令：用邮件里的找回码恢复 → 设置新口令 → 旧口令失效、数据完好', async () => {
    const r = await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    if (!r.ok) throw new Error('setup failed');
    vaultWrite({ title: '重要凭据', fields: [{ k: '密码', v: 'p@ss', secret: true }] });
    vaultLock();
    // 装作忘了口令
    expect((await vaultUnlock('forgotten')).ok).toBe(false);
    const code = codeFromMail(mails[0]!)!;
    // 找回码大小写 / 易混字母 / 分隔符容错
    const messy = code.toLowerCase().replace(/-/g, ' ').replace(/o/g, '0');
    const rec = await vaultRecover(messy);
    expect(rec.ok).toBe(true);
    expect(vaultStatus().mustSetPasscode).toBe(true);
    expect(vaultList()[0]!.title).toBe('重要凭据');
    expect(vaultRecoveryCode()).toBe(code);
    expect((await vaultRecover('AAAAA-AAAAA-AAAAA-AAAAA-AAAAA')).ok).toBe(false);
    const np = await vaultSetPasscode('brand-new-pass');
    expect(np.ok).toBe(true);
    expect(vaultStatus().mustSetPasscode).toBe(false);
    vaultLock();
    expect((await vaultUnlock(PASS)).ok).toBe(false);
    expect((await vaultUnlock('brand-new-pass')).ok).toBe(true);
    expect(vaultRead(vaultList()[0]!.id).fields[0]!.v).toBe('p@ss');
  });

  it('锁定状态下重发找回码邮件（用保存的邮箱密码）；每小时最多 3 封；改邮箱后发到新地址', async () => {
    const r = await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    if (!r.ok) throw new Error('setup failed');
    vaultLock();
    const s1 = await vaultResendRecovery();
    expect(s1.ok).toBe(true);
    expect(mails.length).toBe(2);
    expect(codeFromMail(mails[1]!)).toBe(r.recoveryCode);
    expect((await vaultResendRecovery('wrong-mail-password')).ok).toBe(false);
    expect((await vaultResendRecovery()).ok).toBe(true);
    expect((await vaultResendRecovery()).ok).toBe(true); // 第 3 封（密码错误那次不计数）
    const limited = await vaultResendRecovery();
    expect(limited.ok).toBe(false);
    expect(limited.cooldownSec).toBeGreaterThan(0);
    expect(mails.length).toBe(4); // 初始化 1 封 + 重发 3 封
    expect((await vaultUnlock(PASS)).ok).toBe(true);
    expect(vaultMailSettings()).toEqual({ mail: mail(port), email: 'a@b.co', passwordSaved: true });
    expect((await vaultSetMail({ email: 'new@x.io' })).ok).toBe(true);
    expect(vaultStatus().email).toBe('new@x.io');
  });

  it('分组：重命名分组批量迁移；删除分组删除其中全部条目', async () => {
    await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    vaultWrite({ title: 'a', group: 'G1', fields: [] });
    vaultWrite({ title: 'b', group: 'G1', fields: [] });
    vaultWrite({ title: 'c', group: 'G2', fields: [] });
    expect(vaultRenameGroup('G1', 'G9').count).toBe(2);
    expect(vaultList().map((e) => `${e.title}:${e.group}`)).toEqual(['c:G2', 'a:G9', 'b:G9']);
    expect(vaultDeleteGroup('G9').count).toBe(2);
    expect(vaultList().map((e) => e.title)).toEqual(['c']);
  });

  it('找回码规范化：去分隔符、大写、I/L→1、O→0', () => {
    expect(normalizeRecoveryCode('abcde-fghij klmno')).toBe('ABCDEFGH1JK1MN0');
  });
  it('分组登记：空分组可保存（不需要凭据）；改名 / 删除同步登记名单；凭据移走后分组仍在', async () => {
    await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    expect(vaultGroups()).toEqual([]);
    expect(vaultGroupCreate('  云主机 ')).toEqual({ name: '云主机', created: true });
    expect(vaultGroupCreate('云主机')).toEqual({ name: '云主机', created: false });
    expect(() => vaultGroupCreate('   ')).toThrow('分组名不能为空');
    const a = vaultWrite({ title: 'a', group: '云主机', fields: [] });
    vaultWrite({ title: 'b', group: 'G2', fields: [] });
    // 排序与列表一致（zh-Hans-CN 排序）；「未分组」没有凭据时不会出现
    expect(vaultGroups()).toEqual(['云主机', 'G2']);
    // 把凭据都移走 → 空分组还在
    vaultWrite({ id: a.id, title: 'a', group: 'G2', fields: [] });
    expect(vaultGroups()).toEqual(['云主机', 'G2']);
    // 改名单里有的分组（哪怕里面已没有凭据）→ 新名字留在名单里
    vaultRenameGroup('云主机', '主机');
    expect(vaultGroups()).toEqual(['主机', 'G2']);
    // 删除空分组：只删登记，不动任何凭据
    expect(vaultDeleteGroup('主机')).toEqual({ count: 0 });
    expect(vaultGroups()).toEqual(['G2']);
    expect(vaultList().length).toBe(2);
    // 写一条到「未分组」→ 它也进入名单，并且排最后
    vaultWrite({ title: 'c', fields: [] });
    expect(vaultGroups()).toEqual(['G2', '未分组']);
    // 分组名单加密落盘，磁盘上搜不到组名
    expect(allDiskText()).not.toContain('云主机');
  });

  it('凭据源文件夹导入：扫描 *.md 确定性解析加密入库，同名跳过，源文件保留且磁盘无明文', async () => {
    await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    fs.writeFileSync(path.join(tmp, 'NAS-192.0.2.161-凭据.md'), ['# NAS 凭据', '', '## 管理界面', '- 地址：http://192.0.2.9', '- 账号：admin'].join('\n'), 'utf8');
    fs.writeFileSync(path.join(tmp, '抖音火山.md'), ['账号：dy-user', '密码：dy-pass'].join('\n'), 'utf8');
    expect(vaultImportSourceDir()).toEqual({ imported: 2, skipped: 0, files: 2 }); // 一篇文档一条，不按小节拆分
    // 幂等：重复扫描不再重复导入
    expect(vaultImportSourceDir()).toEqual({ imported: 0, skipped: 2, files: 2 });
    const titles = vaultList().map((e) => e.title);
    expect(titles).toContain('NAS 凭据');
    expect(titles).toContain('抖音火山');
    // 源文件保留（用户备份语义）
    expect(fs.existsSync(path.join(tmp, 'NAS-192.0.2.161-凭据.md'))).toBe(true);
    // 加密落盘：entries 密文不含任何明文
    const storeDir = path.join(tmp, '.store', 'entries');
    const enc = fs.readFileSync(path.join(storeDir, fs.readdirSync(storeDir)[0]), 'utf8');
    expect(enc).not.toContain('admin');
    expect(enc).not.toContain('dy-pass');
    // 字段结构：拆成 账号/地址 字段且标敏感
    const e = vaultList().find((x) => x.title === 'NAS 凭据')!;
    expect(e.fields.map((f) => `${f.k}:${f.secret ? 1 : 0}`)).toEqual(['地址:1', '账号:1']);
  });

  it('凭据源文件夹导入：已按主口令加密的 *.md.enc 同样扫描导入（明文被文件保险库加密删除后仍可导入）；口令对不上的跳过', async () => {
    await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    fs.writeFileSync(path.join(tmp, '新设备.md.enc'), encryptText(['# 新设备', '', '账号：dev', '密码：dev-pass'].join('\n'), PASS));
    const stale = encryptText('账号：old\n', 'not-the-passcode');
    fs.writeFileSync(path.join(tmp, '旧口令文件.md.enc'), stale);
    expect(vaultImportSourceDir()).toEqual({ imported: 1, skipped: 1, files: 2 });
    const list = vaultList();
    expect(list.map((x) => x.title)).toEqual(['新设备']);
    expect(list[0]!.fields.map((f) => `${f.k}:${f.secret ? 1 : 0}`)).toEqual(['账号:1', '密码:1']);
    // 只读导入：加密源文件一个字节都没动
    expect(fs.readFileSync(path.join(tmp, '旧口令文件.md.enc')).equals(stale)).toBe(true);
  });

  it('保险库重新初始化（数据密钥更换）后：旧条目解不开 → 状态单列「可读数 / 失效数」；清除失效记录只删解不开的文件', async () => {
    await vaultSetup({ passcode: PASS, email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    vaultWrite({ title: '旧记录', fields: [{ k: '密码', v: 'old-secret', secret: true }] });
    expect(vaultStatus()).toMatchObject({ unlocked: true, entryCount: 1, orphanEntries: 0 });
    // 模拟重新初始化：旧的元数据（数据密钥）没了，用新口令重新建库 → 旧条目文件还在但解不开
    fs.unlinkSync(path.join(tmp, '.store', 'vault.json'));
    const r = await vaultSetup({ passcode: 'new-pass-123', email: 'a@b.co', mail: mail(port), mailPassword: mailPwd });
    expect(r.ok).toBe(true);
    expect(vaultList()).toEqual([]);
    expect(vaultStatus()).toMatchObject({ unlocked: true, entryCount: 0, orphanEntries: 1 });
    // 新写入的条目正常，失效数不变
    vaultWrite({ title: '新记录', fields: [{ k: '密码', v: 'new-secret', secret: true }] });
    expect(vaultStatus()).toMatchObject({ entryCount: 1, orphanEntries: 1 });
    // 清除：只删解不开的那一个
    expect(vaultPurgeOrphans()).toEqual({ removed: 1, kept: 1 });
    expect(vaultStatus()).toMatchObject({ entryCount: 1, orphanEntries: 0 });
    expect(vaultList().map((e) => e.title)).toEqual(['新记录']);
    expect(fs.readdirSync(path.join(tmp, '.store', 'entries')).length).toBe(1);
    // 锁定后两项都为 null
    vaultLock();
    expect(vaultStatus()).toMatchObject({ unlocked: false, entryCount: null, orphanEntries: null });
    expect(() => vaultPurgeOrphans()).toThrow('锁定');
  });
});
