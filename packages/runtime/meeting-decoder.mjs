import sherpa from 'sherpa-onnx-node';
import { join } from 'node:path';
import { speakerTracker } from './meeting-asr.mjs';
import {
  createHighPass, energyLane, pcmSamples, prepareSpeech, previewInterval, previewWindow,
  sampleRate, senseVoiceLanguage, speechText, vadOptions, vadSamples,
} from './meeting-audio.mjs';

const dir = process.argv[2];
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate, featureDim: 80 },
  modelConfig: {
    senseVoice: { model: join(dir, 'model.int8.onnx'), language: senseVoiceLanguage, useInverseTextNormalization: 1 },
    tokens: join(dir, 'tokens.txt'), numThreads: 2, provider: 'cpu',
  },
});
const extractor = new sherpa.SpeakerEmbeddingExtractor({ model: join(dir, 'speaker.onnx'), numThreads: 1, provider: 'cpu' });

const identify = speakerTracker(extractor, JSON.parse(process.argv[3]));

function decode(source, samples, at, partial = false) {
  const padded = prepareSpeech(samples);
  let text = '';
  if (padded) {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples: padded, sampleRate });
    recognizer.decode(stream);
    text = speechText(recognizer.getResult(stream).text);
  }
  // Previews neither train the clusters nor enter the saved transcript.
  if (partial || !text) process.send({ source, at, text, partial: true });
  else process.send({ source, at, text, speakerId: identify(source, samples) });
}

// Keep independent 16 kHz detectors for the microphone and system audio.
function sileroLane(source) {
  const detector = new sherpa.Vad({
    sileroVad: { model: join(dir, 'silero_vad.onnx'), ...vadOptions },
    sampleRate, numThreads: 1, provider: 'cpu',
  }, 30);
  // Boost only the detector. Keep the filtered signal for RMS, speaker embeddings and decoding.
  const history = new Float32Array(30 * sampleRate);
  let offset = 0, origin = 0;
  let speechStart, lastPreview;
  function drain() {
    while (!detector.isEmpty()) {
      const { samples, start } = detector.front(false);
      detector.pop();
      speechStart = undefined;
      for (let i = 0; i < samples.length; i++) samples[i] = history[(start + i) % history.length];
      decode(source, samples, Math.max(0, Math.round(origin + start / 16)));
    }
  }
  return {
    push(samples, at) {
      if (!offset) origin = at;
      for (let i = 0; i < samples.length; i++) history[offset++ % history.length] = samples[i];
      detector.acceptWaveform(vadSamples(samples));
      drain();
      if (!detector.isDetected()) return;
      if (speechStart == null) {
        speechStart = Math.max(0, offset - 8000);
        lastPreview = speechStart;
      }
      if (offset - lastPreview < previewInterval) return;
      lastPreview = offset;
      const start = Math.max(speechStart, offset - previewWindow);
      const preview = new Float32Array(offset - start);
      for (let i = 0; i < preview.length; i++) preview[i] = history[(start + i) % history.length];
      decode(source, preview, Math.round(origin + start / 16), true);
    },
    flush() { detector.flush(); drain(); },
  };
}

function lane(source) {
  const filter = createHighPass();
  const detector = process.argv[4] === 'silero' ? sileroLane(source) : energyLane(decode.bind(null, source));
  return {
    push({ text, at }) {
      const samples = pcmSamples(Buffer.from(text, 'base64'));
      if (samples.length) detector.push(filter(samples), at);
    },
    flush: detector.flush,
  };
}
const lanes = { local: lane('local'), remote: lane('remote') };
process.on('message', frame => {
  if (frame.end) {
    for (const track of Object.values(lanes)) track.flush();
    process.send({ done: true });
  } else {
    if (frame.segment) {
      const bytes = Buffer.from(frame.text, 'base64');
      const samples = Float32Array.from({ length: bytes.length / 2 }, (_, i) => bytes.readInt16LE(i * 2) / 32768);
      decode(frame.source, samples, frame.at);
    } else lanes[frame.source].push(frame);
    process.send({ ack: true });
  }
});
process.send({ ready: true });
