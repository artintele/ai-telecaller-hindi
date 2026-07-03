// ─────────────────────────────────────────────────────────────
// Audio helpers to bridge Twilio <-> Sarvam.
//
// Twilio Media Streams send/receive 8kHz mono G.711 μ-law audio,
// base64-encoded, in 20ms frames (160 bytes).
// Sarvam STT wants a WAV file; Sarvam TTS can return 8kHz WAV.
// These helpers convert between μ-law and PCM16 WAV without any
// native dependencies.
// ─────────────────────────────────────────────────────────────

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

// Precomputed exponent lookup for μ-law encoding.
const expLut = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let v = 0;
  if (i < 1) v = 0;
  else if (i < 2) v = 1;
  else if (i < 4) v = 2;
  else if (i < 8) v = 3;
  else if (i < 16) v = 4;
  else if (i < 32) v = 5;
  else if (i < 64) v = 6;
  else v = 7;
  expLut[i] = v;
}

/** Encode a single PCM16 sample to a μ-law byte. */
export function mulawEncodeSample(sample) {
  let sign = (sample >> 8) & 0x80;
  if (sign) sample = -sample;
  if (sample > MULAW_CLIP) sample = MULAW_CLIP;
  sample += MULAW_BIAS;
  const exponent = expLut[(sample >> 7) & 0xff];
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** Decode a single μ-law byte to a PCM16 sample. */
export function mulawDecodeSample(uVal) {
  uVal = ~uVal & 0xff;
  let t = ((uVal & 0x0f) << 3) + MULAW_BIAS;
  t <<= (uVal & 0x70) >> 4;
  return (uVal & 0x80) ? MULAW_BIAS - t : t - MULAW_BIAS;
}

/** Buffer of μ-law bytes -> Int16Array of PCM samples. */
export function mulawBufferToPcm16(mulawBuf) {
  const out = new Int16Array(mulawBuf.length);
  for (let i = 0; i < mulawBuf.length; i++) {
    out[i] = mulawDecodeSample(mulawBuf[i]);
  }
  return out;
}

/** Int16Array of PCM samples -> Buffer of μ-law bytes. */
export function pcm16ToMulawBuffer(pcm) {
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    out[i] = mulawEncodeSample(pcm[i]);
  }
  return out;
}

/** Wrap PCM16 samples in a minimal WAV container. */
export function pcm16ToWav(pcm, sampleRate = 8000) {
  const numChannels = 1;
  const bytesPerSample = 2;
  const dataSize = pcm.length * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16); // fmt chunk size
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
  buffer.writeUInt16LE(numChannels * bytesPerSample, 32);
  buffer.writeUInt16LE(8 * bytesPerSample, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < pcm.length; i++) {
    buffer.writeInt16LE(pcm[i], 44 + i * 2);
  }
  return buffer;
}

/**
 * Parse a WAV buffer -> { sampleRate, pcm: Int16Array }.
 * Handles the common 16-bit PCM case (what Sarvam TTS returns) by
 * scanning chunks so it tolerates extra metadata chunks.
 */
export function wavToPcm16(wavBuf) {
  if (wavBuf.length < 44 || wavBuf.toString("ascii", 0, 4) !== "RIFF") {
    throw new Error("Not a RIFF/WAV buffer");
  }
  let sampleRate = 8000;
  let bitsPerSample = 16;
  let offset = 12; // skip RIFF header + WAVE
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= wavBuf.length) {
    const chunkId = wavBuf.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuf.readUInt32LE(offset + 4);
    if (chunkId === "fmt ") {
      sampleRate = wavBuf.readUInt32LE(offset + 12);
      bitsPerSample = wavBuf.readUInt16LE(offset + 22);
    } else if (chunkId === "data") {
      dataOffset = offset + 8;
      dataSize = chunkSize;
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2); // chunks are word-aligned
  }

  if (dataOffset < 0) throw new Error("No data chunk in WAV");
  if (bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}`);
  }

  const usable = Math.min(dataSize, wavBuf.length - dataOffset);
  const sampleCount = Math.floor(usable / 2);
  const pcm = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    pcm[i] = wavBuf.readInt16LE(dataOffset + i * 2);
  }
  return { sampleRate, pcm };
}

/** Simple linear resampler between arbitrary sample rates. */
export function resamplePcm16(pcm, fromRate, toRate) {
  if (fromRate === toRate) return pcm;
  const ratio = toRate / fromRate;
  const outLen = Math.floor(pcm.length * ratio);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcPos = i / ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const a = pcm[idx] || 0;
    const b = pcm[idx + 1] || a;
    out[i] = (a + (b - a) * frac) | 0;
  }
  return out;
}

/** RMS energy of a PCM16 frame, normalized 0..1. Used for voice activity detection. */
export function rms(pcm) {
  if (pcm.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    const s = pcm[i] / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / pcm.length);
}
