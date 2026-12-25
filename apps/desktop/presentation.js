import { isTemplateMatchingEmployee } from '../../packages/shared/template-match.js';
import { canonicalExternalAccess } from '../../packages/shared/external-grants.js';
import { BUILTIN_TEMPLATES, formatPriority } from '../../packages/company-core/builtin-templates.js';
export { friendlyModelName } from '../../packages/shared/model-reasoning.js';
import { alignReasoningEffort, friendlyModelName, REASONING_LABELS } from '../../packages/shared/model-reasoning.js';
import { providerHasCredentials } from '../../packages/shared/provider-auth.js';
export { reasoningOptionsForModel, alignReasoningEffort } from '../../packages/shared/model-reasoning.js';
export function employeeRole(employee) {
  if (employee?.id === 'steward' && (!employee.role || ['员工', '管家', '公司管家'].includes(employee.role))) return '公司总管';
  return employee?.role?.trim() && employee.role !== '员工' ? employee.role : '综合事务协作';
}
const jobs = BUILTIN_TEMPLATES.filter(row => row.kind === 'agent');
export function starterPrompts(person) {
  const example = person.starterPrompt ?? jobs.find(job => job.key === (person.templateKey ?? person.key))?.starterPrompt;
  const role = employeeRole(person);
  const suggestions = [
    [/设计|产品/, ['梳理目标用户和核心需求','画出首次使用的操作流程','列出页面需要覆盖的异常状态']],
    [/开发|工程|编程/, ['拆解实现步骤和依赖','帮我定位这段代码的问题','整理上线前的检查清单']],
    [/测试|审查|审核/, ['列出关键验收场景','检查方案里的遗漏和风险','整理复现步骤和预期结果']],
    [/数据|财务|分析/, ['核对表格中的异常值','比较本月和上月的关键指标','帮我整理一份数据分析提纲']],
    [/资料|研究|调研/, ['整理这个主题的可靠来源','对比不同观点和依据','列出还需要核实的问题']],
    [/写作|文案|编辑/, ['拟三个文章标题','把这段文字改得更简洁','帮我列一份内容提纲']],
    [/管家|总管|项目|统筹/, ['整理会议纪要并列出待办','汇总本周可能延期的工作','按优先级安排今天的工作']],
  ].find(([pattern]) => pattern.test(role))?.[1] ?? [`从${role}的角度帮我拆解需求`,`整理一份${role}工作清单`,'列出开始前需要补充的资料'];
  return example ? [example, ...suggestions.slice(1)] : suggestions;
}

// Prefer an active colleague to hiring a second copy of the same role.
export function popularColleagues(data) {
  const active = data.employees.filter(person => person.status === 'active');
  const popular = ['content-planner', 'data-analyst', 'project-lead'].map(key => {
    const template = data.employeeTemplates?.find(row => row.key === key);
    return active.find(person => person.id !== 'steward' && isTemplateMatchingEmployee(person, template)) ?? template;
  }).filter(Boolean);
  return [...popular, ...active.filter(person => !popular.includes(person))];
}

export const templateDescriptions = Object.fromEntries(
  jobs.map(row => [row.key, row.summary]),
);
// Keep custom introductions intact. Only the exact built-in header is metadata.
export function personaPrefix(persona) {
  if (!persona?.startsWith(formatPriority)) return '';
  const separator = persona.slice(formatPriority.length).match(/^(?:\r?\n){0,2}/)[0];
  return formatPriority + separator;
}
export function visiblePersona(persona) {
  return persona?.slice(personaPrefix(persona).length) ?? '';
}
export const usageLabel = value => ({ provider_reported: '供应商实报', estimated: '本地估算', mixed: '混合计量', unavailable: '暂无计量' })[value] ?? '暂无计量';
export const shouldSendOnEnter = event => event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229;
export function fileSize(bytes) { return !Number.isFinite(bytes) ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`; }

export const effortLabel = value => ({ default: '默认', off: '默认', low: '快速', medium: '均衡', high: '深度' })[value] ?? REASONING_LABELS[value] ?? '跟随默认';
export function employeeModelConfig(employee, data) {
  const defaults = data.defaultModelConfig ?? {}, accounts = data.providerAccounts ?? [];
  let account = accounts.find(a => a.id === employee.providerAccountId && a.enabled), modelId = employee.modelId;
  if (!account) { account = accounts.find(a => a.id === defaults.providerAccountId && a.enabled); if (employee.providerAccountId) modelId = null; }
  modelId ||= defaults.modelId;
  const available = [...(account?.discoveredModels ?? []), ...(account?.manualModels ?? [])];
  if (modelId && available.length && !available.includes(modelId)) { account = accounts.find(a => a.id === defaults.providerAccountId && a.enabled); modelId = defaults.modelId; }
  return { account, modelId, ready: Boolean(account?.enabled && modelId && providerHasCredentials(account)) };
}
export function modelLabel(employee, data) {
  const { account, modelId } = employeeModelConfig(employee, data);
  return account && modelId ? `${account.label} · ${friendlyModelName(modelId)}` : '模型待配置';
}
export function employeeEffortLabel(employee, data) {
  const { modelId, account } = employeeModelConfig(employee, data);
  const effort = employee.reasoningEffort === 'inherit' ? data.defaultModelConfig?.reasoningEffort : employee.reasoningEffort;
  return effortLabel(alignReasoningEffort(modelId, effort, account));
}
export const connectionLabel = status => ({ local_preview: '本机预览', connected: '已连接', online:'在线', syncing:'同步中', connecting:'连接中', paused:'同步已暂停', active: '有效', offline: '已断开', closed: '已退出', revoked: '已撤销' })[status] ?? '等待连接';

export function projectFolderName(name) {
  const safe = String(name).normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '-').replace(/^[. ]+|[. ]+$/g, '').slice(0, 80) || 'project';
  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(safe) ? `project-${safe}` : safe;
}

export function projectRecipients(project, employees) {
  return (project?.members ?? []).map(member => ({ member, employee: employees.find(e => `local:${e.id}` === member.principalId) }))
    .filter(({ employee }) => employee && employee.status !== 'disabled');
}
export function defaultProjectRecipient(project, employees) {
  if (project?.joinedLinkId) return undefined;
  const available = projectRecipients(project, employees);
  return (available.find(({ member }) => member.role === 'coordinator') ?? available[0])?.employee;
}

export const projectPermissionOptions = [
  { value: 'inherit', label: '按员工权限' }, { value: 'read_only', label: '只读' },
  { value: 'workspace_write', label: '项目文件夹可写' },
];
export function ownsProject(project) {
  return !project.joinedLinkId && project.ownerPrincipalId === 'local-owner:owner';
}

export const accessLevels = [
  { value: 'coordinate', label: '协同成员', hint: '可以发言、上传文件、带入本方员工，点名群内 AI 员工安排工作。' },
  { value: 'read_only', label: '只读观察者', hint: '只能查看群消息与公开成果。' },
];
export function grantLabel({ accessLevel }) {
  const level = canonicalExternalAccess(accessLevel);
  return accessLevels.find(item => item.value === level)?.label ?? '未获取';
}

export function shortDateTime(stamp) {
  const date = new Date(stamp);
  return `${date.getMonth()+1}月${date.getDate()}日 ${date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}`;
}

export function formatShortTime(timestamp, now = Date.now()) {
  const date = new Date(timestamp);
  if (timestamp == null || !Number.isFinite(date.getTime())) return '';
  const today = new Date(now);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const day = date.toDateString();
  const prefix = day === today.toDateString() ? '今天' : day === yesterday.toDateString() ? '昨天' : '';
  if (!prefix) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${prefix} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export const transferNote = { restricted:'禁止外部下载', pending:'正在接收', unavailable:'附件暂不可用' };
