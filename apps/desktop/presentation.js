import { BUILTIN_TEMPLATES, formatPriority } from '../../packages/company-core/builtin-templates.js';
export { friendlyModelName } from '../../packages/shared/model-reasoning.js';
import { alignReasoningEffort, friendlyModelName, REASONING_LABELS } from '../../packages/shared/model-reasoning.js';
import { providerHasCredentials } from '../../packages/shared/provider-auth.js';
export { reasoningOptionsForModel, alignReasoningEffort } from '../../packages/shared/model-reasoning.js';
export function employeeRole(employee) {
  if (employee?.id === 'steward' && (!employee.role || ['员工', '管家', '公司管家'].includes(employee.role))) return '公司总管';
  return employee?.role?.trim() && employee.role !== '员工' ? employee.role : '综合事务协作';
}
export const templateDescriptions = Object.fromEntries(
  BUILTIN_TEMPLATES.filter(row => row.kind === 'agent').map(row => [row.key, row.summary]),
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

export const effortLabel = value => ({ default: '默认', off: '默认', low: '低思考', medium: '中思考', high: '高思考' })[value] ?? REASONING_LABELS[value] ?? '跟随默认';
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
export const connectionLabel = status => ({ local_preview: '本机预览', connected: '已连接', online:'联结在线', syncing:'同步中', connecting:'连接中', paused:'同步已暂停', active: '有效', offline: '已断开', closed: '已退出', revoked: '已撤销' })[status] ?? '等待联结';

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
  { value: 'workspace_write', label: '工作区可写' },
];
export function ownsProject(project) {
  return !project.joinedLinkId && project.ownerPrincipalId === 'local-owner:owner';
}

export const accessLevels = [
  { value: 'read_only', label: '只读', hint: '查看项目消息和已授权文件。' },
  { value: 'participate', label: '可读可发言', hint: '可提交新文件，不能修改原件或安排员工。' },
  { value: 'coordinate', label: '可读可发言、可安排', hint: '可提交文件、修改共享原件，安排本群所有在职员工。不能更改成员和权限。' },
];
export function grantLabel({ accessLevel, fileGrant }) {
  const role = accessLevels.find(item => item.value === accessLevel);
  if (role) return role.label;
  const chat = accessLevel === 'same_as_owner' ? '可安排员工' : accessLevel === 'chat_only' ? '可发言' : '仅查看';
  const files = fileGrant === 'read_and_deliver' ? '可读写文件' : fileGrant === 'read_only' ? '文件只读' : '无文件权限';
  return '旧授权 · ' + chat + ' · ' + files;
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
