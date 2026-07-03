# 🎙️ AI Telecaller — Hindi

An AI telecaller optimized for **flawless Hindi**. It places (or receives) phone
calls, understands the caller in Hindi, thinks with an LLM, and replies in a
natural Hindi voice — end to end.

| Layer | Provider | Why |
|-------|----------|-----|
| Speech-to-Text | **Sarvam** (Saarika) | Best-in-class Indian-language ASR |
| Text-to-Speech | **Sarvam** (Bulbul) | Natural, native Hindi voices |
| Conversation | **Google Gemini** | Fast, capable reasoning brain |
| Telephony | **Twilio** (Media Streams) | Real-time bidirectional call audio |

> Twilio's own `hi-IN` speech is weak, so we bypass it: raw call audio is piped
> to Sarvam for both understanding and speaking. That's what makes the Hindi
> sound native.

---

## Two ways to demo

1. **Browser demo** — no phone required. Open the dashboard, click **Start
   call**, hold the mic, and talk in Hindi. Great for a quick client demo.
2. **Real phone call** — the dashboard places an outbound Twilio call and the
   agent talks to a real phone. Requires a public tunnel (ngrok).

---

## Setup

```bash
npm install
cp .env.example .env      # then fill in your keys
npm start
```

Open **http://localhost:3000**.

### Environment variables (`.env`)

| Key | Description |
|-----|-------------|
| `SARVAM_API_KEY` | Sarvam subscription key (`sk_…`) |
| `SARVAM_TTS_SPEAKER` | Hindi voice: `anushka`, `manisha`, `vidya`, `arya`, `abhilash`… |
| `GEMINI_API_KEY` | Google Gemini API key |
| `GEMINI_MODEL` | Default `gemini-2.5-flash` |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` | From the Twilio console |
| `TWILIO_PHONE_NUMBER` | Your Twilio number (E.164) |
| `PUBLIC_URL` | Public HTTPS URL Twilio can reach (ngrok). Only needed for real calls |

> **Never commit `.env`.** It is git-ignored. Only `.env.example` is tracked.

---

## Making real phone calls

Twilio must reach this server over the public internet:

```bash
# 1. start the server
npm start

# 2. in another terminal, expose it
ngrok http 3000

# 3. put the https URL into .env
PUBLIC_URL=https://<your-id>.ngrok-free.app

# 4. restart the server, then use "Place call" in the dashboard
```

For **inbound** calls, point your Twilio number's Voice webhook to
`${PUBLIC_URL}/twiml`.

---

## How a call works

```
Caller ⇄ Twilio ──(μ-law 8kHz WS)──▶ /media
                                       │
                       VAD detects end of caller's turn
                                       │
                       μ-law → WAV → Sarvam STT (Hindi text)
                                       │
                              Gemini (Hindi reply)
                                       │
                       Sarvam TTS → μ-law → back to Twilio
```

Barge-in is supported: if the caller talks over the agent, playback is flushed
and the agent starts listening again.

---

## Project structure

```
server/
  index.js            HTTP + WebSocket entry point
  config.js           env loading + integration status
  agent/persona.js    Hindi telecaller system prompt & greeting
  services/
    sarvam.js         STT + TTS
    gemini.js         conversation
    twilio.js         outbound calls + TwiML
  call/
    mediaStream.js    real-time turn manager (VAD, barge-in)
    bus.js            live-event bus for the dashboard
  audio/mulaw.js      μ-law ⇄ PCM ⇄ WAV, resampling, VAD energy
public/               dashboard (config, browser demo, transcript)
```

## License

MIT
