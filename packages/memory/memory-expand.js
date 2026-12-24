// 原文优先：召回到的是摘要时，注入的是它的原文，摘要只当索引。
// 这里只做「选片之后」的展开——选片规则、打分、同源去重都不动。
// 原文按 id 找：先主表 slices.jsonl，再归档 archive.jsonl；归档行保留着原 id，
// 所以合并归档与单条归档都能按同一把钥匙命中。

export const EXPAND_BUDGET = 800

const oneLine = (text) => String(text ?? '').replace(/\s+/gu, ' ').trim()

const at = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return Number.NaN
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed)
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : Number.NaN
  }
  return Number.NaN
}

const pad = (part) => String(part).padStart(2, '0')

// 召回段的日期历来按 UTC 写，工作记忆段按本机日期写；两段各用各的格式。
export const utcStampOf = (value) => {
  const ms = at(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : ''
}

export const localStampOf = (value) => {
  const ms = at(value)
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const idList = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id !== '') : [])

// 摘要用 derived_from 记链路，旧数据写的是 summary_of；两者都认。
export function linksOf(row) {
  const derived = idList(row?.derived_from)
  if (derived.length > 0) return derived
  const legacy = idList(row?.summary_of)
  if (legacy.length > 0) return legacy
  return null
}

export function lineOf(item, text, stamp = localStampOf) {
  const body = oneLine(text === undefined ? item?.text : text)
  const date = stamp(item?.created_at)
  return date === '' ? `- ${body}` : `- ${date} · ${body}`
}

export const EMPTY_LOOKUP = Object.freeze({ slices: new Map(), archive: new Map() })

export function hasSummaryLinks(rows) {
  for (const row of rows ?? []) {
    if (linksOf(row) !== null) return true
  }
  return false
}

const indexOf = (rows) => {
  if (rows instanceof Map) return rows
  const index = new Map()
  for (const row of rows ?? []) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || row.id === '') continue
    if (!index.has(row.id)) index.set(row.id, row)
  }
  return index
}

// 一次召回把主表与归档各读一次、各建一次索引；下面每片都查这两张表，不再读盘。
export function lookupOf({ slices = [], archive = [] } = {}) {
  return { slices: indexOf(slices), archive: indexOf(archive) }
}

const injectOf = (row) => ({
  id: typeof row?.id === 'string' ? row.id : null,
  text: oneLine(row?.text),
  created_at: row?.created_at ?? null,
})

const pack = (injected, stamp) => ({
  lines: injected.map((item) => lineOf(item, item.text, stamp)),
  injected,
  ids: injected.map((item) => item.id).filter(Boolean),
})

// 展开一片：返回真正要注入的行、用到的原文 id，以及日志要记的四个事实
// （via 摘要索引、missing 缺了几条、trimmed 因字数没进几条、fallback 是否退回摘要）。
export function expandRow(row, { lookup, budget = EXPAND_BUDGET, stamp = localStampOf } = {}) {
  const links = linksOf(row)
  if (links === null) {
    if (row === null || typeof row !== 'object') return { lines: [], injected: [], ids: [], via: null, missing: 0, trimmed: 0, fallback: null }
    return { ...pack([injectOf(row)], stamp), via: null, missing: 0, trimmed: 0, fallback: null }
  }
  const via = { id: row?.id ?? null, text: oneLine(row?.text).slice(0, 20) }
  const found = []
  const seen = new Set()
  let missing = 0
  for (const id of links) {
    if (seen.has(id)) continue
    seen.add(id)
    const origin = lookup?.slices?.get?.(id) ?? lookup?.archive?.get?.(id) ?? null
    if (origin === null || oneLine(origin.text) === '') {
      missing += 1
      continue
    }
    found.push(origin)
  }
  if (found.length === 0) {
    // 原文一条都读不到：退回摘要正文，本轮不失败。
    return { ...pack([injectOf(row)], stamp), via, missing, trimmed: 0, fallback: 'summary' }
  }
  found.sort((left, right) => at(left.created_at) - at(right.created_at) || String(left.id).localeCompare(String(right.id)))
  // 预算从最新的往回取整条；不截断单条正文，装不下就停。
  const kept = []
  let chars = 0
  for (const origin of [...found].reverse()) {
    const size = oneLine(origin.text).length
    if (kept.length > 0 && chars + size > budget) break
    kept.push(origin)
    chars += size
  }
  const injected = kept.reverse().map(injectOf)
  return { ...pack(injected, stamp), via, missing, trimmed: found.length - injected.length, fallback: null }
}

export function expandRows(rows, options) {
  return (rows ?? []).map((row) => expandRow(row, options))
}

// 把若干片的展开结果串成注入段的正文行（段头由调用方决定）。
export function linesOf(expanded) {
  const lines = []
  for (const entry of expanded ?? []) {
    for (const line of entry?.lines ?? []) {
      if (line.trim() !== '') lines.push(line)
    }
  }
  return lines
}

// 日志与预览共用：只有真展开过（via 不为空）的片才写这些字段。
export function expandLog(expanded) {
  const via = []
  let missing = 0
  let trimmed = 0
  let fallback = null
  for (const entry of expanded ?? []) {
    if (entry?.via !== null && entry?.via !== undefined) via.push(entry.via)
    missing += entry?.missing ?? 0
    trimmed += entry?.trimmed ?? 0
    if (entry?.fallback !== null && entry?.fallback !== undefined) fallback = entry.fallback
  }
  return {
    ...(via.length === 0 ? {} : { via_summary: via }),
    ...(missing === 0 ? {} : { missing_originals: missing }),
    ...(trimmed === 0 ? {} : { trimmed }),
    ...(fallback === null ? {} : { fallback }),
  }
}
