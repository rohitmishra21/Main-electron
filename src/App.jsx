import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ask, getToken, login, me, setOnAuthLost, setToken, transcribe } from './api'
import { blobToWav, pickRecorderMimeType } from './services/audioUtils'

// How often the app re-checks with the server that this user is still allowed.
const ACCESS_CHECK_MS = 30000
const CONTEXT_TURNS = 3
const HISTORY_LIMIT = 50

// ---------------------------------------------------------------------------
// Answer text with ``` code blocks rendered as monospace.
// ---------------------------------------------------------------------------
const AnswerBody = React.memo(function AnswerBody({ text }) {
  const segments = useMemo(() => String(text || '').split('```'), [text])
  return segments.map((segment, i) => {
    if (i % 2 === 0) {
      const prose = segment.trim()
      return prose ? <p key={i} className="prose">{prose}</p> : null
    }
    const code = segment.replace(/^[a-zA-Z0-9+#.-]*\n/, '').replace(/\n+$/, '')
    return <pre key={i} className="code"><code>{code}</code></pre>
  })
})

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------
function Login({ onLogin, notice }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const { token, user } = await login(email, password)
      onLogin(token, user)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <h1>Interview Practice</h1>
        <p className="muted">Log in with the account your admin created for you.</p>
        {notice && <div className="banner warn">{notice}</div>}
        <input type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        <input type="password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        {error && <div className="banner error">{error}</div>}
        <button className="btn primary" disabled={busy}>{busy ? 'Logging in…' : 'Log in'}</button>
      </form>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Practice screen
// ---------------------------------------------------------------------------
function Practice({ user, onLogout }) {
  const historyKey = `practice_history_${user.id}`
  const [view, setView] = useState('practice') // practice | history | resume
  const [status, setStatus] = useState('idle') // idle | recording | transcribing | thinking | streaming
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [typed, setTyped] = useState('')
  const [resume, setResume] = useState(() => localStorage.getItem('practice_resume') || '')
  const [history, setHistory] = useState(() => {
    try { return JSON.parse(localStorage.getItem(historyKey)) || [] } catch { return [] }
  })
  const [contextCount, setContextCount] = useState(0)

  const recorderRef = useRef(null)
  const chunksRef = useRef([])
  const abortRef = useRef(null)
  const requestIdRef = useRef(0)
  const contextRef = useRef([])

  useEffect(() => { localStorage.setItem('practice_resume', resume) }, [resume])
  useEffect(() => {
    try { localStorage.setItem(historyKey, JSON.stringify(history)) } catch { /* storage full */ }
  }, [history, historyKey])

  // Release the mic and cancel requests when leaving the screen (e.g. logout).
  const mountedRef = useRef(true)
  useEffect(() => () => {
    mountedRef.current = false
    abortRef.current?.abort()
    const rec = recorderRef.current
    if (rec && rec.state === 'recording') rec.stop()
    rec?.stream.getTracks().forEach((t) => t.stop())
  }, [])

  const busy = status === 'transcribing' || status === 'thinking' || status === 'streaming'

  const askQuestion = useCallback(async (q) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const id = ++requestIdRef.current
    const current = () => id === requestIdRef.current

    setQuestion(q)
    setAnswer('')
    setError('')
    setNote('')
    setStatus('thinking')

    let full = ''
    try {
      await ask({
        question: q,
        history: contextRef.current,
        resume,
        signal: controller.signal,
        onEvent: (ev) => {
          if (!current()) return
          if (ev.type === 'delta') {
            full += ev.text
            setAnswer(full)
            setStatus('streaming')
          } else if (ev.type === 'switch') {
            setNote(`${ev.from} is busy, using ${ev.to}…`)
          } else if (ev.type === 'done' && ev.truncated) {
            setNote('The answer was cut off at the length limit.')
          } else if (ev.type === 'error') {
            setError(ev.message)
          }
        },
      })
    } catch (err) {
      if (err.name !== 'AbortError' && current()) setError(err.message)
    }

    if (!current()) return
    setStatus('idle')
    if (full) {
      contextRef.current = [...contextRef.current, { question: q, answer: full }].slice(-CONTEXT_TURNS)
      setContextCount(contextRef.current.length)
      setHistory((h) => [{ id: Date.now(), question: q, answer: full, time: new Date().toLocaleString() }, ...h].slice(0, HISTORY_LIMIT))
    }
  }, [resume])

  const startRecording = async () => {
    setError('')
    let stream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      setError('Could not access the microphone. Check your system privacy settings.')
      return
    }
    const mimeType = pickRecorderMimeType()
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    chunksRef.current = []
    recorder.ondataavailable = (e) => { if (e.data.size) chunksRef.current.push(e.data) }
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop())
      const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
      chunksRef.current = []
      recorderRef.current = null
      if (!mountedRef.current) return // logged out mid-recording: send nothing
      setStatus('transcribing')
      try {
        const wav = await blobToWav(blob)
        const { text } = await transcribe(wav)
        await askQuestion(text)
      } catch (err) {
        setStatus('idle')
        setError(err.message)
      }
    }
    recorderRef.current = recorder
    recorder.start()
    setQuestion('')
    setAnswer('')
    setNote('')
    setStatus('recording')
  }

  const stopRecording = () => recorderRef.current?.stop()

  const stopAnswer = () => {
    abortRef.current?.abort()
    requestIdRef.current++
    setStatus('idle')
  }

  const submitTyped = (e) => {
    e.preventDefault()
    const q = typed.trim()
    if (!q || busy || status === 'recording') return
    setTyped('')
    askQuestion(q)
  }

  const newTopic = () => {
    contextRef.current = []
    setContextCount(0)
  }

  return (
    <div className="app">
      <header className="topbar">
        <strong>Interview Practice</strong>
        <nav>
          <button className={view === 'practice' ? 'tab on' : 'tab'} onClick={() => setView('practice')}>Practice</button>
          <button className={view === 'history' ? 'tab on' : 'tab'} onClick={() => setView('history')}>History</button>
          <button className={view === 'resume' ? 'tab on' : 'tab'} onClick={() => setView('resume')}>Resume</button>
        </nav>
        <button className="link" onClick={() => onLogout('')} title={user.email}>Log out</button>
      </header>

      {view === 'resume' && (
        <main className="content">
          <h2>Your resume</h2>
          <p className="muted">Optional. Used to tailor sample answers to your real experience. Stays on this computer and is sent only with your questions.</p>
          <textarea rows={16} value={resume} onChange={(e) => setResume(e.target.value)} placeholder="Paste your resume here…" />
          {resume && <button className="link" onClick={() => setResume('')}>Clear resume</button>}
        </main>
      )}

      {view === 'history' && (
        <main className="content">
          <div className="row">
            <h2>History</h2>
            {history.length > 0 && <button className="link" onClick={() => setHistory([])}>Clear</button>}
          </div>
          {history.length === 0 && <p className="muted">No practice questions yet.</p>}
          {history.map((item) => (
            <div className="card" key={item.id}>
              <div className="muted small">{item.time}</div>
              <div className="q">{item.question}</div>
              <AnswerBody text={item.answer} />
            </div>
          ))}
        </main>
      )}

      {view === 'practice' && (
        <main className="content">
          <div className="controls">
            {status === 'recording' ? (
              <button className="btn record on" onClick={stopRecording}>⏹ Stop &amp; get answer</button>
            ) : (
              <button className="btn record" onClick={startRecording} disabled={busy}>🎙 Speak a question</button>
            )}
          </div>

          <form className="typed" onSubmit={submitTyped}>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder="…or type a practice question and press Enter"
              disabled={status === 'recording'}
            />
          </form>

          {contextCount > 0 && (
            <div className="row small muted">
              <span>Follow-ups remember the last {contextCount} question{contextCount > 1 ? 's' : ''}</span>
              <button className="link" onClick={newTopic}>New topic</button>
            </div>
          )}

          {question && <div className="card"><div className="label">Question</div><div className="q">{question}</div></div>}

          {error && <div className="banner error">{error}</div>}
          {note && <div className="banner warn">{note}</div>}

          <div className="card answer">
            <div className="row">
              <div className="label">Sample answer &amp; tips</div>
              {(status === 'thinking' || status === 'streaming') && <button className="link" onClick={stopAnswer}>Stop</button>}
            </div>
            {status === 'recording' && <p className="muted">Listening… press Stop when you finish the question.</p>}
            {status === 'transcribing' && <p className="muted">Converting your speech to text…</p>}
            {status === 'thinking' && <p className="muted">Thinking…</p>}
            {answer ? <AnswerBody text={answer} /> : status === 'idle' && !error && (
              <p className="muted">Speak or type an interview question to see a sample answer and tips.</p>
            )}
          </div>
        </main>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Root: login state + periodic access check
// ---------------------------------------------------------------------------
export default function App() {
  const [user, setUser] = useState(null)
  const [checking, setChecking] = useState(!!getToken())
  const [notice, setNotice] = useState('')

  const logout = useCallback((message) => {
    setToken('')
    setUser(null)
    setNotice(message || '')
  }, [])

  useEffect(() => { setOnAuthLost(logout) }, [logout])

  // Resume a saved session at startup.
  useEffect(() => {
    if (!getToken()) return
    me()
      .then(({ user: u }) => setUser(u))
      .catch((err) => { if (err.code === 'OFFLINE') setNotice(err.message); else logout(err.message) })
      .finally(() => setChecking(false))
  }, [logout])

  // While logged in, re-check access so an admin "disable" takes effect even
  // if the user is not asking anything. 401/403 logs out via setOnAuthLost.
  useEffect(() => {
    if (!user) return undefined
    const timer = setInterval(() => { me().catch(() => {}) }, ACCESS_CHECK_MS)
    return () => clearInterval(timer)
  }, [user])

  if (checking) return <div className="login-wrap muted">Loading…</div>
  if (!user) {
    return <Login notice={notice} onLogin={(token, u) => { setToken(token); setUser(u); setNotice('') }} />
  }
  return <Practice key={user.id} user={user} onLogout={logout} />
}
