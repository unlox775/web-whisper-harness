// Synthetic-only tests for Groq pacing: a fake clock, a fake Groq that enforces
// the free-tier 10 requests/minute limit, and generated silent WAV snips.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createGroqPacer,
  parseGroqDuration,
  retryWaitFromHeaders,
  estimateBlobAudioSeconds,
} from './groqPacer.js';
import { encodePcmWav } from './assembleSnipAudio.js';
import { transcribeAudio } from './transcribeAudio.js';

function fakeClock() {
  let t = 0;
  const sleepers = [];
  return {
    now: () => t,
    sleep: (ms) =>
      new Promise((resolve) => {
        sleepers.push({ at: t + Math.max(0, ms), resolve });
      }),
    async flush() {
      for (let i = 0; i < 200000; i += 1) {
        for (let k = 0; k < 20; k += 1) await Promise.resolve();
        await new Promise((r) => setImmediate(r));
        if (!sleepers.length) {
          for (let k = 0; k < 20; k += 1) await Promise.resolve();
          if (!sleepers.length) return;
        }
        sleepers.sort((a, b) => a.at - b.at);
        const next = sleepers.shift();
        t = Math.max(t, next.at);
        next.resolve();
      }
      throw new Error('fake clock did not settle');
    },
  };
}

function wavSnip(seconds, sampleRate = 16000) {
  return encodePcmWav(new Float32Array(Math.round(seconds * sampleRate)), sampleRate);
}

function headers(map) {
  return { get: (name) => (name.toLowerCase() in map ? map[name.toLowerCase()] : null) };
}

/** Fake Groq: free-tier RPM sliding window; optional forced 429s with retry-after. */
function fakeGroq({ rpm = 10, clock, forced429 = 0, retryAfter = null, log }) {
  const hits = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let forced = forced429;
  const fetchImpl = async () => {
    const at = clock.now();
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Promise.resolve();
    inFlight -= 1;
    const recent = hits.filter((h) => h > at - 60000).length;
    if (forced > 0) {
      forced -= 1;
      log?.push({ at, status: 429 });
      return {
        ok: false,
        status: 429,
        headers: headers(retryAfter != null ? { 'retry-after': String(retryAfter) } : {}),
        json: async () => ({}),
      };
    }
    if (recent >= rpm) {
      log?.push({ at, status: 429 });
      return { ok: false, status: 429, headers: headers({}), json: async () => ({}) };
    }
    hits.push(at);
    log?.push({ at, status: 200 });
    return {
      ok: true,
      status: 200,
      headers: headers({ 'x-ratelimit-limit-audio-seconds': '1800' }),
      json: async () => ({ text: 'synthetic transcript', language: 'en', segments: [] }),
    };
  };
  return { fetchImpl, stats: () => ({ maxInFlight, ok: hits.length }) };
}

describe('groq pacer helpers', () => {
  it('parses Groq reset durations', () => {
    assert.equal(parseGroqDuration('7.66s'), 7660);
    assert.equal(parseGroqDuration('2m59.56s'), 179560);
    assert.equal(parseGroqDuration('3h7m12s'), (3 * 3600 + 7 * 60 + 12) * 1000);
    assert.equal(parseGroqDuration('2'), 2000);
    assert.equal(parseGroqDuration(null), null);
  });

  it('prefers retry-after and ignores unreadable headers', () => {
    assert.equal(retryWaitFromHeaders(headers({ 'retry-after': '12' })), 12000);
    assert.equal(retryWaitFromHeaders(headers({})), null);
    assert.equal(retryWaitFromHeaders(undefined), null);
  });

  it('estimates WAV snip seconds from the header', async () => {
    const s = await estimateBlobAudioSeconds(wavSnip(12.5));
    assert.ok(Math.abs(s - 12.5) < 0.01, String(s));
  });
});

describe('batch import of 50 snips through the shared pacer', () => {
  it('transcribes all 50, never exceeds concurrency 1, rarely hits 429', async () => {
    const clock = fakeClock();
    const pacer = createGroqPacer({ now: clock.now, sleep: clock.sleep, random: () => 0.5 });
    const log = [];
    const groq = fakeGroq({ clock, log });
    const results = [];
    // Like the PWA import path: serial snip loop, each awaits transcribeAudio.
    const run = (async () => {
      for (let i = 0; i < 50; i += 1) {
        results.push(
          await transcribeAudio(wavSnip(10 + (i % 30)), {
            apiKey: 'synthetic',
            mode: 'live',
            fetch: groq.fetchImpl,
            pacer,
          })
        );
      }
    })();
    await clock.flush();
    await run;
    assert.equal(results.length, 50);
    assert.equal(results.filter((r) => r.text === 'synthetic transcript').length, 50);
    assert.equal(results.filter((r) => r.error).length, 0);
    assert.ok(pacer.snapshot().maxInFlightSeen <= 1, 'concurrency cap');
    assert.equal(groq.stats().maxInFlight, 1);
    const n429 = log.filter((e) => e.status === 429).length;
    assert.equal(n429, 0, 'proactive pacing should avoid 429s, saw ' + n429);
    console.log('    50-snip import virtual time: ' + Math.round(clock.now() / 1000) + 's');
  });

  it('caps concurrency when many callers fire at once', async () => {
    const clock = fakeClock();
    const pacer = createGroqPacer({ now: clock.now, sleep: clock.sleep, random: () => 0.5 });
    const groq = fakeGroq({ clock });
    const all = Promise.all(
      Array.from({ length: 50 }, () =>
        transcribeAudio(wavSnip(5), { apiKey: 'synthetic', mode: 'live', fetch: groq.fetchImpl, pacer })
      )
    );
    await clock.flush();
    const results = await all;
    assert.equal(results.filter((r) => r.text === 'synthetic transcript').length, 50);
    assert.ok(pacer.snapshot().maxInFlightSeen <= 1);
  });

  it('honors Retry-After and keeps retrying a 429 snip until it succeeds', async () => {
    const clock = fakeClock();
    const pacer = createGroqPacer({ now: clock.now, sleep: clock.sleep, random: () => 0.5 });
    const log = [];
    // 8 forced 429s with Retry-After 30s: more than the old 4-attempt limit.
    const groq = fakeGroq({ clock, log, forced429: 8, retryAfter: 30 });
    const pending = transcribeAudio(wavSnip(20), {
      apiKey: 'synthetic',
      mode: 'live',
      fetch: groq.fetchImpl,
      pacer,
    });
    await clock.flush();
    const result = await pending;
    assert.equal(result.text, 'synthetic transcript');
    const fails = log.filter((e) => e.status === 429);
    assert.equal(fails.length, 8);
    for (let i = 1; i < log.length; i += 1) {
      assert.ok(log[i].at - log[i - 1].at >= 30000, 'retry waited ' + (log[i].at - log[i - 1].at) + 'ms');
    }
  });

  it('holds the whole queue during a 429 cooldown (no burst right after)', async () => {
    const clock = fakeClock();
    const pacer = createGroqPacer({ now: clock.now, sleep: clock.sleep, random: () => 0.5 });
    const log = [];
    const groq = fakeGroq({ clock, log, forced429: 1, retryAfter: 45 });
    const all = Promise.all(
      Array.from({ length: 5 }, () =>
        transcribeAudio(wavSnip(5), { apiKey: 'synthetic', mode: 'live', fetch: groq.fetchImpl, pacer })
      )
    );
    await clock.flush();
    const results = await all;
    assert.equal(results.filter((r) => r.text).length, 5);
    assert.equal(log[0].status, 429);
    assert.ok(log[1].at - log[0].at >= 45000);
  });

  it('backs off exponentially with jitter when 429 carries no readable headers', async () => {
    const clock = fakeClock();
    const pacer = createGroqPacer({ now: clock.now, sleep: clock.sleep, random: () => 1 });
    const log = [];
    const groq = fakeGroq({ clock, log, forced429: 3 });
    const pending = transcribeAudio(wavSnip(5), { apiKey: 'synthetic', mode: 'live', fetch: groq.fetchImpl, pacer });
    await clock.flush();
    assert.equal((await pending).text, 'synthetic transcript');
    const gaps = log.slice(1).map((e, i) => e.at - log[i].at);
    // random()=1 -> full backoff: 2s, 4s, 8s
    assert.deepEqual(gaps, [2000, 4000, 8000]);
  });

  it('still returns permanent errors without retrying', async () => {
    const clock = fakeClock();
    const pacer = createGroqPacer({ now: clock.now, sleep: clock.sleep });
    let calls = 0;
    const result = await transcribeAudio(wavSnip(5), {
      apiKey: 'bad',
      mode: 'live',
      pacer,
      fetch: async () => {
        calls += 1;
        return { ok: false, status: 401, json: async () => ({}) };
      },
    });
    assert.equal(result.error, 'Invalid API key');
    assert.equal(calls, 1);
  });

  it('paces on the hourly audio-seconds budget learned from Groq', async () => {
    const clock = fakeClock();
    const pacer = createGroqPacer({ now: clock.now, sleep: clock.sleep, random: () => 0.5 });
    const log = [];
    const groq = fakeGroq({ clock, log });
    const run = (async () => {
      const out = [];
      // 30 snips x 100 s = 3000 s > 90% of 1800 s/hour.
      for (let i = 0; i < 30; i += 1) {
        out.push(await transcribeAudio(wavSnip(100), { apiKey: 's', mode: 'live', fetch: groq.fetchImpl, pacer }));
      }
      return out;
    })();
    await clock.flush();
    const out = await run;
    assert.equal(out.filter((r) => r.text).length, 30);
    const firstHour = log.filter((e) => e.at < 3600000).length * 100;
    assert.ok(firstHour <= 1800, 'first hour sent ' + firstHour + 's');
  });
});
