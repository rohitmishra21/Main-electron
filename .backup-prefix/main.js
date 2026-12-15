const { app, BrowserWindow, session, globalShortcut } = require('electron')
const path = require('node:path')

function createWindow () {
  const win = new BrowserWindow({
    width: 450,
    height: 700,
    alwaysOnTop: true,
    frame: false,
    transparent: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    }
  })

  // Prevent screen capture/sharing (e.g., in Zoom/Meet)
  win.setContentProtection(true)

  // In development, load the Vite dev server
  // In production (when built into an .exe), load the built static files
  if (!app.isPackaged) {
    win.loadURL('http://localhost:5173')
  } else {
    win.loadFile(path.join(__dirname, 'dist', 'index.html'))
  }

  // Register Global Hotkey
  globalShortcut.register('CommandOrControl+Shift+Space', () => {
    win.webContents.send('toggle-recording')
  })
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    if (permission === 'media') {
      callback(true)
    } else {
      callback(false)
    }
  })

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
