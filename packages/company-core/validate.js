// 公司层公共字段校验与按主键查找原语。
// 所有失败仍由调用方指定精确错误码，保证各命令对外契约完全一致。
import { companyFail } from './store.js'

export function requiredText(value, field, options = {}) {
  const opts = typeof options === 'number' ? { max: options } : (options ?? {})
  const {
    max = 120,
    min = 1,
    code = 'company/invalid',
    trim = true,
    requiredMessage = (name) => `${name} is required.`,
  } = opts
  const candidate = typeof value === 'string' ? (trim ? value.trim() : value) : ''
  const emptyCheck = typeof value === 'string' ? value.trim() : ''
  if (emptyCheck.length < min || candidate.length < min) {
    throw companyFail(code, requiredMessage(field), { field })
  }
  if (candidate.length > max) {
    throw companyFail(code, `${field} is longer than ${max} characters.`, { field, max })
  }
  return candidate
}

export function optionalText(value, field, options = {}) {
  const opts = typeof options === 'number' ? { max: options } : (options ?? {})
  const {
    max = 2000,
    code = 'company/invalid',
    empty = undefined,
    strictType = false,
    blankAsEmpty = true,
  } = opts
  if (value === undefined || value === null) return empty
  if (strictType) {
    if (typeof value !== 'string') throw companyFail(code, `${field} must be text.`, { field })
    const trimmed = value.trim()
    if (trimmed === '') return empty
    if (trimmed.length > max) throw companyFail(code, `${field} is longer than ${max} characters.`, { field, max })
    return trimmed
  }
  if (value === '' || (blankAsEmpty && typeof value === 'string' && value.trim() === '')) return empty
  return requiredText(value, field, { max, code })
}

export function byIdOrThrow(table, id, {
  code = 'company/not-found',
  message = `No record ${id}.`,
  details = {},
  archivedStatus = null,
  archivedCode = code,
  archivedMessage = message,
  archivedDetails = details,
} = {}) {
  const row = table?.[id]
  if (row === undefined) throw companyFail(code, message, details)
  if (archivedStatus !== null && row.status === archivedStatus) {
    throw companyFail(archivedCode, archivedMessage, archivedDetails)
  }
  return row
}

export const onlyCompany = (state) => Object.values(state?.companies ?? {}).find(company => company.status !== 'archived')

export function companyOf(state, message = 'Create the company before this action.') {
  const company = onlyCompany(state)
  if (company === undefined) throw companyFail('company/not-found', message, {})
  return company
}

export function departmentOf(state, id, field = 'department_id') {
  return byIdOrThrow(state?.departments, id, {
    code: 'department/not-found',
    message: `No department ${id}.`,
    details: { field, department_id: id },
    archivedStatus: 'archived',
  })
}

export function employeeOf(state, id, field) {
  return byIdOrThrow(state?.employees, id, {
    code: 'employee/not-found',
    message: `No employee ${id}.`,
    details: field === undefined ? { employee_id: id } : { field, employee_id: id },
  })
}
