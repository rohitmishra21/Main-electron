// Everything the desktop app needs from the backend. The app never holds an
// AI provider key; the server does the AI calls and checks access every time.
export const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:5000').replace(/\/$/, '')
const TOKEN_KEY = 'practice_token'

export const getToken = () => localStorage.getItem(TOKEN_KEY) || ''
export const setToken = (token) => {
  if (token) localStorage.setItem(TOKEN_KEY, token)
  else localStorage.removeItem(TOKEN_KEY)
}

// Set by App: called when the server says this user may no longer use the app.
let onAuthLost = () => {}
export const setOnAuthLost = (fn) => { onAuthLost = fn }

const apiError = (message, status, code) => {
  const err = new Error(message)
  err.status = status
  err.code = code
  return err
}

const send = async (path, options = {}) => {
  try {
    return await fetch(`${API_URL}${path}`, {
      ...options,
      headers: {
        ...(options.headers || {}),
        ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
      },
    })
  } catch (err) {
    if (err.name === 'AbortError') throw err
    throw apiError('Cannot reach the server. Check your internet connection or try again later.', 0, 'OFFLINE')
  }
}

// Throws for non-2xx, and logs the user out on 401/403 (disabled / expired).
const check = async (response, path) => {
  if (response.ok) return response
  const data = await response.json().catch(() => ({}))
  if ((response.status === 401 || response.status === 403) && path !== '/api/auth/login') {
    onAuthLost(data.error || 'Please log in again.')
  }
  throw apiError(data.error || `Request failed (${response.status})`, response.status, data.code)
}

const json = async (path, options) => {
  const response = await check(await send(path, options), path)
  return response.json()
}

export const login = (email, password) => json('/api/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
})

export const me = () => json('/api/auth/me')

export const transcribe = (wavBlob, signal) => json('/api/ai/transcribe', {
  method: 'POST',
  headers: { 'Content-Type': 'audio/wav' },
  body: wavBlob,
  signal,
})

/**
 * Streams an answer. onEvent receives each NDJSON event from the server:
 * start / delta / switch / done / error. Resolves when the stream ends.
 */
export const ask = async ({ question, history, resume, signal, onEvent }) => {
  const path = '/api/ai/ask'
  const response = await check(await send(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, history, resume }),
    signal,
  }), path)

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  const flushLine = (line) => {
    if (!line.trim()) return
    try { onEvent(JSON.parse(line)) } catch { /* ignore a malformed line */ }
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let newline
    while ((newline = buffer.indexOf('\n')) !== -1) {
      flushLine(buffer.slice(0, newline))
      buffer = buffer.slice(newline + 1)
    }
  }
  buffer += decoder.decode()
  flushLine(buffer)
}
