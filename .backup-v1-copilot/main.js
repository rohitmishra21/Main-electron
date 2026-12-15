const { app, BrowserWindow, session, globalShortcut, screen, ipcMain, clipboard } = require('electron')
const path = require('node:path')
const fs = require('node:fs')

const HOTKEY = 'CommandOrControl+Shift+Space'
const HIDE_HOTKEY = 'CommandOrControl+Shift+H'

// 5173 is the Vite default and collides with other projects, so this app uses
// its own port. Override with VITE_DEV_PORT if 5199 is ever taken too.
const DEV_PORT = process.env.VITE_DEV_PORT || '5199'

const MIN_WIDTH = 320
const MIN_HEIGHT = 300

let mainWindow = null
let rendererReady = false
let pendingToggle = false
let hotkeyStatus = null

const boundsFile = () => path.join(app.getPath('userData'), 'window-bounds.json')

// Restore the last position, but only if it still lands on a connected display.
// Otherwise unplugging a monitor leaves the window stranded off-screen.
function loadBounds () {
  try {
    const saved = JSON.parse(fs.readFileSync(boundsFile(), 'utf8'))
    const onScreen = screen.getAllDisplays().some(({ workArea: a }) =>
      saved.x < a.x + a.width && saved.x + saved.width > a.x &&
      saved.y < a.y + a.height && saved.y + saved.height > a.y
    )
    if (onScreen) return saved
  } catch {
    // first run, or the file was corrupted — fall through to defaults
  }
  return null
}

function saveBounds (win) {
  try {
    fs.writeFileSync(boundsFile(), JSON.stringify(win.getBounds()))
  } catch (err) {
    console.error('Could not persist window bounds:', err.message)
  }
}

// The hotkey can fire before the renderer has attached its IPC listener
// (or while it is reloading), so queue one press instead of dropping it.
function sendToggle () {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (rendererReady) mainWindow.webContents.send('toggle-recording')
  else pendingToggle = true
}

function createWindow () {
  const win = new BrowserWindow({
    ...(loadBounds() || { width: 450, height: 700 }),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    alwaysOnTop: true,
    frame: false,
    transparent: true,
    resizable: true,
    skipTaskbar: true, // no taskbar button; Ctrl+Shift+H still shows/hides the window
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    }
  })

  mainWindow = win
  rendererReady = false

  // 'screen-saver' outranks fullscreen windows; plain alwaysOnTop does not.
  win.setAlwaysOnTop(true, 'screen-saver')

  // Prevent screen capture/sharing (e.g., in Zoom/Meet)
  win.setContentProtection(true)

  win.webContents.on('did-finish-load', () => {
    rendererReady = true
    if (hotkeyStatus) win.webContents.send('hotkey-status', hotkeyStatus)
    if (pendingToggle) {
      pendingToggle = false
      win.webContents.send('toggle-recording')
    }
  })

  win.on('close', () => saveBounds(win))
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
      rendererReady = false
    }
  })

  // In development, load the Vite dev server
  // In production (when built into an .exe), load the built static files
  if (!app.isPackaged) {
    win.loadURL(`http://localhost:${DEV_PORT}`)
  } else {
    win.loadFile(path.join(__dirname, 'dist', 'index.html'))
  }
}

// A frameless transparent window has no OS resize border, so the in-app grip
// drives the size from here. Deltas are incremental, so the window tracks the
// pointer without drifting.
// Clipboard lives here because a sandboxed preload cannot require it. Polling
// in main is also far cheaper: the renderer used to pay an IPC round-trip
// 2.5x/second forever, whereas this sends a message only on an actual change.
const CLIPBOARD_POLL_MS = 400
let clipboardTimer = null
let lastClipboardText = ''

const stopClipboardWatch = () => {
  if (clipboardTimer) {
    clearInterval(clipboardTimer)
    clipboardTimer = null
  }
}

ipcMain.on('clipboard:watch', (event, enabled) => {
  stopClipboardWatch()
  if (!enabled) return

  const sender = event.sender
  lastClipboardText = clipboard.readText() || ''

  clipboardTimer = setInterval(() => {
    if (sender.isDestroyed()) return stopClipboardWatch()
    const text = clipboard.readText() || ''
    if (!text || text === lastClipboardText) return
    lastClipboardText = text
    sender.send('clipboard-changed', text)
  }, CLIPBOARD_POLL_MS)
})

ipcMain.on('clipboard:write', (_event, text) => {
  if (typeof text !== 'string' || !text) return
  // Record it as already-seen so copying our own answer cannot bounce back in
  // as a brand new "question".
  lastClipboardText = text
  clipboard.writeText(text)
})

app.on('will-quit', stopClipboardWatch)

// ---------------------------------------------------------------------------
// LLM transport.
//
// These requests run HERE, not in the renderer, for one concrete reason: a
// renderer fetch is subject to CORS, which hides every response header that is
// not CORS-safelisted. Groq/Cerebras send quota in x-ratelimit-* headers and do
// NOT send Access-Control-Expose-Headers, so from the renderer those headers
// read back as null and the quota display can never work. Node has no such
// restriction, so main reads the real headers and streams the body back.
// ---------------------------------------------------------------------------

const activeRequests = new Map()

const sendEvent = (sender, payload) => {
  if (!sender.isDestroyed()) sender.send('llm:event', payload)
}

ipcMain.on('llm:abort', (_event, id) => {
  const controller = activeRequests.get(id)
  if (controller) {
    controller.abort()
    activeRequests.delete(id)
  }
})

ipcMain.on('llm:start', async (event, request) => {
  const { id, url, headers, body, stream } = request || {}
  if (!id || typeof url !== 'string') return

  // Only ever talk to the known provider APIs, so a compromised renderer
  // cannot turn this into a general-purpose proxy.
  const allowed = [
    'https://generativelanguage.googleapis.com/',
    'https://api.groq.com/',
    'https://openrouter.ai/',
    'https://api.cerebras.ai/',
  ]
  if (!allowed.some((prefix) => url.startsWith(prefix))) {
    return sendEvent(event.sender, { id, type: 'error', message: 'Blocked: unknown API host.' })
  }

  const controller = new AbortController()
  activeRequests.set(id, controller)
  const sender = event.sender

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: headers || {},
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: controller.signal,
    })

    // Every header, including the quota ones CORS would have hidden.
    const headerMap = {}
    response.headers.forEach((value, key) => { headerMap[key.toLowerCase()] = value })

    sendEvent(sender, { id, type: 'head', status: response.status, statusText: response.statusText, ok: response.ok, headers: headerMap })

    if (!response.ok || !stream) {
      const text = await response.text()
      sendEvent(sender, { id, type: 'end', text })
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      sendEvent(sender, { id, type: 'chunk', text: decoder.decode(value, { stream: true }) })
    }
    sendEvent(sender, { id, type: 'end' })
  } catch (err) {
    if (err.name === 'AbortError') sendEvent(sender, { id, type: 'aborted' })
    else sendEvent(sender, { id, type: 'error', message: err.message || 'Network error' })
  } finally {
    activeRequests.delete(id)
  }
})

ipcMain.handle('llm:get', async (_event, { url, headers }) => {
  const allowed = ['https://generativelanguage.googleapis.com/', 'https://api.groq.com/', 'https://openrouter.ai/', 'https://api.cerebras.ai/']
  if (typeof url !== 'string' || !allowed.some((p) => url.startsWith(p))) {
    return { ok: false, status: 0, text: 'Blocked: unknown API host.', headers: {} }
  }
  try {
    const response = await fetch(url, { headers: headers || {} })
    const headerMap = {}
    response.headers.forEach((value, key) => { headerMap[key.toLowerCase()] = value })
    return { ok: response.ok, status: response.status, statusText: response.statusText, text: await response.text(), headers: headerMap }
  } catch (err) {
    return { ok: false, status: 0, text: err.message || 'Network error', headers: {} }
  }
})

ipcMain.on('resize-by', (event, delta) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return

  const dx = Number(delta?.dx) || 0
  const dy = Number(delta?.dy) || 0
  if (!dx && !dy) return

  const bounds = win.getBounds()
  win.setBounds({
    x: bounds.x,
    y: bounds.y,
    width: Math.max(MIN_WIDTH, Math.round(bounds.width + dx)),
    height: Math.max(MIN_HEIGHT, Math.round(bounds.height + dy)),
  })
})

// Without this, launching twice gives two always-on-top windows and the second
// instance's globalShortcut.register() fails silently (the first already owns
// the accelerator) — so the hotkey looks broken for no visible reason.
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
  })

  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
      callback(permission === 'media')
    })

    createWindow()

    // Registered once for the app, not once per window, so re-creating the
    // window can never leave the shortcut bound to a destroyed webContents.
    const ok = globalShortcut.register(HOTKEY, sendToggle)
    hotkeyStatus = { ok, accelerator: HOTKEY }
    if (!ok) console.error(`Failed to register ${HOTKEY} — another app already owns it.`)

    // Panic hide: one keypress makes the window vanish if a screen share
    // starts unexpectedly.
    const hideOk = globalShortcut.register(HIDE_HOTKEY, () => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      if (mainWindow.isVisible()) mainWindow.hide()
      else { mainWindow.show(); mainWindow.focus() }
    })
    if (!hideOk) console.error(`Failed to register ${HIDE_HOTKEY}.`)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
      }
    })
  })
}

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
