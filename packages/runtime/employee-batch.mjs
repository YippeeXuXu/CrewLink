import { CrewLinkError, requireOwner } from './shared.mjs';
import { employeePolicy, permissionPreset, PERMISSION_LABELS } from '../shared/employee-permissions.js';
import { resolveEffort, selectableModels, summaryText } from './team-setup.mjs';
import { REASONING_EFFORTS, REASONING_LABELS, friendlyModelName } from '../shared/model-reasoning.js';

const fields = ['sandbox', 'approval', 'reviewer', 'unbindTemplate', 'role', 'instructions', 'persona', 'providerAccountId', 'modelId', 'followDefault', 'reasoningEffort'];
const invalid = () => { throw new CrewLinkError('setup/invalid-arguments'); };

// Both setup confirmation and the desktop action target only local, active employees.
// Keep the relevant old values in the plan so approval can detect intervening changes.
export function planEmployeeBatch(store, { employeeIds, patch }, actor) {
  requireOwner(actor);
  if (!Array.isArray(employeeIds) || !employeeIds.length || new Set(employeeIds).size !== employeeIds.length ||
      !patch || Object.keys(patch).some(key => !fields.includes(key))) invalid();
  const { providerAccountId, modelId, followDefault, reasoningEffort } = patch;
  const changePolicy = patch.sandbox || patch.approval || patch.reviewer;
  if ((patch.unbindTemplate !== undefined && patch.unbindTemplate !== true) ||
      (providerAccountId !== undefined) !== (modelId !== undefined) ||
      (followDefault !== undefined && (followDefault !== true || modelId !== undefined)) ||
      (reasoningEffort !== undefined && !['inherit', ...REASONING_EFFORTS].includes(reasoningEffort))) invalid();
  const { role, instructions, persona = instructions } = patch;
  if ((instructions !== undefined && patch.persona !== undefined) ||
      (role !== undefined && (typeof role !== 'string' || !role.trim() || role.length > 120)) ||
      (persona !== undefined && (typeof persona !== 'string' || !persona.trim() || persona.length > 128000))) invalid();
  const defaults = store.getDefaultModelConfig();
  const account = providerAccountId && store.getProviderAccount(providerAccountId);
  if (modelId !== undefined && !selectableModels(account, defaults).includes(modelId)) throw new CrewLinkError('provider/account-unavailable');
  if (!(patch.unbindTemplate || role || persona || modelId || followDefault || changePolicy || reasoningEffort)) invalid();
  const members = employeeIds.map(id => {
    const row = store.getEmployee(id);
    if (row?.status !== 'active') throw new CrewLinkError('employee/unavailable');
    const config = {};
    if (patch.unbindTemplate) config.unbindTemplate = true;
    if (role) config.role = role;
    if (persona) config.persona = persona;
    if (modelId || followDefault) Object.assign(config, { providerAccountId: providerAccountId ?? null, modelId: modelId ?? null });
    if (changePolicy) Object.assign(config, employeePolicy(patch, row));
    if (reasoningEffort) {
      const target = modelId || followDefault ? config : row;
      const provider = target.providerAccountId || defaults.providerAccountId;
      const model = target.modelId || defaults.modelId;
      config.reasoningEffort = resolveEffort(reasoningEffort, model, provider && store.getProviderAccount(provider));
    }
    const { name, tools, providerAccountId: provider, modelId: model, reasoningEffort: effort } = row;
    return { id, name: summaryText(name), config, before: { templateKey: row.templateKey, templateDetached: row.templateDetached, role: row.role, persona: row.persona, ...employeePolicy(row), tools,
      providerAccountId: provider, modelId: model, reasoningEffort: effort } };
  });
  const changes = [
    patch.unbindTemplate && '解除岗位模板绑定，保留现有工作说明',
    role && '岗位改为「' + summaryText(role) + '」',
    persona && '职责改为「' + summaryText(persona) + '」',
    followDefault && '跟随全局默认模型',
    modelId && `模型改为 ${friendlyModelName(modelId)}（${summaryText(account.label)}）`,
    reasoningEffort && `回答深度设为${REASONING_LABELS[reasoningEffort] ?? (reasoningEffort === 'inherit' ? '跟随默认' : '默认')}`,
    changePolicy && '权限改为' + [...new Set(members.map(({ config }) => PERMISSION_LABELS[permissionPreset(config)]))].join('、'),
  ].filter(Boolean);
  return { members, question: `为 ${members.map(member => member.name).join('、')} 批量修改配置？\n${changes.join('，')}。` };
}
