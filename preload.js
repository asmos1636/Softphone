const { contextBridge, ipcRenderer } = require('electron');
const on = (ch, cb) => ipcRenderer.on(ch, (_, d) => cb(d));
contextBridge.exposeInMainWorld('phone', {
  minimize: () => ipcRenderer.send('win:minimize'),
  hide: () => ipcRenderer.send('win:hide'),
  state: s => ipcRenderer.send('state', s),
  call: n => ipcRenderer.send('call:start', n),
  answer: () => ipcRenderer.send('call:answer'),
  decline: () => ipcRenderer.send('call:decline'),
  hangup: () => ipcRenderer.send('call:hangup'),
  toggleHold: () => ipcRenderer.send('call:hold'),
  transfer: n => ipcRenderer.send('call:transfer', n),
  rtpSend: u8 => ipcRenderer.send('rtp:send', u8),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: p => ipcRenderer.invoke('settings:set', p),
  chooseRingtone: () => ipcRenderer.invoke('ringtone:choose'),
  onRtp: cb => on('rtp', cb),
  onCallState: cb => on('call:state', cb),
  onReg: cb => on('reg', cb),
  onIncoming: cb => on('incoming', cb),
  onSetDnd: cb => on('set-dnd', cb),
  onSetMute: cb => on('set-mute', cb),
});
