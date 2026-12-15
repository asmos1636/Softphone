// Звук: микрофон, динамик, рингтоны и кодеки G.711 (PCMA/PCMU)
const PhoneAudio = (() => {
  // ---- G.711 ----
  const segA = [0x1F, 0x3F, 0x7F, 0xFF, 0x1FF, 0x3FF, 0x7FF, 0xFFF], segU = [0x3F, 0x7F, 0xFF, 0x1FF, 0x3FF, 0x7FF, 0xFFF, 0x1FFF];
  const seg = (v, t) => { for (let i = 0; i < 8; i++) if (v <= t[i]) return i; return 8; };
  function lin2alaw(p) {
    p >>= 3; let mask; if (p >= 0) mask = 0xD5; else { mask = 0x55; p = -p - 1; }
    const s = seg(p, segA); if (s >= 8) return 0x7F ^ mask;
    return (((s << 4) | (s < 2 ? (p >> 1) & 15 : (p >> s) & 15)) ^ mask) & 0xff;
  }
  function lin2ulaw(p) {
    p >>= 2; let mask; if (p < 0) { p = -p; mask = 0x7F; } else mask = 0xFF;
    if (p > 8159) p = 8159; p += 0x21; const s = seg(p, segU);
    if (s >= 8) return 0x7F ^ mask;
    return (((s << 4) | ((p >> (s + 1)) & 15)) ^ mask) & 0xff;
  }
  function alaw2lin(a) {
    a ^= 0x55; let t = (a & 15) << 4; const s = (a & 0x70) >> 4;
    if (s === 0) t += 8; else if (s === 1) t += 0x108; else { t += 0x108; t <<= s - 1; }
    return (a & 0x80) ? t : -t;
  }
  function ulaw2lin(u) { u = ~u & 0xff; let t = ((u & 15) << 3) + 0x84; t <<= (u & 0x70) >> 4; return (u & 0x80) ? 0x84 - t : t - 0x84; }
  const DEC = { 8: new Float32Array(256), 0: new Float32Array(256) };
  for (let i = 0; i < 256; i++) { DEC[8][i] = alaw2lin(i) / 32768; DEC[0][i] = ulaw2lin(i) / 32768; }
  const enc = (f, pt) => { const o = new Uint8Array(f.length), fn = pt === 8 ? lin2alaw : lin2ulaw;
    for (let i = 0; i < f.length; i++) o[i] = fn(Math.max(-32768, Math.min(32767, Math.round(f[i] * 32767)))); return o; };
  const dec = (u8, pt) => { const o = new Float32Array(u8.length), t = DEC[pt]; for (let i = 0; i < u8.length; i++) o[i] = t[u8[i]]; return o; };
  const codec = { lin2alaw, lin2ulaw, alaw2lin, ulaw2lin, enc, dec };
  if (typeof window === 'undefined') return codec;

  // ---- звонок: микрофон -> RTP, RTP -> динамик ----
  let ctx, stream, proc, pt = 8, muted = false, queue = [], cur = null, idx = 0, playing = false, onPacket = null, onRecordingChunk = null, recording = false;
  async function start(o) {
    await stop(); pt = o.pt || 8; onPacket = o.onPacket; onRecordingChunk = o.onRecordingChunk || null; recording = false; queue = []; cur = null; playing = false;
    ctx = new AudioContext({ sampleRate: 8000, latencyHint: 'interactive' });
    // Звонок начинается из SIP-события, а не напрямую из клика; Chromium
    // может оставить AudioContext suspended из-за autoplay policy.
    const resumed = ctx.resume().catch(() => {});
    if (o.out && ctx.setSinkId) await ctx.setSinkId(o.out).catch(() => {});
    await resumed;
    if (ctx.state !== 'running') throw new Error('AudioContext не запущен: ' + ctx.state);
    const audio = { echoCancellation: o.echo !== false, noiseSuppression: o.noise !== false, autoGainControl: !!o.agc, channelCount: 1 };
    let micError = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...audio, ...(o.mic ? { deviceId: { exact: o.mic } } : {}) } });
    } catch (e) {
      // Если сохранённое устройство исчезло или занято, пробуем системный микрофон.
      if (o.mic && !['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(e.name)) {
        try { stream = await navigator.mediaDevices.getUserMedia({ audio }); }
        catch (fallbackError) { micError = fallbackError; }
      } else micError = e;
    }
    // Воспроизведение RTP не должно зависеть от доступности микрофона.
    // ScriptProcessor остаётся подключённым к выходу даже без входного MediaStream.
    const src = stream ? ctx.createMediaStreamSource(stream) : null;
    proc = ctx.createScriptProcessor(512, 1, 1);
    let cap = [];
    proc.onaudioprocess = e => {
      const inp = e.inputBuffer.getChannelData(0), out = e.outputBuffer.getChannelData(0);
      const rec = recording ? new Int16Array(inp.length * 2) : null;
      for (let i = 0; i < inp.length; i++) { cap.push(!stream || muted ? 0 : inp[i]); if (cap.length === 160) { onPacket && onPacket(enc(cap, pt)); cap = []; } }
      for (let i = 0; i < out.length; i++) {
        let remote = 0;
        if (!playing) { if (queue.length >= 3) playing = true; else { out[i] = 0; if (rec) { rec[i * 2] = 0; rec[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round((stream && !muted ? inp[i] : 0) * 32767))); } continue; } }
        if (!cur || idx >= cur.length) { cur = queue.shift(); idx = 0; if (!cur) { playing = false; out[i] = 0; if (rec) { rec[i * 2] = 0; rec[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round((stream && !muted ? inp[i] : 0) * 32767))); } continue; } }
        remote = cur[idx++]; out[i] = remote;
        if (rec) { rec[i * 2] = Math.max(-32768, Math.min(32767, Math.round(remote * 32767))); rec[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round((stream && !muted ? inp[i] : 0) * 32767))); }
      }
      if (rec && onRecordingChunk) onRecordingChunk(new Uint8Array(rec.buffer));
    };
    if (src) src.connect(proc);
    proc.connect(ctx.destination);
    return { micAvailable: !!stream, micError: micError ? { name: micError.name, message: micError.message } : null };
  }
  function push(u8, p) { if (!ctx) return; queue.push(dec(u8, p)); while (queue.length > 12) queue.shift(); }
  async function setOutput(deviceId) { if (ctx && ctx.setSinkId) await ctx.setSinkId(deviceId || '').catch(() => {}); }
  let stopTask = Promise.resolve();
  function stop() {
    const oldStream = stream, oldProc = proc, oldCtx = ctx;
    recording = false; onRecordingChunk = null; stream = ctx = proc = null; muted = false; queue = []; cur = null; playing = false;
    const release = async () => {
      try { oldStream && oldStream.getTracks().forEach(t => { t.enabled = false; t.stop(); }); } catch (e) {}
      try { oldProc && (oldProc.onaudioprocess = null, oldProc.disconnect()); } catch (e) {}
      try { if (oldCtx && oldCtx.state !== 'closed') await oldCtx.close(); } catch (e) {}
      // Последовательное освобождение исключает повторный захват до завершения закрытия драйвером.
      if (oldStream) await new Promise(resolve => setTimeout(resolve, 250));
    };
    stopTask = stopTask.then(release, release);
    return stopTask;
  }

  // ---- рингтоны (синтезируются, файлов не нужно) ----
  const RT = [
    { n: 'Классика', s: [[[440, 480], .4, .2], [[440, 480], .4, 2.2]] },
    { n: 'Мягкий', s: [[[523], .5, .15], [[659], .5, .15], [[784], .7, 1.6]] },
    { n: 'Офис', s: [[[900, 1100], .12, .08], [[900, 1100], .12, .08], [[900, 1100], .12, .08], [[900, 1100], .12, 1.8]] },
    { n: 'Колокольчик', s: [[[880, 1760], 1, .3, 1], [[1175, 2350], 1.2, 1.8, 1]] },
  ];
  const BACK = [[[425], 1, 4]];
  let rctx, rtimer, rstop, customAudio=null;
  function audioError(error) {
    const message = error && error.message ? error.message : String(error || 'Неизвестная ошибка');
    try { window.dispatchEvent(new CustomEvent('phone-audio-error', { detail: message })); } catch (e) {}
    try { window.phone && window.phone.audioDiagnostic && window.phone.audioDiagnostic({ stage: 'playback-error', message, errorName: error && error.name }); } catch (e) {}
  }
  async function selectOutput(target, dev) {
    if (!dev || !target.setSinkId) return;
    try { await target.setSinkId(dev); }
    catch (e) {
      // Сохранённое устройство могло исчезнуть: повторяем на системном выходе.
      try { await target.setSinkId(''); }
      catch (fallbackError) { throw new Error('Не удалось выбрать аудиовыход: ' + (fallbackError.message || e.message)); }
    }
  }
  async function loop(seq, dev, vol) {
    stopRing(); rctx = new AudioContext(); const c = rctx;
    try {
      // Запускаем resume синхронно в пользовательском click-handler до
      // асинхронного setSinkId: иначе Chromium теряет user activation.
      const resumePromise = c.resume();
      await selectOutput(c, dev);
      await resumePromise;
      if (c.state !== 'running') throw new Error('Аудиоконтекст не запущен: ' + c.state);
      const cyc = seq.reduce((a, x) => a + x[1] + x[2], 0), v = Math.max(0, Math.min(1, vol / 100)) * 0.22;
      const run = () => { let t = c.currentTime + .02;
        for (const [fr, on, off, decay] of seq) {
          for (const f of fr) { const o = c.createOscillator(), g = c.createGain(); o.frequency.value = f; o.connect(g); g.connect(c.destination);
            g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v, t + .02);
            if (decay) g.gain.exponentialRampToValueAtTime(0.001, t + on); else { g.gain.setValueAtTime(v, t + on - .03); g.gain.linearRampToValueAtTime(0, t + on); }
            o.start(t); o.stop(t + on + .05); }
          t += on + off; } };
      run(); rtimer = setInterval(run, cyc * 1000);
    } catch (e) {
      try { if (c.state !== 'closed') await c.close(); } catch (ignored) {}
      if (rctx === c) rctx = null;
      audioError(e);
    }
  }
  function stopRing() { clearInterval(rtimer); clearTimeout(rstop); try { rctx && rctx.close(); } catch (e) {} rctx = null; if(customAudio){customAudio.pause();customAudio.currentTime=0;customAudio=null;} }
  const ring = (i, dev, vol) => loop(RT[i] ? RT[i].s : RT[0].s, dev, vol);
  async function ringFile(url, dev, vol) {
    stopRing();
    if (!url) return ring(0, dev, vol);
    const a = new Audio(url); customAudio = a; a.loop = true; a.preload = 'auto';
    a.volume = Math.max(0, Math.min(1, vol / 100));
    a.onerror = () => { if (customAudio === a) { audioError(new Error('Не удалось загрузить аудиофайл рингтона')); stopRing(); } };
    try {
      // Вызываем play() сразу из пользовательского действия, до ожидания setSinkId.
      const playPromise = a.play();
      await selectOutput(a, dev);
      if (customAudio !== a) return;
      await playPromise;
    } catch (e) { if (customAudio === a) { audioError(e); stopRing(); } }
  }
  const previewFile = async (url, dev, vol) => { await ringFile(url, dev, vol); rstop = setTimeout(stopRing, 4000); };
  const ringback = dev => loop(BACK, dev, 60);
  // Таймер остановки запускается после старта звука, иначе медленный setSinkId (Bluetooth) обрывает тест.
  const preview = async (i, dev, vol) => { await ring(i, dev, vol); rstop = setTimeout(stopRing, 3500); };
  const beep = async dev => { await loop([[[660], .25, .1], [[880], .35, 0]], dev, 70); rstop = setTimeout(stopRing, 1200); };
  // Однократный сигнал отбоя. Контекст явно возобновляется:
  // Chromium/Electron может создать AudioContext в состоянии suspended.
  async function endTone(dev) {
    await loop([[[480], .18, .07], [[320], .28, 0]], dev, 65);
    clearInterval(rtimer); // сигнал отбоя не должен повторяться циклически
    rstop = setTimeout(stopRing, 850);
  }

  // ---- устройства и уровень микрофона ----
  async function devices(unlock) {
    // Без доступа к микрофону Chromium скрывает названия и id устройств, поэтому
    // при запуске один раз коротко открываем микрофон (unlock) и сразу отпускаем.
    // Все вызовы ограничены таймаутом, чтобы зависший драйвер не блокировал интерфейс.
    const timeout = (ms, msg) => new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms));
    const diag = data => { try { window.phone && window.phone.audioDiagnostic && window.phone.audioDiagnostic(data); } catch (e) {} };
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return { mic: [], out: [] };
      const list = () => Promise.race([navigator.mediaDevices.enumerateDevices(), timeout(4000, 'enumerateDevices timeout')]);
      let d = await list();
      if (unlock && d.some(x => !x.label)) {
        try {
          const pending = navigator.mediaDevices.getUserMedia({ audio: true });
          pending.then(s => s.getTracks().forEach(t => t.stop()), () => {});
          const s = await Promise.race([pending, timeout(4000, 'getUserMedia timeout')]);
          s.getTracks().forEach(t => t.stop());
          d = await list();
        } catch (e) { diag({ stage: 'devices-unlock-failed', errorName: e.name, errorMessage: e.message }); }
      }
      diag({ stage: 'devices', mic: d.filter(x => x.kind === 'audioinput').map(x => x.label || '(без названия)'), out: d.filter(x => x.kind === 'audiooutput').map(x => x.label || '(без названия)') });
      return { mic: d.filter(x => x.kind === 'audioinput'), out: d.filter(x => x.kind === 'audiooutput') };
    } catch (e) {
      diag({ stage: 'devices-error', errorName: e.name, errorMessage: e.message });
      return { mic: [], out: [] };
    }
  }
  async function meter(devId, cb) {
    let s, c, tm;
    const diagnostic = data => { try { window.phone && window.phone.audioDiagnostic && window.phone.audioDiagnostic(data); } catch (e) {} };
    diagnostic({ stage: 'meter-start', hasSelectedDevice: !!devId, mediaDevices: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia), secureContext: window.isSecureContext, userAgent: navigator.userAgent });
    // Пробуем выбранное устройство, затем системное с минимальными
    // ограничениями драйвера, затем стандартный запрос Chromium.
    const attempts = [];
    if (devId) attempts.push({ audio: { deviceId: { exact: devId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    attempts.push({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    attempts.push({ audio: true });
    let lastError;
    for (let i = 0; i < attempts.length; i++) {
      const constraints = attempts[i];
      try {
        s = await navigator.mediaDevices.getUserMedia(constraints);
        diagnostic({ stage: 'meter-success', attempt: i + 1, trackSettings: s.getAudioTracks().map(t => t.getSettings()) });
        break;
      } catch (e) {
        lastError = e;
        diagnostic({ stage: 'meter-failure', attempt: i + 1, errorName: e.name, errorMessage: e.message });
        if (['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(e.name)) throw e;
      }
    }
    if (!s) { diagnostic({ stage: 'meter-exhausted', errorName: lastError && lastError.name, errorMessage: lastError && lastError.message }); throw lastError || new Error('Не удалось открыть ни одно аудиоустройство'); }
    try {
      c = new AudioContext();
      await c.resume();
      if (c.state !== 'running') throw new Error('Аудиоконтекст измерителя не запущен: ' + c.state);
      const an = c.createAnalyser(); an.fftSize = 512;
      c.createMediaStreamSource(s).connect(an);
      const buf = new Float32Array(512);
      tm = setInterval(() => {
        an.getFloatTimeDomainData(buf);
        let sum = 0; for (const x of buf) sum += x * x;
        cb(Math.min(1, Math.sqrt(sum / buf.length) * 8));
      }, 80);
      let released = false;
      return async () => {
        if (released) return;
        released = true; clearInterval(tm);
        try { s.getTracks().forEach(t => { t.enabled = false; t.stop(); }); } catch (e) {}
        try { if (c && c.state !== 'closed') await c.close(); } catch (e) {}
        await new Promise(resolve => setTimeout(resolve, 180));
      };
    } catch (e) {
      try { s.getTracks().forEach(t => { t.enabled = false; t.stop(); }); } catch (ignored) {}
      if (c && c.state !== 'closed') await c.close().catch(() => {});
      throw e;
    }
  }
  return { ...codec, start, push, stop, startRecording: () => { recording = true; }, stopRecording: () => { recording = false; }, setOutput, setMute: m => { muted = m; }, ring, ringFile, previewFile, ringback, stopRing, preview, beep, endTone, devices, meter, tones: RT.map(x => x.n) };
})();
if (typeof module !== 'undefined') module.exports = PhoneAudio;
