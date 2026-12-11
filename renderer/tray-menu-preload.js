const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('trayMenu', {
  action: value => ipcRenderer.send('tray-menu:action', value),
  onState: callback => ipcRenderer.on('tray-menu:state', (_, state) => callback(state))
});
