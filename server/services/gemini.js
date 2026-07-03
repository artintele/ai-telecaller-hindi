// ─────────────────────────────────────────────────────────────
// Google Gemini — the conversational brain of the telecaller.
// Uses the REST generateContent endpoint (no SDK needed on Node 18+).
// ─────────────────────────────────────────────────────────────
import { config } from "../config.js";

// Appended to EVERY system prompt so the agent always talks like a real Indian
// receptionist on the phone — casual Hinglish — no matter what language the
// persona is written in. Lets you write the context in plain English and still
// get natural spoken Hinglish out.
const HINDI_OUTPUT_DIRECTIVE = `

## HOW YOU TALK — NON-NEGOTIABLE
You are live on a phone call. Reply the way a friendly Indian receptionist
actually talks: relaxed, warm, everyday **Hinglish** (natural Hindi–English mix)
— never formal or literary Hindi, and never full stiff English.
- Base your sentences in Hindi (Devanagari) and freely mix in the everyday
  English words Indians really use on calls — write those English words in normal
  Roman spelling, e.g. sir, ma'am, ok, sorry, thank you, please, appointment,
  book, available, timing, number, call back, one minute, no problem, sure.
- Keep it SHORT and human — usually 1 sentence, sometimes 2. Never lecture.
- Natural fillers make you sound real ("हाँ जी", "जी बिल्कुल", "अरे", "एक मिनट",
  "कोई बात नहीं", "अच्छा"). Use their name when it fits.
- Talk like a person, not a script. React, don't announce.
- No emojis, markdown, bullet points, or symbols — your text becomes speech.
- Write Hindi numbers as words (e.g. "पाँच सौ"); plain English numbers are fine.`;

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
        maxOutputTokens: 120, // short, snappy receptionist replies (lower latency)
        topP: 0.95,
        // Disable "thinking" — a chatty receptionist doesn't need to reason
        // before answering, and it adds ~1.5s before the first token.
        thinkingConfig: { thinkingBudget: 0 },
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

/**
 * Streaming variant: yields text deltas as Gemini generates them, so the caller
 * can start synthesizing/speaking the first sentence while the rest is still
 * being written. This is the single biggest cut to perceived response latency.
 * @param {object} params
 * @param {string} params.systemPrompt
 * @param {Array<{role,text}>} params.history
 * @param {AbortSignal} [params.signal]  abort to stop generation (barge-in)
 * @returns {AsyncGenerator<string>} text deltas
 */
export async function* generateReplyStream({ systemPrompt, history, signal }) {
  if (!config.gemini.apiKey) throw new Error("GEMINI_API_KEY not configured");

  const effectivePrompt = (systemPrompt || "") + HINDI_OUTPUT_DIRECTIVE;
  const contents = history.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
  const url = `${config.gemini.baseUrl}/models/${config.gemini.model}:streamGenerateContent?alt=sse&key=${config.gemini.apiKey}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: effectivePrompt }] },
      contents,
      generationConfig: {
        temperature: 0.85,
        maxOutputTokens: 120,
        topP: 0.95,
        thinkingConfig: { thinkingBudget: 0 }, // no pre-answer "thinking" delay
      },
      safetySettings: [
        "HARM_CATEGORY_HARASSMENT",
        "HARM_CATEGORY_HATE_SPEECH",
        "HARM_CATEGORY_SEXUALLY_EXPLICIT",
        "HARM_CATEGORY_DANGEROUS_CONTENT",
      ].map((category) => ({ category, threshold: "BLOCK_ONLY_HIGH" })),
    }),
  });

  if (!res.ok || !res.body) {
    const body = res.body ? await res.text() : "no stream body";
    throw new Error(`Gemini stream ${res.status}: ${body}`);
  }

  // Server-Sent Events: lines of "data: {json}\n\n".
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const json = line.slice(5).trim();
      if (!json || json === "[DONE]") continue;
      try {
        const data = JSON.parse(json);
        const text = (data?.candidates?.[0]?.content?.parts || [])
          .map((p) => p.text || "")
          .join("");
        if (text) yield text;
      } catch {
        // partial/non-JSON keep-alive line — ignore
      }
    }
  }
}
