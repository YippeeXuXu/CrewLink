import { ToolInventory } from './ChatParts.jsx';
import { useLayoutEffect, useRef, useState } from 'react';
import { isTemplateMatchingEmployee } from '../../packages/shared/template-match.js';
import { Avatar, Icon, errorText } from './ui.jsx';
import { employeeRole, visiblePersona, employeeModelConfig, friendlyModelName, connectionLabel } from './presentation.js';
import { reasoningOptionsForModel, normalizeReasoningEffort } from '../../packages/shared/model-reasoning.js';
import { LiveEmployeePermissions } from './EmployeePermissions.jsx';
import { SkillWarnings } from './EmployeeForm.jsx';
function effortLabel(employee, data, { modelId, account }) {
  const value = employee.reasoningEffort === 'inherit' ? data.defaultModelConfig?.reasoningEffort : employee.reasoningEffort;
  const effort = normalizeReasoningEffort(value, modelId, account);
  return reasoningOptionsForModel(modelId, account).options.find(option => option.value === effort).label;
}

function TemplateBinding({ employee, templates, mutate }) {
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const matched = templates.filter(row => isTemplateMatchingEmployee(employee, row));
  const source = matched.map(row => row.name).join('、') || (employee.templateKey ? '来源模板已不可用' : '');
  async function unbind() {
    setSaving(true); setError('');
    try { await mutate('employee:update', { employeeId: employee.id, patch: { unbindTemplate: true } }); }
    catch (cause) { setError(errorText(cause)); }
    finally { setSaving(false); }
  }
  return <div className="template-binding">
    <div className="row spread"><h3>{source && !employee.templateKey ? '同岗位模板' : '来源模板'}</h3>
      {source && <button type="button" className="text-button" disabled={saving} onClick={unbind}>{saving ? '正在解除…' : '解除模板绑定'}</button>}
    </div>
    <p className="muted inset-card inset-body" role="status">{source || '未绑定'}</p>
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}

export default function PersonDetail({ toolRecord, project, backToGroup, employee, peer, data, joinedLink, edit, adjust, leave, onClose, mutate, open = true, reviewerModelId, openReviewer }) {
  const [expanded, setExpanded] = useState(false);
  const person = employee ?? peer;
  const panel = useRef(null);
  const persona = visiblePersona(employee?.persona);
  useLayoutEffect(() => {
    setExpanded(false);
    if (panel.current) panel.current.scrollTop = 0;
  }, [open, person?.id]);
  const model = employee ? employeeModelConfig(employee, data) : null;
  if (!person) return null;
  return <aside ref={panel} className="person-detail" aria-label="对话详情">
    <header className="person-toolbar row spread">{backToGroup
      ? <button type="button" className="text-button group-return" onClick={backToGroup}><Icon name="chevron" size={14} />返回群信息</button>
      : <strong>详情</strong>}
      <button className="icon-button" aria-label="关闭详情" onClick={onClose}><Icon name="close" size={18} /></button>
    </header>
    <div className="person-card-head">
      <Avatar {...person} size={48} />
      <div className="person-identity"><h2>{person.name}</h2><p>{employee ? employeeRole(employee) : '外部伙伴'}{backToGroup && employee?.id === 'steward' && ' · 管家成员'}</p></div>
      {employee ? <button className="icon-button" aria-label="编辑员工" title="编辑员工" onClick={edit}><Icon name="edit" size={16} /></button>
        : <span className="status-pill"><i />{connectionLabel(peer.status === 'closed' ? 'closed' : joinedLink?.connectionStatus ?? 'local_preview')}</span>}
    </div>
    {employee ? <>
      <section className="detail-card">
        <div className="row spread"><h3>工作配置</h3>{model.ready && <button className="text-button" onClick={adjust}>去调整</button>}</div>
        <div className="inset-card inset-rows">
          {model.ready ? <dl className="person-model-rows inset-rows">
            <div><dt>模型</dt><dd title={model.modelId}>{friendlyModelName(model.modelId)} · {model.account.label}</dd></div>
            <div><dt>回答深度</dt><dd>{effortLabel(employee, data, model)}</dd></div>
          </dl> : <button className="text-button model-alert" onClick={adjust}><i />未配置模型 · 去配置 →</button>}
          <ToolInventory trace={toolRecord?.trace} caption={toolRecord?.live?'当前工作':'最近可见回复'}/>
        </div>
        <TemplateBinding employee={employee} templates={data.employeeTemplates ?? []} mutate={mutate} />
        <SkillWarnings warnings={employee.skillWarnings} />
      </section>
      <LiveEmployeePermissions project={project} projects={data.projects} key={employee.id} reviewerMissing={reviewerModelId === undefined ? undefined : reviewerModelId === null} sameReviewer={reviewerModelId && reviewerModelId === model.modelId}
        openReviewer={openReviewer} employee={employee} mutate={mutate} />
      {persona && <section className="detail-card">
        <div className="row spread persona-heading-row"><h3>角色职责</h3>
          <button className="text-button persona-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开全文'}</button>
        </div>
        <div className="inset-card inset-body"><p className={`persona-summary ${expanded ? '' : 'is-clamped'}`}>{persona}</p></div>
      </section>}
      </> : <footer className="detail-actions"><button className="secondary-button full danger-text" disabled={peer.status !== 'active'} onClick={leave}>退出私聊</button></footer>}
  </aside>;
}
