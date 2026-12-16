/**
 * Groq request pacer — transcription-client owns Groq concurrency and pacing.
 *
 * Every live Groq transcription request (any caller, any session) goes through
 * one shared pacer:
 *  - at most MAX_CONCURRENT requests in flight (1 by default);
 *  - proactive request-rate spacing sized to the free-tier RPM, so bursts of
 *    queued snips (e.g. an imported 50-snip file) rarely draw a 429;
 *  - proactive audio-seconds budgets that learn Groq's limits from the
 *    x-ratelimit-*-audio-seconds headers when they are readable;
 *  - on 429, a shared cooldown: every queued request waits (Retry-After /
 *    x-ratelimit-reset-* when readable, otherwise exponential backoff with
 *    jitter). A rate-limited request is retried until it succeeds; it is never
 *    reported as a permanent failure because of rate limiting.
 *
 * Browsers cannot read Groq's rate-limit headers (Groq sends no
 * Access-Control-Expose-Headers), so the proactive limits are conservative
 * defaults and 429 backoff is the safety net.
 */

// Groq free tier, whisper-large-v3 (console.groq.com/docs/rate-limits, Dec 2026):
// RPM 10, RPD 100, ASH 1.8K (audio seconds per hour), ASD 7.2K.
export const GROQ_FREE_TIER_LIMITS = Object.freeze({
  requestsPerMinute: 10,
  requestsPerDay: 100,
  audioSecondsPerHour: 1800,
  audioSecondsPerDay: 7200,
});

export const DEFAULT_PACER_OPTIONS = Object.freeze({
  maxConcurrent: 1,
  // 9/min leaves headroom under the 10 RPM free-tier limit.
  requestsPerMinute: 9,
  burst: 1,
  // Use at most 90% of the learned audio-seconds limits.
  audioBudgetFraction: 0.9,
  baseBackoffMs: 2000,
  maxBackoffMs: 60000,
  serverErrorAttempts: 6,
});

/** Parse Groq duration strings like "7.66s", "2m59.56s", "3h7m12s", "1d2h". */
export function parseGroqDuration(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s|d)/g;
  let total = 0;
  let matched = false;
  let m;
  while ((m = re.exec(text))) {
    matched = true;
    const n = Number(m[1]);
    if (m[2] === 'ms') total += n;
    else if (m[2] === 's') total += n * 1000;
    else if (m[2] === 'm') total += n * 60000;
    else if (m[2] === 'h') total += n * 3600000;
    else if (m[2] === 'd') total += n * 86400000;
  }
  return matched ? total : null;
}

function headerGetter(headers) {
  if (!headers) return () => null;
  if (typeof headers.get === 'function') return (name) => headers.get(name);
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return (name) => (name.toLowerCase() in lower ? lower[name.toLowerCase()] : null);
}

function num(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Wait suggested by a 429/503 response, in ms, or null when no header is readable. */
export function retryWaitFromHeaders(headers, now = Date.now()) {
  const get = headerGetter(headers);
  const waits = [];
  const retryAfter = get('retry-after');
  if (retryAfter != null && retryAfter !== '') {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs)) waits.push(secs * 1000);
    else {
      const at = Date.parse(retryAfter);
      if (Number.isFinite(at)) waits.push(Math.max(0, at - now));
    }
  }
  for (const name of ['x-ratelimit-reset-tokens', 'x-ratelimit-reset-requests', 'x-ratelimit-reset-audio-seconds']) {
    const ms = parseGroqDuration(get(name));
    // Only short resets describe a per-minute window worth waiting on here;
    // long daily resets are handled by backoff + retry.
    if (ms != null && name !== 'x-ratelimit-reset-requests') waits.push(ms);
  }
  if (!waits.length) return null;
  return Math.max(...waits);
}

/** Estimate audio seconds in a blob sent to Groq (WAV header, else MP3 size at 64 kbps). */
export async function estimateBlobAudioSeconds(blob) {
  try {
    if (!blob || typeof blob.arrayBuffer !== 'function') return 10;
    const type = String(blob.type || '').toLowerCase();
    if (type.includes('wav') && blob.size >= 44) {
      const head = new DataView(await blob.slice(0, 44).arrayBuffer());
      const byteRate = head.getUint32(28, true);
      if (byteRate > 0) return Math.max(0, (blob.size - 44) / byteRate);
    }
    // Capture MP3 chunks are 64 kbps mono.
    return Math.max(0, (blob.size || 0) / 8000);
  } catch {
    return 10;
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createGroqPacer(options = {}) {
  const opts = { ...DEFAULT_PACER_OPTIONS, ...options };
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || defaultSleep;
  const random = options.random || Math.random;

  const state = {
    inFlight: 0,
    maxInFlightSeen: 0,
    queue: [],
    tokens: opts.burst,
    lastRefill: now(),
    cooldownUntil: 0,
    audioHourLimit: GROQ_FREE_TIER_LIMITS.audioSecondsPerHour,
    audioDayLimit: null,
    audioLog: [], // { at, seconds }
    stats: { requests: 0, rateLimited: 0, waitedMs: 0 },
  };

  function refill() {
    const t = now();
    const elapsed = Math.max(0, t - state.lastRefill);
    state.tokens = Math.min(opts.burst, state.tokens + (elapsed * opts.requestsPerMinute) / 60000);
    state.lastRefill = t;
  }

  function pruneAudio() {
    const cutoff = now() - 86400000;
    state.audioLog = state.audioLog.filter((e) => e.at > cutoff);
  }

  function audioUsedSince(ms) {
    const cutoff = now() - ms;
    return state.audioLog.filter((e) => e.at > cutoff).reduce((s, e) => s + e.seconds, 0);
  }

  /** ms to wait before this job may start, or 0 if it may start now. */
  function waitBeforeStart(job) {
    const t = now();
    if (state.inFlight >= opts.maxConcurrent) return Infinity;
    if (t < state.cooldownUntil) return state.cooldownUntil - t;
    refill();
    if (state.tokens < 1) return Math.ceil(((1 - state.tokens) * 60000) / opts.requestsPerMinute);
    pruneAudio();
    const seconds = job.audioSeconds || 0;
    if (state.audioHourLimit) {
      const budget = state.audioHourLimit * opts.audioBudgetFraction;
      const used = audioUsedSince(3600000);
      if (used > 0 && used + seconds > budget) {
        const oldest = state.audioLog.find((e) => e.at > t - 3600000);
        if (oldest) return Math.max(1000, oldest.at + 3600000 - t + 50);
      }
    }
    if (state.audioDayLimit) {
      const budget = state.audioDayLimit * opts.audioBudgetFraction;
      const used = audioUsedSince(86400000);
      if (used > 0 && used + seconds > budget) {
        const oldest = state.audioLog[0];
        if (oldest) return Math.max(1000, oldest.at + 86400000 - t + 50);
      }
    }
    return 0;
  }

  let pumping = false;
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (state.queue.length) {
        const job = state.queue[0];
        const wait = waitBeforeStart(job);
        if (wait === Infinity) return; // resumed when an in-flight request finishes
        if (wait > 0) {
          state.stats.waitedMs += wait;
          await sleep(wait);
          continue;
        }
        state.queue.shift();
        refill();
        state.tokens -= 1;
        state.inFlight += 1;
        state.maxInFlightSeen = Math.max(state.maxInFlightSeen, state.inFlight);
        void runJob(job);
      }
    } finally {
      pumping = false;
    }
  }

  function learnLimits(headers) {
    const get = headerGetter(headers);
    const hour = num(get('x-ratelimit-limit-audio-seconds'));
    if (hour && hour > 0) state.audioHourLimit = hour;
    const day = num(get('x-ratelimit-limit-audio-seconds-day'));
    if (day && day > 0) state.audioDayLimit = day;
  }

  function backoffMs(attempt) {
    const base = Math.min(opts.maxBackoffMs, opts.baseBackoffMs * 2 ** Math.max(0, attempt - 1));
    return Math.round(base / 2 + random() * (base / 2));
  }

  async function runJob(job) {
    let rateLimitAttempt = 0;
    let serverAttempt = 0;
    let transientAttempt = 0;
    try {
      for (;;) {
        state.stats.requests += 1;
        state.audioLog.push({ at: now(), seconds: job.audioSeconds || 0 });
        let outcome;
        try {
          outcome = await job.attempt();
        } catch (error) {
          outcome = { kind: 'network', error };
        }
        if (outcome.headers) learnLimits(outcome.headers);

        if (outcome.kind === 'rate_limited') {
          state.stats.rateLimited += 1;
          rateLimitAttempt += 1;
          const headerWait = retryWaitFromHeaders(outcome.headers, now());
          const wait = Math.max(headerWait ?? 0, headerWait == null ? backoffMs(rateLimitAttempt) : 250);
          state.cooldownUntil = Math.max(state.cooldownUntil, now() + wait);
          // Rate limited: hold and retry. Never give up on a snip for 429.
          state.stats.waitedMs += wait;
          await sleep(wait);
          continue;
        }

        if (outcome.kind === 'server_error') {
          serverAttempt += 1;
          if (serverAttempt < opts.serverErrorAttempts) {
            await sleep(backoffMs(serverAttempt));
            continue;
          }
          job.resolve(outcome);
          return;
        }

        if (outcome.kind === 'network') {
          transientAttempt += 1;
          if (transientAttempt < 4) {
            await sleep(backoffMs(transientAttempt));
            continue;
          }
          job.resolve(outcome);
          return;
        }

        job.resolve(outcome);
        return;
      }
    } catch (error) {
      job.resolve({ kind: 'network', error });
    } finally {
      state.inFlight -= 1;
      void pump();
    }
  }

  return {
    /**
     * Run one logical Groq request through the pacer.
     * attempt() resolves { kind: 'success'|'rate_limited'|'server_error'|'permanent'|'error', headers?, ... }
     */
    run(attempt, { audioSeconds = 0 } = {}) {
      return new Promise((resolve) => {
        state.queue.push({ attempt, audioSeconds, resolve });
        void pump();
      });
    },
    snapshot() {
      return {
        inFlight: state.inFlight,
        maxInFlightSeen: state.maxInFlightSeen,
        queued: state.queue.length,
        audioHourLimit: state.audioHourLimit,
        ...state.stats,
      };
    },
    _state: state,
  };
}

let unpaced = null;
/**
 * For injected fetch implementations (unit tests with mocked Groq): same
 * concurrency cap and 429 hold-and-retry, but no proactive spacing, so mocked
 * suites do not wait on the real clock.
 */
export function unpacedGroqPacer() {
  if (!unpaced) unpaced = createGroqPacer({ requestsPerMinute: Infinity, audioBudgetFraction: Infinity });
  return unpaced;
}

let shared = null;
/** Process-wide pacer shared by every transcribeAudio caller. */
export function sharedGroqPacer() {
  if (!shared) shared = createGroqPacer();
  return shared;
}

/** Test hook: replace (or reset) the shared pacer. */
export function setSharedGroqPacerForTests(pacer) {
  shared = pacer || null;
  unpaced = null;
}
