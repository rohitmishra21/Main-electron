const { contextBridge, clipboard, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  readClipboard: () => clipboard.readText(),
  onToggleRecording: (callback) => ipcRenderer.on('toggle-recording', (_event, value) => callback(value))
})
