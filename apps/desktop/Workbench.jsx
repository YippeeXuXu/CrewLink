import { remoteBadge } from './joined-members.js';
import { HistoryScopeSelect } from './InvitePreview.jsx';
import { useEffect, useRef, useState } from 'react';
import { ProjectFileMenu, openDocument } from './DocumentActions.jsx';
import { isProjectReference } from '../../packages/shared/delivery-reference.js';
import { invoke, subscribe } from './api.js';
import { copyText } from './clipboard.js';
import { Icon, Avatar, Modal, Form, Field, errorText } from './ui.jsx';
import { InfoTip } from './components/InfoTip.jsx';
import { CustomSelect, ActionMenu } from './components/Select.jsx';
import { employeeRole, fileSize, accessLevels, grantLabel, projectPermissionOptions } from './presentation.js';
import GroupAvatar from './components/GroupAvatar.jsx';

export const PROJECT_ACCESS_LEVELS = accessLevels;
const FILE_PAGE_SIZE = 500;
const coordinationOptions = [
  { value: 'direct', label: '仅交付人直交' },
  { value: 'coordinator_summary', label: '协调员自动汇总' },
  { value: 'off', label: '关闭' },
];
const permissionDescriptions = { inherit: '每位员工沿用自己的权限。', read_only: '写入或越界由你确认。', workspace_write: '只允许在工作区内自动读写。' };
export function updateCoordinator(project, employeeId, role) {
  return { ...project, members: project.members.map(member => member.principalId === `local:${employeeId}`
    ? { ...member, role }
    : role === 'coordinator' && member.principalId !== project.ownerPrincipalId && member.principalId.startsWith('local:') && member.role === 'coordinator'
      ? { ...member, role: 'executor' } : member) };
}
export function ProjectSettings({ project, employees = [], reviewerModelId, userProfile, outgoingLinks = [], mutate, onClose }) {
  const [coordinationMode, setCoordinationMode] = useState(project.coordinationMode ?? 'coordinator_summary');
  const [confirmDownload, setConfirmDownload] = useState(false);
  const [pendingDownload, setPendingDownload] = useState(null);
  const canDownload = project.status === 'active' && !project.joinedLinkId && pendingDownload === null;
  const [sandboxLimit, setSandboxLimit] = useState(project.sandboxLimit ?? 'inherit');
  const [allowAutoReview, setAllowAutoReview] = useState(project.allowAutoReview ?? true);
  const reviewers = employees.filter(row=>row.status === 'active' && row.reviewer === 'auto_review' &&
    project.members.some(member=>member.principalId==='local:'+row.id));
  const reviewStatus = project.joinedLinkId || project.members.some(row=>/^(peer|human):/.test(row.principalId)) ? '未生效 · 包含外部伙伴' :
    project.sandboxLimit === 'read_only' ? '未生效 · 项目仅允许只读' : project.allowAutoReview === false ? '未生效 · 本项目已禁用' :
    !reviewers.length ? '未生效 · 暂无员工启用' : reviewerModelId === undefined ? '尚未核实模型配置' :
    reviewerModelId === null ? '模型代审未生效 · 未配置可用模型，公开网页仍可自动查阅' : '已生效 · '+reviewers.map(row=>row.name).join('、');
  const [confirm, setConfirm] = useState(false), [error, setError] = useState(''), [localDir, setLocalDir] = useState(project.localDir), [picking, setPicking] = useState(false), [dissolving, setDissolving] = useState(false);
  async function changeDownload(allowExternalDownload) {
    setPendingDownload(allowExternalDownload); setError(''); setConfirmDownload(false);
    try { await mutate('project:setExternalDownload', { projectId: project.id, allowExternalDownload }); }
    catch (e) { setError(errorText(e)); }
    finally { setPendingDownload(null); }
  }
  async function pickDirectory() {
    setPicking(true); setError('');
    try { const result = await invoke('dialog:pickDirectory', { defaultPath: localDir }); if (result.path) setLocalDir(result.path); }
    catch (e) { setError(errorText(e)); } finally { setPicking(false); }
  }
  async function dissolve() {
    if (dissolving) return;
    setDissolving(true); setError('');
    try { await mutate('project:dissolve', { projectId: project.id }); onClose(); }
    catch (e) { setError(errorText(e)); setDissolving(false); }
  }
  async function save(form) {
    const patch = {
      name: form.get('name'), goal: form.get('goal'), description: form.get('description'), localDir,
      coordinationMode, sandboxLimit, allowAutoReview,
    };
    await mutate('project:update', { projectId: project.id, patch });
    onClose();
  }
  return <Modal title="项目设置" onClose={onClose}><Form className="project-settings-form" locked={dissolving || pendingDownload !== null} disabled={confirmDownload} onCancel={onClose} submit={save}>
    <div className="project-settings-identity"><GroupAvatar project={project} employees={employees} userProfile={userProfile} outgoingLinks={outgoingLinks} size={48} /><div><strong>{project.name}</strong><span>{project.members.length} 位成员</span></div></div>
    <section className="project-settings-group">
      <Field label="项目名称" name="name" defaultValue={project.name} required maxLength={200} />
      <Field label="项目长期目标"><textarea name="goal" rows="4" defaultValue={project.goal ?? ''} maxLength={64000} /></Field>
      <Field label="项目背景"><textarea name="description" rows="4" defaultValue={project.description ?? ''} maxLength={64000} /></Field>
      <div className="project-directory-field"><Field label="本机项目目录" hint="请选择已有的可读目录。更换目录不移动原有文件。" name="localDir" value={localDir} onChange={e => setLocalDir(e.target.value)} required maxLength={4096} /><button type="button" className="secondary-button" disabled={picking} onClick={pickDirectory}>{picking ? '选择中…' : '选择'}</button></div>
    </section>
    <section className="project-settings-group">
      <div className="form-grid">
        <Field label="收口模式" hint="关闭后，不再提示交付人直交，也不会自动请协调员汇总。"><CustomSelect value={coordinationMode} options={coordinationOptions} onChange={setCoordinationMode} /></Field>
        <Field label="本方员工权限上限" hint={permissionDescriptions[sandboxLimit] + '项目与员工权限以较严格的一项为准。外部伙伴单独授权。'}><CustomSelect value={sandboxLimit} options={projectPermissionOptions} onChange={setSandboxLimit} /></Field>
      </div>
      <label className="switch-row"><span>允许员工使用自动代审<small className="muted break">当前自动代审 · {reviewStatus}</small></span><input type="checkbox" role="switch" checked={allowAutoReview} onChange={event => setAllowAutoReview(event.target.checked)} /></label>
      <div className="switch-row project-download-switch"><span><label htmlFor="project-external-download">允许外部伙伴下载文件副本</label> <InfoTip label="下载授权说明" text="更改后立即生效。外部伙伴只能保存已获授权查看的项目文件。" /></span>
        <input type="checkbox" role="switch" id="project-external-download" aria-label="允许外部伙伴下载文件副本" checked={pendingDownload ?? Boolean(project.allowExternalDownload)} disabled={!canDownload} onChange={e => e.target.checked ? setConfirmDownload(true) : changeDownload(false)} />
      </div>
      {confirmDownload && <div role="group" aria-label="允许下载文件副本？">
        <p>外部伙伴可将其获授权查看的项目文件保存到自己的设备。</p>
        <div className="row"><button type="button" className="secondary-button" onClick={() => setConfirmDownload(false)}>取消</button>
          <button type="button" className="primary-button" disabled={!canDownload} onClick={() => changeDownload(true)}>允许下载</button></div>
      </div>}
    </section>
    <section className="project-danger-card"><h3>解散群聊 <InfoTip label="解散群聊说明" text="群聊将从列表移除，与外部伙伴的联结将断开，本机文件完整保留。" /></h3><button type="button" className="primary-button danger-button ui-btn--danger" onClick={() => setConfirm(true)}>解散群聊</button></section>
    {confirm && <div className="project-dissolve-confirm" role="group" aria-label="确认解散群聊"><strong>确认解散「{project.name}」？</strong><p>与外部伙伴的联结将断开，本机文件完整保留。</p><div className="row"><button type="button" className="secondary-button" onClick={() => setConfirm(false)}>取消</button><button type="button" className="primary-button danger-button ui-btn--danger" disabled={dissolving} onClick={dissolve}>{dissolving ? '正在解散…' : '确认解散'}</button></div></div>}
    {error && <p className="error" role="alert">{error}</p>}
  </Form></Modal>;
}
export function ProjectInvitation({ project, mutate, expanded, onToggle }) {
  const [historyScope, setHistoryScope] = useState('none');
  const [accessLevel, setAccessLevel] = useState('read_only');
  const [generated, setGenerated] = useState(null), [status, setStatus] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [showCode, setShowCode] = useState(false);
  function resetGenerated() {
    setGenerated(null); setStatus(''); setShowCode(false); setError('');
  }
  async function copy(code, fresh = false, localOnly = generated?.localOnly) {
    try { await copyText(code); setStatus(localOnly ? '已复制 · 仅本机预览' : fresh ? '已生成并复制' : '联结码已复制'); }
    catch { setStatus('已生成，请手动复制联结码'); setShowCode(true); }
  }
  async function generate(event) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError('');
    try {
      const link = await mutate('link:createInvite', { kind: 'project_group', projectId: project.id, accessLevel, historyScope });
      setGenerated(link); await copy(link.inviteCode, true, link.localOnly === true);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <details className="project-invitation" open={expanded} onToggle={event => onToggle?.(event.currentTarget.open)}><summary hidden={expanded !== undefined}><Icon name="plus" size={14} />邀请伙伴加入</summary>
    <form className="project-invitation-form" onSubmit={generate}>
      <Field label="协作权限" hint={PROJECT_ACCESS_LEVELS.find(option => option.value === accessLevel)?.hint}><CustomSelect value={accessLevel} options={PROJECT_ACCESS_LEVELS} onChange={value => { resetGenerated(); setAccessLevel(value); }} disabled={busy} /></Field>
      <HistoryScopeSelect value={historyScope} onChange={value => { resetGenerated(); setHistoryScope(value); }} disabled={busy} />
      <button className="primary-button" type="submit" disabled={busy} aria-busy={busy}>{busy ? '正在生成…' : '生成并复制联结码'}</button>
      <div className="invite-feedback"><span className={error ? 'error' : 'status-message'} role={error ? 'alert' : 'status'}>{error || status}</span><button type="button" className="text-button" disabled={!generated} onClick={() => setShowCode(!showCode)}>{showCode ? '收起联结码' : '查看联结码'}</button></div>
    </form>
    {showCode && generated && <div className="invite-result"><textarea aria-label="生成的联结码" readOnly rows="3" value={generated.inviteCode} /><button type="button" className="text-button" onClick={() => copy(generated.inviteCode)}><Icon name="copy" size={14} />复制联结码</button></div>}
  </details>;
}
export default function Workbench({ locateFile, returnToSearch, openPerson, onFiles, onReference, initialTab, onTabChange, notify, project: sourceProject, employees, userProfile, outgoingLinks = [], mutate, openSettings, onClose, onEditProfile }) {
  const joined = Boolean(sourceProject.joinedLinkId);
  initialTab ??= joined ? '成员与联结' : '文件';
  const [confirmMember, setConfirmMember] = useState(null);
  const [project, setDisplayedProject] = useState(sourceProject), [saving, setSaving] = useState(false);
  // A role update may move the member to the end in storage. Keep only this workbench's rows stable.
  function setProject(next) {
    setDisplayedProject(previous => {
      if (previous.id !== next.id || previous.members === next.members) return next;
      const positions = new Map(previous.members.map((member, index) => [member.principalId, index]));
      const position = member => positions.get(member.principalId) ?? positions.size;
      return { ...next, members: [...next.members].sort((a, b) => position(a) - position(b)) };
    });
  }
  useEffect(() => { if (!saving) setProject(sourceProject); }, [sourceProject, saving]);
  const [localTab, selectTab] = useState(initialTab), [files, setFiles] = useState([]), [error, setError] = useState(''), [importing, setImporting] = useState(false);
  useEffect(() => { onFiles?.({id: project.id, files}); }, [onFiles, project.id, files]);
  const tab = joined ? '成员与联结' : onTabChange ? initialTab : localTab;
  const setTab = onTabChange ?? selectTab;
  const [contextMember, setContextMember] = useState(null), [adding, setAdding] = useState(false), [inviting, setInviting] = useState(false);
  const pending = useRef(false);
  const active = project.status === 'active';
  const [fileError, setFileError] = useState('');
  const [fileLimit, setFileLimit] = useState(FILE_PAGE_SIZE);
  const fileRequest = useRef(0);
  const located = useRef();
  useEffect(() => {
    if (!locateFile || tab !== '文件') return;
    const index = files.findIndex(row=>row.path===locateFile);
    if (index >= fileLimit) setFileLimit(index + 1);
    else if (index >= 0) {
      located.current?.scrollIntoView({block:'center'});
      located.current?.focus({preventScroll:true});
    }
  },[locateFile,tab,files,fileLimit]);
  async function refreshFiles() {
    const id = ++fileRequest.current;
    try {
      const rows = await invoke('project:listFiles', { projectId: project.id, historyOnly: true });
      if (id !== fileRequest.current) return;
      setFiles(old => old.length === rows.length && old.every((file, i) =>
        file.path === rows[i].path && file.recordedAt === rows[i].recordedAt) ? old : rows);
      setFileError('');
    } catch (e) {
      if (id === fileRequest.current) setFileError(errorText(e));
    }
  }
  useEffect(() => {
    setFiles([]); setFileLimit(FILE_PAGE_SIZE); setFileError('');
    if (!active || joined) return;
    void refreshFiles();
    const off = subscribe(event => {
      if (event.roomId === project.id && (event.type === 'message' ||
          (event.type === 'tool_end' && event.toolName === 'create_deliverable'))) void refreshFiles();
    });
    return () => { fileRequest.current++; off(); };
  }, [project.id, project.localDir, active]);
  async function importFiles() {
    setImporting(true); setError('');
    try {
      const result = await invoke('project:importFiles', { projectId: project.id });
      if (result.cancelled) return;
      if (result.failures?.length) {
        const first = result.failures[0];
        notify(`已导入 ${result.files.length} 个，${result.failures.length} 个未导入。${first.name} ${errorText(first.code)}`);
      }
      await refreshFiles();
    } catch (e) { setError(errorText(e)); }
    finally { setImporting(false); }
  }
  const available = employees.filter(e => e.status === 'active' && !project.members.some(m => m.principalId === `local:${e.id}`));
  const partners = project.members.filter(m => /^(peer|human):/.test(m.principalId));
  const localMembers = project.members.filter(m => !/^(peer|human):/.test(m.principalId));
  // Only current project members get rows. Older local previews keep names on the invitation.
  const externalProfiles = new Map();
  for (const link of outgoingLinks) {
    if (link.projectId !== project.id || link.status === 'revoked') continue;
    for (const peer of link.joinedPeersJson ?? []) {
      externalProfiles.set(peer.principalId, { name:peer.label, avatarTone:peer.avatarTone, avatarPreset:peer.avatarPreset,
        ...(peer.joinedLinkId && { connectionStatus:'local_preview' }) });
      for (const employee of peer.employees ?? []) externalProfiles.set(employee.principalId, employee);
    }
  }
  for (const member of partners) externalProfiles.set(member.principalId, { ...externalProfiles.get(member.principalId), ...member });
  async function action(channel, payload, optimistic) {
    if (pending.current) return false;
    pending.current = true; setSaving(true); setError('');
    const previous = project;
    if (optimistic) setProject(optimistic);
    try { const updated = await mutate(channel, channel.startsWith('link:') ? { linkId:project.joinedLinkId, ...payload } : { projectId: project.id, ...payload }); if (updated?.id === project.id && updated.members) setProject(updated); return true; }
    catch (e) { if (optimistic) setProject(previous); setError(errorText(e)); return false; }
    finally { pending.current = false; setSaving(false); }
  }
  const broughtIds = localMembers.filter(member => member.principalId.startsWith('local:')).map(member => member.principalId.slice(6));
  const setBrought = employeeIds => action('link:setBroughtEmployees', { employeeIds });
  const memberAnchor = useRef();
  async function removeMember(employeeId, role, name) {
    setContextMember(null);
    if (await action('project:removeMember', { employeeId })) notify({
      text: `已移除${name ?? '员工'}`,
      undo: () => mutate('project:addMember', { projectId: project.id, employeeId, role }),
    });
  }
  return <aside className="workbench" aria-label="项目工作台"><div className="row workbench-heading"><strong>项目工作台</strong>{!joined && <button className="icon-button" aria-label="项目设置" title="项目设置" onClick={openSettings}><Icon name="gear" size={16} /></button>}<button className="icon-button" aria-label="关闭详情" onClick={onClose}><Icon name="close" size={18} /></button></div><div className="tabs" role="tablist" aria-label="工作台">{(joined ? ['成员与联结'] : ['文件', '成员与联结']).map(label => <button key={label} id={`tab-${label}`} role="tab" aria-selected={tab === label} aria-controls="workbench-panel" tabIndex={tab === label ? 0 : -1} onKeyDown={e => { if (!joined && ['ArrowLeft', 'ArrowRight'].includes(e.key)) { const next = tab === '文件' ? '成员与联结' : '文件'; setTab(next); document.getElementById(`tab-${next}`)?.focus(); } }} onClick={() => setTab(label)}>{label === '成员与联结' ? '成员与伙伴联结' : label}</button>)}</div>
    <div className="workbench-panel" id="workbench-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
      {tab === '文件' ? <><div className="row spread"><h3>已交付文件历史</h3><button className="text-button" disabled={!active || importing} onClick={importFiles}>{importing ? '正在导入…' : '导入资料'}</button></div>
        <button className="project-folder-row" title={project.localDir} aria-label="打开本机目录" disabled={!active || Boolean(project.joinedLinkId)} onClick={() => action('project:openDir', {})}>
        <Icon name="folder" size={16} /><span>本机文件夹 · {project.localDir?.split(/[\\/]/).filter(Boolean).at(-1) || project.localDir}</span><small>{globalThis.navigator?.platform?.startsWith('Win') ? '在资源管理器中打开' : '在访达中打开'}</small>
      </button>
        {locateFile && <button className="text-button" onClick={returnToSearch}>返回搜索结果</button>}
        {fileError && <small role="alert">{fileError}</small>}
        <div className="file-tree">{files.slice(0, fileLimit).map(file => {
        const target = { roomId:project.id,kind:'project-file',relPath:file.path,versionId:file.versionId };
        return <div className="row" key={file.path}><button ref={file.path===locateFile ? located : undefined} className="file-row" title={file.path} onClick={() => openDocument(target,notify)}>
          <span className={`file-type ext-${file.path.split('.').at(-1).toLowerCase()}`}>{file.path.includes('.') ? file.path.split('.').at(-1).toUpperCase().slice(0, 4) : '文档'}</span>
          <span className="file-info"><strong>{file.path.split('/').at(-1)}</strong>
            <small>{file.imported ? '导入' : '交付'}{file.versionNumber && ' · 第 '+file.versionNumber+' 版'} · {fileSize(file.size)}{file.recordedAt ? ` · ${new Date(file.recordedAt).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })}` : ''}</small>
          </span></button>
        {isProjectReference(file.path) && <ProjectFileMenu {...target} notify={notify} onQuote={versionId => onReference({...target,versionId})}/>}</div>;
      })}
        {files.length > fileLimit && <button className="text-button" onClick={() => setFileLimit(limit => limit + FILE_PAGE_SIZE)}>显示更多文件（还有 {files.length - fileLimit} 项）</button>}
        {!files.length && !fileError && <p className="panel-empty"><Icon name="folder" size={28} /><span>{active ? '暂无交付或导入记录' : '群聊已解散，文件保留在本机'}</span></p>}</div></> : <div className="workbench-members">
        <section className="workbench-card"><div className="section-heading"><h3>{joined || !partners.length ? '成员' : '本方成员'} <span className="muted">{joined ? project.members.length : localMembers.length}</span></h3><button className="icon-button" aria-label="添加本方员工" title={available.length ? '添加本方员工' : '暂无可添加的员工'} disabled={!active || saving || !available.length} aria-expanded={adding} onClick={() => setAdding(!adding)}><Icon name="plus" size={16} /></button></div>
          {adding && available.length > 0 && <CustomSelect label="选择本方员工" value="" placeholder="选择员工" disabled={!active || saving}
            options={available.map(e => ({ value:e.id, label:e.name }))}
            onChange={async employeeId => {
              const ok = joined ? await setBrought([...broughtIds, employeeId]) : await action('project:addMember', { employeeId, role:'executor' });
              if (ok) setAdding(false);
            }} />}
          <div className="project-member-list">{joined && partners.map(member =>
            <div className="member-row project-member-row" key={member.principalId}>
              <Avatar {...member} name={member.name ?? '外部伙伴'} size={28} />
              <span className="member-info"><strong className="project-member-name">{member.name ?? '外部伙伴'}</strong>
                {member.role !== 'owner' && member.jobTitle && <small>{member.jobTitle}</small>}</span>
              <span className="badge">{remoteBadge(member)}</span>
            </div>)}
          {localMembers.map(member => {
            const owner = member.principalId === project.ownerPrincipalId, employeeId = member.principalId.slice(6), employee = employees.find(e => e.id === employeeId);
            const name = owner ? userProfile?.displayName || '我' : employee?.name ?? '员工';
            const editable = !owner && active && !project.joinedLinkId;
            const expanded = editable && contextMember === member.principalId;
            const role = member.role === 'coordinator' ? '协调员' : '执行人';
            function showRoles(trigger) {
              memberAnchor.current = trigger;
              trigger?.focus();
              setContextMember(member.principalId);
            }
            return <div className="member-row project-member-row" key={member.principalId}
              onContextMenu={event => {
                if (!editable || saving) return;
                event.preventDefault();
                showRoles(event.currentTarget.querySelector('.project-role'));
              }}>
              <button type="button" className="member-profile-button" disabled={!owner && !employee}
                aria-label={owner ? '编辑我的资料' : `查看${name}的资料`}
                onClick={owner ? onEditProfile : () => openPerson(employeeId)}>
                <Avatar {...(owner ? userProfile : employee)} name={name} size={28} />
                <span className="member-info"><strong className="project-member-name">{name}</strong>
                  {!owner && employee && <small>{employeeRole(employee)}</small>}
                </span>
              </button>
              {owner ? <span className="project-role">{joined ? '外部伙伴' : '项目发起人'}</span> : joined ? <>
                <span className="badge">本方员工</span>
                <button type="button" aria-label={`移出${name}`} className="danger-text" disabled={!active || saving}
                  onClick={() => setConfirmMember({ employeeId, name })}>移出</button>
              </> : <>
                <button type="button" className="project-role" disabled={!editable} aria-disabled={saving || !editable} aria-haspopup="menu"
                  aria-label={`${name}的项目角色，${role}`} aria-expanded={expanded}
                  onClick={event => { if (!saving) expanded ? setContextMember(null) : showRoles(event.currentTarget); }}>
                  {role}{editable && <Icon name="chevron" size={14} />}
                </button>
                {expanded && <ActionMenu label={`${name}的项目角色`} anchor={memberAnchor} open onOpenChange={() => setContextMember(null)}>
                  {['coordinator', 'executor'].map(value => {
                    const label = value === 'coordinator' ? '协调员' : '执行人';
                    return <button type="button" key={value} role="menuitemradio" aria-checked={role === label}
                      onClick={() => role !== label && action('project:updateMemberRole', { employeeId, role: value }, updateCoordinator(project, employeeId, value))}>
                      {label}{role === label && <Icon name="check" size={14} />}
                    </button>;
                  })}
                  <button type="button" className="danger-text" role="menuitem" onClick={() => removeMember(employeeId, member.role, name)}>移出项目</button>
                </ActionMenu>}
              </>}
            </div>;
          })}</div>
          {joined && active && <button type="button" className="danger-text" disabled={saving}
            onClick={() => setConfirmMember({ leave:true })}>退出群聊</button>}
          {confirmMember && <div className="confirm-inline row wrap" role="alert">
            <span>{confirmMember.leave ? `退出「${project.name}」？` : `移出「${confirmMember.name}」？`}</span>
            <button className="quiet-button" disabled={saving} onClick={() => setConfirmMember(null)}>取消</button>
            <button className="danger-text" disabled={saving} onClick={async () => {
              const ok = confirmMember.leave ? await action('link:leaveJoined', {}) : await setBrought(broughtIds.filter(id => id !== confirmMember.employeeId));
              if (ok) { setConfirmMember(null); if (confirmMember.leave) onClose?.(); }
            }}>确认</button>
          </div>}
        </section>
        {!joined && <section className="workbench-card connection-section"><div className="section-heading"><h3>{partners.length ? <>外部成员 <span className="muted">{partners.length}</span></> : '外部伙伴'}</h3>{active && <button className="text-button" aria-expanded={inviting} onClick={() => setInviting(!inviting)}>邀请</button>}</div>
          <div className="project-partner-list">{partners.map(member => {
            const profile = externalProfiles.get(member.principalId);
            const employee = member.principalId.startsWith('peer:');
            const badge = employee ? '外部员工' : '外部伙伴';
            const name = profile.name || badge;
            const parentId = employee && 'human:' + member.principalId.split(':')[1];
            const partnerName = employee && (profile.partnerName || externalProfiles.get(parentId)?.name);
            const grant = project.grants?.[member.principalId] ?? member;
            const status = profile.connectionStatus === 'local_preview' ? '本机预览' : profile.online === true ? '在线' : profile.online === false ? '离线' : '状态未知';
            const summary = employee && partnerName ? '来自 ' + partnerName : status + ' · ' + (grant.accessLevel ? grantLabel(grant) : '待授权');
            const identity = <><Avatar {...profile} name={name} size={28} />
              <strong className="member-info">{name}<small>{summary}</small></strong>
              <span className="badge">{badge}</span></>;
            if (employee && (partnerName || project.grants?.[parentId]))
              return <div className="row project-partner" key={member.principalId}>{identity}</div>;
            return <details className="project-partner" key={member.principalId}>
              <summary>{identity}<Icon name="chevron" size={14} /></summary>
              <CustomSelect label={`${name}的协作权限`} value={grant.accessLevel ?? ''} placeholder={grant.accessLevel ? grantLabel(grant) + '，可重新选择' : '待授权'} options={PROJECT_ACCESS_LEVELS} disabled={!active || saving || Boolean(project.joinedLinkId)} onChange={accessLevel => {
              if (accessLevel === grant.accessLevel) return;
              const policy = { accessLevel };
              return action('project:setExternalPolicy', { principalId: member.principalId, ...policy },
                { ...project, grants: { ...project.grants, [member.principalId]: { ...grant, ...policy } } });
            }} /></details>;
          })}</div>
          <small className="muted">外部下载{project.allowExternalDownload ? '已开启' : '已关闭'}</small>
          {active && !project.joinedLinkId && <ProjectInvitation project={project} mutate={mutate} expanded={inviting} onToggle={setInviting} />}
        </section>}
      </div>}

      <p role="alert" className="error">{error}</p>
    </div>

  </aside>;
}
