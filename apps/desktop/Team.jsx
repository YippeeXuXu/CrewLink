import { ActionMenu } from './components/Select.jsx';
import { useLayoutEffect, useRef, useState } from 'react';
import PersonDetail from './PersonDetail.jsx';
import { phaseLabels, roomOf } from './chat-state.js';
import { TemplateDefaultsForm } from './EmployeeForm.jsx';
import { Avatar, Icon, Modal, errorText } from './ui.jsx';
import { employeeRole, friendlyModelName } from './presentation.js';
import TemplateBrowser from './components/TemplateBrowser.jsx';
import { templateCategory } from '../../packages/shared/template-match.js';
import { permissionPreset } from '../../packages/shared/employee-permissions.js';
import { TeamBatchForm, TeamFilters, teamFilter, permissionLabels } from './TeamBatch.jsx';

const tiers = { fast: '快速模型', default: '通用模型', reasoning: '推理模型' };
function TemplateCard({ template, hiring, onEdit, onHire }) {
  const model = template.modelId || template.recommendedModel?.modelId || tiers[template.modelTier];
  const settings = [friendlyModelName(model), permissionLabels[permissionPreset(template)]].filter(Boolean);
  const details = settings.join(' · ');
  const summary = template.summary || template.role;
  return <article className="template-card">
    <header>
      <button className="template-avatar-button" type="button" title="调整默认配置" aria-label={`调整${template.name}默认配置`} onClick={onEdit}>
        <Avatar avatarPreset={template.avatarPreset} avatarTone={template.avatarTone} avatarImage={template.avatarImage} name={template.name} size={40} />
      </button>
      <div><h3 title={template.name}>{template.name}</h3><span>{templateCategory(template)}</span></div>
      <button type="button" className="secondary-button" disabled={hiring !== null} onClick={onHire}>{hiring === template.key ? '聘用中…' : '聘用'}</button>
    </header>
    <p title={summary}>{summary}</p>
    <button type="button" className="template-settings" title={details} aria-label={`${template.name}默认配置，${details}`} onClick={onEdit}>
      <Icon name="settings" size={14} />
      <span>{details}</span>
    </button>
  </article>;
}
export default function Team({ data, work = data.activeRuns ?? [], reviewOptions, mutate, edit, openRoom, notify, initialSearch = '', tab = 'team' }) {
  const [hiring, setHiring] = useState(null), [editingTemplate, setEditingTemplate] = useState(null), [deleting, setDeleting] = useState(null), [deleteBusy, setDeleteBusy] = useState(false), [deleteError, setDeleteError] = useState('');
  const [filter, setFilter] = useState({query:initialSearch});
  const [teamFilters, setTeamFilters] = useState({}), [selection, setSelection] = useState(null);
  const [configuring, setConfiguring] = useState(false), [undoBusy, setUndoBusy] = useState(false);
  const [detailId, setDetailId] = useState(null);
  const trigger = useRef(null), detailPanel = useRef(null);
  const detail = tab === 'team' && data.employees.find(row => row.id === detailId);
  useLayoutEffect(() => {
    if (detail) detailPanel.current?.querySelector('button')?.focus({ preventScroll: true });
    else if (trigger.current) {
      trigger.current.focus({ preventScroll: true });
      trigger.current = null;
      setDetailId(null);
    }
  }, [detail?.id]);
  const { employees, filters } = teamFilter(data, teamFilters);
  const chosen = data.employees.filter(row => selection?.has(row.id) && row.status !== 'disabled');
  const visible = employees.filter(row => row.status !== 'disabled');
  const allSelected = visible.length > 0 && visible.every(row => selection?.has(row.id));
  function select(rows, add) {
    setSelection(current => {
      const next = new Set(current);
      for (const row of rows) add ? next.add(row.id) : next.delete(row.id);
      return next;
    });
  }
  async function apply(input) {
    const { count } = await mutate('employee:batchUpdate', input);
    setConfiguring(false);
    setSelection(null);
    if (count && (input.patch.modelId || input.patch.followDefault)) setTeamFilters(old => ({ ...old, model: '' }));
    notify(count ? `已更新 ${count} 位员工` : '配置未变化');
  }
  async function undo() {
    setUndoBusy(true);
    try {
      await mutate('employee:undoBatchUpdate', { undoId: data.employeeBatchUndo.undoId });
      notify('已撤销批量配置');
    } catch (error) { notify(errorText(error)); }
    finally { setUndoBusy(false); }
  }
  async function hire(templateKey) {
    setHiring(templateKey);
    try {
      await mutate('employee:applyTemplate', { templateKey });
      notify('员工已入职');
    } catch (error) { notify(errorText(error)); }
    finally { setHiring(null); }
  }
  return <div className="team-layout" id="team-panel" role="tabpanel" aria-labelledby={`team-tab-${tab}`}>
    <div className="page-content team-page">
    {tab === 'team' ? <>
      <div className="team-batch-bar">
        <TeamFilters filters={filters} filter={teamFilters} onChange={setTeamFilters} />
        <div className="team-batch-actions">
          {selection ? <>
            <button type="button" className="secondary-button" disabled={!visible.length} onClick={() => select(visible, !allSelected)}>{allSelected ? '取消当前全选' : '全选当前'}</button>
            <button type="button" className="primary-button" disabled={!chosen.length} onClick={() => setConfiguring(true)}>配置 {chosen.length} 人</button>
            <button type="button" className="secondary-button" onClick={() => setSelection(null)}>取消</button>
          </> : <>
            {data.employeeBatchUndo && <button type="button" className="text-button" disabled={undoBusy} title={`撤销对 ${data.employeeBatchUndo.count} 位员工的批量配置`} onClick={undo}>撤销</button>}
            <button type="button" className="secondary-button" onClick={() => { setDetailId(null); setSelection(new Set()); }}>批量配置</button>
          </>}
        </div>
      </div>
      <div className="team-grid">{employees.map(employee => {
        const runs = work.filter(run => run.employeeId === employee.id);
        const identity = <>
          <Avatar {...employee} size={36} />
          <span className="employee-identity"><strong>{employee.name}</strong><span>{employeeRole(employee)}</span></span>
        </>;
        return <article className="employee-card" key={employee.id} data-selected={selection?.has(employee.id) || detail?.id === employee.id || undefined}>
          {selection ? <label className="employee-heading team-pick">{identity}
            <input type="checkbox" aria-label={`选择${employee.name}`} checked={selection.has(employee.id)}
              disabled={employee.status === 'disabled'} onChange={event => select([employee], event.target.checked)} />
          </label> : <button type="button" className="employee-heading" aria-label={`查看${employee.name}的资料`} aria-expanded={detail?.id === employee.id}
            onClick={event => { trigger.current = event.currentTarget; setDetailId(detail?.id === employee.id ? null : employee.id); }}>{identity}</button>}
          <div className="employee-assignment">
            {runs.map(run => {
              const project = data.projects?.find(row => row.id === run.roomId);
              const room = project?.name ?? (run.roomId === roomOf({ employeeId: employee.id }) ? '私聊' : null);
              return <span key={run.runId}>{room && room + ' · '}{phaseLabels[run.phase] || '工作中'}</span>;
            })}
            {!runs.length && employee.status === 'disabled' && <span>不可用</span>}
          </div>
          {!selection && <div className="employee-footer">
            <button className="secondary-button ghost-button" onClick={() => openRoom({ employeeId: employee.id })}>发消息</button>
            <button className="quiet-button" type="button" onClick={() => edit(employee)}>编辑</button>
            {employee.id !== 'steward' && <ActionMenu label={`${employee.name}的更多操作`}><button type="button" role="menuitem" className="danger-text" onClick={() => { setDeleting(employee); setDeleteError(''); }}>删除</button></ActionMenu>}
          </div>}
        </article>;
      })}</div>
      {!employees.length && <p className="muted">没有符合条件的员工</p>}
      {configuring && <TeamBatchForm data={data} employees={chosen} onClose={() => setConfiguring(false)} onApply={apply} />}
    </>
    : <section className="template-section" aria-label="岗位模板库">
      <TemplateBrowser templates={data.employeeTemplates} filter={filter} onFilter={setFilter} listClass="template-list">
        {template => <TemplateCard key={template.key} template={template} hiring={hiring}
          onEdit={() => setEditingTemplate(template)} onHire={() => hire(template.key)} />}
      </TemplateBrowser>
    </section>}
    {deleting && <Modal title="删除员工" onClose={() => !deleteBusy && setDeleting(null)}><p>删除{deleting.name}？将从项目群与对话列表移除，历史用量记录保留。</p><div className="form-footer"><button className="secondary-button" disabled={deleteBusy} onClick={() => setDeleting(null)}>取消</button><button className="primary-button danger-button" disabled={deleteBusy} onClick={async () => { setDeleteBusy(true); try { await mutate('employee:delete', { employeeId: deleting.id }); setDeleting(null); } catch (error) { setDeleteError(errorText(error)); } finally { setDeleteBusy(false); } }}>确认删除</button></div>{deleteError && <p className="error" role="alert">{deleteError}</p>}</Modal>}
    {editingTemplate && <TemplateDefaultsForm key={editingTemplate.key} template={editingTemplate} data={data} mutate={mutate} onClose={() => setEditingTemplate(null)} />}
    </div>
    {detail && <div className="team-detail" ref={detailPanel} onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) setDetailId(null);
    }}>
      <PersonDetail key={detail.id} employee={detail} data={data} mutate={mutate} {...reviewOptions}
        edit={() => edit(detail)} adjust={() => edit(detail, true)} onClose={() => setDetailId(null)} />
    </div>}
  </div>;
}
