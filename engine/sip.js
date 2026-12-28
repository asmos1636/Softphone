'use strict';
// Минимальный SIP-клиент (UDP, G.711) для работы с АТС: регистрация с digest-авторизацией,
// входящие и исходящие звонки, RTP. Один звонок одновременно.
const dgram = require('dgram'), crypto = require('crypto'), { EventEmitter } = require('events');
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const rnd = n => crypto.randomBytes(n).toString('hex');
const COMPACT = { v: 'via', f: 'from', t: 'to', i: 'call-id', m: 'contact', c: 'content-type', l: 'content-length' };
const RU = { 486: 'Занято', 600: 'Занято', 603: 'Отклонено', 404: 'Номер не найден', 480: 'Недоступен', 487: 'Отменено', 408: 'Нет ответа', 503: 'АТС недоступна', 403: 'Запрещено' };

function parse(buf) {
  const txt = buf.toString('utf8'), i = txt.indexOf('\r\n\r\n');
  const lines = (i < 0 ? txt : txt.slice(0, i)).split('\r\n'), first = lines.shift(), body = i < 0 ? '' : txt.slice(i + 4), h = {};
  for (const l of lines) {
    const k = l.indexOf(':'); if (k < 0) continue;
    let n = l.slice(0, k).trim().toLowerCase(); n = COMPACT[n] || n;
    (h[n] = h[n] || []).push(l.slice(k + 1).trim());
  }
  const m = /^SIP\/2\.0 (\d+) ?(.*)$/.exec(first);
  if (m) return { status: +m[1], reason: m[2], h, body };
  const p = first.split(' '); return { method: p[0], uri: p[1], h, body };
}
const tagOf = s => (/;\s*tag=([^;>\s]+)/.exec(s) || [])[1];
const uriOf = s => { const m = /<([^>]+)>/.exec(s); return (m ? m[1] : s.split(';')[0]).trim(); };
const userOf = u => (/sips?:([^@;>]+)@/.exec(u) || [])[1];
const nameOf = s => { const m = /^\s*"?([^"<]*?)"?\s*</.exec(s); return m ? m[1].trim() : ''; };
function parseAuth(s) { const o = {}; (s || '').replace(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g, (_, k, a, b) => { o[k.toLowerCase()] = a !== undefined ? a : b; }); return o; }
function digest(method, uri, ch, user, pass) {
  const ha1 = md5(`${user}:${ch.realm}:${pass}`), ha2 = md5(`${method}:${uri}`);
  const qop = ch.qop && ch.qop.split(',').map(s => s.trim()).includes('auth') ? 'auth' : null, cnonce = rnd(4), nc = '00000001';
  const resp = qop ? md5(`${ha1}:${ch.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${ch.nonce}:${ha2}`);
  return `Digest username="${user}", realm="${ch.realm}", nonce="${ch.nonce}", uri="${uri}", response="${resp}", algorithm=MD5` +
    (qop ? `, qop=auth, cnonce="${cnonce}", nc=${nc}` : '') + (ch.opaque ? `, opaque="${ch.opaque}"` : '');
}
const sdpText = (ip, port, pts, direction = 'sendrecv') => ['v=0', `o=- ${Date.now()} 1 IN IP4 ${ip}`, 's=Softphone', `c=IN IP4 ${ip}`, 't=0 0', `m=audio ${port} RTP/AVP ${pts.join(' ')}`,
  ...pts.map(p => `a=rtpmap:${p} ${p === 8 ? 'PCMA' : 'PCMU'}/8000`), 'a=ptime:20', `a=${direction}`, ''].join('\r\n');
function parseSdp(b) {
  if (!b) return null; let ip = null, port = 0, pts = [], direction = 'sendrecv', rtcp = 0;
  for (const l of b.split(/\r?\n/)) {
    if (l.startsWith('c=')) ip = l.split(' ')[2];
    else if (l.startsWith('m=audio')) { const p = l.split(' '); port = +p[1]; pts = p.slice(3).map(Number); }
    else if (/^a=(sendrecv|sendonly|recvonly|inactive)$/.test(l)) direction = l.slice(2);
    else if (l.startsWith('a=rtcp:')) rtcp = parseInt(l.slice(7), 10) || 0;
  }
  const pt = pts.find(x => x === 8 || x === 0);
  return port && ip && pt !== undefined ? { ip, port, pt, direction, rtcpPort: rtcp || port + 1 } : null;
}
function localIp(host, port) {
  return new Promise(res => {
    const s = dgram.createSocket('udp4');
    s.on('error', () => { try { s.close(); } catch (e) {} res('127.0.0.1'); });
    s.connect(port, host, () => { const a = s.address().address; s.close(); res(a); });
  });
}

class Sip extends EventEmitter {
  constructor() { super(); this.call = null; this.ghost = null; this.registered = false; }

  async start(cfg) {
    this.stop(); this.cfg = cfg; this.cfg.login = cfg.login || cfg.user;
    const [host, port] = cfg.server.split(':'); this.host = host; this.port = +port || 5060;
    this.ip = await localIp(this.host, this.port);
    this.sock = dgram.createSocket('udp4');
    this.sock.on('message', m => { if (m.length > 20) this.onSip(m); });
    this.sock.on('error', e => this.regFail('сокет: ' + e.message));
    await new Promise(r => this.sock.bind(0, r));
    this.sport = this.sock.address().port;
    await this.openRtp();
    this.regId = rnd(8) + '@' + this.ip; this.regTag = rnd(4); this.regCseq = 0; this.regTried = false;
    this.doRegister();
    this.ka = setInterval(() => this.raw('\r\n\r\n'), (cfg.keepalive || 15) * 1000);
    this.stats = setInterval(() => { const c = this.call; if (c && c.answered) { c.answeredAt = c.answeredAt || Date.now(); this.traceNote(`RTP: отправлено ${c.txN || 0}, получено ${c.rxN || 0}, последний пакет ${c.lastRx ? Math.round((Date.now() - c.lastRx) / 1000) + ' с назад' : 'не было'}${c.held ? ', удержание' : ''}${c.remoteHeld ? ', собеседник на удержании' : ''}; RTCP отправлено ${c.rtcpTx || 0}, получено ${c.rtcpRx || 0}`); } }, 10000);
  }
  stop() {
    for (const t of ['regTo', 'regTimer']) clearTimeout(this[t]);
    clearInterval(this.ka); clearInterval(this.stats);
    if (this.call) this.stopRtcp(this.call);
    for (const s of ['sock', 'rtp', 'rtcp']) { try { this[s] && this[s].close(); } catch (e) {} this[s] = null; }
    if (this.call) { clearTimeout(this.call.to); if (this.call.reinvite) clearTimeout(this.call.reinvite.to); if (this.call.transfer) clearTimeout(this.call.transfer.to); if (this.call.dtmf) clearTimeout(this.call.dtmf.to); this.call = null; }
    this.registered = false;
  }
  openRtp() {
    // RTP на чётном порту, RTCP на следующем (порт+1), как требует RFC 3550
    return new Promise((res, rej) => {
      const attempt = p => {
        const next = () => p < 16600 ? attempt(p + 2) : rej(new Error('нет свободного RTP-порта'));
        const s = dgram.createSocket('udp4');
        s.once('error', () => { try { s.close(); } catch (e) {} next(); });
        s.bind(p, () => {
          s.removeAllListeners('error');
          const r = dgram.createSocket('udp4');
          r.once('error', () => { try { r.close(); s.close(); } catch (e) {} next(); });
          r.bind(p + 1, () => {
            r.removeAllListeners('error'); r.on('error', () => {});
            this.rtp = s; this.rtcp = r; this.rtpPort = p;
            s.on('message', m => this.onRtp(m)); r.on('message', m => this.onRtcp(m)); res();
          });
        });
      };
      attempt(16000 + 2 * Math.floor(Math.random() * 100));
    });
  }

  // ---- отправка ----
  raw(d) { if (this.sock) this.sock.send(Buffer.from(d), this.port, this.host); }
  send(start, h, body = '') { const s = [start, ...h, `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n'); this.raw(s); this.traceMsg('>>', s); return s; }
  // Журнал SIP (без паролей и тел сообщений): стартовая строка и служебные заголовки.
  traceMsg(dir, text) {
    if (!this.trace) return;
    const keep = /^(call-id|cseq|session-expires|min-se|supported|require|reason|event|expires|content-type):/i;
    const lines = String(text).split('\r\n'), head = lines.shift(), end = lines.indexOf('');
    const hdr = lines.slice(0, end < 0 ? lines.length : end).filter(l => keep.test(l)).map(l => l.slice(0, 90));
    this.trace(`${new Date().toISOString()} ${dir} ${head.slice(0, 120)} | ${hdr.join(' | ')}`);
  }
  traceNote(text) { if (this.trace) this.trace(`${new Date().toISOString()} -- ${text}`); }
  via(b) { return `SIP/2.0/UDP ${this.ip}:${this.sport};rport;branch=z9hG4bK${b || rnd(6)}`; }
  contact() { return `Contact: <sip:${this.cfg.user}@${this.ip}:${this.sport}>`; }
  reply(req, status, reason, o = {}) {
    const to = req.h.to[0];
    const h = [...req.h.via.map(v => 'Via: ' + v), 'From: ' + req.h.from[0], 'To: ' + to + (o.tag && !/;\s*tag=/.test(to) ? ';tag=' + o.tag : ''),
      'Call-ID: ' + req.h['call-id'][0], 'CSeq: ' + req.h.cseq[0], 'User-Agent: Softphone/0.1'];
    if (req.method === 'INVITE') { h.push(this.contact()); (req.h['record-route'] || []).forEach(v => h.push('Record-Route: ' + v)); }
    (o.extra || []).forEach(x => h.push(x));
    if (o.body) h.push('Content-Type: application/sdp');
    return this.send(`SIP/2.0 ${status} ${reason}`, h, o.body || '');
  }

  // ---- регистрация ----
  doRegister(authHdr, exp) {
    const c = this.cfg, uri = 'sip:' + c.domain, from = `<sip:${c.user}@${c.domain}>`;
    this.regReq = { uri, exp: exp !== undefined ? exp : (c.expires || 300) };
    const h = ['Via: ' + this.via(), 'Max-Forwards: 70', `From: ${from};tag=${this.regTag}`, 'To: ' + from, 'Call-ID: ' + this.regId,
      `CSeq: ${++this.regCseq} REGISTER`, this.contact(), 'Expires: ' + this.regReq.exp, 'User-Agent: Softphone/0.1'];
    if (authHdr) h.push(authHdr);
    this.send(`REGISTER ${uri} SIP/2.0`, h);
    clearTimeout(this.regTo); this.regTo = setTimeout(() => this.regFail('нет ответа от АТС'), 6000);
  }
  onRegResp(r) {
    if (r.status < 200) return;
    clearTimeout(this.regTo);
    if (r.status === 401 || r.status === 407) {
      if (this.regTried) return this.regFail('неверный логин или пароль');
      this.regTried = true;
      const prx = r.status === 407, ch = parseAuth((r.h[prx ? 'proxy-authenticate' : 'www-authenticate'] || [''])[0]);
      return this.doRegister(`${prx ? 'Proxy-Authorization' : 'Authorization'}: ${digest('REGISTER', this.regReq.uri, ch, this.cfg.login, this.cfg.password)}`, this.regReq.exp);
    }
    if (r.status !== 200) return this.regFail(`${r.status} ${r.reason}`);
    const cm = /expires=(\d+)/.exec((r.h.contact || [''])[0]), exp = cm ? +cm[1] : +(r.h.expires || [this.regReq.exp])[0];
    if (!this.registered) { this.registered = true; this.emit('registered'); }
    this.regTried = false;
    this.regTimer = setTimeout(() => { this.regTried = false; this.doRegister(); }, Math.max(20, exp * 0.8) * 1000);
  }
  regFail(reason) {
    clearTimeout(this.regTo); clearTimeout(this.regTimer); this.registered = false;
    this.emit('unregistered', reason);
    this.regTimer = setTimeout(() => { this.regTried = false; this.doRegister(); }, 15000);
  }

  // ---- входящие сообщения ----
  onSip(m) { this.traceMsg('<<', m.toString()); const r = parse(m); if (!r.h['call-id'] || !r.h.cseq) return; r.status ? this.onResp(r) : this.onReq(r); }
  onResp(r) {
    const cid = r.h['call-id'][0], meth = r.h.cseq[0].split(/\s+/)[1];
    if (cid === this.regId && meth === 'REGISTER') return this.onRegResp(r);
    const c = this.call;
    if (meth === 'INVITE' && !c && this.ghost && cid === this.ghost.id && r.status >= 300) return this.sendAck(this.ghost, r);
    if (!c || cid !== c.id) return;
    if (meth === 'REFER' && c.transfer) {
      if (r.status < 200) return;
      const tx = c.transfer; clearTimeout(tx.to);
      if ((r.status === 401 || r.status === 407) && !tx.authTried) {
        const prx = r.status === 407, ch = parseAuth((r.h[prx ? 'proxy-authenticate' : 'www-authenticate'] || [''])[0]);
        const auth = `${prx ? 'Proxy-Authorization' : 'Authorization'}: ${digest('REFER', c.remoteTarget, ch, this.cfg.login, this.cfg.password)}`;
        return this.sendRefer(c, tx.number, auth, true);
      }
      if (r.status >= 200 && r.status < 300) { c.transfer.accepted = true; c.transfer.to = setTimeout(() => { if (c.transfer === tx) { c.transfer = null; this.emit('transfer', { status: 'failed', reason: 'АТС не подтвердила завершение перевода' }); } }, 60000); this.emit('transfer', { status: 'accepted' }); }
      else { c.transfer = null; this.emit('transfer', { status: 'failed', reason: `${r.status} ${r.reason}` }); }
      return;
    }
    if (meth === 'INFO' && c.dtmf) {
      if (r.status < 200) return;
      const tx = c.dtmf; clearTimeout(tx.to);
      if ((r.status === 401 || r.status === 407) && !tx.authTried) {
        const prx = r.status === 407, ch = parseAuth((r.h[prx ? 'proxy-authenticate' : 'www-authenticate'] || [''])[0]);
        const auth = `${prx ? 'Proxy-Authorization' : 'Authorization'}: ${digest('INFO', c.remoteTarget, ch, this.cfg.login, this.cfg.password)}`;
        c.dtmf = null;
        return this.sendDtmf(tx.digit, auth, true);
      }
      c.dtmf = null;
      this.emit('dtmf', { status: r.status >= 200 && r.status < 300 ? 'sent' : 'failed', digit: tx.digit, reason: r.status >= 200 && r.status < 300 ? '' : `${r.status} ${r.reason}` });
      return;
    }
    if (meth === 'INVITE' && c.reinvite) return this.onReinviteResp(r, c);
    if (meth === 'INVITE' && c.dir === 'out') this.onInviteResp(r, c);
  }
  onInviteResp(r, c) {
    const st = r.status;
    if (st < 200) {
      const sdp = parseSdp(r.body); if (sdp && !c.remoteRtp) { c.remoteRtp = sdp; c.pt = sdp.pt; }
      return this.emit('ringing', { early: !!sdp, pt: c.pt });
    }
    if (st < 300) {
      c.remoteTag = tagOf(r.h.to[0]); c.remoteTarget = uriOf((r.h.contact || [r.h.to[0]])[0]);
      c.routes = (r.h['record-route'] || []).slice().reverse();
      const sdp = parseSdp(r.body); if (sdp) { c.remoteRtp = sdp; c.pt = sdp.pt; }
      this.sendAck(c);
      if (c.cancelled) { this.sendBye(c); return this.endCall('cancelled'); }
      if (!c.answered) { c.answered = true; this.startRtpState(c); this.startRtcp(c); this.emit('answered', { pt: c.pt }); }
      return;
    }
    this.sendAck(c, r);
    if ((st === 401 || st === 407) && !c.authTried) {
      c.authTried = true; c.cseq++;
      const prx = st === 407, ch = parseAuth((r.h[prx ? 'proxy-authenticate' : 'www-authenticate'] || [''])[0]);
      return this.sendInvite(c, `${prx ? 'Proxy-Authorization' : 'Authorization'}: ${digest('INVITE', c.remoteUri, ch, this.cfg.login, this.cfg.password)}`);
    }
    this.endCall(RU[st] || `Ошибка ${st}`);
  }
  // RFC 4028: повторяем в 2xx заголовок Session-Expires. Если АТС поручила обновление нам (refresher=uas), запускаем его.
  sessionReply(r, c) {
    const v = (r.h['session-expires'] || [''])[0];
    if (!v) return [];
    const secs = parseInt(v, 10), ref = /refresher\s*=\s*(uac|uas)/i.exec(v);
    if (!ref) return ['Session-Expires: ' + secs + ';refresher=uac', 'Require: timer'];
    if (c && ref[1].toLowerCase() === 'uas' && secs >= 90) this.armRefresh(c, secs);
    return ['Session-Expires: ' + v.split(';')[0].trim() + ';refresher=' + ref[1].toLowerCase()];
  }
  armRefresh(c, secs) {
    clearInterval(c.refresh);
    c.refresh = setInterval(() => { if (this.call !== c || !c.answered) return clearInterval(c.refresh); if (!c.reinvite) this.sendReinvite(c, c.held === true ? 'inactive' : 'sendrecv'); }, secs * 500);
  }
  onReq(r) {
    const cid = r.h['call-id'][0], c = this.call, mine = c && cid === c.id;
    switch (r.method) {
      case 'INVITE': {
        if (!mine) return this.onInvite(r);
        const extra = this.sessionReply(r, c);
        if (!(r.body || '').trim()) {   // re-INVITE без SDP (обновление сессии): отвечаем своим предложением, ответ придёт в ACK
          this.reply(r, 200, 'OK', { tag: c.localTag, extra, body: sdpText(this.ip, this.rtpPort, [c.pt], c.held ? 'inactive' : 'sendrecv') });
          return;
        }
        const offer = parseSdp(r.body); if (!offer) return this.reply(r, 488, 'Not Acceptable Here');
        c.remoteRtp = offer; c.pt = offer.pt; c.remoteHeld = offer.direction === 'sendonly' || offer.direction === 'inactive';
        this.reply(r, 200, 'OK', { tag: c.localTag, extra, body: sdpText(this.ip, this.rtpPort, [c.pt], c.held ? 'inactive' : 'sendrecv') });
        this.emit('remote-hold', { held: c.remoteHeld }); return;
      }
      case 'UPDATE': {   // обновление сессии по таймеру (RFC 4028) или смена параметров медиа
        if (!mine) return this.reply(r, 481, 'Call/Transaction Does Not Exist');
        const extra = this.sessionReply(r, c);
        if (!(r.body || '').trim()) return this.reply(r, 200, 'OK', { tag: c.localTag, extra });
        const offer = parseSdp(r.body); if (!offer) return this.reply(r, 488, 'Not Acceptable Here');
        c.remoteRtp = offer; c.pt = offer.pt; c.remoteHeld = offer.direction === 'sendonly' || offer.direction === 'inactive';
        this.reply(r, 200, 'OK', { tag: c.localTag, extra, body: sdpText(this.ip, this.rtpPort, [c.pt], c.held ? 'inactive' : 'sendrecv') });
        this.emit('remote-hold', { held: c.remoteHeld }); return;
      }
      case 'ACK': if (mine) c.acked = true; return;
      case 'BYE': if (mine) { this.reply(r, 200, 'OK'); this.endCall('Завершён собеседником', c.dir === 'in' && !c.answered); } else this.reply(r, 481, 'Call/Transaction Does Not Exist'); return;
      case 'CANCEL':
        if (mine && c.dir === 'in' && !c.answered) { this.reply(r, 200, 'OK'); this.reply(c.invite, 487, 'Request Terminated', { tag: c.localTag }); this.endCall('Пропущен', true); }
        else this.reply(r, 481, 'Call/Transaction Does Not Exist');
        return;
      case 'NOTIFY': {
        this.reply(r, 200, 'OK');
        if (mine && c.transfer && /(^|\s)refer(\s|;|$)/i.test((r.h.event || [''])[0])) {
          const m = /SIP\/2\.0\s+(\d{3})\s*(.*)/i.exec(r.body || ''), code = m ? +m[1] : 0;
          if (code >= 200) { const ok = code < 300; clearTimeout(c.transfer.to); c.transfer = null; this.emit('transfer', { status: ok ? 'completed' : 'failed', reason: m[2] || `SIP ${code}` }); }
          else this.emit('transfer', { status: 'progress', reason: m ? m[2] : 'Выполняется перевод' });
        }
        return;
      }
      case 'INFO':
        if (/application\/dtmf-relay/i.test((r.h['content-type'] || [''])[0])) {
          const digit = /(?:^|\\r?\\n)Signal\\s*=\\s*([0-9A-D*#])/i.exec(r.body || '');
          if (digit) this.emit('dtmf-received', { digit: digit[1].toUpperCase() });
        }
        return this.reply(r, 200, 'OK');
      case 'OPTIONS': return this.reply(r, 200, 'OK');
      default: this.reply(r, 405, 'Method Not Allowed');
    }
  }
  onInvite(r) {
    if (this.call) return this.reply(r, 486, 'Busy Here');
    const from = r.h.from[0], sdp = parseSdp(r.body);
    if (!sdp) return this.reply(r, 488, 'Not Acceptable Here');
    const c = this.call = { dir: 'in', id: r.h['call-id'][0], localTag: rnd(4), remoteTag: tagOf(from), cseq: 1, invite: r, localUri: uriOf(r.h.to[0]),
      remoteUri: uriOf(from), remoteTarget: uriOf((r.h.contact || [from])[0]), routes: (r.h['record-route'] || []).slice(), remoteRtp: sdp, pt: sdp.pt,
      number: userOf(uriOf(from)) || '', name: nameOf(from) };
    this.reply(r, 180, 'Ringing', { tag: c.localTag });
    this.emit('incoming', { number: c.number, name: c.name || c.number, pt: c.pt });
  }

  // ---- управление звонком ----
  callTo(number) {
    if (this.call) return;
    if (!this.registered) return this.emit('ended', { reason: 'Нет связи с АТС', dir: 'out', number });
    const c = this.call = { dir: 'out', id: rnd(8) + '@' + this.ip, localTag: rnd(4), cseq: 1, localUri: `sip:${this.cfg.user}@${this.cfg.domain}`,
      remoteUri: `sip:${number}@${this.cfg.domain}`, routes: [], number };
    this.sendInvite(c);
    c.to = setTimeout(() => { if (this.call === c && !c.answered) this.hangup(); }, 60000);
  }
  sendInvite(c, authHdr) {
    c.branch = rnd(6);
    const h = ['Via: ' + this.via(c.branch), 'Max-Forwards: 70', `From: <${c.localUri}>;tag=${c.localTag}`, `To: <${c.remoteUri}>`, 'Call-ID: ' + c.id,
      `CSeq: ${c.cseq} INVITE`, this.contact(), 'Content-Type: application/sdp', 'User-Agent: Softphone/0.1'];
    if (authHdr) h.push(authHdr);
    this.send(`INVITE ${c.remoteUri} SIP/2.0`, h, sdpText(this.ip, this.rtpPort, [8, 0]));
  }
  sendAck(c, resp) {
    const h = ['Via: ' + this.via(resp ? c.branch : undefined), 'Max-Forwards: 70', `From: <${c.localUri}>;tag=${c.localTag}`,
      'To: ' + (resp ? resp.h.to[0] : `<${c.remoteUri}>;tag=${c.remoteTag}`), 'Call-ID: ' + c.id, `CSeq: ${c.cseq} ACK`];
    if (!resp) c.routes.forEach(r => h.push('Route: ' + r));
    this.send(`ACK ${resp ? c.remoteUri : c.remoteTarget} SIP/2.0`, h);
  }
  sendBye(c) {
    const h = ['Via: ' + this.via(), 'Max-Forwards: 70', `From: <${c.localUri}>;tag=${c.localTag}`, `To: <${c.remoteUri}>;tag=${c.remoteTag}`,
      'Call-ID: ' + c.id, `CSeq: ${++c.cseq} BYE`, 'User-Agent: Softphone/0.1'];
    c.routes.forEach(r => h.push('Route: ' + r));
    this.send(`BYE ${c.remoteTarget} SIP/2.0`, h);
  }
  sendCancel(c) {
    this.send(`CANCEL ${c.remoteUri} SIP/2.0`, ['Via: ' + this.via(c.branch), 'Max-Forwards: 70', `From: <${c.localUri}>;tag=${c.localTag}`,
      `To: <${c.remoteUri}>`, 'Call-ID: ' + c.id, `CSeq: ${c.cseq} CANCEL`]);
  }
  answer() {
    const c = this.call; if (!c || c.dir !== 'in' || c.answered) return;
    c.answered = true; this.startRtpState(c); this.startRtcp(c);
    const ok = this.reply(c.invite, 200, 'OK', { tag: c.localTag, body: sdpText(this.ip, this.rtpPort, [c.pt]) });
    let n = 0; const iv = setInterval(() => { if (c.acked || this.call !== c || ++n > 6) return clearInterval(iv); this.raw(ok); }, 500);
    this.emit('answered', { pt: c.pt });
  }
  decline(missed = false) {
    const c = this.call; if (!c || c.dir !== 'in' || c.answered) return;
    this.reply(c.invite, 486, 'Busy Here', { tag: c.localTag }); this.endCall(missed ? 'Не беспокоить' : 'Отклонён', missed);
  }
  hold() {
    const c = this.call; if (!c || !c.answered || c.reinvite || c.held === true) return false;
    return this.sendReinvite(c, 'inactive');
  }
  resume() {
    const c = this.call; if (!c || !c.answered || c.reinvite || !c.held) return false;
    return this.sendReinvite(c, 'sendrecv');
  }
  toggleHold() { const c = this.call; if (!c || !c.answered) return false; return c.held ? this.resume() : this.hold(); }
  sendReinvite(c, direction, authHdr, authTried = false) {
    const tx = c.reinvite = { cseq: ++c.cseq, branch: rnd(6), direction, authTried };
    const h = ['Via: ' + this.via(tx.branch), 'Max-Forwards: 70', `From: <${c.localUri}>;tag=${c.localTag}`,
      `To: <${c.remoteUri}>;tag=${c.remoteTag}`, 'Call-ID: ' + c.id, `CSeq: ${tx.cseq} INVITE`, this.contact(),
      'Content-Type: application/sdp', 'User-Agent: Softphone/0.1'];
    c.routes.forEach(r => h.push('Route: ' + r)); if (authHdr) h.push(authHdr);
    this.send(`INVITE ${c.remoteTarget} SIP/2.0`, h, sdpText(this.ip, this.rtpPort, [c.pt], direction));
    tx.to = setTimeout(() => { if (c.reinvite === tx) { c.reinvite = null; this.emit('hold-error', { reason: 'Нет ответа на удержание' }); } }, 8000);
    return true;
  }
  onReinviteResp(r, c) {
    const tx = c.reinvite; if (r.status < 200) return;
    clearTimeout(tx.to);
    const h = ['Via: ' + this.via(r.status < 300 ? undefined : tx.branch), 'Max-Forwards: 70', `From: <${c.localUri}>;tag=${c.localTag}`,
      'To: ' + r.h.to[0], 'Call-ID: ' + c.id, `CSeq: ${tx.cseq} ACK`];
    if (r.status < 300) c.routes.forEach(v => h.push('Route: ' + v));
    this.send(`ACK ${c.remoteTarget} SIP/2.0`, h);
    c.reinvite = null;
    if ((r.status === 401 || r.status === 407) && !tx.authTried) {
      const prx = r.status === 407, ch = parseAuth((r.h[prx ? 'proxy-authenticate' : 'www-authenticate'] || [''])[0]);
      const auth = `${prx ? 'Proxy-Authorization' : 'Authorization'}: ${digest('INVITE', c.remoteTarget, ch, this.cfg.login, this.cfg.password)}`;
      return this.sendReinvite(c, tx.direction, auth, true);
    }
    if (r.status >= 200 && r.status < 300) {
      const answer = parseSdp(r.body); if (answer) { c.remoteRtp = answer; c.pt = answer.pt; }
      c.held = tx.direction === 'inactive'; this.emit('hold', { held: c.held });
    } else this.emit('hold-error', { reason: `${r.status} ${r.reason}` });
  }
  sendDtmf(digit, authHdr, authTried = false) {
    const c = this.call, d = String(digit || '').toUpperCase();
    if (!c || !c.answered || c.held || c.dtmf || !/^[0-9A-D*#]$/.test(d)) return false;
    const tx = c.dtmf = { cseq: ++c.cseq, digit: d, authTried };
    const h = ['Via: ' + this.via(), 'Max-Forwards: 70', `From: <${c.localUri}>;tag=${c.localTag}`,
      `To: <${c.remoteUri}>;tag=${c.remoteTag}`, 'Call-ID: ' + c.id, `CSeq: ${tx.cseq} INFO`,
      this.contact(), 'Content-Type: application/dtmf-relay', 'User-Agent: Softphone/0.1'];
    c.routes.forEach(v => h.push('Route: ' + v)); if (authHdr) h.push(authHdr);
    this.send(`INFO ${c.remoteTarget} SIP/2.0`, h, `Signal=${d}\\r\\nDuration=160\\r\\n`);
    tx.to = setTimeout(() => {
      if (c.dtmf === tx) { c.dtmf = null; this.emit('dtmf', { status: 'failed', digit: d, reason: 'Нет ответа на DTMF от АТС' }); }
    }, 5000);
    return true;
  }
  transfer(number) {
    const c = this.call; const n = String(number || '').trim();
    if (!c || !c.answered || c.transfer || !/^[+*#0-9A-Za-z._-]{1,64}$/.test(n)) return false;
    return this.sendRefer(c, n);
  }
  sendRefer(c, number, authHdr, authTried = false) {
    const tx = c.transfer = { cseq: ++c.cseq, number, accepted: false, authTried };
    const target = `sip:${number}@${this.cfg.domain}`;
    const h = ['Via: ' + this.via(), 'Max-Forwards: 70', `From: <${c.localUri}>;tag=${c.localTag}`,
      `To: <${c.remoteUri}>;tag=${c.remoteTag}`, 'Call-ID: ' + c.id, `CSeq: ${tx.cseq} REFER`, this.contact(),
      `Refer-To: <${target}>`, `Referred-By: <${c.localUri}>`, 'Event: refer', 'Accept: message/sipfrag', 'User-Agent: Softphone/0.1'];
    c.routes.forEach(v => h.push('Route: ' + v)); if (authHdr) h.push(authHdr);
    this.send(`REFER ${c.remoteTarget} SIP/2.0`, h);
    tx.to = setTimeout(() => { if (c.transfer === tx) { c.transfer = null; this.emit('transfer', { status: 'failed', reason: 'Нет ответа на перевод' }); } }, 10000);
    return true;
  }
  hangup() {
    const c = this.call; if (!c) return;
    if (c.dir === 'in' && !c.answered) return this.decline();
    if (c.answered) { this.sendBye(c); return this.endCall('Завершён'); }
    c.cancelled = true; this.sendCancel(c); this.endCall('Отменено');
  }
  endCall(reason, missed = false) {
    const c = this.call; if (!c) return;
    clearInterval(c.refresh); this.stopRtcp(c); this.traceNote(`звонок завершён: ${reason}; длительность ${c.answeredAt ? Math.round((Date.now() - c.answeredAt) / 1000) : 0} с; RTP отправлено ${c.txN || 0}, получено ${c.rxN || 0}; RTCP отправлено ${c.rtcpTx || 0}, получено ${c.rtcpRx || 0}`);
    clearTimeout(c.to); if (c.reinvite) clearTimeout(c.reinvite.to); if (c.transfer) clearTimeout(c.transfer.to); if (c.dtmf) clearTimeout(c.dtmf.to); this.call = null; this.ghost = c.dir === 'out' && !c.answered ? c : null;
    this.emit('ended', { reason, missed, dir: c.dir, number: c.number, answered: !!c.answered });
  }

  // ---- RTP ----
  startRtpState(c) { c.seq = crypto.randomBytes(2).readUInt16BE(0); c.ts = crypto.randomBytes(4).readUInt32BE(0); c.ssrc = crypto.randomBytes(4).readUInt32BE(0); }
  sendRtp(payload) {
    const c = this.call; if (!c || !c.answered || c.held || c.remoteHeld || !c.remoteRtp || !this.rtp) return;
    const h = Buffer.alloc(12); h[0] = 0x80; h[1] = c.pt; h.writeUInt16BE(c.seq = (c.seq + 1) & 0xffff, 2);
    h.writeUInt32BE(c.ts = (c.ts + payload.length) >>> 0, 4); h.writeUInt32BE(c.ssrc, 8);
    c.txN = (c.txN || 0) + 1; c.txOct = (c.txOct || 0) + payload.length;
    this.rtp.send(Buffer.concat([h, payload]), c.remoteRtp.port, c.remoteRtp.ip);
  }
  // ---- RTCP: служебные пакеты рядом с RTP (порт+1), каждые 5 секунд, чтобы АТС видела, что медиапоток жив ----
  startRtcp(c) {
    this.stopRtcp(c);
    c.rtcpFirst = setTimeout(() => this.sendRtcp(c), 1000);
    c.rtcpTimer = setInterval(() => this.sendRtcp(c), 5000);
  }
  stopRtcp(c) { if (c) { clearTimeout(c.rtcpFirst); clearInterval(c.rtcpTimer); } }
  rtcpReportBlock(c, now) {
    const r = c.rx; if (!r) return null;
    const ext = r.cycles + r.max, expected = ext - r.base + 1, lost = Math.max(0, expected - r.received);
    const expInt = expected - r.expPrior, lostInt = expInt - (r.received - r.recPrior);
    r.expPrior = expected; r.recPrior = r.received;
    const b = Buffer.alloc(24);
    b.writeUInt32BE(r.ssrc, 0); b[4] = expInt > 0 && lostInt > 0 ? Math.min(255, Math.floor(lostInt * 256 / expInt)) : 0;
    b.writeUIntBE(Math.min(lost, 0xffffff), 5, 3); b.writeUInt32BE(ext >>> 0, 8); b.writeUInt32BE(Math.floor(r.jitter) >>> 0, 12);
    b.writeUInt32BE(c.lastSr || 0, 16); b.writeUInt32BE(c.lastSr ? Math.round((now - c.lastSrAt) * 65.536) >>> 0 : 0, 20);
    return b;
  }
  sendRtcp(c) {
    if (this.call !== c || !c.answered || !this.rtcp || !c.remoteRtp) return;
    const now = Date.now(), rb = this.rtcpReportBlock(c, now), n = rb ? 1 : 0;
    let head;
    if (c.txN) {   // Sender Report
      head = Buffer.alloc(28 + 24 * n); head[1] = 200;
      head.writeUInt32BE(Math.floor(now / 1000) + 2208988800, 8); head.writeUInt32BE(Math.floor((now % 1000) * 4294967.296) >>> 0, 12);
      head.writeUInt32BE(c.ts >>> 0, 16); head.writeUInt32BE(c.txN >>> 0, 20); head.writeUInt32BE((c.txOct || 0) >>> 0, 24);
      if (rb) rb.copy(head, 28);
    } else {       // Receiver Report: мы ещё ничего не отправляли
      head = Buffer.alloc(8 + 24 * n); head[1] = 201;
      if (rb) rb.copy(head, 8);
    }
    head[0] = 0x80 | n; head.writeUInt16BE(head.length / 4 - 1, 2); head.writeUInt32BE(c.ssrc >>> 0, 4);
    // SDES с CNAME обязателен в каждом составном пакете RTCP
    const cname = Buffer.from(`${this.cfg.user}@${this.ip}`).subarray(0, 100), pad = Math.ceil((2 + cname.length + 1) / 4) * 4;
    const sdes = Buffer.alloc(8 + pad); sdes[0] = 0x81; sdes[1] = 202; sdes.writeUInt16BE(sdes.length / 4 - 1, 2); sdes.writeUInt32BE(c.ssrc >>> 0, 4);
    sdes[8] = 1; sdes[9] = cname.length; cname.copy(sdes, 10);
    this.rtcp.send(Buffer.concat([head, sdes]), c.remoteRtp.rtcpPort || c.remoteRtp.port + 1, c.remoteRtp.ip, () => {});
    c.rtcpTx = (c.rtcpTx || 0) + 1;
  }
  onRtcp(m) {
    const c = this.call; if (!c || m.length < 8) return;
    c.rtcpRx = (c.rtcpRx || 0) + 1;
    if (c.rtcpRx === 1) this.traceNote('получен первый RTCP-пакет от собеседника или АТС');
    for (let off = 0; off + 8 <= m.length;) {
      const len = (m.readUInt16BE(off + 2) + 1) * 4; if (off + len > m.length) break;
      if (m[off + 1] === 200 && len >= 28) { c.lastSr = (((m.readUInt32BE(off + 8) & 0xffff) << 16) | (m.readUInt32BE(off + 12) >>> 16)) >>> 0; c.lastSrAt = Date.now(); }
      off += len;
    }
  }
  onRtp(m) {
    const c = this.call; if (!c || c.held || m.length < 13 || (m[1] & 0x7f) !== c.pt) return;
    c.rxN = (c.rxN || 0) + 1; c.lastRx = Date.now();
    // статистика приёма для отчётов RTCP (RFC 3550, приложение A)
    const sq = m.readUInt16BE(2), tsr = m.readUInt32BE(4), ssrc = m.readUInt32BE(8), now = Date.now();
    let r = c.rx;
    if (!r || r.ssrc !== ssrc) r = c.rx = { ssrc, base: sq, max: sq, cycles: 0, received: 0, expPrior: 0, recPrior: 0, jitter: 0, transit: null };
    else { const d = (sq - r.max) & 0xffff; if (d > 0 && d < 0x8000) { if (sq < r.max) r.cycles += 0x10000; r.max = sq; } }
    r.received++;
    const transit = ((now - (c.t0 = c.t0 || now)) * 8 - tsr) | 0;
    if (r.transit !== null) { const dd = Math.abs((transit - r.transit) | 0); r.jitter += (dd - r.jitter) / 16; }
    r.transit = transit;
    let off = 12 + (m[0] & 0x0f) * 4; if (m[0] & 0x10) off += 4 + m.readUInt16BE(off + 2) * 4;
    this.emit('rtp', m.subarray(off), c.pt);
  }
}
module.exports = { Sip, parse, parseAuth, digest, sdpText, parseSdp };
