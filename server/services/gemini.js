// ─────────────────────────────────────────────────────────────
// Google Gemini — the conversational brain of the telecaller.
// Uses the REST generateContent endpoint (no SDK needed on Node 18+).
// ─────────────────────────────────────────────────────────────
import { config } from "../config.js";

/**
 * Generate the agent's next reply.
 * @param {object} params
 * @param {string} params.systemPrompt  persona / script (Hindi telecaller)
 * @param {Array<{role:'user'|'model', text:string}>} params.history
 * @returns {Promise<string>} reply text (Hindi)
 */
export async function generateReply({ systemPrompt, history }) {
  if (!config.gemini.apiKey) throw new Error("GEMINI_API_KEY not configured");

  const contents = history.map((m) => ({
    role: m.role,
    parts: [{ text: m.text }],
  }));

  const url = `${config.gemini.baseUrl}/models/${config.gemini.model}:generateContent?key=${config.gemini.apiKey}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: {
        temperature: 0.7,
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
