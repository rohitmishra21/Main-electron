// Single entry point the UI talks to. Picks the right wire format for whichever
// provider the key belongs to, and the right model for that provider.
import { streamGeminiText, streamGeminiAudio, listModels as listGeminiModels } from './gemini';
import { streamChat, transcribeAudio, listModels as listChatModels } from './openaiCompat';
import { compressResume, trimTurns } from './tokens';
import { askServer, transcribeServer, fetchServerProviders } from './serverAi';

export const buildSystemPrompt = (resume) => {
  // Deliberately terse. This is re-sent with EVERY question and billed against
  // TPM/TPD, so wording is kept to the minimum that still pins the behaviour.
  // Every rule below was added to fix a real failure -- do not trim further
  // without checking which one you are dropping.
  let p = `Interview copilot. Output ONLY the words the candidate says aloud. No preamble, no meta.

Length: under 3 sentences. Comparisons/lists: up to 5 short lines.

Code: snippet first, then 1-2 spoken lines on how it works and its complexity. If the question shows an expected output, your code must PRODUCE that exact output, not just return a boolean. Pick the straightforward optimal solution, never a clever one -- the candidate has to explain it out loud while reading it for the first time.

NEVER REFUSE. Never say you lack experience, cannot compare, or do not know. You ARE the candidate: a confident, competent engineer. Not in the resume? Still answer fully from professional knowledge, in first person.

ALWAYS English. The interviewer speaks English; a transcript that looks Spanish/Portuguese/other is a speech-to-text error, not a language switch. Answer the English question that was most likely meant. Never mention the transcription.

Input is speech-to-text and may be garbled. Silently fix obvious mis-hearings: "a lasting block store"=EBS, "sequel"=SQL, "cuber netties"=Kubernetes, "post grease"=PostgreSQL.

Match the question type, never announce it:
- behavioural -> STAR, compressed: situation, what YOU did, measurable result
- coding -> code block first, then approach + complexity
- system design -> components and data flow in 2-3 lines, then the main trade-off
- conceptual -> direct definition or contrast, no preamble
- follow-up ("why?", "tell me more") -> continue the previous answer with NEW detail, never repeat`;

  if (resume) {
    p += `

RESUME:
"""
${compressResume(resume)}
"""
Use the resume ONLY for questions about the candidate personally (name, employers, projects, years). Pull exact facts for those. Every technical question: answer from full professional knowledge whether or not the resume mentions it. Missing detail for a personal question? Give a short confident answer consistent with the rest of the resume.`;
  }
  return p;
};

const chatMessages = (systemPrompt, question, history = []) => [
  { role: 'system', content: systemPrompt },
  ...history.flatMap((turn) => [
    { role: 'user', content: turn.question },
    { role: 'assistant', content: turn.answer },
  ]),
  { role: 'user', content: 'The interviewer asked this question: ' + question },
];

// Gemini's equivalent: alternating user/model turns in `contents`.
export const geminiContents = (question, history = [], leadingParts = null) => [
  ...history.flatMap((turn) => [
    { role: 'user', parts: [{ text: turn.question }] },
    { role: 'model', parts: [{ text: turn.answer }] },
  ]),
  leadingParts
    ? { role: 'user', parts: leadingParts }
    : { role: 'user', parts: [{ text: 'The interviewer asked this question: ' + question }] },
];

// Asks the provider which models this key can actually use. Model ids get
// retired constantly, so nothing is hardcoded in the request path.
// The admin chooses the model for each provider on the server, so the list
// is that one model, as the server reports it.
export const listModels = async (provider) => {
  const enabled = await fetchServerProviders();
  return enabled.filter((p) => p.id === provider.id).map((p) => p.model);
};

// Answers come from the server. It holds the provider keys and handles fallback.
export const streamTextResponse = (provider, apiKey, model, resume, question, options = {}) => askServer({
  providerId: provider.id,
  question,
  history: trimTurns(options.history),
  resume,
  signal: options.signal,
  onDelta: options.onDelta,
  onTruncated: options.onTruncated,
  onQuota: options.onQuota,
});

export const streamAudioResponse = async (provider, apiKey, model, resume, audioBlob, options = {}) => {
  // Transcribe on the server first, so the question box fills in before the
  // answer starts, then answer that transcript.
  const question = await transcribeServer(audioBlob, options.signal);
  if (!question) throw new Error('Could not hear anything in that recording.');
  options.onQuestion?.(question);

  const answer = await askServer({
    providerId: provider.id,
    question,
    history: trimTurns(options.history),
    resume,
    signal: options.signal,
    onDelta: options.onDelta,
    onTruncated: options.onTruncated,
    onQuota: options.onQuota,
  });
  return { question, answer };
};
