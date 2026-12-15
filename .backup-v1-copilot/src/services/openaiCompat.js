// Groq, OpenRouter and Cerebras all speak the OpenAI /chat/completions dialect,
// so one implementation covers all three.
import { streamSse, getWithHeaders, readErrorMessage, withDeadline } from './sse';
import { parseRateLimitHeaders } from './quota';

// GET /models -- every OpenAI-compatible provider exposes this.
// These models burn hidden "thinking" tokens before writing a visible word.
// That thinking comes out of the same budget, so a low cap truncates the
// answer mid-sentence.
const REASONING_MODELS = /gpt-oss|o[134]-|deepseek-r1|qwq|thinking|reasoning/i;

export const listModels = async (provider, apiKey, onQuota) => {
  const res = await getWithHeaders(`${provider.baseUrl}/models`, { Authorization: `Bearer ${apiKey}` });
  if (!res.ok) throw new Error(readErrorMessage(res.text, res.status, res.statusText));

  // This call already happens when a key is pasted, and it costs no token
  // quota -- so read the rate-limit headers off it rather than leaving the
  // user with a blank readout until their first question.
  onQuota?.(parseRateLimitHeaders(res.headers, provider));

  const data = JSON.parse(res.text);
  return (data.data || [])
    .map((m) => m.id)
    .filter(Boolean)
    // Only models that can actually answer a chat prompt. Speech-to-text
    // (whisper), text-to-speech (orpheus/playai), moderation (guard,
    // safeguard) and embedding models all fail if chosen here -- orpheus was
    // reaching the dropdown and would have broken every question.
    .filter((id) => !/whisper|tts|speech|orpheus|playai|guard|embed|rerank|moderat/i.test(id))
    .sort();
};

export const streamChat = async (provider, apiKey, model, messages, { signal, onDelta, onTruncated, onQuota } = {}) => {
  const chosen = model || provider.model;

  const body = {
    model: chosen,
    messages,
    stream: true,
    max_tokens: 1200,
    temperature: 0.4,
  };

  // Groq exposes a dial for this; keep the thinking short so the budget goes
  // to the actual answer rather than hidden reasoning tokens.
  if (provider.id === 'groq' && REASONING_MODELS.test(chosen)) {
    body.reasoning_effort = 'low';
  }

  let full = '';
  let streamError = null;
  let finishReason = null;

  await streamSse(
    `${provider.baseUrl}/chat/completions`,
    { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body,
    signal,
    (chunk) => {
      if (chunk.error) {
        streamError = chunk.error.message || 'The provider reported an error.';
        return;
      }
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      const delta = choice?.delta?.content;
      if (delta) {
        full += delta;
        onDelta?.(full, delta);
      }
    },
    // Quota lives in the response headers, readable only because this went
    // through the main process.
    (head) => onQuota?.(parseRateLimitHeaders(head.headers, provider)),
  );

  if (streamError) throw new Error(streamError);
  if (!full) {
    if (finishReason === 'length') {
      throw new Error('The model spent its whole token budget thinking. Pick a non-reasoning model from the dropdown.');
    }
    throw new Error('The model returned an empty response.');
  }

  // Partial answers are still useful mid-interview, so surface rather than throw.
  if (finishReason === 'length') onTruncated?.();

  return full;
};

// The interview is in English. Change this if that is ever not true.
const TRANSCRIBE_LANGUAGE = 'en';

// Seeds Whisper's decoder with the vocabulary it most often mangles.
const TRANSCRIBE_HINT = 'A technical job interview in English. Likely terms: AWS, EC2, S3, '
  + 'Elastic Block Store, EBS, Kubernetes, Docker, React, Node.js, SQL, PostgreSQL, MongoDB, '
  + 'REST API, microservices, CI/CD, Git, TypeScript, Redis, Kafka, latency, scalability.';

// Groq's free Whisper endpoint. Accepts webm directly, so no conversion needed.
export const transcribeAudio = async (provider, apiKey, audioBlob, { signal, onQuota } = {}) => {
  const form = new FormData();
  const extension = (audioBlob.type || '').includes('ogg') ? 'ogg' : 'webm';
  form.append('file', audioBlob, `recording.${extension}`);
  form.append('model', provider.transcribeModel);
  form.append('response_format', 'text');

  // Without an explicit language, Whisper auto-detects -- and on muffled audio
  // (an interviewer heard through laptop speakers) it regularly guesses Spanish
  // or Portuguese for English speech. The whole answer then comes back in that
  // language. Pinning the language removes the guess entirely.
  form.append('language', TRANSCRIBE_LANGUAGE);
  // Greedy decoding: no creative re-interpretation of unclear audio.
  form.append('temperature', '0');
  // Biases the decoder toward interview/tech vocabulary, which is exactly what
  // it mangles most ("Elastic Block Store" -> "a lasting block store").
  form.append('prompt', TRANSCRIBE_HINT);

  let response;
  try {
    response = await fetch(`${provider.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      // No Content-Type here on purpose: the browser must set the multipart
      // boundary itself.
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      // Transcription is a single upload+response; without a deadline a stalled
      // upload leaves the UI on "Thinking..." with no error forever.
      signal: withDeadline(signal, 45000),
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new Error('Network error -- check your internet connection.');
  }

  // Multipart upload stays in the renderer (FormData does not cross IPC
  // cleanly), so CORS hides the quota headers on THIS call -- harmless, since
  // the chat call that follows reports them anyway.
  onQuota?.(parseRateLimitHeaders(response.headers, provider));

  const bodyText = await response.text();
  if (!response.ok) throw new Error(readErrorMessage(bodyText, response.status, response.statusText));

  const text = bodyText.trim();
  if (!text) throw new Error('Could not hear anything in that recording.');
  return text;
};
