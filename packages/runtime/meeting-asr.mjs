import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { hasSpeakerSpeech, sampleRate } from './meeting-audio.mjs';

const require = createRequire(import.meta.url);
const base = 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/';
export const speechModels = [
  { file: 'model.int8.onnx', size: 239233841, sha: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51', url: base + 'model.int8.onnx' },
  { file: 'tokens.txt', size: 315894, sha: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc', url: base + 'tokens.txt' },
  { file: 'speaker.onnx', size: 28281165, sha: '53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx' },
  { file: 'silero_vad.onnx', size: 2327524, sha: '2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f',
    url: 'https://raw.githubusercontent.com/snakers4/silero-vad/v5.1.2/src/silero_vad/data/silero_vad.onnx' },
];

export async function verified(path, model) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size !== model.size) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex') === model.sha;
  } catch { return false; }
}

export async function downloadModel(dir, model, fetchFn, progress = () => {}) {
  const dest = join(dir, model.file), part = dest + '.part';
  if (await verified(dest, model)) return progress(model.size);
  const info = await lstat(part).catch(() => null);
  if (info && (!info.isFile() || info.nlink !== 1)) throw Error('invalid partial');
  let offset = info?.size ?? 0;
  if (offset >= model.size && !(await verified(part, model))) offset = 0;
  if (offset < model.size) {
    const controller = new AbortController();
    let timer;
    const tick = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), 60000).unref();
    };
    tick();
    try {
      const response = await fetchFn(model.url, { credentials: 'omit', signal: controller.signal,
        headers: offset ? { Range: 'bytes=' + offset + '-' } : {} });
      if (response.status === 200) offset = 0;
      else if (response.status !== 206 || response.headers.get('content-range') !==
        'bytes ' + offset + '-' + (model.size - 1) + '/' + model.size) throw Error('invalid range');
      const file = await open(part, offset ? 'a' : 'w', 0o600);
      try {
        for await (const chunk of response.body) {
          tick();
          offset += chunk.length;
          if (offset > model.size) throw Error('model too large');
          await file.writeFile(chunk);
          progress(offset);
        }
      } finally { await file.close(); }
      if (offset !== model.size) throw Error('incomplete');
    } finally { clearTimeout(timer); controller.abort(); }
  }
  if (!await verified(part, model)) {
    await unlink(part);
    throw Error('checksum');
  }
  await rename(part, dest);
}

export function detectSherpa() {
  const binary = [...(process.env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin']
    .some(dir => dir && existsSync(join(dir, 'sherpa-onnx')));
  try {
    require.resolve('sherpa-onnx-node');
    require.resolve('sherpa-onnx-' + (process.platform === 'win32' ? 'win' : process.platform) + '-' + process.arch + '/sherpa-onnx.node');
    return { addon: true, binary };
  } catch { return { addon: false, binary }; }
}

const speakerThreshold = 0.45;
export function speakerCluster(threshold = speakerThreshold, first = 1, prefix = 'remote') {
  const fallback = prefix === 'local' ? 'me' : prefix;
  const centers = [];
  return vector => {
    const length = Math.hypot(...vector);
    if (!length || !Number.isFinite(length) || (centers.length && vector.length !== centers[0].length)) return fallback;
    const unit = Float64Array.from(vector, x => x / length);
    let best = -1, score = -Infinity;
    centers.forEach((center, i) => {
      const similarity = center.reduce((sum, x, k) => sum + x * unit[k], 0) / Math.hypot(...center);
      if (similarity > score) { score = similarity; best = i; }
    });
    if (score < threshold) {
      if (centers.length >= 32 || first + centers.length > 9999) return fallback;
      best = centers.push(unit) - 1;
    } else unit.forEach((x, k) => { centers[best][k] += x; });
    if (prefix === 'local' && best === 0) return 'me';
    return prefix + '-' + (first + best);
  };
}

// A short turn belongs to the last speaker on that input, never to the other input.
export function speakerTracker(extractor, { local = 1, remote = 1 } = {}) {
  const clusters = { local: speakerCluster(speakerThreshold, local, 'local'), remote: speakerCluster(speakerThreshold, remote) };
  const previous = { local: 'me', remote: 'remote' };
  return (source, samples) => {
    if (samples.length < sampleRate || !hasSpeakerSpeech(samples)) return previous[source];
    const voice = extractor.createStream();
    voice.acceptWaveform({ samples, sampleRate });
    voice.inputFinished();
    if (extractor.isReady(voice)) previous[source] = clusters[source](extractor.compute(voice, false));
    return previous[source];
  };
}

// Every session owns one short-lived process. A native decoder abort cannot take down Electron.
export function startDecoder(dir, speakers, onCue, onFailure, vad, launch = fork) {
  const child = launch(new URL('./meeting-decoder.mjs', import.meta.url), [dir, JSON.stringify(speakers ?? {}), vad ? 'silero' : 'energy'], {
    execArgv: [], env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  return new Promise(resolve => {
    // Only unsent audio can be dropped. Keep a small window in the child IPC pipe.
    const queue = [], maxFrames = 6000, inFlight = 16;
    let ready = false, closed = false, pending = 0, droppedFrames = 0, timer, drained;
    function stop() {
      if (closed) return;
      closed = true;
      queue.length = 0;
      clearTimeout(timer);
      child.kill();
      drained?.();
      if (!ready) resolve(null);
    }
    function fail() {
      if (closed) return;
      if (ready) onFailure();
      stop();
    }
    function arm() {
      clearTimeout(timer);
      timer = setTimeout(fail, 60000).unref();
    }
    function pump() {
      while (queue.length && pending < inFlight) {
        pending++;
        child.send(queue.shift());
      }
      if (!pending && drained) child.send({ end:true });
    }
    arm();
    child.on('error', fail).on('exit', fail).on('message', msg => {
      if (closed || !msg || typeof msg !== 'object') return;
      if (msg.ready) {
        clearTimeout(timer);
        ready = true;
        resolve({
          get droppedFrames() { return droppedFrames; },
          push(frame) {
            if (closed || drained) return;
            if (!pending) arm();
            if (pending + queue.length >= maxFrames) {
              queue.shift();
              droppedFrames++;
            }
            queue.push(frame);
            pump();
          },
          finish() {
            if (closed) return;
            return new Promise(done => { drained = done; arm(); pump(); });
          },
          stop,
        });
      } else if (msg.done) stop();
      else if (msg.ack) {
        if (!pending) return;
        pending--;
        pump();
        if (pending || drained) arm(); else clearTimeout(timer);
      }
      else {
        try { onCue(msg); } catch { fail(); }
      }
    });
  });
}

export async function verifiedModels(dir, models = speechModels) {
  if (!dir || !models.length) return false;
  for (const model of models) if (!await verified(join(dir, model.file), model)) return false;
  return true;
}

export function meetingAsr({ dataDir, bundledDir, fetchFn, detect = detectSherpa, models = speechModels, launch = startDecoder }) {
  const dir = join(dataDir, 'models', 'asr');
  const { addon, binary } = detect();
  const optOut = join(dir, 'use-system');
  let enabled = !existsSync(optOut);
  const total = models.reduce((sum, m) => sum + m.size, 0);
  let checking, ready = false, downloading = false, failed = false, bytes = 0;
  let source, vad;
  async function resolveModels() {
    source = undefined;
    if (await verifiedModels(dir, models)) source = dir;
    else if (await verifiedModels(bundledDir, models)) source = bundledDir;
    vad = Boolean(source && models.some(m => m.file === 'silero_vad.onnx'));
    // Older user downloads used energy segmentation without Silero.
    if (!source && models === speechModels && await verifiedModels(dir, models.slice(0, 3))) source = dir;
    ready = Boolean(source);
  }
  const snapshot = () => ({ bundled: ready && source === bundledDir, engine: ready && enabled ? 'sensevoice' : 'system', ready, enabled, addon, binary, downloading, failed, bytes, total });
  async function status() {
    if (!checking && addon && !downloading) checking = resolveModels();
    await checking;
    return snapshot();
  }
  return {
    status,
    async configure({ enabled: next }) {
      await status();
      if (!ready) return snapshot();
      try {
        await mkdir(dir, { recursive:true, mode:0o700 });
        if (next) await unlink(optOut).catch(error => { if (error.code !== 'ENOENT') throw error; });
        else if (enabled) await writeFile(optOut, '', { mode:0o600, flag:'wx' });
        enabled = next;
        failed = false;
      } catch { failed = true; }
      return snapshot();
    },
    async download() {
      await status();
      if (!addon || downloading || ready) return snapshot();
      downloading = true; failed = false; bytes = 0;
      void (async () => {
        try {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          for (const model of models) {
            const done = bytes;
            await downloadModel(dir, model, fetchFn, n => { bytes = done + n; });
            bytes = done + model.size;
          }
          await resolveModels();
        } catch { failed = true; }
        finally { downloading = false; }
      })();
      return snapshot();
    },
    async open(speakers, onCue, onFailure) {
      await status();
      if (!ready || !enabled) return null;
      const fallback = () => { failed = true; ready = false; };
      try {
        await resolveModels();
        if (!ready) { fallback(); return null; }
        const session = await launch(source, speakers, onCue, () => { fallback(); onFailure(); }, vad);
        if (session) return session;
      } catch { /* use the native recognizer */ }
      fallback();
      return null;
    },
  };
}
