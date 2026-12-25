import { useEffect, useId, useRef, useState } from 'react';
import { invoke } from './api.js';
import { Modal, Form, Field, Avatar, errorText } from './ui.jsx';
import { AvatarPicker, PixelDice } from './components/PixelAvatar.jsx';
import { CustomSelect, GroupedModelSelect } from './components/Select.jsx';
import { employeeRole, personaPrefix, employeeModelConfig } from './presentation.js';
import { reasoningOptionsForModel, normalizeReasoningEffort } from '../../packages/shared/model-reasoning.js';
import { pickRandomEnglishName } from '../../packages/shared/english-names.js';
import { isTemplateMatchingEmployee } from '../../packages/shared/template-match.js';
import TemplateBrowser from './components/TemplateBrowser.jsx';
import { employeePolicy } from '../../packages/shared/employee-permissions.js';
import { EmployeePermissions } from './EmployeePermissions.jsx';

function selectedModel(fields, data) {
  const { modelId, providerAccountId } = fields.modelId ? fields : data.defaultModelConfig ?? {};
  const account = data.providerAccounts?.find(account => account.id === providerAccountId);
  return { modelId, account };
}
function selectedEffort(fields, data) {
  const { modelId, account } = selectedModel(fields, data);
  const value = fields.reasoningEffort === 'inherit' ? data.defaultModelConfig?.reasoningEffort : fields.reasoningEffort;
  return normalizeReasoningEffort(value, modelId, account);
}
function profileFields(source = {}, data) {
  const modelId = source.modelId ?? null;
  return {
    persona: source.prompt ?? source.persona ?? source.instructions ?? '',
    avatarPreset: source.avatarPreset ?? 'partner', avatarTone: source.avatarTone ?? 'indigo', avatarImage: source.avatarImage ?? '',
    providerAccountId: source.providerAccountId ?? null, modelId,
    reasoningEffort: !source.reasoningEffort || source.reasoningEffort === 'inherit' ? 'inherit' : selectedEffort(source, data),
  };
}
export function employeeFieldsFromTemplate(template, data) {
  return { ...profileFields({ ...template, ...template?.recommendedModel }, data), ...employeePolicy(template), name: pickRandomEnglishName((data.employees ?? []).map(e => e.name)), role: template?.role ?? '', ...(template?.key ? { templateKey: template.key } : {}) };
}
function ConfigurationFields({ fields, change, data, modelField }) {
  const prefix = personaPrefix(fields.persona);
  const { modelId, account } = selectedModel(fields, data);
  const { supported, options } = reasoningOptionsForModel(modelId, account);
  const effort = selectedEffort(fields, data);
  function changeModel(patch) {
    change({ ...patch, reasoningEffort: patch.modelId ? selectedEffort({ ...fields, ...patch }, data) : 'inherit' });
  }
  useEffect(() => { if (fields.reasoningEffort !== 'inherit' && effort !== fields.reasoningEffort) change({ reasoningEffort: effort }); }, [effort, fields.reasoningEffort]);
  return <div className="employee-config inset-card inset-rows">
    <Field label="工作说明"><textarea rows="4" value={fields.persona.slice(prefix.length)} maxLength={128000 - prefix.length} onChange={e => change({ persona: prefix + e.target.value })} /></Field>
    <div className="form-grid"><div ref={modelField}><Field label="模型选择"><GroupedModelSelect accounts={data.providerAccounts} value={fields} inherit onChange={changeModel} /></Field></div><Field label="回答深度"><CustomSelect value={effort} options={options} disabled={!supported} onChange={reasoningEffort => change({ reasoningEffort })} /></Field></div>
  </div>;
}
function AvatarEditor({ fields, change, onBusyChange, children }) {
  const [open, setOpen] = useState(false), id = useId();
  return <div className="inset-card inset-body"><div className="employee-form-head"><button type="button" className="avatar-change" title="更换头像" aria-label="更换头像" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}><Avatar {...fields} size={64} /><span>更换</span></button><div className="employee-head-fields">{children}<button type="button" className="text-button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>{open ? '收起头像选择' : '更换头像'}</button></div></div>{open && <div className="employee-avatar-options" id={id}><AvatarPicker value={fields} onChange={change} onBusyChange={onBusyChange} /></div>}</div>;
}
function NameInput({ id, value, onChange, onRandom }) {
  return <div className="employee-name-input"><input id={id} value={value} required maxLength={120} onChange={onChange} /><button className="random-name-button" type="button" title="随机换个英文名" aria-label="随机换个英文名" onClick={onRandom}><PixelDice /></button></div>;
}
export function SkillWarnings({ warnings }) {
  if (!warnings?.length) return null;
  return <details className="tool-inventory inset-card inset-body">
    <summary>上次保存时的技能提醒 · {warnings.length} 项</summary>
    {warnings.map(({ skillId, message }) => <p key={skillId} className="skill-warning">{skillId} · {message}</p>)}
  </details>;
}
export default function EmployeeForm({ employee, data, mutate, onClose, notify, focusModel = false, reviewerModelId, openReviewer }) {
  const [filter, setFilter] = useState({});
  const [step, setStep] = useState(employee ? 2 : 1);
  const [fields, setFields] = useState(() => employee ? { ...profileFields(employee, data), name: employee.name, role: employeeRole(employee), ...employeePolicy(employee) } : employeeFieldsFromTemplate(undefined, data));
  const [avatarBusy, setAvatarBusy] = useState(false), [deleting, setDeleting] = useState(false), [confirmDelete, setConfirmDelete] = useState(false), [deleteError, setDeleteError] = useState('');
  const stepHeading = useRef();
  useEffect(() => { if (!employee && step === 2) stepHeading.current?.focus(); }, [step,employee]);
  const modelField = useRef();
  useEffect(() => { if (focusModel) modelField.current?.querySelector('button')?.focus(); }, [focusModel]);
  const change = patch => setFields(old => ({ ...old, ...patch }));
  const title = employee ? '编辑员工' : '新建员工';
  function startFrom(template) {
    setFields(employeeFieldsFromTemplate(template, data));
    setStep(2);
  }
  if (step === 1) return <Modal title={title} onClose={onClose}>
    <section className="employee-onboarding">
      <div className="employee-step-heading">
        <span>1 / 2</span><h3>选择起点</h3>
        <button type="button" className="onboarding-custom" onClick={() => startFrom()}>
          <strong>自定义新岗位</strong><span aria-hidden="true">→</span>
        </button>
      </div>
      <h4>从岗位模板快速创建</h4>
      <TemplateBrowser templates={data.employeeTemplates} filter={filter} onFilter={setFilter} listClass="onboarding-template-grid">
        {template => <button type="button" className="onboarding-template" key={template.key} title={template.summary} onClick={() => startFrom(template)}>
          <Avatar avatarPreset={template.avatarPreset} avatarTone={template.avatarTone} avatarImage={template.avatarImage} name={template.name} size={40} />
          <span><strong>{template.name}</strong><small>{template.role}</small></span>
        </button>}
      </TemplateBrowser>
    </section>
  </Modal>;
  if (confirmDelete) return <Modal title="删除员工" onClose={() => !deleting && setConfirmDelete(false)}><section className="employee-delete-confirm"><h3>删除 {employee.name}？</h3><p>将从项目群与对话列表移除，历史用量记录保留。</p>{deleteError && <p className="error" role="alert">{deleteError}</p>}<div className="form-footer"><button type="button" className="secondary-button" disabled={deleting} onClick={() => setConfirmDelete(false)}>取消</button><button type="button" className="primary-button danger-button" disabled={deleting} onClick={async () => { setDeleting(true); setDeleteError(''); try { await mutate('employee:delete', { employeeId: employee.id }); onClose(); } catch (error) { setDeleteError(errorText(error)); } finally { setDeleting(false); } }}>{deleting ? '正在删除…' : '确认删除'}</button></div></section></Modal>;
  const footerStart = employee ? <div className="employee-footer-start">{employee.id !== 'steward' && <button type="button" className="secondary-button danger-text" onClick={() => setConfirmDelete(true)}>删除员工</button>}</div> : <button type="button" className="secondary-button employee-footer-start" onClick={() => setStep(1)}>上一步</button>;
  return <Modal title={title} onClose={onClose}><Form footerClassName="employee-modal-foot" disabled={avatarBusy} footerStart={footerStart} onCancel={onClose} label={employee ? '保存' : '完成入职'} submit={async () => {
    const saved = await mutate(employee ? 'employee:update' : 'employee:create', employee ? { employeeId: employee.id, patch: fields } : fields);
    if (saved?.skillWarnings?.length) {
      const [first, ...others] = saved.skillWarnings;
      notify?.({ text: '已保存。' + first.skillId + ' · ' + first.message + (others.length ? '，另有 ' + others.length + ' 项，请查看员工详情。' : ''), duration: 5000 });
    }
    onClose();
  }}>
    {!employee && <div className="employee-step-heading"><span>2 / 2</span><h3 ref={stepHeading} tabIndex={-1}>核对与微调</h3></div>}
    <AvatarEditor fields={fields} change={change} onBusyChange={setAvatarBusy}><div className="form-grid"><Field label="姓名"><NameInput value={fields.name} onChange={e => change({ name: e.target.value })} onRandom={() => change({ name: pickRandomEnglishName([...(data.employees ?? []).map(e => e.name), fields.name]) })} /></Field><Field label="岗位" value={fields.role} maxLength={120} onChange={e => change({ role: e.target.value })} /></div></AvatarEditor>
    <ConfigurationFields fields={fields} change={change} data={data} modelField={modelField} />
    <SkillWarnings warnings={employee?.skillWarnings} />
    <EmployeePermissions value={fields} onChange={change} reviewerMissing={reviewerModelId === null} sameReviewer={reviewerModelId && reviewerModelId === employeeModelConfig(fields, data).modelId} openReviewer={openReviewer}
      requireConfirmation confirmationSubject={fields.name?.trim() || '这位员工'} />
  </Form></Modal>;
}
// Match known section headings, retaining custom prose and whitespace verbatim.
function syncSections(before, after) {
  const split = text => text.split(/(?=^【[^】\n]+】|^# [^\n]+)/m);
  const old = split(before), next = split(after);
  const title = part => part.match(/^【[^】\n]+】|^# [^\n]+/)?.[0] ?? '工作说明';
  const sameLayout = old.length === next.length && old.every((part,i) => title(part) === title(next[i]));
  if (!sameLayout) return [{ title:'工作说明全文', before, after }];
  return old.map((part,i) => ({ title:title(part), before:part, after:next[i] }));
}

function SyncPreview({ matched, toggle }) {
  const panel = useRef();
  useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }); }, [matched.length]);
  return <div ref={panel} className="sync-preview">
    <strong>{matched.length ? '勾选要更新的工作说明，未选部分保留原文' : '没有匹配的员工，仅保存模板。'}</strong>
    <div className="inset-card inset-rows">{matched.map(({ id, name, persona, sections }) =>
      <div key={id}><strong>{name}</strong>
        <p>{persona.changed ? '工作说明 ' + persona.beforeLength + ' → ' + persona.afterLength + ' 字' : '工作说明不变'}</p>
        {sections.map(({ title, before, after, selected }, index) => before !== after && <div key={index}>
          <label><input type="checkbox" checked={Boolean(selected)} onChange={() => toggle(id,index)} />{title}</label>
          <details><summary>查看修改前后</summary>
            <Field label="当前内容"><textarea readOnly rows="4" value={before} /></Field>
            <Field label="模板内容"><textarea readOnly rows="4" value={after} /></Field>
          </details>
        </div>)}
      </div>)}</div>
  </div>;
}

export function TemplateDefaultsForm({ template, data, mutate, onClose }) {
  const [fields, setFields] = useState(() => profileFields(template, data)), [syncEmployees, setSyncEmployees] = useState(false), [avatarBusy, setAvatarBusy] = useState(false), [resetting, setResetting] = useState(false), [resetError, setResetError] = useState('');
  const [preview, setPreview] = useState(null), [previewing, setPreviewing] = useState(false), [previewError, setPreviewError] = useState('');
  const matchingEmployees = (data.employees ?? []).filter(emp => isTemplateMatchingEmployee(emp, template));
  const change = patch => {
    setFields(old => ({ ...old, ...patch }));
    setPreview(null); setPreviewError('');
  };
  const { persona, ...rest } = fields;
  const input = { templateKey: template.key, patch: { ...rest, prompt: persona } };
  async function previewSync() {
    setPreviewing(true); setPreviewError('');
    try {
      const { matched } = await invoke('template:previewSync', input);
      setPreview({ matched: matched.map(row => ({ ...row, sections:syncSections(row.persona.before, persona) })) });
    }
    catch (error) { setPreviewError('无法预览同步。' + errorText(error)); }
    finally { setPreviewing(false); }
  }
  function toggle(id,index) {
    setPreview(previous => ({ matched:previous.matched.map(row => row.id !== id ? row : {
      ...row, sections:row.sections.map((part,i) => i === index ? { ...part, selected:!part.selected } : part),
    }) }));
  }
  const selected = (preview?.matched ?? []).filter(row => row.sections.some(part => part.selected))
    .map(({id,persona,sections}) => ({ id, before:persona.before,
      persona:sections.map(part => part.selected ? part.after : part.before).join('') }));
  async function save() {
    if (syncEmployees && !preview) return previewSync();
    await mutate('template:update', { ...input, ...(syncEmployees && selected.length ? { syncEmployees: selected } : {}) });
    onClose();
  }
  const label = previewing ? '正在预览…' : syncEmployees && !preview ? '预览同步' : selected.length ? '确认同步并保存' : '保存默认配置';
  return <Modal title="模板默认配置" onClose={onClose}><Form footerClassName="employee-modal-foot" label={label} locked={resetting || previewing} disabled={avatarBusy} onCancel={onClose} footerStart={<button type="button" className="secondary-button employee-footer-start" disabled={resetting || avatarBusy || previewing} onClick={async () => { setResetting(true); setResetError(''); try { await mutate('template:reset', { templateKey: template.key }); onClose(); } catch (error) { setResetError(errorText(error)); } finally { setResetting(false); } }}>{resetting ? '正在恢复…' : '恢复默认'}</button>} submit={save}>
    <AvatarEditor fields={fields} change={change} onBusyChange={setAvatarBusy}><h3>{template.name}</h3><p className="muted">{template.role}</p></AvatarEditor>
    <ConfigurationFields fields={fields} change={change} data={data} />
    {(matchingEmployees.length > 0 || syncEmployees) && <label className="switch-row inset-card inset-body"><span>同步同岗位现有员工（{matchingEmployees.length} 位）</span>
      <input type="checkbox" role="switch" checked={syncEmployees} disabled={avatarBusy} onChange={event => {
        setSyncEmployees(event.target.checked);
        setPreview(null); setPreviewError('');
        if (event.target.checked) return previewSync();
      }} />
    </label>}
    {preview && <SyncPreview matched={preview.matched} toggle={toggle} />}
    {previewError && <p className="error" role="alert">{previewError}</p>}
    {resetError && <p className="error" role="alert">{resetError}</p>}
  </Form></Modal>;
}
