// ─────────────────────────────────────────────────────────────
// Real-time turn manager for a Twilio Media Stream.
//
// Flow per call:
//   1. Twilio connects the WS and sends "start".
//   2. Agent greets first  (Sarvam TTS -> μ-law frames -> Twilio).
//   3. Caller speaks; we do voice-activity detection on 20ms frames.
//   4. On end-of-turn: μ-law -> WAV -> Sarvam STT (Hindi) ->
//      Gemini (reply) -> Sarvam TTS -> μ-law frames -> Twilio.
//   5. Barge-in: if the caller talks over the agent, we flush
//      Twilio's playback buffer and start listening again.
// ─────────────────────────────────────────────────────────────
import {
  mulawBufferToPcm16,
  pcm16ToMulawBuffer,
  pcm16ToWav,
  resamplePcm16,
  rms,
} from "../audio/mulaw.js";
import { speechToText, textToSpeechPcm, ensureHindi } from "../services/sarvam.js";
import { generateReply } from "../services/gemini.js";
import { getAgent } from "../agent/persona.js";
import { emitTranscript, emitStatus } from "./bus.js";

// VAD tuning (frames are 20ms @ 8kHz = 160 samples).
const SPEECH_RMS = 0.02; // energy above this = speech
const END_SILENCE_MS = 700; // silence after speech that ends a turn
const MIN_SPEECH_MS = 300; // ignore blips shorter than this
const BARGEIN_FRAMES = 12; // ~240ms of speech over the agent triggers barge-in
const FRAME_MS = 20;

export function handleMediaStream(ws) {
  let streamSid = null;
  const history = []; // {role:'user'|'model', text}
  const agent = getAgent();
  const log = (...a) => console.log(`[call ${streamSid || "?"}]`, ...a);

  // capture state
  let listening = false;
  let processing = false;
  let agentSpeaking = false;
  let speechDetected = false;
  let silenceMs = 0;
  let speechMs = 0;
  let bargeInCount = 0;
  let userFrames = [];

  function reset() {
    speechDetected = false;
    silenceMs = 0;
    speechMs = 0;
    bargeInCount = 0;
    userFrames = [];
  }

  function sendMark(name) {
    if (streamSid) ws.send(JSON.stringify({ event: "mark", streamSid, mark: { name } }));
  }

  function clearPlayback() {
    if (streamSid) ws.send(JSON.stringify({ event: "clear", streamSid }));
  }

  /** Speak text to the caller: TTS -> μ-law 8kHz -> Twilio frames. */
  async function speak(text) {
    if (!text || !streamSid) return;
    agentSpeaking = true;
    listening = false;
    try {
      const { pcm, sampleRate } = await textToSpeechPcm(text, { sampleRate: 8000 });
      const pcm8k = sampleRate === 8000 ? pcm : resamplePcm16(pcm, sampleRate, 8000);
      const mulaw = pcm16ToMulawBuffer(pcm8k);

      // Send in 160-byte (20ms) frames.
      for (let i = 0; i < mulaw.length; i += 160) {
        const frame = mulaw.subarray(i, Math.min(i + 160, mulaw.length));
        ws.send(
          JSON.stringify({
            event: "media",
            streamSid,
            media: { payload: frame.toString("base64") },
          })
        );
      }
      // Twilio echoes this mark once playback finishes.
      sendMark("agent-done");
    } catch (err) {
      emitStatus("error", `TTS failed: ${err.message}`);
      agentSpeaking = false;
      listening = true;
    }
  }

  /** End-of-turn: transcribe -> think -> speak. */
  async function finalizeTurn() {
    if (processing || userFrames.length === 0) {
      reset();
      listening = true;
      return;
    }
    processing = true;
    listening = false;

    // Concatenate captured PCM frames.
    const total = userFrames.reduce((n, f) => n + f.length, 0);
    const pcm = new Int16Array(total);
    let off = 0;
    for (const f of userFrames) {
      pcm.set(f, off);
      off += f.length;
    }
    const captureSec = (total / 8000).toFixed(1);
    reset();

    try {
      const t0 = Date.now();
      const wav = pcm16ToWav(pcm, 8000);
      const { transcript } = await speechToText(wav, "hi-IN");
      const tStt = Date.now();
      log(`turn: captured ${captureSec}s -> STT "${transcript}" (${tStt - t0}ms)`);

      if (!transcript) {
        log("STT empty — resume listening");
        processing = false;
        listening = true;
        return;
      }
      emitTranscript("user", transcript);
      history.push({ role: "user", text: transcript });

      const reply = await generateReply({
        systemPrompt: agent.systemPrompt,
        history,
      });
      const tGpt = Date.now();
      log(`reply "${reply}" (Gemini ${tGpt - tStt}ms)`);
      history.push({ role: "model", text: reply });
      emitTranscript("agent", reply);

      processing = false;
      await speak(reply);
      log(`spoke reply (TTS+send ${Date.now() - tGpt}ms) | total turn ${Date.now() - t0}ms`);
    } catch (err) {
      processing = false;
      listening = true;
      log("ERROR in turn:", err.message);
      emitStatus("error", err.message);
    }
  }

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    switch (msg.event) {
      case "start": {
        streamSid = msg.start.streamSid;
        emitStatus("connected", `Stream ${streamSid} started`);
        // Agent greets first (greeting may be English in config -> spoken in Hindi).
        const tg = Date.now();
        const greetingHi = await ensureHindi(agent.greeting);
        history.push({ role: "model", text: greetingHi });
        emitTranscript("agent", greetingHi);
        await speak(greetingHi);
        log(`greeting ready+sent in ${Date.now() - tg}ms: "${greetingHi}"`);
        break;
      }

      case "media": {
        // Twilio sends inbound caller audio (track "inbound").
        const payload = msg.media?.payload;
        if (!payload) return;
        const mulawBuf = Buffer.from(payload, "base64");
        const pcm = mulawBufferToPcm16(mulawBuf);
        const energy = rms(pcm);

        if (agentSpeaking) {
          // Detect barge-in: sustained speech while agent is talking.
          if (energy > SPEECH_RMS) {
            bargeInCount++;
            if (bargeInCount >= BARGEIN_FRAMES) {
              clearPlayback();
              agentSpeaking = false;
              listening = true;
              reset();
              speechDetected = true;
              userFrames.push(pcm);
              speechMs = bargeInCount * FRAME_MS;
            }
          } else {
            bargeInCount = 0;
          }
          return;
        }

        if (processing) return;
        if (!listening) listening = true;

        if (energy > SPEECH_RMS) {
          speechDetected = true;
          silenceMs = 0;
          speechMs += FRAME_MS;
          userFrames.push(pcm);
        } else if (speechDetected) {
          // trailing silence — keep a little for natural cutoff
          silenceMs += FRAME_MS;
          userFrames.push(pcm);
          if (silenceMs >= END_SILENCE_MS) {
            if (speechMs >= MIN_SPEECH_MS) {
              await finalizeTurn();
            } else {
              reset(); // too short, discard
            }
          }
        }
        break;
      }

      case "mark": {
        // Agent finished speaking -> resume listening.
        if (msg.mark?.name === "agent-done") {
          agentSpeaking = false;
          listening = true;
          reset();
        }
        break;
      }

      case "stop": {
        log("stream STOP (caller hung up / Twilio closed stream)");
        emitStatus("ended", "Caller hung up / stream stopped");
        break;
      }
    }
  });

  ws.on("close", () => {
    log("WebSocket closed");
    emitStatus("closed", "WebSocket closed");
  });
  ws.on("error", (e) => {
    log("WS error:", e.message);
    emitStatus("error", `WS error: ${e.message}`);
  });
}
