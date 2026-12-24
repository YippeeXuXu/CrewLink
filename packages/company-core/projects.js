// Project commands: a project, its members, and the group chat a project lives in.
//
// A project is a temporary group pulled from departments, and its chat is the project
// group itself (PRD 6.1): a project created with a coordinator makes its group at once,
// while a draft created without one stays `unbound` until its first member arrives or it
// starts (the coordinator is a start-time requirement, spec :35). The group is made
// through the roster once; a group that was bound and then goes missing or drifting is
// never rebuilt silently — the command fails with `project/group-pending` and
// `project.group.reconcile` is the explicit repair.
//
// Conditions that would make a project unstartable are collected and reported together
// (`readiness.blockers`), so the screen can show everything missing in one pass.
//
// M2-A3: a project is two columns — `name` and `brief` (what to build, how to work together,
// which rules hold). The old `goal` / `deliverable` / `acceptance` fields are gone from the
// command surface; a state file written before this change keeps its values untouched on
// disk (nothing is deleted, and nothing is read back as `brief`). Delivery scope and
// acceptance checks live on the task layer, and `group_goal` rides along read-only from the
// project's group chat.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { companyFail } from './store.js'
import { actorKindOf, isOwnerActor } from './access.js'
import { optionalText as sharedOptionalText, requiredText as text } from './validate.js'

// One id shape for all company objects.
export const newId = prefix => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`

const optionalText = (value, field, max = 2000) => sharedOptionalText(value, field, { max, blankAsEmpty: false })

export const ACCEPTANCE_REQUIREMENTS = ['daily_independent_bot', 'owner_only']
// What `project.update` may change after the draft exists (PRD 7.1: the coordinator,
// acceptance, memory keeper and workspace are configured after creation). Identity,
// source departments and status are fixed here; the coordinator arrives through
// `project.member.add` with role `coordinator`. The old three text columns are not here:
// they stay on disk for old files but are no longer writable or required.
export const UPDATABLE_FIELDS = ['name', 'brief', 'workspace_ref', 'acceptance_actor', 'acceptance_requirement', 'memory_assignment_id']
const OPEN = ['setup', 'active']
// Every status in which a project still holds people. Archiving one project must not take an
// employee out of another project she still serves, so these are the statuses checked before
// a memory keeper is suspended.
const LIVE = ['setup', 'active', 'paused', 'delivering']
const MEMBER_ROLES = ['executor', 'coordinator', 'acceptor', 'memory_keeper']

const activeMembers = (state, projectId) => Object.values(state.members)
  .filter(member => member.project_id === projectId && member.membership_status === 'active')
  .sort((left, right) => left.joined_at - right.joined_at)

// One Bot may serve several live projects (contract v1.18 replaced PRD D6): its memberships,
// workspace and sessions are kept apart per project, and memory stays shared with each entry
// tagged by its source project. What is left of the old rule is the question archiving asks —
// does this employee still serve another live project? — so the lookup answers "the other
// running membership", not "a reason to refuse".
const RUNNING = ['active', 'paused', 'delivering']
const runningMembership = (state, employeeId, exceptProjectId = null) => Object.values(state.members)
  .find(member => member.employee_id === employeeId
    && member.project_id !== exceptProjectId
    && member.membership_status === 'active'
    && RUNNING.includes(state.projects[member.project_id]?.status))

// The projects an employee is part of, kept in one place so `project_id` (the first, and the
// one older screens read) cannot drift from the membership rows.
const joinProject = (employee, projectId) => {
  const ids = Array.isArray(employee.project_ids) ? employee.project_ids : []
  if (!ids.includes(projectId)) ids.push(projectId)
  employee.project_ids = ids
  employee.project_id = ids[0] ?? null
}

const leaveProject = (employee, projectId) => {
  const ids = (Array.isArray(employee.project_ids) ? employee.project_ids : []).filter(id => id !== projectId)
  employee.project_ids = ids
  employee.project_id = ids[0] ?? null
}

const companyOf = state => {
  const company = Object.values(state.companies).find(entry => entry.status !== 'archived')
  if (company === undefined) throw companyFail('company/not-found', 'Create the company before its projects.', {})
  return company
}

const projectOf = (state, id) => {
  const project = state.projects[id]
  if (project === undefined) throw companyFail('project/not-found', `No project ${id}.`, { project_id: id })
  return project
}

const departmentOf = (state, id) => {
  const department = state.departments[id]
  if (department === undefined || department.status === 'archived') throw companyFail('department/not-found', `No department ${id}.`, { field: 'department_id', department_id: id })
  return department
}

const employeeOf = (state, id) => {
  const employee = state.employees[id]
  if (employee === undefined) throw companyFail('employee/not-found', `No employee ${id}.`, { employee_id: id })
  return employee
}

// 来源部门不再由界面挑：跟着项目的人走——协调员与在册成员的部门去重，按部门创建顺序排。
// 没人时保留调用方给的兜底（老项目照旧读，不会因为一次成员变动被清空）。
const sourceDepartmentsOf = (state, projectId) => {
  const ids = []
  for (const member of Object.values(state.members)) {
    if (member.project_id !== projectId) continue
    if (member.membership_status !== 'active' && member.membership_status !== 'invited') continue
    const employee = state.employees[member.employee_id]
    const departmentId = employee?.department_id
    if (typeof departmentId === 'string' && departmentId !== '' && !ids.includes(departmentId)) ids.push(departmentId)
  }
  return ids.sort((left, right) => (state.departments[left]?.created_at ?? 0) - (state.departments[right]?.created_at ?? 0))
}

const syncSourceDepartments = (state, project, fallback) => {
  const derived = sourceDepartmentsOf(state, project.id)
  if (derived.length > 0) project.source_department_ids = derived
  else if (Array.isArray(fallback) && fallback.length > 0) project.source_department_ids = fallback
}

const employeeRole = (value) => {
  const role = value ?? 'executor'
  if (!MEMBER_ROLES.includes(role)) throw companyFail('company/invalid', `role is one of ${MEMBER_ROLES.join(', ')}.`, { field: 'role', allowed: MEMBER_ROLES })
  return role
}

// A membership may carry differences that apply only inside this project (contract v1.18):
// another model, another thinking level, or extra instructions. The Bot itself is untouched,
// so the same employee can look different in each project she serves. Every key is optional
// and a null value clears that key; an empty result is stored as null, not as `{}`.
export const LOCAL_DIFF_KEYS = ['model', 'effort', 'instructions']
const localDiffOf = (value) => {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) throw companyFail('company/invalid', 'local_diff is an object of model, effort and instructions.', { field: 'local_diff', allowed: LOCAL_DIFF_KEYS })
  const unknown = Object.keys(value).filter(key => !LOCAL_DIFF_KEYS.includes(key))
  if (unknown.length > 0) throw companyFail('company/invalid', `local_diff only holds ${LOCAL_DIFF_KEYS.join(', ')}.`, { field: 'local_diff', unknown, allowed: LOCAL_DIFF_KEYS })
  const diff = {}
  for (const key of LOCAL_DIFF_KEYS) {
    if (value[key] === undefined) continue
    if (value[key] === null) continue
    if (typeof value[key] !== 'string') throw companyFail('company/invalid', `local_diff.${key} is a string or null.`, { field: `local_diff.${key}` })
    const trimmed = value[key].trim()
    if (trimmed === '') continue
    if (trimmed.length > 8000) throw companyFail('company/invalid', `local_diff.${key} is longer than 8000 characters.`, { field: `local_diff.${key}` })
    diff[key] = trimmed
  }
  return Object.keys(diff).length === 0 ? null : diff
}

// M2-A4a B2: 项目级覆盖不能改公司管家自己的模型与思考档。管家也是项目成员，`local_diff`
// 本来允许给成员换模型——这条路径绕过了自改围栏，所以在这里按员工 id 单独拒绝，并把拒绝
// 记进审计。判定不看调用来自哪个项目，也不看调用者是谁：目标是自己就不行。
export const stewardLocalDiffRefusal = (state, employee, localDiff) => {
  if (localDiff === null || typeof localDiff !== 'object') return undefined
  const company = Object.values(state?.companies ?? {}).find(entry => entry?.status !== 'archived')
  if (company?.steward_employee_id === undefined || company.steward_employee_id !== employee?.id) return undefined
  if (employee?.status !== 'active') return undefined
  const blocked = ['model', 'effort'].filter(key => typeof localDiff[key] === 'string' && localDiff[key].trim() !== '')
  return blocked.length === 0 ? undefined : blocked
}

const requirementOf = (value) => {
  // L1 default: the owner accepts, so a project created in one line can be started and
  // accepted without first naming a second Bot.
  const requirement = value ?? 'owner_only'
  if (!ACCEPTANCE_REQUIREMENTS.includes(requirement)) throw companyFail('company/invalid', `acceptance_requirement is one of ${ACCEPTANCE_REQUIREMENTS.join(', ')}.`, { field: 'acceptance_requirement', allowed: ACCEPTANCE_REQUIREMENTS })
  return requirement
}

// `user` is the owner; anything else names an employee. owner_only work can only be
// accepted by the owner, so naming a Bot there is refused where it is configured, not
// only where acceptance would happen.
const acceptanceActorOf = (state, value, requirement, field = 'acceptance_actor') => {
  if (value === undefined || value === null || value === '') {
    if (requirement === 'owner_only') throw companyFail('project/owner-required', 'owner_only acceptance belongs to the owner; set acceptance_actor to "user".', { field })
    return undefined
  }
  const kind = actorKindOf(state, value)
  if (kind === 'owner') return 'user'
  if (kind === 'human') {
    const human = state.actors[value]
    if (human.status !== 'active') throw companyFail('actor/inactive', `Person ${human.name ?? value} is disabled; restore them before naming them as the acceptor.`, { field, actor_id: value })
    if (requirement === 'owner_only') throw companyFail('project/owner-required', 'owner_only acceptance belongs to the owner, not to a person.', { field, actor_id: value })
    return value
  }
  const employee = employeeOf(state, text(value, field, { max: 120 }))
  if (employee.status !== 'active') throw companyFail('employee/inactive', `Employee ${employee.id} is dismissed; re-activate them before naming them as the acceptor.`, { field, employee_id: employee.id })
  if (requirement === 'owner_only') throw companyFail('project/owner-required', 'owner_only acceptance belongs to the owner, not to a Bot.', { field, employee_id: employee.id })
  return employee.id
}

const expectedBots = (state, projectId) => activeMembers(state, projectId)
  .map(member => state.employees[member.employee_id]?.bot_id)
  .filter(botId => typeof botId === 'string')

const sameMembers = (left, right) => left.length === right.length && [...left].sort().join('\n') === [...right].sort().join('\n')

/**
 * The Bot that should lead the project group (M1b-1 item 4).
 *
 * The roster picks an admin of its own — the first Main Bot in the group — which a project
 * group usually does not hold, so the group ended up without one and every plain message was
 * answered by every member in turn. The coordinator is the member the project is run by, so it
 * leads the group when it is there. A draft with no coordinator keeps the roster's default.
 */
const coordinatorBot = (state, project, members) => {
  const assignment = project?.coordinator_assignment_id == null ? undefined : state?.members?.[project.coordinator_assignment_id]
  const employee = assignment === undefined ? undefined : state?.employees?.[assignment.employee_id]
  const botId = employee?.bot_id
  return typeof botId === 'string' && members.includes(botId) ? botId : undefined
}

// A group's goal as the project screens read it: enough to draw the card (title, status,
// stage progress) and nothing writable. The goal itself belongs to the group chat; a room
// without one, or a project without a room, answers null.
export const groupGoalView = (goal) => {
  if (goal === null || typeof goal !== 'object' || Array.isArray(goal)) return null
  const stages = Array.isArray(goal.stages) ? goal.stages : []
  const total = stages.length
  const current = Number.isInteger(goal.current) ? Math.min(Math.max(goal.current, 0), Math.max(total - 1, 0)) : 0
  return {
    title: typeof goal.title === 'string' ? goal.title : '',
    status: typeof goal.status === 'string' ? goal.status : 'active',
    stage: total === 0 ? 0 : current + 1,
    total,
    passed: stages.filter(stage => stage?.status === 'passed').length,
  }
}

// One project as a screen reads it: the two editable columns plus the read-only group goal.
// `brief` is normalized for old files that predate it. The old goal/deliverable/acceptance
// values stay in the record on disk but never leave it: a screen cannot show them or write
// them back, so nobody mistakes them for the project brief.
export const projectView = (project, groupGoal = null) => {
  const { goal, deliverable, acceptance, ...rest } = project
  return {
    ...rest,
    brief: typeof project.brief === 'string' ? project.brief : '',
    group_goal: groupGoalView(groupGoal),
  }
}

// One project as a screen reads it: the record, its active members, and the group chat it
// lives in with the drift already worked out. Shared by `project.get` and the HTTP read
// model, so both answer the same shape.
export const projectDetailOf = (state, project, roomMembers, roomGoalOf) => {
  const actual = roomMembers(project)
  const roomId = project.group_chat_ref
  const goal = typeof roomGoalOf === 'function' && typeof roomId === 'string' ? roomGoalOf(roomId) : null
  return {
    project: projectView(project, goal),
    members: activeMembers(state, project.id),
    group: {
      group_chat_ref: project.group_chat_ref,
      group_binding: project.group_binding ?? null,
      members: actual ?? null,
      drifted: actual === undefined ? null : !sameMembers(actual, expectedBots(state, project.id)),
    },
  }
}

export function projectHandlers({ groups = {}, workDir, checkWorkspace, onStewardRefusal = () => {} } = {}) {
  const rooms = {
    create: undefined,
    members: undefined,
    setMembers: undefined,
    ...groups,
  }

  // The goal belongs to the project's group chat, not to the company file, so it is read
  // through the roster at answer time. A project without a room, or a room without a goal,
  // answers null and the screen draws the empty state.
  const roomGoalOf = (roomId) => {
    if (typeof rooms.roomOf !== 'function' || typeof roomId !== 'string' || roomId === '') return null
    return rooms.roomOf(roomId)?.goal ?? null
  }

  // Where a project keeps its files when the screen names no folder: one directory per
  // project under the team workspace. `workDir` is a function because the folder module
  // installs after the company layer; reading it once at install time would always answer
  // undefined.
  const projectWorkspace = (projectId) => {
    if (typeof workDir !== 'function') return null
    const root = workDir()
    return typeof root === 'string' && root !== '' ? join(root, 'projects', projectId) : null
  }

  const workspaceOf = async (value, id) => {
    const chosen = optionalText(value, 'workspace_ref', 500)
    const fallback = projectWorkspace(id)
    if (!chosen || chosen === fallback) return fallback
    if (!checkWorkspace) return chosen
    try {
      return await checkWorkspace(chosen)
    } catch (error) {
      throw companyFail('company/invalid', error.message, { field: 'workspace_ref', folderProblem: error.details?.folderProblem })
    }
  }

  const groupFailure = (project, action, error) => companyFail('project/group-pending', `The project group ${project.group_chat_ref ?? ''} needs attention (${action}): ${error?.message ?? error}. Run project.group.reconcile.`, { project_id: project.id, room_id: project.group_chat_ref ?? null })

  async function bindGroup(project, name, members, now, state) {
    if (typeof rooms.create !== 'function') throw companyFail('project/group-failed', 'This dsh cannot create a group chat, so the project group was not made.', { project_id: project.id })
    let created
    try {
      created = await rooms.create({ name, members, admin: coordinatorBot(state, project, members) })
    } catch (error) {
      throw companyFail('project/group-failed', `The project group could not be created: ${error?.message ?? error}`, { project_id: project.id })
    }
    const roomId = typeof created === 'string' ? created : created?.id
    if (typeof roomId !== 'string' || roomId === '') throw companyFail('project/group-failed', 'The roster did not return a group id for the project group.', { project_id: project.id })
    project.group_chat_ref = roomId
    project.group_binding = { status: 'bound', room_id: roomId, synced_at: now() }
    return roomId
  }

  async function syncGroup(project, members, now) {
    if (typeof rooms.setMembers !== 'function') throw companyFail('project/group-failed', 'This dsh cannot change group members, so the project group was left alone.', { project_id: project.id })
    await rooms.setMembers(project.group_chat_ref, members)
    project.group_binding = { ...project.group_binding, status: 'bound', room_id: project.group_chat_ref, synced_at: now(), error: null }
  }

  // The coordinator post is also the group admin: promoting or demoting a member moves it
  // in the same breath, so the group never keeps an admin nobody holds. A host that cannot
  // change a group leaves it alone and the caller falls back to a reconcile warning.
  async function syncAdmin(project, state, now) {
    if (typeof rooms.setAdmin !== 'function') return
    const admin = coordinatorBot(state, project, expectedBots(state, project.id)) ?? null
    await rooms.setAdmin(project.group_chat_ref, admin)
    project.group_binding = { ...project.group_binding, status: 'bound', room_id: project.group_chat_ref, synced_at: now(), error: null }
  }

  // The member change is already in the state when the group refuses it; the save is kept
  // and the drift is reported as a warning on the success envelope, so the screen can say
  // "saved, group needs reconciling" instead of losing the edit or failing silently.
  const markPending = (project, action, error, now) => {
    project.group_binding = { ...project.group_binding, status: 'pending', room_id: project.group_chat_ref, error: `${action}: ${error?.message ?? error}`, failed_at: now() }
    return {
      code: 'group_pending',
      message: `The project was saved, but its group chat needs reconciling (${action}): ${error?.message ?? error}. Run project.group.reconcile.`,
      project_id: project.id,
      room_id: project.group_chat_ref,
    }
  }

  const roomMembers = (project) => {
    if (typeof rooms.members !== 'function') return undefined
    if (project.group_chat_ref == null) return undefined
    return rooms.members(project.group_chat_ref)
  }

  return {
    'project.create': async ({ state, payload, now }) => {
      const company = companyOf(state)
      const name = text(payload.name, 'name', { max: 80 })
      // M2-A3: the project brief is the second required column (1–2000 characters). The old
      // goal/deliverable/acceptance payload keys are ignored, not coerced, so a stale screen
      // cannot smuggle an old field back in.
      const brief = text(payload.brief, 'brief', { max: 2000 })
      // 来源部门跟着人走：界面不再挑部门，协调员与成员的部门自动去重派生；一个人都没选时
      // 用传入值兜底，再没有就用公司全部活跃部门（零部门雇人的第一个项目也建得出来）。
      const requested = Array.isArray(payload.source_department_ids) ? [...new Set(payload.source_department_ids.filter(Boolean))] : []
      const chosen = payload.coordinator_employee_id === undefined || payload.coordinator_employee_id === null || payload.coordinator_employee_id === ''
        ? undefined
        : employeeOf(state, text(payload.coordinator_employee_id, 'coordinator_employee_id', { max: 120 }))
      if (chosen !== undefined && chosen.status !== 'active') {
        throw companyFail('employee/inactive', `Employee ${chosen.id} is dismissed; re-activate them before making them the coordinator.`, { field: 'coordinator_employee_id', employee_id: chosen.id })
      }
      let sourceIds = requested
      if (sourceIds.length === 0) {
        sourceIds = Object.values(state.departments)
          .filter(department => department.company_id === company.id && department.status !== 'archived')
          .sort((left, right) => left.created_at - right.created_at)
          .map(department => department.id)
      }
      if (sourceIds.length === 0 && chosen !== undefined) sourceIds = [chosen.department_id]
      if (sourceIds.length === 0) {
        throw companyFail('project/invalid', 'This company has no department yet; hire the first employee and the default department comes with them.', { field: 'source_department_ids' })
      }
      for (const departmentId of sourceIds) departmentOf(state, text(departmentId, 'source_department_ids', { max: 120 }))

      // A project made in one line takes the first employee who can hold the job, so
      // creating does not require the coordinator dropdown first. The post is still the
      // person's role and can be moved later. 任意部门的活跃员工都能当协调员：来源部门由他补进来。
      const eligible = Object.values(state.employees)
        .filter(employee => employee.status === 'active' && typeof employee.bot_id === 'string' && employee.bot_id !== '')
        .sort((left, right) => left.created_at - right.created_at)
      const coordinator = payload.coordinator_employee_id === null ? undefined : chosen ?? eligible[0]
      if (coordinator !== undefined) {
        if (!sourceIds.includes(coordinator.department_id)) sourceIds.push(coordinator.department_id)
        if (coordinator.bot_id === null || coordinator.bot_id === undefined || coordinator.bot_id === '') {
          throw companyFail('project/coordinator-without-bot', `${coordinator.name} has no Bot yet, so the project group cannot hold them. Bind a Bot on the employee profile, or pick another coordinator.`, { field: 'coordinator_employee_id', employee_id: coordinator.id })
        }
      }
      const requirement = requirementOf(payload.acceptance_requirement)
      // L1 default: the owner accepts, so nobody has to name a second Bot before the first
      // project can start and be accepted.
      const actorValue = payload.acceptance_actor === undefined || payload.acceptance_actor === null || payload.acceptance_actor === ''
        ? (requirement === 'owner_only' ? 'user' : undefined)
        : payload.acceptance_actor
      const acceptanceActor = acceptanceActorOf(state, actorValue, requirement)
      const memoryEmployee = payload.memory_employee_id === undefined ? undefined : employeeOf(state, text(payload.memory_employee_id, 'memory_employee_id', { max: 120 }))
      if (memoryEmployee !== undefined && memoryEmployee.status !== 'active') throw companyFail('employee/inactive', `Employee ${memoryEmployee.id} is dismissed; re-activate them before naming them as the memory keeper.`, { field: 'memory_employee_id', employee_id: memoryEmployee.id })
      // A project group is optional now: one person can start working in the project
      // session without a room. Naming a group when nobody is there to lead it would make
      // an adminless room, so that combination is refused up front.
      const createGroup = payload.create_group === true
        || (payload.create_group !== false && coordinator !== undefined && typeof rooms.create === 'function')
      if (createGroup && coordinator === undefined) {
        throw companyFail('project/invalid', 'A project group needs a coordinator to lead it; name one or leave the group for later.', { field: 'create_group' })
      }

      const projectId = newId('prj')
      const project = {
        id: projectId,
        company_id: company.id,
        name,
        brief,
        source_department_ids: sourceIds,
        status: 'active',
        started_at: now(),
        group_chat_ref: null,
        group_binding: { status: 'unbound', room_id: null, synced_at: null },
        coordinator_assignment_id: null,
        acceptance_actor: acceptanceActor ?? null,
        acceptance_requirement: requirement,
        memory_assignment_id: memoryEmployee?.id ?? null,
        workspace_ref: await workspaceOf(payload.workspace_ref, projectId),
        scope_policy_version: 'm1a',
        approval_binding: null,
        chat_refs: [],
        active_baseline_revision: 0,
        created_at: now(),
        updated_at: now(),
        revision: 1,
      }
      state.projects[projectId] = project
      // A project is active immediately, even before its first member or group exists.
      // Legacy setup records still use project.start to complete their original checks.
      if (coordinator === undefined) {
        return {
          aggregate_id: projectId,
          body: { project, member: null, project_member: null, group_chat_ref: null },
          events: [{ type: 'project.created', data: { name, source_department_ids: sourceIds } }],
        }
      }
      const memberId = newId('pmm')
      const member = {
        id: memberId,
        project_id: projectId,
        employee_id: coordinator.id,
        role: 'coordinator',
        role_definition_version: 'm1a.1',
        membership_status: 'active',
        joined_at: now(),
        left_at: null,
        archived_at: null,
        assignment_scope: 'project',
        configuration_version: 1,
        source_template_version: null,
        local_diff: null,
        // Nothing is known to be missing yet: the Bot, its model and its skills are
        // checked by the host when the project starts.
        readiness: ['ready'],
      }
      state.members[memberId] = member
      project.coordinator_assignment_id = memberId
      joinProject(coordinator, projectId)
      syncSourceDepartments(state, project, sourceIds)
      const events = [{ type: 'project.created', data: { name, source_department_ids: project.source_department_ids } }]
      let roomId = null
      if (createGroup) {
        roomId = await bindGroup(project, name, [coordinator.bot_id], now, state)
        events.push({ type: 'project.group.bound', data: { room_id: roomId } })
      }
      return {
        aggregate_id: projectId,
        body: { project, member, project_member: member, group_chat_ref: roomId },
        events,
      }
    },

    // The draft is editable while it is setup, and also while it is active: the project
    // page fills in what creation left out. Only the fields below are writable; the
    // operation key and expected_revision come from the envelope, so a stale screen or a
    // retried request is caught before anything changes.
    'project.update': async ({ state, payload, now }) => {
      const project = projectOf(state, text(payload.project_id, 'project_id', { max: 120 }))
      const company = companyOf(state)
      // One company per M1: a project outside it is not addressed by this company's
      // screen, and answering as if it were would let a stale id write across companies.
      if (project.company_id !== company.id) {
        throw companyFail('project/not-found', `No project ${project.id} in this company.`, { project_id: project.id })
      }
      if (!OPEN.includes(project.status)) throw companyFail('project/state-conflict', `A project in ${project.status} cannot be changed.`, { project_id: project.id, status: project.status })
      const changes = []
      const setField = (field, max) => {
        if (payload[field] === undefined) return
        project[field] = text(payload[field], field, { max })
        changes.push(field)
      }
      const previousName = project.name
      setField('name', 80)
      // Old files may still be edited without ever naming `brief`: an update that does not
      // carry it leaves the record alone, and the screen shows the empty-state prompt.
      setField('brief', 2000)
      if (payload.workspace_ref !== undefined) {
        project.workspace_ref = await workspaceOf(payload.workspace_ref, project.id)
        changes.push('workspace_ref')
      }
      // Both halves of the acceptance pair are read before either is written: one request may
      // raise the requirement to owner_only and name the owner at the same time, and judging
      // the new requirement against the old actor would refuse a change that is in fact whole.
      const nextRequirement = payload.acceptance_requirement === undefined
        ? project.acceptance_requirement
        : requirementOf(payload.acceptance_requirement)
      const actorGiven = payload.acceptance_actor !== undefined
      const nextActor = actorGiven
        ? acceptanceActorOf(state, payload.acceptance_actor, nextRequirement) ?? null
        : project.acceptance_actor
      // owner_only work can only be accepted by the owner, so owner_only can never be left
      // with a Bot or nobody as the actor — it would create a project that can never be
      // accepted.
      if (nextRequirement === 'owner_only' && !isOwnerActor(state, nextActor)) {
        throw companyFail('project/owner-required', 'owner_only acceptance belongs to the owner; set acceptance_actor to "user".', { field: 'acceptance_actor' })
      }
      if (payload.acceptance_requirement !== undefined) {
        project.acceptance_requirement = nextRequirement
        changes.push('acceptance_requirement')
      }
      if (actorGiven) {
        project.acceptance_actor = nextActor
        changes.push('acceptance_actor')
      }
      if (payload.memory_assignment_id !== undefined) {
        const keeper = payload.memory_assignment_id === null || payload.memory_assignment_id === ''
          ? null
          : employeeOf(state, text(payload.memory_assignment_id, 'memory_assignment_id', { max: 120 }))
        if (keeper !== null) {
          if (keeper.status !== 'active') throw companyFail('employee/inactive', `Employee ${keeper.id} is dismissed; re-activate them before naming them as the memory keeper.`, { field: 'memory_assignment_id', employee_id: keeper.id })
          if (keeper.company_id !== project.company_id) throw companyFail('project/invalid', `Employee ${keeper.id} belongs to another company.`, { field: 'memory_assignment_id' })
        }
        project.memory_assignment_id = keeper?.id ?? null
        changes.push('memory_assignment_id')
      }
      if (changes.length === 0) throw companyFail('company/invalid', `project.update changes one of: ${UPDATABLE_FIELDS.join(', ')}.`, { fields: UPDATABLE_FIELDS })
      // 项目改名跟着改群名：胶囊和左栏显示的都是群名，群名停在旧值上，看的人会以为
      // 没改成。只在群名仍是旧项目名时跟随，自己给群起过名的不动。
      if (changes.includes('name') && typeof rooms.setName === 'function' && typeof project.group_chat_ref === 'string' && project.group_chat_ref !== '') {
        const room = typeof rooms.roomOf === 'function' ? rooms.roomOf(project.group_chat_ref) : undefined
        if (room?.name === previousName) {
          try {
            await rooms.setName(project.group_chat_ref, project.name)
          } catch {
            // 群名撞车时项目名照改，不让整笔改名失败；下一次改群名还能对齐。
          }
        }
      }
      project.updated_at = now()
      project.revision += 1
      return { aggregate_id: project.id, body: { project }, events: [{ type: 'project.updated', data: { fields: changes } }] }
    },

    'project.get': ({ state, payload }) => {
      const project = projectOf(state, text(payload.project_id, 'project_id', { max: 120 }))
      return { aggregate_id: project.id, mutates: false, body: projectDetailOf(state, project, roomMembers, roomGoalOf) }
    },

    'project.list': ({ state, payload }) => {
      const company = Object.values(state.companies).find(entry => entry.status !== 'archived')
      const projects = Object.values(state.projects)
        .filter(project => company === undefined || project.company_id === company.id)
        .filter(project => payload.status === undefined || project.status === payload.status)
        .sort((left, right) => left.created_at - right.created_at)
        .map(project => projectView(project, roomGoalOf(project.group_chat_ref)))
      return { aggregate_id: company?.id ?? null, mutates: false, body: { projects } }
    },

    'project.member.add': async ({ state, payload, now }) => {
      const project = projectOf(state, text(payload.project_id, 'project_id', { max: 120 }))
      if (!OPEN.includes(project.status)) throw companyFail('project/state-conflict', `A project in ${project.status} cannot take members.`, { project_id: project.id, status: project.status })
      const role = employeeRole(payload.role)
      const employee = employeeOf(state, text(payload.employee_id, 'employee_id', { max: 120 }))
      if (employee.status !== 'active') throw companyFail('employee/inactive', `Employee ${employee.id} is dismissed; re-activate them before adding them to a project.`, { field: 'employee_id', employee_id: employee.id })
      const addedDiff = payload.local_diff === undefined ? null : localDiffOf(payload.local_diff)
      const addedBlocked = stewardLocalDiffRefusal(state, employee, addedDiff)
      if (addedBlocked !== undefined) {
        onStewardRefusal({ area: 'project.member.add', employee_id: employee.id, fields: addedBlocked })
        throw companyFail('steward/self-edit-forbidden', '公司管家不能修改自己的模型、技能或权限，请联系老板处理。', { field: 'local_diff', blocked: addedBlocked })
      }
      const already = Object.values(state.members).find(member => member.project_id === project.id && member.employee_id === employee.id && member.membership_status !== 'left')
      if (already !== undefined) throw companyFail('project/member-exists', `Employee ${employee.id} is already in this project.`, { project_id: project.id, employee_id: employee.id, membership_status: already.membership_status })
      // The coordinator post is one, and it is filled by the first member given that role
      // (a draft created without a coordinator is completed this way).
      if (role === 'coordinator') {
        const current = project.coordinator_assignment_id == null ? undefined : state.members[project.coordinator_assignment_id]
        if (current !== undefined && current.membership_status === 'active') {
          throw companyFail('project/coordinator-exists', `The project already has a coordinator (${current.employee_id}).`, { project_id: project.id, coordinator_assignment_id: current.id })
        }
      }
      const memberId = newId('pmm')
      const member = {
        id: memberId,
        project_id: project.id,
        employee_id: employee.id,
        role,
        role_definition_version: 'm1a.1',
        membership_status: 'active',
        joined_at: now(),
        left_at: null,
        archived_at: null,
        assignment_scope: 'project',
        configuration_version: 1,
        source_template_version: null,
        local_diff: addedDiff,
        readiness: ['ready'],
      }
      state.members[memberId] = member
      joinProject(employee, project.id)
      syncSourceDepartments(state, project)
      if (role === 'coordinator') project.coordinator_assignment_id = memberId
      const events = [{ type: 'project.member.added', data: { employee_id: employee.id, role } }]
      // Naming the acceptor names the project's acceptance actor too (M4 fix): the role is
      // the only door the project screen offers for this, and a project left with no actor
      // makes every task stop in draft over a handle the user cannot reach. An actor that is
      // already named wins — the explicit choice is not overwritten by a later member.
      if (role === 'acceptor' && project.acceptance_actor == null) {
        project.acceptance_actor = employee.id
        events.push({ type: 'project.updated', data: { fields: ['acceptance_actor'] } })
      }
      let warning
      // The group is optional: a member joins the project even when no room exists yet.
      // Creating it stays an explicit action (`project.group.reconcile`), so adding people
      // never makes a room behind the person's back.
      if (project.group_chat_ref != null) {
        if (roomMembers(project) === undefined) {
          throw groupFailure(project, 'the project group is missing', 'no group chat')
        }
        try {
          await syncGroup(project, expectedBots(state, project.id), now)
        } catch (error) {
          warning = markPending(project, 'the member was saved', error, now)
        }
      }
      project.updated_at = now()
      return { aggregate_id: project.id, body: { project, member }, events, ...(warning === undefined ? {} : { warning }) }
    },

    'project.member.remove': async ({ state, payload, now }) => {
      const project = projectOf(state, text(payload.project_id, 'project_id', { max: 120 }))
      if (!OPEN.includes(project.status)) throw companyFail('project/state-conflict', `A project in ${project.status} cannot change members.`, { project_id: project.id, status: project.status })
      const employee = employeeOf(state, text(payload.employee_id, 'employee_id', { max: 120 }))
      const member = Object.values(state.members).find(entry => entry.project_id === project.id && entry.employee_id === employee.id && ['active', 'invited'].includes(entry.membership_status))
      if (member === undefined) throw companyFail('project/member-not-found', `Employee ${employee.id} is not an active member of this project.`, { project_id: project.id, employee_id: employee.id })
      const membership = payload.membership_status === 'removed' ? 'removed' : 'left'
      member.membership_status = membership
      member.left_at = now()
      member.left_reason = optionalText(payload.reason, 'reason', 500) ?? null
      // The coordinator post belongs to the project, not to the person: a member who
      // leaves frees it, so the next promotion can fill it (the group admin is rebuilt by
      // project.group.reconcile, not here).
      if (project.coordinator_assignment_id === member.id) project.coordinator_assignment_id = null
      // The department does not change: leaving a project ends the membership only, and
      // the employee (and its history) stays where it is (spec member semantics).
      leaveProject(employee, project.id)
      syncSourceDepartments(state, project)
      const remaining = expectedBots(state, project.id)
      let warning
      if (roomMembers(project) !== undefined) {
        try {
          await syncGroup(project, remaining, now)
        } catch (error) {
          warning = markPending(project, 'the removal was saved', error, now)
        }
      }
      project.updated_at = now()
      return { aggregate_id: project.id, body: { project, member }, events: [{ type: 'project.member.removed', data: { employee_id: employee.id, membership_status: membership } }], ...(warning === undefined ? {} : { warning }) }
    },

    // The role is what a member does in the project, not who they are: it can change
    // while the project runs, and the Bot stays in the group either way. The coordinator
    // post is still one — promoting a second member is refused, never a silent swap.
    'project.member.update': async ({ state, payload, now }) => {
      const project = projectOf(state, text(payload.project_id, 'project_id', { max: 120 }))
      if (!OPEN.includes(project.status)) throw companyFail('project/state-conflict', `A project in ${project.status} cannot change members.`, { project_id: project.id, status: project.status })
      const employee = employeeOf(state, text(payload.employee_id, 'employee_id', { max: 120 }))
      const member = Object.values(state.members).find(entry => entry.project_id === project.id && entry.employee_id === employee.id && entry.membership_status === 'active')
      if (member === undefined) throw companyFail('project/member-not-found', `Employee ${employee.id} is not an active member of this project.`, { project_id: project.id, employee_id: employee.id })
      // A membership is updated field by field: sending only local_diff must not silently
      // demote the coordinator to the default role.
      const role = payload.role === undefined ? member.role : employeeRole(payload.role)
      const localDiff = payload.local_diff === undefined ? undefined : localDiffOf(payload.local_diff)
      const diffBlocked = stewardLocalDiffRefusal(state, employee, localDiff)
      if (diffBlocked !== undefined) {
        onStewardRefusal({ area: 'project.member.update', employee_id: employee.id, fields: diffBlocked })
        throw companyFail('steward/self-edit-forbidden', '公司管家不能修改自己的模型、技能或权限，请联系老板处理。', { field: 'local_diff', blocked: diffBlocked })
      }
      const diffSame = localDiff === undefined || JSON.stringify(localDiff) === JSON.stringify(member.local_diff ?? null)
      if (role === member.role && diffSame) return { aggregate_id: project.id, mutates: false, body: { project, member } }
      if (role === 'coordinator') {
        const current = project.coordinator_assignment_id == null ? undefined : state.members[project.coordinator_assignment_id]
        if (current !== undefined && current.id !== member.id && current.membership_status === 'active') {
          throw companyFail('project/coordinator-exists', `The project already has a coordinator (${current.employee_id}).`, { project_id: project.id, coordinator_assignment_id: current.id })
        }
      }
      const previousRole = member.role
      if (member.role === 'coordinator' && project.coordinator_assignment_id === member.id) project.coordinator_assignment_id = null
      member.role = role
      syncSourceDepartments(state, project)
      if (role === 'coordinator') project.coordinator_assignment_id = member.id
      if (localDiff !== undefined) member.local_diff = localDiff
      member.configuration_version = (member.configuration_version ?? 1) + 1
      // A change of role is a change of the group: the member list stays the same, but the
      // admin moves with the coordinator post. Only done when the role really changed.
      let warning
      if (role !== previousRole && roomMembers(project) !== undefined) {
        try {
          await syncGroup(project, expectedBots(state, project.id), now)
          await syncAdmin(project, state, now)
        } catch (error) {
          warning = markPending(project, 'the role was saved', error, now)
        }
      }
      project.updated_at = now()
      return { aggregate_id: project.id, body: { project, member }, events: [{ type: 'project.member.updated', data: { employee_id: employee.id, role, ...(localDiff === undefined ? {} : { local_diff: localDiff }) } }], ...(warning === undefined ? {} : { warning }) }
    },

    'project.start': async ({ state, payload, now }) => {
      const project = projectOf(state, text(payload.project_id, 'project_id', { max: 120 }))
      if (project.status !== 'setup') throw companyFail('project/state-conflict', `Only a project in setup can start; this one is ${project.status}.`, { project_id: project.id, status: project.status })
      const blockers = []
      const members = activeMembers(state, project.id)
      const events = []
      // L1: the coordinator post fills itself from the first active member with a Bot, so a
      // one-person project starts without choosing anyone first. The post is still one, and
      // moving it later still goes through the member role.
      let coordinator = members.find(member => member.id === project.coordinator_assignment_id)
      if (coordinator === undefined) {
        const fallback = members.find((member) => {
          const employee = state.employees[member.employee_id]
          return employee?.status === 'active' && typeof employee.bot_id === 'string' && employee.bot_id !== ''
        })
        if (fallback !== undefined) {
          coordinator = fallback
          project.coordinator_assignment_id = fallback.id
          if (fallback.role !== 'coordinator') {
            fallback.role = 'coordinator'
            fallback.configuration_version = (fallback.configuration_version ?? 1) + 1
            events.push({ type: 'project.member.updated', data: { employee_id: fallback.employee_id, role: 'coordinator' } })
          }
        }
      }
      if (coordinator === undefined) blockers.push({ code: 'missing_input', field: 'coordinator', message: 'Assign a coordinator who is still an active member.' })
      for (const member of members) {
        const employee = state.employees[member.employee_id]
        if (employee === undefined || employee.status !== 'active') {
          blockers.push({ code: 'missing_input', field: 'member', employee_id: member.employee_id, message: `Employee ${member.employee_id} is not active.` })
          continue
        }
        const department = state.departments[employee.department_id]
        if (department === undefined || department.status === 'archived') {
          blockers.push({ code: 'missing_input', field: 'department', employee_id: employee.id, message: `Employee ${employee.id} has no usable department.` })
        }
      }
      const requirement = project.acceptance_requirement
      if (requirement === 'owner_only') {
        if (!isOwnerActor(state, project.acceptance_actor)) blockers.push({ code: 'owner_required', field: 'acceptance_actor', message: 'owner_only acceptance belongs to the owner; set acceptance_actor to "user".' })
      } else if (typeof project.acceptance_actor !== 'string' || isOwnerActor(state, project.acceptance_actor)) {
        blockers.push({ code: 'missing_input', field: 'acceptance_actor', message: 'Name the independent acceptance Bot.' })
      } else if (actorKindOf(state, project.acceptance_actor) === 'human') {
        const person = state.actors[project.acceptance_actor]
        if (person?.status !== 'active') blockers.push({ code: 'missing_input', field: 'acceptance_actor', message: 'The acceptance reviewer is not an active person.' })
      } else {
        const acceptor = state.employees[project.acceptance_actor]
        if (acceptor === undefined || acceptor.status !== 'active') blockers.push({ code: 'missing_input', field: 'acceptance_actor', message: 'The acceptance Bot is not an active employee.' })
      }
      // The memory keeper is optional: unset means the coordinator tidies the project's
      // memory at the end. Only a named keeper that cannot serve is a blocker.
      if (project.memory_assignment_id != null) {
        const keeper = state.employees[project.memory_assignment_id]
        if (keeper === undefined || keeper.status !== 'active') blockers.push({ code: 'missing_input', field: 'memory_assignment_id', message: 'The memory keeper is not an active employee.' })
        else if (keeper.acceptance_role !== 'memory_keeper') blockers.push({ code: 'missing_input', field: 'memory_assignment_id', message: 'The employee is not appointed as memory keeper.' })
      }
      // The folder derives itself: one directory per project under the team workspace, so a
      // start never waits on a folder decision. An explicit folder keeps priority.
      let workspaceFilled = false
      if (project.workspace_ref == null) {
        const derived = projectWorkspace(project.id)
        if (derived === null) blockers.push({ code: 'missing_input', field: 'workspace_ref', message: 'Give the project a workspace folder.' })
        else {
          project.workspace_ref = derived
          workspaceFilled = true
        }
      }
      if (blockers.length > 0) {
        throw companyFail('project/missing-input', `The project cannot start yet: ${blockers.map(blocker => blocker.message).join(' ')}`, { project_id: project.id, blockers })
      }
      const expected = expectedBots(state, project.id)
      // The group is optional. A project without one starts into its project session; the
      // first card still dispatches to `project:<id>:<bot>`, exactly as it would with a
      // room. A group that was bound and then vanished still stops the start — reconcile
      // is the explicit repair, and start never rebuilds silently.
      if (project.group_chat_ref != null) {
        const actual = roomMembers(project)
        if (actual === undefined) throw companyFail('project/group-pending', 'The project group is missing, so the project cannot start. Run project.group.reconcile.', { project_id: project.id, room_id: project.group_chat_ref })
        if (!sameMembers(actual, expected)) {
          throw companyFail('project/group-pending', `The project group holds ${actual.length} Bot(s), the project has ${expected.length} active member(s). Run project.group.reconcile.`, { project_id: project.id, room_id: project.group_chat_ref, expected, actual })
        }
      }
      project.status = 'active'
      project.started_at = now()
      project.updated_at = now()
      project.revision += 1
      project.group_binding = project.group_chat_ref == null
        ? { ...project.group_binding, status: 'unbound', room_id: null, synced_at: null }
        : { ...project.group_binding, status: 'bound', room_id: project.group_chat_ref, synced_at: now() }
      if (workspaceFilled) events.push({ type: 'project.updated', data: { fields: ['workspace_ref'] } })
      events.push({ type: 'project.started', data: { room_id: project.group_chat_ref ?? null } })
      return { aggregate_id: project.id, body: { project, readiness: { status: 'ready', blockers: [] } }, events }
    },

    'project.archive': async ({ state, payload, now }) => {
      const project = projectOf(state, text(payload.project_id, 'project_id', { max: 120 }))
      if (!OPEN.includes(project.status) && project.status !== 'paused') throw companyFail('project/state-conflict', `A project in ${project.status} cannot be archived.`, { project_id: project.id, status: project.status })

      const closedAt = now()
      const archived = []
      const left = []
      const suspended = new Set()
      if (project.memory_assignment_id != null) suspended.add(project.memory_assignment_id)
      for (const member of Object.values(state.members).filter(entry => entry.project_id === project.id)) {
        if (member.membership_status === 'active') {
          member.membership_status = 'archived_readonly'
          member.archived_at = closedAt
          member.archived_reason = 'project_archived'
          archived.push(member.employee_id)
        } else if (member.membership_status === 'invited') {
          member.membership_status = 'left'
          member.left_at = closedAt
          member.left_reason = 'project_archived'
          left.push(member.employee_id)
        }
        if (member.role === 'memory_keeper') suspended.add(member.employee_id)
      }
      // A memory keeper is suspended only when this project was her post. Archiving must not
      // take an employee out of another project she still serves: someone who keeps the
      // memory of another live project (setup/active/paused/delivering), or who still holds
      // an active membership in another running one (runningMembership), stays active and is
      // left out of `suspended_employees`. Members of this project were moved to
      // `archived_readonly` above, so they never count as serving elsewhere here.
      const keepsOtherLiveProject = employeeId => Object.values(state.projects ?? {})
        .some(entry => entry?.id !== project.id && LIVE.includes(entry?.status) && entry.memory_assignment_id === employeeId)
      const suspendedEmployees = []
      for (const employeeId of suspended) {
        const employee = state.employees[employeeId]
        if (employee === undefined || employee.status !== 'active') continue
        if (keepsOtherLiveProject(employeeId) || runningMembership(state, employeeId, project.id) !== undefined) continue
        employee.status = 'suspended'
        employee.updated_at = closedAt
        employee.revision = (employee.revision ?? 1) + 1
        suspendedEmployees.push(employeeId)
      }
      for (const employee of Object.values(state.employees)) if (Array.isArray(employee.project_ids) && employee.project_ids.includes(project.id)) leaveProject(employee, project.id)
      // 4.5: the host has no group-level read-only switch. The binding records the flag and
      // the response says who enforces it: the client locks the composer for an archived
      // project. A group that went missing is not rebuilt during archive (PRD D15); the
      // binding waits for a check.
      let groupStatus = 'unbound'
      let groupNote = 'The project has no group chat.'
      if (project.group_chat_ref != null) {
        const canRead = typeof rooms.members === 'function'
        const actual = canRead ? roomMembers(project) : undefined
        if (!canRead) {
          groupStatus = 'unknown'
          groupNote = 'This host cannot read the group, so its read-only state was not checked.'
        } else if (actual === undefined) {
          groupStatus = 'missing'
          groupNote = 'The project group is gone; the binding waits for a check and is not rebuilt during archive.'
        } else {
          groupStatus = 'readonly_client'
          groupNote = 'Writes to this group are refused by the server while the project is archived; the client also locks the composer.'
        }
        if (groupStatus === 'missing') project.group_binding = { ...project.group_binding, status: 'pending', error: 'group missing at archive' }
      }
      // Marked on every project, including one that never had a group: the binding is what
      // the client reads, and a later writer must not take the project for live.
      project.group_binding = { ...project.group_binding, readonly: true, checked_at: closedAt }

      project.status = 'archived'
      project.archived_at = closedAt
      project.updated_at = closedAt
      project.revision += 1
      const group = { room_id: project.group_chat_ref ?? null, readonly: true, enforced: 'server+client', status: groupStatus, note: groupNote }
      return {
        aggregate_id: project.id,
        // Keep the archive response shape for older clients. Historical rows stay read-only.
        body: { project, archived_members: archived, left_members: left, suspended_employees: suspendedEmployees, closed_tasks: [], unresolved: [], group },
        events: [{ type: 'project.archived', data: { archived_members: archived, left_members: left, suspended_employees: suspendedEmployees, closed_tasks: [], group: { room_id: group.room_id, readonly: true, enforced: 'server+client', status: groupStatus } } }],
      }
    },

    // Claim the group chat a project's team already talks in (G7 7.3). A group made outside
    // the company is bound to its project as it is: the roster is reported, never rewritten,
    // so claiming a room cannot kick anyone or rename anything. The first member edit after
    // the bind is what rewrites the roster, and `drifted` tells that screen whether it will.
    //
    // A room that already belongs to another project is refused rather than stolen. A project
    // that already lives in another room (the one its creation made) is rebound — that is what
    // a claim is for — and the old room is reported in `replaced`: its history stays where it
    // is while the project's cards and @'s move to the claimed room. A project with no active
    // employee is refused: its first member edit would rewrite the room from the empty
    // employee set and kick the very people the bind was for.
    'project.group.bind': ({ state, payload, now }) => {
      const project = projectOf(state, text(payload.project_id, 'project_id', { max: 120 }))
      if (!OPEN.includes(project.status)) throw companyFail('project/state-conflict', `A project in ${project.status} keeps its group as it is.`, { project_id: project.id, status: project.status })
      if (typeof rooms.roomOf !== 'function') throw companyFail('project/group-failed', 'This dsh cannot read group chats, so the binding was not checked.', { project_id: project.id })
      const roomId = text(payload.room_id ?? payload.chat_ref, 'room_id', { max: 120 })
      const room = rooms.roomOf(roomId)
      if (room === undefined) throw companyFail('project/group-not-found', `No group chat ${roomId}.`, { room_id: roomId, project_id: project.id })
      const other = Object.values(state.projects).find(entry => entry.id !== project.id && entry.group_chat_ref === roomId)
      if (other !== undefined) throw companyFail('project/group-bound', `Group chat ${roomId} already belongs to ${other.name}.`, { room_id: roomId, project_id: other.id })
      if (activeMembers(state, project.id).length === 0) {
        throw companyFail('project/group-empty', `The project has no active employee, so ${roomId} was not bound. Add the coordinator first; the first member edit would otherwise empty the group.`, { project_id: project.id, room_id: roomId })
      }
      const expected = expectedBots(state, project.id)
      if (expected.length === 0) throw companyFail('project/missing-input', 'The project has no active employee with a Bot, so the group cannot be claimed.', { project_id: project.id })
      const actual = Array.isArray(room.members) ? [...room.members] : []
      const drifted = !sameMembers(actual, expected)
      // Pressing bind twice answers as it is; a binding that had gone stale is healed in
      // place, which is a write but keeps the same room and so keeps the history.
      const settled = project.group_chat_ref === roomId && project.group_binding?.status === 'bound' && project.group_binding?.room_id === roomId
      const previousRoomId = project.group_chat_ref ?? null
      const replaced = !settled && previousRoomId !== null && previousRoomId !== roomId
        ? { room_id: previousRoomId, name: rooms.roomOf(previousRoomId)?.name ?? null }
        : undefined
      if (!settled) {
        project.group_chat_ref = roomId
        project.group_binding = { status: 'bound', room_id: roomId, synced_at: now() }
        project.updated_at = now()
        project.revision += 1
      }
      return {
        aggregate_id: project.id,
        ...(settled ? { mutates: false } : {}),
        body: {
          project,
          room: { id: room.id ?? roomId, name: room.name ?? null, members: actual },
          expected,
          actual,
          drifted,
          ...(replaced === undefined ? {} : { replaced }),
        },
        ...(settled ? {} : { events: [{ type: 'project.group.bound', data: { room_id: roomId, previous_room_id: previousRoomId, expected, actual, drifted } }] }),
      }
    },

    'project.group.reconcile': async ({ state, payload, now }) => {
      const project = projectOf(state, text(payload.project_id, 'project_id', { max: 120 }))
      if (!OPEN.includes(project.status)) throw companyFail('project/state-conflict', `A project in ${project.status} keeps its group as it is.`, { project_id: project.id, status: project.status })
      const expected = expectedBots(state, project.id)
      if (expected.length === 0) throw companyFail('project/missing-input', 'The project has no active member, so it has no group to reconcile.', { project_id: project.id })
      const actual = roomMembers(project)
      if (actual !== undefined && sameMembers(actual, expected)) {
        project.group_binding = { ...project.group_binding, status: 'bound', room_id: project.group_chat_ref, synced_at: now() }
        return { aggregate_id: project.id, mutates: false, body: { project, group_binding: project.group_binding, room_id: project.group_chat_ref } }
      }
      if (actual === undefined) {
        const roomId = await bindGroup(project, project.name, expected, now, state)
        project.updated_at = now()
        project.revision += 1
        return { aggregate_id: project.id, body: { project, group_binding: project.group_binding, room_id: roomId }, events: [{ type: 'project.group.bound', data: { room_id: roomId, repaired: true } }] }
      }
      await syncGroup(project, expected, now)
      project.updated_at = now()
      project.revision += 1
      return { aggregate_id: project.id, body: { project, group_binding: project.group_binding, room_id: project.group_chat_ref }, events: [{ type: 'project.group.reconciled', data: { expected } }] }
    },
  }
}
