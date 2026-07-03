// ─────────────────────────────────────────────────────────────
// Sarvam AI — India-first speech models. This is what makes the
// Hindi flawless (Twilio's native hi-IN STT/TTS is weak).
//   • Saarika  -> Speech-to-Text
//   • Bulbul   -> Text-to-Speech
// Docs: https://docs.sarvam.ai
// ─────────────────────────────────────────────────────────────
import { config } from "../config.js";
import { getModels } from "../models.js";

const HEADERS = () => ({ "api-subscription-key": config.sarvam.apiKey });

/**
 * Transcribe a WAV buffer of Hindi speech.
 * @param {Buffer} wavBuffer  16-bit PCM WAV
 * @param {string} languageCode  e.g. "hi-IN"; "unknown" lets Sarvam auto-detect
 * @returns {Promise<{transcript: string, languageCode: string}>}
 */
export async function speechToText(wavBuffer, languageCode = "hi-IN") {
  if (!config.sarvam.apiKey) throw new Error("SARVAM_API_KEY not configured");

  const form = new FormData();
  form.append(
    "file",
    new Blob([wavBuffer], { type: "audio/wav" }),
    "audio.wav"
  );
  form.append("model", getModels().stt);
  form.append("language_code", languageCode);

  const res = await fetch(`${config.sarvam.baseUrl}/speech-to-text`, {
    method: "POST",
    headers: HEADERS(),
    body: form,
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Sarvam STT ${res.status}: ${body}`);
  }
  const data = await res.json();
  return {
    transcript: (data.transcript || "").trim(),
    languageCode: data.language_code || languageCode,
  };
}

/**
 * TTS that returns concatenated PCM16 at the requested sample rate.
 * Safer than concatenating WAV files when the reply spans multiple chunks.
 * @returns {Promise<{pcm: Int16Array, sampleRate: number}>}
 */
export async function textToSpeechPcm(text, opts = {}) {
  const { wavToPcm16 } = await import("../audio/mulaw.js");
  if (!config.sarvam.apiKey) throw new Error("SARVAM_API_KEY not configured");
  const sampleRate = opts.sampleRate || 8000;
  const languageCode = opts.languageCode || "hi-IN";
  const signal = opts.signal; // abort in-flight synthesis on barge-in

  const chunks = chunkText(text, 450);
  const pcmParts = [];
  let outRate = sampleRate;

  for (const chunk of chunks) {
    const res = await fetch(`${config.sarvam.baseUrl}/text-to-speech`, {
      method: "POST",
      headers: { ...HEADERS(), "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({
        text: chunk,
        target_language_code: languageCode,
        speaker: getModels().speaker,
        model: getModels().tts,
        speech_sample_rate: sampleRate,
        enable_preprocessing: true,
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Sarvam TTS ${res.status}: ${body}`);
    }
    const data = await res.json();
    for (const b64 of data.audios || []) {
      const { pcm, sampleRate: sr } = wavToPcm16(Buffer.from(b64, "base64"));
      outRate = sr;
      pcmParts.push(pcm);
    }
  }

  const total = pcmParts.reduce((n, p) => n + p.length, 0);
  const merged = new Int16Array(total);
  let off = 0;
  for (const p of pcmParts) {
    merged.set(p, off);
    off += p.length;
  }
  return { pcm: merged, sampleRate: outRate };
}

/**
 * Translate text between Indian languages using Sarvam's Mayura model.
 * @returns {Promise<string>} translated text
 */
export async function translate(text, from = "en-IN", to = "hi-IN") {
  if (!config.sarvam.apiKey) throw new Error("SARVAM_API_KEY not configured");
  const res = await fetch(`${config.sarvam.baseUrl}/translate`, {
    method: "POST",
    headers: { ...HEADERS(), "Content-Type": "application/json" },
    body: JSON.stringify({
      input: text,
      source_language_code: from,
      target_language_code: to,
      model: getModels().translate,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Sarvam translate ${res.status}: ${body}`);
  }
  const data = await res.json();
  return (data.translated_text || text).trim();
}

const DEVANAGARI = /[ऀ-ॿ]/;
const hindiCache = new Map(); // memoize translations of fixed phrases (e.g. greeting)

/**
 * Ensure text is Hindi before it is spoken. If it's already in Devanagari it
 * passes through untouched; if it looks like English/Latin it is translated.
 * Results are cached so a fixed greeting is translated only once (no per-call
 * cold-start latency). Lets the UI/config be written in English while speech
 * stays Hindi.
 */
export async function ensureHindi(text) {
  if (!text || DEVANAGARI.test(text)) return text;
  if (hindiCache.has(text)) return hindiCache.get(text);
  try {
    const hi = await translate(text, "en-IN", "hi-IN");
    hindiCache.set(text, hi);
    return hi;
  } catch {
    return text; // fall back to the original rather than failing the call
  }
}

/** Split text on sentence boundaries so no chunk exceeds `max` chars. */
function chunkText(text, max) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return [clean];
  const sentences = clean.split(/(?<=[।.?!])\s+/);
  const chunks = [];
  let cur = "";
  for (const s of sentences) {
    if ((cur + " " + s).trim().length > max) {
      if (cur) chunks.push(cur.trim());
      cur = s;
    } else {
      cur = (cur + " " + s).trim();
    }
  }
  if (cur) chunks.push(cur.trim());
  return chunks;
}
