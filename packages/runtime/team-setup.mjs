import { isDeepStrictEqual } from 'node:util';
import { pickRandomEnglishName } from '../shared/english-names.js';
import { isTemplateMatchingEmployee } from '../shared/template-match.js';
import { friendlyModelName, reasoningOptionsForModel, alignReasoningEffort, REASONING_LABELS } from '../shared/model-reasoning.js';
import { employeePolicy, projectPolicy, permissionPreset, PERMISSION_LABELS } from '../shared/employee-permissions.js';
import { DEFAULT_COORDINATION_MODE } from '../shared/collaboration-limits.js';
import { CrewLinkError } from './shared.mjs';

const effort = { ...REASONING_LABELS, off: '默认', on: '自动', none: '关闭' };
const normalize = name => name.trim().toLowerCase();
const singleLine = value => String(value).replace(/[\r\n\u2028\u2029]/g, ' ');
const invalid = () => { throw new CrewLinkError('setup/invalid-arguments'); };

// Only display metadata. Drop descriptions or labels containing pasted credentials or endpoints.
export function summaryText(value) {
  const line = singleLine(value ?? '').trim();
  return /(?:https?:\/\/|\/Users\/|\/home\/|\bsk-[\w-]{6,}|\bbearer\s+\S+|(?:api[_ -]?key|token|password|secret|密钥)\s*[:=：]\s*\S+)/i.test(line) ? '[已隐藏]' : line;
}

export function selectableModels(account, defaults) {
  if (!account?.enabled) return [];
  const ids = new Set([...(account.discoveredModels ?? []), ...(account.manualModels ?? [])]);
  if (!ids.size && defaults.providerAccountId === account.id && defaults.modelId) ids.add(defaults.modelId);
  return [...ids].filter(value => summaryText(value) === value);
}

// Prefer the owner's configured account. Match tiers by published model names,
// never infer a price or invent a model outside the account's available list.
export function recommendModel(template, accounts, defaults) {
  if (template.providerAccountId || template.modelId) return null;
  const candidates = accounts.flatMap(row => selectableModels(row, defaults).map(modelId => ({ providerAccountId: row.id, modelId })));
  const preferred = candidates.filter(row => row.providerAccountId === defaults.providerAccountId);
  const pool = preferred.length ? preferred : candidates;
  const tier = { fast: /mini|flash|lite|haiku|nano|fast|deepseek-chat/i, reasoning: /reason|opus|(?:^|[-/])(?:r1|o[134]|pro|deep)(?:$|[-.])/i }[template.modelTier];
  const selected = (tier && pool.find(row => tier.test(row.modelId))) || pool.find(row => row.modelId === defaults.modelId) || pool[0];
  if (!selected) return null;
  const account = accounts.find(row => row.id === selected.providerAccountId);
  return { ...selected, reasoningEffort: alignReasoningEffort(selected.modelId, template.reasoningEffort, account) };
}

export function confirmation(question, label) {
  return { question, recommended: 'confirm', options: [{ id: 'confirm', label }, { id: 'decline', label: '暂不执行' }], multiSelect: false, allowCustom: false };
}

export function resolveEffort(value, modelId, account) {
  if (value !== 'max' || account?.reasoningLevelsByModel?.[modelId]?.includes('max')) return value;
  const { options } = reasoningOptionsForModel(modelId, account);
  return options.findLast(option => option.value !== 'none').value;
}

export function describeProjectOptions(input, creating = false, current) {
  const {sandboxLimit,allowAutoReview} = projectPolicy(input, current);
  const mode = input.coordinationMode ?? (creating && DEFAULT_COORDINATION_MODE);
  return [
    creating && (input.includeSteward ? '同时邀请管家入群。' : '管家不加入项目群。'),
    input.goal !== undefined && ('长期目标：' + (input.goal || '清空')),
    input.description !== undefined && ('项目背景：' + (input.description || '清空')),
    mode && '协作方式：' + ({direct:'由交付人直接交付',coordinator_summary:'协调员自动汇总',off:'关闭自动汇总及直交提示'})[mode] + '。',
    (creating || input.sandboxLimit) && (sandboxLimit === 'inherit' ? '沿用员工的文件访问权限。' : '项目内最高为「' + (sandboxLimit === 'read_only' ? '只读' : '项目文件夹可写') + '」。'),
    (creating || input.allowAutoReview !== undefined) && (allowAutoReview ? '允许员工使用智能把关。' : '项目内禁用智能把关。'),
    (creating || input.allowExternalDownload !== undefined) && (input.allowExternalDownload !== false ? '允许获授权的外部成员下载文件。' : '禁止外部成员下载文件。'),
  ].filter(Boolean).join('\n');
}

export function planTeam(args, workspaceStore, proposedNames = []) {
  const { goal, projectName, roles = [], localDir: directory, projectGoal, projectDescription, ...options } = args;
  const projectOptions = { ...options, goal:projectGoal, description:projectDescription };
  if (!projectName && (projectGoal !== undefined || projectDescription !== undefined || Object.keys(options).length)) invalid();
  if (directory && !projectName) invalid();
  const localDir = directory && workspaceStore.existingProjectDirectory(directory);
  if (!roles.length) {
    if (projectName) invalid();
    return { mode: 'self', goal };
  }
  if (roles.length > 1 && !projectName) invalid();
  if (projectName && workspaceStore.listProjects().some(row => row.status === 'active' && normalize(row.name) === normalize(projectName))) {
    throw new CrewLinkError('project/already-exists');
  }
  const roster = workspaceStore.listEmployees(), names = roster.map(row => row.name);
  const taken = new Set(), reserved = new Set(roles.map(row=>row.employeeId).filter(Boolean));
  const members = roles.map(({ templateKey, employeeId, name, model, sandbox, approval, reviewer, role, persona, reasoningEffort }, index) => {
    const custom = sandbox || approval || reviewer || role || persona || reasoningEffort || model;
    if ((!templateKey && !employeeId) || (employeeId && (name || custom || /^(peer|human):/.test(employeeId))) || templateKey === 'assistant') invalid();
    const account = model && workspaceStore.getProviderAccount(model.providerAccountId);
    if (model && !selectableModels(account, workspaceStore.getDefaultModelConfig()).includes(model.modelId)) invalid();
    const template = templateKey && workspaceStore.getTemplate(templateKey);
    const current = employeeId ? workspaceStore.getEmployee(employeeId)
      : custom ? null : roster.find(row => row.status === 'active' && row.id !== 'steward' && !taken.has(row.id) && !reserved.has(row.id) && isTemplateMatchingEmployee(row, template));
    if (employeeId && (!current || current.status !== 'active' || current.id === 'steward'
      || (template && !isTemplateMatchingEmployee(current, template)))) throw new CrewLinkError('employee/unavailable');
    if (current && taken.has(current.id)) invalid();
    if (current) taken.add(current.id);
    const proposed = name?.trim() || proposedNames[index] || pickRandomEnglishName(names);
    if (!current && names.some(value => normalize(value) === normalize(proposed))) throw new CrewLinkError('employee/already-exists');
    if (!current) names.push(proposed);
    const profile = current ?? { ...template, ...template.recommendedModel, name: proposed,
      ...employeePolicy({ sandbox, approval, reviewer }, template),
      ...(model && { ...model, reasoningEffort: template.reasoningEffort === 'inherit' ? 'inherit' : alignReasoningEffort(model.modelId, template.reasoningEffort, account) }) };
    if (!current) {
      if (role) profile.role = role;
      profile.persona = persona ?? template.prompt;
      if (reasoningEffort) {
        const defaults = workspaceStore.getDefaultModelConfig(), accountId = profile.providerAccountId ?? defaults.providerAccountId;
        profile.reasoningEffort = resolveEffort(reasoningEffort, profile.modelId ?? defaults.modelId, account ?? (accountId && workspaceStore.getProviderAccount(accountId)));
      }
    }
    const models = [workspaceStore.resolveEmployeeModel(profile)].map(({ providerAccountId, modelId, reasoningEffort, baseUrl, label, vendor }) =>
      ({ providerAccountId, modelId, reasoningEffort, baseUrl, label, vendor }));
    if (!models.length || models.some(model => !model.modelId || (!model.providerAccountId && !profile.providerConfig))) throw new CrewLinkError('provider/default-model-required');
    return { employeeId: current?.id, templateKey, profile, models, customPersona: persona };
  });
  return { mode: projectName ? 'project' : 'private', projectName, localDir, goal, members, projectOptions };
}

export function describeModel(modelId, reasoningEffort) {
  const name = friendlyModelName(summaryText(modelId)) || '默认模型';
  const strength = effort[reasoningEffort];
  if (!strength || strength === '默认') return name;
  return name + (reasoningEffort === 'none' ? '，关闭思考' : '，回答深度设为「' + strength + '」');
}

function teamQuestion(plan) {
  const group = plan.mode === 'project';
  const lines = [group ? `我准备新建项目群「${singleLine(plan.projectName)}」，邀请你和以下同事入群，并发出第一单。` : '我会把第一单发给这位同事，你可以在私聊里跟进。'];
  if (group) lines.push(describeProjectOptions(plan.projectOptions, true));
  if (plan.localDir) lines.push('项目文件将放在 ' + plan.localDir);
  for (const [index, member] of plan.members.entries()) {
    const { profile, models } = member;
    const role = group ? (index ? '担任执行人' : '担任协调员，接第一单') : '接第一单';
    lines.push(`${member.employeeId ? '请现有同事' : '新聘'} ${singleLine(profile.name)}（${singleLine(profile.role || '员工')}）${role}。`);
    const choices = models.map(model => (model.label ? '通过「' + summaryText(model.label) + '」' : '') + '使用 ' + describeModel(model.modelId, model.reasoningEffort));
    lines.push(`${choices.join(' 或 ')}，权限为「${PERMISSION_LABELS[permissionPreset(profile)]}」。`);
    if (member.customPersona) lines.push('工作说明如下。\n' + summaryText(profile.persona));
  }
  lines.push(`第一单会这样发给对方。\n${plan.goal}`);
  return confirmation(lines.join('\n'), group ? '确认建群并派单' : '确认安排并派单');
}

export async function runTeamSetup({ args, context, automatic, workspaceStore, skillRegistry, authorize, postProjectMessage }) {
  const { actor, setupState = {} } = context;
  const check = () => {
    authorize(context);
    if (context.employeeId !== 'steward' || workspaceStore.effectiveEmployeePolicy(context.employeeId).sandbox === 'read_only' || skillRegistry.getEnabled('company-steward')?.source !== 'builtin') {
      throw new CrewLinkError('auth/setup-denied');
    }
  };
  check();
  const plan = planTeam(args, workspaceStore);
  if (plan.mode === 'self') return { status: 'private', advice: '本次在当前私聊直接完成，无需建员或建群。' };
  if (!postProjectMessage) throw new CrewLinkError('auth/setup-denied');
  const projectName = plan.projectName ?? null;
  if (!automatic) {
    if (!context.confirmSetup) throw new CrewLinkError('auth/setup-denied');
    setupState.closed = true;
    let answer;
    try { answer = await context.confirmSetup(teamQuestion(plan)); }
    finally { setupState.closed = false; }
    if (!confirmed(answer)) return {
      confirmed: false, status: 'denied', projectId: null, projectName, createdEmployees: [], reusedEmployees: [],
      firstTaskSent: false, firstTaskRunStarted: false, summary: '已拒绝组队，未建群或聘用员工，首单未发出。',
    };
    check();
    const refreshed = planTeam(args, workspaceStore, plan.members.map(row => row.profile.name));
    if (!isDeepStrictEqual(plan, refreshed)) throw new CrewLinkError('setup/plan-changed');
  }
  const { projectId, employeeIds, message } = workspaceStore.commitTeam(plan, actor);
  const people = plan.members.map(({ profile }, i) => ({ id: employeeIds[i], name: profile.name }));
  const result = {
    ...(automatic ? { automatic: true } : { confirmed: true }), projectId: projectId ?? null, projectName, employeeIds, messageId: message.messageId, roomId: message.roomId,
    createdEmployees: people.filter((_, i) => !plan.members[i].employeeId),
    reusedEmployees: people.filter((_, i) => plan.members[i].employeeId), firstTaskSent: true,
  };
  const summary = projectId ? `${automatic ? '已建群' : '已确认并建群'}「${singleLine(projectName)}」，首单已发出`
    : automatic ? '首单已通过私聊发出' : '已确认私聊安排，首单已发出';
  // The durable kickoff is the transaction boundary. A failed model launch
  // must never turn into a second hire or a second delivery of the same task.
  try {
    const run = await postProjectMessage(message, employeeIds[0], actor, context);
    if (run?.runId) return { ...result, status: 'started', runId: run.runId, firstTaskRunStarted: true, summary: summary + '并启动运行。' };
  } catch { /* Report the persisted task separately from model availability. */ }
  return { ...result, status: 'created_not_started', firstTaskRunStarted: false, summary: summary + '，员工尚未启动。请到目标会话核对。', advice: '请勿重复组队。' };
}

export const confirmed = answer => Array.isArray(answer?.selectedIds) && answer.selectedIds.length === 1 && answer.selectedIds[0] === 'confirm' && !answer.customText;
