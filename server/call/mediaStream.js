// ─────────────────────────────────────────────────────────────
// Real-time turn manager for a Twilio Media Stream.
//
// Built for human-like response time + clean interruption:
//   • Don't clip the caller's first syllable   -> pre-roll ring buffer.
//   • Don't guess a fixed mic level             -> adaptive noise floor.
//   • Start talking on the FIRST sentence        -> stream Gemini, and
//     synthesize + speak each sentence while the rest is still generating
//     (a pipeline, not a wait-for-everything). This is the big latency win.
//   • Instant barge-in                           -> a continuous playback
//     queue we can flush + an AbortController that cancels the in-flight
//     LLM/TTS the moment the caller talks over the agent.
//
// Flow per call:
//   1. Twilio connects the WS and sends "start"; agent greets first.
//   2. Caller speaks; VAD on 20ms frames, keeping ~300ms before onset.
//   3. End-of-turn: μ-law -> WAV -> Sarvam STT -> stream Gemini ->
//      per-sentence Sarvam TTS -> paced μ-law frames -> Twilio.
//   4. Barge-in: sustained speech over the agent aborts generation, flushes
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
import { generateReplyStream } from "../services/gemini.js";
import { getAgent } from "../agent/persona.js";
import { emitTranscript, emitStatus } from "./bus.js";

// Frame geometry: Twilio streams 20ms μ-law frames @ 8kHz = 160 samples/bytes.
const FRAME_MS = 20;
const FRAME_BYTES = 160;

// ── Voice-activity detection (endpointing) ──────────────────────
const PREROLL_FRAMES = 15; // ~300ms captured *before* onset so no clipped syllable
const END_SILENCE_MS = 500; // trailing silence that ends the caller's turn (snappy)
const MIN_SPEECH_MS = 250; // discard blips shorter than this (coughs, clicks)
const ONSET_FRAMES = 2; // consecutive loud frames needed to confirm speech started
const SPEECH_FACTOR = 3.0; // speech energy must exceed floor * this…
const MIN_SPEECH_RMS = 0.012; // …and this absolute floor (so pure silence never counts)
const NOISE_EMA = 0.05; // how fast the noise floor tracks the line

// ── Barge-in (caller talks over the agent) ──────────────────────
const BARGEIN_FRAMES = 5; // ~100ms sustained speech interrupts the agent (snappy)
const BARGEIN_FACTOR = 4.5; // must be clearly louder than the noise floor…
const BARGEIN_MIN_RMS = 0.03; // …and this absolute floor, to ignore line echo
const BARGEIN_GRACE_MS = 350; // ignore "barge-in" in the first 350ms of agent audio

// Sentence boundary for streaming TTS (Devanagari danda + Latin enders).
const SENTENCE_ENDER = /[।.?!]/;

export function handleMediaStream(ws) {
  let streamSid = null;
  const history = []; // {role:'user'|'model', text}
  const agent = getAgent();
  const log = (...a) => console.log(`[call ${streamSid || "?"}]`, ...a);

  // ── VAD / capture state ──
  let processing = false; // running STT; ignore inbound audio
  let agentSpeaking = false; // generating or playing audio out to the caller
  let agentSpeakStart = 0; // when the first audio frame went out (for barge-in grace)
  let firstFrameSent = false; // has any audio of the current utterance been sent?
  let inSpeech = false; // caller is currently talking
  let silenceMs = 0;
  let speechMs = 0;
  let bargeInCount = 0;
  let noiseFloor = 0.01; // adaptive line-noise estimate (RMS)
  const preroll = []; // ring buffer of the last PREROLL_FRAMES inbound frames
  let userFrames = []; // captured PCM frames for the current turn

  // ── Playback / generation state ──
  let playQueue = []; // μ-law frames waiting to go to Twilio
  let playTimer = null; // drains playQueue at real-time (one frame / 20ms)
  let genDone = false; // generation finished; drain the queue then mark done
  let currentAbort = null; // aborts the in-flight LLM+TTS on barge-in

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

  /** Continuous playback loop: one 20ms frame per tick; mark when drained. */
  function startPlayback() {
    if (playTimer) return;
    playTimer = setInterval(() => {
      if (playQueue.length > 0) {
        const frame = playQueue.shift();
        if (!firstFrameSent) {
          firstFrameSent = true;
          agentSpeakStart = Date.now(); // grace window starts at real audio
        }
        ws.send(
          JSON.stringify({
            event: "media",
            streamSid,
            media: { payload: frame.toString("base64") },
          })
        );
        return;
      }
      // Queue empty. If generation is done, we've said everything -> mark.
      // Otherwise we're just waiting for the next sentence to synthesize.
      if (genDone) {
        clearInterval(playTimer);
        playTimer = null;
        // Twilio echoes this once the caller has actually heard it all, which
        // is our cue to resume listening (avoids hearing our own tail).
        sendMark("agent-done");
      }
    }, FRAME_MS);
  }

  /** Reset per-utterance playback state. Does NOT flush Twilio. */
  function beginSpeaking() {
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
    agentSpeaking = true;
    firstFrameSent = false;
    genDone = false;
    agentSpeakStart = Date.now();
    playQueue = [];
  }

  /** Stop everything the agent is saying and flush Twilio's buffer (barge-in). */
  function interrupt() {
    if (currentAbort) {
      try {
        currentAbort.abort();
      } catch {}
      currentAbort = null;
    }
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
    if (firstFrameSent) clearPlayback(); // flush what Twilio has buffered
    playQueue = [];
    genDone = false;
    agentSpeaking = false;
    firstFrameSent = false;
  }

  /** Synthesize one segment and append its frames to the live playback queue. */
  async function synthAndEnqueue(text, signal) {
    const t = text.trim();
    if (!t) return;
    const { pcm, sampleRate } = await textToSpeechPcm(t, { sampleRate: 8000, signal });
    if (signal.aborted) return;
    const pcm8k = sampleRate === 8000 ? pcm : resamplePcm16(pcm, sampleRate, 8000);
    const mulaw = pcm16ToMulawBuffer(pcm8k);
    for (let i = 0; i < mulaw.length; i += FRAME_BYTES) {
      playQueue.push(mulaw.subarray(i, Math.min(i + FRAME_BYTES, mulaw.length)));
    }
    startPlayback();
  }

  /** Speak a fixed line (the greeting). */
  async function speakOnce(text) {
    if (!text || !streamSid) return;
    beginSpeaking();
    const ctrl = new AbortController();
    currentAbort = ctrl;
    try {
      await synthAndEnqueue(text, ctrl.signal);
    } catch (err) {
      if (err.name !== "AbortError") emitStatus("error", `TTS failed: ${err.message}`);
    }
    if (!ctrl.signal.aborted) {
      genDone = true;
      startPlayback();
    }
  }

  /**
   * Stream a reply: Gemini token stream -> speak each sentence as it completes,
   * so the caller hears the first words while the rest is still being written.
   */
  async function respond() {
    beginSpeaking();
    const ctrl = new AbortController();
    currentAbort = ctrl;
    const t0 = Date.now();
    let full = "";
    let buffer = "";
    let spokeAny = false;
    let firstAudioMs = 0;

    try {
      for await (const delta of generateReplyStream({
        systemPrompt: agent.systemPrompt,
        history,
        signal: ctrl.signal,
      })) {
        if (ctrl.signal.aborted) break;
        full += delta;
        buffer += delta;

        // Flush every complete sentence to TTS immediately.
        const segments = [];
        let idx;
        while ((idx = buffer.search(SENTENCE_ENDER)) >= 0) {
          segments.push(buffer.slice(0, idx + 1));
          buffer = buffer.slice(idx + 1).replace(/^\s+/, "");
        }
        // Kick off the very first audio early even without a full sentence.
        if (!spokeAny && segments.length === 0 && buffer.length > 55) {
          const sp = buffer.lastIndexOf(" ");
          if (sp > 15) {
            segments.push(buffer.slice(0, sp));
            buffer = buffer.slice(sp + 1);
          }
        }
        for (const seg of segments) {
          if (ctrl.signal.aborted) break;
          await synthAndEnqueue(seg, ctrl.signal);
          if (!spokeAny) {
            spokeAny = true;
            firstAudioMs = Date.now() - t0;
          }
        }
      }
      if (!ctrl.signal.aborted && buffer.trim()) {
        await synthAndEnqueue(buffer, ctrl.signal);
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        log("stream ERROR:", err.message);
        emitStatus("error", err.message);
      }
    }

    if (ctrl.signal.aborted) return; // barged in — interrupt() already tidied up
    genDone = true;
    startPlayback();

    const reply = full.trim();
    if (reply) {
      history.push({ role: "model", text: reply });
      emitTranscript("agent", reply);
      log(`reply "${reply}" | first audio in ${firstAudioMs || "-"}ms`);
    }
  }

  /** End-of-turn: transcribe -> stream reply. */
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
      log(`turn: captured ${captureSec}s -> STT "${transcript}" (${Date.now() - t0}ms)`);

      if (!transcript) {
        processing = false;
        return;
      }
      emitTranscript("user", transcript);
      history.push({ role: "user", text: transcript });

      processing = false;
      await respond();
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
        const tg = Date.now();
        const greetingHi = await ensureHindi(agent.greeting);
        history.push({ role: "model", text: greetingHi });
        emitTranscript("agent", greetingHi);
        log(`greeting ready in ${Date.now() - tg}ms: "${greetingHi}"`);
        await speakOnce(greetingHi);
        break;
      }

      case "media": {
        const payload = msg.media?.payload;
        if (!payload) return;
        const pcm = mulawBufferToPcm16(Buffer.from(payload, "base64"));
        const energy = rms(pcm);

        // Keep the rolling pre-roll window fresh at all times.
        const pushPreroll = () => {
          preroll.push(pcm);
          if (preroll.length > PREROLL_FRAMES) preroll.shift();
        };

        if (agentSpeaking) {
          // Only consider barge-in once audio is actually playing.
          if (firstFrameSent) {
            const bargeThreshold = Math.max(BARGEIN_MIN_RMS, noiseFloor * BARGEIN_FACTOR);
            if (Date.now() - agentSpeakStart > BARGEIN_GRACE_MS && energy > bargeThreshold) {
              bargeInCount++;
              if (bargeInCount >= BARGEIN_FRAMES) {
                log("barge-in — caller interrupted");
                emitStatus("bargein", "Caller interrupted the agent");
                interrupt();
                // Capture the caller from their very first word (pre-roll).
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
            userFrames.push(pcm); // keep trailing silence for a natural cutoff
            silenceMs += FRAME_MS;
            if (silenceMs >= END_SILENCE_MS) {
              if (speechMs >= MIN_SPEECH_MS) {
                await finalizeTurn();
              } else {
                resetCapture(); // too short — discard and keep listening
              }
            }
          } else {
            speechMs = 0;
          }
        }
        pushPreroll();
        break;
      }

      case "mark": {
        // Only honor the completion mark if we're still in the speaking state
        // (a barge-in may have already moved us to listening).
        if (msg.mark?.name === "agent-done" && agentSpeaking) {
          agentSpeaking = false;
          firstFrameSent = false;
          resetCapture();
        }
        break;
      }

      case "stop": {
        log("stream STOP (caller hung up / Twilio closed stream)");
        interrupt();
        emitStatus("ended", "Caller hung up / stream stopped");
        break;
      }
    }
  });

  ws.on("close", () => {
    interrupt();
    log("WebSocket closed");
    emitStatus("closed", "WebSocket closed");
  });
  ws.on("error", (e) => {
    interrupt();
    log("WS error:", e.message);
    emitStatus("error", `WS error: ${e.message}`);
  });
}
