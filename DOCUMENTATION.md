# AI Telecaller (Hindi/Hinglish) — Complete Project Documentation

> A real-time voice AI that places or receives phone calls and holds a natural
> spoken conversation in casual **Hinglish**, using Sarvam (speech), Google
> Gemini (brain), and Twilio (telephony). This document explains **what** it is,
> **how** it works, **why** each piece exists, the **inputs/outputs** at every
> stage, the **cost** to run it, and how to operate and troubleshoot it.

- **Repo:** `Chiranth-P/ai-telecaller-hindi` (private)
- **Runtime:** Node.js (ESM), no build step, no database
- **Entry point:** `server/index.js`
- **Language of the caller experience:** casual Hinglish (Hindi base + everyday English words), spoken in a native Indian voice

---

## Table of contents

1. [What it is & why it exists](#1-what-it-is--why-it-exists)
2. [High-level architecture](#2-high-level-architecture)
3. [The full call lifecycle (step by step, with I/O)](#3-the-full-call-lifecycle-step-by-step-with-io)
4. [The real-time engine internals](#4-the-real-time-engine-internals)
5. [Audio formats & conversions](#5-audio-formats--conversions)
6. [Every file, explained](#6-every-file-explained)
7. [External APIs — exact request/response shapes](#7-external-apis--exact-requestresponse-shapes)
8. [The server's own HTTP + WebSocket API](#8-the-servers-own-http--websocket-api)
9. [The dashboard (UI)](#9-the-dashboard-ui)
10. [Configuration (all environment variables)](#10-configuration-all-environment-variables)
11. [Setup & running](#11-setup--running)
12. [Cost to set up and run](#12-cost-to-set-up-and-run)
13. [Latency budget — where the time goes](#13-latency-budget--where-the-time-goes)
14. [Why it works (design rationale)](#14-why-it-works-design-rationale)
15. [When it works / when it fails (failure modes & fixes)](#15-when-it-works--when-it-fails-failure-modes--fixes)
16. [Security notes](#16-security-notes)
17. [Known limitations & future improvements](#17-known-limitations--future-improvements)
18. [Glossary](#18-glossary)

---

## 1. What it is & why it exists

**What:** An AI phone agent named **Priya** — a friendly front-desk receptionist.
When a call is connected, Priya greets the caller, listens, understands what they
say in Hindi/Hinglish, decides what to say with an LLM, and speaks back in a
natural Indian voice. It supports **barge-in** (you can talk over her and she
stops instantly) and streams her reply so she starts talking within a second or
so of you finishing.

**Why it exists — the core problem it solves:** Twilio's built-in `hi-IN`
speech-to-text and text-to-speech are weak and sound robotic/inaccurate for
Indian languages. This project **bypasses Twilio's speech entirely**: Twilio is
used *only* as a dumb real-time audio pipe (Media Streams), and the raw call
audio is routed to **Sarvam AI** (an India-first speech company) for both
understanding (Saarika STT) and speaking (Bulbul TTS). That is what makes the
Hindi sound native instead of robotic.

**The three pillars:**

| Layer | Provider / Model | Role |
|-------|------------------|------|
| Speech-to-Text (STT / ASR) | **Sarvam — Saarika** | Turn caller's Hindi audio into text |
| Conversation brain (LLM) | **Google Gemini 2.5 Flash** | Decide what to say next |
| Text-to-Speech (TTS) | **Sarvam — Bulbul** | Turn Priya's text into natural Hindi voice |
| Translation (support) | **Sarvam — Mayura** | Translate fixed English config → Hindi when needed |
| Telephony transport | **Twilio Media Streams** | Real-time bidirectional call audio (μ-law 8 kHz) |
| Public tunnel | **Cloudflare Tunnel** (free) | Expose the local server to Twilio over HTTPS/WSS |

---

## 2. High-level architecture

```
                       ┌──────────────────────────────────────────────┐
                       │                Your machine                   │
                       │                                               │
  ☎️  Caller           │   Node server (server/index.js)  :3000        │
   │                   │   ┌───────────────┐   ┌────────────────────┐  │
   │ voice             │   │ Express HTTP  │   │ WebSocketServer     │  │
   ▼                   │   │  /twiml       │   │  /media (per call)  │  │
┌──────┐   PSTN /      │   │  /api/call    │   │  handleMediaStream  │  │
│Twilio│◀──SIP────────▶│   │  /api/models  │   │  (VAD, barge-in,    │  │
│      │               │   │  dashboard    │   │   streaming turn)   │  │
└──┬───┘               │   └──────┬────────┘   └─────────┬──────────┘  │
   │  μ-law 8kHz         │          │                      │             │
   │  WebSocket          │          │        ┌─────────────┼───────────┐ │
   │  (Media Streams)    │          │        ▼             ▼           ▼ │
   └────────────────────▶│      Cloudflare  Sarvam STT  Gemini   Sarvam │
        via Cloudflare   │        Tunnel    (Saarika)  (2.5 Flash) TTS  │
        Tunnel (WSS)     │      (public URL) ──────── external APIs ─── │
                       └──────────────────────────────────────────────┘
```

- **Twilio** connects the phone call and opens a **WebSocket** to our `/media`
  endpoint, streaming the caller's microphone audio as base64 μ-law frames and
  playing back whatever audio frames we send it.
- **Cloudflare Tunnel** gives our local server a public `https://…trycloudflare.com`
  address so Twilio (on the public internet) can reach it. The WebSocket runs
  over `wss://` on the same host.
- **Sarvam** and **Gemini** are called as normal cloud REST APIs from the server.

There is **no database**. All call state (conversation history, VAD state) lives
in memory for the duration of a single WebSocket connection.

---

## 3. The full call lifecycle (step by step, with I/O)

### 3.1 Placing the call (outbound)

1. User enters a phone number in the dashboard and clicks **📞 Place call**.
2. Browser → `POST /api/call { to: "+9198XXXXXXXX" }`.
3. Server validates E.164 format, then calls **Twilio REST**: `calls.create({ to, from, url: "${PUBLIC_URL}/twiml" })`.
   - **Input to Twilio:** destination number, our Twilio caller ID, and the
     webhook URL Twilio should fetch when the call connects.
   - **Output:** a Call SID, returned to the browser.

### 3.2 Twilio fetches instructions (TwiML)

4. When the callee picks up, Twilio makes `POST ${PUBLIC_URL}/twiml`.
5. Server returns **TwiML** that tells Twilio to open a media stream to us:

```xml
<Response>
  <Connect>
    <Stream url="wss://<host>/media"/>
  </Connect>
</Response>
```

- The `<host>` is taken from the **request's `Host` header** (see
  `buildStreamTwiml(req)`), so it always matches whatever public host Twilio
  used — this prevents the tunnel-URL drift that caused "application error"
  failures. (Falls back to `PUBLIC_URL` if there is no request.)

### 3.3 The media stream (the real-time loop)

6. Twilio opens a **WebSocket** to `wss://<host>/media`. `handleMediaStream(ws)`
   takes over for this call. Twilio sends JSON events:
   - `connected` → handshake
   - `start` → `{ streamSid, callSid, … }`; **we greet first**.
   - `media` → `{ media: { payload: <base64 μ-law 20ms frame> } }` — the caller's audio, ~50 frames/second.
   - `mark` → echoed back to us when Twilio finishes playing an audio marker we sent.
   - `stop` → the caller hung up.

7. **Greeting (agent speaks first).** On `start`, the server:
   - Ensures the greeting text is Hindi (`ensureHindi`),
   - Synthesizes it with Sarvam TTS,
   - Streams the resulting μ-law frames back to Twilio at real time (one 20 ms
     frame per tick), then sends a `mark` named `agent-done`.

8. **Caller speaks.** Every 20 ms Twilio sends a `media` frame. The engine:
   - Decodes μ-law → PCM16, computes RMS energy,
   - Runs **VAD** (voice-activity detection) with an **adaptive noise floor**,
   - Keeps a **~300 ms pre-roll** buffer so the caller's first syllable is never clipped,
   - Detects **end-of-turn** after ~500 ms of trailing silence.

9. **End of caller's turn → the AI pipeline (the "op" per turn):**
   - **STT (input: WAV, output: text):** captured PCM → WAV → **Sarvam Saarika** → Hindi transcript.
   - **LLM (input: system prompt + history, output: streamed text):** transcript
     appended to history → **Gemini 2.5 Flash** (streaming, thinking disabled) →
     Hinglish reply, token by token.
   - **TTS (input: text sentence, output: audio):** as each sentence of the
     reply completes, it is sent to **Sarvam Bulbul** → μ-law frames →
     appended to a continuous playback queue that is already draining to Twilio.
   - This is a **pipeline**: Priya starts speaking sentence 1 while Gemini is
     still writing sentence 2. That is the biggest latency win.

10. **Barge-in.** If the caller talks over Priya (sustained speech above the
    barge-in threshold for ~100 ms, after a 350 ms grace window), the engine:
    - **Aborts** the in-flight Gemini + TTS requests (AbortController),
    - Sends Twilio a `clear` event to **flush** its playback buffer,
    - Starts capturing the caller from their first word (using the pre-roll).

11. **Hang up.** Twilio sends `stop`; we tear down and stop everything.

### 3.4 Inputs / outputs at a glance

| Stage | Input | Output |
|-------|-------|--------|
| Place call | `{ to }` (E.164) | Twilio Call SID |
| TwiML | HTTP request (Host header) | `<Connect><Stream>` XML |
| Media (in) | base64 μ-law 8 kHz, 20 ms frames | — |
| VAD | PCM16 frames + RMS energy | end-of-turn signal |
| STT | WAV (PCM16, 8 kHz mono) | Hindi transcript string |
| LLM | system prompt + message history | Hinglish reply text (streamed) |
| TTS | reply sentence (text) | WAV → μ-law frames |
| Media (out) | μ-law frames + `mark`/`clear` | — |

---

## 4. The real-time engine internals

All of this lives in `server/call/mediaStream.js`. It is the heart of the project.

### 4.1 Voice-activity detection (VAD) & endpointing

Twilio frames are 20 ms @ 8 kHz = 160 samples. Per frame we compute **RMS energy**
(0–1). Tunable constants:

| Constant | Value | Meaning |
|----------|-------|---------|
| `PREROLL_FRAMES` | 15 (~300 ms) | audio kept *before* speech is detected, so the first syllable isn't clipped |
| `END_SILENCE_MS` | 500 | trailing silence that ends the caller's turn (snappy) |
| `MIN_SPEECH_MS` | 250 | ignore blips shorter than this (coughs, clicks) |
| `ONSET_FRAMES` | 2 | consecutive loud frames needed to confirm speech started |
| `SPEECH_FACTOR` | 3.0 | speech energy must exceed `noiseFloor × 3.0` … |
| `MIN_SPEECH_RMS` | 0.012 | … and this absolute floor, so pure silence never counts |
| `NOISE_EMA` | 0.05 | how fast the adaptive noise floor tracks the line |

**Adaptive noise floor:** instead of a fixed loudness threshold (which fails on
noisy or quiet lines), the engine continuously estimates background noise with an
exponential moving average and sets the speech threshold relative to it. Soft
speech isn't missed; line hiss doesn't false-trigger.

**Pre-roll ring buffer:** the last ~300 ms of frames are always retained. When
speech is finally detected, those retained frames are prepended to the capture —
so the STT never receives a clipped word (the #1 cause of garbage transcripts).

### 4.2 Barge-in

| Constant | Value | Meaning |
|----------|-------|---------|
| `BARGEIN_FRAMES` | 5 (~100 ms) | sustained speech over the agent triggers an interrupt |
| `BARGEIN_FACTOR` | 4.5 | must be clearly louder than the noise floor … |
| `BARGEIN_MIN_RMS` | 0.03 | … and this absolute floor, to ignore line echo |
| `BARGEIN_GRACE_MS` | 350 | ignore "barge-in" in the first 350 ms of agent audio |

The grace window + higher relative threshold stop the agent from "cutting itself
off" on line echo. On a real barge-in the engine aborts generation, flushes
Twilio's buffer, and immediately starts capturing the caller.

### 4.3 Paced, streaming playback

The old design *blasted* the entire reply into Twilio's buffer at once — which
made barge-in fight a buffer it couldn't see. The current design keeps a
**continuous playback queue** drained by a single 20 ms timer (`startPlayback`):

- Each synthesized sentence appends its μ-law frames to `playQueue`.
- The timer sends exactly one frame per 20 ms (real-time).
- When generation is finished **and** the queue is empty, it sends the
  `agent-done` mark. Twilio echoes that mark once the caller has actually heard
  everything — that echo is our cue to resume listening (so we never hear our own
  audio tail).
- Barge-in / hang-up call `interrupt()`, which aborts generation, clears the
  timer, empties the queue, and tells Twilio to flush.

### 4.4 The streaming reply (`respond()`)

1. `generateReplyStream()` yields Gemini text deltas.
2. Deltas accumulate in a buffer; each **complete sentence** (`। . ? !`) is sent
   to TTS immediately. To get the very first audio out fast, if no sentence has
   been spoken yet and the buffer exceeds ~55 chars, it flushes at the last space.
3. Each sentence → `synthAndEnqueue()` → Sarvam TTS → frames appended to the
   live queue (which is already playing).
4. On completion, the full reply is pushed to history and emitted to the
   dashboard transcript.

---

## 5. Audio formats & conversions

Everything in `server/audio/mulaw.js` (zero native dependencies — pure JS).

| Format | Where | Notes |
|--------|-------|-------|
| **G.711 μ-law, 8 kHz mono, 20 ms frames (160 bytes)** | Twilio ⇄ server | base64-encoded inside JSON WebSocket messages |
| **PCM16 (Int16Array)** | internal | what VAD, RMS, and resampling operate on |
| **WAV (PCM16 container)** | STT input | Sarvam Saarika wants a WAV file upload |
| **WAV (from Sarvam TTS)** | TTS output | decoded to PCM16, resampled to 8 kHz if needed, re-encoded to μ-law |

Key helpers:
- `mulawDecodeSample` / `mulawEncodeSample` — G.711 μ-law codec (lookup-table based).
- `mulawBufferToPcm16` / `pcm16ToMulawBuffer` — bulk convert.
- `pcm16ToWav` / `wavToPcm16` — WAV container read/write (chunk-tolerant parser).
- `resamplePcm16` — linear resampler between arbitrary rates.
- `rms` — normalized energy for VAD.

Sarvam TTS is requested at `speech_sample_rate: 8000` for calls (matches
telephony), or `22050` for the browser demo (higher quality on a laptop speaker).

---

## 6. Every file, explained

```
server/
  index.js            HTTP + WebSocket entry point; wires all routes & the /media upgrade
  config.js           loads .env, validates keys, exposes integration status
  models.js           runtime-selectable Sarvam model versions + TTS voice (live switch)
  agent/
    persona.js        Priya's system prompt + greeting (receptionist, Hinglish)
  services/
    sarvam.js         Saarika STT, Bulbul TTS, Mayura translate, ensureHindi()
    gemini.js         generateReply() + generateReplyStream() (SSE), Hinglish directive
    twilio.js         placeCall() (outbound) + buildStreamTwiml(req) (host-header based)
  call/
    mediaStream.js    the real-time turn manager: VAD, pre-roll, barge-in, streaming pipeline
    bus.js            tiny EventEmitter so the dashboard can watch live call events (SSE)
  audio/
    mulaw.js          μ-law ⇄ PCM ⇄ WAV, resampling, RMS energy
public/
  index.html          dashboard markup (model switcher, agent editor, demos, transcript)
  app.js              dashboard logic (fetch APIs, mic capture, SSE transcript)
  styles.css          dashboard styling
start.sh              one command: tunnel + server on the same port, writes PUBLIC_URL
.env / .env.example   configuration (secrets; .env is git-ignored)
README.md             quick start
DOCUMENTATION.md      this file
```

---

## 7. External APIs — exact request/response shapes

### 7.1 Sarvam Saarika — Speech-to-Text (`POST https://api.sarvam.ai/speech-to-text`)
- **Headers:** `api-subscription-key: <SARVAM_API_KEY>`
- **Body:** `multipart/form-data` → `file` = WAV blob, `model` = e.g. `saarika:v2.5`, `language_code` = `hi-IN`
- **Response:** `{ "transcript": "…", "language_code": "hi-IN" }`

### 7.2 Sarvam Bulbul — Text-to-Speech (`POST https://api.sarvam.ai/text-to-speech`)
- **Body (JSON):**
  ```json
  {
    "text": "जी बिल्कुल sir, appointment book कर देती हूँ।",
    "target_language_code": "hi-IN",
    "speaker": "anushka",
    "model": "bulbul:v2",
    "speech_sample_rate": 8000,
    "enable_preprocessing": true
  }
  ```
- **Response:** `{ "audios": ["<base64 WAV>", …] }` (one per text chunk)
- `enable_preprocessing: true` is what lets Bulbul pronounce mixed Hinglish
  (Devanagari + Roman English words) cleanly.

### 7.3 Sarvam Mayura — Translate (`POST https://api.sarvam.ai/translate`)
- **Body:** `{ input, source_language_code, target_language_code, model }`
- **Response:** `{ "translated_text": "…" }`
- Used only to convert fixed English config text to Hindi (`ensureHindi`), with
  an in-memory cache so a phrase is translated at most once. *The greeting is now
  pre-written in Hinglish so it bypasses this and is spoken as-is.*

### 7.4 Google Gemini — conversation
- **Non-streaming:** `POST …/models/gemini-2.5-flash:generateContent?key=…`
- **Streaming:** `POST …/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=…`
  (Server-Sent Events: `data: {json}\n\n`)
- **Body:**
  ```json
  {
    "systemInstruction": { "parts": [{ "text": "<persona + Hinglish directive>" }] },
    "contents": [ { "role": "user|model", "parts": [{ "text": "…" }] } ],
    "generationConfig": {
      "temperature": 0.85,
      "maxOutputTokens": 120,
      "topP": 0.95,
      "thinkingConfig": { "thinkingBudget": 0 }
    },
    "safetySettings": [ … BLOCK_ONLY_HIGH … ]
  }
  ```
- `thinkingConfig.thinkingBudget: 0` disables Gemini 2.5's "thinking" phase —
  this cut ~1 second of pre-answer latency (time-to-first-token dropped from
  ~1.66 s to ~0.7 s).

---

## 8. The server's own HTTP + WebSocket API

| Method & path | Purpose | Request | Response |
|---------------|---------|---------|----------|
| `GET /api/health` | integration status | — | `{ ok, integrations: { sarvam, gemini, twilio, publicUrl } }` |
| `GET /api/models` | list + current Sarvam models/voices | — | `{ available, speakerOptions, current }` |
| `POST /api/models` | switch model/voice live | `{ stt?, tts?, translate?, speaker? }` | updated `{ available, speakerOptions, current }` |
| `GET /api/agent` | get persona | — | `{ name, systemPrompt, greeting }` |
| `POST /api/agent` | edit persona | `{ name?, systemPrompt?, greeting? }` | updated agent |
| `POST /api/call` | place outbound call | `{ to }` (E.164) | `{ ok, sid, to, from }` |
| `GET \| POST /twiml` | Twilio webhook | Twilio request | `<Connect><Stream>` XML |
| `POST /api/web-demo` | browser demo turn | `{ audioBase64, history }` | `{ transcript, reply, audioBase64, history }` |
| `GET /api/web-demo/greeting` | browser demo greeting | — | `{ reply, audioBase64, history }` |
| `GET /api/events` | live call events | — | **SSE** stream of `{type:'transcript'\|'status', …}` |
| `WS /media` | Twilio Media Stream | Twilio WS events | our `media`/`mark`/`clear` events |

---

## 9. The dashboard (UI)

Served statically from `public/`. Cards:

1. **Sarvam models** — three dropdowns (Saarika / Bulbul / Mayura) + a **Voice**
   picker that adapts to the selected Bulbul version (v2 has 7 voices, v3/v3-beta
   share 26). Switching fires `POST /api/models` and takes effect on the next
   turn — no restart.
2. **Agent** — edit Priya's name, greeting, and system prompt live.
3. **Browser demo** — no phone needed: click **Start call**, hold **🎤 Hold to
   talk**, speak Hindi; audio is sent to `/api/web-demo` and the reply plays back.
   Great for a quick client demo without Twilio.
4. **Phone call** — place a real Twilio call to any number.
5. **Live transcript** — Server-Sent-Events feed of user/agent lines and status.

---

## 10. Configuration (all environment variables)

From `.env` (copy from `.env.example`, never commit):

| Key | Required | Default | Purpose |
|-----|----------|---------|---------|
| `PORT` | no | `3000` | server port |
| `PUBLIC_URL` | for phone calls | — | public HTTPS base Twilio can reach (tunnel URL). Auto-written by `start.sh` |
| `SARVAM_API_KEY` | yes | — | Sarvam key (`sk_…`) |
| `SARVAM_STT_MODEL` | no | `saarika:v2.5` | default STT model |
| `SARVAM_TTS_MODEL` | no | `bulbul:v2` | default TTS model |
| `SARVAM_TTS_SPEAKER` | no | `anushka` | default voice |
| `GEMINI_API_KEY` | yes | — | Google Gemini key |
| `GEMINI_MODEL` | no | `gemini-2.5-flash` | LLM model id |
| `TWILIO_ACCOUNT_SID` | for calls | — | Twilio account SID (`AC…`) |
| `TWILIO_AUTH_TOKEN` | for calls | — | Twilio auth token |
| `TWILIO_PHONE_NUMBER` | for calls | — | your Twilio caller ID (E.164) |

`config.js` treats placeholder values (`your_…`, `xxx`, empty) as **not set**, so
the health endpoint honestly reports which integrations are live.

---

## 11. Setup & running

### One-time
```bash
npm install
cp .env.example .env     # fill in SARVAM_API_KEY, GEMINI_API_KEY, Twilio creds
```

### Browser demo only (no phone, no tunnel)
```bash
npm start
# open http://localhost:3000 → Browser demo card
```

### Real phone calls (recommended: use the script)
```bash
./start.sh
# starts a Cloudflare tunnel → writes PUBLIC_URL into .env → boots the server
# open http://localhost:3000 → Phone call card → Place call
```

**Why `start.sh` exists:** the #1 operational failure ("we're sorry, an
application error has occurred, goodbye") happens when the tunnel and
`PUBLIC_URL` point at **different ports**, so Twilio's webhook hits a dead
address. `start.sh` launches the tunnel and server on the **same** port and
writes the live tunnel URL into `.env` automatically, so they can never drift.
Combined with host-header-based TwiML, the media-stream URL is always correct.

> Cloudflare "quick tunnels" get a **new random hostname every restart**. Always
> start with `./start.sh` (or re-run it) rather than hand-starting a tunnel.

---

## 12. Cost to set up and run

> **Important:** provider prices change and vary by region/plan. Cloudflare
> (free) and Gemini figures are firm; **Sarvam and Twilio-India per-minute rates
> below are approximate — confirm on their current pricing pages before quoting a
> client.** Treat these as a cost *model*, not a bill.

### 12.1 Fixed / setup costs

| Item | Cost |
|------|------|
| Cloudflare Tunnel (quick tunnel) | **Free** |
| Node.js / this codebase | **Free** (open source, MIT) |
| Twilio phone number (rental) | **~$1–15 / month** depending on country & type (a US local number is ~$1.15/mo; Indian numbers require regulatory bundle/KYC and cost more) |
| Sarvam account | Free to create; **pay-as-you-go credits** |
| Gemini API | Free tier available; then pay-as-you-go |

### 12.2 Per-call (variable) costs — the cost model

A call's cost is the sum of four metered things:

1. **Twilio voice minutes** — billed per minute of connected call. Outbound to
   Indian mobiles is the dominant cost, roughly **$0.10–0.15 / min** (verify).
   Media Streams themselves add **no extra fee**.
2. **Sarvam STT (Saarika)** — billed per unit of audio processed (≈ per minute of
   speech). *Approximate — confirm current rate.*
3. **Sarvam TTS (Bulbul)** — billed per character synthesized. Replies are short
   (1–2 sentences), so this is small. *Approximate — confirm current rate.*
4. **Gemini 2.5 Flash** — billed per token. Roughly **$0.30 / 1M input tokens**
   and **$2.50 / 1M output tokens** (standard tier). A turn uses ~500–1,500 input
   tokens (system prompt + history) and ~30–60 output tokens → **a fraction of a
   cent per turn**; a whole call is typically **under $0.02 of Gemini**.

### 12.3 Worked example — a 3-minute call, ~8 turns

| Component | Basis | Est. cost |
|-----------|-------|-----------|
| Twilio voice | 3 min × ~$0.12/min | ~$0.36 |
| Sarvam STT | ~2 min of caller speech | ~a few cents *(verify)* |
| Sarvam TTS | ~600 characters spoken | ~a few cents *(verify)* |
| Gemini | ~8 turns, short replies | ~$0.01–0.02 |
| Cloudflare tunnel | — | $0.00 |
| **Total** | | **≈ $0.40–0.50 per 3-min call** (dominated by Twilio voice minutes) |

**Takeaways:**
- **Telephony (Twilio voice minutes) is the biggest cost**, not the AI.
- **The AI brain (Gemini) is nearly free** thanks to short replies + Flash + no thinking.
- For a **browser demo** (no phone), there are **no Twilio costs at all** — only
  Sarvam STT/TTS + a bit of Gemini.
- To cut cost further: use a cheaper telephony route/number, keep replies short
  (already enforced at 120 output tokens), and use `saarika:flash`/`bulbul:v2`.

---

## 13. Latency budget — where the time goes

After the caller stops talking, "dead air" before Priya replies breaks down as:

| Stage | Approx. time | Notes |
|-------|-------------|-------|
| End-of-turn silence (VAD) | ~500 ms | `END_SILENCE_MS`; lower = snappier but riskier |
| Sarvam STT | ~0.3–0.9 s | audio → transcript |
| Gemini first token | ~0.7 s | with thinking **disabled** (was ~1.66 s) |
| Sarvam TTS (first sentence) | ~0.4–0.8 s | only the first sentence blocks first audio |
| **First audio out** | **~2 s** | the rest of the reply streams while she talks |

**How it was made fast:**
- **Stream Gemini + speak per sentence** — Priya starts on sentence 1 while
  sentence 2 is still being written (pipeline, not wait-for-everything).
- **Disabled Gemini "thinking"** — removed ~1 s of pre-answer delay.
- **Shorter replies** (`maxOutputTokens: 120`) and **500 ms endpointing**.
- **Barge-in aborts** in-flight LLM/TTS so interruption is instant.

**Honest floor:** STT → LLM → TTS **in series** with these cloud (batch) APIs
bottoms out around **1.5–2 s**. True sub-second would require bidirectional
*streaming* STT/TTS, which Sarvam's current batch endpoints don't provide.

---

## 14. Why it works (design rationale)

- **Twilio as a dumb pipe.** By using Media Streams instead of Twilio's `<Gather>`
  speech, we get raw audio and can send it to a far better Indian-language engine.
- **Sarvam for Indian speech.** Saarika/Bulbul are trained India-first, so both
  understanding and voice sound native — the whole reason this project exists.
- **Gemini 2.5 Flash for the brain.** Fast, cheap, good at casual multilingual
  chat; with thinking off it's low-latency.
- **In-memory, single-connection state.** No DB needed for a live call; simpler
  and faster. History is a plain array per WebSocket.
- **Host-header TwiML + `start.sh`.** Eliminates the tunnel/port drift class of
  failures structurally, not by hand.
- **Pre-roll + adaptive VAD + streaming playback.** These three are what make the
  listening/interruption feel human instead of "blast-and-guess."

---

## 15. When it works / when it fails (failure modes & fixes)

| Symptom | Cause | Fix |
|---------|-------|-----|
| **"We're sorry, an application error has occurred, goodbye"** | Tunnel / `PUBLIC_URL` point at the **wrong port** (server is 3000; a stray `cloudflared --url http://localhost:8000` was running), so Twilio's webhook hits a dead address | Use `./start.sh`; it puts tunnel + server on the same port and writes `PUBLIC_URL`. Verify with `curl <PUBLIC_URL>/api/health`. |
| **Total silence on the call** | Media stream connected but no audio played, or greeting TTS failed | Check server logs for `TTS failed`; confirm `SARVAM_API_KEY` is valid |
| **Twilio error 30044** (media stream WS failure) | tunnel unstable / WS couldn't establish | restart the tunnel (`start.sh`), confirm `wss://<host>/media` reachable |
| **Garbage / empty transcripts** | word onsets were clipped, or wrong language | pre-roll fixes onsets; ensure `language_code: hi-IN`; try `saarika:v2.5` |
| **Agent cuts itself off** | barge-in firing on line echo | raise `BARGEIN_MIN_RMS` / `BARGEIN_FACTOR` / `BARGEIN_GRACE_MS` |
| **Long dead air before reply** | Gemini thinking on, or replies too long | ensure `thinkingBudget: 0`; keep `maxOutputTokens` low |
| **TTS error on voice** | selected a v2 voice on a v3 model (or vice-versa) | `models.js` auto-swaps to a compatible voice; pick from the Voice dropdown |
| **Health shows integration ❌** | key missing or placeholder | fill real values in `.env`, restart |

**Diagnosing tunnel drift:** compare `ps aux | grep cloudflared` (which port it
forwards to) with the listening server (`lsof -iTCP:3000 -sTCP:LISTEN`) and make
sure `PUBLIC_URL` matches the **live** tunnel hostname.

---

## 16. Security notes

- **Secrets** live only in `.env`, which is **git-ignored**. Only `.env.example`
  (placeholders) is committed. Never commit real keys.
- **Cloudflare quick tunnel** exposes your local server publicly for the tunnel's
  lifetime — anyone with the URL can hit `/api/*`. This is fine for a demo; for
  production, put auth in front and use a stable, access-controlled tunnel.
- **Single-tenant demo scope:** no auth on the dashboard or APIs. Don't run it on
  an untrusted network without adding access control.
- **Twilio auth token** grants full account access — treat it like a password.

---

## 17. Known limitations & future improvements

- **Latency floor ~2 s** due to batch (non-streaming) STT/TTS. A streaming
  speech provider would enable near-instant responses.
- **Greeting TTS runs fresh each call** (~1.4 s to first word). Pre-synthesizing
  the greeting audio at startup would make the first word land almost instantly.
- **No persistence** — call history is lost when the WS closes. Add a DB/logging
  layer for analytics, recordings, or CRM.
- **Single voice/persona at a time** — global in-memory config; a multi-tenant
  version would key config per call.
- **No inbound-call auto-config** — for inbound, point the Twilio number's Voice
  webhook at `${PUBLIC_URL}/twiml` manually.
- **VAD is energy-based** — robust and cheap, but a neural VAD would handle very
  noisy lines better.

---

## 18. Glossary

- **STT / ASR** — Speech-to-Text / Automatic Speech Recognition (Sarvam Saarika).
- **TTS** — Text-to-Speech (Sarvam Bulbul).
- **LLM** — Large Language Model (Gemini 2.5 Flash), the conversation brain.
- **VAD** — Voice-Activity Detection; deciding when the caller is speaking.
- **Endpointing** — deciding when the caller has *finished* their turn.
- **Barge-in** — the caller interrupting the agent mid-sentence.
- **Pre-roll** — audio retained from just *before* speech was detected.
- **μ-law (mu-law / G.711)** — the 8 kHz telephony audio codec Twilio uses.
- **Media Streams** — Twilio's feature that pipes raw call audio over a WebSocket.
- **TwiML** — Twilio Markup Language; XML instructions Twilio fetches for a call.
- **SSE** — Server-Sent Events; one-way streaming used for Gemini + the dashboard feed.
- **E.164** — international phone number format, e.g. `+9198XXXXXXXX`.

---

*Generated as living documentation for the AI Telecaller (Hindi/Hinglish) project.
Constants and behavior reflect the code in `server/` at the time of writing;
if you change VAD/latency tuning in `mediaStream.js` or models in `models.js`,
update the relevant tables here.*
