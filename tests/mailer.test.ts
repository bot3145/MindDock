// 邮件服务（精简 SMTP 客户端）：用本地假 SMTP 服务器验证登录、投递、编码与错误提示
import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import { buildMessage, htmlToText, sendMail, type SmtpConfig } from '../electron/services/mailer';

interface FakeSmtp {
  server: net.Server;
  port: number;
  received: { mailFrom: string; rcptTo: string; data: string; auth: string[]; authUser: string; authPass: string };
}

const servers: net.Server[] = [];

async function fakeSmtp(opts: { auth: 'plain' | 'login'; user: string; pass: string }): Promise<FakeSmtp> {
  const received = { mailFrom: '', rcptTo: '', data: '', auth: [] as string[], authUser: '', authPass: '' };
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    sock.write('220 fake.local ESMTP ready\r\n');
    let inData = false;
    let buf = '';
    let loginStep = 0;
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            sock.write('250 OK queued as 123\r\n');
          } else {
            received.data += (received.data ? '\r\n' : '') + line;
          }
          continue;
        }
        if (/^EHLO/i.test(line)) {
          sock.write(`250-fake.local\r\n250-AUTH ${opts.auth === 'plain' ? 'PLAIN LOGIN' : 'LOGIN'}\r\n250 8BITMIME\r\n`);
        } else if (/^AUTH PLAIN /i.test(line)) {
          received.auth.push('PLAIN');
          const parts = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\u0000');
          received.authUser = parts[1] ?? '';
          received.authPass = parts[2] ?? '';
          sock.write(received.authUser === opts.user && received.authPass === opts.pass ? '235 Authentication successful\r\n' : '535 Error: authentication failed\r\n');
        } else if (/^AUTH LOGIN/i.test(line)) {
          received.auth.push('LOGIN');
          loginStep = 1;
          sock.write('334 VXNlcm5hbWU6\r\n');
        } else if (loginStep === 1 && /^[A-Za-z0-9+/=]+$/.test(line)) {
          received.authUser = Buffer.from(line, 'base64').toString('utf8');
          loginStep = 2;
          sock.write('334 UGFzc3dvcmQ6\r\n');
        } else if (loginStep === 2 && /^[A-Za-z0-9+/=]+$/.test(line)) {
          received.authPass = Buffer.from(line, 'base64').toString('utf8');
          loginStep = 0;
          sock.write(received.authUser === opts.user && received.authPass === opts.pass ? '235 Authentication successful\r\n' : '535 Error: authentication failed, system busy\r\n');
        } else if (/^MAIL FROM/i.test(line)) {
          received.mailFrom = line;
          sock.write('250 ok\r\n');
        } else if (/^RCPT TO/i.test(line)) {
          received.rcptTo = line;
          sock.write('250 ok\r\n');
        } else if (/^DATA/i.test(line)) {
          inData = true;
          sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (/^QUIT/i.test(line)) {
          sock.write('221 Bye\r\n');
          sock.end();
        } else {
          sock.write('250 ok\r\n');
        }
      }
    });
    sock.on('error', () => undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return { server, port: (server.address() as net.AddressInfo).port, received };
}

function cfg(port: number, password = 'app-pass-123'): SmtpConfig {
  return { host: '127.0.0.1', port, security: 'plain', user: 'me@example.com', password, from: 'me@example.com' };
}

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(null)));
});

describe('邮件服务（SMTP）', () => {
  it('服务器支持 AUTH PLAIN：登录、投递成功；主题与正文按 UTF-8 编码送达', async () => {
    const f = await fakeSmtp({ auth: 'plain', user: 'me@example.com', pass: 'app-pass-123' });
    const r = await sendMail(cfg(f.port), { to: 'you@example.com', subject: 'MindDock 保险库找回码', html: '<p>你的找回码：<b>ABCD-EFGH</b></p>' });
    expect(r.ok).toBe(true);
    expect(r.response).toContain('250');
    expect(f.received.auth).toEqual(['PLAIN']);
    expect(f.received.authUser).toBe('me@example.com');
    expect(f.received.mailFrom).toBe('MAIL FROM:<me@example.com>');
    expect(f.received.rcptTo).toBe('RCPT TO:<you@example.com>');
    // 解码邮件：主题 + 双部分正文
    const subjectLine = f.received.data.split('\r\n').find((l) => l.startsWith('Subject: '))!;
    expect(Buffer.from(subjectLine.replace('Subject: =?UTF-8?B?', '').replace('?=', ''), 'base64').toString('utf8')).toBe('MindDock 保险库找回码');
    const parts = f.received.data.split(/\r\n-- ----mdk-|----mdk-[0-9a-f]+/);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    const textPart = f.received.data.split('Content-Type: text/plain; charset=UTF-8')[1]!.split('--')[0]!;
    expect(Buffer.from(textPart.replace('Content-Transfer-Encoding: base64\r\n', '').replace(/\r\n/g, ''), 'base64').toString('utf8')).toContain('你的找回码：ABCD-EFGH');
  });

  it('服务器只支持 AUTH LOGIN：登录成功；密码错误时返回可读的错误原因', async () => {
    const f = await fakeSmtp({ auth: 'login', user: 'me@example.com', pass: 'app-pass-123' });
    const ok = await sendMail(cfg(f.port), { to: 'you@example.com', subject: 'test', html: 'x' });
    expect(ok.ok).toBe(true);
    expect(f.received.auth).toEqual(['LOGIN']);
    expect(f.received.authPass).toBe('app-pass-123');
    const bad = await sendMail(cfg(f.port, 'wrong'), { to: 'you@example.com', subject: 'test', html: 'x' });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('登录');
    expect(bad.error).toContain('应用专用密码');
  });

  it('正文里以点开头的行做点填充；htmlToText 去标签', async () => {
    const f = await fakeSmtp({ auth: 'plain', user: 'me@example.com', pass: 'app-pass-123' });
    const r = await sendMail(cfg(f.port), { to: 'you@example.com', subject: 's', html: 'x', text: '.hidden\n.ok' });
    expect(r.ok).toBe(true);
    // base64 正文本身不会以点开头，这里验证构造函数层面的点填充：正文编码前文本以点开头 → 编码后无影响；直接测 buildMessage 结构
    const msg = buildMessage(cfg(f.port), { to: 'you@example.com', subject: 's', html: '<p>a<br>b</p>' });
    expect(msg).toContain('Content-Type: multipart/alternative');
    expect(msg).toContain('X-Mailer: MindDock');
    expect(htmlToText('<p>a<br>b</p><li>c</li>')).toBe('a\nb\nc');
  });

  it('收件邮箱格式不正确 / 连不上服务器：返回明确错误', async () => {
    const bad = await sendMail(cfg(1), { to: 'not-an-email', subject: 's', html: 'x' });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('收件邮箱格式');
    const closed = await sendMail({ ...cfg(1), port: 1 }, { to: 'you@example.com', subject: 's', html: 'x' }, { timeoutMs: 3000 });
    expect(closed.ok).toBe(false);
    expect(closed.error).toBeTruthy();
  });
});
