// ─────────────────────────────────────────────────────────────
// AI Telecaller (Hindi) — server entry point.
//   HTTP  : dashboard, REST API, Twilio TwiML webhook, browser demo
//   WS    : /media  (Twilio Media Streams real-time audio)
// ─────────────────────────────────────────────────────────────
import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import http from "node:http";
import { WebSocketServer } from "ws";

import { config, integrationStatus } from "./config.js";
import { getAgent, setAgent } from "./agent/persona.js";
import {
  AVAILABLE_MODELS,
  getModels,
  setModels,
  currentSpeakerOptions,
} from "./models.js";
import { placeCall, buildStreamTwiml } from "./services/twilio.js";
import { speechToText, textToSpeechPcm, ensureHindi } from "./services/sarvam.js";
import { generateReply } from "./services/gemini.js";
import { pcm16ToWav } from "./audio/mulaw.js";
import { handleMediaStream } from "./call/mediaStream.js";
import { callBus } from "./call/bus.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(join(__dirname, "..", "public")));

// ── Health / integration status ──
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, integrations: integrationStatus() });
});

// ── Sarvam model versions (view / switch live from dashboard) ──
app.get("/api/models", (_req, res) => {
  res.json({
    available: AVAILABLE_MODELS,
    speakerOptions: currentSpeakerOptions(),
    current: getModels(),
  });
});
app.post("/api/models", (req, res) => {
  const current = setModels(req.body || {});
  res.json({
    available: AVAILABLE_MODELS,
    speakerOptions: currentSpeakerOptions(),
    current,
  });
});

// ── Agent persona (view / edit from dashboard) ──
app.get("/api/agent", (_req, res) => res.json(getAgent()));
app.post("/api/agent", (req, res) => {
  const updated = setAgent(req.body || {});
  res.json(updated);
});

// ── Place an outbound phone call ──
app.post("/api/call", async (req, res) => {
  try {
    const to = (req.body?.to || "").trim();
    if (!/^\+\d{8,15}$/.test(to)) {
      return res
        .status(400)
        .json({ error: "Provide a valid E.164 number, e.g. +9198XXXXXXXX" });
    }
    const result = await placeCall(to);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Twilio webhook: return TwiML that connects audio to /media WS ──
const twimlHandler = (req, res) => {
  try {
    res.type("text/xml").send(buildStreamTwiml(req));
  } catch (err) {
    res.status(500).send(err.message);
  }
};
app.post("/twiml", twimlHandler);
app.get("/twiml", twimlHandler);

// ── Browser demo: full Hindi pipeline without a real phone call ──
// Body: { audioBase64: <wav>, history: [{role,text}] }
app.post("/api/web-demo", async (req, res) => {
  try {
    const { audioBase64, history = [] } = req.body || {};
    if (!audioBase64) return res.status(400).json({ error: "audioBase64 required" });

    const wav = Buffer.from(audioBase64, "base64");
    const { transcript } = await speechToText(wav, "hi-IN");
    if (!transcript) {
      return res.json({ transcript: "", reply: "", audioBase64: null, history });
    }

    const newHistory = [...history, { role: "user", text: transcript }];
    const reply = await generateReply({
      systemPrompt: getAgent().systemPrompt,
      history: newHistory,
    });
    newHistory.push({ role: "model", text: reply });

    const { pcm, sampleRate } = await textToSpeechPcm(reply, { sampleRate: 22050 });
    const outWav = pcm16ToWav(pcm, sampleRate);

    res.json({
      transcript,
      reply,
      audioBase64: outWav.toString("base64"),
      history: newHistory,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Browser demo: the opening greeting (agent speaks first) ──
app.get("/api/web-demo/greeting", async (_req, res) => {
  try {
    const agent = getAgent();
    const greetingHi = await ensureHindi(agent.greeting);
    const { pcm, sampleRate } = await textToSpeechPcm(greetingHi, {
      sampleRate: 22050,
    });
    const outWav = pcm16ToWav(pcm, sampleRate);
    res.json({
      reply: greetingHi,
      audioBase64: outWav.toString("base64"),
      history: [{ role: "model", text: greetingHi }],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Live call events (Server-Sent Events for the dashboard) ──
app.get("/api/events", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.flushHeaders?.();
  const send = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
  callBus.on("event", send);
  const ping = setInterval(() => res.write(": ping\n\n"), 15000);
  req.on("close", () => {
    clearInterval(ping);
    callBus.off("event", send);
  });
});

// ── HTTP + WebSocket server ──
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  if (req.url === "/media") {
    wss.handleUpgrade(req, socket, head, (ws) => handleMediaStream(ws));
  } else {
    socket.destroy();
  }
});

server.listen(config.port, () => {
  const s = integrationStatus();
  console.log(`\n🎙️  AI Telecaller (Hindi) running on http://localhost:${config.port}`);
  console.log("   Integrations:");
  console.log(`     Sarvam (STT/TTS): ${s.sarvam ? "✅" : "❌ missing SARVAM_API_KEY"}`);
  console.log(`     Gemini (brain)  : ${s.gemini ? "✅" : "❌ missing GEMINI_API_KEY"}`);
  console.log(`     Twilio (calls)  : ${s.twilio ? "✅" : "❌ missing Twilio creds"}`);
  console.log(`     Public URL      : ${s.publicUrl ? config.publicUrl : "❌ set PUBLIC_URL for phone calls"}`);
  console.log("");

  // Pre-warm the greeting translation so the first call has no cold-start delay.
  if (s.sarvam) {
    ensureHindi(getAgent().greeting)
      .then((hi) => console.log(`   Greeting pre-warmed: "${hi}"\n`))
      .catch(() => {});
  }
});
