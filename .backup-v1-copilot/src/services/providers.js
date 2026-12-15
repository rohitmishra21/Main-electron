// Every provider here has a free tier. Keys are auto-detected by prefix, so the
// user just pastes a key and the app figures out where to send it.
//
// `kind` decides the wire format:
//   'gemini'  -> Google's own request/response shape (native audio support)
//   'openai'  -> the OpenAI-compatible /chat/completions shape, which Groq,
//                OpenRouter and Cerebras all implement
//
// Model ids drift over time. If a provider replies "model not found", change
// the `model` below -- the API's own message is surfaced verbatim in the UI.

// `prefer` is an ordered list of substrings. The app fetches the live model
// list from the provider and picks the first model matching the earliest
// entry, so a retired model id can never hard-break the app again.
export const PROVIDERS = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-flash-latest',
    prefer: ['flash-latest', '2.5-flash', '2.0-flash', 'flash'],
    // Gemini takes audio directly in the same call that produces the answer.
    audio: 'inline',
    keyUrl: 'aistudio.google.com/apikey',
    detect: (key) => /^AIza/.test(key) || /^AQ\./.test(key),
  },

  groq: {
    id: 'groq',
    label: 'Groq',
    kind: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    // Fallback only; the live /models list decides in practice.
    model: 'openai/gpt-oss-20b',
    // Ordered by what actually serves a live interview. Every chat model on
    // Groq's free plan currently shares the same ceiling (RPM 30, RPD 1K,
    // TPM 8K, TPD 200K), so the tie-break is SPEED, not quota:
    //   - plain instruct models first (no hidden thinking tokens at all)
    //   - then the smaller reasoning models, which think less
    //   - gpt-oss-120b last: same daily quota, slowest to first word
    // Checked against https://console.groq.com/docs/rate-limits
    prefer: ['8b-instant', '70b-versatile', 'gpt-oss-20b', 'qwen3', '70b', 'llama', 'gpt-oss'],
    // Groq has no multimodal chat, but it does have a very fast free Whisper
    // endpoint, so audio becomes transcribe-then-answer.
    audio: 'transcribe',
    // Groq documents these exactly, and the reset values are misleading:
    // x-ratelimit-reset-requests can read "2m59.56s" while still describing a
    // PER-DAY bucket. Never infer the window from the duration here.
    // https://console.groq.com/docs/rate-limits
    headerWindows: { tokens: 'minute', requests: 'day' },
    transcribeModel: 'whisper-large-v3-turbo',
    preferTranscribe: ['whisper-large-v3-turbo', 'whisper-large-v3', 'whisper'],
    keyUrl: 'console.groq.com/keys',
    detect: (key) => /^gsk_/.test(key),
  },

  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'meta-llama/llama-3.3-70b-instruct:free',
    // OpenRouter charges for anything without the :free suffix.
    prefer: [':free'],
    audio: 'none',
    keyUrl: 'openrouter.ai/keys',
    detect: (key) => /^sk-or-/.test(key),
  },

  cerebras: {
    id: 'cerebras',
    label: 'Cerebras',
    kind: 'openai',
    baseUrl: 'https://api.cerebras.ai/v1',
    model: 'llama-3.3-70b',
    prefer: ['70b', '8b', 'llama'],
    audio: 'none',
    keyUrl: 'cloud.cerebras.ai',
    detect: (key) => /^csk-/.test(key),
  },
};

// Picks the best available model from a live list using the provider's
// preference order. Falls back to the first item so something always works.
export const pickModel = (provider, available) => {
  const ids = (available || []).filter(Boolean);
  if (!ids.length) return provider.model;

  for (const want of provider.prefer || []) {
    const hit = ids.find((id) => id.toLowerCase().includes(want.toLowerCase()));
    if (hit) return hit;
  }
  return ids.includes(provider.model) ? provider.model : ids[0];
};

export const PROVIDER_LIST = Object.values(PROVIDERS);

// Returns the provider whose key format matches, or null when unrecognised.
export const detectProvider = (apiKey) => {
  const key = (apiKey || '').trim();
  if (!key) return null;
  return PROVIDER_LIST.find((p) => p.detect(key)) || null;
};

// `preference` is a provider id, or 'auto' to detect from the key shape.
export const resolveProvider = (apiKey, preference) => {
  if (preference && preference !== 'auto' && PROVIDERS[preference]) {
    return PROVIDERS[preference];
  }
  return detectProvider(apiKey);
};
