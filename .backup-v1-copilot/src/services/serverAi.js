// AI answers and voice-to-text go through the interview-practice server. The
// server holds the provider keys and the admin picks the models, so nothing
// here sends a key anywhere.
import { API_URL, loadSession } from './auth';

// Stored where a provider key used to be. It is never sent to a provider; it
// only tells the copilot UI which providers the server has enabled.
export const SERVER_KEY = 'server-managed';

// Every AI call goes through the server, so the copilot never needs a key.
export const SERVER_MODE = true;

const currentToken = () => loadSession()?.token || '';

const authHeaders = (token, extra = {}) => ({ Authorization: `Bearer ${token}`, ...extra });

async function serverError(response) {
  const data = await response.json().catch(() => ({}));
  const err = new Error(data.error || `Server error (${response.status}).`);
  err.status = response.status;
  return err;
}

// Providers the admin has enabled, with the model each one uses.
export async function fetchServerProviders(token = currentToken()) {
  const response = await fetch(`${API_URL}/api/ai/providers`, { headers: authHeaders(token) });
  if (!response.ok) throw await serverError(response);
  const data = await response.json();
  return data.providers || [];
}

// Streams an answer from /api/ai/ask (NDJSON). Reports the text so far, the
// same way the copilot's direct provider calls did, and returns the full text.
export async function askServer({ providerId, question, history, resume, signal, onDelta, onTruncated, onQuota }) {
  const response = await fetch(`${API_URL}/api/ai/ask`, {
    method: 'POST',
    headers: authHeaders(currentToken(), { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ mode: 'copilot', providerId, question, history, resume }),
    signal,
  });
  if (!response.ok) throw await serverError(response);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  let truncated = false;

  const handleLine = (line) => {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.type === 'delta') {
      full += event.text;
      onDelta?.(full, event.text);
    } else if (event.type === 'quota') {
      onQuota?.(event.report);
    } else if (event.type === 'done') {
      truncated = !!event.truncated;
    } else if (event.type === 'error') {
      throw new Error(event.message || 'The AI request failed.');
    }
    // 'start' and 'switch' need no UI here; the server handles fallback itself.
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      handleLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }
  handleLine(buffer);

  if (truncated) onTruncated?.();
  return full;
}

// Speech to text on the server. Returns the transcript.
export async function transcribeServer(blob, signal) {
  const response = await fetch(`${API_URL}/api/ai/transcribe`, {
    method: 'POST',
    headers: authHeaders(currentToken(), { 'Content-Type': blob.type || 'audio/webm' }),
    body: blob,
    signal,
  });
  if (!response.ok) throw await serverError(response);
  const data = await response.json();
  return data.text || '';
}
