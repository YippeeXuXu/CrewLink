// Host-free tokenization, ranking and access-scope filtering.
const isVec = value => Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))

export function cosine(left, right) {
  if (!isVec(left) || !isVec(right)) return 0
  if (left.length === 0 || left.length !== right.length) return 0
  let dot = 0
  let mine = 0
  let theirs = 0
  for (let i = 0; i < left.length; i += 1) {
    if (!Number.isFinite(left[i]) || !Number.isFinite(right[i])) return 0
    dot += left[i] * right[i]
    mine += left[i] * left[i]
    theirs += right[i] * right[i]
  }
  if (mine === 0 || theirs === 0) return 0
  return dot / Math.sqrt(mine * theirs)
}

export const VISIBILITY_SCOPES = Object.freeze(['room_public', 'file_read_required', 'owner_only'])

// Unlabelled legacy slices are private. Conflicting/unknown labels never pass a filter.
export function visibilityScopeOf(row) {
  const camel = row?.visibilityScope
  const snake = row?.visibility_scope
  if (camel !== undefined && snake !== undefined && camel !== snake) return null
  const scope = camel ?? snake ?? 'owner_only'
  return VISIBILITY_SCOPES.includes(scope) ? scope : null
}

export function filterRecallScope(rows, {
  botId, kind, projectId, sessionId, visibilityScope, allowedScopes = ['room_public'],
} = {}) {
  const allowed = new Set(Array.isArray(allowedScopes) || allowedScopes instanceof Set ? allowedScopes : [])
  return (rows ?? []).filter(row => {
    if (row === null || typeof row !== 'object') return false
    const scope = visibilityScopeOf(row)
    if (scope === null || !allowed.has(scope)) return false
    if (visibilityScope !== undefined && scope !== visibilityScope) return false
    if (botId !== undefined && row.bot_id !== botId) return false
    if (kind !== undefined && row.kind !== kind) return false
    if (projectId !== undefined && (row.project_id ?? null) !== projectId) return false
    if (sessionId !== undefined && row.session_id !== sessionId) return false
    return true
  })
}

export const RECALL_LIMIT = 12
export const recallLimit = window => window >= 256_000 ? RECALL_LIMIT : window >= 128_000 ? 10 : 8
export const RECALL_MIN_HITS = 2
export const VECTOR_MIN_SIMILARITY = 0.55
export const DECAY_FACTOR = 0.5
const DAY_MS = 24 * 60 * 60 * 1000
// importance -> 半衰期（天）：关键 180、重要 90、普通 30（2026-11-28 统一口径）。
export const HALF_LIFE_DAYS = { 1: 30, 2: 90, 3: 180 }
const IMPORTANCE_BOOST = { 1: 1, 2: 1.25, 3: 1.5 }

// 这些字不成词，单独或跟别人配对读起来都只是语气与指代。
const PARTICLES = new Set('的了吗呢吧啊呀嘛呗啦哇哈把被和与及或但而就都也还很更没不我你他她它这那哪什么怎')

const latin = /[a-z0-9][a-z0-9_-]+/gu
const cjk = /[\u3400-\u9fff]/u

// 同一个分词口径，一处去重成集合（召回打分用），一处保留次数（写标签用）。
export function tokenCounts(text) {
  const counts = new Map()
  const source = String(text ?? '').toLowerCase()
  if (source.trim() === '') return counts
  const bump = (token) => counts.set(token, (counts.get(token) ?? 0) + 1)
  for (const word of source.match(latin) ?? []) bump(word)
  const chars = [...source]
  for (let index = 0; index + 1 < chars.length; index += 1) {
    const one = chars[index]
    const other = chars[index + 1]
    if (!cjk.test(one) || !cjk.test(other)) continue
    if (PARTICLES.has(one) || PARTICLES.has(other)) continue
    bump(`${one}${other}`)
  }
  return counts
}

export function tokensOf(text) {
  return new Set(tokenCounts(text).keys())
}

const VEC = Symbol.for('crewlink.slice-vec')
// Preserve the original bigrams for labels. Expand only explicit office concepts
// during retrieval, without treating generic 合作 as a reference to a customer.
const officeGroups = [
  ['预算', '成本', '费用'], ['进度', '排期', '节点'], ['客户', '甲方', '合作方'],
  ['合同', '协议'], ['回款', '收款'], ['交付', '交稿'],
]
function recallTerms(text) {
  const terms = tokensOf(text)
  if (String(text ?? '').includes('合作方')) terms.add('合作方')
  return terms
}

// Avoid tokenizing an entire archive on every turn. The final relevance and
// visibility checks still run on the matching original messages.
export function recallPrefilter(query) {
  const terms = recallTerms(query)
  for (const group of officeGroups) {
    if (group.some(term => terms.has(term))) for (const term of group) terms.add(term)
  }
  terms.add(query.toLowerCase())
  if (terms.size > 32) return () => true
  const needles = [...terms]
  return text => {
    const source = text.toLowerCase()
    return needles.some(term => source.includes(term))
  }
}

const rowVector = (row) => {
  const vec = row?.[VEC]
  if (vec !== undefined && vec !== null) return vec.length > 0 ? vec : null
  return Array.isArray(row?.embedding) && row.embedding.length > 0 ? row.embedding : null
}

export function recallScore(query, text) {
  const wanted = query instanceof Set ? query : recallTerms(query)
  if (wanted.size === 0) return 0
  const seen = recallTerms(typeof text === 'object' && text !== null ? text.text : text)
  let hits = 0
  for (const token of wanted) if (seen.has(token)) hits += 1
  // One whole concept qualifies even on a short query. Prefer the original
  // wording, and count a synonym group at most once regardless of repetition.
  for (const group of officeGroups) {
    if (!group.some(term => wanted.has(term)) || !group.some(term => seen.has(term))) continue
    hits += group.some(term => wanted.has(term) && seen.has(term)) ? 1.25 : 2
  }
  return hits
}

const timestampOf = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return Number.NaN
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed)
      return Number.isFinite(num) ? num : Number.NaN
    }
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? ms : Number.NaN
  }
  return Number.NaN
}

export function halfLifeOf(importance) {
  const level = Number(importance)
  return HALF_LIFE_DAYS[level] ?? HALF_LIFE_DAYS[1]
}

export function importanceOf(row) {
  const level = Number(row?.importance)
  return level === 2 || level === 3 ? level : 1
}

// 按 importance 的半衰期连续衰减：普通 30 天减半、重要 90 天、关键 180 天；
// pinned 的永不衰减。没有重要度的老切片按普通算，读出来就是 1。
export function decayFactor(row, now = Date.now()) {
  if (row?.pinned === true) return 1
  const at = timestampOf(row?.last_used_at ?? row?.created_at)
  if (!Number.isFinite(at)) return 1
  const days = Math.max(0, (now - at) / DAY_MS)
  return DECAY_FACTOR ** (days / halfLifeOf(importanceOf(row)))
}

// 标签命中只加分，不降低关键词的准入门槛，也不参与「至少命中两个词」的判断。
function labelHitsOf(wanted, row) {
  const labels = Array.isArray(row?.labels) ? row.labels : []
  if (labels.length === 0) return 0
  let hits = 0
  for (const label of labels) {
    const word = String(label).toLowerCase()
    if (word !== '' && wanted.has(word)) hits += 1
  }
  return hits
}

// 同源去重：摘要和它顶掉的原文、或两份覆盖同一原文的摘要，只留先命中的那一份。
function sourcesOf(row) {
  if (Array.isArray(row?.derived_from) && row.derived_from.length > 0) return row.derived_from
  if (Array.isArray(row?.summary_of) && row.summary_of.length > 0) return row.summary_of
  return null
}

const newest = (row) => {
  const at = timestampOf(row?.created_at)
  return Number.isFinite(at) ? at : 0
}

export function pickRecall({ query, limit = RECALL_LIMIT, literal = false, queryVector = null, queryModel = null, rows, now = Date.now(), exclude, visibilityScope, allowedScopes, botId, kind, projectId, sessionId }) {
  const skip = exclude instanceof Set ? exclude : new Set()
  const wanted = query instanceof Set ? query : recallTerms(query)
  const vec = isVec(queryVector) && queryVector.length > 0 ? queryVector : null
  const exact = literal && typeof query === 'string' && query.trim().toLowerCase()
  if (!exact && wanted.size === 0 && vec === null) return []
  const scored = []
  for (const row of filterRecallScope(rows, { visibilityScope, allowedScopes, botId, kind, projectId, sessionId })) {
    if (row === null || typeof row !== 'object' || skip.has(row.id)) continue
    const hits = (wanted.size > 0 ? recallScore(wanted, row) : 0)
      + (exact && row.text.toLowerCase().includes(exact) ? RECALL_MIN_HITS : 0)
    const boost = IMPORTANCE_BOOST[importanceOf(row)]
    const labels = labelHitsOf(wanted, row)
    if (vec === null) {
      if (hits < RECALL_MIN_HITS) continue
      scored.push({ row, hits, weight: hits * decayFactor(row, now) * boost + labels })
      continue
    }
    const rowVec = rowVector(row)
    const sim = rowVec !== null
      && rowVec.length === vec.length
      && (!queryModel || !row.embedding_model || row.embedding_model === queryModel)
      ? cosine(vec, rowVec)
      : 0
    if (hits < RECALL_MIN_HITS && sim < VECTOR_MIN_SIMILARITY) continue
    const base = sim >= VECTOR_MIN_SIMILARITY ? sim * 3 + Math.min(hits, 6) * 0.5 : hits * 0.6
    scored.push({ row, hits, sim, weight: base * decayFactor(row, now) * boost + labels })
  }
  scored.sort((left, right) => right.weight - left.weight || newest(right.row) - newest(left.row))
  const picked = []
  const covered = new Set()
  for (const entry of scored) {
    const row = entry.row
    const sources = sourcesOf(row)
    if (sources === null) {
      if (covered.has(row.id)) continue
      picked.push(row)
      covered.add(row.id)
    } else {
      if (sources.some((id) => covered.has(id))) continue
      picked.push(row)
      for (const id of sources) covered.add(id)
    }
    if (picked.length >= Math.min(limit, RECALL_LIMIT)) break
  }
  return picked
}

