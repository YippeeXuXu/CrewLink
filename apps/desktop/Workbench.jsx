import { DEFAULT_EXTERNAL_ACCESS, canonicalExternalAccess } from '../../packages/shared/external-grants.js';
import { HistoryScopeSelect } from './InvitePreview.jsx';
import { useEffect, useRef, useState } from 'react';
import { ProjectFileMenu, openDocument } from './DocumentActions.jsx';
import { isProjectReference } from '../../packages/shared/delivery-reference.js';
import { invoke, subscribe } from './api.js';
import { copyText } from './clipboard.js';
import { Icon, Avatar, Modal, Form, Field, errorText } from './ui.jsx';
import { InfoTip } from './components/InfoTip.jsx';
import { CustomSelect, ActionMenu } from './components/Select.jsx';
import { employeeRole, fileSize, transferNote, accessLevels, grantLabel } from './presentation.js';

export const PROJECT_ACCESS_LEVELS = accessLevels;
const FILE_PAGE_SIZE = 500;
export function updateCoordinator(project, employeeId, role) {
  return { ...project, members: project.members.map(member => member.principalId === `local:${employeeId}`
    ? { ...member, role }
    : role === 'coordinator' && member.principalId !== project.ownerPrincipalId && member.principalId.startsWith('local:') && member.role === 'coordinator'
      ? { ...member, role: 'executor' } : member) };
}
function useExternalDownload(project, mutate, controlId = 'project-external-download') {
  const [downloadError, setDownloadError] = useState('');
  const [confirmDownload, setConfirmDownload] = useState(false);
  const [pendingDownload, setPendingDownload] = useState(null);
  const canDownload = project.status === 'active' && !project.joinedLinkId && pendingDownload === null;
  async function changeDownload(allowExternalDownload) {
    setPendingDownload(allowExternalDownload); setDownloadError(''); setConfirmDownload(false);
    try { await mutate('project:setExternalDownload', { projectId: project.id, allowExternalDownload }); }
    catch (e) { setDownloadError(errorText(e)); }
    finally { setPendingDownload(null); }
  }
  const downloadControl = <>
      <div className="switch-row project-download-switch"><span><label htmlFor={controlId}>禁止外部下载</label> <InfoTip label="下载授权说明" text="开启后，外部伙伴仍能看到消息和附件名称，无法下载原件。" /></span>
        <input type="checkbox" role="switch" id={controlId} aria-label="禁止外部下载" checked={(pendingDownload ?? project.allowExternalDownload) === false} disabled={!canDownload} onChange={e => e.target.checked ? changeDownload(false) : setConfirmDownload(true)} />
      </div>
      {confirmDownload && <div role="group" aria-label="允许下载文件副本？">
        <p>外部伙伴可将其获授权查看的项目文件保存到自己的设备。</p>
        <div className="row"><button type="button" className="secondary-button" onClick={() => setConfirmDownload(false)}>取消</button>
          <button type="button" className="primary-button" disabled={!canDownload} onClick={() => changeDownload(true)}>允许下载</button></div>
      </div>}
      {downloadError && <p className="error" role="alert">{downloadError}</p>}
  </>;
  return { downloadControl, confirmDownload, pendingDownload };
}

function ChatFiles({ roomId, restricted, notify, onReference }) {
  const [page, setPage] = useState({results:[]});
  const [busy, setBusy] = useState(true), [error, setError] = useState('');
  const request = useRef(0);
  async function load(cursor) {
    const id = ++request.current;
    setBusy(true); setError('');
    try {
      const next = await invoke('chat:search', {roomId, allRooms:false, query:'', filter:'all', paged:true, limit:50,
        ...(cursor != null && {cursor})});
      if (id === request.current) setPage(old => cursor == null ? next : {...next, results:[...old.results,...next.results]});
    } catch (e) { if (id === request.current) setError(errorText(e)); }
    finally { if (id === request.current) setBusy(false); }
  }
  useEffect(() => {
    void load();
    const off = subscribe(event => {
      if (event.type === 'partner_changed' || (event.roomId === roomId && event.type === 'message')) void load();
    });
    return () => { request.current++; off(); };
  }, [roomId, restricted]);
  const rows = page.results.flatMap(message => (message.attachments ?? []).filter(file => !file.relPath).map(file => {
    const target = {roomId, messageId:message.messageId, kind:'attachment', attachmentId:file.id, versionId:file.versionId};
    const note = restricted ? transferNote.restricted : transferNote[file.transferStatus];
    return <div className="row" key={message.messageId + '/' + file.id}>
      <button className="file-row" disabled={restricted || Boolean(file.transferStatus)} onClick={() => openDocument(target,notify)}>
        <Icon name={file.kind === 'image' ? 'image' : 'file'} size={18} />
        <span className="file-info"><strong>{file.name}</strong><small>{[fileSize(file.size),note].filter(Boolean).join(' · ')}</small></span>
      </button>
      {!restricted && !file.transferStatus && <ProjectFileMenu {...target} notify={notify} onQuote={versionId => onReference({...target, versionId})} />}
    </div>;
  }));
  return <section className="workbench-card"><h3>聊天附件</h3><div className="file-tree inset-card inset-rows">{rows}
      {busy ? <p className="muted">正在读取…</p> : error ? <p className="error" role="alert">{error}</p> :
        page.nextCursor != null ? <button className="text-button" onClick={() => load(page.nextCursor)}>查看更多附件</button> :
          !rows.length && <p className="muted">暂无聊天附件</p>}
    </div>
  </section>;
}

export function ProjectSettings({ project, mutate, onClose }) {
  const { downloadControl, confirmDownload, pendingDownload } = useExternalDownload(project, mutate);
  const [initialNotes] = useState(() => [project.goal, project.description,
    project.background !== project.description && project.background].filter(Boolean).join('\n\n').replace(/\r\n?/g, '\n'));
  const [confirm, setConfirm] = useState(false), [error, setError] = useState(''), [localDir, setLocalDir] = useState(project.localDir), [picking, setPicking] = useState(false), [dissolving, setDissolving] = useState(false);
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
    setError('');
    const patch = { name: form.get('name') };
    if (localDir !== project.localDir) patch.localDir = localDir;
    const notes = form.get('notes');
    if (notes !== initialNotes) {
      // Legacy projects can fill both 64k IPC fields. Split only at a real paragraph break.
      const split = notes.length > 64000 ? notes.lastIndexOf('\n\n', 64000) : -1;
      if (notes.length > 64000 && (split < 1 || split + 2 === notes.length || notes.length - split - 2 > 64000)) {
        setError('说明过长，请在前 64,000 个字符内用空行分段，每段最多 64,000 个字符。');
        return;
      }
      patch.goal = split < 0 ? notes : notes.slice(0, split);
      patch.description = split < 0 ? '' : notes.slice(split + 2);
    }
    await mutate('project:update', { projectId: project.id, patch });
    onClose();
  }
  return <Modal title="项目设置" onClose={onClose}><Form className="project-settings-form" locked={dissolving || pendingDownload !== null} disabled={confirmDownload || confirm || picking} onCancel={onClose} submit={save}>
    <section className="settings-group">
      <h4><label htmlFor="project-name">群名称</label></h4>
      <input id="project-name" className="settings-card" name="name" defaultValue={project.name} required maxLength={200} />
    </section>
    <section className="settings-group">
      <h4><label htmlFor="project-notes">群说明与工作约定</label></h4>
      <textarea id="project-notes" className="settings-card" name="notes" rows="4" defaultValue={initialNotes} />
    </section>
    <section className="settings-group">
      <h4>项目文件夹 <InfoTip label="项目文件夹说明" text="更改后不会移动原有文件。" /></h4>
      <div className="settings-card"><div className="setting-row">
        <span className="directory-value" title={localDir}>{localDir}</span>
        <button type="button" className="secondary-button" disabled={picking} onClick={pickDirectory}>{picking ? '选择中…' : '更改'}</button>
      </div></div>
    </section>
    <section className="settings-group">
      <h4>安全与管理</h4>
      <div className="settings-card">
        {downloadControl}
        <div className="setting-row">
          <span>解散群聊 <InfoTip label="解散群聊说明" text="群聊将从列表移除，与外部伙伴的连接将断开，本机文件完整保留。" /></span>
          <button type="button" className="secondary-button danger-text" onClick={() => setConfirm(true)}>解散</button>
        </div>
        {confirm && <div className="project-dissolve-confirm" role="group" aria-label="确认解散群聊"><strong>确认解散「{project.name}」？</strong><p>与外部伙伴的连接将断开，本机文件完整保留。</p><div className="row"><button type="button" className="secondary-button" onClick={() => setConfirm(false)}>取消</button><button type="button" className="primary-button danger-button ui-btn--danger" disabled={dissolving} onClick={dissolve}>{dissolving ? '正在解散…' : '确认解散'}</button></div></div>}
      </div>
    </section>
    {error && <p className="error" role="alert">{error}</p>}
  </Form></Modal>;
}
export function ProjectInvitation({ project, mutate, expanded, onToggle, inviteDefaults }) {
  const [historyScope, setHistoryScope] = useState(inviteDefaults?.historyScope ?? 'none');
  const [accessLevel, setAccessLevel] = useState(inviteDefaults?.accessLevel ?? DEFAULT_EXTERNAL_ACCESS);
  const [generated, setGenerated] = useState(null), [status, setStatus] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [showCode, setShowCode] = useState(false);
  function resetGenerated() {
    setGenerated(null); setStatus(''); setShowCode(false); setError('');
  }
  async function copy(code, fresh = false, localOnly = generated?.localOnly) {
    try { await copyText(code); setStatus(localOnly ? '已复制 · 仅本机预览' : fresh ? '已生成并复制' : '邀请码已复制'); }
    catch { setStatus('已生成，请手动复制邀请码'); setShowCode(true); }
  }
  async function generate(event) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError('');
    try {
      const link = await mutate('link:createInvite', { kind: 'project_group', projectId: project.id, accessLevel, historyScope });
      setGenerated(link); await copy(link.inviteCode, true, link.localOnly === true);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <details className="project-invitation" open={expanded} onToggle={event => onToggle?.(event.currentTarget.open)}><summary hidden={expanded !== undefined}><Icon name="plus" size={14} />邀请外部同事</summary>
    <form className="project-invitation-form" onSubmit={generate}>
      <Field label="协作权限" hint={PROJECT_ACCESS_LEVELS.find(option => option.value === accessLevel)?.hint}><CustomSelect value={accessLevel} options={PROJECT_ACCESS_LEVELS} onChange={value => { resetGenerated(); setAccessLevel(value); }} disabled={busy} /></Field>
      <HistoryScopeSelect value={historyScope} onChange={value => { resetGenerated(); setHistoryScope(value); }} disabled={busy} />
      <button className="primary-button" type="submit" disabled={busy} aria-busy={busy}>{busy ? '正在生成…' : '生成并复制邀请码'}</button>
      <div className="invite-feedback"><span className={error ? 'error' : 'status-message'} role={error ? 'alert' : 'status'}>{error || status}</span><button type="button" className="text-button" disabled={!generated} onClick={() => setShowCode(!showCode)}>{showCode ? '收起邀请码' : '查看邀请码'}</button></div>
    </form>
    {showCode && generated && <div className="invite-result"><textarea aria-label="生成的邀请码" readOnly rows="3" value={generated.inviteCode} /><button type="button" className="text-button" onClick={() => copy(generated.inviteCode)}><Icon name="copy" size={14} />复制邀请码</button></div>}
  </details>;
}
export default function Workbench({ inviteDefaults, joinedLink, locateFile, returnToSearch, openPerson, onFiles, onReference, initialTab, onTabChange, notify, project: sourceProject, employees, userProfile, outgoingLinks = [], mutate, openSettings, onClose, onEditProfile }) {
  const joined = Boolean(sourceProject.joinedLinkId);
  const tabs = ['群成员','群文件','群设置'];
  if (!tabs.includes(initialTab)) initialTab = initialTab === '文件' ? '群文件' : '群成员';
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
  const tab = onTabChange ? initialTab : localTab;
  const { downloadControl } = useExternalDownload(project, mutate, 'group-external-download');
  const setTab = onTabChange ?? selectTab;
  const [contextMember, setContextMember] = useState(null), [adding, setAdding] = useState(false), [inviting, setInviting] = useState(false);
  const pending = useRef(false);
  const active = project.status === 'active';
  const [fileError, setFileError] = useState('');
  const [fileLimit, setFileLimit] = useState(FILE_PAGE_SIZE);
  const fileRequest = useRef(0);
  const located = useRef();
  useEffect(() => {
    if (!locateFile || tab !== '群文件') return;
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
  return <aside className="workbench" aria-label="群详情">
    <div className="row workbench-heading"><strong>群详情</strong><button className="icon-button" aria-label="关闭详情" onClick={onClose}><Icon name="close" size={18} /></button></div>
    <div className="tabs" role="tablist" aria-label="群详情">{tabs.map((label,index) =>
      <button key={label} id={'tab-' + label} role="tab" aria-selected={tab === label} aria-controls="workbench-panel"
        tabIndex={tab === label ? 0 : -1} onKeyDown={event => {
          if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
          const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : 2)) % tabs.length];
          setTab(next); document.getElementById('tab-' + next)?.focus();
        }} onClick={() => setTab(label)}>{label}</button>)}</div>
    <div className="workbench-panel" key={tab} id="workbench-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
      {tab === '群文件' ? <>
        <ChatFiles roomId={project.id} restricted={joined && (joinedLink?.allowExternalDownload === false || project.allowExternalDownload === false)}
          notify={notify} onReference={onReference} />
        {!joined && <><div className="row spread"><h3>已交付文件历史</h3><button className="text-button" disabled={!active || importing} onClick={importFiles}>{importing ? '正在导入…' : '导入资料'}</button></div>
        <div className="file-tree inset-card inset-rows">
        <button className="project-folder-row" title={project.localDir} aria-label="打开本机目录" disabled={!active || Boolean(project.joinedLinkId)} onClick={() => action('project:openDir', {})}>
        <Icon name="folder" size={16} /><span>本机文件夹 · {project.localDir?.split(/[\\/]/).filter(Boolean).at(-1) || project.localDir}</span><small>{globalThis.navigator?.platform?.startsWith('Win') ? '在资源管理器中打开' : '在访达中打开'}</small>
      </button>
        {locateFile && <button className="text-button" onClick={returnToSearch}>返回搜索结果</button>}
        {fileError && <small role="alert">{fileError}</small>}
        {files.slice(0, fileLimit).map(file => {
        const target = { roomId:project.id,kind:'project-file',relPath:file.path,versionId:file.versionId };
        return <div className="row" key={file.path}><button ref={file.path===locateFile ? located : undefined} className="file-row" title={file.path} onClick={() => openDocument(target,notify)}>
          <span className={`file-type ext-${file.path.split('.').at(-1).toLowerCase()}`}>{file.path.includes('.') ? file.path.split('.').at(-1).toUpperCase().slice(0, 4) : '文档'}</span>
          <span className="file-info"><strong>{file.path.split('/').at(-1)}</strong>
            <small>{file.imported ? '导入' : '交付'}{file.versionNumber && ' · 第 '+file.versionNumber+' 版'} · {fileSize(file.size)}{file.recordedAt ? ` · ${new Date(file.recordedAt).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })}` : ''}</small>
          </span></button>
        {isProjectReference(file.path) && <ProjectFileMenu {...target} notify={notify} onQuote={versionId => onReference({...target,versionId})}/>}</div>;
      })}
        {files.length > fileLimit && <button className="text-button" onClick={() => setFileLimit(limit => limit + FILE_PAGE_SIZE)}>显示更多文件（还有 {files.length - fileLimit} 项）</button>}
        {!files.length && !fileError && <p className="panel-empty"><Icon name="folder" size={28} /><span>{active ? '暂无交付或导入记录' : '群聊已解散，文件保留在本机'}</span></p>}</div></>}</> : <div className="workbench-members">
        {tab === '群设置' && (joined ? <section className="inset-card inset-rows group-controls">
          <div className="setting-row"><strong>我的角色</strong><span>{grantLabel(joinedLink ?? {})}</span></div>
          <div className="setting-row"><span>文件下载</span><span>{joinedLink?.allowExternalDownload === false || project.allowExternalDownload === false ? '已禁止' : '允许'}</span></div>
        </section> : <section className="inset-card inset-rows group-controls">
          <button className="text-button" onClick={openSettings}>项目设置</button>
          {downloadControl}
        </section>)}
        {tab === '群成员' && <>
        <section className="workbench-card"><div className="section-heading"><h3>{joined || !partners.length ? '成员' : '本方成员'} <span className="muted">{joined ? project.members.length : localMembers.length}</span></h3><button className="icon-button" aria-label="添加本方员工" title={available.length ? '添加本方员工' : '暂无可添加的员工'} disabled={!active || saving || !available.length} aria-expanded={adding} onClick={() => setAdding(!adding)}><Icon name="plus" size={16} /></button></div>
          <div className="project-member-list inset-card inset-rows">
            {adding && available.length > 0 && <CustomSelect label="选择本方员工" value="" placeholder="选择员工" disabled={!active || saving}
              options={available.map(e => ({ value:e.id, label:e.name }))}
              onChange={async employeeId => {
                const ok = joined ? await setBrought([...broughtIds, employeeId]) : await action('project:addMember', { employeeId, role:'executor' });
                if (ok) setAdding(false);
              }} />}
            {joined && partners.map(member =>
              <div className="member-row project-member-row" key={member.principalId}>
                <Avatar {...member} name={member.name ?? '外部伙伴'} size={28} />
                <span className="member-info"><strong className="project-member-name">{member.name ?? '外部伙伴'}</strong>
                  {member.role !== 'owner' && member.jobTitle && <small>{member.jobTitle}</small>}</span>
                {member.role === 'owner' && <span className="project-role">项目发起人</span>}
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
            })}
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
          </div>
        </section>

        </>}
        {!joined && (partners.length > 0 || (active && tab === '群成员')) && <section className="workbench-card connection-section">
          <div className="section-heading"><h3>{tab === '群设置' ? '外部同事的角色' : <>外部成员 <span className="muted">{partners.length}</span></>}</h3>
            {active && tab === '群成员' && <button className="text-button" aria-expanded={inviting} onClick={() => setInviting(!inviting)}>{inviting ? '收起邀请' : '邀请外部同事'}</button>}</div>
          <div className="project-partner-list inset-card inset-rows">
            {active && inviting && tab === '群成员' && <ProjectInvitation key={JSON.stringify(inviteDefaults)} inviteDefaults={inviteDefaults} project={project} mutate={mutate} expanded={inviting} onToggle={setInviting} />}
            {partners.map(member => {
              const profile = externalProfiles.get(member.principalId);
              const employee = member.principalId.startsWith('peer:');
              const badge = employee ? '外部员工' : '外部伙伴';
              const name = profile.name || badge;
              const parentId = employee && 'human:' + member.principalId.split(':')[1];
              const partnerName = employee && (profile.partnerName || externalProfiles.get(parentId)?.name);
              const grant = project.grants?.[member.principalId] ?? member;
              if (tab === '群成员') return <div className="row project-partner" key={member.principalId}>
                <Avatar {...profile} name={name} size={28} />
                <strong className="member-info">{name}{partnerName && <small>来自 {partnerName}</small>}</strong>
              </div>;
              if (employee && (partnerName || project.grants?.[parentId])) return null;
              return <div className="project-partner" key={member.principalId}>
                <strong>{name}</strong>
                <CustomSelect label={`${name}的协作权限`} value={canonicalExternalAccess(grant.accessLevel) ?? ''} placeholder={grant.accessLevel ? grantLabel(grant) + '，可重新选择' : '待授权'} options={PROJECT_ACCESS_LEVELS} disabled={!active || saving || Boolean(project.joinedLinkId)} onChange={accessLevel => {
                if (accessLevel === grant.accessLevel) return;
                const policy = { accessLevel };
                return action('project:setExternalPolicy', { principalId: member.principalId, ...policy },
                  { ...project, grants: { ...project.grants, [member.principalId]: { ...grant, ...policy } } });
              }} /></div>;
          })}</div>
        </section>}
      </div>}

      <p role="alert" className="error">{error}</p>
    </div>

  </aside>;
}
