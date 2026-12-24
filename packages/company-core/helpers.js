import { companyFail } from './store.js'
import { requiredText } from './validate.js'

const OPEN_PROJECTS = ['setup', 'active']
export const text = (value, field, max = 120) => requiredText(value, field, max)

export const projectOf = (state, id, { writable = true } = {}) => {
  const key = typeof id === 'string' ? id.trim() : ''
  if (key === '') throw companyFail('company/invalid', 'project_id is required.', { field: 'project_id' })
  const project = state.projects[key]
  if (project === undefined) throw companyFail('project/not-found', `No project ${id}.`, { project_id: id })
  if (writable && !OPEN_PROJECTS.includes(project.status)) {
    throw companyFail('project/state-conflict', `Project ${project.name} is ${project.status}; it cannot be changed.`, { project_id: project.id, status: project.status })
  }
  return project
}
