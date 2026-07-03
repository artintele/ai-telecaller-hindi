// ─────────────────────────────────────────────────────────────
// Real-time turn manager for a Twilio Media Stream.
//
// Design goals (why this is a rewrite):
//   • Don't clip the caller's first syllable  -> pre-roll ring buffer.
//   • Don't guess a fixed mic level           -> adaptive noise floor.
//   • Instant, clean barge-in                  -> paced playback we can
//     stop mid-sentence + flush Twilio's buffer.
//   • Snappy turns                             -> short end-silence.
//
// Flow per call:
//   1. Twilio connects the WS and sends "start".
//   2. Agent greets first (Sarvam TTS -> μ-law frames -> Twilio, paced).
//   3. Caller speaks; we run voice-activity detection on 20ms frames,
//      keeping the ~300ms *before* detected onset so nothing is clipped.
//   4. End-of-turn: μ-law -> WAV -> Sarvam STT (Hindi) -> Gemini ->
//      Sarvam TTS -> paced μ-law frames -> Twilio.
//   5. Barge-in: sustained speech over the agent stops playback, flushes
//      Twilio's buffer, and captures the caller from their first word.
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

// Frame geometry: Twilio streams 20ms μ-law frames @ 8kHz = 160 samples/bytes.
const FRAME_MS = 20;
const FRAME_BYTES = 160;

// ── Voice-activity detection (endpointing) ──────────────────────
const PREROLL_FRAMES = 15; // ~300ms captured *before* onset so no clipped syllable
const END_SILENCE_MS = 600; // trailing silence that ends the caller's turn
const MIN_SPEECH_MS = 250; // discard blips shorter than this (coughs, clicks)
const ONSET_FRAMES = 2; // consecutive loud frames needed to confirm speech started
const SPEECH_FACTOR = 3.0; // speech energy must exceed floor * this…
const MIN_SPEECH_RMS = 0.012; // …and this absolute floor (so pure silence never counts)
const NOISE_EMA = 0.05; // how fast the noise floor tracks the line

// ── Barge-in (caller talks over the agent) ──────────────────────
const BARGEIN_FRAMES = 8; // ~160ms sustained speech interrupts the agent
const BARGEIN_FACTOR = 4.5; // must be clearly louder than the noise floor…
const BARGEIN_MIN_RMS = 0.03; // …and this absolute floor, to ignore line echo
const BARGEIN_GRACE_MS = 400; // ignore "barge-in" in the first 400ms of agent speech

export function handleMediaStream(ws) {
  let streamSid = null;
  const history = []; // {role:'user'|'model', text}
  const agent = getAgent();
  const log = (...a) => console.log(`[call ${streamSid || "?"}]`, ...a);

  // ── VAD / capture state ──
  let processing = false; // running STT->Gemini->TTS; ignore inbound audio
  let agentSpeaking = false; // playing audio out to the caller
  let agentSpeakStart = 0; // when the current agent utterance began (for grace)
  let inSpeech = false; // caller is currently talking
  let silenceMs = 0;
  let speechMs = 0;
  let bargeInCount = 0;
  let noiseFloor = 0.01; // adaptive line-noise estimate (RMS)
  const preroll = []; // ring buffer of the last PREROLL_FRAMES inbound frames
  let userFrames = []; // captured PCM frames for the current turn

  // ── Paced playback state ──
  let playTimer = null;
  let playFrames = null; // frames of the current utterance (null while idle / fetching)
  let playIndex = 0;
  let playResolve = null; // resolves the speak() promise when playback stops

  function resetCapture() {
    inSpeech = false;
    silenceMs = 0;
    speechMs = 0;
    bargeInCount = 0;
    userFrames = [];
  }

  function speechThreshold() {
    return Math.max(MIN_SPEECH_RMS, noiseFloor * SPEECH_FACTOR);
  }

  function sendMark(name) {
    if (streamSid) ws.send(JSON.stringify({ event: "mark", streamSid, mark: { name } }));
  }

  function clearPlayback() {
    if (streamSid) ws.send(JSON.stringify({ event: "clear", streamSid }));
  }

  /** Stop the paced send loop and flush whatever Twilio has buffered. */
  function stopPlayback() {
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
    const wasPlaying = playFrames !== null;
    playFrames = null;
    playIndex = 0;
    if (agentSpeaking && wasPlaying) clearPlayback();
    agentSpeaking = false;
    // Release any speak() call awaiting playback (e.g. cut short by barge-in).
    if (playResolve) {
      const r = playResolve;
      playResolve = null;
      r();
    }
  }

  /**
   * Speak text to the caller. TTS -> μ-law 8kHz -> Twilio, sent one 20ms
   * frame per tick so we can stop the instant the caller barges in (instead
   * of dumping seconds of audio Twilio would keep playing).
   */
  async function speak(text) {
    if (!text || !streamSid) return;
    // Block the listen path immediately — this covers the TTS fetch too, so
    // inbound audio during the fetch can't wrongly open a new turn. Barge-in
    // stays disabled until playFrames is set (nothing to interrupt yet).
    agentSpeaking = true;
    agentSpeakStart = Date.now();
    try {
      const { pcm, sampleRate } = await textToSpeechPcm(text, { sampleRate: 8000 });
      const pcm8k = sampleRate === 8000 ? pcm : resamplePcm16(pcm, sampleRate, 8000);
      const mulaw = pcm16ToMulawBuffer(pcm8k);

      // Slice into 20ms frames up front.
      const frames = [];
      for (let i = 0; i < mulaw.length; i += FRAME_BYTES) {
        frames.push(mulaw.subarray(i, Math.min(i + FRAME_BYTES, mulaw.length)));
      }

      // Begin paced playback; grace window starts from real playback, not fetch.
      playFrames = frames;
      playIndex = 0;
      agentSpeaking = true;
      agentSpeakStart = Date.now();

      await new Promise((resolve) => {
        playResolve = resolve;
        playTimer = setInterval(() => {
          // Barge-in (via stopPlayback) may have cancelled us.
          if (!playFrames) return;
          if (playIndex >= playFrames.length) {
            clearInterval(playTimer);
            playTimer = null;
            playFrames = null;
            playResolve = null;
            // Mark so Twilio tells us when the caller has actually heard it all.
            sendMark("agent-done");
            resolve();
            return;
          }
          const frame = playFrames[playIndex++];
          ws.send(
            JSON.stringify({
              event: "media",
              streamSid,
              media: { payload: frame.toString("base64") },
            })
          );
        }, FRAME_MS);
      });
    } catch (err) {
      emitStatus("error", `TTS failed: ${err.message}`);
      stopPlayback();
    }
  }

  /** End-of-turn: transcribe -> think -> speak. */
  async function finalizeTurn() {
    if (processing || userFrames.length === 0) {
      resetCapture();
      return;
    }
    processing = true;
    inSpeech = false;

    // Concatenate captured PCM frames.
    const total = userFrames.reduce((n, f) => n + f.length, 0);
    const pcm = new Int16Array(total);
    let off = 0;
    for (const f of userFrames) {
      pcm.set(f, off);
      off += f.length;
    }
    const captureSec = (total / 8000).toFixed(1);
    resetCapture();

    try {
      const t0 = Date.now();
      const wav = pcm16ToWav(pcm, 8000);
      const { transcript } = await speechToText(wav, "hi-IN");
      const tStt = Date.now();
      log(`turn: captured ${captureSec}s -> STT "${transcript}" (${tStt - t0}ms)`);

      if (!transcript) {
        log("STT empty — resume listening");
        processing = false;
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
        log(`greeting ready in ${Date.now() - tg}ms: "${greetingHi}"`);
        await speak(greetingHi);
        break;
      }

      case "media": {
        // Twilio sends inbound caller audio (track "inbound").
        const payload = msg.media?.payload;
        if (!payload) return;
        const pcm = mulawBufferToPcm16(Buffer.from(payload, "base64"));
        const energy = rms(pcm);

        // Keep the rolling pre-roll window fresh at all times, so whenever
        // speech is detected we already have the ~300ms before it.
        const pushPreroll = () => {
          preroll.push(pcm);
          if (preroll.length > PREROLL_FRAMES) preroll.shift();
        };

        if (agentSpeaking) {
          // Only consider barge-in once audio is actually playing (playFrames
          // set) — never during the TTS fetch, when there's nothing to interrupt.
          if (playFrames) {
            // Ignore the first moments (line echo / tail of our own audio) via
            // the grace window, and require the caller clearly above the floor.
            const bargeThreshold = Math.max(BARGEIN_MIN_RMS, noiseFloor * BARGEIN_FACTOR);
            if (Date.now() - agentSpeakStart > BARGEIN_GRACE_MS && energy > bargeThreshold) {
              bargeInCount++;
              if (bargeInCount >= BARGEIN_FRAMES) {
                log("barge-in — caller interrupted");
                emitStatus("bargein", "Caller interrupted the agent");
                stopPlayback();
                // Start the caller's turn from their very first word (pre-roll).
                inSpeech = true;
                userFrames = preroll.slice();
                userFrames.push(pcm);
                speechMs = bargeInCount * FRAME_MS;
                silenceMs = 0;
                bargeInCount = 0;
              }
            } else if (energy <= bargeThreshold) {
              bargeInCount = 0;
            }
          }
          pushPreroll();
          return;
        }

        if (processing) {
          pushPreroll();
          return;
        }

        const threshold = speechThreshold();
        if (energy > threshold) {
          if (!inSpeech) {
            speechMs += FRAME_MS;
            // Require a couple of loud frames before committing to "speech"
            // so a single click doesn't open a turn.
            if (speechMs >= ONSET_FRAMES * FRAME_MS) {
              inSpeech = true;
              userFrames = preroll.slice(); // prepend the un-clipped onset
              userFrames.push(pcm);
              silenceMs = 0;
            }
          } else {
            userFrames.push(pcm);
            speechMs += FRAME_MS;
            silenceMs = 0;
          }
        } else {
          // Below threshold. Let the floor track the quiet line.
          noiseFloor = (1 - NOISE_EMA) * noiseFloor + NOISE_EMA * energy;
          if (inSpeech) {
            // Trailing silence — keep it for a natural cutoff, then endpoint.
            userFrames.push(pcm);
            silenceMs += FRAME_MS;
            if (silenceMs >= END_SILENCE_MS) {
              if (speechMs >= MIN_SPEECH_MS) {
                await finalizeTurn();
              } else {
                resetCapture(); // too short — discard and keep listening
              }
            }
          } else {
            // Not in speech and quiet: reset the onset counter.
            speechMs = 0;
          }
        }
        pushPreroll();
        break;
      }

      case "mark": {
        // Agent finished playing its audio -> ready to listen.
        if (msg.mark?.name === "agent-done") {
          agentSpeaking = false;
          resetCapture();
        }
        break;
      }

      case "stop": {
        log("stream STOP (caller hung up / Twilio closed stream)");
        stopPlayback();
        emitStatus("ended", "Caller hung up / stream stopped");
        break;
      }
    }
  });

  ws.on("close", () => {
    stopPlayback();
    log("WebSocket closed");
    emitStatus("closed", "WebSocket closed");
  });
  ws.on("error", (e) => {
    stopPlayback();
    log("WS error:", e.message);
    emitStatus("error", `WS error: ${e.message}`);
  });
}
