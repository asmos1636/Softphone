const { app, safeStorage } = require('electron');
const fs = require('fs'), path = require('path');
const file = () => path.join(app.getPath('userData'), 'settings.json');
const defaults = {
  account: { server: '10.10.100.2', domain: 'uuppo.ru', user: '270', password: '', expires: 300, keepalive: 15 },
  audio: { mic: '', out: '', ring: '', ringtone: 0, customRingtone: '', customRingtoneName: '', ringVol: 70, noise: true, echo: true, agc: false },
  general: { theme: 'auto', startWithWindows: true, minimizeToTray: true, alwaysOnTop: true },
  recording: { enabled: false, directory: '' },
};
function load() {
  let j = {};
  try { j = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch (e) {}
  const s = { account: { ...defaults.account, ...(j.account || {}) }, audio: { ...defaults.audio, ...(j.audio || {}) }, general: { ...defaults.general, ...(j.general || {}) }, recording: { ...defaults.recording, ...(j.recording || {}) } };
  if (s.account.pwEnc) {   // пароль хранится зашифрованным средствами Windows (DPAPI)
    try { s.account.password = safeStorage.decryptString(Buffer.from(s.account.pwEnc, 'base64')); } catch (e) { s.account.password = ''; }
    delete s.account.pwEnc;
  }
  return s;
}
function save(s) {
  const out = JSON.parse(JSON.stringify(s));
  if (out.account.password && safeStorage.isEncryptionAvailable()) {
    out.account.pwEnc = safeStorage.encryptString(out.account.password).toString('base64'); delete out.account.password;
  }
  fs.writeFileSync(file(), JSON.stringify(out, null, 2));
}
module.exports = { load, save };
