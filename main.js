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

  win = new BrowserWindow({
    width: 380, height: 680, minWidth: 380, maxWidth: 380, minHeight: 680, maxHeight: 680,
    maximizable: false, fullscreenable: false, frame: false, show: false,
    backgroundColor: '#101426', icon: icon('icon.png'),   // непрозрачное окно: углы скругляет сама Windows 11
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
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

function startEngine() {
  const a = cfg.account;
  if (!a.server || !a.domain || !a.user || !a.password) { engine.stop(); lastReg = { ok: false, reason: 'Укажите пароль в настройках' }; st.reg = false; updateTray(); win.webContents.send('reg', lastReg); return; }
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

ipcMain.on('audio:diagnostic', (_, data) => audioDiagnostic({ event: 'renderer', ...(data && typeof data === 'object' ? data : { message: String(data) }) }));
ipcMain.on('tray-menu:action', (_, action) => trayMenuAction(String(action || '')));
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
ipcMain.handle('settings:get', () => ({ ...cfg, reg: lastReg, account: { ...cfg.account, password: cfg.account.password ? MASK : '' } }));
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
  if (p.general) {
    cfg.general = { ...cfg.general, ...p.general };
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!cfg.general.startWithWindows, args: ['--hidden'] });
    if (!cfg.general.alwaysOnTop) win.setAlwaysOnTop(false);
    else if (win && win.isVisible() && st.inCall) win.setAlwaysOnTop(true, 'screen-saver');
  }
  settings.save(cfg);
  if (restart) startEngine();
});
app.on('before-quit', () => { quitting = true; engine.stop(); });
