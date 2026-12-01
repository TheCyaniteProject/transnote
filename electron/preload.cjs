const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('transnote', {
  invoke: (channel, data) => {
    if (!['close', 'state', 'choose-directory', 'python', 'device', 'import-audio', 'refresh-models', 'install-model', 'uninstall-model', 'output-settings', 'transcription-settings', 'regeneration-model', 'audio-device', 'start', 'pcm', 'stop', 'pause', 'edit', 'move-clip', 'rename-folder', 'folder', 'retry', 'delete'].includes(channel)) throw new Error('Unknown command');
    return ipcRenderer.invoke(channel, data);
  },
  onClose: callback => ipcRenderer.on('prepare-close', callback),
  onState: callback => ipcRenderer.on('state', (_, state) => callback(state))
});
