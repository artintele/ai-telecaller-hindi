// ─────────────────────────────────────────────────────────────
// Google Gemini — the conversational brain of the telecaller.
// Uses the REST generateContent endpoint (no SDK needed on Node 18+).
// ─────────────────────────────────────────────────────────────
import { config } from "../config.js";

// Appended to EVERY system prompt so the agent always speaks Hindi, no matter
// what language the persona/script is written in. This lets you write the
// context in plain English and still get flawless spoken Hindi.
const HINDI_OUTPUT_DIRECTIVE = `

## OUTPUT LANGUAGE — NON-NEGOTIABLE
Whatever language these instructions are written in, you MUST always reply to the
caller in warm, casual, everyday spoken Hindi (bol-chaal ki Hindi) written in
Devanagari script — friendly and relaxed, never formal, literary, or robotic.
- Never reply in full English sentences. Common English loan-words that Hindi
  speakers actually use (e.g. "plan", "offer", "OK", "sir") are fine inside a Hindi sentence.
- Sound like a real, easy-going person on the phone: short, warm, 1–2 sentences.
- Natural conversational fillers are good ("अच्छा", "हाँ जी", "अरे वाह", "कोई बात नहीं").
- Write numbers as Hindi words for correct pronunciation (e.g. "पाँच सौ रुपये").
- No emojis, markdown, bullet points, or symbols — your text is converted to speech.`;

/**
 * Generate the agent's next reply.
 * @param {object} params
 * @param {string} params.systemPrompt  persona / script (any language; may be English)
 * @param {Array<{role:'user'|'model', text:string}>} params.history
 * @returns {Promise<string>} reply text (always Hindi)
 */
export async function generateReply({ systemPrompt, history }) {
  if (!config.gemini.apiKey) throw new Error("GEMINI_API_KEY not configured");

  const effectivePrompt = (systemPrompt || "") + HINDI_OUTPUT_DIRECTIVE;

  const contents = history.map((m) => ({
    role: m.role,
    parts: [{ text: m.text }],
  }));

  const url = `${config.gemini.baseUrl}/models/${config.gemini.model}:generateContent?key=${config.gemini.apiKey}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: effectivePrompt }] },
      contents,
      generationConfig: {
        temperature: 0.85, // a bit higher for a looser, more casual tone
        maxOutputTokens: 256, // keep replies short & phone-friendly
        topP: 0.95,
      },
      safetySettings: [
        "HARM_CATEGORY_HARASSMENT",
        "HARM_CATEGORY_HATE_SPEECH",
        "HARM_CATEGORY_SEXUALLY_EXPLICIT",
        "HARM_CATEGORY_DANGEROUS_CONTENT",
      ].map((category) => ({ category, threshold: "BLOCK_ONLY_HIGH" })),
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gemini ${res.status}: ${body}`);
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || "").join(" ").trim();
  if (!text) {
    // Fallback if the model returns nothing (e.g. safety block)
    return "माफ़ कीजिए, मैं आपकी बात ठीक से समझ नहीं पाई। क्या आप दोबारा बता सकते हैं?";
  }
  return text;
}
