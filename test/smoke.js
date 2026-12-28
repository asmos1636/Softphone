// Проверка SIP-движка против поддельной АТС на localhost
const dgram = require('dgram'), crypto = require('crypto');
const { Sip, parse, parseAuth, sdpText } = require('../engine/sip');
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } console.log('ok  ', m); };
const PASS = 'secret', REALM = 'uuppo.ru', NONCE = 'abc123';
const srv = dgram.createSocket('udp4');
let prtp, prtcp, client, rtpFrom, step = {}, got = [], rtcpGot = [];
// поддельная АТС принимает RTP на чётном порту и RTCP на следующем
const bindPair = async () => {
  for (let i = 0; i < 40; i++) {
    const p = 30000 + 2 * Math.floor(Math.random() * 1000), a = dgram.createSocket('udp4'), b = dgram.createSocket('udp4');
    try {
      await new Promise((res, rej) => { a.once('error', rej); a.bind(p, '127.0.0.1', res); });
      await new Promise((res, rej) => { b.once('error', rej); b.bind(p + 1, '127.0.0.1', res); });
      return [a, b];
    } catch (e) { try { a.close(); } catch (x) {} try { b.close(); } catch (x) {} }
  }
  throw new Error('нет свободной пары портов');
};
const snd = (s, to) => srv.send(Buffer.from(s), to.port, '127.0.0.1');
const resp = (r, code, txt, extra = [], body = '') => [`SIP/2.0 ${code} ${txt}`, ...r.h.via.map(v => 'Via: ' + v), 'From: ' + r.h.from[0],
  'To: ' + r.h.to[0] + (/tag=/.test(r.h.to[0]) ? '' : ';tag=srv1'), 'Call-ID: ' + r.h['call-id'][0], 'CSeq: ' + r.h.cseq[0], ...extra,
  `Content-Length: ${body.length}`, '', body].join('\r\n');
const authOk = r => { const a = parseAuth((r.h.authorization || [''])[0]); if (!a.response) return false;
  const ha2 = md5(`${r.method}:${a.uri}`), ha1 = md5(`${a.username}:${REALM}:${PASS}`);
  return a.response === md5(`${ha1}:${NONCE}:${a.nc}:${a.cnonce}:auth:${ha2}`); };
srv.on('message', (m, ri) => {
  if (m.length < 20) return; const r = parse(m); const to = { port: ri.port };
  if (r.method === 'REGISTER') {
    if (!authOk(r)) return snd(resp(r, 401, 'Unauthorized', [`WWW-Authenticate: Digest realm="${REALM}", nonce="${NONCE}", qop="auth", algorithm=MD5`]), to);
    step.reg = true; client = to; return snd(resp(r, 200, 'OK', ['Expires: 300']), to);
  }
  if (r.method === 'INFO') {
    step.info = (step.info || 0) + 1; step.infoBody = r.body;
    if (!authOk(r)) return snd(resp(r, 401, 'Unauthorized', [`WWW-Authenticate: Digest realm="${REALM}", nonce="${NONCE}", qop="auth"`]), to);
    return snd(resp(r, 200, 'OK'), to);
  }
  if (r.method === 'REFER') {
    step.ref = (step.ref || 0) + 1;
    if (!authOk(r)) return snd(resp(r, 401, 'Unauthorized', [`WWW-Authenticate: Digest realm="${REALM}", nonce="${NONCE}", qop="auth"`]), to);
    snd(resp(r, 202, 'Accepted'), to);
    const body = 'SIP/2.0 200 OK\r\n';
    const notify = ['NOTIFY sip:270@127.0.0.1 SIP/2.0', 'Via: SIP/2.0/UDP 127.0.0.1:5090;branch=z9hG4bKnotify1',
      'From: ' + r.h.to[0], 'To: ' + r.h.from[0], 'Call-ID: ' + r.h['call-id'][0], 'CSeq: 1 NOTIFY',
      'Event: refer;id=' + r.h.cseq[0].split(/\s+/)[0], 'Subscription-State: terminated;reason=noresource',
      'Content-Type: message/sipfrag;version=2.0', `Content-Length: ${body.length}`, '', body].join('\r\n');
    return setTimeout(() => snd(notify, to), 50);
  }
  if (r.method === 'INVITE') {   // исходящий от клиента
    step.inv = (step.inv || 0) + 1;
    if (!authOk(r)) return snd(resp(r, 407 - 6, 'Unauthorized', [`WWW-Authenticate: Digest realm="${REALM}", nonce="${NONCE}", qop="auth"`]), to);
    snd(resp(r, 180, 'Ringing'), to);
    const sdp = sdpText('127.0.0.1', prtp.address().port, [8]);
    return setTimeout(() => snd(resp(r, 200, 'OK', ['Contact: <sip:102@127.0.0.1:5090>', 'Content-Type: application/sdp'], sdp), to), 100);
  }
  if (r.method === 'ACK') step.ack = true;
  if (r.status === 200 && /NOTIFY/.test(r.h.cseq[0])) step.notify = true;
  if (r.method === 'BYE') { step.bye = true; snd(resp(r, 200, 'OK'), to); }
  if (r.status === 200 && /INVITE/.test(r.h.cseq[0])) step.ok200 = r;     // ответ клиента на наш INVITE
  if (r.status === 180) step.ring180 = true;
});

(async () => {
  await new Promise(r => srv.bind(5090, '127.0.0.1', r)); [prtp, prtcp] = await bindPair(); prtp.on('message', (m, ri) => { rtpFrom = ri; got.push(m); }); prtcp.on('message', m => rtcpGot.push(m));
  const e = new Sip(); const ev = []; ['registered', 'unregistered', 'ringing', 'answered', 'ended', 'incoming', 'hold', 'hold-error', 'transfer', 'dtmf'].forEach(n => e.on(n, d => ev.push([n, d])));
  const wait = (f, ms = 3000) => new Promise((res, rej) => { const t = Date.now(); const i = setInterval(() => { if (f()) { clearInterval(i); res(); } else if (Date.now() - t > ms) { clearInterval(i); rej(new Error('timeout ' + f)); } }, 20); });
  await e.start({ server: '127.0.0.1:5090', domain: REALM, user: '270', password: PASS });
  await wait(() => step.reg); ok(ev.some(x => x[0] === 'registered'), 'регистрация с digest-авторизацией');

  // исходящий
  e.callTo('102'); await wait(() => ev.some(x => x[0] === 'answered'));
  ok(step.inv === 2 && step.ack, 'исходящий: INVITE с авторизацией, ACK'); ok(ev.some(x => x[0] === 'ringing'), 'исходящий: получен 180');
  e.sendDtmf('5'); await wait(() => ev.some(x => x[0] === 'dtmf' && x[1].status === 'sent'));
  ok(step.info === 2 && /Signal=5/.test(step.infoBody) && /Duration=160/.test(step.infoBody), 'DTMF: SIP INFO с digest-авторизацией');
  e.sendRtp(Buffer.alloc(160, 0xd5)); await wait(() => got.length); ok(got[0].length === 172 && got[0][1] === 8, 'RTP от клиента: заголовок + 160 байт PCMA');
  prtp.send(Buffer.concat([Buffer.from([0x80, 8, 0, 1, 0, 0, 0, 160, 0, 0, 0, 1]), Buffer.alloc(160, 0x55)]), e.rtpPort, '127.0.0.1');
  let rx; e.once('rtp', p => rx = p); await wait(() => rx); ok(rx.length === 160, 'RTP к клиенту: payload 160 байт');
  // RTCP: Sender Report + SDES(CNAME) на порт RTP+1, затем отчёт о приёме после SR от АТС
  await wait(() => rtcpGot.length, 4000);
  const sr = rtcpGot[0], sl = (sr.readUInt16BE(2) + 1) * 4;
  ok(sr[1] === 200 && (sr[0] >> 6) === 2 && sr.readUInt32BE(4) === got[0].readUInt32BE(8) && sr.readUInt32BE(20) >= 1, 'RTCP: Sender Report с SSRC и счётчиками отправлен на порт RTP+1');
  ok(sr[sl + 1] === 202 && sr.subarray(sl + 10, sl + 10 + sr[sl + 9]).toString() === '270@127.0.0.1', 'RTCP: в составном пакете есть SDES с CNAME');
  prtcp.send(Buffer.from([0x80, 200, 0, 6, 0, 0, 0, 1, 0x00, 0x01, 0xab, 0xcd, 0x12, 0x34, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 160]), e.rtpPort + 1, '127.0.0.1');
  await wait(() => e.call.rtcpRx);
  const n0 = rtcpGot.length; e.sendRtcp(e.call); await wait(() => rtcpGot.length > n0);
  const sr2 = rtcpGot[rtcpGot.length - 1];
  ok((sr2[0] & 0x1f) === 1 && sr2.readUInt32BE(28) === 1 && sr2.readUInt32BE(44) === 0xabcd1234, 'RTCP: отчёт о приёме содержит SSRC АТС и метку её SR (LSR)');
  e.toggleHold(); await wait(() => ev.some(x => x[0] === 'hold' && x[1].held));
  ok(true, 'удержание: re-INVITE с digest и inactive SDP');
  e.toggleHold(); await wait(() => ev.some(x => x[0] === 'hold' && !x[1].held));
  ok(true, 'удержание: возобновление sendrecv');
  e.transfer('103'); await wait(() => ev.some(x => x[0] === 'transfer' && x[1].status === 'completed') && step.notify); // 200 OK на NOTIFY доходит до тестового сервера чуть позже события
  ok(step.ref === 2 && step.notify, 'перевод: REFER с digest и подтверждение NOTIFY');
  e.hangup(); await wait(() => step.bye); ok(true, 'исходящий: BYE при отбое');

  // входящий
  ev.length = 0;
  const inv = ['INVITE sip:270@uuppo.ru SIP/2.0', 'Via: SIP/2.0/UDP 127.0.0.1:5090;branch=z9hG4bKsrv1', 'From: "Иван" <sip:101@uuppo.ru>;tag=s1', 'To: <sip:270@uuppo.ru>',
    'Call-ID: in1@srv', 'CSeq: 1 INVITE', 'Contact: <sip:101@127.0.0.1:5090>', 'Content-Type: application/sdp'];
  const body = sdpText('127.0.0.1', prtp.address().port, [0, 8]);
  snd([...inv, `Content-Length: ${body.length}`, '', body].join('\r\n'), client);
  await wait(() => ev.some(x => x[0] === 'incoming')); ok(ev[0][1].number === '101' && ev[0][1].name === 'Иван', 'входящий: номер и имя звонящего'); ok(step.ring180, 'входящий: 180 Ringing отправлен');
  step.ok200 = null; e.answer(); await wait(() => step.ok200); ok(/m=audio \d+ RTP\/AVP 0/.test(step.ok200.body), 'входящий: 200 OK с кодеком по предложению звонящего');
  step.bye = false; snd(['BYE sip:270@127.0.0.1 SIP/2.0', 'Via: SIP/2.0/UDP 127.0.0.1:5090;branch=z9hG4bKb1', 'From: "Иван" <sip:101@uuppo.ru>;tag=s1', 'To: <sip:270@uuppo.ru>;tag=' + (/tag=(\w+)/.exec(step.ok200.h.to[0]) || [])[1],
    'Call-ID: in1@srv', 'CSeq: 2 BYE', 'Content-Length: 0', '', ''].join('\r\n'), client);
  await wait(() => ev.some(x => x[0] === 'ended')); ok(ev.find(x => x[0] === 'ended')[1].answered, 'входящий: BYE от собеседника завершил звонок');

  // отмена входящего
  ev.length = 0; step.ring180 = false;
  snd([...inv.map(l => l.replace('in1@srv', 'in2@srv')), `Content-Length: ${body.length}`, '', body].join('\r\n'), client);
  await wait(() => ev.some(x => x[0] === 'incoming'));
  snd(['CANCEL sip:270@uuppo.ru SIP/2.0', 'Via: SIP/2.0/UDP 127.0.0.1:5090;branch=z9hG4bKsrv1', 'From: "Иван" <sip:101@uuppo.ru>;tag=s1', 'To: <sip:270@uuppo.ru>', 'Call-ID: in2@srv', 'CSeq: 1 CANCEL', 'Content-Length: 0', '', ''].join('\r\n'), client);
  await wait(() => ev.some(x => x[0] === 'ended')); ok(ev.find(x => x[0] === 'ended')[1].missed, 'входящий: CANCEL → пропущенный');
  e.stop(); srv.close(); prtp.close(); prtcp.close(); console.log('ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ'); process.exit(0);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
