// The one-shot migration (G7 7.3): the Bots and group chats that already live in the team
// file are moved into the company in the one order that keeps live work safe — department,
// employees, then groups claimed by projects. It reads the roster through lookups and never
// writes it, and it drives the same `employee.create` and `project.group.bind` handlers the
// screens use, so a migrated row and a hand-made row cannot drift apart.
//
// Everything happens inside the command's single draft (commands.js): a failure half-way
// through leaves the company file exactly as it was, and a second run answers "already
// there" for every row it wrote the first time — the command is the retry.
//
// What it deliberately does not do: create projects (a project's brief is a person's words,
// not a guess), create departments (the department is the
// caller's), write the roster (the bind only reports members), or migrate memories (their
// `project_id` stays as it is; re-attaching is a per-row manual action).
import { requiredText as text } from './validate.js'

// The refusals a migration skips instead of failing: a private Bot, a Bot that already holds
// a profile, and a name the profile layer cannot take all belong in the report as skipped
// rows, while any other refusal is a fact about the company the caller has to see.
const EMPLOYEE_SKIPS = {
  'employee/unknown-bot': 'unknown_bot',
  'employee/private-bot': 'private_bot',
  'employee.bot_already_employed': 'already_employed',
}

// The same for groups: a room another project owns, a project with no employee, a project
// that is not open, and a room id that no longer exists are claims a person is walked
// through in the claim screen; running into them again must not undo the employees already
// written in this same command.
const GROUP_SKIPS = {
  'project/group-not-found': 'room_not_found',
  'project/group-bound': 'room_taken',
  'project/group-empty': 'project_empty',
  'project/missing-input': 'project_without_bot_members',
  'project/not-found': 'project_not_found',
}

const activeProfileOf = (state, botId) => Object.values(state.employees)
  .find(profile => profile.status === 'active' && profile.bot_id === botId)

const failureOf = error => ({
  code: typeof error?.code === 'string' ? error.code : null,
  message: typeof error?.message === 'string' ? error.message : String(error),
  details: error?.details ?? {},
})

export function migrateHandlers({ bots = () => [], createEmployee, bindGroup } = {}) {
  return {
    // Input: `department_id` (required), `bindings` (optional `[{room_id, project_id}]`).
    // Output: one report with what was created, what was skipped and why, and the member
    // check of every group binding — the check is the command's own验收 line: the room's
    // members versus the project's active employees.
    'company.migrate': async ({ state, payload, now }) => {
      const departmentId = text(payload.department_id, 'department_id', { max: 120 })
      const department = state.departments[departmentId]
      if (department === undefined || department.status === 'archived') {
        throw companyFail('department/not-found', `No department ${departmentId}.`, { field: 'department_id', department_id: departmentId })
      }
      if (typeof createEmployee !== 'function') throw companyFail('company/unsupported', 'This build cannot create employee profiles.', {})
      if (typeof bindGroup !== 'function') throw companyFail('company/unsupported', 'This build cannot bind group chats.', {})

      const created = []
      const skippedEmployees = []
      const events = []

      // Order matters: every group claim below checks the project's active employees, so the
      // profiles are written first, in this same draft. One Bot per row, in host order.
      for (const bot of bots()) {
        if (bot === null || bot === undefined || typeof bot.id !== 'string' || bot.id === '') continue
        const existing = activeProfileOf(state, bot.id)
        if (existing !== undefined) {
          skippedEmployees.push({ bot_id: bot.id, name: bot.name ?? null, employee_id: existing.id, reason: 'already_employed' })
          continue
        }
        try {
          const outcome = await createEmployee({
            state,
            payload: {
              bot_id: bot.id,
              department_id: department.id,
              // The Bot's own words are the best default a migration can offer; a person
              // edits them later like any other profile.
              ...(typeof bot.name === 'string' && bot.name.trim() !== '' ? { name: bot.name } : {}),
              ...(typeof bot.role === 'string' && bot.role.trim() !== '' ? { role: bot.role } : {}),
            },
            now,
          })
          const employee = outcome?.body?.employee
          created.push({ employee_id: employee?.id ?? null, bot_id: bot.id, name: employee?.name ?? bot.name ?? null })
          events.push(...(outcome?.events ?? []))
        } catch (error) {
          const reason = EMPLOYEE_SKIPS[error?.code]
          if (reason === undefined) throw error
          skippedEmployees.push({ bot_id: bot.id, name: bot.name ?? null, reason, message: failureOf(error).message })
        }
      }

      const bindings = payload.bindings === undefined || payload.bindings === null ? [] : payload.bindings
      if (!Array.isArray(bindings)) throw companyFail('company/invalid', 'bindings is an array of {room_id, project_id}.', { field: 'bindings' })
      const groups = []
      for (const [index, binding] of bindings.entries()) {
        const roomId = text(binding?.room_id, `bindings[${index}].room_id`, { max: 120 })
        const projectId = text(binding?.project_id, `bindings[${index}].project_id`, { max: 120 })
        try {
          const outcome = await bindGroup({ state, payload: { project_id: projectId, room_id: roomId }, now })
          const body = outcome?.body ?? {}
          groups.push({
            room_id: roomId,
            project_id: projectId,
            status: outcome?.mutates === false ? 'skipped' : 'bound',
            ...(outcome?.mutates === false ? { reason: 'already_bound' } : {}),
            expected: body.expected ?? [],
            actual: body.actual ?? [],
            drifted: body.drifted ?? null,
          })
          events.push(...(outcome?.events ?? []))
        } catch (error) {
          const reason = GROUP_SKIPS[error?.code] ?? (error?.code === 'project/state-conflict' ? (error?.details?.status === undefined ? 'project_in_another_room' : 'project_not_open') : undefined)
          if (reason === undefined) throw error
          groups.push({ room_id: roomId, project_id: projectId, status: 'skipped', reason, message: failureOf(error).message, details: failureOf(error).details })
        }
      }

      return {
        aggregate_id: department.id,
        ...(events.length === 0 ? { mutates: false } : {}),
        body: {
          department: { id: department.id, name: department.name },
          employees: { created, skipped: skippedEmployees },
          groups,
          counts: {
            employees_created: created.length,
            employees_skipped: skippedEmployees.length,
            groups_bound: groups.filter(group => group.status === 'bound').length,
            groups_skipped: groups.filter(group => group.status === 'skipped').length,
            groups_drifted: groups.filter(group => group.drifted === true).length,
          },
          // The check screen's other half: what a claim will look like before it is made.
          // While `bindings` is empty this is the whole roster — every Bot found and whether
          // it already holds a profile.
          roster: {
            bots: created.length + skippedEmployees.length,
            bound: created.length,
            already: skippedEmployees.filter(row => row.reason === 'already_employed').length,
          },
        },
        events,
      }
    },
  }
}
