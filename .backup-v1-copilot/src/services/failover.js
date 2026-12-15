// Deciding WHEN to switch providers.
//
// Getting this wrong is worse than not having it. Two failure modes:
//   - too eager: a bad key or a malformed request switches provider, silently
//     masking a config bug and burning the backup's quota on every question
//   - too shy: a real daily cap does not switch, and the app is just dead
//
// Classification rules below come from the per-provider error-shape research.

import { PROVIDER_LIST } from './providers';

// Errors that merely LOOK like quota but must never trigger a switch.
const NEVER_FAILOVER = [
  // Google returns 400 (not 401) for a bad key. Switching would hide a config
  // error the user can fix in five seconds.
  /api key not valid/i,
  /api key was reported as leaked/i,
  /invalid api key/i,
  /incorrect api key/i,
  /unauthorized/i,
  // Malformed request: a code bug. It will fail identically on the backup.
  // Notably thinkingConfig rejection, which gemini.js warns about.
  /invalid[_ ]argument/i,
  /unknown name/i,
  /payload size exceeds/i,
  /request entity too large/i,
  // Model problems are fixed by the model dropdown, not another provider.
  /does not exist or you do not have access/i,
  /model[_ ]not[_ ]found/i,
  /decommissioned/i,
  // Safety blocks recur on any provider.
  /blocked by safety/i,
  /safety/i,
];

// Signals that the provider is out of capacity for us.
const QUOTA_SIGNALS = [
  /rate limit/i,
  /rate_limit/i,
  /resource[_ ]exhausted/i,
  /quota/i,
  /too many requests/i,
  /insufficient[_ ]quota/i,
  /credits?/i,
  /billing/i,
  /overloaded/i,
  /capacity/i,
  /\b429\b/,
  /\b402\b/,
  /\b503\b/,
];

/**
 * Should this failure move us to a different provider?
 *
 * Order matters: the deny-list wins over the quota list, because messages like
 * "quota" can appear inside an auth error string.
 */
export const shouldFailOver = (error) => {
  if (!error) return false;
  // A cancelled or superseded request must never be resurrected elsewhere --
  // that races the live request the requestId machinery exists to protect.
  if (error.name === 'AbortError') return false;

  const message = String(error.message || '');
  if (!message) return false;

  if (NEVER_FAILOVER.some((re) => re.test(message))) return false;
  return QUOTA_SIGNALS.some((re) => re.test(message));
};

/**
 * Pick the next provider to try.
 *
 * `keys` is { providerId: key }. Audio requests can only go to a provider that
 * can actually handle audio -- openrouter and cerebras have no speech support,
 * so routing a recording there would fail instantly.
 */
export const nextProvider = (currentId, keys, { needsAudio = false, exclude = [] } = {}) => {
  const skip = new Set([currentId, ...exclude]);

  const usable = PROVIDER_LIST.filter((p) => {
    if (skip.has(p.id)) return false;
    if (!keys[p.id] || !keys[p.id].trim()) return false;
    if (needsAudio && p.audio === 'none') return false;
    return true;
  });

  if (!usable.length) return null;

  // Prefer a provider that can do everything, so a later voice question does
  // not have to switch again.
  const multimodal = usable.find((p) => p.audio !== 'none');
  return (needsAudio ? usable[0] : multimodal || usable[0]);
};

/** Providers the user has actually supplied a key for. */
export const configuredProviders = (keys) => PROVIDER_LIST.filter(
  (p) => keys[p.id] && keys[p.id].trim(),
);
