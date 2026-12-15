const { app, BrowserWindow, Tray, ipcMain, nativeImage, session, Notification, dialog, screen } = require('electron');
const { pathToFileURL } = require('url');
const fs = require('fs');
const path = require('path');
const engine = require('./engine');
const settings = require('./settings');
const { autoUpdater } = require('electron-updater');
let cfg, lastReg = { ok: false, reason: 'Подключение…' };
const MASK = '••••••••';

const icon = n => nativeImage.createFromPath(path.join(__dirname, 'build', n));
const st = { dnd: false, mute: false, reg: false, missed: 0, inCall: false, callState: 'idle' };
let win, tray, trayMenuWindow, aboutWindow, quitting = false, autoShown = false;
let updateState = { status: app.isPackaged ? 'idle' : 'dev' };
let recordingFd = null, recordingBytes = 0, recordingPath = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWin());
  app.whenReady().then(init);
}

function audioDiagnostic(data) {
  try {
    const file = path.join(app.getPath('userData'), 'audio-diagnostics.log');
    fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...data }) + '\n', 'utf8');
  } catch (e) {}
}

function themeWindowSize(theme) {
  const sizes = {
    dark: { width: 380, height: 680 }, neon: { width: 400, height: 720 },
    aqua: { width: 390, height: 700 }, forest: { width: 380, height: 700 },
    sunset: { width: 400, height: 720 }, cyberpunk: { width: 400, height: 720 },
    minimal: { width: 370, height: 660 }, beige: { width: 390, height: 700 }
  };
  return sizes[theme] || sizes.dark;
}

function init() {
  audioDiagnostic({ event: 'startup', appName: app.getName(), version: app.getVersion(), isPackaged: app.isPackaged, execPath: process.execPath, userData: app.getPath('userData'), platform: process.platform, arch: process.arch });
  // Разрешаем только аудиозахват для окна приложения. Остальные разрешения
  // не должны автоматически открываться всем страницам.
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb, details) => {
    audioDiagnostic({ event: 'permission-request', permission: perm, mediaTypes: details && details.mediaTypes, url: wc && wc.getURL && wc.getURL() });
    const audioOnly = !details || !details.mediaTypes || details.mediaTypes.includes('audio');
    cb(perm === 'media' && audioOnly);
  });
  session.defaultSession.setPermissionCheckHandler((wc, perm, origin, details) => {
    audioDiagnostic({ event: 'permission-check', permission: perm, mediaTypes: details && details.mediaTypes, origin });
    const audioOnly = !details || !details.mediaTypes || details.mediaTypes.includes('audio');
    return perm === 'media' && audioOnly;
  });
  cfg = settings.load();
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!cfg.general.startWithWindows, args: ['--hidden'] });

  const initialSize = themeWindowSize(cfg.general && cfg.general.theme);
  const preloadPath = path.join(__dirname, 'preload.js');
  audioDiagnostic({ event: 'preload-check', preloadPath, exists: fs.existsSync(preloadPath), electron: process.versions.electron, chrome: process.versions.chrome });
  win = new BrowserWindow({
    width: initialSize.width, height: initialSize.height, minWidth: initialSize.width, maxWidth: initialSize.width, minHeight: initialSize.height, maxHeight: initialSize.height,
    maximizable: false, fullscreenable: false, frame: false, show: false,
    backgroundColor: '#101426', icon: icon('icon.png'),   // непрозрачное окно: углы скругляет сама Windows 11
    webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false },
  });
  // Capture Electron startup failures before navigation begins.
  win.webContents.on('did-finish-load', async () => {
    try {
      const bridge = await win.webContents.executeJavaScript("typeof window.phone");
      audioDiagnostic({ event: 'renderer-ready', phoneBridge: bridge, url: win.webContents.getURL() });
    } catch (error) {
      audioDiagnostic({ event: 'renderer-ready-check-failed', message: error && error.message || String(error) });
    }
  });
  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    audioDiagnostic({ event: 'preload-error', preloadPath, message: error && (error.stack || error.message) || String(error) });
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame) audioDiagnostic({ event: 'renderer-load-failed', errorCode, errorDescription, validatedURL });
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    audioDiagnostic({ event: 'renderer-process-gone', details });
  });
  // Support both the details-object API (Electron 30+) and the legacy positional API.
  win.webContents.on('console-message', (_event, detailsOrLevel, message, line, sourceId) => {
    const details = detailsOrLevel && typeof detailsOrLevel === 'object'
      ? detailsOrLevel
      : { level: detailsOrLevel, message, lineNumber: line, sourceId };
    if (details && Number(details.level) >= 2) {
      audioDiagnostic({ event: 'renderer-console-error', message: details.message, line: details.lineNumber, source: details.sourceId, level: details.level });
    }
  });
  win.webContents.on('preload-error', (event, preloadPath, error) => {
    audioDiagnostic({ event: 'preload-error', preloadPath, message: error && error.message, stack: error && error.stack });
  });
  win.webContents.on('render-process-gone', (event, details) => {
    audioDiagnostic({ event: 'render-process-gone', details });
  });
  win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    audioDiagnostic({ event: 'did-fail-load', errorCode, errorDescription, validatedURL, isMainFrame });
  });
  win.webContents.on('console-message', (event, details) => {
    if (details && details.level >= 2) audioDiagnostic({ event: 'renderer-console-error', level: details.level, message: details.message, line: details.lineNumber, source: details.sourceId });
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html')).catch(error => {
    audioDiagnostic({ event: 'load-file-error', message: error.message, stack: error.stack });
  });
  win.webContents.on('did-finish-load', async () => {
    try {
      const bridge = await win.webContents.executeJavaScript('({ available: !!window.phone, methods: window.phone ? Object.keys(window.phone) : [] })');
      audioDiagnostic({ event: 'renderer-ready', bridgeAvailable: bridge.available, bridgeMethods: bridge.methods });
    } catch (error) {
      audioDiagnostic({ event: 'renderer-probe-error', message: error.message, stack: error.stack });
    }
  });
  win.once('ready-to-show', () => { if (!process.argv.includes('--hidden')) win.show(); });
  // Крестик убирает окно в трей; сворачивание управляется настройкой.
  win.on('minimize', e => { if (cfg.general.minimizeToTray) { e.preventDefault(); win.hide(); } });
  win.on('close', e => { if (!quitting) { e.preventDefault(); win.hide(); } });

  tray = new Tray(icon('tray-gray.png'));
  tray.on('click', () => (win.isVisible() ? win.hide() : showWin()));
  tray.on('right-click', showTrayMenu);
  updateTray();

  const send = (ch, d) => { if (win && !win.isDestroyed()) win.webContents.send(ch, d); };
  const setUpdateState = d => { updateState = d; send('updates:status', d); };
  if (app.isPackaged) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => setUpdateState({ status: 'checking' }));
    autoUpdater.on('update-available', info => setUpdateState({ status: 'available', version: info.version }));
    autoUpdater.on('update-not-available', info => setUpdateState({ status: 'current', version: info.version }));
    autoUpdater.on('download-progress', p => setUpdateState({ status: 'downloading', percent: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', info => setUpdateState({ status: 'downloaded', version: info.version }));
    autoUpdater.on('error', e => setUpdateState({ status: 'error', message: e.message }));
    setTimeout(() => autoUpdater.checkForUpdates().catch(e => setUpdateState({ status: 'error', message: e.message })), 8000);
  }
  const sendReg = d => { lastReg = d; st.reg = d.ok; updateTray(); send('reg', d); };
  engine.on('registered', () => sendReg({ ok: true }));
  engine.on('unregistered', reason => sendReg({ ok: false, reason }));
  engine.on('incoming', call => {
    if (st.dnd) { engine.decline(true); return; }
    autoShown = !win.isVisible(); st.inCall = true; st.callState = 'call'; updateTray();
    win.setAlwaysOnTop(!!cfg.general.alwaysOnTop, 'screen-saver');
    win.showInactive();                       // выезжает из трея, не забирая фокус
    send('incoming', { ...call, mute: st.mute });
  });
  engine.on('ringing', d => { st.callState = 'call'; updateTray(); send('call:state', { s: 'ringing', ...d }); });
  engine.on('answered', d => { st.inCall = true; st.callState = 'call'; updateTray(); win.setAlwaysOnTop(!!cfg.general.alwaysOnTop, 'screen-saver'); send('call:state', { s: 'answered', ...d }); });
  engine.on('hold', d => { st.callState = d.held === false ? 'call' : 'hold'; updateTray(); send('call:state', { s: 'hold', ...d }); });
  engine.on('hold-error', d => send('call:state', { s: 'hold-error', ...d }));
  engine.on('transfer', d => { st.callState = 'transfer'; updateTray(); send('call:state', { s: 'transfer', ...d }); });
  engine.on('dtmf', d => send('call:state', { s: 'dtmf', ...d }));
  engine.on('ended', d => {
    st.inCall = false; st.callState = 'idle'; updateTray();
    if (d.missed) {
      st.missed++; updateTray();
      if ((autoShown || !win.isVisible() || win.isMinimized()) && Notification.isSupported()) {
        const n = new Notification({ title: 'Пропущенный вызов', body: d.number ? 'Номер: ' + d.number : 'Входящий вызов' });
        n.on('click', showWin); n.show();
      }
    }
    send('call:state', { s: 'ended', ...d });
    hideIfAuto();                              // после звонка окно, выезжавшее из трея, уходит обратно
  });
  engine.on('rtp', (p, pt) => send('rtp', { pt, data: new Uint8Array(p) }));
  startEngine();
}


function smgBaseUrl(s = cfg.smg || {}) {
  const host = String(s.host || '').trim();
  if (!host) throw new Error('Укажите IP-адрес компьютера телефониста');
  const port = Math.max(1, Math.min(65535, Number(s.port) || 8083));
  const cleanHost = host.replace(/^https?:[/][/]/i, '').replace(/[/]$/, '');
  return `http://${cleanHost.includes(':') && !cleanHost.startsWith('[') ? '[' + cleanHost + ']' : cleanHost}:${port}`;
}
async function smgRequest(pathname, authenticated = true) {
  const s = cfg.smg || {}, base = smgBaseUrl(s);
  const headers = { Accept: 'application/json' };
  if (authenticated && s.login && s.password) headers.Authorization = 'Basic ' + Buffer.from(s.login + ':' + s.password).toString('base64');
  const response = await fetch(base + pathname, { headers, signal: AbortSignal.timeout(10000) });
  const raw = await response.text();
  let body; try { body = raw ? JSON.parse(raw) : null; } catch (_) { body = raw; }
  if (!response.ok) {
    const detail = body && (body.message || body.error) || ('HTTP ' + response.status);
    throw new Error(String(detail));
  }
  return body;
}
function normalizeSmgRows(body) {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') return [];
  const rows = Array.isArray(body.abonents) ? body.abonents :
    Array.isArray(body.payload) ? body.payload :
    Array.isArray(body.data) ? body.data : [];
  return rows.filter(x => x && typeof x === 'object').map(x => ({
    number: String(x.number || x.phone || x.extension || '').trim(),
    name: String(x.name_manual || x.name || x.display_name || x.full_name || '').trim(),
    registered: x.registered === true || x.registered === 1 || x.registered === '1' || x.reg_state === 'Is active'
  })).filter(x => x.number);
}
async function loadSmgContacts() {
  const s = cfg.smg || {};
  if (!s.enabled) return { contacts: s.cachedContacts || [], cached: true, disabled: true };
  const all = []; let offset = 0; const pageSize = 500;
  while (true) {
    const body = await smgRequest('/api/v1/abonents?limit=' + pageSize + '&offset=' + offset);
    if (body && typeof body === 'object' && body.ok === false) throw new Error(String(body.message || body.error || 'Служба вернула ошибку'));
    if (body && !Array.isArray(body) && typeof body === 'object' && !['abonents', 'payload', 'data'].some(key => Array.isArray(body[key]))) throw new Error('Неизвестный формат ответа списка абонентов');
    const rows = normalizeSmgRows(body);
    all.push(...rows);
    if (rows.length < pageSize || (body && Number.isFinite(Number(body.total)) && offset + rows.length >= Number(body.total))) break;
    offset += pageSize;
    if (offset > 100000) throw new Error('Слишком большой справочник абонентов');
  }
  cfg.smg.cachedContacts = all;
  cfg.smg.lastUpdated = new Date().toISOString();
  settings.save(cfg);
  return { contacts: all, cached: false, updatedAt: cfg.smg.lastUpdated };
}
async function testSmgConnection() {
  await smgRequest('/healthz', false);
  await smgRequest('/api/v1/status', true);
  return { ok: true, message: 'Связь установлена' };
}

function startEngine() {
  const a = cfg.account;
  const missing = [
    ['server', 'сервер'],
    ['domain', 'домен'],
    ['user', 'номер'],
    ['password', 'пароль']
  ].filter(([key]) => !String(a[key] || '').trim()).map(([, label]) => label);
  if (missing.length) {
    engine.stop();
    lastReg = { ok: false, reason: 'Заполните поле: ' + missing.join(', ') };
    st.reg = false; updateTray(); win.webContents.send('reg', lastReg); return;
  }
  lastReg = { ok: false, reason: 'Подключение…' };
  engine.start(a).catch(e => { lastReg = { ok: false, reason: e.message }; win.webContents.send('reg', lastReg); });
}

function showWin() {
  st.missed = 0; updateTray();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

function updateTray() {
  const trayIcon = st.callState === 'hold' ? 'tray-orange.png' : st.callState === 'call' ? 'tray-call.png' : st.callState === 'transfer' ? 'tray-error.png' : st.dnd ? 'tray-orange.png' : st.reg ? 'tray-green.png' : 'tray-error.png';
  tray.setImage(icon(trayIcon));
  tray.setToolTip('Softphone · ' + (st.callState === 'hold' ? 'удержание' : st.callState === 'call' ? 'разговор' : st.callState === 'transfer' ? 'перевод' : st.dnd ? 'не беспокоить' : st.reg ? 'в сети' : 'нет регистрации') + (st.missed ? ' · пропущено: ' + st.missed : ''));
  updateTrayMenu();
}

function updateTrayMenu() {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    trayMenuWindow.webContents.send('tray-menu:state', {
      reg: st.reg, dnd: st.dnd, callState: st.callState, missed: st.missed
    });
  }
}

function showTrayMenu() {
  if (!trayMenuWindow || trayMenuWindow.isDestroyed()) {
    trayMenuWindow = new BrowserWindow({
      width: 238, height: 282, show: false, frame: false, transparent: true,
      resizable: false, movable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
      webPreferences: {
        preload: path.join(__dirname, 'renderer', 'tray-menu-preload.js'),
        contextIsolation: true, nodeIntegration: false
      }
    });
    trayMenuWindow.loadFile(path.join(__dirname, 'renderer', 'tray-menu.html'));
    trayMenuWindow.on('blur', () => { if (trayMenuWindow && !trayMenuWindow.isDestroyed()) trayMenuWindow.hide(); });
    trayMenuWindow.webContents.on('did-finish-load', updateTrayMenu);
  }
  const b = tray.getBounds();
  const d = screen.getDisplayNearestPoint({ x: b.x, y: b.y });
  const a = d.workArea;
  const w = 238, h = 282;
  let x = Math.round(b.x + b.width / 2 - w / 2);
  let y = Math.round(b.y - h - 8);
  x = Math.max(a.x + 4, Math.min(x, a.x + a.width - w - 4));
  if (y < a.y + 4) y = Math.min(a.y + a.height - h - 4, b.y + b.height + 8);
  trayMenuWindow.setPosition(x, y);
  updateTrayMenu();
  trayMenuWindow.show();
  trayMenuWindow.focus();
}

function trayMenuAction(action) {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) trayMenuWindow.hide();
  if (action === 'open') showWin();
  else if (action === 'settings' || action === 'log') {
    showWin();
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.webContents.send('tray:navigate', action === 'settings' ? 'set' : 'log');
    }, 250);
  } else if (action === 'available' || action === 'dnd') {
    st.dnd = action === 'dnd';
    if (win && !win.isDestroyed()) win.webContents.send('set-dnd', st.dnd);
    updateTray();
  } else if (action === 'about') {
    showWin();
    showAbout();
  } else if (action === 'exit') {
    quitting = true; app.quit();
  }
}


function showAbout() {
  if (aboutWindow && !aboutWindow.isDestroyed()) {
    aboutWindow.show();
    aboutWindow.focus();
    return;
  }
  aboutWindow = new BrowserWindow({
    width: 390, height: 440, parent: win, modal: true, show: false,
    frame: false, resizable: false, maximizable: false, minimizable: false,
    backgroundColor: '#11131a',
    webPreferences: { contextIsolation: true, nodeIntegration: false }
  });
  aboutWindow.loadFile(path.join(__dirname, 'renderer', 'about.html'));
  aboutWindow.once('ready-to-show', () => { if (aboutWindow && !aboutWindow.isDestroyed()) aboutWindow.show(); });
  aboutWindow.on('closed', () => { aboutWindow = null; });
}

function hideIfAuto() {
  win.setAlwaysOnTop(false);
  if (autoShown) { win.hide(); autoShown = false; }
}


function recordingHeader(dataBytes) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + dataBytes, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22); h.writeUInt32LE(8000, 24); h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(dataBytes, 40);
  return h;
}
function stopRecording() {
  if (recordingFd === null) return;
  try { fs.writeSync(recordingFd, recordingHeader(recordingBytes), 0, 44, 0); fs.closeSync(recordingFd); }
  catch (e) { audioDiagnostic({ event: 'recording-finalize-error', message: e.message }); try { fs.closeSync(recordingFd); } catch (_) {} }
  recordingFd = null; recordingBytes = 0; recordingPath = null;
}
function startRecording(meta = {}) {
  stopRecording();
  try {
    const dir = cfg.recording && cfg.recording.directory || path.join(app.getPath('documents'), 'Softphone Recordings');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const number = String(meta.number || 'unknown').replace(/[^0-9+_-]/g, '_').slice(0, 40);
    recordingPath = path.join(dir, stamp + '_' + number + '.wav');
    recordingFd = fs.openSync(recordingPath, 'w');
    fs.writeSync(recordingFd, recordingHeader(0));
    recordingBytes = 0;
    audioDiagnostic({ event: 'recording-start', file: recordingPath });
  } catch (e) {
    stopRecording();
    sendRecordingError(e.message);
  }
}
function sendRecordingError(message) {
  if (win && !win.isDestroyed()) win.webContents.send('recording:error', { message: String(message || 'Ошибка записи') });
}

ipcMain.on('audio:diagnostic', (_, data) => audioDiagnostic({ event: 'renderer', ...(data && typeof data === 'object' ? data : { message: String(data) }) }));
ipcMain.on('tray-menu:action', (_, action) => trayMenuAction(String(action || '')));
ipcMain.on('recording:start', (_, meta) => { if (cfg.recording && cfg.recording.enabled) startRecording(meta); });
ipcMain.on('recording:chunk', (_, data) => { if (recordingFd === null || !data) return; try { const b = Buffer.from(data); fs.writeSync(recordingFd, b); recordingBytes += b.length; } catch (e) { stopRecording(); sendRecordingError(e.message); } });
ipcMain.on('recording:stop', stopRecording);
ipcMain.handle('recording:choose-folder', async () => { const result = await dialog.showOpenDialog(win, { title: 'Папка для записей', properties: ['openDirectory', 'createDirectory'] }); return result.canceled || !result.filePaths.length ? null : result.filePaths[0]; });
ipcMain.on('win:minimize', () => win.minimize());
ipcMain.on('win:hide', () => win.hide());
ipcMain.on('state', (_, s) => { Object.assign(st, s); updateTray(); });
ipcMain.on('call:start', (_, n) => { st.inCall = true; st.callState = 'call'; updateTray(); if (cfg.general.alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver'); engine.callTo(String(n)); });
ipcMain.on('call:answer', () => { engine.answer(); win.setAlwaysOnTop(!!cfg.general.alwaysOnTop, 'screen-saver'); });
ipcMain.on('call:decline', () => engine.decline());
ipcMain.on('call:hangup', () => engine.hangup());
ipcMain.on('call:hold', () => engine.toggleHold());
ipcMain.on('call:transfer', (_, n) => engine.transfer(String(n || '')));
ipcMain.on('call:dtmf', (_, digit) => engine.sendDtmf(String(digit || '')));
ipcMain.on('rtp:send', (_, u8) => engine.sendRtp(Buffer.from(u8)));
ipcMain.handle('ringtone:choose', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Выберите рингтон',
    properties: ['openFile'],
    filters: [{ name: 'Аудиофайлы', extensions: ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'] }]
  });
  if (result.canceled || !result.filePaths.length) return null;
  const filePath = result.filePaths[0];
  return { url: pathToFileURL(filePath).href, name: path.basename(filePath) };
});
ipcMain.handle('settings:get', () => ({ ...cfg, reg: lastReg, account: { ...cfg.account, password: cfg.account.password ? MASK : '' }, smg: { ...cfg.smg, password: cfg.smg && cfg.smg.password ? MASK : '' } }));
ipcMain.handle('smg:test', async () => { try { return await testSmgConnection(); } catch (e) { return { ok: false, message: e.message }; } });
ipcMain.handle('smg:contacts', async () => { try { return await loadSmgContacts(); } catch (e) { const cached = cfg.smg && cfg.smg.cachedContacts || []; if (cached.length) return { contacts: cached, cached: true, error: e.message }; throw e; } });
ipcMain.handle('updates:status', () => updateState || { status: app.isPackaged ? 'idle' : 'dev' });
ipcMain.handle('updates:check', async () => {
  if (!app.isPackaged) return { status: 'dev' };
  try { await autoUpdater.checkForUpdates(); return { status: 'checking' }; }
  catch (e) { const state = { status: 'error', message: e.message }; updateState = state; return state; }
});
ipcMain.on('updates:install', () => { if (app.isPackaged && updateState && updateState.status === 'downloaded') autoUpdater.quitAndInstall(); });
ipcMain.handle('settings:set', (_, p) => {
  let restart = false;
  if (p.account) {
    if (p.account.password === MASK) p.account.password = cfg.account.password;
    restart = JSON.stringify({ ...cfg.account, ...p.account }) !== JSON.stringify(cfg.account);
    cfg.account = { ...cfg.account, ...p.account };
  }
  if (p.audio) cfg.audio = { ...cfg.audio, ...p.audio };
  if (p.recording) cfg.recording = { ...cfg.recording, ...p.recording };
  if (p.smg) { const next = { ...cfg.smg, ...p.smg }; if (p.smg.password === MASK) next.password = cfg.smg.password; cfg.smg = next; }
  if (p.general) {
    const previousTheme = cfg.general && cfg.general.theme;
    cfg.general = { ...cfg.general, ...p.general };
    if (cfg.general.theme !== previousTheme && win && !win.isDestroyed()) {
      const size = themeWindowSize(cfg.general.theme);
      win.setMinimumSize(size.width, size.height);
      win.setMaximumSize(size.width, size.height);
      win.setSize(size.width, size.height);
    }
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!cfg.general.startWithWindows, args: ['--hidden'] });
    if (!cfg.general.alwaysOnTop) win.setAlwaysOnTop(false);
    else if (win && win.isVisible() && st.inCall) win.setAlwaysOnTop(true, 'screen-saver');
  }
  settings.save(cfg);
  if (restart) startEngine();
});
app.on('before-quit', () => { quitting = true; stopRecording(); engine.stop(); });
