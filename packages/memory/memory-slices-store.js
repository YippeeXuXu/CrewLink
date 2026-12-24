// 记忆切片：把一轮对话写成一行可读的文本，留在 <home>/memory-slices/slices.jsonl 里。
// 一行就是一片；长轮次按 800 字切开，切点优先落在换行上，拼回去仍是原文。
// 写之前先过两遍：已保存的密钥换成 [secret:KEY]，像密钥的串换成 [secret]，句子本身保留。
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { tokenCounts, visibilityScopeOf } from './recall-pure.js'

const LABEL_LIMIT = 8
const LABEL_LENGTH = 24
const TOPIC_LIMIT = 5
const TOPIC_MIN_COUNT = 2

// 对象 id 直接进标签，前缀写成人能读的类型名：task:tsk_ab12cd。
const ID_SHAPE = /\b(tsk|prj|run|emp|pmm|mem|dpt|com)_[a-z0-9]{4,}\b/gu
const ID_PREFIX = {
  tsk: 'task',
  prj: 'project',
  run: 'run',
  emp: 'employee',
  pmm: 'member',
  mem: 'memory',
  dpt: 'department',
  com: 'company',
}

// 这些词切出来只指代、不表意，做标签没有信息量。
const STOP = new Set([
  '这个', '那个', '什么', '怎么', '然后', '现在', '可以', '我们', '你们', '他们',
  '就是', '还是', '已经', '因为', '所以', '但是', '如果', '没有', '不是', '一个',
  '这里', '那里', '时候', '问题', '一下', '看看', '需要', '应该', '可能', '觉得',
])


const cleanText = (value) => String(value ?? '').trim()

export function cleanLabels(value) {
  if (Array.isArray(value) === false) return []
  const seen = new Set()
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const label = item.trim().toLowerCase()
    if (label === '' || label.length > LABEL_LENGTH || seen.has(label)) continue
    seen.add(label)
    out.push(label)
    if (out.length >= LABEL_LIMIT) break
  }
  return out
}

export function importanceLevel(value, fallback = 1) {
  const num = Number(value)
  if (num === 2 || num === 3) return num
  if (num === 1) return 1
  return fallback
}

export function cleanSensitivity(value) {
  return value === 'restricted' ? 'restricted' : 'normal'
}

export function cleanSourceHealth(value) {
  return value === 'missing' ? 'missing' : 'ok'
}

export function derivedOf(value) {
  if (Array.isArray(value) === false) return null
  const seen = new Set()
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out.length === 0 ? null : out
}

// 主题词：中文二元组与拉丁词按出现次数取前几个；只取出现过两次以上的，避免一句一个标签。
function topicsOf(text, limit = TOPIC_LIMIT) {
  const counts = new Map()
  for (const [token, count] of tokenCounts(text)) {
    if (token.length < 2 || /^\d+$/u.test(token)) continue
    if (/^(?:tsk|prj|run|emp|pmm|mem|dpt|com)_/u.test(token)) continue
    if (STOP.has(token)) continue
    counts.set(token, count)
  }
  const top = [...counts]
    .filter(([, count]) => count >= TOPIC_MIN_COUNT)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
  const kept = []
  for (const [token, count] of top) {
    // 「报销」「流程」都留，「销流」这种跨词二元组丢掉：它出现在已留标签拼起来的串里，
    // 且出现次数还更少。没有词典也能去掉大部分噪声。
    if (count < (top[0]?.[1] ?? 0) && kept.join('').includes(token)) continue
    kept.push(token)
    if (kept.length >= limit) break
  }
  return kept
}

export function labelsOf(text, { kind = 'chat' } = {}) {
  const body = cleanText(text)
  const labels = []
  for (const match of body.matchAll(ID_SHAPE)) {
    labels.push(`${ID_PREFIX[match[1]]}:${match[0].toLowerCase()}`)
  }
  labels.push(...topicsOf(body))
  const cleaned = cleanLabels(labels)
  if (cleaned.length >= 2) return cleaned.slice(0, LABEL_LIMIT)
  // 太短的一句（"好"、"收到"）也要能凭来源认出是哪类回合。
  const fallback = [`kind:${kind === 'group' ? 'group' : 'chat'}`]
  return cleanLabels([...cleaned, ...fallback])
}


export const SLICES_PER_BOT = 5000

// 一行里出现的字段与顺序，测试逐字比这一串。
export const SLICE_FIELDS = [
  'id', 'bot_id', 'project_id', 'session_id', 'kind', 'seq', 'text', 'tokens',
  'embedding', 'embedding_model', 'uses', 'created_at', 'last_used_at', 'summary_of',
  'labels', 'importance', 'sensitivity', 'derived_from', 'source_health', 'stale', 'visibilityScope',
]

const PIECE_MAX = 800

const newId = () => `sl_${randomBytes(6).toString('hex')}`

export function chunkTurn(text) {
  const source = String(text ?? '')
  if (source.length === 0) return []
  if (source.length <= PIECE_MAX) return [source]
  const pieces = []
  let from = 0
  while (from < source.length) {
    let to = Math.min(from + PIECE_MAX, source.length)
    if (to < source.length) {
      const newline = source.lastIndexOf('\n', to)
      if (newline > from) to = newline + 1
    }
    pieces.push(source.slice(from, to))
    from = to
  }
  return pieces
}

const shape = (row, now) => {
  const created = row.created_at ?? now()
  return {
    id: row.id ?? newId(),
    bot_id: row.bot_id ?? null,
    project_id: row.project_id ?? null,
    session_id: row.session_id ?? null,
    kind: row.kind ?? 'chat',
    seq: Number.isInteger(row.seq) && row.seq >= 0 ? row.seq : null,
    text: String(row.text ?? ''),
    tokens: row.tokens ?? Math.max(1, Math.ceil(String(row.text ?? '').length / 2)),
    embedding: row.embedding ?? null,
    embedding_model: row.embedding_model ?? null,
    uses: row.uses ?? 0,
    created_at: created,
    last_used_at: row.last_used_at ?? created,
    summary_of: row.summary_of ?? null,
    labels: cleanLabels(row.labels),
    importance: importanceLevel(row.importance),
    sensitivity: cleanSensitivity(row.sensitivity),
    derived_from: derivedOf(row.derived_from),
    source_health: cleanSourceHealth(row.source_health),
    stale: row.stale === true,
    visibilityScope: visibilityScopeOf(row) ?? 'owner_only',
    ...(row.pinned === true ? { pinned: true } : {}),
  }
}

// 老切片没有这些字段：读的时候补默认值，写回时才落盘，所以不单独跑迁移。
// 早期摘要只有 summary_of，读成 derived_from 就够召回做同源去重。
const withDefaults = (row) => ({
  ...row,
  labels: cleanLabels(row.labels),
  importance: importanceLevel(row.importance),
  sensitivity: cleanSensitivity(row.sensitivity),
  derived_from: derivedOf(row.derived_from) ?? derivedOf(row.summary_of),
  source_health: cleanSourceHealth(row.source_health),
  stale: row.stale === true,
  visibilityScope: visibilityScopeOf(row) ?? 'owner_only',
})

const stripArchiveMeta = (row) => {
  const {
    summary_id: _summaryId,
    archive_id: _archiveId,
    archive_reason: _archiveReason,
    archived_at: _archivedAt,
    duplicate_of: _duplicateOf,
    ...rest
  } = row ?? {}
  return rest
}

const VEC = Symbol.for('crewlink.slice-vec')
const TELEMETRY_FLUSH_MS = 10_000
const TELEMETRY_KEYS = new Set(['id', 'uses', 'last_used_at'])

const toFloat32 = (value) => {
  if (value instanceof Float32Array) return value.length > 0 ? value : null
  if (Array.isArray(value) && value.length > 0) return Float32Array.from(value)
  return null
}

// 内存中用紧凑的 Float32Array 存向量，对外仍保持 number[] 视图与可枚举 JSON 序列化。
const attachVec = (row) => {
  if (row === null || typeof row !== 'object') return row
  row[VEC] = toFloat32(row.embedding)
  Object.defineProperty(row, 'embedding', {
    enumerable: true,
    configurable: true,
    get() {
      return this[VEC] ? Array.from(this[VEC]) : null
    },
    set(value) {
      this[VEC] = toFloat32(value)
    },
  })
  return row
}

export function createSliceStore({ dir, warn = () => {}, now = Date.now, flushIntervalMs = TELEMETRY_FLUSH_MS, readOnly = () => undefined }) {
  const file = join(dir, 'slices.jsonl')
  const archive = join(dir, 'archive.jsonl')
  let chain = Promise.resolve()
  let cachedRows = null
  let cachedMark = ''
  let cacheVersion = 0
  let botCounts = new Map()
  let rowsById = new Map()
  const pendingTelemetry = new Map()
  let flushTimer = null
  let disposed = false

  const readOnlyReason = () => {
    try {
      return readOnly?.()
    } catch {
      return undefined
    }
  }

  const assertWritable = () => {
    const why = readOnlyReason()
    if (why !== undefined) {
      const error = new Error(typeof why === 'string' && why !== '' ? why : 'Memory slice store is read-only.')
      error.code = 'bot/read-only'
      throw error
    }
  }

  const serialize = (work) => {
    const run = chain.then(() => work(), () => work())
    chain = run.catch(() => {})
    return run
  }

  const diskMark = (path) => {
    try {
      const info = statSync(path)
      return `${info.mtimeMs}:${info.size}`
    } catch {
      return ''
    }
  }

  const clearFlushTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  const rebuildIndex = (rows) => {
    const counts = new Map()
    const idMap = new Map()
    for (const row of rows) {
      const bot = row.bot_id ?? null
      counts.set(bot, (counts.get(bot) ?? 0) + 1)
      if (typeof row.id === 'string' && row.id !== '') idMap.set(row.id, row)
    }
    botCounts = counts
    rowsById = idMap
  }

  const readLines = (path) => {
    if (existsSync(path) === false) return []
    const text = readFileSync(path, 'utf8')
    const out = []
    text.split('\n').forEach((line, index) => {
      const body = line.trim()
      if (body === '') return
      try {
        out.push(JSON.parse(body))
      } catch {
        warn('memory slice line %d cannot be parsed', index + 1)
      }
    })
    return out
  }

  const writeLines = (path, rows) => {
    mkdirSync(dir, { recursive: true })
    const tmp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, rows.map((row) => `${JSON.stringify(row)}\n`).join(''))
      renameSync(tmp, path)
    } catch (error) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // Ignore cleanup failure of staging file.
      }
      throw error
    }
  }

  const commitCache = (rows) => {
    cachedRows = rows
    rebuildIndex(rows)
    cachedMark = diskMark(file)
    cacheVersion += 1
    pendingTelemetry.clear()
    clearFlushTimer()
  }

  const read = () => {
    const mark = diskMark(file)
    if (cachedRows !== null && mark === cachedMark && !(pendingTelemetry.size > 0 && readOnlyReason() !== undefined)) {
      return cachedRows
    }
    // 磁盘被外部改写、锁被抢占降只读或首次加载：放弃旧缓存与待刷遥测，以磁盘为准重建。
    pendingTelemetry.clear()
    clearFlushTimer()
    const rows = readLines(file).map((row) => attachVec(withDefaults(row)))
    cachedRows = rows
    rebuildIndex(rows)
    cachedMark = mark
    cacheVersion += 1
    return cachedRows
  }
  const readArchive = () => readLines(archive).map((row) => attachVec(withDefaults(row)))

  const listArchive = (botId) => {
    const rows = readArchive()
    if (botId === undefined || botId === null || botId === '') return rows
    return rows.filter((row) => row.bot_id === botId)
  }

  const flushSync = () => {
    if (pendingTelemetry.size === 0 || cachedRows === null) return 0
    if (readOnlyReason() !== undefined || diskMark(file) !== cachedMark) {
      // 锁被抢占降只读或磁盘已被外部修改：绝不覆盖磁盘，放弃待刷遥测并重置缓存以待按磁盘重建。
      pendingTelemetry.clear()
      clearFlushTimer()
      cachedRows = null
      cachedMark = ''
      botCounts = new Map()
      rowsById = new Map()
      cacheVersion += 1
      return 0
    }
    const count = pendingTelemetry.size
    writeLines(file, cachedRows)
    pendingTelemetry.clear()
    clearFlushTimer()
    cachedMark = diskMark(file)
    return count
  }

  const flush = () => serialize(() => flushSync())

  const scheduleFlush = () => {
    if (disposed || flushTimer !== null) return
    const wait = Math.max(0, Number(flushIntervalMs) || 0)
    flushTimer = setTimeout(() => {
      flushTimer = null
      void flush().catch((error) => warn('memory slice telemetry flush failed: %s', error?.message ?? error))
    }, wait)
    flushTimer.unref?.()
  }

  const append = (incoming) => serialize(async () => {
    assertWritable()
    if (Array.isArray(incoming) === false || incoming.length === 0) return []
    const rows = read()
    const wanted = new Map()
    for (const row of incoming) {
      const bot = row.bot_id ?? null
      wanted.set(bot, (wanted.get(bot) ?? 0) + 1)
    }
    for (const [bot, count] of wanted) {
      const have = botCounts.get(bot) ?? 0
      if (have + count > SLICES_PER_BOT) {
        warn('this Bot is at the %d-slice cap and the new slice was not written', SLICES_PER_BOT)
        return []
      }
    }
    const saved = incoming.map((row) => attachVec(shape(row, now)))
    const chunk = saved.map((row) => `${JSON.stringify(row)}\n`).join('')
    mkdirSync(dir, { recursive: true })
    accessSync(dir, constants.W_OK)
    appendFileSync(file, chunk, 'utf8')
    rows.push(...saved)
    for (const row of saved) {
      if (typeof row.id === 'string' && row.id !== '') rowsById.set(row.id, row)
    }
    for (const [bot, count] of wanted) botCounts.set(bot, (botCounts.get(bot) ?? 0) + count)
    cachedMark = diskMark(file)
    cacheVersion += 1
    return saved
  })

  const isTelemetryPatch = (updates) => updates.every((item) => {
    if (item === null || typeof item !== 'object') return false
    for (const key of Object.keys(item)) {
      if (!TELEMETRY_KEYS.has(key)) return false
    }
    return true
  })

  const patch = (updates) => serialize(async () => {
    assertWritable()
    if (Array.isArray(updates) === false || updates.length === 0) return 0
    const byId = new Map(updates.filter((item) => typeof item?.id === 'string').map((item) => [item.id, item]))
    if (byId.size === 0) return 0
    const rows = read()
    if (isTelemetryPatch(updates) && flushIntervalMs > 0 && disposed === false) {
      let changed = 0
      for (const [id, update] of byId) {
        const row = rowsById.get(id)
        if (row === undefined) continue
        changed += 1
        if (Number.isFinite(update.uses)) row.uses = Math.max(0, Math.trunc(update.uses))
        if (update.last_used_at !== undefined) row.last_used_at = update.last_used_at
        pendingTelemetry.set(row.id, { uses: row.uses, last_used_at: row.last_used_at })
      }
      if (changed > 0) scheduleFlush()
      return changed
    }
    let changed = 0
    const next = rows.map((row) => {
      const update = byId.get(row.id)
      if (update === undefined) return row
      changed += 1
      const updated = attachVec({
        ...row,
        embedding: 'embedding' in update ? update.embedding : row[VEC],
        embedding_model: 'embedding_model' in update ? update.embedding_model : row.embedding_model,
        uses: Number.isFinite(update.uses) ? Math.max(0, Math.trunc(update.uses)) : row.uses,
        last_used_at: update.last_used_at !== undefined ? update.last_used_at : row.last_used_at,
        labels: 'labels' in update ? cleanLabels(update.labels) : row.labels,
        importance: 'importance' in update ? importanceLevel(update.importance) : row.importance,
        sensitivity: 'sensitivity' in update ? cleanSensitivity(update.sensitivity) : row.sensitivity,
        derived_from: 'derived_from' in update ? derivedOf(update.derived_from) : row.derived_from,
        source_health: 'source_health' in update ? cleanSourceHealth(update.source_health) : row.source_health,
        stale: 'stale' in update ? update.stale === true : row.stale,
        visibilityScope: 'visibilityScope' in update || 'visibility_scope' in update
          ? visibilityScopeOf(update) ?? 'owner_only' : row.visibilityScope,
      })
      if (typeof update.pinned === 'boolean') {
        if (update.pinned) updated.pinned = true
        else delete updated.pinned
      }
      return updated
    })
    if (changed > 0) {
      writeLines(file, next)
      commitCache(next)
    }
    return changed
  })

  const remove = (ids) => serialize(async () => {
    assertWritable()
    const gone = new Set(ids ?? [])
    const rows = read()
    const kept = rows.filter((row) => gone.has(row.id) === false)
    if (kept.length !== rows.length) {
      writeLines(file, kept)
      commitCache(kept)
    }
    return kept.length
  })

  const clear = (botId) => serialize(async () => {
    assertWritable()
    const rows = read()
    const kept = botId === undefined || botId === null ? [] : rows.filter((row) => row.bot_id !== botId)
    if (kept.length !== rows.length) {
      writeLines(file, kept)
      commitCache(kept)
    }
    return kept.length
  })

  const countOf = (botId) => {
    const rows = read()
    if (botId === undefined) return rows.length
    return botCounts.get(botId) ?? 0
  }

  // 合并：新摘要进 slices.jsonl，被它顶掉的原文连同 summary_id 挪进 archive.jsonl。
  // pinned 切片受保护，绝不被自动合并；先写归档再更新主表，保证零信息丢失。
  const merge = (plan) => serialize(async () => {
    assertWritable()
    const groups = Array.isArray(plan) ? plan : plan?.groups ?? []
    let rows = read()
    const archived = readArchive()
    let merged = 0
    let archivedNow = 0
    const summaries = []
    for (const group of groups) {
      const rawSummary = group.summary ?? {}
      const sources = new Set(group.sources ?? rawSummary.summary_of ?? [])
      const originals = rows.filter((row) => sources.has(row.id) && row.pinned !== true)
      if (originals.length === 0) continue
      const originalIds = originals.map((row) => row.id)
      const inherited = cleanLabels(originals.flatMap((row) => row.labels ?? []))
      const summary = attachVec(shape({
        ...rawSummary,
        summary_of: originalIds,
        derived_from: originalIds,
        labels: cleanLabels([...labelsOf(rawSummary.text ?? '', { kind: 'summary' }), ...inherited]),
        importance: Math.max(...originals.map((row) => importanceLevel(row.importance))),
        sensitivity: originals.some((row) => row.sensitivity === 'restricted') ? 'restricted' : 'normal',
        visibilityScope: originals.some(row => visibilityScopeOf(row) === 'owner_only' || visibilityScopeOf(row) === null)
          ? 'owner_only' : originals.some(row => visibilityScopeOf(row) === 'file_read_required')
            ? 'file_read_required' : 'room_public',
        source_health: 'ok',
        stale: false,
      }, now))
      const archivedAt = new Date(now()).toISOString()
      const mergedIds = new Set(originals.map((row) => row.id))
      archived.push(...originals.map((row) => ({
        ...row,
        archive_id: summary.id,
        summary_id: summary.id,
        archive_reason: 'merged',
        archived_at: archivedAt,
      })))
      archivedNow += originals.length
      rows = rows.filter((row) => mergedIds.has(row.id) === false && row.id !== summary.id)
      rows.push(summary)
      summaries.push(summary)
      merged += originals.length
    }
    if (merged > 0) {
      writeLines(archive, archived)
      writeLines(file, rows)
      commitCache(rows)
    }
    return { merged, archived: archivedNow, summaries }
  })

  // 单条归档（完全重复、过期未访问等）：同样保留全文在 archive.jsonl 并尊重 pinned。
  const archiveEntries = (ids, { reason = 'archived', duplicateOf = null } = {}) => serialize(async () => {
    assertWritable()
    const wanted = new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id !== '') : [])
    if (wanted.size === 0) return { archived: 0, skippedPinned: 0 }
    const rows = read()
    const archived = readArchive()
    const targets = []
    let skippedPinned = 0
    for (const row of rows) {
      if (wanted.has(row.id) === false) continue
      if (row.pinned === true) {
        skippedPinned += 1
        continue
      }
      targets.push(row)
    }
    if (targets.length === 0) return { archived: 0, skippedPinned }
    const archivedAt = new Date(now()).toISOString()
    const targetIds = new Set(targets.map((row) => row.id))
    for (const row of targets) {
      archived.push({
        ...row,
        archive_id: `ar_${randomBytes(6).toString('hex')}`,
        summary_id: null,
        duplicate_of: duplicateOf ?? null,
        archive_reason: reason,
        archived_at: archivedAt,
      })
    }
    writeLines(archive, archived)
    const kept = rows.filter((row) => targetIds.has(row.id) === false)
    writeLines(file, kept)
    commitCache(kept)
    return { archived: targets.length, skippedPinned }
  })

  const restore = (targetId) => serialize(async () => {
    assertWritable()
    if (typeof targetId !== 'string' || targetId === '') return { restored: 0 }
    const rows = read()
    const archived = readArchive()
    const mergeGroup = archived.filter((row) => row.summary_id === targetId)
    if (mergeGroup.length > 0) {
      const existingIds = new Set(rows.filter((row) => row.id !== targetId).map((row) => row.id))
      const back = []
      for (const item of mergeGroup) {
        const clean = attachVec(shape({ ...stripArchiveMeta(item), summary_of: null }, now))
        if (existingIds.has(clean.id)) continue
        existingIds.add(clean.id)
        back.push(clean)
      }
      const kept = rows.filter((row) => row.id !== targetId)
      const next = [...kept, ...back]
      writeLines(file, next)
      writeLines(archive, archived.filter((row) => row.summary_id !== targetId))
      commitCache(next)
      return { restored: back.length, kind: 'merge' }
    }

    const singleMatches = archived.filter((row) => row.archive_id === targetId || row.id === targetId)
    if (singleMatches.length === 0) return { restored: 0 }
    const existingIds = new Set(rows.map((row) => row.id))
    const back = []
    for (const item of singleMatches) {
      const base = stripArchiveMeta(item)
      const refreshed = item.archive_reason === 'expired' ? { ...base, last_used_at: now() } : base
      const clean = attachVec(shape(refreshed, now))
      if (existingIds.has(clean.id)) continue
      existingIds.add(clean.id)
      back.push(clean)
    }
    const next = [...rows, ...back]
    writeLines(file, next)
    writeLines(archive, archived.filter((row) => row.archive_id !== targetId && row.id !== targetId))
    commitCache(next)
    return { restored: back.length, kind: 'slice' }
  })

  const setPinned = async (id, pinned) => {
    if (typeof id !== 'string' || id === '') return { ok: false, id, pinned: Boolean(pinned) }
    const changed = await patch([{ id, pinned: Boolean(pinned) }])
    return { ok: changed > 0, id, pinned: Boolean(pinned) }
  }

  const dispose = () => {
    disposed = true
    clearFlushTimer()
    return flushSync()
  }

  return {
    dir,
    file,
    archivePath: archive,
    read,
    readArchive,
    listArchive,
    append,
    patch,
    remove,
    clear,
    countOf,
    merge,
    archiveEntries,
    restore,
    setPinned,
    flush,
    flushSync,
    dispose,
    version: () => cacheVersion,
  }
}

