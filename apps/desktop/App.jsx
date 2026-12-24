import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
const BusinessApps = lazy(()=>import('./BusinessApps.jsx').then(m=>({default:m.BusinessApps})));
const EntryForm = lazy(()=>import('./BusinessApps.jsx').then(m=>({default:m.EntryForm})));
const KnowledgeConversation = lazy(()=>import('./KnowledgeConversation.jsx'));
const PartnerPanel = lazy(()=>import('./PartnerPanel.jsx'));
const Retrospective = lazy(()=>import('./Retrospective.jsx'));
const TeamSite = lazy(()=>import('./TeamSite.jsx'));
import AppShell from './components/AppShell.jsx';
import CrewLinkLogo from './components/CrewLinkLogo.jsx';
import CommandPalette from './components/CommandPalette.jsx';
import { adjacentRoom, commandList, modifier, modules, shortcut } from './components/commands.js';
import SidebarRooms, { selectionKey, sidebarRooms, useRoomActivity, useRoomOrder } from './SidebarRooms.jsx';
import PersonDetail from './PersonDetail.jsx';
const SchedulesPanel = lazy(()=>import('./SchedulesPanel.jsx'));
const Settings = lazy(()=>import('./Settings.jsx'));
import Team from './Team.jsx';
import Connections from './Connections.jsx';
import EmployeeForm from './EmployeeForm.jsx';
import { projectFolderName, ownsProject, connectionLabel, grantLabel } from './presentation.js';
import ChatPane, { usePendingConfirmations } from './ChatPane.jsx';
import { SearchPanel } from './ChatParts.jsx';
import GroupAvatar from './components/GroupAvatar.jsx';
import { roomOf } from './chat-state.js';
import Workbench, { ProjectSettings } from './Workbench.jsx';
import { PageHeader, Toast, Icon, Avatar, Modal, Form, Field, errorText } from './ui.jsx';
import { invoke, preview, isDesktop, subscribe } from './api.js';
export default function App() {
  const [data, setData] = useState(preview), [page, setPage] = useState('消息'), [selection, setSelection] = useState({ employeeId: 'steward' });
  const [fileReference, setFileReference] = useState(null);
  const [draftId, setDraftId] = useState('');
  const [siteTab,setSiteTab]=useState('local');
  const [connectionIdentity, setConnectionIdentity] = useState(false);
  const [teamTab, setTeamTab] = useState('team'), [panels, setPanels] = useState({}), [modal, setModal] = useState(null), [searchOpen, setSearchOpen] = useState(false);
  const [notice, setNotice] = useState(''), [searchTarget, setSearchTarget] = useState(null), [preferences, setPreferences] = useState(preview.preferences);
  const [searchReturn, setSearchReturn] = useState(null);
  const [confirmationTarget, setConfirmationTarget] = useState(null);
  const [notification,setNotification] = useState(null);
  useEffect(()=>subscribe(event=>{ if (event.type==='notification_open') setNotification(event.target); }),[]);
  const confirmations = usePendingConfirmations(data);
  const availableRooms = useMemo(() => sidebarRooms(data), [data.projects,data.employees,data.peerDms]);
  const activity = useRoomActivity(availableRooms, selection, page === '消息', data);
  const { ordered: rooms, mode, changeMode, recordOpen } = useRoomOrder(availableRooms, activity.summaries);
  const { currentRevision, load: loadConfirmations } = confirmations;
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), notice.duration ?? (notice.undo ? 5000 : 2200)); return () => clearTimeout(timer); }, [notice]);
  const preferenceVersion = useRef(0), preferenceQueue = useRef(Promise.resolve()), bootstrapRequest = useRef(0);
  const initialized = useRef(false);
  const refresh = useCallback(async () => {
    const request = ++bootstrapRequest.current, revision = currentRevision();
    const result = await invoke('runtime:bootstrap',{deferUsage:true,restoreUnread:!initialized.current});
    if (result.notification) setNotification(result.notification);
    if (request === bootstrapRequest.current) { initialized.current=true; loadConfirmations(result, revision); setData(result); }
    return result;
  }, [currentRevision, loadConfirmations]);
  useEffect(() => { let active = true; refresh().then(result => { if (active) setPreferences(result.preferences); }).catch(e => setNotice(errorText(e))); return () => { active = false; }; }, [refresh]);
  useEffect(() => { document.documentElement.dataset.theme = preferences.theme; }, [preferences]);
  const mutate = useCallback(async (channel, payload) => { const result = await invoke(channel, payload); await refresh(); return result; }, [refresh]);
  function savePreferences(patch) {
    const version = ++preferenceVersion.current, before = preferences;
    setPreferences(old => ({ ...old, ...patch }));
    const pending = preferenceQueue.current.catch(() => {}).then(() => invoke('preferences:save', patch));
    preferenceQueue.current = pending;
    return pending.then(result => { if (version === preferenceVersion.current) setPreferences(result); }).catch(e => { if (version === preferenceVersion.current) setPreferences(before); setNotice(errorText(e)); throw e; });
  }
  const project = data.projects.find(p => p.id === selection.projectId), employee = data.employees.find(e => e.id === selection.employeeId), roomId = roomOf(selection), peer = data.peerDms.find(p => p.id === selection.roomId);
  const panel = panels[roomId], workbench = panel?.open ?? false;
  const [workspace, setWorkspace] = useState(null);
  const publishFiles = useCallback(next => setWorkspace(old => {
    if (old?.id === next.id && old.files.length === next.files.length &&
        old.files.every((file,i) => file.path === next.files[i].path && file.type === next.files[i].type)) return old;
    return next;
  }), []);
  const showingTeam = page === '团队' && teamTab === 'team';
  const [teamWork, reportWork] = useState();
  const [toolRecord,reportTools] = useState(null);
  const mentioned = workbench && data.employees.find(e => e.id === panel?.personId &&
    (!project || project.members.some(member=>member.principalId==='local:'+e.id)));
  const detailEmployee = mentioned || employee;
  const [reviewerModelId, setReviewerModelId] = useState();
  const reviewing = modal?.type === 'employee' ? !modal.reviewSettings : modal?.type === 'project-settings' || (!modal && (showingTeam || (page === '消息' && workbench && Boolean(detailEmployee))));
  useEffect(() => {
    setReviewerModelId(undefined);
    if (!reviewing) return;
    let active = true;
    invoke('operations:device').then(config => {
      const reviewer = config?.reviewer;
      const account = reviewer && data.providerAccounts?.find(row=>row.id===reviewer.providerAccountId);
      if (active) setReviewerModelId(reviewer === undefined ? undefined :
        account?.enabled && [...(account.manualModels ?? []),...(account.discoveredModels ?? [])].includes(reviewer.modelId) ? reviewer.modelId : null);
    }).catch(() => {}); // Unknown configuration must not be reported as missing.
    return () => { active = false; };
  }, [reviewing]);
  const reviewOptions = { reviewerModelId, openReviewer: () => setModal(current => current?.type === 'employee'
    ? { ...current, reviewSettings: true } : { type: 'settings', initialSection: '运行与审计' }) };
  const updatePanel = patch => setPanels(old => ({ ...old, [roomId]: { ...old[roomId], ...patch } }));
  const openPerson = personId => {
    setSearchOpen(false); setFileReference(null);
    updatePanel({ open:true, personId });
  };
  const detailTrigger = useRef();
  const setWorkbench = open => {
    updatePanel({ open, personId:null });
    if (!open) detailTrigger.current?.focus({preventScroll:true});
  };
  function toggleSearch() {
    if (searchOpen) setSearchReturn(null);
    setSearchOpen(!searchOpen);
  }
  function closeDetails(id = roomId) {
    setSearchOpen(false);
    setPanels(old => ({ ...old, [id]: { ...old[id], open: false, personId:null } }));
  }
  const joinedLink = data.joinedLinks.find(l => l.roomId === (peer?.id ?? project?.id)), outgoingLink = data.outgoingLinks.find(l => l.dmRoomId === peer?.id);
  const conversationName = project?.name ?? peer?.name ?? employee?.name;
  function openRoom(next, locateConfirmation = false) {
    if (page !== '消息' || selectionKey(next) !== selectionKey(selection)) recordOpen(next);
    setSearchReturn(null); setSelection(next); setSearchOpen(false); setPage('消息');
    setSearchTarget(locateConfirmation?.messageId ? {messageId:locateConfirmation.messageId,roomId:roomOf(next),request:Date.now()} : null);
    setConfirmationTarget(locateConfirmation === true || locateConfirmation?.cardKey ? { roomId: roomOf(next), cardKey:locateConfirmation?.cardKey } : null);
  }
  useEffect(()=>{
    if (!notification || data===preview) return;
    const room = availableRooms.find(item=>roomOf(item.selection)===notification.roomId);
    setNotification(null);
    if (!room) { setNotice('会话已不可用。'); return; }
    setModal(null); setPalette(false); setFileReference(null); closeDetails(notification.roomId);
    openRoom(room.selection,notification);
  },[notification,data,availableRooms]);
  function openProjectPermissions(projectId) {
    const group = data.projects.find(row => row.id === projectId && row.status === 'active');
    if (!group) { setNotice('项目群已不可用。'); return; }
    openRoom({ projectId });
    setPanels(old => ({ ...old, [projectId]: { open:true, tab:'成员与联结', personId:null } }));
    setModal(ownsProject(group) ? { type:'project-settings' } : null);
  }
  function openSource(source) {
    const person=data.employees.find(e=>roomOf({employeeId:e.id})===source.roomId);
    setModal(null);
    if (person) openRoom({employeeId:person.id},source);
    else if (data.projects.some(p=>p.id===source.roomId)) openRoom({projectId:source.roomId},source);
    else setNotice('原会话已不可用。');
  }
  async function followMessageAction({kind, id}) {
    const app = await invoke('business:read', { id });
    if (kind === 'draft' && app.draft?.id === id) {
      setDraftId(id);
      setPage('业务应用');
    } else if (kind === 'form' && app.id === id && !app.draft) {
      setModal({type:'business-entry', app});
    } else throw new Error('business/unavailable');
  }
  const editProfile = () => setModal({ type: 'settings', initialSection: 'profile' });
  useEffect(() => {
    if ((selection.employeeId && !employee) || (selection.projectId && (!project || project.status === 'archived'))) {
      setSelection({ employeeId: 'steward' }); setSearchOpen(false);
    }
  }, [selection, employee, project]);
  const [templateSearch,setTemplateSearch] = useState('');
  const [palette, setPalette] = useState(false), [recent, setRecent] = useState([]);
  function navigate(label) { setPage(label); }
  function chooseCommand(command) {
    setPalette(false);
    setRecent(old => [command.id, ...old.filter(id => id !== command.id)].slice(0, 5));
    setModal(null);
    command.run();
  }
  useEffect(() => {
    function onKey(event) {
      const action = shortcut(event);
      if (!action) return;
      if (action === 'palette') {
        event.preventDefault();
        if (!event.repeat) setPalette(value => !value);
        return;
      }
      if (palette || document.querySelector('dialog[open]')) return;
      if (modules.includes(action)) navigate(action);
      else if (action === 'settings') setModal({ type: 'settings' });
      else if (action === 'next' || action === 'previous') {
        const next = adjacentRoom(rooms, preferences.pinnedRoomKeys ?? [], selectionKey(selection), action === 'next' ? 1 : -1);
        if (next) openRoom(next);
      } else if (page !== '消息') return;
      else if (action === 'search') toggleSearch();
      else if (action === 'panel') { setSearchOpen(false); setWorkbench(!workbench); }
      event.preventDefault();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return <AppShell mac={isDesktop && /Mac/.test(navigator.platform)} sidebar={<>
    <div className="brand"><CrewLinkLogo size={28} /><span>CrewLink</span><button className="command-launch" aria-label="打开命令面板" title={'命令面板 ' + modifier + 'K'} onClick={() => setPalette(true)}>{modifier}K</button></div>
    <nav>{[['消息', 'message'], ['团队', 'team'], ['联结', 'link']].map(([label, icon]) => <button key={label} aria-label={label} title={label + ' · ' + modifier + (modules.indexOf(label) + 1)} className={`nav-item ${page === label ? 'active' : ''}`} aria-current={page === label ? 'page' : undefined} onClick={() => navigate(label)}><Icon name={icon} size={16} /><span>{label}</span>
    </button>)}</nav>
    <SidebarRooms work={teamWork} rooms={rooms} sortMode={mode} onSortChange={changeMode} {...activity} data={data} selection={selection} active={page === '消息'} openRoom={openRoom} pendingConfirmations={confirmations.byRoom} preferences={preferences} savePreferences={savePreferences} createProject={() => setModal({ type: 'project-new' })} />
    <footer className="sidebar-bottom"><button className="quiet-button" aria-label="设置" title={'设置 · ' + modifier + ','} onClick={() => setModal({ type: 'settings' })}><Icon name="settings" size={17} /><span>设置</span></button></footer>
  </>}>
    <main className="main-area">
    {page === '消息' ? <header className="page-header chat-header">
      <button ref={detailTrigger} className="page-title conversation-title" data-joined={project?.joinedLinkId ? true : undefined} aria-label={`${workbench ? '收起' : '展开'}对话详情`} aria-expanded={workbench} title={'对话详情 · ' + modifier + '\\'} onClick={() => { setSearchOpen(false); setWorkbench(!workbench); }}><>{project ? <GroupAvatar project={project} employees={data.employees} userProfile={data.userProfile} outgoingLinks={data.outgoingLinks} size={28} /> : <Avatar {...(employee ?? peer ?? {})} name={conversationName} size={28} />}</><h1>{conversationName ?? '消息'}</h1><span className="header-status">{project ? `${project.members.length} 位成员` + (joinedLink ? ' · ' + connectionLabel(joinedLink.connectionStatus) + ' · ' + grantLabel(joinedLink) : '') : peer ? '真人私聊' : '员工私聊'}</span></button>
      <div className="chat-drag-space" aria-hidden="true" />
      <div className="header-actions">{!peer && !project?.joinedLinkId && <button className="icon-button" aria-label="会话记忆与压缩" title="会话记忆与压缩" onClick={()=>setModal({type:'knowledge'})}><Icon name="memory" size={18}/></button>}<button className="icon-button" aria-label="查找聊天记录" title={(searchReturn && !searchOpen ? '返回搜索结果 · ' : '查找聊天记录 · ') + modifier + 'F'} aria-expanded={searchOpen} onClick={toggleSearch}><Icon name="search" size={18} /></button></div>
    </header> : <PageHeader title={page} tabs={page === '团队' && <div className="segments team-tabs" role="tablist" aria-label="团队视图">{[['team', '我的团队', data.employees.length], ['templates', '岗位模板库', data.employeeTemplates.length],['load','负载与复盘',null]].map(([value, label, count]) => <button key={value} id={`team-tab-${value}`} role="tab" aria-controls="team-panel" aria-selected={teamTab === value} tabIndex={teamTab === value ? 0 : -1} onKeyDown={e => { if (['ArrowLeft', 'ArrowRight'].includes(e.key)) { const tabs=['team','templates','load']; const next=tabs[(tabs.indexOf(teamTab)+(e.key==='ArrowRight'?1:2))%3]; setTeamTab(next); document.getElementById(`team-tab-${next}`)?.focus(); } }} onClick={() => {setTemplateSearch(''); setTeamTab(value);}}>{label}{count!==null && <> <small>{count}</small></>}</button>)}</div>}>
      <div className="header-actions">{page === '联结' && <div className="segments"><button aria-pressed={siteTab==='local'} onClick={()=>setSiteTab('local')}>伙伴联结</button><button aria-pressed={siteTab==='direct'} onClick={()=>setSiteTab('direct')}>跨设备</button><button aria-pressed={siteTab==='site'} onClick={()=>setSiteTab('site')}>团队站点</button></div>}{page === '联结' && siteTab==='local' && <button className="quiet-button" aria-expanded={connectionIdentity} onClick={() => setConnectionIdentity(!connectionIdentity)}><Icon name="settings" size={14} />本机身份</button>}{page === '团队' && <button className="primary-button" onClick={() => setModal({ type: 'employee' })}><Icon name="plus" size={15} />新建员工</button>}</div>
    </PageHeader>}
      <div id="meeting-companion-slot" />
      {notice && <Toast onClose={() => setNotice('')} onUndo={notice.undo && (async () => {
        setNotice('');
        try { await notice.undo(); } catch (error) { setNotice(errorText(error)); }
      })}>{notice.text ?? notice}</Toast>}
      {<div className="conversation-layout" hidden={page !== '消息'}><ChatPane reportWork={reportWork} detailEmployeeId={workbench && detailEmployee?.id} reportTools={reportTools} files={workspace?.id === project?.id ? workspace?.files : undefined}
        openPerson={openPerson}
        openKnowledge={employeeId => setModal({type:'knowledge',employeeId})} openSettings={initialSection => setModal({type:'settings',initialSection})}
        openSchedules={scope => setModal({type:'room-schedules',scope})} fileReference={fileReference} setFileReference={setFileReference} openRoom={openRoom} firstUnread={activity.firstUnread} onRead={activity.markRead} obscured={Boolean(modal || palette)} onMessageAction={followMessageAction} deliveryBlocked={Boolean(searchOpen || workbench)} onOpenDelivery={closeDetails} preferences={preferences} savePreferences={savePreferences} selection={selection} data={data} project={project} employee={employee} peer={peer} refresh={refresh} configureEmployee={employee=>setModal({ type:'employee', employee, focusModel:true })} openModels={() => setModal({ type: 'settings', initialSection:'模型与引擎' })} onEditProfile={editProfile} searchTarget={searchTarget} confirmations={confirmations} confirmationTarget={confirmationTarget?.roomId === roomId ? confirmationTarget : null} active={page === '消息'} /><div className={`detail-panel ${workbench || searchOpen ? 'is-open' : ''}`} aria-hidden={!workbench && !searchOpen} inert={!workbench && !searchOpen ? true : undefined}>{searchOpen ? <SearchPanel key={roomId} roomId={roomId} data={data} rooms={availableRooms}
          initial={searchReturn?.roomId === roomId ? searchReturn : null}
          onClose={() => { setSearchReturn(null); setSearchOpen(false); }}
          onJump={(result, query, snapshot) => {
            const target = availableRooms.find(room => roomOf(room.selection) === result.roomId);
            if (!target) { setNotice('会话已不可用'); return; }
            openRoom(target.selection);
            if (result.imported) {
              setSearchReturn({...snapshot,roomId:result.roomId,importPath:result.attachments[0].relPath});
              setPanels(old=>({...old,[result.roomId]:{open:true,tab:'文件'}}));
              return;
            }
            closeDetails(result.roomId);
            setSearchReturn({ ...snapshot, roomId: result.roomId });
            setSearchTarget({ messageId: result.messageId, query, roomId: result.roomId, request: Date.now() });
          }} /> : project && !mentioned ? <Workbench locateFile={searchReturn?.roomId===roomId ? searchReturn.importPath : undefined} returnToSearch={()=>setSearchOpen(true)} openPerson={openPerson} onFiles={publishFiles} onReference={target => { closeDetails(); setFileReference(target); }} key={project.id} initialTab={panel?.tab} onTabChange={tab => updatePanel({ tab })} notify={setNotice} onClose={() => setWorkbench(false)} project={project} employees={data.employees} userProfile={data.userProfile} outgoingLinks={data.outgoingLinks} onEditProfile={editProfile} mutate={mutate} openSettings={() => setModal({ type: 'project-settings' })} /> : <PersonDetail toolRecord={toolRecord?.roomId===roomId && toolRecord.employeeId===detailEmployee?.id ? toolRecord : null} project={project} backToGroup={project && mentioned ? () => updatePanel({ personId:null, tab:'成员与联结' }) : undefined} key={detailEmployee?.id ?? roomId} open={workbench} {...reviewOptions} mutate={mutate} onClose={() => setWorkbench(false)} employee={detailEmployee} peer={peer} data={data} joinedLink={joinedLink} edit={() => setModal({ type: 'employee', employee:detailEmployee })} adjust={() => setModal({ type: 'employee', employee:detailEmployee, focusModel: true })} leave={async () => { try { await mutate(joinedLink ? 'link:leaveJoined' : 'link:revokeInvite', { linkId: joinedLink?.id ?? outgoingLink?.id }); openRoom({ employeeId: 'steward' }); } catch (e) { setNotice(errorText(e)); } }} />}</div></div>}
      {page === '业务应用' && <Suspense fallback={<p className="page-content">正在打开业务应用…</p>}><BusinessApps projects={data.projects} initialId={draftId} /></Suspense>}
      {page === '团队' && teamTab==='load' && <Suspense fallback={<p className="page-content">正在读取工作记录…</p>}><Retrospective data={data} openRoom={openRoom} refresh={refresh}/></Suspense>}
      {page === '团队' && teamTab!=='load' && <Team work={teamWork} reviewOptions={reviewOptions} key={templateSearch} initialSearch={templateSearch} tab={teamTab} data={data} mutate={mutate} edit={(employee, focusModel = false) => setModal({ type: 'employee', employee, focusModel })} openRoom={openRoom} notify={setNotice} />}
      {page === '联结' && siteTab==='direct' && <Suspense fallback={<p className="page-content">正在打开跨设备联结…</p>}><PartnerPanel data={data} openRoom={openRoom} refresh={refresh}/></Suspense>}
      {page === '联结' && siteTab==='site' && <Suspense fallback={<p className="page-content">正在打开站点…</p>}><TeamSite /></Suspense>}
      {page === '联结' && siteTab==='local' && <Connections identity={connectionIdentity} data={data} mutate={mutate} openRoom={openRoom} />}
    </main>
    {palette && <CommandPalette commands={commandList(rooms, { openRoom, openModal:setModal, navigate, project, templates:data.employeeTemplates,
      openTemplate:template=>{setTemplateSearch(template.name);setTeamTab('templates');setPage('团队');} })}
      recent={recent} onChoose={chooseCommand} onClose={() => setPalette(false)} />}
    {modal?.type === 'business-entry' && <ChatEntry app={modal.app} close={() => setModal(null)} notify={setNotice} />}
    {modal?.type === 'knowledge' && <Modal title="会话记忆与压缩" onClose={()=>setModal(null)}><Suspense fallback={<p>正在读取会话…</p>}>
      <KnowledgeConversation key={roomId} roomId={roomId} initialEmployeeId={modal.employeeId} onJump={messageId=>{setModal(null);openRoom(selection,{messageId});}}/>
    </Suspense></Modal>}
    {modal?.type === 'room-schedules' && <Modal title="定时任务" onClose={()=>setModal(null)}>
      <Suspense fallback={<p>正在加载…</p>}><SchedulesPanel data={data} scope={modal.scope} onOpenSource={openSource}
        manageAll={()=>setModal({type:'settings',initialSection:'定时任务'})}/></Suspense>
    </Modal>}
    {(modal?.type === 'settings' || modal?.reviewSettings) && <Suspense fallback={null}><Settings key={modal.initialSection} onOpenSource={openSource} onOpenProject={openProjectPermissions} initialSection={modal.reviewSettings ? '运行与审计' : modal.initialSection} data={data} refresh={refresh} preferences={preferences} savePreferences={savePreferences} onClose={() => setModal(modal.reviewSettings ? { ...modal, reviewSettings: false } : null)} /></Suspense>}
    {modal?.type === 'employee' && <EmployeeForm notify={setNotice} {...reviewOptions} focusModel={modal.focusModel} data={data} employee={modal.employee} mutate={mutate} onClose={() => setModal(null)} />}
    {modal?.type === 'project-new' && <NewProject data={data} mutate={mutate} openRoom={openRoom} onClose={() => setModal(null)} />}
    {modal?.type === 'project-settings' && project && <ProjectSettings employees={data.employees} reviewerModelId={reviewerModelId} userProfile={data.userProfile} outgoingLinks={data.outgoingLinks} project={project} mutate={mutate} onClose={() => setModal(null)} />}
  </AppShell>;
}

function ChatEntry({ app, close, notify }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function save(action, payload) {
    if (busy || action !== 'submit') return;
    setBusy(true); setError('');
    try {
      const result = await invoke('business:submit', payload);
      close();
      notify(result.conflicts ? '记录有冲突，请到业务应用核对。' : result.duplicates ? '该记录已填报。' : '已提交填报');
    } catch (failure) {
      setError(/business\/(changed|unavailable)/.test(failure.message) ? '应用已变化，请重新打开填报卡片。' : '未能提交，请检查填报内容。');
    } finally { setBusy(false); }
  }
  return <Modal title={'填报 · ' + app.config.name} onClose={() => { if (!busy) close(); }}>
    <Suspense fallback={<p>正在打开表单…</p>}><EntryForm app={app} busy={busy} save={save} /></Suspense>
    {error && <p className="error" role="alert">{error}</p>}
  </Modal>;
}

export function NewProject({ data, mutate, openRoom, onClose }) {
  const [name, setName] = useState('新项目'), [directory, setDirectory] = useState(null), [picking, setPicking] = useState(false), [hint, setHint] = useState('');
  const [memberIds, setMemberIds] = useState([]);
  const safeName = projectFolderName(name);
  const root = data.defaultProjectsRoot.replace(/[\\/]+$/, '');
  const separator = root.includes('\\') ? '\\' : '/';
  const workspaceDir = directory ?? `${root}${separator}${safeName}`;
  return <Modal title="新建项目群" onClose={onClose}><Form onCancel={onClose} disabled={picking} label="创建项目群" submit={async () => { const p = await mutate('project:create', { name, memberIds, ...(directory === null ? {} : { workspaceDir }) }); openRoom({ projectId: p.id }); onClose(); }}>
    <Field label="项目名称" value={name} onChange={e => setName(e.target.value)} required maxLength={200} placeholder="例如：冬季产品手册" />
    <div className="directory-field"><Field label="工作区目录" name="workspaceDir" value={workspaceDir} required maxLength={4096} onChange={e => setDirectory(e.target.value)} /><button type="button" className="secondary-button" disabled={picking} onClick={async () => { if (!isDesktop) { setHint('浏览器无法打开系统目录选择器，请手动输入工作区目录。'); return; } setPicking(true); setHint(''); try { const result = await invoke('dialog:pickDirectory', { defaultPath: workspaceDir }); if (result.path) setDirectory(result.path); } catch (e) { setHint(errorText(e)); } finally { setPicking(false); } }}><Icon name="folder" size={15} />{picking ? '正在选择…' : '选择文件夹'}</button></div>
    <details>
      <summary>添加员工（可选） · 已选 {memberIds.length} 位</summary>
      <fieldset className="employee-checks new-group-members"><legend className="sr-only">选择群成员</legend>
      {data.employees.filter(person=>person.status==='active').map(person=><label key={person.id}>
        <input type="checkbox" checked={memberIds.includes(person.id)} onChange={event=>setMemberIds(event.target.checked ? [...memberIds,person.id] : memberIds.filter(id=>id!==person.id))}/>
        <Avatar {...person} size={28}/><span>{person.name}</span>
      </label>)}
      </fieldset>
    </details>
    {hint && <p className="muted" role="status">{hint}</p>}
  </Form></Modal>;
}
