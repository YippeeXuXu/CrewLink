import { useState } from 'react';
import { CustomSelect, GroupedModelSelect } from './components/Select.jsx';
import { Field, Form, Modal } from './ui.jsx';
import { employeeModelConfig, employeeRole, friendlyModelName, reasoningOptionsForModel } from './presentation.js';
import { limitEmployeePolicy, permissionPreset, PERMISSION_PRESETS, PERMISSION_LABELS as permissionLabels } from '../../packages/shared/employee-permissions.js';

export { permissionLabels };
const keep = { value: '', label: '不修改' };

export function teamFilter(data, filter) {
  const projects = (data.projects ?? []).filter(project => project.status === 'active');
  const project = projects.find(row => row.id === filter.projectId);
  const roles = new Set(), models = new Map();
  const employees = data.employees.filter(employee => {
    const role = employeeRole(employee);
    const { account, modelId } = employeeModelConfig(employee, data);
    const model = account && modelId ? JSON.stringify([account.id, modelId]) : 'unset';
    roles.add(role);
    models.set(model, model === 'unset' ? '未配置模型' : friendlyModelName(modelId) + ' · ' + account.label);
    return (!filter.projectId || project?.members.some(member => member.principalId === 'local:' + employee.id)) &&
      (!filter.role || filter.role === role) && (!filter.model || filter.model === model);
  });
  return { employees, filters: [
    ['projectId', '项目', projects.map(row => ({ value: row.id, label: row.name }))],
    ['role', '岗位', [...roles].map(role => ({ value: role, label: role }))],
    ['model', '模型', [...models].map(([value, label]) => ({ value, label }))],
  ] };
}

export function TeamFilters({ filters, filter, onChange }) {
  return <div className="team-filters">{filters.map(([key, label, options]) =>
    <CustomSelect key={key} compact label={'按' + label + '筛选'} value={filter[key] ?? ''}
      options={[{ value: '', label: '全部' + label }, ...options]} onChange={value => onChange({ ...filter, [key]: value })} />
  )}</div>;
}

function sharedEfforts(employees, model, data) {
  const choices = (model ? [model] : employees).map(row => {
    const { account, modelId } = employeeModelConfig(row, data);
    const { supported, options } = reasoningOptionsForModel(modelId, account);
    return supported ? options : [];
  });
  const common = choices[0]?.filter(option => choices.every(options => options.some(row => row.value === option.value))) ?? [];
  return [keep, { value: 'inherit', label: '跟随默认' }, ...common];
}

export function TeamBatchForm({ data, employees, onClose, onApply }) {
  const [model, setModel] = useState(), [preset, setLevel] = useState(''), [reasoningEffort, setEffort] = useState('');
  const [confirmFull, setConfirmFull] = useState(false), [previousPreset, setPreviousPreset] = useState('');
  const efforts = sharedEfforts(employees, model, data);
  const awaitingFull = preset === 'danger_full_access' && !confirmFull;
  const appliedPreset = awaitingFull ? '' : preset;
  const patch = {
    ...(model && (model.modelId ? model : { followDefault: true })),
    ...(appliedPreset && PERMISSION_PRESETS[appliedPreset]), ...(reasoningEffort && { reasoningEffort }),
  };
  const account = data.providerAccounts?.find(row => row.id === model?.providerAccountId);
  const limits = (data.projects ?? []).filter(project => appliedPreset && project.status === 'active' &&
    employees.some(employee => project.members.some(m => m.principalId === 'local:' + employee.id) &&
      permissionPreset(limitEmployeePolicy(PERMISSION_PRESETS[appliedPreset], project)) !== appliedPreset));
  const summary = [
    model && (model.modelId ? friendlyModelName(model.modelId) + ' · ' + account?.label : '跟随全局默认模型'),
    reasoningEffort && '回答深度 ' + efforts.find(row => row.value === reasoningEffort)?.label,
    permissionLabels[appliedPreset],
  ].filter(Boolean);
  function changePreset(next) {
    if (next === preset) return;
    setPreviousPreset(appliedPreset);
    setConfirmFull(false);
    setLevel(next);
  }
  return <Modal title={`批量配置 · ${employees.length} 人`} onClose={onClose}>
    <Form label="应用变更" disabled={!employees.length || !summary.length || awaitingFull} onCancel={onClose}
      submit={() => { if (!awaitingFull) return onApply({ employeeIds: employees.map(row => row.id), patch }); }}>
      <section className="employee-config inset-card inset-rows">
        <Field label="模型选择"><GroupedModelSelect accounts={data.providerAccounts} value={model} inherit allowUnchanged
          onChange={next => { setModel(next); if (!sharedEfforts(employees, next, data).some(row => row.value === reasoningEffort)) setEffort(''); }} /></Field>
        <div className="form-grid">
          <Field label="回答深度"><CustomSelect value={reasoningEffort} options={efforts} onChange={setEffort} /></Field>
          <Field label="员工权限"><CustomSelect value={preset} options={[keep, ...Object.entries(permissionLabels).map(([value, label]) => ({ value, label }))]} onChange={changePreset} /></Field>
        </div>
      </section>
      <section className="team-batch-preview" aria-label="变更预览" aria-live="polite">
        <strong>变更预览</strong>
        <div className="inset-card inset-body">
          <p>{employees.map(row => row.name).join('、')}</p>
          {summary.length > 0 && <p>{summary.join(' · ')}</p>}
          {preset === 'danger_full_access' && (confirmFull
            ? <p>应用后，这些员工可直接读写本机文件、运行任意程序和联网，无需逐次确认。</p>
            : <div className="permission-confirm" role="group" aria-label="确认完全访问">
              <span role="status">{`确定让这 ${employees.length} 位员工无需逐次确认即可读写本机文件、运行任意程序和联网？`}</span>
              <button type="button" className="secondary-button" onClick={() => setConfirmFull(true)}>确认允许</button>
              <button type="button" className="quiet-button" onClick={() => changePreset(previousPreset)}>取消</button>
            </div>)}
          {limits.length > 0 && <p>{limits.length} 个项目仍按权限上限执行</p>}
        </div>
      </section>
    </Form>
  </Modal>;
}
