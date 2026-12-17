// 保险库「不加密模式」（v4.5）：明文建库、明文读写、随时在加密 ⇄ 不加密之间整体切换（文件 / 条目 / 分组一起转换）。
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  initVaultStore,
  vaultGroupCreate,
  vaultGroups,
  vaultIsPlain,
  vaultList,
  vaultLock,
  vaultMailSettings,
  vaultRead,
  vaultRestoreEncrypted,
  vaultRecover,
  vaultSessionPass,
  vaultSetMail,
  vaultSetPasscode,
  vaultSetPlain,
  vaultSetup,
  vaultStatus,
  vaultUnlock,
  vaultWrite,
  type SecretBox,
} from '../electron/services/vaultStore';
import { decryptText, encryptText, listFileVault, readFileVault, writeVaultFile, importVaultFiles } from '../electron/services/fileVault';

const plainBox: SecretBox = { encrypt: (s) => Buffer.from(s, 'utf8'), decrypt: (b) => b.toString('utf8') };
const PASS = 'plain-pass-1';
const MAIL = { host: '127.0.0.1', port: 1, security: 'plain' as const, user: 'e2e@example.com' };

let dir = '';
beforeEach(() => {
  const base = path.join(process.cwd(), '.tmp-tests');
  fs.mkdirSync(base, { recursive: true });
  dir = fs.mkdtempSync(path.join(base, 'mdk-plain-'));
  initVaultStore(dir, plainBox);
});

describe('不加密模式：建库与读写', () => {
  it('明文建库：不需要口令 / 邮箱，始终是打开状态；条目与文档都是磁盘上的明文', async () => {
    const r = await vaultSetup({ passcode: '', email: '', mail: null, mailPassword: null, plain: true });
    expect(r.ok).toBe(true);
    expect(vaultIsPlain()).toBe(true);
    const st = vaultStatus();
    expect(st).toMatchObject({ configured: true, unlocked: true, plain: true, mustSetPasscode: false, email: null });
    vaultLock(); // 没有口令，锁不住
    expect(vaultStatus().unlocked).toBe(true);

    const e = vaultWrite({ title: '路由器', group: '网络', fields: [{ k: '密码', v: 'PLAIN-SECRET-1', secret: true }], notes: '' });
    expect(vaultRead(e.id).fields[0]!.v).toBe('PLAIN-SECRET-1');
    const json = fs.readFileSync(path.join(dir, '.store', 'entries', `${e.id}.json`), 'utf8');
    expect(json).toContain('PLAIN-SECRET-1'); // 明文落盘，不加密
    expect(fs.existsSync(path.join(dir, '.store', 'entries', `${e.id}.enc`))).toBe(false);
    vaultGroupCreate('空分组'); // 只登记在分组名单里
    expect(vaultGroups()).toEqual(expect.arrayContaining(['网络', '空分组']));
    expect(fs.readFileSync(path.join(dir, '.store', 'groups.json'), 'utf8')).toContain('空分组');

    const out = writeVaultFile(dir, '服务器/登录.md', '# 登录\n\nroot / PLAIN-DOC-2\n', '', true);
    expect(out).toBe('服务器/登录.md');
    expect(fs.readFileSync(path.join(dir, '服务器', '登录.md'), 'utf8')).toContain('PLAIN-DOC-2');
    expect(readFileVault(dir, out, null)).toContain('PLAIN-DOC-2');
    expect(listFileVault(dir).map((f) => [f.file, f.encrypted])).toEqual([['服务器/登录.md', false]]);
    // 保存时指到旧的 .md.enc 名也落成 .md，并清掉同名密文
    writeVaultFile(dir, '服务器/登录.md.enc', '改写后的内容', '', true);
    expect(fs.existsSync(path.join(dir, '服务器', '登录.md.enc'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '服务器', '登录.md'), 'utf8')).toBe('改写后的内容');
  });

  it('不加密模式下口令 / 找回 / 邮箱相关操作给出明确原因', async () => {
    await vaultSetup({ passcode: '', email: '', mail: null, mailPassword: null, plain: true });
    expect((await vaultUnlock('whatever')).ok).toBe(true); // 本来就是打开的
    expect(await vaultRecover('AAAAA-AAAAA-AAAAA-AAAAA-AAAAA')).toMatchObject({ ok: false });
    expect(await vaultSetPasscode('abcd')).toMatchObject({ ok: false });
    expect(await vaultSetMail({ email: 'a@b.co' })).toMatchObject({ ok: false });
  });

  it('不加密模式下 vaultSessionPass 为 null、导入文件不炸（回归：报 Cannot read properties of null (reading pass)）', async () => {
    await vaultSetup({ passcode: '', email: '', mail: null, mailPassword: null, plain: true });
    expect(vaultSessionPass()).toBeNull();
    // 与 ipc 的 importIntoVault 同一条路径：pass 取会话口令（不加密模式为 null），plain = true
    const src = path.join(dir, '待导入.md');
    fs.writeFileSync(src, '# 待导入\n\nPLAIN-IMPORT-9\n', 'utf8');
    const r = importVaultFiles(dir, [src], vaultSessionPass(), '', true);
    expect(r.failed).toEqual([]);
    expect(r.imported.map((x) => [x.name, x.file])).toEqual([['待导入-2', '待导入-2.md']]); // 源文件就在凭据目录里，导入成同名 -2
    expect(fs.readFileSync(path.join(dir, '待导入-2.md'), 'utf8')).toContain('PLAIN-IMPORT-9');
    // 未加密时读 / 写 / 导入都不需要口令
    expect(readFileVault(dir, '待导入-2.md', vaultSessionPass())).toContain('PLAIN-IMPORT-9');
  });
});

describe('不加密模式：与加密模式互相切换', () => {
  it('加密 → 不加密：文件解成明文、条目 / 分组改存明文 JSON，内容不变，之后没有口令', async () => {
    const s = await vaultSetup({ passcode: PASS, email: 'me@example.com', mail: MAIL, mailPassword: null });
    expect(s.ok).toBe(true);
    const e = vaultWrite({ title: '路由器', fields: [{ k: '密码', v: 'SECRET-1', secret: true }] });
    vaultGroupCreate('网络');
    writeVaultFile(dir, '网络/登录.md', '# 登录\n\nroot / DOC-1\n', PASS);
    expect(fs.existsSync(path.join(dir, '网络', '登录.md.enc'))).toBe(true);

    const r = await vaultSetPlain(true, undefined, dir);
    expect(r).toMatchObject({ ok: true, filesConverted: 1, filesFailed: 0, entriesConverted: 1 });
    expect(vaultStatus()).toMatchObject({ plain: true, unlocked: true });
    expect(fs.existsSync(path.join(dir, '网络', '登录.md.enc'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '网络', '登录.md'), 'utf8')).toContain('DOC-1');
    expect(vaultRead(e.id).fields[0]!.v).toBe('SECRET-1');
    expect(fs.readFileSync(path.join(dir, '.store', 'entries', `${e.id}.json`), 'utf8')).toContain('SECRET-1');
    expect(fs.existsSync(path.join(dir, '.store', 'entries', `${e.id}.enc`))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.store', 'groups.json'))).toBe(true);
    expect(vaultGroups()).toContain('网络');
  });

  it('不加密 → 加密：等同首次设置（新口令），明文全部加密并删除明文；解锁后内容不变；再切回不加密也一致', async () => {
    await vaultSetup({ passcode: '', email: '', mail: null, mailPassword: null, plain: true });
    const e = vaultWrite({ title: '路由器', group: '网络', fields: [{ k: '密码', v: 'SECRET-2', secret: true }] });
    vaultGroupCreate('空分组');
    writeVaultFile(dir, '网络/登录.md', '# 登录\n\nroot / DOC-2\n', '', true);

    const r = await vaultSetPlain(false, { passcode: PASS, email: 'me@example.com', mail: MAIL, mailPassword: null }, dir);
    expect(r).toMatchObject({ ok: true, filesConverted: 1, filesFailed: 0, entriesConverted: 1 });
    expect(typeof r.recoveryCode).toBe('string');
    const st = vaultStatus();
    expect(st).toMatchObject({ plain: false, unlocked: true, email: 'me@example.com' });
    expect(fs.existsSync(path.join(dir, '网络', '登录.md'))).toBe(false);
    expect(decryptText(fs.readFileSync(path.join(dir, '网络', '登录.md.enc')), PASS)).toContain('DOC-2');
    expect(fs.existsSync(path.join(dir, '.store', 'entries', `${e.id}.json`))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.store', 'entries', `${e.id}.enc`)).includes('SECRET-2')).toBe(false);

    vaultLock();
    expect(vaultStatus().unlocked).toBe(false);
    expect(await vaultUnlock('wrong-pass')).toMatchObject({ ok: false });
    expect(await vaultUnlock(PASS)).toMatchObject({ ok: true });
    expect(vaultRead(e.id).fields[0]!.v).toBe('SECRET-2');
    expect(vaultGroups()).toEqual(expect.arrayContaining(['网络', '空分组']));

    const back = await vaultSetPlain(true, undefined, dir);
    expect(back).toMatchObject({ ok: true, filesConverted: 1, filesFailed: 0 });
    expect(vaultRead(e.id).fields[0]!.v).toBe('SECRET-2');
    expect(fs.readFileSync(path.join(dir, '网络', '登录.md'), 'utf8')).toContain('DOC-2');
    expect(vaultList().map((x) => x.title)).toEqual(['路由器']);
  });

  it('经找回码进入的会话没有口令：加密文件一个都解不开，全部保持密文并计入 filesFailed', async () => {
    const s = await vaultSetup({ passcode: PASS, email: 'me@example.com', mail: MAIL, mailPassword: null });
    writeVaultFile(dir, 'a.md', '# A\n', PASS);
    writeVaultFile(dir, 'b.md', '# 别的口令\n', 'another-pass');
    vaultLock();
    expect(await vaultRecover((s as { recoveryCode: string }).recoveryCode)).toMatchObject({ ok: true });
    const r = await vaultSetPlain(true, undefined, dir);
    expect(r).toMatchObject({ ok: true, filesConverted: 0, filesFailed: 2 });
    expect(fs.existsSync(path.join(dir, 'a.md.enc'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'b.md.enc'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'a.md'))).toBe(false);
    expect(vaultStatus().plain).toBe(true);
  });

  it('锁定状态下不能改成不加密（要先解锁）；重复切换同一模式直接成功', async () => {
    await vaultSetup({ passcode: PASS, email: 'me@example.com', mail: MAIL, mailPassword: null });
    vaultLock();
    expect(await vaultSetPlain(true, undefined, dir)).toMatchObject({ ok: false });
    expect(await vaultUnlock(PASS)).toMatchObject({ ok: true });
    expect(await vaultSetPlain(false, undefined, dir)).toMatchObject({ ok: true });
    await vaultSetPlain(true, undefined, dir);
    expect(await vaultSetPlain(true, undefined, dir)).toMatchObject({ ok: true, filesConverted: 0 });
  });

  it('外部放进来的 .md.enc（旧文件）在不加密模式下照常显示为加密文件，有口令的会话里仍能读', async () => {
    await vaultSetup({ passcode: '', email: '', mail: null, mailPassword: null, plain: true });
    fs.writeFileSync(path.join(dir, '旧.md.enc'), encryptText('# 旧\n', 'old'));
    expect(listFileVault(dir).map((f) => f.encrypted)).toEqual([true]);
    expect(() => readFileVault(dir, '旧.md.enc', null)).toThrow(/主口令/);
    expect(readFileVault(dir, '旧.md.enc', 'old')).toBe('# 旧\n');
  });
});

describe('用原主口令恢复加密（不加密 → 加密，保留原设置）', () => {
  it('原主口令 + 原找回码 + 原邮箱都保留，条目与分组重新加密', async () => {
    const s = await vaultSetup({ passcode: PASS, email: 'me@example.com', mail: MAIL, mailPassword: null });
    const code = (s as { recoveryCode: string }).recoveryCode;
    vaultWrite({ title: '路由器', group: '网络', fields: [{ k: '密码', v: 'SECRET-1', secret: true }], notes: '' });
    expect(await vaultSetPlain(true, undefined, dir)).toMatchObject({ ok: true });
    expect(vaultIsPlain()).toBe(true);
    // 不加密模式下也回传此前记录的邮箱配置（供「改回加密」回填）
    expect(vaultMailSettings()).toMatchObject({ mail: MAIL, email: 'me@example.com' });
    // 错口令被拒，状态不变
    expect(await vaultRestoreEncrypted('wrong-pass')).toMatchObject({ ok: false });
    expect(vaultIsPlain()).toBe(true);
    // 原主口令恢复
    expect(await vaultRestoreEncrypted(PASS)).toMatchObject({ ok: true, entriesConverted: 1 });
    expect(vaultIsPlain()).toBe(false);
    expect(vaultStatus()).toMatchObject({ unlocked: true, plain: false, email: 'me@example.com' });
    expect(vaultSessionPass()).toBe(PASS);
    expect(vaultList().map((e) => [e.title, e.group, e.fields[0]!.v])).toEqual([['路由器', '网络', 'SECRET-1']]);
    expect(vaultGroups()).toEqual(['网络']);
    const store = path.join(dir, '.store');
    expect(fs.existsSync(path.join(store, 'groups.enc'))).toBe(true);
    expect(fs.existsSync(path.join(store, 'groups.json'))).toBe(false);
    const ents = fs.readdirSync(path.join(store, 'entries'));
    expect(ents.some((n) => n.endsWith('.enc'))).toBe(true);
    expect(ents.some((n) => n.endsWith('.json'))).toBe(false);
    // 原找回码仍可解锁
    vaultLock();
    expect(await vaultRecover(code)).toMatchObject({ ok: true });
  });

  it('从未设置过主口令的明文库：恢复加密给出明确原因', async () => {
    await vaultSetup({ passcode: '', email: '', mail: null, mailPassword: null, plain: true });
    const r = await vaultRestoreEncrypted(PASS);
    expect(r).toMatchObject({ ok: false });
    expect(vaultIsPlain()).toBe(true);
  });
});
