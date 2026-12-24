export const senseVoiceLanguage = 'zh';
export const sampleRate = 16000;
export const vadOptions = {
  threshold: 0.42, minSpeechDuration: 0.35, minSilenceDuration: 1.15,
  maxSpeechDuration: 25, windowSize: 512,
};
// SenseVoice is offline. Decode a bounded preview while waiting for an end of speech.
export const previewInterval = sampleRate * 1.5;
export const previewWindow = sampleRate * vadOptions.maxSpeechDuration;

const padding = sampleRate * 0.24;
const minSpeechRms = 0.0025;
const frameSize = 320; // 20 ms

export function pcmSamples(bytes) {
  if (bytes.length % 4) return new Float32Array();
  const samples = new Float32Array(bytes.length / 4);
  new Uint8Array(samples.buffer).set(bytes);
  return samples;
}

// Keep the 80 Hz high-pass state across packets, separately for each input.
export function createHighPass() {
  const pole = Math.exp(-2 * Math.PI * 80 / sampleRate);
  let previous = 0, output = 0;
  return samples => {
    for (let i = 0; i < samples.length; i++) {
      const input = Number.isFinite(samples[i]) ? samples[i] : 0;
      output = pole * output + (1 + pole) / 2 * (input - previous);
      previous = input;
      samples[i] = output;
    }
    return samples;
  };
}

// Leave ordinary speech linear and compress peaks smoothly towards ±0.98.
function softLimit(x) {
  const excess = Math.abs(x) - 0.8;
  if (excess <= 0) return x;
  return Math.sign(x) * (0.8 + 0.18 * excess / (0.18 + excess));
}

const rms = samples => Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);

export function vadSamples(samples) {
  const level = rms(samples);
  // Ramp up only above the noise floor. Stop boosting once RMS reaches 0.04.
  const gain = 1 + Math.max(0, Math.min(1, (level - 0.004) / 0.008, 0.04 / level - 1));
  return samples.map(x => softLimit(x * gain));
}

// Silero segments include quiet margins and may span a breath. Neither should
// turn a short utterance into a full second of evidence for speaker clustering.
export function hasSpeakerSpeech(samples) {
  let voiced = 0;
  for (let i = 0; i < samples.length; i += frameSize) {
    const frame = samples.subarray(i, i + frameSize);
    if (rms(frame) >= minSpeechRms) voiced += frame.length;
    if (voiced >= sampleRate) return true;
  }
  return false;
}

export function prepareSpeech(samples) {
  if (samples.length < 4800) return;
  let power = 0, peak = 0;
  for (const x of samples) {
    power += x * x;
    peak = Math.max(peak, Math.abs(x));
  }
  if (!Number.isFinite(power) || Math.sqrt(power / samples.length) < minSpeechRms) return;
  const gain = peak > 0.005 && peak < 0.25 ? 0.45 / peak : 1;
  const padded = new Float32Array(samples.length + 2 * padding);
  for (let i = 0; i < samples.length; i++) {
    padded[i + padding] = softLimit(samples[i] * gain);
  }
  return padded;
}

export function speechText(raw) {
  const text = raw.replace(/<\|[^|]*\|>/gu, '').trim();
  const letters = text.replace(/[\p{P}\p{S}\s]/gu, '');
  return !letters || /^[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(letters) ? '' : text;
}

// Older model bundles without Silero use energy-based segmentation.
export function energyLane(decode) {
  const buffer = new Float32Array(previewWindow);
  let size = 0, voiced = 0, quiet = 0, start = 0, lastPreview = 0, floor = 0.001;
  function flush() {
    if (voiced >= sampleRate * vadOptions.minSpeechDuration) decode(buffer.slice(0, size), start);
    size = voiced = quiet = lastPreview = 0;
  }
  function push(samples, at) {
    for (let i = 0; i < samples.length; i += frameSize) {
      const frame = samples.subarray(i, i + frameSize);
      const level = rms(frame);
      if (size + frame.length > buffer.length) flush();
      if (level > Math.max(0.003, floor * 3)) {
        if (!voiced) start = Math.max(0, Math.round(at + (i - size) / 16));
        voiced += frame.length;
        quiet = 0;
      } else {
        floor = 0.98 * floor + 0.02 * level;
        quiet += frame.length;
      }
      buffer.set(frame, size);
      size += frame.length;
      if (!voiced && size > 3200) {
        buffer.copyWithin(0, size - 3200, size);
        size = 3200;
      } else if (voiced && quiet >= sampleRate * vadOptions.minSilenceDuration) flush();
      else if (voiced && size - lastPreview >= previewInterval) {
        lastPreview = size;
        decode(buffer.subarray(0, size), start, true);
      }
    }
  }
  return { push, flush };
}
