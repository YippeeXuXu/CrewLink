// 本机向量模型（M2 G4 A 路线）：随包 ONNX 模型按需在独立进程加载。
// 真跑一次要加载 113 MB，所以这里把「别处看得见什么」定清楚：模型目录怎么找、
// 一批文本怎么拆成一条一条向量。模型本身按需加载，没装就不碰。
import { fork } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cosine } from './recall-pure.js'

export const LOCAL_MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2'
export const LOCAL_DTYPE = 'q8'
export const LOCAL_MAX_TOKENS = 512
const modelFiles = ['config.json', 'tokenizer_config.json', 'special_tokens_map.json', 'tokenizer.json', 'onnx/model_quantized.onnx']

export function missingModelFiles(dir, name = LOCAL_MODEL) {
  return modelFiles.filter(file => {
    const stat = statSync(join(dir, name, file), { throwIfNoEntry: false })
    return !stat?.isFile() || !stat.size
  })
}

const DEFAULT_RUNTIME = '@huggingface/transformers'
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '')

export const localModelDir = (settings) => trimmed(settings?.modelDir)
export const localModelName = (settings) => trimmed(settings?.model) || LOCAL_MODEL

// transformers.js：随包发的用自己的依赖，给了目录就用那个目录里的 node 构建。
export function transformersEntry(runtimeDir) {
  const dir = trimmed(runtimeDir)
  if (!dir) return DEFAULT_RUNTIME
  return join(dir, '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')
}

export function hasLocalModel(dir, name = LOCAL_MODEL) {
  return Boolean(dir && !missingModelFiles(dir, name).length)
}

export async function loadExtractor(settings = {}) {
  const modelDir = localModelDir(settings)
  if (!modelDir) throw new Error('the local embedding model_dir is not set')
  const dir = resolve(modelDir)
  const runtimeDir = trimmed(settings.runtimeDir)
  const entry = transformersEntry(runtimeDir)
  if (runtimeDir) {
    const manifest = join(resolve(runtimeDir), '@huggingface', 'transformers', 'package.json')
    if (!existsSync(manifest)) {
      throw new Error(`the local embedding runtime_dir has no @huggingface/transformers: ${resolve(runtimeDir)}`)
    }
  }
  if (!hasLocalModel(dir, localModelName(settings))) {
    throw new Error(`the local embedding model is incomplete: ${dir}`)
  }
  const { pipeline, env } = await import(entry)
  env.localModelPath = dir
  env.allowRemoteModels = false
  return await pipeline('feature-extraction', localModelName(settings), { dtype: LOCAL_DTYPE, local_files_only: true })
}

// Without loading a tokenizer, budget normalized UTF-8 bytes as an upper bound
// for text tokens, reserving two special tokens. The extractor also enforces its token cap.
export function truncateForLocalModel(text, maxTokens = LOCAL_MAX_TOKENS) {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) throw new TypeError('maxTokens must be a non-negative integer')
  const budget = Math.max(0, Math.min(maxTokens, LOCAL_MAX_TOKENS) - 2)
  let used = 0
  let out = ''
  for (const char of String(text ?? '')) {
    const bytes = Buffer.byteLength(char.normalize('NFKC'), 'utf8')
    if (used + bytes > budget) break
    used += bytes
    out += char
  }
  return out
}

// transformers.js 回一条扁平的 Float32Array 加形状；这里按形状切成一条文本一条向量。
export async function embedWith(extractor, texts) {
  const list = (Array.isArray(texts) ? texts : [texts]).map(text => truncateForLocalModel(text))
  if (list.length === 0) return []
  const input = list.length === 1 ? list[0] : list
  const answer = await extractor(input, { pooling: 'mean', normalize: true, truncation: true, max_length: LOCAL_MAX_TOKENS })
  const dims = answer?.dims ?? []
  const data = answer?.data ?? []
  if (!Array.isArray(dims) || dims.length < 2 || !(dims[1] > 0)) {
    throw new Error('the local embedding model answered no vector')
  }
  const width = dims[1]
  if (dims[0] !== list.length || data.length !== dims[0] * width) {
    throw new Error(`the local embedding model was asked for ${list.length} vectors, got ${Math.floor(data.length / width)}`)
  }
  const vectors = []
  for (let index = 0; index < dims[0]; index += 1) {
    vectors.push(Array.from(data.subarray ? data.subarray(index * width, (index + 1) * width) : data.slice(index * width, (index + 1) * width)))
  }
  return vectors
}

let cached
const cacheKeyOf = (settings) => `${localModelDir(settings)}\u0000${localModelName(settings)}\u0000${trimmed(settings?.runtimeDir)}`

const DEFAULT_IDLE_MS = 30 * 60 * 1000

function bundledSession(settings, invalidate) {
  const child = fork(new URL('./embedding-worker.mjs', import.meta.url), [], {
    env: { ELECTRON_RUN_AS_NODE: '1' }, execArgv: [], serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  })
  const modelDir = localModelDir(settings), model = localModelName(settings)
  const pending = new Map()
  let serial = 0, closed = false
  const failure = () => new Error('local embedding worker unavailable')
  function stopped() {
    if (closed) return
    closed = true
    invalidate()
    for (const job of pending.values()) job.reject(failure())
    pending.clear()
  }
  function dispose() {
    if (closed) return
    stopped()
    // Electron can abort in ONNX static destructors on normal exit. Let the OS reclaim the worker.
    if (process.platform === 'win32') child.kill()
    else child.kill('SIGKILL')
  }
  child.on('error', dispose)
  child.once('disconnect', stopped)
  child.once('exit', stopped)
  child.on('message', ({ id, vectors, failed }) => {
    const job = pending.get(id)
    if (!job) return
    pending.delete(id)
    if (!pending.size) child.channel?.unref()
    if (failed) { invalidate(); job.reject(failure()) }
    else job.resolve(vectors)
  })
  child.unref()
  return {
    embed(texts) {
      if (closed) throw failure()
      const job = Promise.withResolvers()
      child.channel?.ref()
      pending.set(++serial, job)
      child.send({ id: serial, modelDir, model, texts }, error => { if (error) dispose() })
      return job.promise
    },
    dispose,
  }
}

async function createSession(settings, invalidate) {
  if (!trimmed(settings.runtimeDir)) return bundledSession(settings, invalidate)
  // Keep the standalone interface for explicitly supplied transformers adapters.
  const pipeline = await loadExtractor(settings)
  return { embed: texts => embedWith(pipeline, texts), dispose: () => pipeline.dispose?.() }
}

function retire(entry) {
  if (!entry) return
  clearTimeout(entry.timer)
  if (cached === entry) cached = undefined
  // Settings changes and resets can race active work. Only the last user disposes.
  if (!entry.active) return entry.session.then(session => session.dispose()).catch(() => {})
}

export async function embedLocalTexts(settings, texts) {
  const key = cacheKeyOf(settings)
  if (cached?.key !== key) {
    retire(cached)
    const entry = { key, active: 0 }
    const invalidate = () => { if (cached === entry) cached = undefined }
    entry.session = createSession(settings, invalidate).catch(error => { invalidate(); throw error })
    cached = entry
  }
  const entry = cached
  clearTimeout(entry.timer)
  entry.active++
  try {
    return await (await entry.session).embed(texts)
  } finally {
    if (--entry.active === 0) {
      if (cached !== entry) retire(entry)
      else {
        const ms = Number(settings.idleMs ?? process.env.CREWLINK_EMBEDDING_IDLE_MS)
        const idle = Number.isSafeInteger(ms) && ms > 0 && ms <= 2147483647 ? ms : DEFAULT_IDLE_MS
        entry.timer = setTimeout(() => retire(entry), idle)
        entry.timer.unref()
      }
    }
  }
}

export function resetLocalCache() {
  return retire(cached)
}

// Overlap adjacent windows, reserving the last one for the end of very long notes.
export function localSegments(text) {
  let rest = String(text ?? '')
  if (rest.length <= LOCAL_MAX_TOKENS - 2 && Buffer.byteLength(rest.normalize('NFKC')) <= LOCAL_MAX_TOKENS - 2) return [rest]
  const segments = []
  while (segments.length < 63) {
    const chunk = truncateForLocalModel(rest)
    segments.push(chunk)
    if (chunk.length === rest.length) return segments
    const overlap = chunk.length > 32 ? [...chunk].slice(-16).join('').length : 0
    rest = rest.slice(chunk.length - overlap)
  }
  const tail = [...rest.slice(-LOCAL_MAX_TOKENS)].reverse().join('')
  segments.push([...truncateForLocalModel(tail)].reverse().join(''))
  return segments
}

export function localVectors(modelDir, { infer = embedLocalTexts, capacity = 50_000, budgetMs = 2_000 } = {}) {
  if (!hasLocalModel(modelDir)) return
  const cache = new Map(), pending = new Map()
  function ensure(keys) {
    const batch = keys.filter(key => !pending.has(key))
    if (batch.length) {
      const job = infer({ modelDir }, batch).then(vectors => {
        batch.forEach((key, i) => {
          cache.set(key, vectors[i])
          if (cache.size > capacity) cache.delete(cache.keys().next().value)
        })
        status = 'loaded'
      }, error => {
        status = 'failed'
        throw error
      }).finally(() => {
        for (const key of batch) pending.delete(key)
      })
      for (const key of batch) pending.set(key, job)
    }
    return Promise.all(new Set(keys.map(key => pending.get(key))))
  }
  function read(key) {
    const vector = cache.get(key)
    if (vector) {
      cache.delete(key)
      cache.set(key, vector)
    }
    return vector
  }
  const embed = async (query, rows, signal) => {
    signal?.throwIfAborted()
    const key = truncateForLocalModel(query)
    const cold = !cache.size
    const missing = new Set(), segments = []
    // One batch per turn. A cold start only needs to inspect the first batch.
    for (const row of rows) {
      const chunks = localSegments(row.text)
      segments.push(chunks)
      for (const chunk of chunks) {
        if (missing.size >= 64) break
        if (chunk !== key && !cache.has(chunk)) missing.add(chunk)
      }
      if (cold && missing.size >= 64) break
    }
    const jobs = [], cachedQuery = read(key)
    if (!cachedQuery) jobs.push(ensure([key]))
    if (missing.size) jobs.push(ensure([...missing]))
    if (jobs.length) {
      let timer
      const timeout = new Promise(resolve => { timer = setTimeout(resolve, budgetMs) })
      try { await Promise.race([Promise.all(jobs), timeout]) }
      finally { clearTimeout(timer) }
    }
    signal?.throwIfAborted()
    const needle = cachedQuery ?? read(key)
    if (!needle) return null
    return { queryVector: needle, rows: rows.map((row, i) => {
      const vectors = segments[i]?.map(read).filter(Boolean)
      if (!vectors?.length) return row
      if (vectors.length === 1) return { ...row, embedding: vectors[0] }
      let embedding, score = -Infinity
      for (const vector of vectors) {
        const similarity = cosine(needle, vector)
        if (similarity > score) { embedding = vector; score = similarity }
      }
      return { ...row, embedding }
    }) }
  }
  let status = 'ready'
  const key = cacheKeyOf({ modelDir })
  Object.defineProperty(embed, 'status', {
    get: () => status === 'loaded' && infer === embedLocalTexts && cached?.key !== key ? 'ready' : status,
  })
  embed.bytes = statSync(join(modelDir, LOCAL_MODEL, 'onnx', 'model_quantized.onnx')).size
  embed.has = text => localSegments(text).every(key => cache.has(key))
  // Extraction can finish indexing in the background, without the time budget
  // used by foreground search. Reuse in-flight jobs and the same segment cache.
  embed.index = async texts => {
    const chunks = new Set()
    for (const text of texts) {
      for (const chunk of localSegments(text)) {
        if (!cache.has(chunk)) chunks.add(chunk)
        if (chunks.size === 64) {
          await ensure([...chunks])
          chunks.clear()
        }
      }
    }
    if (chunks.size) await ensure([...chunks])
  }
  embed.indexing = () => pending.size > 0
  return embed
}
