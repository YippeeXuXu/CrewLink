import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_COORDINATION_MODE } from '../shared/collaboration-limits.js';
import { toolOutcome } from '../shared/tool-status.js';
import { FILE_TOOLS, CrewLinkError, principalOf } from './shared.mjs';
import { isRetiredSkill } from '../company-core/builtin-templates.js';
import { summaryText } from './team-setup.mjs';

export function companyDetail(store) {
  const {name, description} = store.getCompany();
  return {name, description};
}

export function projectDetail(store, project, approvals) {
  const {id, name, status, goal, description, workspaceDir, sandboxLimit, allowAutoReview, allowExternalDownload, coordinationMode} = project;
  const members = project.members.filter(m => m.principalId.startsWith('local:'))
    .map(m => ({employeeId:m.principalId.slice(6), role:m.role}));
  const activeGrants = (approvals?.listActiveGrants({projectId:id}) ?? []).filter(g => g.scope === 'approve_project')
    .map(({id,employeeId,requesterPrincipalId,actionKind,scopeLabel}) => ({id,employeeId,requesterPrincipalId,actionKind,scopeLabel}));
  return { id, name:summaryText(name), status, goal, description, workspaceDir, localDir:workspaceDir, ownerPrincipalId:project.ownerPrincipalId, sandboxLimit, allowAutoReview, allowExternalDownload,
    coordinationMode, defaultCoordinationMode:DEFAULT_COORDINATION_MODE,
    members, activeGrants, lastMessageAt:store.lastProjectActivity(id) };
}

export function effectiveModel(store, employee) {
  try {
    const {providerAccountId,modelId,reasoningEffort} = store.resolveEmployeeModel(employee);
    return modelId ? {providerAccountId:providerAccountId ?? null,modelId:summaryText(modelId),reasoningEffort} : null;
  } catch (error) {
    if (error.code !== 'provider/default-model-required') throw error;
    return null;
  }
}

// Ignore code blocks and ordinary inline code. Unknown identifiers need a skill cue
// or the structured spelling of a CrewLink skill, such as tech-validate.
export function skillWarnings(persona, library) {
  const enabled = new Set(library.filter(skill => skill.enabled).flatMap(skill => [skill.id, skill.name]));
  const disabled = new Set(library.filter(skill => !skill.enabled).flatMap(skill => [skill.id, skill.name]));
  const refs = new Set();
  let section = false;
  for (const line of persona.replace(/```[\s\S]*?```/g, '').split(/\r?\n/)) {
    if (/^\s*#/.test(line)) section = /技能|\bskills?\b/i.test(line);
    const explicit = section || /技能|\bskills?\b|read_skill/i.test(line);
    for (const [,key] of line.matchAll(/`([\w.:-]{1,256})`/g)) {
      if (enabled.has(key) || disabled.has(key) || (explicit && /^[a-z][a-z\d]*(?:[-_.:][a-z\d]+)+$/i.test(key)) || /^(?:tech|company|crewlink)-[a-z\d-]+$/.test(key)) refs.add(key);
    }
    if (explicit) for (const [key] of line.matchAll(/\b[a-z][a-z\d]*(?:-[a-z\d]+)+\b/gi)) refs.add(key);
  }
  return [...refs].filter(key => !enabled.has(key) && !isRetiredSkill(key))
    .map(skillId => disabled.has(skillId)
      ? {skillId, reason:'disabled', message:'此技能已停用'}
      : {skillId, reason:'missing', message:'技能库中不存在此技能'});
}

export function employeeDetail(store, registry, actor, employeeId, library = registry.list(actor)) {
  const row = store.getEmployee(employeeId);
  if (!row) throw new CrewLinkError('employee/not-found');
  const {id,name,status,role,persona = '',providerAccountId,modelId,sandbox,approval,reviewer,reasoningEffort,templateKey = null,templateDetached = false} = row;
  const tools = row.tools?.length ? row.tools : [...FILE_TOOLS];
  return {id,name,status,role,persona,providerAccountId,modelId,effectiveModel:effectiveModel(store,row),sandbox,approval,reviewer,
    reasoningEffort,templateKey,templateDetached,tools,toolsLabel:FILE_TOOLS.every(tool => tools.includes(tool)) ? '标准项目工具已配齐' : '使用自定义项目工具',
    skillWarnings:skillWarnings(persona,library)};
}

// Query only on an explicit detail read, never while preparing a batch edit.
// The owner's visibility filter runs before grouping the latest receipts.
export function employeeToolHistory(store, actor, employeeId, project) {
  const principal = 'local:' + employeeId;
  const roomId = project?.id ?? 'private:' + principalOf(actor) + ':' + employeeId;
  if (project && !project.members.some(member => member.principalId === principal))
    throw new CrewLinkError('auth/setup-denied');
  const recent = new Map();
  for (const message of store.ownerMessagesNewest(roomId,actor,principal)) {
    const {assignment,toolNames} = message.contextTrace ?? {};
    if (message.role !== 'assistant' || !Array.isArray(toolNames) || recent.has(assignment)
        || !['direct','delegated','review','external'].includes(assignment)) continue;
    const attempts = (message.process ?? []).map(step => ({ name:step.toolName, outcome:toolOutcome(step) }));
    recent.set(assignment,{assignment,createdAt:message.createdAt,toolNames,attempts});
    if (recent.size === 4) break;
  }
  return {roomId,effectivePolicy:store.effectiveEmployeePolicy(employeeId,project?.id),recent:[...recent.values()]};
}

export function employeeReceipt(before, after) {
  const {id,name,role,status,skillWarnings} = after;
  const changedFields = ['name','role','persona','templateKey','templateDetached','providerAccountId','modelId','reasoningEffort',
    'sandbox','approval','reviewer','tools'].filter(field => !isDeepStrictEqual(before?.[field],after[field]));
  const lengths = key => ({ before:before?.[key]?.length ?? 0, after:after[key].length });
  const roleLength = lengths('role'), personaLength = lengths('persona');
  const summary = name + ' 的岗位由 ' + roleLength.before + ' 字变为 ' + roleLength.after + ' 字，工作说明由 ' +
    personaLength.before + ' 字变为 ' + personaLength.after + ' 字。';
  return {id,name,role,status,changedFields,roleLength,personaLength,summary,skillWarnings};
}
