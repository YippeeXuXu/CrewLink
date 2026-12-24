// Company usage is a read-only projection of the host ledger. An employee owns their
// Bot's calls. A project owns calls made in its bound group, including member sessions.
// A private call or a historical session with no known room remains unattributed to a project.
// A call whose usage chunk carried no tokens still happened. Those rows keep their count and
// say `counted_only: true`, so a screen shows 「按次统计」 instead of a false zero.
import { companyFail } from './store.js'

export const USAGE_GROUPS = ['person', 'project', 'time', 'model']

const DAY_MS = 86_400_000
const DEFAULT_DAYS = 30
const DTF_CACHE_MAX = 64
const dtfCache = new Map()
const formatterOf = (key, build) => {
  let dtf = dtfCache.get(key)
  if (dtf !== undefined) {
    dtfCache.delete(key)
    dtfCache.set(key, dtf)
    return dtf
  }
  dtf = build()
  if (dtfCache.size >= DTF_CACHE_MAX) dtfCache.delete(dtfCache.keys().next().value)
  dtfCache.set(key, dtf)
  return dtf
}

const isTimeZone = value => {
  if (typeof value !== 'string' || value.trim() === '') return false
  try {
    formatterOf(`tz:${value}`, () => new Intl.DateTimeFormat('en-CA', { timeZone: value }))
    return true
  } catch {
    return false
  }
}

// Tallies are added to from both the ledger (`cacheRead`) and other tallies, so they keep
// the ledger's own names and are written in the contract's snake_case only at the edge.
const tokenFields = ['input','cacheRead','cacheWrite','output']
const emptyTally = () => ({ calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0,
  reported: new Set(), missing: 0, unreported: 0, tokens: 0 })

const addTally = (tally, slice) => {
  const calls = slice.calls ?? 0
  const reported = slice.reported ?? tokenFields.filter(field => slice[field] != null)
  const count = slice.reported ? reported.size : reported.length
  tally.calls += calls
  tally.missing += slice.missing ?? (count < tokenFields.length ? calls : 0)
  tally.unreported += slice.unreported ?? (count || slice.reportedTotalTokens != null ? 0 : calls)
  tally.tokens += slice.reported ? slice.tokens : count < tokenFields.length && slice.reportedTotalTokens != null
    ? slice.reportedTotalTokens : tokenFields.reduce((sum,key)=>sum+(slice[key] ?? 0),0)
  for (const field of reported) {
    tally[field] += slice[field]
    tally.reported.add(field)
  }
}

const tokensOf = tally => tally.tokens
const shareOf = (part, total) => total === 0 ? 0 : Math.round((part / total) * 10_000) / 10_000

// The prompt tokens a screen divides the cached ones by: what the model was given, whether
// it was read from cache or sent fresh. Completion tokens are not part of the rate.
const rateOf = tally => {
  const prompt = tally.input + tally.cacheRead + tally.cacheWrite
  return prompt === 0 ? 0 : Math.round((tally.cacheRead / prompt) * 10_000) / 10_000
}

// A row is what a screen renders: the five numbers, their sum, whether the count is all it
// has, and the share of prompt tokens that came from cache. `counted_only` is a fact about
// the row, not a zero with a flag.
const rowOf = (tally, fields) => {
  const countedOnly = tally.calls > 0 && tally.unreported === tally.calls
  const value = field => !tally.calls || tally.reported.has(field) ? tally[field] : null
  return {
    ...fields,
    calls: tally.calls,
    input: value('input'),
    cache_read: value('cacheRead'),
    cache_write: value('cacheWrite'),
    output: value('output'),
    tokens: countedOnly ? null : tokensOf(tally),
    cache_hit_rate: countedOnly ? null : rateOf(tally),
    counted_only: countedOnly,
    missing_count: tally.missing,
    unreported_count: tally.unreported,
  }
}

const nameOf = row => String(row.name ?? row.day ?? row.project_id ?? '')

const byTokens = (left, right) => right.tokens - left.tokens
  || right.calls - left.calls
  || nameOf(left).localeCompare(nameOf(right))

const projectViewOf = (state, projects, unattributed, all, reason) => {
  const attributed = emptyTally()
  const rows = [...projects].map(([id, tally]) => {
    addTally(attributed, tally)
    const project = state.projects[id] ?? {}
    return rowOf(tally, { kind: 'project', project_id: id, name: project.name ?? id, status: project.status ?? null })
  }).sort(byTokens)
  const allTokens = tokensOf(all)
  return {
    rows,
    totals: rowOf(attributed, { kind: 'total' }),
    unattributed: rowOf(unattributed, { kind: 'unattributed', reason }),
    all_totals: rowOf(all, { kind: 'all_total' }),
    unattributed_share: shareOf(tokensOf(unattributed), allTokens),
    ...(allTokens === 0 && all.calls > 0 ? { unattributed_call_share: shareOf(unattributed.calls, all.calls) } : {}),
  }
}

// The day a call belongs to, in the time zone the caller asked for. `en-CA` writes the date
// as YYYY-MM-DD, which sorts as text and reads as a date in any locale.
const dayOf = (ms, timeZone) => formatterOf(`day:${timeZone}`, () => new Intl.DateTimeFormat('en-CA', {
  timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})).format(ms)

// The same idea for the finer and coarser bars the usage chart asks for: an hour inside a
// day, the Monday a week starts on, the month. Keys are text so they sort without dates.
const hourOf = (ms, timeZone) => {
  const parts = formatterOf(`hour:${timeZone}`, () => new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  })).formatToParts(ms)
  let year = ''
  let month = ''
  let day = ''
  let hour = ''
  for (const part of parts) {
    if (part.type === 'year') year = part.value
    else if (part.type === 'month') month = part.value
    else if (part.type === 'day') day = part.value
    else if (part.type === 'hour') hour = part.value
  }
  return `${year}-${month}-${day}T${hour}`
}
const weekOf = (ms, timeZone) => {
  const day = dayOf(ms, timeZone)
  const at = Date.parse(`${day}T00:00:00Z`)
  const weekday = new Date(at).getUTCDay() || 7
  return new Date(at - (weekday - 1) * DAY_MS).toISOString().slice(0, 10)
}
const monthOf = (ms, timeZone) => dayOf(ms, timeZone).slice(0, 7)

// A window's length picks the bar: up to a day and a half by hour, up to a month by day, up
// to a quarter by week, and anything longer by month. 「12 周」 then reads as 12 bars.
const spanOf = (from, to) => {
  const length = to - from
  if (length <= 36 * 3_600_000) return 'hour'
  if (length <= 31 * DAY_MS) return 'day'
  if (length <= 100 * DAY_MS) return 'week'
  return 'month'
}
const bucketKeyOf = (kind, timeZone) => {
  if (kind === 'hour') return ms => hourOf(ms, timeZone)
  if (kind === 'week') return ms => weekOf(ms, timeZone)
  if (kind === 'month') return ms => monthOf(ms, timeZone)
  return ms => dayOf(ms, timeZone)
}
// Every bucket in the window, empty ones included: a stacked bar needs a place for a day
// that had no calls, or the axis would lie about the gap.
const bucketsIn = (kind, from, to, timeZone) => {
  const keyOf = bucketKeyOf(kind, timeZone)
  const keys = []
  const push = ms => {
    const key = keyOf(ms)
    if (keys[keys.length - 1] !== key) keys.push(key)
  }
  if (kind === 'month') {
    const last = keyOf(to)
    let [year, month] = keyOf(from).split('-').map(Number)
    for (;;) {
      const key = `${year}-${String(month).padStart(2, '0')}`
      if (keys[keys.length - 1] !== key) keys.push(key)
      if (key === last || keys.length >= 240) break
      month += 1
      if (month > 12) { month = 1; year += 1 }
    }
    return keys
  }
  const step = kind === 'hour' ? 3_600_000 : 12 * 3_600_000
  for (let at = from; at <= to; at += step) push(at)
  push(to)
  return keys
}

function companyIndexes(state) {
  const employeeByBot = new Map()
  for (const employee of Object.values(state.employees ?? {})) {
    if (typeof employee.bot_id === 'string' && employee.bot_id !== '') employeeByBot.set(employee.bot_id, employee)
  }
  const projectByRoom = new Map()
  for (const project of Object.values(state.projects ?? {})) {
    if (typeof project.group_chat_ref === 'string' && project.group_chat_ref !== '') projectByRoom.set(project.group_chat_ref, project)
  }
  return { employeeByBot, projectByRoom }
}

function attribute(indexes, row) {
  // Older rows can name the room as owner; current member rows carry a Bot and a room.
  const roomOwner = row.owner?.startsWith('room:')
  const roomId = row.roomId ?? (roomOwner ? row.owner.slice('room:'.length) : null)
  const project = indexes.projectByRoom.get(roomId) ?? null
  const employee = roomOwner ? null : indexes.employeeByBot.get(row.owner) ?? null
  return employee === null && project === null ? null : { employee, project }
}

// Pure projection of caller-supplied ledger rows; returns the original summary envelope.
export function aggregateUsage({ state = {}, rows: ledgerRows = [], payload = {}, now = Date.now } = {}) {
  const by = payload.by ?? 'person'
  if (!USAGE_GROUPS.includes(by)) {
    throw companyFail('company/invalid', `by must be one of ${USAGE_GROUPS.join(', ')}.`, { field: 'by', allowed: USAGE_GROUPS })
  }
  const end = payload.to ?? now()
  const start = payload.from ?? end - DEFAULT_DAYS * DAY_MS
  if (!Number.isInteger(start)) throw companyFail('company/invalid', 'from is epoch milliseconds.', { field: 'from' })
  if (!Number.isInteger(end)) throw companyFail('company/invalid', 'to is epoch milliseconds.', { field: 'to' })
  if (start > end) throw companyFail('company/invalid', 'from must not be after to.', { field: 'from' })
  const timeZone = payload.time_zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC'
  if (!isTimeZone(timeZone)) throw companyFail('company/invalid', 'time_zone is not a known zone.', { field: 'time_zone' })

  const indexes = companyIndexes(state)
  const all = Array.isArray(ledgerRows) ? ledgerRows : []
  const slices = all.filter(row => row.time >= start && row.time <= end)

  const triggers = new Map()
  const people = new Map()
  const projects = new Map()
  const days = new Map()
  // A model row keeps the provider too: two providers can serve a model with the same
  // name, and a screen showing only the name would add their calls together by accident.
  const models = new Map()
  // A call that is company work but has no person (a group room's calls) or no project (a
  // Bot outside a bound project room) still amounts to something, and the
  // screen has to say so: it is reported apart instead of folded into a name it lacks.
  const noPerson = emptyTally()
  const noProject = emptyTally()
  const company = emptyTally()
  const plan = emptyTally()
  const exec = emptyTally()
  const months = new Map()

  for (const row of slices) {
    const found = attribute(indexes, row)
    if (found === null) continue
    const trigger = typeof row.trigger === 'string' ? /^(?:actor|human):([^\s:]+)$/.exec(row.trigger) : null
    if (trigger !== null) {
      const tally = triggers.get(trigger[1]) ?? emptyTally()
      addTally(tally, row)
      triggers.set(trigger[1], tally)
    }
    addTally(company, row)
    addTally(row.kind === 'plan' ? plan : exec, row)
    if (found.employee !== null) {
      const id = found.employee.id
      const tally = people.get(id) ?? emptyTally()
      addTally(tally, row)
      people.set(id, tally)
    } else {
      addTally(noPerson, row)
    }
    if (found.project !== null) {
      const id = found.project.id
      const tally = projects.get(id) ?? emptyTally()
      addTally(tally, row)
      projects.set(id, tally)
    } else {
      addTally(noProject, row)
    }
    if (by === 'project') {
      // Ledger rows carry time in epoch milliseconds.
      const month = monthOf(row.time, timeZone)
      const bucket = months.get(month) ?? { projects: new Map(), unattributed: emptyTally(), all: emptyTally() }
      addTally(bucket.all, row)
      if (found.project !== null) {
        const id = found.project.id
        const tally = bucket.projects.get(id) ?? emptyTally()
        addTally(tally, row)
        bucket.projects.set(id, tally)
      } else {
        addTally(bucket.unattributed, row)
      }
      months.set(month, bucket)
    }
    const day = dayOf(row.time, timeZone)
    const dayTally = days.get(day) ?? emptyTally()
    addTally(dayTally, row)
    days.set(day, dayTally)
    const provider = row.provider ?? null
    const model = row.model ?? null
    const modelKey = `${provider ?? ''}\u0000${model ?? ''}`
    const modelTally = models.get(modelKey) ?? emptyTally()
    addTally(modelTally, row)
    models.set(modelKey, modelTally)
  }

  // Two additions a chart needs and a table did not: the same window one period earlier
  // (the KPI badge compares against it), and a bucket × group grid for the stacked bars.
  const extras = {
    split: {
      plan: rowOf(plan, { kind: 'plan' }),
      exec: rowOf(exec, { kind: 'exec' }),
      plan_token_share: shareOf(tokensOf(plan), tokensOf(company)),
    },
  }
  if (triggers.size > 0) {
    extras.triggers = [...triggers].map(([id, tally]) => rowOf(tally, {
      kind: 'actor', actor_id: id, name: state.actors?.[id]?.name ?? id,
    })).sort(byTokens)
  }
  if (payload.compare === true) {
    const length = end - start
    const earlierFrom = start - length
    const earlier = emptyTally()
    for (const row of all) {
      if (row.time < earlierFrom || row.time >= start) continue
      if (attribute(indexes, row) === null) continue
      addTally(earlier, row)
    }
    extras.previous = { from: earlierFrom, to: start, totals: rowOf(earlier, { kind: 'total' }) }
  }
  if (payload.series !== undefined) {
    const mode = payload.series
    if (mode !== 'person' && mode !== 'model') {
      throw companyFail('company/invalid', 'series must be person or model.', { field: 'series', allowed: ['person', 'model'] })
    }
    const kind = spanOf(start, end)
    const keyOf = bucketKeyOf(kind, timeZone)
    const groupOf = row => {
      const found = attribute(indexes, row)
      if (found === null) return null
      if (mode === 'model') {
        const provider = row.provider ?? null
        const model = row.model ?? null
        return { key: `${provider ?? ''}\u0000${model ?? ''}`, name: model === null ? 'Unknown model' : model, kind: 'model' }
      }
      // A group room's calls are company work but no one's work: they stack under 「其他」
      // so the bars keep adding up to the totals the table shows.
      if (found.employee === null) return { key: 'unattributed', name: '其他', kind: 'person' }
      return { key: found.employee.id, name: found.employee.name ?? found.employee.id, kind: 'person' }
    }
    const cells = new Map()
    const groupTotals = new Map()
    const seen = new Map()
    for (const row of slices) {
      const group = groupOf(row)
      if (group === null) continue
      seen.set(group.key, group)
      const cellKey = `${keyOf(row.time)}\u0000${group.key}`
      const cell = cells.get(cellKey) ?? emptyTally()
      addTally(cell, row)
      cells.set(cellKey, cell)
      const total = groupTotals.get(group.key) ?? emptyTally()
      addTally(total, row)
      groupTotals.set(group.key, total)
    }
    const totalsOf = group => rowOf(groupTotals.get(group.key) ?? emptyTally(), { kind: 'group', key: group.key, name: group.name })
    const groups = [...seen.values()]
      .sort((left, right) => byTokens(totalsOf(left), totalsOf(right)))
      .map(group => ({ key: group.key, name: group.name, kind: group.kind }))
    const buckets = bucketsIn(kind, start, end, timeZone)
    const rows = []
    for (const bucket of buckets) {
      for (const group of groups) {
        const cell = cells.get(`${bucket}\u0000${group.key}`)
        if (cell !== undefined) rows.push(rowOf(cell, { bucket, group: group.key }))
      }
    }
    extras.series = { bucket: kind, from: start, to: end, time_zone: timeZone, buckets, groups, rows }
  }

  const window = { by, from: start, to: end, time_zone: timeZone }

  if (by === 'person') {
    const peopleCalls = emptyTally()
    for (const tally of people.values()) addTally(peopleCalls, tally)
    const rows = [...people].map(([id, tally]) => {
      const employee = state.employees[id] ?? {}
      return rowOf(tally, { kind: 'person', employee_id: id, name: employee.name ?? id, bot_id: employee.bot_id ?? null, status: employee.status ?? null })
    }).sort(byTokens)
    // The group rooms' calls are the difference between this screen and the project one.
    return { aggregate_id: null, mutates: false, body: { ...window, ...extras, rows, totals: rowOf(peopleCalls, { kind: 'total' }), unattributed: rowOf(noPerson, { kind: 'unattributed', reason: 'group' }) } }
  }

  if (by === 'project') {
    const monthly = [...months].map(([month, bucket]) => ({
      month,
      ...projectViewOf(state, bucket.projects, bucket.unattributed, bucket.all, 'private_or_unbound'),
    })).sort((left, right) => right.month.localeCompare(left.month))
    // Private calls and sessions without a known project room are reported separately.
    return { aggregate_id: null, mutates: false, body: { ...window, ...extras, ...projectViewOf(state, projects, noProject, company, 'no-project-room'), monthly } }
  }

  if (by === 'model') {
    const rows = [...models].map(([key, tally]) => {
      const [provider, model] = key.split('\u0000')
      return rowOf(tally, { kind: 'model', provider: provider === '' ? null : provider, model: model === '' ? null : model, name: model === '' ? 'Unknown model' : model })
    }).sort(byTokens)
    // Every company call names the model that answered it, so nothing is left out here.
    return { aggregate_id: null, mutates: false, body: { ...window, ...extras, rows, totals: rowOf(company, { kind: 'total' }), unattributed: rowOf(emptyTally(), { kind: 'unattributed', reason: 'none' }) } }
  }

  const rows = [...days].map(([day, tally]) => rowOf(tally, { kind: 'day', day })).sort((left, right) => left.day.localeCompare(right.day))
  // Time sees every company call: a clock is all a call needs to be cut by day.
  return { aggregate_id: null, mutates: false, body: { ...window, ...extras, rows, totals: rowOf(company, { kind: 'total' }), unattributed: rowOf(emptyTally(), { kind: 'unattributed', reason: 'none' }) } }
}
