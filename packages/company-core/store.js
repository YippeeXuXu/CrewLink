// Company store: the company's own objects in <home>/company/state.json, apart from the
// Bot team in state.json. The team file is a live document that every plugin version
// migrates; business objects stay here so the company layer can be reset, backed up or
// uninstalled without touching the Bots, their chats or their memory.
//
// One writer per company directory, using the same home-lock scheme as the team file.
// A file that does not parse, or that carries two active employees for one Bot, puts
// the store in read-only mode and is left as it is: starting from an empty company
// would silently drop the real one.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from './files.js'
import { homeLock } from './home-lock.js'

export const COMPANY_VERSION = 7
// v1 files carry the same six tables; v2 adds the two to-do tables; v3 adds the employee
// templates; v4 adds the project task table; v5 adds dispatch runs; v6 adds the human
// actors and their grants; v7 adds project invites. An older file is read as the current version in memory
// (revision untouched) and saved back as the current version on the next commit;
// `migration` reports that upgrade once, so the caller can record one `company/migrated`
// event. A v6 reader always finds the owner actor, whether the file was written by v6 or
// upgraded on the way in, so the local user keeps the identity the older fields recorded
// as the plain string `'user'`.
const READABLE_VERSIONS = [1, 2, 3, 4, 5, 6, 7]
// The owner never appears in a grant: full rights are inherent to the row itself. The id
// stays `'user'` so every field written before v6 (acceptance_actor, assigned_by, …) still
// names the same person.
export const OWNER_ACTOR_ID = 'user'
export const ACTOR_KINDS = ['owner', 'human']

// Error codes follow the plugin's `area/kind` shape, so the HTTP layer (M1a-5) can turn
// them into status codes without matching on message text.
export const companyFail = (code, message, details) => Object.assign(new Error(message), { code, details })

// The owner is a real row, not a special case hidden in code: the settings screen lists
// people from this table, and every historical `'user'` field resolves through it. It is
// seeded on load rather than in `emptyCompanyState()` because a row needs a timestamp.
const ensureOwnerActor = (state, now) => {
  if (state.actors[OWNER_ACTOR_ID] !== undefined) return
  const at = now()
  state.actors[OWNER_ACTOR_ID] = {
    id: OWNER_ACTOR_ID,
    kind: 'owner',
    name: '老板',
    status: 'active',
    created_at: at,
    updated_at: at,
  }
}

export const emptyCompanyState = () => ({
  version: COMPANY_VERSION,
  revision: 0,
  // Audit events that belong to a committed state change but are not in events.jsonl yet.
  // They ride in the same atomic state write, are never trimmed by `operation_log`'s
  // prune, and are flushed by id, so a failed append plus a replay finishes the journal
  // instead of losing the line.
  pending_events: [],
  // Tables are filled by the command modules; projects and members arrive with M1a-3.
  companies: {},
  departments: {},
  employees: {},
  projects: {},
  members: {},
  // One entry per committed operation_key: the replay record behind idempotency.
  operation_log: {},
  // v2: acceptance objects (M1b-2b) and the append-only record of answers given from the
  // to-do view. Both are empty on a v1 file, so the upgrade loses nothing.
  acceptances: {},
  todo_log: {},
  // v3: employee templates (M1b-3.2), builtin and custom in one table.
  templates: {},
  // v4: project tasks (M1b-3.3), one row per card on a project's board.
  tasks: {},
  // v5: dispatch runs, one row per card handed to an employee.
  runs: {},
  // v6: the people behind the commands (owner + invited humans) and the grants that give
  // a non-owner a slice of them. Both fill in on load, so an upgraded file and a new one
  // both carry the owner actor.
  actors: {},
  grants: {},
  // v7: permanent project invitations, storing credential hashes only.
  invites: {},
})

const isTable = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const TABLES = ['companies', 'departments', 'employees', 'projects', 'members', 'operation_log', 'acceptances', 'todo_log', 'templates', 'tasks', 'runs', 'actors', 'grants', 'invites']

// A file written by a newer plugin is not a file this version can edit: its tables may
// mean something else, so it counts as corrupt rather than being rewritten in the old
// shape.
function shapeTrouble(parsed) {
  if (!isTable(parsed)) return 'the file does not hold an object'
  if (!READABLE_VERSIONS.includes(parsed.version)) return `version ${parsed.version} is not ${COMPANY_VERSION}`
  if (!Number.isInteger(parsed.revision) || parsed.revision < 0) return 'revision is not a whole number'
  if (parsed.pending_events !== undefined && !Array.isArray(parsed.pending_events)) return 'pending_events is not a list'
  for (const name of TABLES) if (parsed[name] !== undefined && !isTable(parsed[name])) return `${name} is not a table`
  return undefined
}

// `onCommit` 只在写盘成功后调用一次：谁写的（界面命令、员工回话写回、迁移）都算，
// 直播流靠它推 revision，页面才知道自己该重读。
export function createCompanyStore({ dir, now = Date.now, warn = () => {}, useLock = true, lockOptions, onCommit } = {}) {
  const statePath = join(dir, 'state.json')
  const eventsPath = join(dir, 'events.jsonl')
  const lockPath = join(dir, 'state.lock')
  let state = emptyCompanyState()
  let loaded = false
  // Why the file cannot be used: parse trouble, a newer version, two active employees
  // for one Bot. The file stays untouched until someone fixes or moves it.
  let stuck
  // The v1 → v2 upgrade noticed on load, or undefined once written back.
  let migration
  // The other process holding state.lock while this one may only read.
  let holder
  let lockFailed = false
  let disposed = false
  const markLockLost = () => {
    holder = lock?.read?.() ?? {}
  }
  const lock = useLock
    ? homeLock(lockPath, { ...(lockOptions ?? {}), onLost: markLockLost })
    : undefined
  // Built from the employees table on load and after every commit; never serialized.
  let byBotId = new Map()
  // Which event ids events.jsonl already holds, read once per store and kept current by
  // `appendEvents`. Undefined until a flush needs it.
  let journalIds

  const indexOf = (target) => {
    const next = new Map()
    for (const profile of Object.values(target?.employees ?? {})) {
      if (profile?.status !== 'active') continue
      // An unbound profile holds no Bot, so several of them are fine.
      if (profile.bot_id === null || profile.bot_id === undefined || profile.bot_id === '') continue
      if (next.has(profile.bot_id)) {
        return { index: next, conflict: `two active employees share Bot ${profile.bot_id}` }
      }
      next.set(profile.bot_id, profile.id)
    }
    return { index: next, conflict: undefined }
  }

  function load() {
    if (loaded) return state
    loaded = true
    if (lock !== undefined) {
      try {
        mkdirSync(dir, { recursive: true })
        holder = lock.claim()
      } catch (error) {
        // An unusable lock must not stop the company from being read; a write that then
        // cannot happen still rejects.
        warn('CrewLink: cannot lock %s, so another process on the same company could undo changes: %s', dir, error)
        lockFailed = true
        holder = undefined
      }
    }
    let text
    try {
      text = readFileSync(statePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        ensureOwnerActor(state, now)
        return state
      }
      stuck = error?.code ?? error?.message ?? String(error)
      warn('CrewLink: unreadable company %s: %s', statePath, error)
      return state
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      stuck = `invalid JSON (${error?.message ?? error})`
      warn('CrewLink: company %s is not JSON: %s', statePath, error)
      return state
    }
    const trouble = shapeTrouble(parsed)
    if (trouble !== undefined) {
      stuck = trouble
      warn('CrewLink: company %s is unusable: %s', statePath, trouble)
      return state
    }
    for (const name of TABLES) if (parsed[name] === undefined) parsed[name] = {}
    // A file written before the outbox existed holds no queue; starting empty keeps every
    // v1–v6 file readable without a version bump.
    if (!Array.isArray(parsed.pending_events)) parsed.pending_events = []
    if (parsed.version !== COMPANY_VERSION) {
      migration = { from: parsed.version, to: COMPANY_VERSION }
      parsed.version = COMPANY_VERSION
    }
    ensureOwnerActor(parsed, now)
    state = parsed
    const built = indexOf(parsed)
    byBotId = built.index
    if (built.conflict !== undefined) {
      stuck = built.conflict
      warn('CrewLink: company %s is unusable: %s', statePath, stuck)
    }
    return state
  }

  // undefined while this store may write; the code and message otherwise.
  const blocked = () => {
    load()
    if (stuck !== undefined) return { code: 'company.state.corrupt', message: `The company file ${statePath} cannot be used (${stuck}). CrewLink does not change it; fix or move the file and reload.`, reason: stuck }
    if (!disposed && holder === undefined && lock !== undefined && !lockFailed && !lock.owns()) {
      markLockLost()
    }
    if (holder !== undefined) {
      const where = holder.pid ? `pid ${holder.pid}${holder.host ? ` on ${holder.host}` : ''}` : 'unknown process'
      return { code: 'company/read-only', message: `The company in ${dir} is open in another process (${where}). This window can read it but not change it; close the other one and reload.`, reason: 'locked' }
    }
    return undefined
  }
  const readOnly = () => blocked()?.message
  const assertWritable = () => {
    const why = disposed ? { code: 'company/closed', message: 'The company store is closed.', reason: 'closed' } : blocked()
    if (why !== undefined) throw companyFail(why.code, why.message, { path: statePath, reason: why.reason })
  }

  // Replaces the saved company with `next`: the temp file is written whole, then moved
  // over the old one, and only then does memory follow. A failed write therefore leaves
  // both the file and the in-memory state on the previous revision.
  async function commit(next) {
    assertWritable()
    const built = indexOf(next)
    if (built.conflict !== undefined) {
      throw companyFail('company/invalid', `Cannot save company ${statePath}: ${built.conflict}.`, { path: statePath, reason: built.conflict })
    }
    await mkdir(dir, { recursive: true })
    const temp = join(dir, `state.${process.pid}.${randomUUID()}.tmp`)
    await writeFile(temp, JSON.stringify(next))
    await replaceFile(temp, statePath, () => assertWritable())
    state = next
    byBotId = built.index
    // 写盘成功之后才通知：读的人不会读到一个还没落定的版本，写失败也不会多推一条。
    try {
      onCommit?.(state)
    } catch {
      // 一个通知失败的订阅者不该让已经落盘的写变成失败。
    }
  }

  // Appended after the state is saved: an event without its state change would read as
  // an action that never happened; a state change without its event loses one audit
  // line, which the journal tolerates better than a false one. The id cache makes the
  // outbox flush idempotent: an event already in the journal is never written again.
  async function appendEvents(events) {
    if (events.length === 0) return
    await mkdir(dir, { recursive: true })
    try {
      await appendFile(eventsPath, events.map(event => `${JSON.stringify(event)}\n`).join(''))
    } catch (error) {
      // A partly written append leaves the cache unreliable; the retry rereads the file.
      journalIds = undefined
      throw error
    }
    if (journalIds !== undefined) for (const event of events) journalIds.add(event?.id)
  }

  // Reads the ids already in events.jsonl. A missing journal is empty; a torn last line is
  // not an event. Any other failure (events.jsonl being a directory, a permission problem)
  // reaches the caller: the audit journal is unusable and the write must not look done.
  async function readJournalIds() {
    let text
    try {
      text = await readFile(eventsPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return new Set()
      throw error
    }
    const ids = new Set()
    for (const line of text.split('\n')) {
      if (line === '') continue
      try {
        const event = JSON.parse(line)
        if (typeof event?.id === 'string') ids.add(event.id)
      } catch {
        // A line cut off by a crash is not a written event.
      }
    }
    return ids
  }

  // Stages events on the state about to be committed, so the queue and the change reach
  // the disk in one atomic replacement. A queue kept only in memory would be lost exactly
  // when it is needed: on restart.
  function stagePendingEvents(next, events) {
    if (events.length === 0) return next
    next.pending_events = [...(next.pending_events ?? []), ...events]
    return next
  }

  // Writes every staged event the journal does not hold yet. A failure keeps the queue on
  // disk and reaches the caller, so retrying the same operation finishes the journal
  // instead of answering a success whose audit line was never written.
  async function flushPendingEvents() {
    assertWritable()
    const pending = state.pending_events ?? []
    if (pending.length === 0) return
    await mkdir(dir, { recursive: true })
    if (journalIds === undefined) journalIds = await readJournalIds()
    const missing = pending.filter(event => !journalIds.has(event?.id))
    if (missing.length > 0) await appendEvents(missing)
    state.pending_events = []
  }

  function close() {
    disposed = true
    lock?.release()
  }

  return {
    dir,
    statePath,
    eventsPath,
    get state() {
      return load()
    },
    readOnly,
    byBotId: () => {
      load()
      return byBotId
    },
    assertWritable,
    commit,
    appendEvents,
    stagePendingEvents,
    flushPendingEvents,
    close,
    now,
    // The pending v1 → v2 upgrade, undefined when there is none or it was written back.
    // Reading it loads the file first: the upgrade is noticed while loading, and a caller
    // that only looks here must not be told "nothing to do" before the file was read.
    migration: () => {
      load()
      return migration
    },
    clearMigration: () => {
      migration = undefined
    },
  }
}
