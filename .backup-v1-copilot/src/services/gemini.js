// Google's native Generative Language format. Kept separate from the
// OpenAI-compatible providers because the request/response shape differs and
// only Gemini accepts audio in the same call that produces the answer.
import { blobToWav, blobToBase64 } from './audioUtils';
import { streamSse, getWithHeaders, readErrorMessage } from './sse';
import { makeUsageTotal } from './quota';
import { trimTurns } from './tokens';

const AUDIO_FORMAT_KEY = 'interview_audio_format';

const GENERATION_CONFIG = {
  maxOutputTokens: 1200,
  temperature: 0.4,
  // Biggest latency win on Flash models. If the API rejects it, remove this.
  thinkingConfig: { thinkingBudget: 0 },
};

const streamGemini = async (provider, apiKey, model, body, { signal, onDelta, onTruncated, onQuota } = {}) => {
  let full = '';
  let blockReason = null;
  let finishReason = null;
  let streamError = null;
  let usage = null;

  await streamSse(
    `${provider.baseUrl}/models/${model || provider.model}:streamGenerateContent?alt=sse`,
    { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body,
    signal,
    (chunk) => {
      if (chunk.error) {
        streamError = chunk.error.message;
        return;
      }
      blockReason = chunk.promptFeedback?.blockReason || blockReason;
      // Google exposes no "remaining quota" API, so the best we can do is
      // report what this session has actually consumed.
      if (chunk.usageMetadata) usage = chunk.usageMetadata;

      const candidate = chunk.candidates?.[0];
      finishReason = candidate?.finishReason || finishReason;

      const text = candidate?.content?.parts?.map((p) => p.text).filter(Boolean).join('') || '';
      if (text) {
        full += text;
        onDelta?.(full, text);
      }
    },
  );

  if (usage) onQuota?.(usage);
  if (streamError) throw new Error(streamError);

  if (!full) {
    if (blockReason) throw new Error(`Request blocked by safety filters (${blockReason}).`);
    if (finishReason === 'MAX_TOKENS') throw new Error('Hit the token limit before producing any text.');
    if (finishReason && finishReason !== 'STOP') throw new Error(`Model stopped early (${finishReason}).`);
    throw new Error('The model returned an empty response.');
  }

  // A partial answer still helps mid-interview, so surface rather than throw.
  if (finishReason === 'MAX_TOKENS') onTruncated?.();

  return full;
};

// Google's model list endpoint. Only models that can actually answer prompts.
export const listModels = async (provider, apiKey, _onQuota) => {
  const res = await getWithHeaders(`${provider.baseUrl}/models`, { 'x-goog-api-key': apiKey });
  if (!res.ok) throw new Error(readErrorMessage(res.text, res.status, res.statusText));

  const data = JSON.parse(res.text);
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter((id) => id && !/embedding|aqa|imagen/i.test(id))
    .sort();
};

export const streamGeminiText = (provider, apiKey, model, systemPrompt, question, options = {}) => streamGemini(
  provider,
  apiKey,
  model,
  {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    generationConfig: GENERATION_CONFIG,
    // Prior turns replayed as real user/model turns so follow-ups resolve.
    contents: [
      ...(options.history || []).flatMap((turn) => [
        { role: 'user', parts: [{ text: turn.question }] },
        { role: 'model', parts: [{ text: turn.answer }] },
      ]),
      { role: 'user', parts: [{ text: 'The interviewer asked this question: ' + question }] },
    ],
  },
  options,
);

// Answer first, transcript last: asking for JSON {question, answer} forced the
// model to emit the whole transcription before starting the answer.
const AUDIO_INSTRUCTION = `Listen to the attached audio of the interviewer speaking ENGLISH.
The audio may be muffled because it was picked up through laptop speakers. Transcribe it as
English and answer in English. If a phrase sounds like another language, that is a
mis-hearing of English, not the interviewer switching language.
Reply in EXACTLY this format, with no extra text:
ANSWER: <the exact words the candidate should say out loud>
HEARD: <a short transcription of what the interviewer asked>

Write the complete ANSWER line first, then the HEARD line last.`;

// A sentinel arrives token by token, so its partial prefix would otherwise
// flash on screen and then visibly shrink away again.
const PARTIAL_HEARD = /\n?H(?:E(?:A(?:R(?:D)?)?)?)?:?$/;
const PARTIAL_ANSWER = /\n?A(?:N(?:S(?:W(?:E(?:R)?)?)?)?)?:?$/;

export const parseAudioStream = (raw) => {
  const text = String(raw || '');
  const answerAt = text.indexOf('ANSWER:');
  const heardAt = text.indexOf('HEARD:');

  if (answerAt === -1) {
    const head = heardAt === -1
      ? text.replace(PARTIAL_HEARD, '').replace(PARTIAL_ANSWER, '')
      : text.slice(0, heardAt);
    return { answer: head.trim(), question: '' };
  }

  const body = heardAt > answerAt
    ? text.slice(answerAt + 7, heardAt)
    : text.slice(answerAt + 7).replace(PARTIAL_HEARD, '');
  const question = heardAt === -1 ? '' : text.slice(heardAt + 6).trim();
  return { answer: body.trim(), question };
};

const looksLikeFormatRejection = (message) => /mime|unsupported|not supported|invalid argument|decode/i.test(message);

export const streamGeminiAudio = async (provider, apiKey, model, systemPrompt, audioBlob, { signal, onDelta, onQuestion, onTruncated, onQuota, history } = {}) => {
  // Opus/webm uploads ~20x smaller than WAV. It is not on Gemini's documented
  // audio list though, so a rejection transparently retries as 16 kHz WAV and
  // the working choice is remembered.
  let stored = null;
  try {
    stored = localStorage.getItem(AUDIO_FORMAT_KEY);
  } catch {
    // localStorage unavailable -- try both
  }
  const attempts = stored === 'wav' ? ['wav'] : ['raw', 'wav'];

  let lastQuestion = '';
  const handleDelta = (full) => {
    const partial = parseAudioStream(full);
    onDelta?.(partial.answer);
    if (partial.question && partial.question !== lastQuestion) {
      lastQuestion = partial.question;
      onQuestion?.(partial.question);
    }
  };

  let lastError;
  for (const format of attempts) {
    const upload = format === 'wav' ? await blobToWav(audioBlob) : audioBlob;
    const mimeType = (upload.type || 'audio/webm').split(';')[0];
    const base64Audio = await blobToBase64(upload);

    try {
      const full = await streamGemini(provider, apiKey, model, {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        generationConfig: GENERATION_CONFIG,
        contents: [
          ...trimTurns(history).flatMap((turn) => [
            { role: 'user', parts: [{ text: turn.question }] },
            { role: 'model', parts: [{ text: turn.answer }] },
          ]),
          {
            role: 'user',
            parts: [
              { text: AUDIO_INSTRUCTION },
              { inlineData: { mimeType, data: base64Audio } },
            ],
          },
        ],
      }, { signal, onDelta: handleDelta, onTruncated, onQuota });

      try { localStorage.setItem(AUDIO_FORMAT_KEY, format); } catch { /* ignore */ }

      const parsed = parseAudioStream(full);
      return { question: parsed.question, answer: parsed.answer };
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      if (format === 'raw' && attempts.length > 1 && looksLikeFormatRejection(err.message)) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('Could not send the recording.');
};
