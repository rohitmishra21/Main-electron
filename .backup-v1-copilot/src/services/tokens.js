// Prompt-size control.
//
// Every question re-sends the system prompt + the whole resume + recent turns.
// On Groq's free plan that is charged against TPM 8,000 and TPD 200,000, so a
// bloated prompt directly costs you questions:
//   2,100 tokens/question -> ~3 per minute, ~95 per day
//   1,000 tokens/question -> ~8 per minute, ~200 per day
// Trimming here is not micro-optimisation; it roughly doubles how long a free
// key lasts in an interview.

// Rough but consistent: ~4 characters per token for English prose.
export const estimateTokens = (text) => Math.ceil(String(text || '').length / 4);

/**
 * Squeeze a pasted resume without losing facts.
 *
 * Resumes paste out of PDFs with runs of spaces, blank lines and bullet
 * glyphs. None of that carries meaning to the model, and all of it is billed.
 */
export const compressResume = (text, maxChars = 2400) => {
  if (!text) return '';

  const squeezed = String(text)
    .replace(/\r/g, '')
    // Bullet glyphs and box-drawing junk from PDF copy-paste.
    .replace(/[•·▪●◦‣⁃]/g, '-')
    // Runs of spaces/tabs -> one space.
    .replace(/[ \t]+/g, ' ')
    // 3+ newlines -> one blank line.
    .replace(/\n{3,}/g, '\n\n')
    // Trailing spaces on each line.
    .replace(/ +\n/g, '\n')
    .trim();

  if (squeezed.length <= maxChars) return squeezed;

  // Keep the head: resumes lead with name, title and recent roles, which is
  // what personal questions actually draw on.
  const cut = squeezed.slice(0, maxChars);
  const lastBreak = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('. '));
  const clean = lastBreak > maxChars * 0.6 ? cut.slice(0, lastBreak) : cut;
  return `${clean.trim()}\n[resume truncated to fit the model's limit]`;
};

/**
 * Shrink prior turns kept for follow-up context.
 *
 * A follow-up ("why?", "tell me more") only needs the gist of what was said,
 * not the full answer verbatim -- but the full answer is what we stored for
 * the history panel.
 */
export const trimTurns = (turns, maxAnswerChars = 280) => (turns || []).map((turn) => ({
  question: String(turn.question || '').slice(0, 200),
  answer: String(turn.answer || '').length > maxAnswerChars
    ? `${String(turn.answer).slice(0, maxAnswerChars).trim()}...`
    : String(turn.answer || ''),
}));

/** What this question will cost, for the UI. */
export const estimateRequestTokens = ({ systemPrompt, question, history }) => (
  estimateTokens(systemPrompt)
  + estimateTokens(question)
  + (history || []).reduce((sum, t) => sum + estimateTokens(t.question) + estimateTokens(t.answer), 0)
);
