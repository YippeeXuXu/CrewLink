import { isLoopbackUrl } from './provider-auth.js';

export const DEFAULT_TRANSCRIPTION = Object.freeze({
  engine: 'local', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-transcribe', language: '',
});

// Use the same canonical destination for requests and credential binding.
export function transcriptionEndpoint(baseUrl) {
  const url = new URL(baseUrl);
  if ((url.protocol !== 'https:' && !isLoopbackUrl(url.href)) || url.username || url.password ||
      /[?#\x00-\x20\\]/.test(baseUrl)) throw new TypeError('Invalid transcription endpoint');
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/audio/transcriptions') ? path : path + '/audio/transcriptions';
  return url.href;
}

export function transcriptionConfig({ engine, baseUrl, model, language }) {
  baseUrl = baseUrl.trim().replace(/\/+$/, '');
  model = model.trim();
  language = language.trim();
  if (!['local','cloud'].includes(engine) || baseUrl.length > 2048 || !model || model.length > 256 ||
      /[\x00-\x1f\x7f]/.test(model) || !/^(?:[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]+)*)?$/.test(language) || language.length > 32)
    throw new TypeError('Invalid transcription settings');
  transcriptionEndpoint(baseUrl);
  return { engine, baseUrl, model, language };
}
