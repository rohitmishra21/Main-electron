// SSE framing, shared by Gemini and the OpenAI-compatible providers -- both
// use `data: {...}` lines, only the JSON inside differs.
//
// The actual HTTP is delegated to transport.js, which routes through the
// Electron main process so response headers (quota!) are readable.

import { streamPost, getJson } from './transport';

// A hung connection sends no bytes and never errors, so without these the UI
// sits on "Thinking..." forever with no way out.
const CONNECT_TIMEOUT_MS = 20000; // first byte must arrive within this
const STALL_TIMEOUT_MS = 25000;   // max silence BETWEEN streamed chunks

export const readErrorMessage = (bodyText, status, statusText) => {
  try {
    const parsed = JSON.parse(bodyText);
    // Google nests under .error, OpenAI-compatible APIs sometimes use .message
    const message = parsed.error?.message || parsed.message || parsed.error;
    if (typeof message === 'string' && message) return message;
  } catch {
    // non-JSON (HTML error page, gateway timeout) -- fall through
  }
  return `HTTP ${status} ${statusText || ''}`.trim();
};

// Combines the caller's abort signal with a hard deadline, for the one-shot
// (non-streaming) calls.
export const withDeadline = (signal, ms) => {
  if (typeof AbortSignal?.timeout !== 'function') return signal;
  const deadline = AbortSignal.timeout(ms);
  if (!signal) return deadline;
  if (typeof AbortSignal?.any !== 'function') return signal;
  return AbortSignal.any([signal, deadline]);
};

export const getWithHeaders = (url, headers, signal) => getJson({ url, headers, signal });

/**
 * POST + parse an SSE stream.
 *
 * onEvent(json)   -- one parsed `data:` payload
 * onHead(head)    -- { ok, status, statusText, headers } as soon as they arrive
 *
 * Throws with a human-readable message on HTTP errors, timeouts and stalls.
 */
export const streamSse = async (url, headers, body, signal, onEvent, onHead) => {
  let buffer = '';
  let finished = false;
  let head = null;
  let errorBody = '';

  // Watchdogs. The connect timer covers "headers never arrive"; after the
  // first byte the stall timer covers "stream goes silent mid-answer".
  let timer = null;
  let timedOutMessage = null;
  const controller = new AbortController();

  const forwardAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', forwardAbort);
  }

  const arm = (ms, message) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOutMessage = message;
      controller.abort();
    }, ms);
  };
  const disarm = () => { if (timer) { clearTimeout(timer); timer = null; } };

  arm(CONNECT_TIMEOUT_MS, `No response in ${CONNECT_TIMEOUT_MS / 1000}s. The service may be down or overloaded -- hit Retry, or pick another model.`);

  const handleText = (text) => {
    // Any byte means the connection is alive; restart the silence watchdog.
    arm(STALL_TIMEOUT_MS, `The answer stopped arriving for ${STALL_TIMEOUT_MS / 1000}s. Anything above is partial -- hit Retry.`);

    if (head && !head.ok) { errorBody += text; return; }

    buffer += text;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith('data:')) continue;

      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') { finished = true; return; }

      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        continue; // partial frame; the next chunk completes it
      }
      onEvent(json);
    }
  };

  try {
    await streamPost({
      url,
      headers,
      body,
      signal: controller.signal,
      onHead: (value) => {
        head = value;
        onHead?.(value);
      },
      onText: (text) => { if (!finished) handleText(text); },
    });
  } catch (err) {
    if (timedOutMessage) throw new Error(timedOutMessage);
    if (err.name === 'AbortError') throw err;
    // `head` means the response headers already arrived, so this failed while
    // the body was streaming -- i.e. the connection died mid-answer, not at
    // connect time. Say so, and make clear the text on screen is still usable.
    if (head) throw new Error('Connection dropped mid-answer -- the text above is partial.');
    throw new Error(err.message || 'Network error -- check your internet connection.');
  } finally {
    disarm();
    signal?.removeEventListener('abort', forwardAbort);
  }

  if (head && !head.ok) {
    throw new Error(readErrorMessage(errorBody, head.status, head.statusText));
  }
};
