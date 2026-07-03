// ─────────────────────────────────────────────────────────────
// Runtime-selectable Sarvam model versions. The dashboard can switch
// these live (no restart); the Sarvam service reads the current
// selection on every request.
//
// Note: Sarvam versions differ per model, so each model exposes its
// own set of versions rather than a single global v1/v2/v3.
// ─────────────────────────────────────────────────────────────
import { config } from "./config.js";

export const AVAILABLE_MODELS = {
  stt: {
    label: "Speech-to-Text · Saarika",
    options: ["saarika:v1", "saarika:v2", "saarika:v2.5"],
  },
  tts: {
    label: "Text-to-Speech · Bulbul",
    options: ["bulbul:v1", "bulbul:v2"],
  },
  translate: {
    label: "Translation · Mayura",
    options: ["mayura:v1"],
  },
};

let current = {
  stt: AVAILABLE_MODELS.stt.options.includes(config.sarvam.sttModel)
    ? config.sarvam.sttModel
    : "saarika:v2.5",
  tts: AVAILABLE_MODELS.tts.options.includes(config.sarvam.ttsModel)
    ? config.sarvam.ttsModel
    : "bulbul:v2",
  translate: "mayura:v1",
};

export function getModels() {
  return { ...current };
}

/** Apply a partial update, ignoring unknown keys / invalid versions. */
export function setModels(patch = {}) {
  for (const key of Object.keys(AVAILABLE_MODELS)) {
    if (patch[key] && AVAILABLE_MODELS[key].options.includes(patch[key])) {
      current[key] = patch[key];
    }
  }
  return getModels();
}
