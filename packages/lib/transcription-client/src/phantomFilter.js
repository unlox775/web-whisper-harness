/**
 * Drop Whisper "phantom" segments from a Groq verbose_json transcription.
 *
 * Whisper was trained on subtitled video, so on quiet or silent audio it
 * emits credit lines that were never spoken ("Subtitles by the Amara.org
 * community", "Thanks for watching!") or a lone "Thank you." This filter only
 * touches transcript text. Captured audio is never touched.
 *
 * Rules, per segment:
 * 1. Known credit / outro phrases are always dropped (no real dictation
 *    says "Subtitles by the Amara.org community").
 * 2. Short filler ("Thank you.", "you", ".", "Bye.") is dropped only when
 *    Whisper itself thinks the segment is likely silence
 *    (no_speech_prob >= SOFT_PHANTOM_NO_SPEECH_MIN).
 * 3. OpenAI's own silence rule: no_speech_prob > 0.6 and avg_logprob < -1.
 * 4. Looping output: compression_ratio > 2.4.
 */

export const SOFT_PHANTOM_NO_SPEECH_MIN = 0.3;
export const SILENCE_NO_SPEECH_MIN = 0.6;
export const SILENCE_LOGPROB_MAX = -1.0;
export const COMPRESSION_RATIO_MAX = 2.4;

const HARD_PHANTOM_PATTERNS = [
  /amara\.?\s*org/i,
  /\bsubtitles?\s+(by|provided|created)\b/i,
  /\b(captions?|subtitles?|transcription)\s+by\b/i,
  /\bthanks?\s*(you\s*)?(so\s+much\s+)?for\s+watching\b/i,
  /\bplease\s+(like\s+and\s+)?subscribe\b/i,
  /\blike\s+(and|&)\s+subscribe\b/i,
  /\bsee\s+you\s+in\s+the\s+next\s+video\b/i,
  /\bdon'?t\s+forget\s+to\s+subscribe\b/i,
];

const SOFT_PHANTOMS = new Set(['', 'thank you', 'thanks', 'thank you very much', 'you', 'bye', 'okay', 'oh']);

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function isHardPhantomText(text) {
  const t = String(text || '');
  return HARD_PHANTOM_PATTERNS.some((re) => re.test(t));
}

/** Why a segment is a phantom, or null to keep it. */
export function phantomReason(segment) {
  const seg = segment || {};
  const text = String(seg.text || '');
  const noSpeech = num(seg.no_speech_prob);
  const logprob = num(seg.avg_logprob);
  const ratio = num(seg.compression_ratio);
  if (isHardPhantomText(text)) return 'phantom-phrase';
  if (SOFT_PHANTOMS.has(normalize(text)) && noSpeech != null && noSpeech >= SOFT_PHANTOM_NO_SPEECH_MIN) {
    return 'filler-on-silence';
  }
  if (noSpeech != null && logprob != null && noSpeech > SILENCE_NO_SPEECH_MIN && logprob < SILENCE_LOGPROB_MAX) {
    return 'no-speech';
  }
  if (ratio != null && ratio > COMPRESSION_RATIO_MAX) return 'repetition';
  return null;
}

/**
 * @param {object} data Groq verbose_json body (or json body with only text)
 * @returns {{text: string, rawText: string, dropped: Array<{text: string, reason: string, start?: number, end?: number}>}}
 */
export function filterPhantomSegments(data) {
  const body = data && typeof data === 'object' ? data : {};
  const rawText = String(body.text || '');
  const segments = Array.isArray(body.segments) ? body.segments : null;
  const dropped = [];
  if (!segments || segments.length === 0) {
    // json format: no per-segment scores, so only the phrase rule applies.
    if (rawText.trim() && isHardPhantomText(rawText)) {
      return { text: '', rawText, dropped: [{ text: rawText.trim(), reason: 'phantom-phrase' }] };
    }
    return { text: rawText, rawText, dropped };
  }
  const kept = [];
  for (const seg of segments) {
    const reason = phantomReason(seg);
    if (reason) {
      dropped.push({ text: String(seg?.text || '').trim(), reason, start: seg?.start, end: seg?.end });
    } else {
      kept.push(String(seg?.text || '').trim());
    }
  }
  if (dropped.length === 0) return { text: rawText, rawText, dropped };
  const text = kept.filter(Boolean).join(' ');
  return { text: text ? ' ' + text : '', rawText, dropped };
}
