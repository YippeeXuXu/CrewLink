// 记忆摘要与向量服务的本机地址校验与统一请求基元（PRD §9.2：记忆原文不出本机）。
import { join } from 'node:path'

export const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i
export const EMBEDDING_ENDPOINTS = ['ollama', 'openai', 'local']
export const SUMMARY_ENDPOINTS = ['ollama', 'openai']

const trimText = (value) => (typeof value === 'string' ? value.trim() : '')
const trimSlash = (value) => trimText(value).replace(/\/+$/, '')

export const isLoopbackUrl = (url) => LOOPBACK_URL_RE.test(String(url ?? ''))

export function assertLoopbackUrl(url, message = 'the memory service is not on this machine; the request was not sent') {
  if (isLoopbackUrl(url) === false) throw new Error(message)
}

export function resolveSwitch(saved) {
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return { enabled: true }
  return { enabled: saved.enabled !== false }
}

export function embeddingsUrl(settings) {
  if (settings?.endpoint === 'local') return ''
  const base = trimSlash(settings?.baseUrl)
  if (base === '') return ''
  if (settings?.endpoint === 'openai') {
    if (/\/embeddings$/i.test(base)) return base
    return /\/v1$/i.test(base) ? `${base}/embeddings` : `${base}/v1/embeddings`
  }
  return /\/api$/i.test(base) ? `${base}/embeddings` : `${base}/api/embeddings`
}

export function resolveEmbeddingConfig(raw = {}, {
  home = '',
  defaultModel = '',
  fallbackHomeModelDir = false,
  defaultTimeoutMs = 15_000,
  maxBatch = Infinity,
  defaultBatch = 16,
  requireWantedForProblem = true,
  keepModelDirOutsideLocal = false,
} = {}) {
  const source = raw ?? {}
  const endpoint = EMBEDDING_ENDPOINTS.includes(source.endpoint) ? source.endpoint : 'ollama'
  const local = endpoint === 'local'
  const baseUrl = local && !keepModelDirOutsideLocal ? '' : trimSlash(source.base_url)
  const model = trimText(source.model) || (local ? defaultModel : '')
  const namedDir = trimText(source.model_dir)
  const modelDir = local
    ? namedDir || (fallbackHomeModelDir && typeof home === 'string' && home !== '' ? join(home, 'models') : '')
    : (keepModelDirOutsideLocal ? namedDir : '')
  const runtimeDir = trimText(source.runtime_dir)
  const rawTimeout = Number(source.timeout_ms)
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.round(rawTimeout) : defaultTimeoutMs
  const batch = Number.isInteger(source.batch) && source.batch > 0 && source.batch <= maxBatch ? source.batch : defaultBatch
  const wanted = source.enabled === true

  let problem = null
  if (!requireWantedForProblem || wanted) {
    if (local) {
      if (keepModelDirOutsideLocal) {
        if (modelDir === '') problem = 'model_dir is not set'
        else if (model === '') problem = 'model is not set'
      } else {
        if (model === '') problem = 'model is not set'
        else if (modelDir === '') problem = 'model_dir is not set'
      }
    } else if (baseUrl === '') problem = 'base_url is not set'
    else if (model === '') problem = 'model is not set'
    else if (isLoopbackUrl(baseUrl) === false) problem = 'base_url must stay on this machine (127.0.0.1, localhost or [::1])'
  }

  return {
    endpoint,
    baseUrl,
    model,
    modelDir,
    ...(runtimeDir !== '' || !keepModelDirOutsideLocal ? { runtimeDir } : {}),
    timeoutMs,
    batch,
    wanted,
    enabled: wanted && problem === null,
    problem: wanted ? problem : null,
    ...(keepModelDirOutsideLocal ? { home } : {}),
  }
}

export async function localPostJson(url, body, {
  timeoutMs,
  signal,
  errorLabel = 'the service',
  assertMessage,
} = {}) {
  const origin = String(url ?? '').split('/').slice(0, 3).join('/')
  assertLoopbackUrl(origin, assertMessage)
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: signal ?? (timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined),
  })
  if (response.ok === false) throw new Error(`${errorLabel} answered ${response.status}`)
  return await response.json()
}
