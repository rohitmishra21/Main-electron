import { getWithHeaders } from './sse';

// Quota / usage reporting.
//
// The data is already coming back with every request -- we simply were not
// reading it. Nothing here costs an extra API call except OpenRouter, which
// needs one cheap lookup because credits are not in the response headers.
//
// What each provider can actually tell us:
//   groq       exact remaining tokens + requests + reset time, in response headers
//   cerebras   same OpenAI-style headers (not all deployments send them)
//   openrouter credits used vs limit, via GET /api/v1/key
//   gemini     NO remaining-quota endpoint exists; we count our own usage from
//              usageMetadata instead, so the user at least sees consumption

// ---------- formatting ----------

// 6000000 -> "6M", 1234567 -> "1.23M", 12400 -> "12.4K", 842 -> "842"
export const compactNumber = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return '?';
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(abs >= 1e10 ? 0 : 2).replace(/\.00$/, '') + 'B';
  if (abs >= 1e6) return (n / 1e6).toFixed(abs >= 1e7 ? 0 : 2).replace(/\.00$/, '') + 'M';
  if (abs >= 1e4) return (n / 1e3).toFixed(abs >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'K';
  return n.toLocaleString();
};

// Groq sends durations like "7.66s", "2m59.56s", "1h2m3s".
export const parseDuration = (text) => {
  if (!text) return null;
  const match = String(text).match(/(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?/);
  if (!match) return null;
  const [, h, m, s] = match;
  const seconds = (Number(h) || 0) * 3600 + (Number(m) || 0) * 60 + (Number(s) || 0);
  return seconds > 0 ? seconds : null;
};

// 185 -> "3m 5s", 45 -> "45s", 3700 -> "1h 1m"
export const formatDuration = (seconds) => {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return s ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(total / 3600);
  const m = Math.round((total % 3600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
};

// ---------- header parsing (Groq / Cerebras / any OpenAI-compatible) ----------

// Headers arrive two ways: a real Headers instance (plain browser fetch) or a
// lowercase plain object (serialised across IPC from the main process, which
// is the normal path now). Normalise so neither silently reads as empty.
const headerValue = (headers, name) => {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);

  const wanted = String(name).toLowerCase();
  const direct = headers[wanted];
  if (direct !== undefined) return direct;

  // Case-insensitive sweep. HTTP header names are case-insensitive and a proxy
  // may re-case them; matching exactly is how this silently read as empty.
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) return headers[key];
  }
  return null;
};

const num = (headers, name) => {
  const raw = headerValue(headers, name);
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
};

// Two header dialects in the wild:
//   Groq       x-ratelimit-remaining-tokens        (plain)
//   Cerebras   x-ratelimit-remaining-tokens-minute (bucket-suffixed), plus
//              -requests-day, and a `retry-after` in SECONDS on a 429
// Read both, preferring whichever is present.
const firstNum = (headers, names) => {
  for (const name of names) {
    const value = num(headers, name);
    if (value !== null) return value;
  }
  return null;
};

const firstDuration = (headers, names) => {
  for (const name of names) {
    const value = headerValue(headers, name);
    if (value === null || value === undefined || value === '') continue;
    const parsed = parseDuration(value);
    if (parsed !== null) return parsed;
    // Cerebras sends plain seconds ("11726.28"), not "2m3s".
    const raw = Number(value);
    if (Number.isFinite(raw) && raw > 0) return raw;
  }
  return null;
};

// Which window does a bucket cover? Groq sends TOKENS per minute and
// REQUESTS per day under names that do not say so; Cerebras spells it out in
// the header name. Showing a per-minute bucket as if it were the whole quota
// is badly misleading -- "6,977 left" that refills in 8s is not the same as
// "6,977 left today".
const inferWindow = (headers, bases, resetSec, declared) => {
  // A provider that documents its semantics always wins over guessing.
  if (declared) return declared;

  for (const base of bases) {
    for (const key of Object.keys(headers || {})) {
      const k = key.toLowerCase();
      if (!k.startsWith(base)) continue;
      if (k.endsWith('-minute')) return 'minute';
      if (k.endsWith('-hour')) return 'hour';
      if (k.endsWith('-day')) return 'day';
    }
  }
  // No suffix: infer from how soon it refills.
  if (resetSec === null || resetSec === undefined) return null;
  if (resetSec <= 90) return 'minute';
  if (resetSec <= 3900) return 'hour';
  return 'day';
};

const WINDOW_LABEL = { minute: 'this minute', hour: 'this hour', day: 'today' };

export const parseRateLimitHeaders = (headers, provider) => {
  if (!headers) return null;

  const tokensLeft = firstNum(headers, ['x-ratelimit-remaining-tokens', 'x-ratelimit-remaining-tokens-minute']);
  const tokensMax = firstNum(headers, ['x-ratelimit-limit-tokens', 'x-ratelimit-limit-tokens-minute']);
  const reqLeft = firstNum(headers, ['x-ratelimit-remaining-requests', 'x-ratelimit-remaining-requests-day']);
  const reqMax = firstNum(headers, ['x-ratelimit-limit-requests', 'x-ratelimit-limit-requests-day']);

  // Distinguish "provider reports no quota" from "we have not asked yet".
  // Returning null for both is what made the strip silently blank.
  if (tokensLeft === null && reqLeft === null) return { kind: 'unreported' };

  const resetTokensSec = firstDuration(headers, ['x-ratelimit-reset-tokens', 'x-ratelimit-reset-tokens-minute']);
  const resetRequestsSec = firstDuration(headers, ['x-ratelimit-reset-requests', 'x-ratelimit-reset-requests-day']);

  return {
    kind: 'limits',
    tokensLeft,
    tokensMax,
    requestsLeft: reqLeft,
    requestsMax: reqMax,
    tokensWindow: inferWindow(headers, ['x-ratelimit-limit-tokens', 'x-ratelimit-remaining-tokens'], resetTokensSec, provider?.headerWindows?.tokens),
    requestsWindow: inferWindow(headers, ['x-ratelimit-limit-requests', 'x-ratelimit-remaining-requests'], resetRequestsSec, provider?.headerWindows?.requests),
    resetTokensSec,
    resetRequestsSec,
    // On a 429 this is the authoritative "dead until" figure. Over ~60s means
    // an hourly/daily window is gone, not a per-minute burst.
    retryAfterSec: firstDuration(headers, ['retry-after']),
  };
};

// ---------- OpenRouter credits ----------

export const fetchOpenRouterCredits = async (provider, apiKey, signal) => {
  // Through the main process like everything else, so this works regardless of
  // what the endpoint does or does not expose to browsers.
  const res = await getWithHeaders(`${provider.baseUrl}/key`, { Authorization: `Bearer ${apiKey}` }, signal);
  if (!res.ok) return null;

  let data = null;
  try {
    data = JSON.parse(res.text)?.data;
  } catch {
    return null;
  }
  if (!data) return null;

  const rl = data.rate_limit || {};
  return {
    kind: 'credits',
    used: Number(data.usage) || 0,
    // null limit means "no credit cap" on OpenRouter, not "zero". On a free
    // key that is the normal case, so the rate limit is what actually binds.
    limit: data.limit === null || data.limit === undefined ? null : Number(data.limit),
    limitRemaining: data.limit_remaining === null || data.limit_remaining === undefined
      ? null
      : Number(data.limit_remaining),
    isFreeTier: !!data.is_free_tier,
    rateRequests: Number(rl.requests) || null,
    rateInterval: rl.interval || null,
  };
};

// ---------- session counting (Gemini fallback) ----------

export const makeUsageTotal = (previous, usageMetadata) => {
  if (!usageMetadata) return previous;
  const total = Number(usageMetadata.totalTokenCount);
  if (!Number.isFinite(total)) return previous;
  return {
    kind: 'used',
    sessionTokens: (previous && previous.kind === 'used' ? previous.sessionTokens : 0) + total,
    lastRequestTokens: total,
  };
};

// ---------- one human-readable line ----------

// ---------------------------------------------------------------------------
// Plain-language summary.
//
// Four raw numbers at once ("this minute: 7,161 of 8,000 tokens · this minute:
// 999 of 1,000 requests") tells a non-technical user nothing. What they
// actually need is: am I fine, and when does it come back?
//
// So: find the bucket closest to running out -- that is the one that will stop
// you -- and lead with it as a percentage. Everything else is detail.
// ---------------------------------------------------------------------------

const WINDOW_NOUN = { minute: 'this minute', hour: 'this hour', day: 'today' };
const WINDOW_REFILL = { minute: 'refills every minute', hour: 'refills hourly', day: 'resets daily' };

/** Every bucket the provider reported, as uniform rows. */
export const quotaBuckets = (quota) => {
  if (!quota) return [];

  if (quota.kind === 'limits') {
    const rows = [];
    if (quota.tokensLeft !== null && quota.tokensMax) {
      rows.push({
        unit: 'tokens',
        window: quota.tokensWindow,
        label: WINDOW_NOUN[quota.tokensWindow] || 'now',
        left: quota.tokensLeft,
        max: quota.tokensMax,
        percent: (quota.tokensLeft / quota.tokensMax) * 100,
        resetSec: quota.resetTokensSec,
      });
    }
    if (quota.requestsLeft !== null && quota.requestsMax) {
      rows.push({
        unit: 'requests',
        window: quota.requestsWindow,
        label: WINDOW_NOUN[quota.requestsWindow] || 'now',
        left: quota.requestsLeft,
        max: quota.requestsMax,
        percent: (quota.requestsLeft / quota.requestsMax) * 100,
        resetSec: quota.resetRequestsSec,
      });
    }
    return rows;
  }

  if (quota.kind === 'credits' && quota.limit) {
    const left = quota.limitRemaining ?? Math.max(0, quota.limit - quota.used);
    return [{
      unit: 'credits',
      window: null,
      label: 'credits',
      left,
      max: quota.limit,
      percent: (left / quota.limit) * 100,
      resetSec: null,
      money: true,
    }];
  }

  return [];
};

/**
 * One headline a non-technical person can act on.
 *
 * Leads with the TIGHTEST bucket, because that is what will actually stop the
 * next question -- a full per-minute bucket is meaningless if today's is gone.
 */
export const summariseQuota = (quota) => {
  if (!quota) return null;

  if (quota.kind === 'used') {
    return {
      percent: null,
      headline: `${compactNumber(quota.sessionTokens)} tokens used so far`,
      sub: 'Google does not report how much is left',
      severity: 'ok',
      buckets: [],
    };
  }

  if (quota.kind === 'unreported') {
    return {
      percent: null,
      headline: 'Usage not reported',
      sub: 'This provider does not send quota information',
      severity: 'ok',
      buckets: [],
    };
  }

  const buckets = quotaBuckets(quota);
  if (!buckets.length) {
    if (quota.kind === 'credits') {
      const rate = quota.rateRequests && quota.rateInterval
        ? `max ${quota.rateRequests} requests per ${quota.rateInterval}`
        : 'no limit reported';
      return {
        percent: null,
        headline: `$${quota.used.toFixed(2)} spent`,
        sub: `Free tier · ${rate}`,
        severity: 'ok',
        buckets: [],
      };
    }
    return null;
  }

  const tightest = buckets.reduce((a, b) => (b.percent < a.percent ? b : a));
  const pct = Math.round(tightest.percent);

  const amount = tightest.money
    ? `$${tightest.left.toFixed(2)} of $${tightest.max.toFixed(2)}`
    : `${compactNumber(tightest.left)} of ${compactNumber(tightest.max)} ${tightest.unit}`;

  const reset = formatDuration(tightest.resetSec);
  const refill = WINDOW_REFILL[tightest.window];

  return {
    percent: pct,
    headline: `${pct}% left ${tightest.label}`,
    sub: reset ? `${amount} · back to full in ${reset}` : `${amount}${refill ? ` · ${refill}` : ''}`,
    severity: pct <= 5 ? 'critical' : pct <= 20 ? 'low' : 'ok',
    buckets,
  };
};
