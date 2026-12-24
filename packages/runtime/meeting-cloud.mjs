import { transcriptionEndpoint } from '../shared/meeting-transcription.js';
import { createHighPass, energyLane, pcmSamples, sampleRate } from './meeting-audio.mjs';

function wav16(samples) {
  const bytes = Buffer.alloc(44 + samples.length * 2);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < samples.length; i++)
    bytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), 44 + i * 2);
  return bytes;
}

class TranscriptionError extends Error {}

async function transcribe({ wav }, { workspaceStore, config, fetchFn = fetch, timeoutMs = 60000 }, signal) {
  const latest = workspaceStore.getMeetingTranscription();
  if (latest.engine !== 'cloud' || transcriptionEndpoint(latest.baseUrl) !== transcriptionEndpoint(config.baseUrl))
    throw new TranscriptionError('转写设置已更改，已停止向原服务发送音频。');
  let apiKey;
  try { apiKey = workspaceStore.getMeetingApiKey(); }
  catch { throw new TranscriptionError('无法读取转写密钥，请检查系统安全存储或切换为本机转写。'); }
  if (!apiKey) throw new TranscriptionError('请在设置的「会议与语音」中填写云端 API Key。');
  const body = new FormData();
  body.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  body.append('model', config.model);
  if (config.language) body.append('language', config.language);
  const timeout = AbortSignal.timeout(timeoutMs);
  const request = AbortSignal.any([signal, timeout]);
  try {
    const response = await fetchFn(transcriptionEndpoint(config.baseUrl), {
      method: 'POST', headers: { Authorization: 'Bearer ' + apiKey },
      body, credentials: 'omit', redirect: 'error', signal: request,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if ([401, 403].includes(response.status)) throw new TranscriptionError('云端转写鉴权失败，请检查 API Key。');
      throw new TranscriptionError('云端转写服务返回错误（' + response.status + '），请检查接口和模型后重试。');
    }
    const result = await response.json();
    request.throwIfAborted();
    if (typeof result?.text !== 'string' || !result.text.trim() || result.text.includes('\0') || result.text.includes(apiKey))
      throw new TranscriptionError('云端未返回有效字幕，请检查服务后重试。');
    return result.text.trim();
  } catch (error) {
    if (error instanceof TranscriptionError) throw error;
    if (timeout.aborted) throw new TranscriptionError('云端转写超时，请稍后重试。');
    throw new TranscriptionError('无法获取云端字幕，请检查网络和转写接口后重试。');
  }
}

// Replay an already segmented utterance once, without running VAD a second time.
// The native child only ever sees the audio, never any cloud credentials.
async function localReplay(asr, speakers, signal) {
  let pending;
  const fail = () => pending?.reject(new TranscriptionError('本机识别中断，请重试。'));
  const decoder = await asr?.open(speakers, cue => {
    if (cue.partial || !cue.text?.trim()) pending?.reject(new TranscriptionError('本机未识别出这段语音，请检查转写设置后重试。'));
    else pending?.resolve(cue);
  }, fail);
  if (!decoder) throw new TranscriptionError('请在设置的「会议与语音」中启用本机离线模型后重试。');
  if (signal.aborted) { decoder.stop(); signal.throwIfAborted(); }
  signal.addEventListener('abort', () => { fail(); decoder.stop(); }, { once: true });
  return {
    decode({ source, at, wav }) {
      pending = Promise.withResolvers();
      decoder.push({ source, at, segment: true, text: Buffer.from(wav.subarray(44)).toString('base64') });
      return pending.promise;
    },
    stop: decoder.stop,
  };
}

// Queue one bounded, finalized utterance on disk before sending it. A resumed recording never
// submits a previous session's audio automatically. Only an explicit retry drains that backlog.
export function meetingTranscriber(options) {
  const { store, key, config, asr, speakers, retry, save, onFailure, offset } = options;
  const controller = new AbortController();
  const { signal } = controller;
  let first = retry ? 0 : undefined, processing, failed = false, closed = false;
  async function drain() {
    let local;
    try {
      if (config.engine === 'local') local = await localReplay(asr, speakers, signal);
      while (!signal.aborted) {
        const audio = store.nextAudio(key, first);
        if (!audio) return;
        const cue = local ? await local.decode(audio) :
          { source: audio.source, at: audio.at, text: await transcribe(audio, options, signal) };
        if (!signal.aborted) save(cue, audio.segment);
      }
    } catch (error) {
      if (signal.aborted) return;
      failed = true;
      onFailure(error instanceof TranscriptionError ? error.message : '音频转写未完成，请重试。');
    } finally {
      local?.stop();
      processing = undefined;
    }
  }
  function lane(source) {
    const filter = createHighPass();
    const detector = energyLane((samples, at, preview) => {
      if (preview) return;
      const id = store.queueAudio(key, { source, at: at + offset, wav: wav16(samples) });
      first ??= id;
      if (!signal.aborted && !failed) processing ??= drain();
    });
    return { push: (samples, at) => detector.push(filter(samples), at), flush: detector.flush };
  }
  const lanes = {};
  function flush() {
    if (closed) return;
    closed = true;
    for (const input of Object.values(lanes)) input.flush();
  }
  return {
    push({ source, text, at }) {
      if (!closed) (lanes[source] ??= lane(source)).push(pcmSamples(Buffer.from(text, 'base64')), at);
    },
    finish() {
      flush();
      return retry ? drain() : processing;
    },
    stop() {
      controller.abort();
      flush();
    },
  };
}
