import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterPhantomSegments, phantomReason } from './phantomFilter.js';
import { transcribeAudio } from './transcribeAudio.js';

// Segment scores below are copied from real Groq whisper-large-v3
// verbose_json responses for snips in Dave's Dec 12 2026 debug exports
// (re-run on the same audio). Mean level is the snip's ffmpeg mean_volume.
// Spoken text in private sessions is replaced with neutral stand-ins; the
// phantom lines and the numbers are exactly what Groq returned.
const REAL = {
  // Nov 16 session, snip 4 (mean -69 dB, silence) WITH previous-text prompt.
  amaraWithPrompt: { text: ' Subtitles by the Amara.org community', segments: [
    { start: 0, end: 11.6, text: ' Subtitles by the Amara.org community', no_speech_prob: 0.2, avg_logprob: -0.23, compression_ratio: 0.82 },
  ] },
  // Nov 19 session, last snip (mean -61 dB) WITH prompt.
  thanksForWatching: { text: ' Thanks for watching!', segments: [
    { start: 0, end: 2.6, text: ' Thanks for watching!', no_speech_prob: 0.17, avg_logprob: -0.91, compression_ratio: 0.72 },
  ] },
  // Nov 16 session, snip 2 (mean -67 dB) WITH prompt.
  thankYouForWatching: { text: ' Thank you for watching!', segments: [
    { start: 0, end: 10.9, text: ' Thank you for watching!', no_speech_prob: 0.03, avg_logprob: -0.44, compression_ratio: 0.75 },
  ] },
  // Same silent snips WITHOUT prompt: a lone "Thank you." with high no_speech_prob.
  silentThankYou: [0.39, 0.43, 0.44, 0.54, 0.65, 0.8].map((ns) => ({
    text: ' Thank you.',
    segments: [{ start: 0, end: 10, text: ' Thank you.', no_speech_prob: ns, avg_logprob: -0.3, compression_ratio: 0.58 }],
  })),
  // Nov 16 session, snip 10 without prompt (mean -60 dB).
  silentDot: { text: ' .', segments: [
    { start: 0, end: 11, text: ' .', no_speech_prob: 0.41, avg_logprob: -0.85, compression_ratio: 0.2 },
  ] },
  // Nov 30 treasure-hunt import, snip 1: real speech, scores as returned.
  realSpeech: { text: ' Do you want certain people to do clues for them? Anyone.', segments: [
    { start: 0, end: 4, text: ' Do you want certain people to do clues for them?', no_speech_prob: 0.2, avg_logprob: -0.39, compression_ratio: 1.53 },
    { start: 4, end: 6, text: ' Anyone.', no_speech_prob: 0.2, avg_logprob: -0.39, compression_ratio: 1.53 },
  ] },
  // Nov 16 session, snip 5: real quiet speech, no_speech_prob 0.01.
  realQuietSpeech: { text: ' I am here.', segments: [
    { start: 0, end: 12, text: ' I am here.', no_speech_prob: 0.01, avg_logprob: -0.27, compression_ratio: 0.85 },
  ] },
};

describe('filterPhantomSegments (real Groq output from the debug exports)', () => {
  it('drops "Subtitles by the Amara.org community" even with low no_speech_prob', () => {
    const out = filterPhantomSegments(REAL.amaraWithPrompt);
    assert.equal(out.text, '');
    assert.equal(out.dropped[0].reason, 'phantom-phrase');
    assert.equal(out.rawText, ' Subtitles by the Amara.org community');
  });

  it('drops "Thanks for watching!" and "Thank you for watching!"', () => {
    assert.equal(filterPhantomSegments(REAL.thanksForWatching).text, '');
    assert.equal(filterPhantomSegments(REAL.thankYouForWatching).text, '');
  });

  it('drops a lone "Thank you." / "." on silence (no_speech_prob >= 0.3)', () => {
    for (const body of REAL.silentThankYou) {
      assert.equal(filterPhantomSegments(body).text, '', String(body.segments[0].no_speech_prob));
    }
    assert.equal(filterPhantomSegments(REAL.silentDot).text, '');
  });

  it('keeps a real "Thank you." when Whisper hears speech', () => {
    const body = { text: ' Thank you.', segments: [{ start: 0, end: 2, text: ' Thank you.', no_speech_prob: 0.02, avg_logprob: -0.2, compression_ratio: 0.6 }] };
    assert.equal(filterPhantomSegments(body).text, ' Thank you.');
  });

  it('keeps real speech untouched', () => {
    assert.equal(filterPhantomSegments(REAL.realSpeech).text, REAL.realSpeech.text);
    assert.equal(filterPhantomSegments(REAL.realQuietSpeech).text, REAL.realQuietSpeech.text);
    assert.equal(filterPhantomSegments(REAL.realSpeech).dropped.length, 0);
  });

  it('drops only the phantom segment and keeps the real one beside it', () => {
    const body = { text: ' Do you want certain people to do clues for them? Thanks for watching!', segments: [
      REAL.realSpeech.segments[0],
      { start: 4, end: 6, text: ' Thanks for watching!', no_speech_prob: 0.17, avg_logprob: -0.91, compression_ratio: 0.72 },
    ] };
    assert.equal(filterPhantomSegments(body).text, ' Do you want certain people to do clues for them?');
  });

  it('applies OpenAI silence and repetition rules', () => {
    assert.equal(phantomReason({ text: ' something', no_speech_prob: 0.7, avg_logprob: -1.2, compression_ratio: 1 }), 'no-speech');
    assert.equal(phantomReason({ text: ' loop loop loop', no_speech_prob: 0.0, avg_logprob: -0.2, compression_ratio: 3.1 }), 'repetition');
  });

  it('json-format body (no segments) still drops phrase phantoms', () => {
    assert.equal(filterPhantomSegments({ text: ' Subtitles by the Amara.org community' }).text, '');
    assert.equal(filterPhantomSegments({ text: ' Thank you.' }).text, ' Thank you.');
  });
});

describe('transcribeAudio applies the phantom filter to live responses', () => {
  function fakeFetch(body, seen) {
    return async (_url, init) => {
      seen.form = init.body;
      return { ok: true, status: 200, json: async () => body };
    };
  }

  it('returns empty text for the Amara snip and records what was dropped', async () => {
    const seen = {};
    const blob = new Blob([new Uint8Array(8)], { type: 'audio/wav' });
    const result = await transcribeAudio(blob, { apiKey: 'k', mode: 'live', fetch: fakeFetch(REAL.amaraWithPrompt, seen) });
    assert.equal(result.text, '');
    assert.equal(result.rawText, ' Subtitles by the Amara.org community');
    assert.equal(result.droppedSegments[0].reason, 'phantom-phrase');
    assert.equal(seen.form.get('response_format'), 'verbose_json');
  });

  it('asks for verbose_json even when context prompting is off', async () => {
    const seen = {};
    const blob = new Blob([new Uint8Array(8)], { type: 'audio/wav' });
    const result = await transcribeAudio(blob, { apiKey: 'k', mode: 'live', contextEnabled: false, fetch: fakeFetch(REAL.realSpeech, seen) });
    assert.equal(seen.form.get('response_format'), 'verbose_json');
    assert.equal(result.text, REAL.realSpeech.text);
    assert.equal(result.droppedSegments, undefined);
  });
});
