const { app, safeStorage } = require('electron');
const fs = require('fs'), path = require('path');
const file = () => path.join(app.getPath('userData'), 'settings.json');
const defaults = {
  // Не подставляем демонстрационную SIP-учётную запись при первом запуске.
  account: { server: '', domain: '', user: '', password: '', expires: 300, keepalive: 15 },
  audio: { mic: '', out: '', ring: '', ringtone: 0, customRingtone: '', customRingtoneName: '', ringVol: 70, dtmfSound: true, dtmfVol: 40, noise: true, echo: true, agc: false },
  general: { theme: 'auto', startWithWindows: true, minimizeToTray: true, alwaysOnTop: true },
  recording: { enabled: false, directory: '' },
  smg: { enabled: false, host: '', port: 8083, login: 'kross', password: '' },
};
function load() {
  let j = {};
  try { j = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch (e) {}
  const s = { account: { ...defaults.account, ...(j.account || {}) }, audio: { ...defaults.audio, ...(j.audio || {}) }, general: { ...defaults.general, ...(j.general || {}) }, recording: { ...defaults.recording, ...(j.recording || {}) }, smg: { ...defaults.smg, ...(j.smg || {}) } };
  // Удаляем старые тестовые значения, сохранённые предыдущими версиями,
  // но не трогаем действительную учётную запись с паролем.
  if (s.account.server === '10.10.100.2' && s.account.domain === 'uuppo.ru' && s.account.user === '270' && !s.account.password && !s.account.pwEnc) {
    s.account.server = ''; s.account.domain = ''; s.account.user = '';
  }
  if (s.account.pwEnc) {   // пароль хранится зашифрованным средствами Windows (DPAPI)
    try { s.account.password = safeStorage.decryptString(Buffer.from(s.account.pwEnc, 'base64')); } catch (e) { s.account.password = ''; }
    delete s.account.pwEnc;
  }
  if (s.smg.smgPwEnc) { try { s.smg.password = safeStorage.decryptString(Buffer.from(s.smg.smgPwEnc, 'base64')); } catch (e) { s.smg.password = ''; } delete s.smg.smgPwEnc; }
  return s;
}
function save(s) {
  const out = JSON.parse(JSON.stringify(s));
  if (out.account.password && safeStorage.isEncryptionAvailable()) {
    out.account.pwEnc = safeStorage.encryptString(out.account.password).toString('base64'); delete out.account.password;
  }
  if (out.smg && out.smg.password && safeStorage.isEncryptionAvailable()) { out.smg.smgPwEnc = safeStorage.encryptString(out.smg.password).toString('base64'); delete out.smg.password; }
  fs.writeFileSync(file(), JSON.stringify(out, null, 2));
}
module.exports = { load, save };
