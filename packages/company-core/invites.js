// Project invitations are credentials; only their hashes reach the store. Redemption,
// identity binding and grants share the company's atomic command transaction.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { actorView, grantView } from './actors.js'
import { newId } from './projects.js'
import { companyFail, OWNER_ACTOR_ID } from './store.js'
import { requiredText } from './validate.js'

export const INVITE_ROW_REVISION_COMMANDS = new Set(['invite.revoke'])
const ROLES = { participate: ['view', 'dispatch'], readonly: ['view'] }
const ACTIONS = new Set(['guest.denied', 'guest.posted', 'guest.uploaded', 'guest.session.revoked'])
const REASONS = new Set([
  'invite/invalid', 'invite/revoked', 'invite/expired', 'invite/exhausted',
  'invite/project-archived', 'actor/disabled', 'actor/not-found', 'company/forbidden',
  'guest/forbidden', 'guest/readonly', 'guest/project-forbidden', 'guest/room-forbidden',
  'guest/session-revoked', 'guest/session-invalid', 'guest/session-expired',
])
const ownRow = (table, id) => typeof id === 'string' && Object.hasOwn(table ?? {}, id) ? table[id] : undefined
const invalid = field => companyFail('company/invalid', `Invalid ${field}.`, { field })
const hash = token => createHash('sha256').update(token).digest()
export const sanitizeInvite = invite => {
  const { token_hash: _hash, token: _token, ...view } = invite
  return { ...view, permissions: [...invite.permissions] }
}
export const listInvites = (state, projectId) => Object.values(state.invites ?? {})
  .filter(invite => projectId == null || invite.project_id === projectId)
  .sort((left, right) => right.created_at - left.created_at || left.id.localeCompare(right.id))
  .map(sanitizeInvite)

// Used for both new redemptions and replays. A successful replay consumes no new use,
// but revocation, suspension and expiry must still take effect immediately.
export function redeemableInvite(state, token, at, { replay = false } = {}) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(token)) {
    throw companyFail('invite/invalid', 'Invalid invitation.')
  }
  const digest = hash(token)
  let invite
  for (const candidate of Object.values(state.invites ?? {})) {
    if (typeof candidate.token_hash !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.token_hash)) continue
    if (timingSafeEqual(digest, Buffer.from(candidate.token_hash, 'hex'))) invite = candidate
  }
  if (invite === undefined) throw companyFail('invite/invalid', 'Invalid invitation.')
  if (invite.status === 'revoked') throw companyFail('invite/revoked', 'This invitation was revoked.')
  if (invite.status !== 'active') throw companyFail('invite/invalid', 'Invalid invitation.')
  if (invite.expires_at !== null && at >= invite.expires_at) throw companyFail('invite/expired', 'This invitation expired.')
  if (!replay && invite.max_uses !== null && invite.uses >= invite.max_uses) throw companyFail('invite/exhausted', 'This invitation has no remaining uses.')
  const project = ownRow(state.projects, invite.project_id)
  if (project === undefined || project.status === 'archived') throw companyFail('invite/project-archived', 'This project is unavailable.')
  if (invite.actor_id !== null) boundActor(state, invite.actor_id)
  return invite
}

function boundActor(state, id) {
  const actor = ownRow(state.actors, id)
  if (actor === undefined) throw companyFail('actor/not-found', 'The invited person no longer exists.')
  if (actor.kind !== 'human') throw invalid('actor_id')
  if (actor.status !== 'active') throw companyFail('actor/disabled', 'The invited person is disabled.')
  return actor
}

function uniqueName(state, value) {
  const base = requiredText(value, 'name', { max: 60 })
  const names = new Set(Object.values(state.actors).map(actor => actor.name.trim().toLowerCase()))
  let name = base
  for (let suffix = 2; names.has(name.toLowerCase()); suffix += 1) {
    const tail = ` ${suffix}`
    name = `${base.slice(0, 60 - tail.length)}${tail}`
  }
  return name
}

function auditData(state, payload) {
  // Free text is deliberately not an audit schema: even an innocently named field can
  // contain a bearer token. Preserve known references and bounded typed metadata only.
  const data = {}
  for (const [field, table] of [['project_id', 'projects'], ['actor_id', 'actors'], ['invite_id', 'invites']]) {
    if (payload[field] !== undefined) data[field] = ownRow(state[table], payload[field])?.id ?? null
  }
  if (payload.room_id !== undefined) {
    data.room_id = Object.values(state.projects).some(project => project.group_chat_ref === payload.room_id)
      && typeof payload.room_id === 'string' ? payload.room_id : null
  }
  if (payload.reason !== undefined) data.reason = REASONS.has(payload.reason) ? payload.reason : '[redacted]'
  if (payload.detail !== undefined) {
    const detail = {}
    for (const field of ['status', 'bytes', 'count']) {
      if (Number.isSafeInteger(payload.detail?.[field]) && payload.detail[field] >= 0) detail[field] = payload.detail[field]
    }
    if (['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(payload.detail?.method)) detail.method = payload.detail.method
    data.detail = detail
  }
  return data
}

export function inviteHandlers() {
  return {
    'invite.create': ({ state, payload, now, actor }) => {
      const projectId = requiredText(payload.project_id, 'project_id', { max: 120 })
      const project = ownRow(state.projects, projectId)
      if (project === undefined) throw companyFail('project/not-found', 'Project not found.', { project_id: projectId })
      if (project.status === 'archived') throw companyFail('invite/project-archived', 'This project is archived.')
      const label = requiredText(payload.label, 'label', { max: 60 })
      const role = payload.role === undefined ? 'participate' : payload.role
      if (typeof role !== 'string' || !Object.hasOwn(ROLES, role)) throw invalid('role')
      const maxUses = payload.max_uses ?? null
      if (maxUses !== null && (!Number.isSafeInteger(maxUses) || maxUses <= 0)) throw invalid('max_uses')
      const at = now()
      const ttl = payload.ttl_days ?? null
      const expiresAt = ttl === null ? null : at + ttl * 86_400_000
      if (ttl !== null && (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0
        || !Number.isSafeInteger(expiresAt) || expiresAt <= at || expiresAt > 8_640_000_000_000_000)) throw invalid('ttl_days')
      const actorId = payload.actor_id == null ? null : boundActor(state, payload.actor_id).id
      const token = randomBytes(24).toString('base64url')
      const id = newId('inv')
      const invite = {
        id, project_id: projectId, actor_id: actorId, label, role, permissions: [...ROLES[role]],
        token_hash: hash(token).toString('hex'), token_prefix: token.slice(0, 8),
        max_uses: maxUses, uses: 0, expires_at: expiresAt, status: 'active',
        created_at: at, updated_at: at, revoked_at: null, created_by: actor?.id ?? OWNER_ACTOR_ID, revision: 1,
      }
      state.invites[id] = invite
      return {
        aggregate_id: id, body: { invite: sanitizeInvite(invite) }, transientBody: { token },
        events: [{ type: 'invite.created', data: { invite_id: id, project_id: projectId, actor_id: actorId, created_by: invite.created_by } }],
      }
    },
    'invite.revoke': ({ state, payload, now }) => {
      const id = requiredText(payload.invite_id, 'invite_id', { max: 120 })
      const invite = ownRow(state.invites, id)
      if (invite === undefined) throw companyFail('invite/not-found', 'Invitation not found.')
      if (!Number.isInteger(payload.expected_revision)) throw invalid('expected_revision')
      if (payload.expected_revision !== invite.revision) throw companyFail('company/revision-conflict', 'Invitation revision changed.', { revision: invite.revision, expected_revision: payload.expected_revision })
      if (invite.status === 'revoked') return { aggregate_id: id, mutates: false, body: { invite: sanitizeInvite(invite) } }
      invite.status = 'revoked'
      invite.revoked_at = now()
      invite.updated_at = invite.revoked_at
      invite.revision += 1
      return {
        aggregate_id: id, body: { invite: sanitizeInvite(invite) },
        events: [{ type: 'invite.revoked', data: { invite_id: id, project_id: invite.project_id, actor_id: invite.actor_id } }],
      }
    },
    'invite.list': ({ state, payload }) => ({ aggregate_id: null, mutates: false, body: { invites: listInvites(state, payload.project_id) } }),
    'invite.redeem': ({ state, payload, now }) => {
      const at = now()
      const invite = redeemableInvite(state, payload.token, at)
      let actor
      if (invite.actor_id !== null) actor = boundActor(state, invite.actor_id)
      else {
        const name = uniqueName(state, payload.name || invite.label)
        const id = newId('hum')
        actor = { id, kind: 'human', name, status: 'active', created_at: at, updated_at: at, revision: 1 }
        state.actors[id] = actor
        invite.actor_id = id
      }
      let grant = Object.values(state.grants).find(row => row.actor_id === actor.id
        && row.scope_type === 'project' && row.scope_id === invite.project_id && (row.status === undefined || row.status === 'active'))
      if (grant === undefined) {
        const id = newId('grt')
        grant = { id, actor_id: actor.id, scope_type: 'project', scope_id: invite.project_id,
          permissions: [...invite.permissions], created_at: at, updated_at: at, revision: 1 }
        state.grants[id] = grant
      } else if (invite.permissions.some(permission => !grant.permissions.includes(permission))) {
        grant.permissions = [...new Set([...grant.permissions, ...invite.permissions])]
        grant.updated_at = at
        grant.revision += 1
      }
      invite.uses += 1
      invite.revision += 1
      invite.updated_at = at
      return {
        aggregate_id: invite.id, body: { invite: sanitizeInvite(invite), actor: actorView(state, actor), grant: grantView(grant) },
        events: [{ type: 'invite.redeemed', data: { invite_id: invite.id, project_id: invite.project_id, actor_id: actor.id, grant_id: grant.id, uses: invite.uses } }],
      }
    },
    'guest.audit': ({ state, payload }) => {
      if (!ACTIONS.has(payload.action)) throw invalid('action')
      const event = { type: payload.action, data: auditData(state, payload) }
      return { aggregate_id: event.data.project_id ?? null, body: { event }, events: [event] }
    },
  }
}
