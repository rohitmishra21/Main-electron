// Where the HTTP actually happens.
//
// In Electron we route through the main process, because a renderer fetch is
// CORS-restricted and can only read 7 safelisted response headers. Groq and
// Cerebras report quota in x-ratelimit-* and do not send
// Access-Control-Expose-Headers, so from the renderer those always read null --
// the quota display is impossible there. Node in main has no such limit.
//
// Outside Electron (plain `vite` in a browser, used for layout work) we fall
// back to ordinary fetch, which works for everything except the quota numbers.

export const hasNativeTransport = () => typeof window !== 'undefined'
  && !!window.electronAPI?.llmStart
  && !!window.electronAPI?.onLlmEvent;

let nextId = 1;

/**
 * POST that streams. Resolves once the body is finished.
 *
 * onHead({ ok, status, statusText, headers })  -- headers is a plain object
 * onText(textChunk)                            -- raw body text, SSE framing intact
 */
export const streamPost = ({ url, headers, body, signal, onHead, onText }) => {
  if (!hasNativeTransport()) return browserStreamPost({ url, headers, body, signal, onHead, onText });

  return new Promise((resolve, reject) => {
    const id = `req-${nextId++}`;
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      off?.();
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };

    const onAbort = () => {
      window.electronAPI.llmAbort(id);
      const err = new Error('Aborted');
      err.name = 'AbortError';
      finish(reject, err);
    };

    const off = window.electronAPI.onLlmEvent((event) => {
      if (!event || event.id !== id) return;

      if (event.type === 'head') {
        onHead?.({
          ok: event.ok,
          status: event.status,
          statusText: event.statusText,
          headers: event.headers || {},
        });
      } else if (event.type === 'chunk') {
        onText?.(event.text || '');
      } else if (event.type === 'end') {
        if (event.text) onText?.(event.text);
        finish(resolve, undefined);
      } else if (event.type === 'aborted') {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        finish(reject, err);
      } else if (event.type === 'error') {
        finish(reject, new Error(event.message || 'Network error'));
      }
    });

    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort);
    }

    window.electronAPI.llmStart({ id, url, headers, body, stream: true });
  });
};

/** GET that returns body text plus all headers. */
export const getJson = async ({ url, headers, signal }) => {
  if (hasNativeTransport()) {
    const result = await window.electronAPI.llmGet({ url, headers });
    return {
      ok: result.ok,
      status: result.status,
      statusText: result.statusText || '',
      text: result.text,
      headers: result.headers || {},
    };
  }

  const response = await fetch(url, { headers, signal });
  const headerMap = {};
  response.headers.forEach((value, key) => { headerMap[key.toLowerCase()] = value; });
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    text: await response.text(),
    headers: headerMap,
  };
};

// ---- browser fallback (no quota headers available, by design of CORS) ----

const browserStreamPost = async ({ url, headers, body, signal, onHead, onText }) => {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal,
  });

  const headerMap = {};
  response.headers.forEach((value, key) => { headerMap[key.toLowerCase()] = value; });
  onHead?.({ ok: response.ok, status: response.status, statusText: response.statusText, headers: headerMap });

  if (!response.ok || !response.body) {
    onText?.(await response.text());
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onText?.(decoder.decode(value, { stream: true }));
  }
};
