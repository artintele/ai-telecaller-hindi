// ─────────────────────────────────────────────────────────────
// Runtime-selectable Sarvam model versions + TTS voice. The dashboard
// can switch these live (no restart); the Sarvam service reads the
// current selection on every request.
//
// Model lists below were confirmed against the live Sarvam API.
// Note: Bulbul v2 and v3 expose DIFFERENT speaker voices, so the voice
// is validated against the selected TTS model.
// ─────────────────────────────────────────────────────────────
import { config } from "./config.js";

export const AVAILABLE_MODELS = {
  stt: {
    label: "Speech-to-Text · Saarika",
    options: ["saarika:v2.5", "saarika:v2", "saarika:v1", "saarika:flash"],
  },
  tts: {
    label: "Text-to-Speech · Bulbul",
    options: ["bulbul:v3", "bulbul:v3-beta", "bulbul:v2"],
  },
  translate: {
    label: "Translation · Mayura",
    options: ["mayura:v1", "sarvam-translate:v1"],
  },
};

// Voices per Bulbul model (from the API). v3 and v3-beta share the v3 set.
const V3_SPEAKERS = [
  "priya", "neha", "pooja", "simran", "kavya", "ishita", "shreya", "roopa",
  "tanya", "ritu", "aditya", "rahul", "rohan", "amit", "dev", "varun",
  "manan", "sumit", "kabir", "aayan", "shubh", "advait", "anand", "tarun",
  "ashutosh", "ratan",
];
export const TTS_SPEAKERS = {
  "bulbul:v2": ["anushka", "manisha", "vidya", "arya", "abhilash", "karun", "hitesh"],
  "bulbul:v3": V3_SPEAKERS,
  "bulbul:v3-beta": V3_SPEAKERS,
};

function speakersFor(ttsModel) {
  return TTS_SPEAKERS[ttsModel] || TTS_SPEAKERS["bulbul:v2"];
}

const initialTts = AVAILABLE_MODELS.tts.options.includes(config.sarvam.ttsModel)
  ? config.sarvam.ttsModel
  : "bulbul:v2";

let current = {
  stt: AVAILABLE_MODELS.stt.options.includes(config.sarvam.sttModel)
    ? config.sarvam.sttModel
    : "saarika:v2.5",
  tts: initialTts,
  translate: "mayura:v1",
  speaker: speakersFor(initialTts).includes(config.sarvam.speaker)
    ? config.sarvam.speaker
    : speakersFor(initialTts)[0],
};

export function getModels() {
  return { ...current };
}

/** Voices valid for the currently selected TTS model. */
export function currentSpeakerOptions() {
  return speakersFor(current.tts);
}

/** Apply a partial update, ignoring unknown keys / invalid values. */
export function setModels(patch = {}) {
  if (patch.stt && AVAILABLE_MODELS.stt.options.includes(patch.stt)) {
    current.stt = patch.stt;
  }
  if (patch.translate && AVAILABLE_MODELS.translate.options.includes(patch.translate)) {
    current.translate = patch.translate;
  }
  if (patch.tts && AVAILABLE_MODELS.tts.options.includes(patch.tts)) {
    current.tts = patch.tts;
    // Keep the voice compatible with the new TTS model.
    if (!speakersFor(current.tts).includes(current.speaker)) {
      current.speaker = speakersFor(current.tts)[0];
    }
  }
  if (patch.speaker && speakersFor(current.tts).includes(patch.speaker)) {
    current.speaker = patch.speaker;
  }
  return getModels();
}
