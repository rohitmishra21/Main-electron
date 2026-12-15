const { contextBridge, ipcRenderer } = require('electron')

// NOTE: this preload runs SANDBOXED (Electron 20+ default, since webPreferences
// sets no `sandbox` key). A sandboxed preload can only require a small subset of
// Electron -- contextBridge, crashReporter, ipcRenderer, nativeImage, webFrame,
// webUtils. `clipboard` is NOT in that list, so the old
// `require('electron').clipboard.readText()` threw on every single call and
// clipboard monitoring never worked. Everything clipboard-related now goes over
// IPC to the main process, where the real module lives.

// Returns a disposer so the renderer can actually unsubscribe. Without this,
// every re-render that re-subscribed stacked another permanent listener.
const subscribe = (channel) => (callback) => {
  const handler = (_event, value) => callback(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('electronAPI', {
  // Main polls the clipboard and pushes only actual changes, so an idle
  // session costs zero IPC round-trips instead of 2.5 per second.
  watchClipboard: (enabled) => ipcRenderer.send('clipboard:watch', !!enabled),
  onClipboardChange: subscribe('clipboard-changed'),
  writeClipboard: (text) => ipcRenderer.send('clipboard:write', String(text ?? '')),

  // LLM calls go through main so response headers survive (CORS hides
  // x-ratelimit-* from the renderer). See main.js for the full reasoning.
  llmStart: (request) => ipcRenderer.send('llm:start', request),
  llmAbort: (id) => ipcRenderer.send('llm:abort', id),
  llmGet: (request) => ipcRenderer.invoke('llm:get', request),
  onLlmEvent: subscribe('llm:event'),

  resizeBy: (dx, dy) => ipcRenderer.send('resize-by', { dx, dy }),
  onToggleRecording: subscribe('toggle-recording'),
  onHotkeyStatus: subscribe('hotkey-status'),
})
