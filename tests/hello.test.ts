// Windows Hello（指纹）本机快捷解锁：封存主口令、开启条件、解锁、口令变更、模式切换时作废。
// （系统弹窗本身由 bin/win/minddock-hello-verify.exe 调用 Windows Hello，这里覆盖与它衔接的保险库侧逻辑。）
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  initVaultStore,
  vaultHelloCanEnable,
  vaultHelloDisable,
  vaultHelloEnable,
  vaultHelloEnabled,
  vaultHelloUnlock,
  vaultLock,
  vaultRecover,
  vaultSessionPass,
  vaultSetPasscode,
  vaultSetPlain,
  vaultSetup,
  vaultStatus,
  vaultUnlock,
  type SecretBox,
} from '../electron/services/vaultStore';

/** 可逆的“系统安全存储”盒（密文不含明文口令） */
const sealedBox: SecretBox = {
  encrypt: (s) => Buffer.from('SEAL:' + Buffer.from(s, 'utf8').toString('base64'), 'utf8'),
  decrypt: (b) => {
    const t = b.toString('utf8');
    if (!t.startsWith('SEAL:')) return null;
    return Buffer.from(t.slice(5), 'base64').toString('utf8');
  },
};
const brokenBox: SecretBox = { encrypt: sealedBox.encrypt, decrypt: () => null };

const PASS = 'hello-pass-1';
const MAIL = { host: '127.0.0.1', port: 1, security: 'plain' as const, user: 'e2e@example.com' };

let dir = '';
let recoveryCode = '';

beforeEach(async () => {
  const base = path.join(process.cwd(), '.tmp-tests');
  fs.mkdirSync(base, { recursive: true });
  dir = fs.mkdtempSync(path.join(base, 'mdk-hello-'));
  initVaultStore(dir, sealedBox);
  const r = await vaultSetup({ passcode: PASS, email: 'me@example.com', mail: MAIL, mailPassword: null });
  expect(r.ok).toBe(true);
  if (r.ok) recoveryCode = r.recoveryCode;
});

describe('保险库指纹解锁登记与解封', () => {
  it('仅解锁且有主口令时可开启；封存的主口令不含明文；锁定后指纹解锁恢复会话（含文件口令）', async () => {
    expect(vaultStatus().helloEnabled).toBe(false);
    expect(vaultHelloCanEnable().ok).toBe(true);

    expect(vaultHelloEnable()).toEqual({ ok: true });
    expect(vaultStatus().helloEnabled).toBe(true);
    expect(vaultHelloEnabled()).toBe(true);

    // hello.dat 落盘的是系统安全存储的密文，不能直接读出主口令
    const disk = fs.readFileSync(path.join(dir, '.store', 'hello.dat'), 'utf8');
    expect(disk).toContain('"sealed"');
    expect(disk).not.toContain(PASS);

    vaultLock();
    expect(vaultStatus()).toMatchObject({ unlocked: false, helloEnabled: true });
    expect(vaultSessionPass()).toBeNull();
    expect(vaultHelloCanEnable().ok).toBe(false); // 锁定状态不能重设

    const r = await vaultHelloUnlock();
    expect(r.ok).toBe(true);
    expect(vaultStatus().unlocked).toBe(true);
    expect(vaultSessionPass()).toBe(PASS); // 文件保险库要用主口令解密

    // 关闭后登记清空、不能再指纹解锁
    expect(vaultHelloDisable()).toEqual({ ok: true });
    expect(vaultStatus().helloEnabled).toBe(false);
    vaultLock();
    expect((await vaultHelloUnlock()).ok).toBe(false);
  });

  it('改主口令后封存口令跟着换新；指纹解锁仍拿得到新口令', async () => {
    expect(vaultHelloEnable().ok).toBe(true);
    const r = await vaultSetPasscode('hello-pass-2');
    expect(r.ok).toBe(true);
    vaultLock();
    expect((await vaultHelloUnlock()).ok).toBe(true);
    expect(vaultSessionPass()).toBe('hello-pass-2');
    const disk = fs.readFileSync(path.join(dir, '.store', 'hello.dat'), 'utf8');
    expect(disk).not.toContain('hello-pass-2');
  });

  it('经找回码进入（没有主口令）不能开启 / 重设；切到不加密模式时登记作废', async () => {
    expect(vaultHelloEnable().ok).toBe(true);
    vaultLock();
    const rec = await vaultRecover(recoveryCode);
    expect(rec.ok).toBe(true);
    expect(vaultStatus().mustSetPasscode).toBe(true);
    expect(vaultSessionPass()).toBeNull();
    // 找回码会话拿不到主口令，不能开启 / 重设指纹解锁（文件保险库也要主口令才能解密）
    const can = vaultHelloCanEnable();
    expect(can.ok).toBe(false);
    expect(can.error).toContain('主口令');
    expect(vaultHelloEnable().ok).toBe(false);

    // 切到不加密模式（找回码会话也能切）：回来后没有指纹登记
    expect((await vaultSetPlain(true)).ok).toBe(true);
    expect(vaultStatus().helloEnabled).toBe(false);
    expect(fs.existsSync(path.join(dir, '.store', 'hello.dat'))).toBe(false);

    // 切回加密后没有指纹登记
    expect((await vaultSetPlain(false, { passcode: 'back-1', email: 'me@example.com', mail: MAIL, mailPassword: null })).ok).toBe(true);
    expect(vaultStatus().helloEnabled).toBe(false);
    vaultLock();
    await vaultUnlock('back-1');
    expect((await vaultHelloUnlock()).ok).toBe(false);
    expect(vaultHelloEnable().ok).toBe(true); // 重新解锁后才能再次开启
  });

  it('系统安全存储拿不到口令时登记作废并要求主口令重开；安全存储不可用不能开启', async () => {
    expect(vaultHelloEnable().ok).toBe(true);
    // 模拟换机器 / DPAPI 失效：换一个解不出原密文的盒
    initVaultStore(dir, brokenBox);
    const r = await vaultHelloUnlock();
    expect(r.ok).toBe(false);
    expect(vaultStatus().helloEnabled).toBe(false);

    // 没有安全存储时不能开启
    initVaultStore(dir, null);
    await vaultUnlock(PASS);
    expect(vaultHelloCanEnable().ok).toBe(false);
    expect(vaultHelloEnable().ok).toBe(false);
  });
});
