import { createPortal } from 'react-dom';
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
import { officeSections } from './settings-search.js';
const SkillsPanel = lazy(()=>import('./SkillsPanel.jsx'));
const KnowledgePanel = lazy(()=>import('./KnowledgePanel.jsx'));
const MeetingSettings = lazy(()=>import('./MeetingSettings.jsx'));
const ExchangePanel = lazy(()=>import('./ExchangePanel.jsx'));

function SectionTabs({ page, items, current, change }) {
  return <div className="segments team-tabs" role="tablist" aria-label={page + '视图'}>
    {items.map(({id, label}, index) => <button key={id} id={'team-tab-' + id} role="tab" aria-label={label} aria-controls="team-panel"
      aria-selected={current === id} tabIndex={current === id ? 0 : -1} onClick={() => change(id)}
      onKeyDown={event => {
        if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
        const next = items[(index + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length].id;
        change(next);
        document.getElementById('team-tab-' + next)?.focus();
      }}>{page === '工作台' ? <>{label.slice(0, 2)}<span className="tab-suffix">{label.slice(2)}</span></> : label}</button>)}
  </div>;
}

function readInviteDefaults(key) {
  let saved;
  try { saved = JSON.parse(window.localStorage.getItem(key)); } catch { /* Storage can be unavailable. */ }
  return {
    accessLevel: saved?.accessLevel === 'read_only' ? 'read_only' : 'coordinate',
    historyScope: ['recent_30','all'].includes(saved?.historyScope) ? saved.historyScope : 'none',
  };
}

const Settings = lazy(()=>import('./Settings.jsx'));
import Team from './Team.jsx';
import Connections from './Connections.jsx';
import EmployeeForm from './EmployeeForm.jsx';
import { InfoTip } from './components/InfoTip.jsx';
const ProviderDialog = lazy(() => import('./ModelSettings.jsx').then(m => ({default:m.ProviderDialog})));
import { projectFolderName, ownsProject, popularColleagues, employeeRole } from './presentation.js';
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
  const [actionsHost, setActionsHost] = useState(null);
  const pageActions = actions => actionsHost && createPortal(actions, actionsHost);
  const [workTab, setWorkTab] = useState('schedules');
  const inviteKey = 'crewlink.invitation.' + (data.nodeIdentity?.nodeId ?? (isDesktop ? 'session' : 'preview'));
  const [inviteEdit, setInviteEdit] = useState(null);
  const inviteDefaults = useMemo(() => inviteEdit?.key === inviteKey ? inviteEdit.value : readInviteDefaults(inviteKey), [inviteKey, inviteEdit]);
  function saveInviteDefaults(patch) {
    const value = { ...inviteDefaults, ...patch };
    try { if (isDesktop && data.nodeIdentity?.nodeId) window.localStorage.setItem(inviteKey, JSON.stringify(value)); }
    catch { setNotice('邀请偏好仅在本次使用期间生效。'); }
    setInviteEdit({ key: inviteKey, value });
  }
  const [siteTab,setSiteTab]=useState('local');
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
    ? { ...current, reviewSettings: true } : { type: 'settings', initialSection: '运行与操作记录' }) };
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
  const [firstDraft, setFirstDraft] = useState(null);
  function openRoom(next, locateConfirmation = false) {
    if (page !== '消息' || selectionKey(next) !== selectionKey(selection)) recordOpen(next);
    setFirstDraft(locateConfirmation?.firstDraft ? {roomId:roomOf(next), text:locateConfirmation.firstDraft} : null);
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
    setPanels(old => ({ ...old, [projectId]: { open:true, tab:'群设置', personId:null } }));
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
  function navigate(label) { setPage(label === '联结' ? '外部协作' : label); }
  function openSettings(initialSection) {
    const destination = officeSections.find(item => item.id === initialSection || item.label === initialSection);
    if (!destination) return setModal({ type:'settings', initialSection });
    setModal(null);
    if (destination.page === '团队') setTeamTab(destination.id);
    else setWorkTab(destination.id);
    navigate(destination.page);
  }
  const team = page === '团队';
  const staff = ['team','templates','load'].includes(teamTab);
  const officeTab = team ? teamTab : workTab;
  const tabs = officeSections.filter(item => item.page === page);
  if (team) tabs.unshift({ id:'team', label:'AI 员工' });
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
    <nav>{[['消息', 'message'], ['工作台', 'apps'], ['团队', 'team'], ['外部协作', 'link']].map(([label, icon]) => <button key={label} aria-label={label} title={label + ' · ' + modifier + (modules.indexOf(label) + 1)} className={`nav-item ${page === label ? 'active' : ''}`} aria-current={page === label ? 'page' : undefined} onClick={() => navigate(label)}><Icon name={icon} size={16} /><span>{label}</span>
    </button>)}</nav>
    <SidebarRooms work={teamWork} rooms={rooms} sortMode={mode} onSortChange={changeMode} {...activity} data={data} selection={selection} active={page === '消息'} openRoom={openRoom} pendingConfirmations={confirmations.byRoom} preferences={preferences} savePreferences={savePreferences} createProject={() => setModal({ type: 'project-new' })} />
    <footer className="sidebar-bottom"><button className="quiet-button" aria-label="设置" title={'设置 · ' + modifier + ','} onClick={() => setModal({ type: 'settings' })}><Icon name="settings" size={17} /><span>设置</span></button></footer>
  </>}>
    <main className={page === '消息' ? 'main-area' : 'main-area page-shell'}>
    {page === '消息' ? <header className="page-header chat-header">
      <button ref={detailTrigger} className="page-title conversation-title" data-joined={project?.joinedLinkId ? true : undefined} aria-label={`${workbench ? '收起' : '展开'}对话详情`} aria-expanded={workbench} title={'对话详情 · ' + modifier + '\\'} onClick={() => { setSearchOpen(false); setWorkbench(!workbench); }}><>{project ? <GroupAvatar project={project} employees={data.employees} userProfile={data.userProfile} outgoingLinks={data.outgoingLinks} size={28} /> : <Avatar {...(employee ?? peer ?? {})} name={conversationName} size={28} />}</><h1>{conversationName ?? '消息'}</h1><span className="header-status">{project ? `${project.members.length} 位成员` : peer ? '真人私聊' : '员工私聊'}</span></button>
      <div className="chat-drag-space" aria-hidden="true" />
      <div className="header-actions">{!peer && !project?.joinedLinkId && <button className="icon-button" aria-label="会话记忆与压缩" title="会话记忆与压缩" onClick={()=>setModal({type:'knowledge'})}><Icon name="memory" size={18}/></button>}<button className="icon-button" aria-label="查找聊天记录" title={(searchReturn && !searchOpen ? '返回搜索结果 · ' : '查找聊天记录 · ') + modifier + 'F'} aria-expanded={searchOpen} onClick={toggleSearch}><Icon name="search" size={18} /></button></div>
    </header> : <PageHeader title={page} actionsRef={setActionsHost} tabs={page === '外部协作' ?
      <div className="segments team-tabs" role="group" aria-label="外部协作视图">
        {[['local','外部同事'],['direct','跨设备'],['site','团队站点']].map(([id,label]) =>
          <button key={id} aria-pressed={siteTab===id} onClick={()=>setSiteTab(id)}>{label}</button>)}
      </div> : tabs.length > 0 && <SectionTabs page={page} items={tabs}
        current={team && staff ? 'team' : officeTab} change={id => {
          if (team) { setTemplateSearch(''); setTeamTab(id); }
          else setWorkTab(id);
        }} />}>
      {team && staff && <>
        {[['team','员工列表','team'],['templates','岗位模板库','folder'],['load','负载与复盘','activity']].filter(([id])=>teamTab!==id).map(([id,label,icon]) =>
          <button className="quiet-button page-tool" key={id} title={label} aria-label={label} onClick={()=>{setTemplateSearch('');setTeamTab(id);}}>
            <Icon name={icon} size={16} /><span>{label}</span>
          </button>)}
        <button className="primary-button" onClick={() => setModal({ type: 'employee' })}><Icon name="plus" size={15} />新建员工</button>
      </>}
    </PageHeader>}
      <div id="meeting-companion-slot" />
      {notice && <Toast onClose={() => setNotice('')} onUndo={notice.undo && (async () => {
        setNotice('');
        try { await notice.undo(); } catch (error) { setNotice(errorText(error)); }
      })}>{notice.text ?? notice}</Toast>}
      {<div className="conversation-layout" hidden={page !== '消息'}><ChatPane reportWork={reportWork} detailEmployeeId={workbench && detailEmployee?.id} reportTools={reportTools} files={workspace?.id === project?.id ? workspace?.files : undefined}
        openPerson={openPerson} firstDraft={firstDraft} consumeDraft={setFirstDraft}
        editKey={account => setModal(account ? {type:'edit-key',account} : {type:'settings',initialSection:'模型与用量'})}
        openKnowledge={employeeId => setModal({type:'knowledge',employeeId})} openSettings={openSettings}
        openSchedules={scope => setModal({type:'room-schedules',scope})} fileReference={fileReference} setFileReference={setFileReference} openRoom={openRoom} firstUnread={activity.firstUnread} onRead={activity.markRead} obscured={Boolean(modal || palette)} onMessageAction={followMessageAction} deliveryBlocked={Boolean(searchOpen || workbench)} onOpenDelivery={closeDetails} preferences={preferences} savePreferences={savePreferences} selection={selection} data={data} project={project} employee={employee} peer={peer} refresh={refresh} configureEmployee={employee=>setModal({ type:'employee', employee, focusModel:true })} openModels={() => setModal({ type: 'settings', initialSection:'模型与用量' })} onEditProfile={editProfile} searchTarget={searchTarget} confirmations={confirmations} confirmationTarget={confirmationTarget?.roomId === roomId ? confirmationTarget : null} active={page === '消息'} /><div className={`detail-panel ${workbench || searchOpen ? 'is-open' : ''}`} aria-hidden={!workbench && !searchOpen} inert={!workbench && !searchOpen ? true : undefined}>{searchOpen ? <SearchPanel key={roomId} roomId={roomId} data={data} rooms={availableRooms}
          initial={searchReturn?.roomId === roomId ? searchReturn : null}
          onClose={() => { setSearchReturn(null); setSearchOpen(false); }}
          onJump={(result, query, snapshot) => {
            const target = availableRooms.find(room => roomOf(room.selection) === result.roomId);
            if (!target) { setNotice('会话已不可用'); return; }
            openRoom(target.selection);
            if (result.imported) {
              setSearchReturn({...snapshot,roomId:result.roomId,importPath:result.attachments[0].relPath});
              setPanels(old=>({...old,[result.roomId]:{open:true,tab:'群文件'}}));
              return;
            }
            closeDetails(result.roomId);
            setSearchReturn({ ...snapshot, roomId: result.roomId });
            setSearchTarget({ messageId: result.messageId, query, roomId: result.roomId, request: Date.now() });
          }} /> : project && !mentioned ? <Workbench inviteDefaults={inviteDefaults} joinedLink={joinedLink} locateFile={searchReturn?.roomId===roomId ? searchReturn.importPath : undefined} returnToSearch={()=>setSearchOpen(true)} openPerson={openPerson} onFiles={publishFiles} onReference={target => { closeDetails(); setFileReference(target); }} key={project.id} initialTab={panel?.tab} onTabChange={tab => updatePanel({ tab })} notify={setNotice} onClose={() => setWorkbench(false)} project={project} employees={data.employees} userProfile={data.userProfile} outgoingLinks={data.outgoingLinks} onEditProfile={editProfile} mutate={mutate} openSettings={() => setModal({ type: 'project-settings' })} /> : <PersonDetail toolRecord={toolRecord?.roomId===roomId && toolRecord.employeeId===detailEmployee?.id ? toolRecord : null} project={project} backToGroup={project && mentioned ? () => updatePanel({ personId:null, tab:'群成员' }) : undefined} key={detailEmployee?.id ?? roomId} open={workbench} {...reviewOptions} mutate={mutate} onClose={() => setWorkbench(false)} employee={detailEmployee} peer={peer} data={data} joinedLink={joinedLink} edit={() => setModal({ type: 'employee', employee:detailEmployee })} adjust={() => setModal({ type: 'employee', employee:detailEmployee, focusModel: true })} leave={async () => { try { await mutate(joinedLink ? 'link:leaveJoined' : 'link:revokeInvite', { linkId: joinedLink?.id ?? outgoingLink?.id }); openRoom({ employeeId: 'steward' }); } catch (e) { setNotice(errorText(e)); } }} />}</div></div>}
      {page === '业务应用' && <Suspense fallback={<p className="page-content">正在打开业务应用…</p>}><BusinessApps projects={data.projects} initialId={draftId} /></Suspense>}
      {(page === '工作台' || (team && !staff)) && <section key={officeTab} className="page-content office-page settings-body"
        id="team-panel" role="tabpanel" aria-labelledby={'team-tab-' + officeTab}>
        <Suspense fallback={<p className="muted">正在打开…</p>}>
          {officeTab === 'schedules' && <SchedulesPanel pageActions={pageActions} data={data} onOpenSource={openSource} />}
          {officeTab === 'memory' && <KnowledgePanel pageActions={pageActions} data={data} onOpenSource={openSource} />}
          {officeTab === 'meeting' && <MeetingSettings pageActions={pageActions} preferences={preferences} savePreferences={savePreferences} />}
          {officeTab === 'skills' && <SkillsPanel pageActions={pageActions} data={data} refresh={refresh} />}
          {officeTab === 'exchange' && <ExchangePanel pageActions={pageActions} data={data} refresh={refresh} />}
        </Suspense>
      </section>}
      {team && teamTab==='load' && <Suspense fallback={<p className="page-content">正在读取工作记录…</p>}><Retrospective data={data} openRoom={openRoom} refresh={refresh}/></Suspense>}
      {team && staff && teamTab!=='load' && <Team work={teamWork} reviewOptions={reviewOptions} key={templateSearch} initialSearch={templateSearch} tab={teamTab} data={data} mutate={mutate} edit={(employee, focusModel = false) => setModal({ type: 'employee', employee, focusModel })} openRoom={openRoom} notify={setNotice} />}
      {page === '外部协作' && siteTab==='direct' && <Suspense fallback={<p className="page-content">正在打开跨设备协作…</p>}><PartnerPanel pageActions={pageActions} key={JSON.stringify(inviteDefaults)} inviteDefaults={inviteDefaults} data={data} openRoom={openRoom} refresh={refresh}/></Suspense>}
      {page === '外部协作' && siteTab==='site' && <Suspense fallback={<p className="page-content">正在打开站点…</p>}><TeamSite pageActions={pageActions} /></Suspense>}
      {page === '外部协作' && siteTab==='local' && <Connections pageActions={pageActions} data={data} mutate={mutate} openRoom={openRoom} />}
    </main>
    {palette && <CommandPalette commands={commandList(rooms, { openRoom, openModal:next => next.type === 'settings' ? openSettings(next.initialSection) : setModal(next), navigate, project, templates:data.employeeTemplates,
      openTemplate:template=>{setTemplateSearch(template.name);setTeamTab('templates');setPage('团队');} })}
      recent={recent} onChoose={chooseCommand} onClose={() => setPalette(false)} />}
    {modal?.type === 'business-entry' && <ChatEntry app={modal.app} close={() => setModal(null)} notify={setNotice} />}
    {modal?.type === 'knowledge' && <Modal title="会话记忆与压缩" onClose={()=>setModal(null)}><Suspense fallback={<p>正在读取会话…</p>}>
      <KnowledgeConversation key={roomId} roomId={roomId} initialEmployeeId={modal.employeeId} onJump={messageId=>{setModal(null);openRoom(selection,{messageId});}}/>
    </Suspense></Modal>}
    {modal?.type === 'room-schedules' && <Modal title="定时任务" onClose={()=>setModal(null)}>
      <Suspense fallback={<p>正在加载…</p>}><SchedulesPanel data={data} scope={modal.scope} onOpenSource={openSource}
        manageAll={()=>openSettings('schedules')}/></Suspense>
    </Modal>}
    {(modal?.type === 'settings' || modal?.reviewSettings) && <Suspense fallback={null}><Settings key={modal.initialSection} inviteDefaults={inviteDefaults} saveInviteDefaults={saveInviteDefaults}
      onModelReady={() => { setModal(null); setFileReference(null); openRoom({ employeeId: 'steward' }); }}
      onOpenSite={() => { setModal(null); setSiteTab('site'); navigate('外部协作'); }} onOpenProject={openProjectPermissions} initialSection={modal.reviewSettings ? '运行与操作记录' : modal.initialSection} data={data} refresh={refresh} preferences={preferences} savePreferences={savePreferences} onClose={() => setModal(modal.reviewSettings ? { ...modal, reviewSettings: false } : null)} /></Suspense>}
    {modal?.type === 'edit-key' && <Suspense fallback={null}><ProviderDialog focusKey account={modal.account} presets={data.presets} refresh={refresh} onClose={()=>setModal(null)}/></Suspense>}
    {modal?.type === 'employee' && <EmployeeForm notify={setNotice} {...reviewOptions} focusModel={modal.focusModel} data={data} employee={modal.employee} mutate={mutate} onClose={() => setModal(null)} />}
    {modal?.type === 'project-new' && <NewProject data={data} mutate={mutate} openRoom={openRoom} onClose={() => setModal(null)} />}
    {modal?.type === 'project-settings' && project && <ProjectSettings key={project.id} project={project} mutate={mutate} onClose={() => setModal(null)} />}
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
  const [newRoles, setNewRoles] = useState([]);
  async function createGroup() {
    const ids = [...memberIds];
    for (const templateKey of newRoles) {
      const person = await mutate('employee:applyTemplate', {templateKey});
      ids.push(person.id);
      // Keep completed hires selected if creating the group subsequently fails.
      setMemberIds([...ids]);
      setNewRoles(old=>old.filter(key=>key!==templateKey));
    }
    const group = await mutate('project:create', { name, memberIds:ids, ...(directory === null ? {} : { workspaceDir }) });
    openRoom({projectId:group.id});
    onClose();
  }
  const safeName = projectFolderName(name);
  const root = data.defaultProjectsRoot.replace(/[\\/]+$/, '');
  const separator = root.includes('\\') ? '\\' : '/';
  const workspaceDir = directory ?? `${root}${separator}${safeName}`;
  return <Modal title="新建项目群" onClose={onClose}><Form onCancel={onClose} disabled={picking} label="创建项目群" submit={createGroup}>
    <div className="inset-card inset-rows">
      <Field label="项目名称" value={name} onChange={e => setName(e.target.value)} required maxLength={200} placeholder="例如：冬季产品手册" />
      <details open>
        <summary>添加员工（可选） · 已选 {memberIds.length + newRoles.length} 位</summary>
        <fieldset className="employee-checks new-group-members"><legend className="sr-only">选择群成员</legend>
        {popularColleagues(data).map(person=>{
          const [selected, change] = person.id ? [memberIds, setMemberIds] : [newRoles, setNewRoles];
          const id = person.id ?? person.key;
          return <label key={(person.id ? 'person:' : 'role:') + id}>
            <input type="checkbox" checked={selected.includes(id)} onChange={event=>change(event.target.checked ? [...selected,id] : selected.filter(key=>key!==id))}/>
            <Avatar name={person.name} avatarPreset={person.avatarPreset} avatarTone={person.avatarTone} avatarImage={person.avatarImage} size={28}/><span>{person.name} · {person.id ? employeeRole(person) : '聘用并加入'}</span>
          </label>;
        })}
        </fieldset>
      </details>
      <details className="settings-disclosure">
        <summary>项目文件夹 <InfoTip label="项目文件夹说明" text="群里的文件和工作成果放在这里。默认自动创建，也可以选择已有文件夹。"/></summary>
        <div className="directory-field"><Field label="项目文件夹" name="workspaceDir" value={workspaceDir} onInvalid={event=>{event.target.closest("details").open=true;}} required maxLength={4096} onChange={e => setDirectory(e.target.value)} /><button type="button" className="secondary-button" disabled={picking} onClick={async () => { if (!isDesktop) { setHint('浏览器无法打开系统目录选择器，请手动输入项目文件夹。'); return; } setPicking(true); setHint(''); try { const result = await invoke('dialog:pickDirectory', { defaultPath: workspaceDir }); if (result.path) setDirectory(result.path); } catch (e) { setHint(errorText(e)); } finally { setPicking(false); } }}><Icon name="folder" size={15} />{picking ? '正在选择…' : '选择文件夹'}</button></div>
        {hint && <p className="muted" role="status">{hint}</p>}
      </details>
    </div>
  </Form></Modal>;
}
