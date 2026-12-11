/* mailer.js — 极简 SMTP 发信（零依赖）
 *
 * 只用 Node 内置的 net / tls，按最保守的 SMTP 流程走：
 *   - 465 端口：建连即 TLS
 *   - 其它端口：EHLO → STARTTLS（服务器支持时）→ AUTH
 * 支持 AUTH LOGIN / AUTH PLAIN，UTF-8 主题与正文（base64）。
 *
 * 配置来源是站点设置里的 mailbox（见 features.js 的 /mail 接口）：
 *   { host, port, secure, user, pass, fromName, fromEmail }
 * QQ / 163 / 企业邮 都可以用「授权码」当 pass。
 */
const net = require('net');
const tls = require('tls');

const CRLF = '\r\n';

function encodeHeader(str) {
  const s = String(str == null ? '' : str);
  if (!/[^\x20-\x7e]/.test(s)) return s;
  return '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
}

/** 一条命令一条回复：多行回复（250-xxx）要读到「码 + 空格」那行才结束 */
class SmtpSession {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.waiters = [];
    this.closed = false;
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      this.buffer += chunk;
      this.flush();
    });
    socket.on('close', () => { this.closed = true; this.flush(); });
    socket.on('error', err => {
      this.closed = true;
      const waiters = this.waiters.splice(0);
      waiters.forEach(w => w.reject(err));
    });
  }

  flush() {
    while (this.waiters.length) {
      const line = this.takeReply();
      if (line == null) return;
      this.waiters.shift().resolve(line);
    }
  }

  takeReply() {
    const lines = this.buffer.split(CRLF);
    for (let i = 0; i < lines.length - 1; i++) {
      const m = /^(\d{3})([ -])(.*)$/.exec(lines[i]);
      if (!m) continue;
      if (m[2] === ' ') {
        const body = lines.slice(0, i + 1).join(CRLF);
        this.buffer = lines.slice(i + 1).join(CRLF);
        return { code: Number(m[1]), text: body };
      }
    }
    return null;
  }

  read() {
    if (this.closed) return Promise.reject(new Error('SMTP 连接已关闭'));
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.flush();
    });
  }

  write(cmd) {
    if (this.closed) throw new Error('SMTP 连接已关闭');
    this.socket.write(cmd + CRLF);
  }

  async cmd(line) {
    this.write(line);
    return this.read();
  }

  async expect(line, okCodes) {
    const r = await this.cmd(line);
    const codes = okCodes || [250];
    if (!codes.includes(r.code)) {
      throw new Error('SMTP 拒绝：' + r.text.replace(/\s+/g, ' ').slice(0, 200));
    }
    return r;
  }

  upgrade() {
    return new Promise((resolve, reject) => {
      const raw = this.socket;
      raw.removeAllListeners('data');
      raw.removeAllListeners('close');
      raw.removeAllListeners('error');
      const secure = tls.connect({ socket: raw, servername: this.servername || undefined }, () => resolve(new SmtpSession(secure)));
      secure.once('error', reject);
    });
  }

  quit() {
    try { this.socket.write('QUIT' + CRLF); } catch (e) {}
    try { this.socket.end(); } catch (e) {}
  }
}

function connect(cfg) {
  return new Promise((resolve, reject) => {
    const port = Number(cfg.port) || (cfg.secure ? 465 : 25);
    const opts = { host: cfg.host, port };
    const socket = cfg.secure
      ? tls.connect({ host: cfg.host, port, servername: cfg.host }, () => resolve(new SmtpSession(socket)))
      : net.connect(opts, () => resolve(new SmtpSession(socket)));
    socket.setTimeout(20000, () => {
      socket.destroy();
      reject(new Error('SMTP 连接超时，请检查主机 / 端口 / 网络'));
    });
    socket.once('error', reject);
    if (cfg.secure) socket.once('error', reject);
  });
}

/**
 * 发一封 HTML 邮件。
 * @param {object} cfg  { host, port, secure, user, pass, fromName, fromEmail }
 * @param {object} mail { to, subject, html, text }
 */
async function sendMail(cfg, mail) {
  if (!cfg || !cfg.host) throw new Error('尚未绑定发信邮箱');
  const from = String(cfg.fromEmail || cfg.user || '').trim();
  if (!from) throw new Error('发信邮箱缺少发件地址');
  const to = String((mail && mail.to) || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error('收件邮箱格式不正确');

  const session = await connect(cfg);
  try {
    const greeting = await session.read();
    if (greeting.code !== 220) throw new Error('SMTP 未就绪：' + greeting.text.slice(0, 120));

    let sess = session;
    let ehlo = await sess.expect('EHLO stzb.local', [250, 250]);
    const supportsStartTls = /STARTTLS/i.test(ehlo.text);
    if (!cfg.secure && supportsStartTls) {
      await sess.expect('STARTTLS', [220]);
      sess = await sess.upgrade();
      ehlo = await sess.expect('EHLO stzb.local', [250]);
    }

    const user = String(cfg.user || '');
    const pass = String(cfg.pass || '');
    if (user) {
      const mechs = String(ehlo.text || '').toUpperCase();
      if (mechs.includes('PLAIN')) {
        const token = Buffer.from('\u0000' + user + '\u0000' + pass, 'utf8').toString('base64');
        await sess.expect('AUTH PLAIN ' + token, [235]);
      } else {
        await sess.expect('AUTH LOGIN', [334]);
        await sess.expect(Buffer.from(user, 'utf8').toString('base64'), [334]);
        await sess.expect(Buffer.from(pass, 'utf8').toString('base64'), [235]);
      }
    }

    await sess.expect('MAIL FROM:<' + from + '>', [250]);
    await sess.expect('RCPT TO:<' + to + '>', [250, 251]);
    await sess.expect('DATA', [354]);

    const boundary = 'stzb_' + Date.now().toString(36);
    const subject = encodeHeader(mail.subject || '联合指挥系统');
    const html = String(mail.html || '');
    const text = String(mail.text || html.replace(/<[^>]+>/g, ''));
    const body = [
      'From: ' + encodeHeader(cfg.fromName || '联合指挥系统') + ' <' + from + '>',
      'To: <' + to + '>',
      'Subject: ' + subject,
      'MIME-Version: 1.0',
      'Date: ' + new Date().toUTCString(),
      'Message-ID: <' + Date.now() + '.' + Math.random().toString(36).slice(2) + '@' + from.split('@')[1] + '>',
      'Content-Type: multipart/alternative; boundary="' + boundary + '"',
      '',
      '--' + boundary,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1' + CRLF),
      '--' + boundary,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(html, 'utf8').toString('base64').replace(/(.{76})/g, '$1' + CRLF),
      '--' + boundary + '--',
      ''
    ].join(CRLF);
    // DATA 阶段按行发送，单独结尾的「.」
    const dotSafe = body.split(CRLF).map(l => (l.startsWith('.') ? '.' + l : l)).join(CRLF);
    sess.write(dotSafe + CRLF + '.');
    const done = await sess.read();
    if (done.code !== 250) throw new Error('SMTP 投递失败：' + done.text.replace(/\s+/g, ' ').slice(0, 200));
    sess.quit();
    return { ok: true };
  } catch (err) {
    try { session.quit(); } catch (e) {}
    throw err;
  }
}

module.exports = { sendMail };
