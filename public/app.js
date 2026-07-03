// ─────────────────────────────────────────────────────────────
// Dashboard client: agent config, browser voice demo, phone calls,
// and a live transcript fed by Server-Sent Events.
// ─────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

// ---------- Health ----------
async function loadHealth() {
  try {
    const res = await fetch("/api/health");
    const { integrations } = await res.json();
    const chips = [
      ["Sarvam", integrations.sarvam],
      ["Gemini", integrations.gemini],
      ["Twilio", integrations.twilio],
      ["Public URL", integrations.publicUrl],
    ];
    $("health").innerHTML = chips
      .map(
        ([name, ok]) =>
          `<span class="chip ${ok ? "ok" : "bad"}">${ok ? "●" : "○"} ${name}</span>`
      )
      .join("");
  } catch {
    $("health").innerHTML = `<span class="chip bad">server offline</span>`;
  }
}

// ---------- Sarvam model switcher ----------
function makeField(label, key, options, selected) {
  const opts = options
    .map((o) => `<option value="${o}" ${o === selected ? "selected" : ""}>${o}</option>`)
    .join("");
  return `<div class="model-field"><label>${label}</label><select data-key="${key}">${opts}</select></div>`;
}

async function loadModels() {
  try {
    const { available, speakerOptions, current } = await (
      await fetch("/api/models")
    ).json();
    const row = $("modelRow");
    row.innerHTML =
      makeField(available.stt.label, "stt", available.stt.options, current.stt) +
      makeField(available.tts.label, "tts", available.tts.options, current.tts) +
      makeField(
        `Voice · ${current.tts.startsWith("bulbul:v3") ? "v3" : "v2"} (${speakerOptions.length})`,
        "speaker",
        speakerOptions,
        current.speaker
      ) +
      makeField(
        available.translate.label,
        "translate",
        available.translate.options,
        current.translate
      );

    row.querySelectorAll("select").forEach((sel) => {
      sel.onchange = async () => {
        await fetch("/api/models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ [sel.dataset.key]: sel.value }),
        });
        const n = $("modelNote");
        n.textContent = `✓ now using ${sel.value}`;
        n.className = "note ok";
        setTimeout(() => (n.textContent = ""), 2500);
        // Switching the TTS model changes the available voices — rebuild.
        if (sel.dataset.key === "tts") loadModels();
      };
    });
  } catch {
    $("modelRow").innerHTML =
      '<span class="muted small">Could not load models (is the server running?)</span>';
  }
}

// ---------- Agent config ----------
async function loadAgent() {
  const a = await (await fetch("/api/agent")).json();
  $("agentName").value = a.name || "";
  $("agentGreeting").value = a.greeting || "";
  $("agentPrompt").value = a.systemPrompt || "";
}
$("saveAgent").onclick = async () => {
  const body = {
    name: $("agentName").value,
    greeting: $("agentGreeting").value,
    systemPrompt: $("agentPrompt").value,
  };
  await fetch("/api/agent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const n = $("agentSaved");
  n.textContent = "Saved ✓";
  n.className = "note ok";
  setTimeout(() => (n.textContent = ""), 2000);
};

// ---------- Transcript ----------
const transcript = $("transcript");
function addBubble(who, text) {
  const empty = transcript.querySelector(".empty");
  if (empty) empty.remove();
  const div = document.createElement("div");
  div.className = `bubble ${who}`;
  const label = who === "user" ? "You" : who === "agent" ? "Agent" : "System";
  div.innerHTML = `<span class="who">${label}</span>${escapeHtml(text)}`;
  transcript.appendChild(div);
  transcript.scrollTop = transcript.scrollHeight;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}
$("clearLog").onclick = () => {
  transcript.innerHTML = '<div class="empty">No messages yet.</div>';
};
transcript.innerHTML = '<div class="empty">No messages yet.</div>';

// ---------- Live events (phone calls) via SSE ----------
function connectEvents() {
  const es = new EventSource("/api/events");
  es.onmessage = (e) => {
    try {
      const evt = JSON.parse(e.data);
      if (evt.type === "transcript") addBubble(evt.who, evt.text);
      else if (evt.type === "status") addBubble("system", `[${evt.status}] ${evt.detail || ""}`);
    } catch {}
  };
  es.onerror = () => {
    /* browser auto-reconnects */
  };
}
connectEvents();

// ---------- Phone call ----------
$("callBtn").onclick = async () => {
  const to = $("toNumber").value.trim();
  const n = $("callResult");
  n.textContent = "Placing call…";
  n.className = "note";
  try {
    const res = await fetch("/api/call", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Call failed");
    n.textContent = `Calling ${data.to} … (SID ${data.sid.slice(0, 10)}…)`;
    n.className = "note ok";
  } catch (err) {
    n.textContent = err.message;
    n.className = "note err";
  }
};

// ---------- Browser voice demo ----------
let demoHistory = [];
let audioCtx = null;
let mediaStream = null;
let sourceNode = null;
let processor = null;
let recording = false;
let recordedChunks = [];
let recordSampleRate = 16000;

const player = $("player");
const demoStatus = $("demoStatus");
function setStatus(text, cls = "") {
  demoStatus.textContent = text;
  demoStatus.className = "status-pill " + cls;
}

$("startDemo").onclick = async () => {
  setStatus("connecting…", "busy");
  try {
    const res = await fetch("/api/web-demo/greeting");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Greeting failed");
    demoHistory = data.history;
    addBubble("agent", data.reply);
    await playBase64Wav(data.audioBase64);
    $("micBtn").disabled = false;
    $("endDemo").disabled = false;
    $("startDemo").disabled = true;
    setStatus("connected — hold the mic to talk", "live");
  } catch (err) {
    setStatus("error: " + err.message);
  }
};

$("endDemo").onclick = () => {
  stopMic();
  demoHistory = [];
  $("micBtn").disabled = true;
  $("endDemo").disabled = true;
  $("startDemo").disabled = false;
  setStatus("idle");
};

// Push-to-talk: hold the button (mouse or touch) to record.
const micBtn = $("micBtn");
micBtn.addEventListener("mousedown", startRecording);
micBtn.addEventListener("touchstart", (e) => {
  e.preventDefault();
  startRecording();
});
["mouseup", "mouseleave"].forEach((ev) =>
  micBtn.addEventListener(ev, stopRecording)
);
micBtn.addEventListener("touchend", (e) => {
  e.preventDefault();
  stopRecording();
});

async function startRecording() {
  if (recording || micBtn.disabled) return;
  recording = true;
  recordedChunks = [];
  micBtn.classList.add("recording");
  micBtn.textContent = "● Recording…";
  setStatus("listening…", "busy");

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    recordSampleRate = audioCtx.sampleRate;
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    processor = audioCtx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (e) => {
      if (!recording) return;
      recordedChunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    };
    sourceNode.connect(processor);
    processor.connect(audioCtx.destination);
  } catch (err) {
    recording = false;
    micBtn.classList.remove("recording");
    micBtn.textContent = "🎤 Hold to talk";
    setStatus("mic error: " + err.message);
  }
}

async function stopRecording() {
  if (!recording) return;
  recording = false;
  micBtn.classList.remove("recording");
  micBtn.textContent = "🎤 Hold to talk";

  const chunks = recordedChunks;
  const srcRate = recordSampleRate;
  stopMic();

  const total = chunks.reduce((n, c) => n + c.length, 0);
  if (total < srcRate * 0.3) {
    setStatus("too short — hold longer", "live");
    return;
  }

  // Merge + downsample to 16kHz + encode WAV.
  const merged = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }
  const wavBlob = encodeWav(downsample(merged, srcRate, 16000), 16000);
  const b64 = await blobToBase64(wavBlob);

  setStatus("thinking…", "busy");
  try {
    const res = await fetch("/api/web-demo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audioBase64: b64, history: demoHistory }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Pipeline failed");
    if (!data.transcript) {
      setStatus("didn't catch that — try again", "live");
      return;
    }
    demoHistory = data.history;
    addBubble("user", data.transcript);
    addBubble("agent", data.reply);
    await playBase64Wav(data.audioBase64);
    setStatus("connected — hold the mic to talk", "live");
  } catch (err) {
    setStatus("error: " + err.message);
  }
}

function stopMic() {
  try {
    processor?.disconnect();
    sourceNode?.disconnect();
    mediaStream?.getTracks().forEach((t) => t.stop());
    audioCtx?.close();
  } catch {}
  processor = sourceNode = mediaStream = audioCtx = null;
}

// ---------- Audio helpers ----------
function downsample(buffer, fromRate, toRate) {
  if (toRate >= fromRate) return buffer;
  const ratio = fromRate / toRate;
  const outLen = Math.floor(buffer.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.floor((i + 1) * ratio);
    let sum = 0,
      count = 0;
    for (let j = start; j < end && j < buffer.length; j++) {
      sum += buffer[j];
      count++;
    }
    out[i] = count ? sum / count : 0;
  }
  return out;
}

function encodeWav(float32, sampleRate) {
  const buffer = new ArrayBuffer(44 + float32.length * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + float32.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, float32.length * 2, true);
  let off = 44;
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([view], { type: "audio/wav" });
}

function blobToBase64(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result.split(",")[1]);
    reader.readAsDataURL(blob);
  });
}

function playBase64Wav(b64) {
  return new Promise((resolve) => {
    if (!b64) return resolve();
    player.src = "data:audio/wav;base64," + b64;
    player.onended = resolve;
    player.onerror = resolve;
    player.play().catch(resolve);
  });
}

// ---------- Init ----------
loadHealth();
loadAgent();
loadModels();
setInterval(loadHealth, 20000);
