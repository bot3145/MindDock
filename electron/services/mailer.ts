// 精简 SMTP 发信客户端（主进程；不引入第三方依赖）。用途：忘记主口令时把「找回码」发到用户邮箱等系统邮件。
// 支持：隐式 TLS（常见 465）/ 明文连接后 STARTTLS 升级（常见 587）/ 明文（仅本机测试）；
//       AUTH PLAIN 与 AUTH LOGIN；UTF-8 邮件（主题 RFC 2047 B 编码，正文 base64，纯文本 + HTML 双部分）。
// 不支持 OAuth2：Gmail / Outlook 等个人账号需在邮箱设置里开启 SMTP 并使用「应用专用密码」。
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

export type SmtpSecurity = 'ssl' | 'starttls' | 'plain';

export interface SmtpConfig {
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string;
  password: string;
  /** 发件地址；缺省 = user */
  from?: string;
  /** 发件人显示名；缺省 MindDock 知坞 */
  fromName?: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  /** 纯文本版本；缺省由 html 去标签得到 */
  text?: string;
}

export interface SendResult {
  ok: boolean;
  error?: string;
  /** 服务器对 DATA 的应答（成功时） */
  response?: string;
}

const CRLF = '\r\n';
const EHLO_NAME = 'MindDock';

interface Reply {
  code: number;
  lines: string[];
}

/**
 * 按行读取 SMTP 应答的连接。多行应答形如 "250-PIPELINING" / "250 AUTH LOGIN"：
 * 第 4 个字符是 '-' 表示后面还有行，是 ' '（或行只有 3 位状态码）表示应答结束。
 */
class SmtpConn {
  private buf = '';
  private lines: string[] = [];
  private waiter: { resolve: (r: Reply) => void; reject: (e: Error) => void } | null = null;
  ended = false;

  constructor(public sock: net.Socket) {
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      this.buf += chunk;
      let i: number;
      while ((i = this.buf.indexOf(CRLF)) >= 0) {
        this.lines.push(this.buf.slice(0, i));
        this.buf = this.buf.slice(i + CRLF.length);
      }
      this.flush();
    });
    sock.on('error', (e) => this.fail(e));
    sock.on('close', () => this.fail(new Error('邮件服务器关闭了连接')));
    sock.on('timeout', () => {
      this.fail(new Error('等待邮件服务器响应超时'));
      this.end();
    });
  }

  private fail(e: unknown): void {
    if (this.ended) return;
    const err = new Error(trimError(e));
    const w = this.waiter;
    this.waiter = null;
    w?.reject(err);
  }

  private flush(): void {
    if (!this.waiter) return;
    const last = this.lines[this.lines.length - 1];
    const complete = last !== undefined && (last.length < 4 || last[3] === ' ');
    if (!complete) return;
    const all = this.lines;
    this.lines = [];
    const w = this.waiter!;
    this.waiter = null;
    w.resolve({ code: Number(all[all.length - 1]!.slice(0, 3)), lines: all });
  }

  readResponse(): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.flush();
    });
  }

  async cmd(line: string): Promise<Reply> {
    this.sock.write(line + CRLF);
    return this.readResponse();
  }

  /** 升级 STARTTLS 前：停止在旧 socket 上收数据（保留旧对象的等待者处理） */
  detachData(): void {
    this.ended = true;
    this.sock.removeAllListeners('data');
    this.sock.removeAllListeners('close');
    this.sock.removeAllListeners('timeout');
    const w = this.waiter;
    this.waiter = null;
    w?.reject(new Error('连接已升级'));
  }

  end(): void {
    this.ended = true;
    try {
      this.sock.end();
    } catch {
      /* ignore */
    }
  }
}

function trimError(e: unknown): string {
  const m = String((e as Error)?.message ?? e ?? '').replace(/^Error:\s*/, '');
  return m || '未知错误';
}

/** RFC 2047 B 编码（UTF-8 主题/显示名） */
function encodeHeader(s: string): string {
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

/** base64 正文按 76 列折行（RFC 5322 行长限制） */
function wrap76(b: string): string {
  return b.replace(/(.{76})/g, `$1${CRLF}`);
}

export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildMessage(cfg: SmtpConfig, msg: MailMessage): string {
  const fromAddr = (cfg.from || cfg.user).trim();
  const fromName = (cfg.fromName ?? 'MindDock 知坞').trim();
  const boundary = `----mdk-${crypto.randomBytes(12).toString('hex')}`;
  const text = (msg.text ?? htmlToText(msg.html)).replace(/\r?\n/g, CRLF);
  const lines = [
    `From: ${fromName ? `${encodeHeader(fromName)} ` : ''}<${fromAddr}>`,
    `To: <${msg.to.trim()}>`,
    `Subject: ${encodeHeader(msg.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    'X-Mailer: MindDock',
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from(text, 'utf8').toString('base64')),
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from(msg.html, 'utf8').toString('base64')),
    '',
    `--${boundary}--`,
    '',
  ];
  return lines.join(CRLF);
}

/** SMTP 点填充：正文中以 "." 开头的行前面再补一个 "." */
function dotStuff(body: string): string {
  return body.replace(/(^|\r\n)\./g, '$1..');
}

async function openSocket(cfg: SmtpConfig, timeoutMs: number): Promise<net.Socket> {
  const onHandshake = (sock: net.Socket, evt: 'connect' | 'secureConnect') =>
    new Promise<void>((resolve, reject) => {
      sock.setTimeout(timeoutMs);
      sock.once(evt, () => resolve());
      sock.once('error', (e) => reject(new Error(trimError(e))));
      sock.once('timeout', () => reject(new Error('连接邮件服务器超时')));
    });
  if (cfg.security === 'ssl') {
    const sock = tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host });
    await onHandshake(sock, 'secureConnect');
    return sock;
  }
  const sock = net.connect({ host: cfg.host, port: cfg.port });
  await onHandshake(sock, 'connect');
  return sock;
}

/**
 * 发送一封邮件。失败时返回 { ok:false, error }（不抛出，便于界面直接提示）。
 */
export async function sendMail(cfg: SmtpConfig, msg: MailMessage, opts: { timeoutMs?: number } = {}): Promise<SendResult> {
  const timeoutMs = opts.timeoutMs ?? 20000;
  let conn: SmtpConn | null = null;
  try {
    if (!cfg.host || !cfg.port) return { ok: false, error: '邮件服务器地址或端口未填写' };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(msg.to.trim())) return { ok: false, error: `收件邮箱格式不正确：${msg.to}` };
    conn = new SmtpConn(await openSocket(cfg, timeoutMs));
    const expect = (r: Reply, ok: number[], what: string): Reply => {
      if (!ok.includes(r.code)) throw new Error(`${what}失败（${r.code} ${r.lines[r.lines.length - 1] ?? ''}）`.trim());
      return r;
    };
    expect(await conn.readResponse(), [220], '连接');
    let ehlo = expect(await conn.cmd(`EHLO ${EHLO_NAME}`), [250], '握手');
    let secured = cfg.security === 'ssl';
    if (!secured && cfg.security === 'starttls') {
      if (!ehlo.lines.some((l) => /^250[ -]STARTTLS\b/i.test(l))) throw new Error('邮件服务器不支持 STARTTLS，请改用 SSL 端口（如 465）');
      expect(await conn.cmd('STARTTLS'), [220], 'STARTTLS 升级');
      const upgraded = tls.connect({ socket: conn.sock, servername: cfg.host, rejectUnauthorized: true });
      conn.detachData();
      await new Promise<void>((resolve, reject) => {
        upgraded.setTimeout(timeoutMs);
        upgraded.once('secureConnect', () => resolve());
        upgraded.once('error', (e) => reject(new Error(trimError(e))));
        upgraded.once('timeout', () => reject(new Error('STARTTLS 升级超时')));
      });
      conn = new SmtpConn(upgraded);
      secured = true;
      ehlo = expect(await conn.cmd(`EHLO ${EHLO_NAME}`), [250], '握手');
    }
    if (!secured && cfg.security !== 'plain') throw new Error('连接未加密，已中止发送');
    // 认证：服务器声明了 PLAIN 就用 PLAIN，否则用 LOGIN
    const auths = ehlo.lines.flatMap((l) => (/^250[ -]AUTH\s+(.+)$/i.test(l) ? l.replace(/^250[ -]AUTH\s+/i, '').split(/\s+/) : []));
    const hasPlain = auths.some((a) => /^PLAIN$/i.test(a));
    const hasLogin = auths.some((a) => /^LOGIN$/i.test(a));
    if (cfg.user) {
      if (hasPlain || !hasLogin) {
        expect(await conn.cmd(`AUTH PLAIN ${Buffer.from(`\u0000${cfg.user}\u0000${cfg.password}`, 'utf8').toString('base64')}`), [235], '登录');
      } else {
        expect(await conn.cmd('AUTH LOGIN'), [334], '登录');
        expect(await conn.cmd(Buffer.from(cfg.user, 'utf8').toString('base64')), [334], '登录（账号）');
        expect(await conn.cmd(Buffer.from(cfg.password, 'utf8').toString('base64')), [235], '登录（请确认已在邮箱设置里开启 SMTP，并使用应用专用密码）');
      }
    }
    const from = (cfg.from || cfg.user).trim();
    expect(await conn.cmd(`MAIL FROM:<${from}>`), [250], '发件人被拒绝');
    expect(await conn.cmd(`RCPT TO:<${msg.to.trim()}>`), [250, 251], '收件人被拒绝');
    expect(await conn.cmd('DATA'), [354], '开始投递');
    conn.sock.write(dotStuff(buildMessage(cfg, msg)) + CRLF + '.' + CRLF);
    const data = expect(await conn.readResponse(), [250], '投递');
    void conn.cmd('QUIT').catch(() => undefined);
    conn.end();
    return { ok: true, response: data.lines[data.lines.length - 1] };
  } catch (e) {
    conn?.end();
    return { ok: false, error: trimError(e) };
  }
}
