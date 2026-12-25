import { useEffect, useRef, useState } from 'react';
import { FILE_TOOLS, PERMISSION_LABELS, PERMISSION_PRESETS, permissionPreset, limitEmployeePolicy } from '../../packages/shared/employee-permissions.js';
import { InfoTip } from './components/InfoTip.jsx';
import { errorText } from './ui.jsx';

const hints = {
  read_only: '直接查阅授权范围内的文件，写入或越界时由你确认。',
  workspace_write: '在项目文件夹内自动读写文件和执行常规命令。越界、命令联网或危险操作由你确认。',
  auto_review: '项目文件夹内常规读写直接执行。裁判可批准符合任务的低风险和可控中风险操作。高风险、把握不足或裁判不可用时由你确认。',
  danger_full_access: '可直接读写本机文件、运行任意程序和联网，无需逐次确认。项目上限和外部隔离仍然有效。',
};
const levels = Object.entries(PERMISSION_LABELS).map(([key, label]) => ({ key, label, hint: hints[key] }));
const toolNames = {list_project_files:'列目录',read_project_file:'读文件',create_deliverable:'创建交付',write_project_file:'写文件',
  read_project_files:'批量读取',search_project_files:'全文检索',edit_project_file:'局部修改'};
function approvalLabel(policy) {
  return policy.approval === 'never' ? '不询问' : policy.reviewer === 'auto_review' ? '智能把关' : '本人确认';
}
function policySummary(policy, personal) {
  const scope = { read_only: '只读', workspace_write: '项目文件夹可写', danger_full_access: '完全访问' }[policy.sandbox];
  return approvalLabel(personal) === approvalLabel(policy) ? scope : scope + ' · ' + approvalLabel(policy);
}

export function EmployeePermissions({ project, projects, value, onChange, disabled = false, status, error, liveName, reviewerMissing, sameReviewer, openReviewer,
  requireConfirmation = true, confirmationSubject }) {
  const [preview, setPreview] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const dragging = useRef(false);
  const selected = permissionPreset(value);
  const saved = levels.findIndex(level => level.key === selected);
  const index = preview ?? (confirming ? 3 : saved);
  const pending = liveName != null && (preview != null || confirming);
  const confirmTarget = liveName ?? confirmationSubject ?? '该员工';
  function endDrag(input) {
    dragging.current = false;
    input?.parentElement?.style.removeProperty('--drag-step');
    setPreview(null);
    setConfirming(false);
  }
  const level = levels[index] ?? levels[1];
  const tools = value.tools?.length ? value.tools : FILE_TOOLS;
  const personal = limitEmployeePolicy(value);
  const effective = limitEmployeePolicy(value, project);
  const limited = project && permissionPreset(effective) !== selected;
  const available = FILE_TOOLS.filter(name => tools.includes(name));
  const missing = FILE_TOOLS.filter(name => !tools.includes(name));
  const limits = !project && liveName && projects ? projects.flatMap(row => {
    if (row.status !== 'active' || !row.members.some(member => member.principalId === 'local:' + value.id)) return [];
    const policy = limitEmployeePolicy(value, row);
    return permissionPreset(policy) === selected ? [] : [<p key={row.id}>「{row.name}」项目限制 · {policySummary(policy, personal)}</p>];
  }) : [];
  function choose(i, confirmed = false, fromRange = false) {
    const preset = levels[i].key;
    if (disabled && !(fromRange && liveName != null)) return;
    const needsConfirmation = requireConfirmation && preset === 'danger_full_access' && selected !== preset && !confirmed;
    setConfirming(needsConfirmation);
    if (needsConfirmation || preset === selected) return;
    return onChange({ ...PERMISSION_PRESETS[preset] });
  }
  return <section className="employee-permissions" aria-label="员工权限">
    <div className="row spread"><h3>{!liveName ? '员工权限' : project && !limited ? '个人与本群权限' : '个人权限'} <InfoTip label="权限说明" text={`这档权限决定员工能自己做哪些事。${level.hint}`} /></h3><span role="status">{pending ? `尚未生效 · 当前为「${levels[saved]?.label ?? '项目文件夹自动'}」` : status}</span></div>
    <div className="inset-card permission-body">
      <div className="ui-step-slider" data-level={level.key === 'danger_full_access' ? 'full_allow' : level.key} style={{ '--step': index }}>
        <div className="ui-step-track" data-dragging={preview != null || undefined}>
          <div className="ui-step-fill" />
          <div className="ui-step-stops" aria-hidden="true">
            {levels.map((option, i) => <i key={option.key} className={i < index ? 'passed' : ''} />)}
            <span className="ui-step-thumb" />
          </div>
          <input type="range" aria-label="员工权限" aria-valuetext={level.label} min="0" max="3" step="1" value={index} disabled={disabled && liveName == null} aria-busy={disabled}
            onPointerDown={event => {
              if (disabled) { event.preventDefault(); return; }
              if (event.button > 0 || event.isPrimary === false) return;
              const input = event.currentTarget;
              dragging.current = input.getBoundingClientRect();
              // Hold the old position until actual travel, so track clicks snap on release.
              input.parentElement?.style.setProperty('--drag-step', index);
              setPreview(index);
              input.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              if (!dragging.current) return;
              const input = event.currentTarget;
              const { left, width } = dragging.current;
              const step = (event.clientX - left) * levels.length / width - 0.5;
              input.parentElement.style.setProperty('--drag-step', Math.max(0, Math.min(3, step)));
            }}
            onPointerUp={event => {
              if (!dragging.current) return;
              const stop = Number(event.currentTarget.value);
              endDrag(event.currentTarget);
              return choose(stop);
            }}
            onPointerCancel={event => endDrag(event.currentTarget)}
            onLostPointerCapture={event => { if (dragging.current) endDrag(event.currentTarget); }}
            onChange={event => { const i = Number(event.target.value); if (dragging.current) setPreview(i); else choose(i,false,true); }} />
        </div>
        <div className="employee-permission-options">{levels.map((option, i) => <button type="button" key={option.key}
          aria-pressed={option.key === level.key} disabled={disabled} onClick={() => choose(i)}>{option.label}</button>)}</div>
        {confirming && <div className="permission-confirm" role="group" aria-label="确认完全访问">
          <span role="status">确定让{confirmTarget}无需逐次确认即可读写本机文件、运行任意程序和联网？</span>
          <button type="button" className="secondary-button" disabled={disabled} onClick={() => choose(3, true)}>确认允许</button>
          <button type="button" className="quiet-button" onClick={() => setConfirming(false)}>取消</button>
        </div>}
        {selected === 'auto_review' && sameReviewer && !pending && !confirming && !error &&
          <div className="reviewer-notice">执行与代审使用同一模型 <InfoTip label="代审模型说明" text="建议配置不同模型，也可继续使用。" /></div>}
        {selected === 'auto_review' && reviewerMissing && !pending && !confirming && !error && <div className="reviewer-notice">
          尚未配置裁判模型或模型不可用 · <button type="button" className="text-button" onClick={openReviewer}>去设置</button>
        </div>}
      </div>
      {liveName && <div className="employee-tool-status">
        <p>{selected !== 'auto_review' ? '审批 · '+approvalLabel(personal)+' · 智能把关未启用' :
          project?.joinedLinkId || project?.members.some(row=>/^(peer|human):/.test(row.principalId)) ? '本群智能把关未生效 · 包含外部伙伴' :
          limited ? '本群智能把关未生效 · '+(project.sandboxLimit === 'read_only' ? '项目仅允许只读' : '项目已禁用代审') :
          reviewerMissing === undefined ? '智能把关 · 尚未核实模型配置' :
          reviewerMissing ? '模型代审未生效 · 公开网页仍可自动查阅' : '智能把关已生效'}</p>
        {limited && <p>本群 · {policySummary(effective, personal)}</p>}
        {limits.length > 0 && <details className="tool-inventory"><summary>受限项目 · {limits.length} 个</summary>{limits}</details>}
        <details className="tool-inventory">
          <summary>项目工具 · {available.length}/{FILE_TOOLS.length}{!value.tools?.length && ' · 沿用标准集'}</summary>
          <p>已配置 · {available.map(name => toolNames[name]).join('、') || '无'}</p>
          {missing.length > 0 && <p>缺少 · {missing.map(name => toolNames[name]).join('、')}</p>}
        </details>
        {missing.length > 0 && <button type="button" className="text-button" disabled={disabled}
          onClick={() => onChange({restoreStandardTools:true})}>恢复标准工具集</button>}
      </div>}
    </div>
    {error && <p role="alert" className="error">{error}</p>}
  </section>;
}

export function LiveEmployeePermissions({ project, projects, employee, mutate, reviewerMissing, sameReviewer, openReviewer }) {
  const [value, setValue] = useState(employee);
  const [status, setStatus] = useState(''), [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false), queued = useRef(null);
  useEffect(() => () => { queued.current = null; }, [employee.id]);
  useEffect(() => {
    if (!pending.current) { setValue(employee); setStatus(''); setError(''); }
  }, [employee.id, employee.sandbox, employee.approval, employee.reviewer, employee.tools?.join(',')]);
  async function save(patch) {
    // Keep keyboard input responsive while serializing writes to this employee.
    setValue(current => ({ ...current, ...patch }));
    if (pending.current) { queued.current = patch; return; }
    pending.current = true;
    setSaving(true); setStatus('正在保存…'); setError('');
    let committed = value;
    try {
      while (patch) {
        const result = await mutate('employee:update', { employeeId: employee.id, patch });
        committed = { ...committed, ...patch, ...result };
        patch = queued.current;
        queued.current = null;
      }
      setValue(committed);
      setStatus('已保存');
    } catch (cause) {
      queued.current = null;
      setValue(committed); setStatus(''); setError(errorText(cause));
    } finally { pending.current = false; setSaving(false); }
  }
  return <EmployeePermissions project={project} projects={projects} reviewerMissing={reviewerMissing} sameReviewer={sameReviewer} openReviewer={openReviewer} key={employee.id} liveName={employee.name ?? '该员工'} value={value} onChange={save} disabled={saving} status={status} error={error} />;
}
