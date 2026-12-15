import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { streamTextResponse, streamAudioResponse, listModels } from './services/aiService';
import { resolveProvider, PROVIDER_LIST, PROVIDERS, pickModel } from './services/providers';
import { pickRecorderMimeType } from './services/audioUtils';
import { summariseQuota, compactNumber, makeUsageTotal, fetchOpenRouterCredits } from './services/quota';
import { buildSystemPrompt } from './services/aiService';
import { estimateRequestTokens, trimTurns } from './services/tokens';
import { shouldFailOver, nextProvider, configuredProviders } from './services/failover';
import { SERVER_MODE } from './services/serverAi';

const HISTORY_KEY = 'interview_history';
const HISTORY_LIMIT = 100;
const MIN_AUDIO_BYTES = 1000;
const MIN_CLIPBOARD_CHARS = 8;
// How many prior Q&A turns the model sees. Enough for "tell me more about
// that" to resolve, small enough that the resume still dominates the prompt.
const CONTEXT_TURNS = 3;

// Empty on purpose: app.asar is not encrypted, so anything hardcoded here is
// readable by anyone holding the .exe. Each user pastes their own key from
// https://aistudio.google.com/apikey once, and it persists in localStorage.
const DEFAULT_API_KEY = '';

// Keys that shipped as a hardcoded default in earlier builds. A stored value
// matching one of these was never typed by the user, so it is cleared rather
// than pinning this install to someone else's key.
const SUPERSEDED_API_KEYS = [];

const KEYS_STORAGE = 'interview_keys';

const loadApiKey = () => {
  const stored = localStorage.getItem('interview_apikey');
  if (!stored || SUPERSEDED_API_KEYS.includes(stored)) return DEFAULT_API_KEY;
  return stored;
};

// One key per provider, so a quota wall can be stepped over without the user
// pasting anything mid-interview.
const loadKeys = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEYS_STORAGE));
    if (saved && typeof saved === 'object') return saved;
  } catch {
    // corrupt or absent
  }
  // Migrate the single legacy key into its detected provider slot.
  const legacy = loadApiKey();
  if (!legacy) return {};
  const detected = resolveProvider(legacy, 'auto');
  return detected ? { [detected.id]: legacy } : {};
};

const loadHistory = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(HISTORY_KEY));
    if (!Array.isArray(saved)) return [];
    return saved.map((item, i) => ({ ...item, id: item.id ?? `restored-${i}` }));
  } catch {
    return [];
  }
};

// The system prompt explicitly asks for code snippets, so fenced blocks get a
// monospace block with a copy button instead of being flattened into prose.
//
// Split out and memoized because this runs on EVERY streamed token. Inline, a
// 300-token answer re-split the whole string and rebuilt every element 300
// times (O(n^2)) and re-rendered the entire 700-line tree with it.
const AnswerBody = React.memo(function AnswerBody({ text, onCopy }) {
  const segments = useMemo(() => String(text || '').split('```'), [text]);

  return segments.map((segment, index) => {
    if (index % 2 === 0) {
      const prose = segment.trim();
      return prose ? <p key={index}>{prose}</p> : null;
    }
    const code = segment.replace(/^[a-zA-Z0-9+#.-]*\n/, '').replace(/\n+$/, '');
    return (
      <div key={index} className="code-block">
        <button className="copy-btn" onClick={() => onCopy(code)}>Copy</button>
        <pre><code>{code}</code></pre>
      </div>
    );
  });
});

function App() {
  // 1. Persisted State
  const [keys, setKeys] = useState(loadKeys);
  const [showKeys, setShowKeys] = useState(false);
  // Provider the user is actively on. Failover moves this.
  const [activeProviderId, setActiveProviderId] = useState(() => localStorage.getItem('interview_active_provider') || '');
  const [resume, setResume] = useState(() => localStorage.getItem('interview_resume') || '');
  const [history, setHistory] = useState(loadHistory);
  const [fontScale, setFontScale] = useState(() => Number(localStorage.getItem('interview_fontscale')) || 1);

  // 2. UI State
  const [isCompact, setIsCompact] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [hotkeyWarning, setHotkeyWarning] = useState('');

  // 3. App State
  const [isListening, setIsListening] = useState(false);
  const [isClipboardActive, setIsClipboardActive] = useState(false);
  const [micReady, setMicReady] = useState(false);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isPartial, setIsPartial] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  // Live quota readout. Shape differs per provider -- see services/quota.js.
  const [quota, setQuota] = useState(null);
  // Set when a failure is worth retrying on a different provider.
  const [failoverTarget, setFailoverTarget] = useState(null);
  // Shown while an automatic provider switch is happening.
  const [switchNotice, setSwitchNotice] = useState('');
  const [manualInput, setManualInput] = useState('');

  const streamRef = useRef(null);
  const recorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const abortRef = useRef(null);
  const requestIdRef = useRef(0);
  const lastRequestRef = useRef(null);
  const historyIdRef = useRef(0);
  const lastErrorRef = useRef(null);
  // Keys read from callbacks that must not be rebuilt on every keystroke.
  const keysRef = useRef({});

  // Text this app itself put on the clipboard, so clipboard monitoring never
  // treats our own answers as a new interview question.
  const selfCopiedRef = useRef(new Set());

  // Rolling conversation context for follow-up questions.
  const contextRef = useRef([]);
  const [contextCount, setContextCount] = useState(0);

  // Which service this key belongs to. 'auto' detects it from the key prefix.
  // Active provider is whichever slot the user selected, falling back to the
  // first one they actually supplied a key for.
  const configured = useMemo(() => configuredProviders(keys), [keys]);
  const provider = (activeProviderId && keys[activeProviderId]?.trim() && PROVIDERS[activeProviderId])
    || configured[0]
    || null;
  const apiKey = provider ? (keys[provider.id] || '') : '';

  const setKeyFor = useCallback((id, value) => {
    setKeys((prev) => ({ ...prev, [id]: value }));
  }, []);

  // Live model list for the current provider. Model ids get retired often, so
  // the app asks the provider rather than trusting a hardcoded name.
  const [models, setModels] = useState([]);
  const [model, setModel] = useState('');
  const [modelStatus, setModelStatus] = useState('');

  useEffect(() => {
    if (!provider || !apiKey.trim()) {
      setModels([]);
      setModel('');
      setModelStatus('');
      return undefined;
    }

    const controller = new AbortController();
    // Debounced: the key field fires on every keystroke while pasting.
    const timer = setTimeout(async () => {
      setModelStatus('checking models...');
      try {
        const available = await listModels(provider, apiKey.trim(), (report) => {
          // Free quota read: the model-list response carries the same
          // x-ratelimit-* headers the chat response does.
          if (report && !controller.signal.aborted) setQuota(report);
        });
        if (controller.signal.aborted) return;

        setModels(available);
        const saved = localStorage.getItem(`interview_model_${provider.id}`);
        const chosen = saved && available.includes(saved) ? saved : pickModel(provider, available);
        setModel(chosen);
        setModelStatus(available.length ? '' : 'no models returned');
      } catch (err) {
        if (controller.signal.aborted || err.name === 'AbortError') return;
        // Listing can fail while the API still works, so fall back to the
        // provider default rather than blocking the user.
        setModels([]);
        setModel(provider.model);
        setModelStatus('could not list models');
      }
    }, 700);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [provider, apiKey]);

  useEffect(() => {
    if (provider && model) localStorage.setItem(`interview_model_${provider.id}`, model);
  }, [provider, model]);

  // OpenRouter keeps credits behind a lookup rather than response headers, so
  // it needs one cheap call when the key settles. Everyone else reports for
  // free on each answer.
  useEffect(() => {
    setQuota(null);
    if (!provider || provider.id !== 'openrouter' || !apiKey.trim()) return undefined;

    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchOpenRouterCredits(provider, apiKey.trim(), controller.signal)
        .then((credits) => { if (credits && !controller.signal.aborted) setQuota(credits); })
        .catch(() => { /* quota display is best-effort, never block the user */ });
    }, 700);

    return () => { clearTimeout(timer); controller.abort(); };
  }, [provider, apiKey]);

  // Latest settings, readable from callbacks that must not be re-created
  // whenever the user types a character.
  const settingsRef = useRef({ apiKey, resume, provider, model });
  useEffect(() => {
    settingsRef.current = { apiKey, resume, provider, model };
  }, [apiKey, resume, provider, model]);

  useEffect(() => { keysRef.current = keys; }, [keys]);

  useEffect(() => {
    try {
      localStorage.setItem(KEYS_STORAGE, JSON.stringify(keys));
    } catch (e) {
      console.error('Could not persist keys', e);
    }
  }, [keys]);

  useEffect(() => {
    if (provider) localStorage.setItem('interview_active_provider', provider.id);
  }, [provider]);

  // Persist settings
  useEffect(() => {
    localStorage.setItem('interview_resume', resume);
  }, [resume]);

  useEffect(() => {
    localStorage.setItem('interview_fontscale', String(fontScale));
  }, [fontScale]);

  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
    } catch (e) {
      console.error('Could not persist history', e);
    }
  }, [history]);

  const markSelfCopied = useCallback((text) => {
    const trimmed = (text || '').trim();
    if (!trimmed) return;
    if (selfCopiedRef.current.size > 60) selfCopiedRef.current.clear();
    selfCopiedRef.current.add(trimmed);
  }, []);

  const addToHistory = useCallback((q, a) => {
    markSelfCopied(a);
    contextRef.current = [...contextRef.current, { question: q, answer: a }].slice(-CONTEXT_TURNS);
    setContextCount(contextRef.current.length);
    const id = `h${historyIdRef.current++}`;
    setHistory((prev) => [
      { id, question: q, answer: a, time: new Date().toLocaleTimeString() },
      ...prev,
    ].slice(0, HISTORY_LIMIT));
  }, [markSelfCopied]);

  // Single entry point for every request. Cancels whatever is in flight and
  // stamps a request id, so a slow earlier reply can never overwrite a newer one.
  const runRequest = useCallback(async (kind, payload) => {
    const { apiKey: key, resume: cv, provider: active, model: activeModel } = settingsRef.current;
    if (!key.trim()) {
      setError('Please enter an API key first.');
      return;
    }
    if (!active) {
      setError('That key format is not recognised. Pick your service from the dropdown next to the key field.');
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestIdRef.current;
    const isCurrent = () => requestId === requestIdRef.current;

    lastRequestRef.current = { kind, payload };
    lastErrorRef.current = null;
    setFailoverTarget(null);
    setSwitchNotice('');
    setIsLoading(true);
    setIsStreaming(true);
    setIsPartial(false);
    setError('');
    setAnswer('');
    setQuestion(kind === 'text' ? payload : '🎙 Listening...');

    // The spinner is dismissed by the FIRST token, not by the last one, so the
    // answer starts reading as soon as the model starts talking.
    // streamedText/heardQuestion are kept locally so the catch block can
    // recover whatever arrived before a mid-stream failure.
    let streamedText = '';
    let heardQuestion = '';
    const onDelta = (text) => {
      if (!isCurrent()) return;
      if (!streamedText) setIsLoading(false);
      streamedText = text;
      setAnswer(text);
    };

    // Only the audio paths report a transcript; each provider decides when.
    const onQuestion = (heard) => {
      if (!heard) return;
      heardQuestion = heard;
      if (isCurrent()) setQuestion(heard);
    };

    // Gemini reports consumption (accumulating), the rest report remaining.
    const onQuota = (report) => {
      if (!report) return;
      setQuota((prev) => {
        // Gemini sends raw usageMetadata (no .kind) which accumulates.
        if (!report.kind) return makeUsageTotal(prev, report);
        // Never let a "nothing reported" marker clobber real numbers we
        // already have from an earlier answer.
        if (report.kind === 'unreported' && prev && prev.kind !== 'unreported') return prev;
        return report;
      });
    };

    const onTruncated = () => {
      if (isCurrent()) {
        setError('Answer was cut off at the token limit. Pick a lighter model from the dropdown, or ask a narrower question.');
      }
    };

    // Last few turns, oldest first. Capped because the resume already eats a
    // lot of prompt and stale turns start hurting more than helping.
    const history = contextRef.current.slice(-CONTEXT_TURNS);

    const options = { signal: controller.signal, onDelta, onQuestion, onTruncated, onQuota, history };

    // Try the active provider, then automatically continue on the next
    // configured one if the failure was a quota/capacity wall.
    //
    // The hard rule: only switch while NOTHING has streamed yet. Once text is
    // on screen the user may already be reading it aloud, and restarting
    // elsewhere would visibly rewind mid-sentence.
    let current = active;
    let currentKey = key;
    let currentModel = activeModel;
    const tried = [];

    for (;;) {
      try {
        if (kind === 'text') {
          const responseText = await streamTextResponse(current, currentKey, currentModel, cv, payload, options);
          if (!isCurrent()) return;
          setAnswer(responseText);
          addToHistory(payload, responseText);
        } else {
          const result = await streamAudioResponse(current, currentKey, currentModel, cv, payload, options);
          if (!isCurrent()) return;
          const heard = result.question || '🎙 Audio question';
          setQuestion(heard);
          setAnswer(result.answer);
          addToHistory(heard, result.answer);
        }

        // Succeeded, possibly on a different provider than we started on.
        if (current.id !== active.id) setActiveProviderId(current.id);
        if (isCurrent()) { setIsLoading(false); setIsStreaming(false); setSwitchNotice(''); }
        return;
      } catch (err) {
        if (err.name === 'AbortError' || !isCurrent()) {
          if (isCurrent()) { setIsLoading(false); setIsStreaming(false); }
          return;
        }
        lastErrorRef.current = err;

        tried.push(current.id);
        const candidate = streamedText
          ? null
          : (shouldFailOver(err)
            ? nextProvider(current.id, keysRef.current, { needsAudio: kind === 'audio', exclude: tried })
            : null);

        if (candidate) {
          // Keep the spinner up and say what is happening, rather than
          // showing an error the user has to act on.
          setError('');
          setIsLoading(true);
          setSwitchNotice(`${current.label} is out of quota — switching to ${candidate.label}...`);
          current = candidate;
          currentKey = keysRef.current[candidate.id] || '';
          currentModel = localStorage.getItem(`interview_model_${candidate.id}`) || candidate.model;
          continue;
        }

        // Nothing left to try, or text already on screen.
        setSwitchNotice('');
        setFailoverTarget(
          streamedText || !shouldFailOver(err)
            ? null
            : nextProvider(current.id, keysRef.current, { needsAudio: kind === 'audio', exclude: tried }),
        );
        setError(err.message);
        if (!streamedText) {
          setAnswer('');
        } else {
          setIsPartial(true);
          addToHistory(heardQuestion || (kind === 'text' ? payload : '🎙 Audio question'), streamedText);
        }
        setIsLoading(false);
        setIsStreaming(false);
        return;
      }
    }
  }, [addToHistory]);

  // Manual escape hatch. Keeps whatever already streamed -- a partial answer
  // is still readable, and the user chose to stop.
  const cancelRequest = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    requestIdRef.current++;
    setIsLoading(false);
    setIsStreaming(false);
    setAnswer((current) => {
      if (current) setIsPartial(true);
      return current;
    });
  }, []);

  // Follow-up context only helps while the interviewer stays on one thread.
  // When the topic changes, stale turns actively mislead the model.
  const resetContext = useCallback(() => {
    contextRef.current = [];
    setContextCount(0);
  }, []);

  // Retry doubles as the failover trigger: if the failure was a quota/capacity
  // wall and another key is configured, the same question is re-asked on the
  // next provider instead of hitting the same wall again.
  const retryLastRequest = useCallback(() => {
    const last = lastRequestRef.current;
    if (!last) return;

    const target = failoverTarget;
    if (target) {
      setActiveProviderId(target.id);
      setFailoverTarget(null);
      // settingsRef is refreshed by an effect, so hand the provider over
      // explicitly rather than racing that update.
      settingsRef.current = {
        ...settingsRef.current,
        provider: target,
        apiKey: keysRef.current[target.id] || '',
        model: localStorage.getItem(`interview_model_${target.id}`) || target.model,
      };
    }
    runRequest(last.kind, last.payload);
  }, [runRequest, failoverTarget]);

  const handleRecordingStopped = useCallback((audioBlob) => {
    if (!audioBlob || audioBlob.size < MIN_AUDIO_BYTES) {
      setIsLoading(false);
      setQuestion('');
      setError('That recording was too short to send. Try holding it a moment longer.');
      return;
    }
    runRequest('audio', audioBlob);
  }, [runRequest]);

  // onstop fires long after the recorder was built, so route it through a ref
  // instead of rebuilding the microphone whenever a dependency changes.
  const onStopRef = useRef(handleRecordingStopped);
  useEffect(() => { onStopRef.current = handleRecordingStopped; }, [handleRecordingStopped]);

  // Setup Microphone -- exactly once, and always released on unmount.
  useEffect(() => {
    let cancelled = false;
    let localStream = null;

    navigator.mediaDevices.getUserMedia({ audio: true })
      .then((stream) => {
        localStream = stream;
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        const mimeType = pickRecorderMimeType();
        const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);

        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) audioChunksRef.current.push(event.data);
        };

        recorder.onstop = () => {
          const audioBlob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
          audioChunksRef.current = [];
          onStopRef.current(audioBlob);
        };

        recorder.onerror = (event) => {
          console.error('MediaRecorder error', event);
          setError('Recorder error: ' + (event.error?.message || 'unknown'));
          setIsListening(false);
        };

        streamRef.current = stream;
        recorderRef.current = recorder;
        setMicReady(true);
      })
      .catch((err) => {
        console.error('Error accessing microphone:', err);
        if (!cancelled) {
          setError('Could not access the microphone. Check Windows privacy settings, then restart the app.');
        }
      });

    return () => {
      cancelled = true;
      try {
        if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
      } catch {
        // recorder already torn down
      }
      (streamRef.current || localStream)?.getTracks().forEach((t) => t.stop());
      recorderRef.current = null;
      streamRef.current = null;
      setMicReady(false);
      setIsListening(false);
    };
  }, []);

  // Live input level while recording. Without this there is no way to tell a
  // working mic from a muted one until an empty answer comes back.
  useEffect(() => {
    if (!isListening || !streamRef.current) {
      setMicLevel(0);
      return undefined;
    }

    let ctx;
    let frame;
    try {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      ctx.createMediaStreamSource(streamRef.current).connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);

      const tick = () => {
        analyser.getByteFrequencyData(bins);
        let sum = 0;
        for (let i = 0; i < bins.length; i++) sum += bins[i];
        // Scaled so normal speech lands in a visible mid-range.
        setMicLevel(Math.min(100, (sum / bins.length) * 2.5));
        frame = requestAnimationFrame(tick);
      };
      tick();
    } catch (err) {
      console.error('Level meter unavailable', err);
    }

    return () => {
      if (frame) cancelAnimationFrame(frame);
      ctx?.close().catch(() => {});
      setMicLevel(0);
    };
  }, [isListening]);

  // Recorder state is the source of truth, so a thrown start()/stop() can no
  // longer strand the button on "Stop Recording".
  const toggleListen = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder) {
      setError('Microphone is not ready yet.');
      return;
    }

    try {
      if (recorder.state === 'recording') {
        recorder.stop();
        setIsListening(false);
      } else if (recorder.state === 'inactive') {
        // Invalidate anything still in flight. Without the requestIdRef bump,
        // deltas already buffered from the PREVIOUS question still pass
        // isCurrent() and repaint the old answer over the cleared screen
        // while you are recording the new one.
        abortRef.current?.abort();
        abortRef.current = null;
        requestIdRef.current++;

        audioChunksRef.current = [];
        setQuestion('');
        setAnswer('');
        setError('');
        setIsLoading(false);
        setIsStreaming(false);
        recorder.start();
        setIsListening(true);
      }
    } catch (err) {
      console.error('Recorder toggle failed', err);
      setError('Recorder error: ' + err.message);
      setIsListening(recorder.state === 'recording');
    }
  }, []);

  // Hotkey: subscribe once, always invoke the freshest handler via a ref.
  const toggleListenRef = useRef(toggleListen);
  useEffect(() => { toggleListenRef.current = toggleListen; }, [toggleListen]);

  useEffect(() => {
    const off = window.electronAPI?.onToggleRecording?.(() => toggleListenRef.current());
    return typeof off === 'function' ? off : undefined;
  }, []);

  useEffect(() => {
    const off = window.electronAPI?.onHotkeyStatus?.((status) => {
      if (status && !status.ok) {
        setHotkeyWarning(`${status.accelerator} is already taken by another app -- use the button instead.`);
      }
    });
    return typeof off === 'function' ? off : undefined;
  }, []);

  // Clipboard monitoring. Main process does the polling and pushes only real
  // changes -- the renderer cannot read the clipboard at all under the sandbox.
  useEffect(() => {
    if (!isClipboardActive) return undefined;

    if (!window.electronAPI?.watchClipboard) {
      setError('Clipboard monitoring only works inside the Electron app. (Make sure you restarted it.)');
      setIsClipboardActive(false);
      return undefined;
    }

    const off = window.electronAPI.onClipboardChange?.((text) => {
      const trimmed = (text || '').trim();
      if (trimmed.length < MIN_CLIPBOARD_CHARS) return;
      if (selfCopiedRef.current.has(trimmed)) return; // our own answer, not a question
      runRequest('text', trimmed);
    });

    window.electronAPI.watchClipboard(true);

    return () => {
      window.electronAPI.watchClipboard(false);
      if (typeof off === 'function') off();
    };
  }, [isClipboardActive, runRequest]);

  // Pay the DNS + TLS handshake at launch instead of on the first question.
  // Saves a few hundred ms on the very first answer.
  useEffect(() => {
    fetch('https://generativelanguage.googleapis.com/', { method: 'HEAD', mode: 'no-cors' })
      .catch(() => { /* warm-up only; failure is irrelevant */ });
  }, []);

  // Cancel any in-flight request on unmount.
  useEffect(() => () => abortRef.current?.abort(), []);

  const handleManualSubmit = (e) => {
    if (e.key === 'Enter' && manualInput.trim()) {
      runRequest('text', 'USER MID-INTERVIEW INSTRUCTION/QUESTION: ' + manualInput.trim());
      setManualInput('');
    }
  };

  // Drag-to-resize. Sends incremental deltas so the window tracks the pointer
  // exactly instead of drifting away from it.
  const handleGripPointerDown = (e) => {
    if (!window.electronAPI?.resizeBy) return;
    e.preventDefault();

    const grip = e.currentTarget;
    let lastX = e.screenX;
    let lastY = e.screenY;

    const onMove = (ev) => {
      const dx = ev.screenX - lastX;
      const dy = ev.screenY - lastY;
      lastX = ev.screenX;
      lastY = ev.screenY;
      if (dx || dy) window.electronAPI.resizeBy(dx, dy);
    };

    const onUp = (ev) => {
      grip.removeEventListener('pointermove', onMove);
      grip.removeEventListener('pointerup', onUp);
      grip.removeEventListener('pointercancel', onUp);
      try { grip.releasePointerCapture(ev.pointerId); } catch { /* already released */ }
    };

    grip.setPointerCapture(e.pointerId);
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('pointerup', onUp);
    grip.addEventListener('pointercancel', onUp);
  };

  const copyText = useCallback((text) => {
    if (!text) return;
    markSelfCopied(text);
    try {
      if (window.electronAPI?.writeClipboard) {
        window.electronAPI.writeClipboard(text);
        return;
      }
    } catch (err) {
      console.error('Clipboard write failed, falling back', err);
    }
    navigator.clipboard?.writeText(text).catch(() => {});
  }, [markSelfCopied]);

  const renderAnswer = (text) => <AnswerBody text={text} onCopy={copyText} />;

  // One human-readable line, e.g. "1.2M of 6M tokens left (20%) · resets in 2m"
  const usage = useMemo(() => summariseQuota(quota), [quota]);

  // Roughly what the NEXT question will cost. The resume and recent turns are
  // re-sent every time, so this is what actually drains TPM/TPD.
  const promptCost = useMemo(() => estimateRequestTokens({
    systemPrompt: buildSystemPrompt(resume),
    question: 'a typical interview question of moderate length',
    history: trimTurns(contextRef.current),
  }), [resume, contextCount]);

  // Rebuilt only when the model list changes, not on every streamed token.
  const modelOptions = useMemo(
    () => models.map((id) => <option key={id} value={id}>{id}</option>),
    [models],
  );

  return (
    <div className="app-container" style={{ fontSize: `${fontScale}rem` }}>
      <div className="header">
        <h2>Interview Copilot</h2>
        <div className="header-actions">
           <button className="icon-btn" onClick={() => setFontScale((s) => Math.max(0.85, +(s - 0.1).toFixed(2)))}>A-</button>
           <button className="icon-btn" onClick={() => setFontScale((s) => Math.min(1.4, +(s + 0.1).toFixed(2)))}>A+</button>
           <button className="icon-btn" onClick={() => { setShowSettings(false); setShowHistory(!showHistory); }}>
              {showHistory ? '🔙' : '📜'}
           </button>
           <button className={`icon-btn ${showSettings ? 'on' : ''}`} onClick={() => { setShowHistory(false); setShowSettings(!showSettings); }}>
              ⚙
           </button>
           <button className="icon-btn" onClick={() => setIsCompact(!isCompact)}>
              {isCompact ? '⬇️' : '⬆️'}
           </button>
           <button className="close-btn" onClick={() => window.close()}>×</button>
        </div>
      </div>

      {hotkeyWarning && <div className="warning-box">⚠️ {hotkeyWarning}</div>}

      {showSettings ? (
         <div className="settings-area content-area">
           <div className="history-header">
             <h3>Keys &amp; Resume</h3>
             <button className="text-btn" onClick={() => setShowSettings(false)}>Done</button>
           </div>
              <div className="settings">
                <div className="keys-header">
                  {!SERVER_MODE && (
                    <button className="text-btn" onClick={() => setShowKeys((v) => !v)}>
                      {showKeys ? '▾' : '▸'} API keys ({configured.length}/{PROVIDER_LIST.length} set)
                    </button>
                  )}
                  {provider && (
                    <span className="provider-ok">
                      using {provider.label}
                      {provider.audio === 'none' && ' · text only'}
                      {modelStatus && ` · ${modelStatus}`}
                    </span>
                  )}
                </div>

                {!SERVER_MODE && (showKeys || configured.length === 0) && (
                  <div className="keys-panel">
                    {PROVIDER_LIST.map((p) => (
                      <div className="key-row" key={p.id}>
                        <button
                          className={`key-pick ${provider?.id === p.id ? 'active' : ''}`}
                          disabled={!keys[p.id]?.trim()}
                          onClick={() => setActiveProviderId(p.id)}                        >
                          {p.label}
                        </button>
                        <input
                          type="password"
                          value={keys[p.id] || ''}
                          onChange={(e) => setKeyFor(p.id, e.target.value)}
                          placeholder={`${p.keyUrl}${p.audio === 'none' ? '  (text only)' : ''}`}
                        />
                      </div>
                    ))}
                    <div className="keys-hint">
                      Paste every key you have. If one runs out mid-interview, Retry
                      continues on the next one. Keys never leave this computer.
                    </div>
                  </div>
                )}

                {provider && apiKey.trim() && models.length > 0 && (
                  <div className="provider-row">
                    <select
                      className="provider-select model-select"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}                    >
                      {modelOptions}
                    </select>
                    <span className="provider-ok">{models.length} models</span>
                  </div>
                )}

                {usage && (
                  <div className={`quota-row quota-${usage.severity}`}>
                    <span className="quota-icon">
                      {usage.severity === 'critical' ? '🔴' : usage.severity === 'low' ? '🟡' : '🟢'}
                    </span>
                    <span className="quota-text">{usage.headline} — {usage.sub}</span>
                  </div>
                )}

                <textarea
                   value={resume}
                   onChange={(e) => setResume(e.target.value)}
                   placeholder="Optional: Paste your resume or job description here to tailor answers to your experience."
                   rows="5"
                />
                {resume && (
                  <div className="resume-meta">
                    Resume loaded — {resume.length.toLocaleString()} chars
                    <button className="text-btn" onClick={() => setResume('')}>Clear</button>
                  </div>
                )}
              </div>
         </div>
      ) : showHistory ? (
         <div className="history-area content-area">
            <div className="history-header">
              <h3>Interview History</h3>
              {history.length > 0 && (
                <button className="text-btn" onClick={() => setHistory([])}>Clear</button>
              )}
            </div>
            {history.length === 0 && <p style={{color:'#888'}}>No questions recorded yet.</p>}
            {history.map((item) => (
               <div key={item.id} className="history-item">
                  <div className="time-badge">{item.time}</div>
                  <div className="transcript-box" style={{marginBottom:'5px'}}>
                    <h4>🗣️ Question:</h4>
                    <p>{item.question}</p>
                  </div>
                  <div className="answer-box">
                    <h4>💡 Answer:</h4>
                    {renderAnswer(item.answer)}
                  </div>
               </div>
            ))}
         </div>
      ) : (
         <>
            <div className="status-strip">
              {provider ? (
                <>
                  <div className="strip-top">
                    <span className={`dot dot-${usage?.severity || 'ok'}`} />
                    <span className="strip-model">
                      <b>{provider.label}</b>
                      <span className="strip-sep">·</span>
                      {model || provider.model}
                    </span>
                    {usage && (
                      <button
                        className="strip-usage"
                        onClick={() => setShowUsage((v) => !v)}                      >
                        {usage.headline}
                        {usage.buckets.length > 0 && <span className="strip-caret">{showUsage ? '▾' : '▸'}</span>}
                      </button>
                    )}
                  </div>

                  {usage?.percent !== null && usage?.percent !== undefined && (
                    <div className="usage-bar">
                      <span className={`usage-fill bar-${usage.severity}`} style={{ width: `${usage.percent}%` }} />
                    </div>
                  )}

                  {usage?.sub && <div className="strip-sub">{usage.sub}</div>}

                  {showUsage && usage?.buckets?.length > 0 && (
                    <div className="usage-detail">
                      {usage.buckets.map((b) => (
                        <div className="usage-row" key={`${b.unit}-${b.label}`}>
                          <span className="usage-row-label">{b.label}</span>
                          <span className="usage-row-bar">
                            <span
                              className={`usage-fill ${b.percent <= 5 ? 'bar-critical' : b.percent <= 20 ? 'bar-low' : 'bar-ok'}`}
                              style={{ width: `${b.percent}%` }}
                            />
                          </span>
                          <span className="usage-row-num">
                            {b.money
                              ? `$${b.left.toFixed(2)} / $${b.max.toFixed(2)}`
                              : `${compactNumber(b.left)} / ${compactNumber(b.max)} ${b.unit}`}
                          </span>
                        </div>
                      ))}
                      <div className="usage-row">
                        <span className="usage-row-label">per question</span>
                        <span className="usage-row-bar" />
                        <span className="usage-row-num">~{compactNumber(promptCost)} tokens</span>
                      </div>
                      <div className="usage-note">
                        These refill automatically. You do not need to do anything.
                        {resume.length > 2400 && ' Your resume is trimmed to keep each question cheap.'}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <button className="strip-cta" onClick={() => setShowSettings(true)}>
                  {SERVER_MODE ? 'AI is not enabled yet. Ask the admin.' : '⚙ Add an API key to start'}
                </button>
              )}
            </div>

            <div className="status-area">
               <button
                  className={`listen-btn ${isListening ? 'active' : ''}`}
                  onClick={toggleListen}
                  disabled={!micReady}
               >
                  {isListening ? '⏹ Stop Recording' : micReady ? '🎙 Start Recording' : '⏳ Mic starting...'}
               </button>

               <button
                  className={`clipboard-btn ${isClipboardActive ? 'active' : ''}`}
                  onClick={() => setIsClipboardActive(!isClipboardActive)}
               >
                  {isClipboardActive ? '✅ Monitoring Clipboard' : '📋 Monitor Clipboard'}
               </button>
            </div>

            {isListening && (
              <div className="level-row">
                <div className="level-track">
                  <div className="level-fill" style={{ width: `${Math.min(100, micLevel)}%` }} />
                </div>
                <span className="level-label">{micLevel > 4 ? 'hearing you' : 'silent'}</span>
              </div>
            )}

            {contextCount > 0 && (
              <div className="context-row">
                <span>🔗 Follow-up context: {contextCount} turn{contextCount > 1 ? 's' : ''}</span>
                <button className="text-btn" onClick={resetContext}>New topic</button>
              </div>
            )}

            <div className="settings" style={{marginBottom: '15px'}}>
               <input
                 type="text"
                 value={manualInput}
                 onChange={(e) => setManualInput(e.target.value)}
                 onKeyDown={handleManualSubmit}
                 placeholder="Type a manual question or correction, then press Enter..."
                 style={{ borderColor: manualInput ? '#ff9800' : 'rgba(255, 255, 255, 0.1)' }}
               />
            </div>

            <div className="content-area">
              {question && (
                  <div className="transcript-box">
                    <h4>🗣️ HR Question:</h4>
                    <p>{question}</p>
                  </div>
              )}

              {error && (
                <div className="error-box">
                  <p>⚠️ {error}</p>
                  {lastRequestRef.current && (
                    <button className="retry-btn" onClick={retryLastRequest}>
                      {failoverTarget ? `↻ Retry on ${failoverTarget.label}` : '↻ Retry'}
                    </button>
                  )}
                </div>
              )}

              <div className="answer-box">
                <h4>
                  💡 AI Suggestion:
                  {(isLoading || isStreaming) && (
                    <button className="stop-btn" onClick={cancelRequest}>
                      ⏹ Stop
                    </button>
                  )}
                </h4>
                {isLoading ? (
                   <div className="loader">
                     <span className="spinner" />
                     <span>
                       {switchNotice || <>Asking <b>{provider?.label || 'the model'}</b></>}
                       <span className="loader-dots"><i>.</i><i>.</i><i>.</i></span>
                     </span>
                   </div>
                ) : answer ? (
                   <div className={isStreaming ? 'streaming' : ''}>
                     {renderAnswer(answer)}
                     {isPartial && <div className="partial-tag">⚠ partial — connection dropped</div>}
                     {!isStreaming && (
                       <button className="text-btn" onClick={() => copyText(answer)}>Copy answer</button>
                     )}
                   </div>
                ) : (
                   <p>{error ? 'No answer -- see the error above.' : 'Ready! Record audio or copy text.'}</p>
                )}
              </div>
            </div>
         </>
      )}

      <div
        className="resize-grip"
        onPointerDown={handleGripPointerDown}      />
    </div>
  );
}

export default App;
