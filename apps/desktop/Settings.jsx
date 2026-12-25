import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke, isDesktop, subscribe } from './api.js';
import { version as previewVersion } from '../../package.json';
import { safeExternalUrl } from '../../packages/shared/external-url.js';
import { Icon, Modal, Field, Avatar, errorText } from './ui.jsx';
import { CompanionPanel } from './CompanionPanel.jsx';
import ProfileSpaces from './ProfileSpaces.jsx';
import { HelperModels, OperationsPanel } from './OperationsPanel.jsx';
import { UsagePanel, NetworkPanel } from './SettingsPanels.jsx';
import { DeviceDiagnostics } from './PartnerPanel.jsx';
import { SearchDiagnostics } from './KnowledgePanel.jsx';
import ModelSettings, { PlatformDetails } from './ModelSettings.jsx';
import McpPanel from './McpPanel.jsx';
import { AvatarPicker } from './components/PixelAvatar.jsx';
import { CustomSelect } from './components/Select.jsx';
import { HistoryScopeSelect } from './InvitePreview.jsx';
import { modifier } from './components/commands.js';
import { accessLevels, grantLabel, ownsProject, projectPermissionOptions } from './presentation.js';
import { profileEntry, advancedSections, resolveSetting, searchSettings, settingTarget, highlightSetting } from './settings-search.js';

function AvatarEditBadge() {
  return <span className="avatar-edit-badge" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m15 4 5 5M4 20l5-1L21 7a2 2 0 0 0-5-5L4 14Z" /></svg></span>;
}
export function ProfileSettings({ data, refresh }) {
  const [profile, setProfile] = useState(data.userProfile), [avatarBusy, setAvatarBusy] = useState(false), [avatarOpen, setAvatarOpen] = useState(false), [status, setStatus] = useState('');
  const draft = useRef(data.userProfile), saved = useRef(data.userProfile), queue = useRef(Promise.resolve());
  function change(patch) { setStatus(''); draft.current = { ...draft.current, ...patch }; setProfile(draft.current); }
  async function save(patch = {}) {
    change(patch);
    const next = { ...draft.current, displayName: draft.current.displayName.trim() };
    if (!next.displayName) { setStatus('请填写称呼'); return; }
    if (JSON.stringify(next) === JSON.stringify(saved.current)) return;
    setStatus('正在保存…');
    const pending = queue.current.catch(() => {}).then(() => invoke('userProfile:save', next));
    queue.current = pending;
    try { await pending; saved.current = next; await refresh(); if (JSON.stringify({ ...draft.current, displayName: draft.current.displayName.trim() }) === JSON.stringify(next)) setStatus('✓ 已保存'); }
    catch (error) { setStatus(errorText(error)); }
  }
  return <article className="profile-settings inset-card inset-body" aria-label="个人资料" data-profile><div className="profile-row" data-setting-id="profile"><button type="button" className="profile-avatar-edit" aria-label="更换我的头像" aria-expanded={avatarOpen} aria-controls="profile-avatar-options" disabled={avatarBusy} onClick={() => setAvatarOpen(!avatarOpen)}><Avatar {...profile} size={56} /><AvatarEditBadge /></button><div className="profile-name-field"><Field data-initial-focus label="称呼" value={profile.displayName} required maxLength={120} onChange={e => change({ displayName: e.target.value })} onBlur={() => save()} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur(); } }} /><p role="status" className="status-message profile-save-status" data-saved={status === '✓ 已保存'}>{status}</p></div></div>{avatarOpen && <div id="profile-avatar-options" className="account-config"><AvatarPicker showPreview={false} value={profile} onChange={patch => save(patch)} onBusyChange={setAvatarBusy} /></div>}</article>;
}
export function DirectorySettings({ preferences, savePreferences, refresh }) {
  const [picking, setPicking] = useState(false), [status, setStatus] = useState('');
  const path = preferences.defaultWorkDir ?? '';
  const displayPath = path.length > 44 ? `${path.slice(0, 18)}…${path.slice(-22)}` : path;
  async function choose() {
    if (picking) return;
    setPicking(true); setStatus('');
    try { const result = await invoke('dialog:pickDirectory', path ? { defaultPath: path } : {}); if (result.path) { await savePreferences({ defaultWorkDir: result.path }); await refresh(); setStatus('✓ 已保存'); } }
    catch (error) { setStatus(errorText(error)); }
    finally { setPicking(false); }
  }
  return <section className="settings-group directory-settings" data-setting-id="directory"><h4>项目</h4><div className="settings-card"><div className="setting-row"><span>默认项目文件夹</span><div className="directory-controls"><span className="directory-value" title={path || '应用默认目录'}>{displayPath || '应用默认目录'}</span><button type="button" className="secondary-button" disabled={picking} onClick={choose}>更改…</button>{path && <button className="secondary-button" disabled={picking} onClick={async () => { setPicking(true); try { await savePreferences({ defaultWorkDir: '' }); await refresh(); setStatus('✓ 已保存'); } catch (error) { setStatus(errorText(error)); } finally { setPicking(false); } }}>恢复默认</button>}</div></div></div><p role="status" className="status-message">{status}</p></section>;
}
export function NotificationSettings() {
  const [enabled, setEnabled] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => {
    if (isDesktop) invoke('operations:device').then(device => setEnabled(device.notifications)).catch(e => setError(errorText(e)));
  }, []);
  async function change(notifications) {
    setBusy(true); setError('');
    try { await invoke('operations:configure', { notifications }); setEnabled(notifications); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  if (!isDesktop) return null;
  return <section className="settings-group">
    <h4>通知</h4>
    <div className="settings-card"><label className="setting-row"><span>后台消息提醒</span>
      <input id="operation-notifications" type="checkbox" role="switch" checked={Boolean(enabled)} disabled={busy || enabled === null} onChange={e => change(e.target.checked)} />
    </label></div>
    {error && <p role="alert" className="error">{error}</p>}
  </section>;
}

const updateUrl = value => safeExternalUrl(value).startsWith('https://') && !value.includes('#');

export function UpdateSettings({ sourceOnly = false, recovery = false } = {}) {
  const [info, setInfo] = useState(null), [draft, setDraft] = useState(null);
  const [action, setAction] = useState(''), [error, setError] = useState('');
  const checking = action === 'check' || info?.status === 'checking';
  const downloading = action === 'download' || info?.status === 'downloading';
  const busy = Boolean(action || checking || downloading);
  useEffect(() => {
    let live = true, timer;
    async function read() {
      try {
        const next = await invoke('update:status');
        if (!live) return;
        setInfo(next);
        if (checking || downloading) timer = setTimeout(read, 350);
      } catch (e) { if (live) setError(errorText(e)); }
    }
    if (!info) void read();
    else if (checking || downloading) timer = setTimeout(read, 350);
    const detach = subscribe(event => {
      if (!busy && event.type === 'tool_end' && event.toolName === 'crewlink_get_setup_status') void read();
    });
    return () => { live = false; clearTimeout(timer); detach(); };
  }, [Boolean(info), checking, downloading, busy]);

  async function run(name, payload) {
    if (busy) return;
    setError(''); setAction(name);
    try {
      const next = await invoke('update:' + name, payload);
      setInfo(next);
      if (name === 'configure' && next.status !== 'error') setDraft(null);
    } catch (e) { setError(errorText(e)); }
    finally { setAction(''); }
  }
  if (!info) return <section className="settings-group" data-setting-id={recovery ? 'recovery' : 'version'}>
    <h4>{recovery ? '故障恢复' : sourceOnly ? '更新源' : '应用更新'}</h4>
    <div className="settings-card"><div className="setting-row">{error ? <div className="row wrap"><span role="alert" className="error">{error}</span>
      <button type="button" className="secondary-button" onClick={() => run('status')}>重试</button></div> : <span role="status">正在读取版本…</span>}</div></div>
  </section>;
  const { baseVersion, runningVersion, version, status, source, fullInstallUrl } = info;
  const active = runningVersion !== baseVersion, ready = status === 'ready';
  const available = status === 'available', full = status === 'requires_full_install';
  const changed = draft !== null && draft.trim() !== source;
  const invalid = changed && draft.trim() && !updateUrl(draft.trim());
  const disabled = busy || changed;
  const updateError = (error || info.error)?.replaceAll('SHA-256', '文件防伪码');
  const restoring = ready && version === baseVersion;
  if (recovery) return <section className="settings-group" data-setting-id="recovery">
    <h4>故障恢复</h4>
    <div className="settings-card">
      <div className="setting-row"><span>内置版本 {baseVersion}<small className="muted">更新后遇到问题时，可以恢复到安装时的版本。</small></span>
        {restoring ? <button type="button" className="secondary-button" disabled={busy} onClick={() => run('restart')}>立即重启生效</button>
          : active ? <button type="button" className="secondary-button" disabled={busy} onClick={() => run('rollback')}>回退到内置版本</button>
          : <span>正在使用</span>}
      </div>
      {restoring && <div className="setting-row" role="status">待回退到内置版本 {baseVersion}</div>}
      {info.rollbackReason && <div className="setting-row" role="status">{info.rollbackReason}</div>}
      {updateError && <div className="setting-row error" role="alert">{updateError}</div>}
    </div>
  </section>;
  return <section className="settings-group update-settings" data-setting-id={sourceOnly ? undefined : 'version'} aria-label={sourceOnly ? '更新源' : '应用更新'}>
    <h4>{sourceOnly ? '更新服务' : '应用更新'}</h4>
    <div className="settings-card">
    {!sourceOnly && <>
    <div className="setting-row">
      <strong>当前版本 v{runningVersion || baseVersion}</strong>
      {!ready && <button type="button" className="secondary-button" disabled={disabled} onClick={() => run('check')}>{checking ? '正在检查…' : '检查更新'}</button>}
    </div>
    {(downloading || available || ready || full || status === 'up_to_date') && <div role="status" className="setting-row">
      {downloading ? <><span>正在下载 {info.progress ?? 0}%</span><progress aria-label="下载进度" value={info.progress ?? 0} max="100" /></>
        : !checking && <>
          {status === 'up_to_date' && <span>已是最新版本</span>}
          {available && <><span>新版本 {version} · {(info.size / 1024 ** 2).toFixed(1)} MB</span>
            <button type="button" className="primary-button" disabled={disabled} onClick={() => run('download', {version})}>下载更新</button></>}
          {ready && <><span>{restoring ? '重启后应用更改' : `更新 ${version} 已就绪`}</span>
            <button type="button" className="primary-button" disabled={busy} onClick={() => run('restart')}>立即重启生效</button></>}
          {full && <><span>版本 {version} 需要安装完整应用</span>
            {updateUrl(fullInstallUrl) && <button type="button" className="primary-button" disabled={disabled} onClick={() => invoke('system:openExternal', {url:fullInstallUrl}).catch(() => setError('无法打开浏览器，请稍后重试。'))}>下载完整安装包 ↗</button>}</>}
        </>}
    </div>}
    {!checking && (available || full) && info.summary && <div>{info.summary}</div>}
    {updateError && <div role="alert" className="error">{updateError}</div>}
    </>}
    {sourceOnly && updateError && <p className="error" role="alert">{updateError}</p>}
    {sourceOnly && ready && <p>重启完成更新后可修改更新源。</p>}
    {sourceOnly && !ready && <details className="settings-disclosure" onToggle={e => { if (!e.currentTarget.open) setDraft(null); }}>
      <summary data-setting-id="update-source">更新源<small>{source ? '自定义' : '默认'}</small></summary>
      <div className="directory-field">
        <Field row label="更新清单地址" hint="留空使用 GitHub Releases。仅接受不含登录凭据的 HTTPS 地址。" type="url"
          placeholder={info.defaultSource} maxLength={2048} value={draft ?? source} disabled={busy} spellCheck={false}
          onChange={e => { setDraft(e.target.value); setError(''); }} />
        <button type="button" className="secondary-button" disabled={busy || !changed || Boolean(invalid)} onClick={() => run('configure', {source:draft.trim()})}>保存</button>
      </div>
      {invalid && <span role="alert" className="error">请填写不含登录凭据的 HTTPS 地址。</span>}
    </details>}
    </div>
  </section>;
}

export default function Settings({ data, refresh, onClose, preferences, savePreferences, initialSection, onOpenProject, onOpenSite, onModelReady, inviteDefaults, saveInviteDefaults }) {
  const initial = resolveSetting(initialSection);
  const [profileOpen, setProfileOpen] = useState(false);
  useEffect(() => { if (initial === profileEntry.label) setProfileOpen(true); }, [initial]);
  const [section, setSection] = useState(initial === profileEntry.label ? resolveSetting() : initial);
  const [status, setStatus] = useState(''), [range, setRange] = useState('today');
  const [query, setQuery] = useState('');
  const matches = searchSettings(query);
  const advanced = matches.filter(item => advancedSections.includes(item));
  const regular = matches.filter(item => item !== profileEntry && !advancedSections.includes(item));
  const target = settingTarget(query);
  const groups = target === 'group-permissions' ? data.projects.filter(project => project.status === 'active') : null;
  function select(label) {
    if (label === profileEntry.label) return setProfileOpen(true);
    setSection(resolveSetting(label));
    setStatus('');
  }
  function search(value, composing = false) {
    setQuery(value);
    const first = value.trim() && searchSettings(value)[0];
    if (first && first !== profileEntry) select(first.label);
    else if (!composing && first && [profileEntry.label, '头像', '称呼', '编辑资料'].includes(value.trim())) setProfileOpen(true);
  }
  const bodyRef = useRef(), offsets = useRef(new Map());
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    body.scrollTop = offsets.current.get(section) ?? 0;
    return () => offsets.current.set(section,body.scrollTop);
  }, [section]);
  useLayoutEffect(() => {
    if (!query && initialSection === '用量统计' && section === '模型与用量' && bodyRef.current)
      return highlightSetting(bodyRef.current, initialSection);
    if (query.trim() && matches.some(item => item.label === section) && bodyRef.current)
      return highlightSetting(bodyRef.current, query);
  }, [section, query]);
  const [usage, setUsage] = useState(data.usage), [usageError, setUsageError] = useState('');
  useEffect(() => {
    if (section !== '模型与用量') return;
    let live = true, pending = false;
    setUsageError('');
    const update = async () => {
      if (pending) return;
      pending = true;
      try { const result = await invoke('usage:summary', { range }); if (live) { setUsage(result); setUsageError(''); } }
      catch (e) { if (live) setUsageError(errorText(e)); }
      finally { pending = false; }
    };
    void update(); const timer = setInterval(update, 3000); return () => { live = false; clearInterval(timer); };
  }, [section, range]);
  const navItem = ({ label, display = label, icon }) => <button type="button" key={label} className={section === label ? 'selected' : ''}
    aria-current={section === label ? 'page' : undefined} onClick={() => select(label)}>
    <Icon name={icon} size={16} /><span>{display}</span>
  </button>;
  return <Modal title="设置" wide onClose={onClose}><div className="settings-layout">
    <nav className="settings-nav" aria-label="设置分组">
      <input type="search" className="settings-search" value={query} aria-label="搜索设置" placeholder="搜索设置" onChange={e => search(e.target.value, e.nativeEvent?.isComposing)}
        onCompositionEnd={e => search(e.currentTarget.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && matches[0]) select(matches[0].label); }} />
      {(!query.trim() || matches.includes(profileEntry)) && <button type="button" className="profile-card"
        aria-label={profileEntry.label} aria-haspopup="dialog" onClick={() => select(profileEntry.label)}>
        <Avatar {...data.userProfile} size={32} />
        <strong>{data.userProfile?.displayName}</strong><Icon name={profileEntry.icon} size={14} /><span>编辑</span>
      </button>}
      {regular.map(navItem)}
      {advanced.length > 0 && <div className="settings-nav-heading">高级</div>}
      {advanced.map(navItem)}
    </nav>
    <section className="settings-body settings-main settings-pane" ref={bodyRef}>{!matches.length ? <p role="status" className="muted">没有匹配的设置，请换个关键词。</p> : <><div className="settings-heading"><h3 data-setting-id={section}>{section}</h3>{!isDesktop && <small className="muted">浏览器预览 · 刷新后重置</small>}</div>
      {section === '模型与用量' && <ModelSettings data={data} refresh={refresh} onReady={onModelReady} />}
      {section === 'MCP 与工具权限' && <McpPanel data={data} refresh={refresh} onOpenGrants={() => search('持续授权')} />}
      {section === '模型与用量' && <section className="settings-group" data-setting-id="usage"><h4>用量统计</h4>{usageError && <p className="error" role="alert">{usageError}</p>}<div className="settings-card usage-card">{usage && <UsagePanel usage={usage} employees={data.employees} range={range} onRangeChange={setRange} />}</div></section>}
      {section === '公司与迁移' && <ProfileSpaces refresh={refresh} />}
      {section === '手机伴侣' && <CompanionPanel/>}
      {section === '运行与操作记录' && <div className="general-settings">
        <OperationsPanel data={data} />
        <PlatformDetails accounts={data.providerAccounts} />
        <HelperModels data={data} />
        {isDesktop && <SearchDiagnostics />}
        {isDesktop && <UpdateSettings recovery />}
      </div>}
      {section === '外部协作' && <div className="general-settings">
        <section className="settings-group"><h4>新建群邀请</h4><div className="settings-card">
          <Field row label="默认角色"><CustomSelect options={accessLevels} value={inviteDefaults?.accessLevel ?? 'coordinate'}
            onChange={accessLevel => saveInviteDefaults({accessLevel})} /></Field>
          <HistoryScopeSelect row value={inviteDefaults?.historyScope ?? 'none'} onChange={historyScope => saveInviteDefaults({historyScope})} />
          </div>
        </section>
        <button type="button" className="text-button" onClick={onOpenSite}>打开团队站点</button>
      </div>}
      {section === '网络与更新源' && <div className="general-settings">
        <section className="settings-group"><h4>网络连接</h4><div className="settings-card">
          <NetworkPanel preferences={preferences} savePreferences={async patch => { await savePreferences(patch); await refresh(); }} />
        </div></section>
        <DeviceDiagnostics data={data} refresh={refresh} />
        {isDesktop && <UpdateSettings sourceOnly />}
      </div>}
      {section === '通用与更新' && <div className="general-settings">
        {groups && <section className="settings-group compact-settings">
          <h4 data-setting-id="group-permissions">群权限</h4><div className="settings-card">
          {!groups.length && <p className="muted">暂无项目群</p>}
          {groups.map(project => {
            const owner = ownsProject(project);
            const link = project.joinedLinkId && data.joinedLinks?.find(row => row.id === project.joinedLinkId);
            const limit = projectPermissionOptions.find(option => option.value === (project.sandboxLimit ?? 'inherit'));
            const action = owner ? '项目设置' : '群详情';
            return <div className="setting-row" key={project.id}>
              <div><strong>{project.name}</strong>
                <p className="muted">{owner ? (limit?.label ?? '权限未知') + (project.allowAutoReview === false ? ' · 禁用智能把关' : '')
                  : project.joinedLinkId ? '外部授权 · ' + grantLabel(link || {}) : '非项目发起人'}</p>
              </div>
              <button type="button" className="text-button" aria-label={project.name + '的' + action} onClick={() => onOpenProject(project.id)}>{action}</button>
            </div>;
          })}</div>
        </section>}
        <section className="settings-group"><h4>外观</h4><div className="settings-card"><div className="setting-row" data-setting-id="theme"><span>主题</span><div className="segments" role="group" aria-label="外观主题">{[['light', '浅色'], ['dark', '暗色'], ['system', '跟随系统']].map(([value, label]) => <button key={value} aria-pressed={preferences.theme === value} onClick={() => savePreferences({ theme: value }).catch(e => setStatus(errorText(e)))}>{label}</button>)}</div></div></div></section><NotificationSettings /><DirectorySettings preferences={preferences} savePreferences={savePreferences} refresh={refresh} />
        {target === 'chat-help' && <p className="settings-help" data-setting-id="chat-help">忙时排队 · 插话用待发消息旁的「立即引导」 · 停止后点「继续发送」恢复队列</p>}
        <div className="settings-card"><details className="settings-disclosure"><summary>快捷键</summary>
          {[['快速搜索','K'],['查找消息','F'],['对话详情','\\'],['切换主导航','1–4'],['设置',',']].map(([name,key]) =>
            <div className="setting-row" key={key}><span>{name}</span><kbd>{modifier}{key}</kbd></div>)}</details></div>
        {isDesktop && <UpdateSettings />}
        <div className="settings-about" data-setting-id={isDesktop ? undefined : 'version'}><span>CrewLink{!isDesktop && ' v' + previewVersion}</span><span>·</span><a href="https://opensource.org/license/mit" target="_blank" rel="noreferrer">MIT ↗</a></div></div>}
      <p role="status" className="status-message">{status}</p>
    </>}</section>
    {profileOpen && <Modal title="个人资料" onClose={() => setProfileOpen(false)}>
      <ProfileSettings data={data} refresh={refresh} />
    </Modal>}
  </div></Modal>;
}
