const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('transnote', {
  invoke: (channel, data) => {
    if (!['close', 'state', 'choose-directory', 'python', 'start', 'pcm', 'stop', 'pause', 'edit', 'folder', 'retry', 'delete'].includes(channel)) throw new Error('Unknown command');
    return ipcRenderer.invoke(channel, data);
  },
  onClose: callback => ipcRenderer.on('prepare-close', callback),
  onState: callback => ipcRenderer.on('state', (_, state) => callback(state))
});
