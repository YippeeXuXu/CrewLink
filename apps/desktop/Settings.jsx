import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke, isDesktop, subscribe } from './api.js';
import { version as previewVersion } from '../../package.json';
import { safeExternalUrl } from '../../packages/shared/external-url.js';
import { Icon, Modal, Field, Avatar, errorText } from './ui.jsx';
import ExchangePanel from './ExchangePanel.jsx';
import { CompanionPanel } from './CompanionPanel.jsx';
import ProfileSpaces from './ProfileSpaces.jsx';
import SchedulesPanel from './SchedulesPanel.jsx';
import KnowledgePanel from './KnowledgePanel.jsx';
import MeetingSettings from './MeetingSettings.jsx';
import { HelperModels, OperationsPanel } from './OperationsPanel.jsx';
import { IntegrationsPanel, UsagePanel, NetworkPanel } from './SettingsPanels.jsx';
import ModelSettings from './ModelSettings.jsx';
import SkillsPanel from './SkillsPanel.jsx';
import McpPanel from './McpPanel.jsx';
import { AvatarPicker } from './components/PixelAvatar.jsx';
import { accessLevels, ownsProject, projectPermissionOptions } from './presentation.js';
import { settingsSections, searchSettings, settingTarget, highlightSetting } from './settings-search.js';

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
  return <article className="profile-settings" aria-label="个人资料" data-profile><div className="profile-row" data-setting-id="profile"><button type="button" className="profile-avatar-edit" aria-label="更换我的头像" aria-expanded={avatarOpen} aria-controls="profile-avatar-options" disabled={avatarBusy} onClick={() => setAvatarOpen(!avatarOpen)}><Avatar {...profile} size={56} /><AvatarEditBadge /></button><div className="profile-name-field"><Field label="称呼" value={profile.displayName} required maxLength={120} onChange={e => change({ displayName: e.target.value })} onBlur={() => save()} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur(); } }} /><p role="status" className="status-message profile-save-status" data-saved={status === '✓ 已保存'}>{status}</p></div></div>{avatarOpen && <div id="profile-avatar-options" className="account-config"><AvatarPicker showPreview={false} value={profile} onChange={patch => save(patch)} onBusyChange={setAvatarBusy} /></div>}</article>;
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
  return <section className="settings-group directory-settings"><h4>项目</h4><div className="settings-group-body"><div className="setting-row"><span>默认工作目录</span><div className="directory-controls"><span className="directory-value" title={path || '应用默认目录'}>{displayPath || '应用默认目录'}</span><button type="button" className="secondary-button" disabled={picking} onClick={choose}>更改…</button>{path && <button className="secondary-button" disabled={picking} onClick={async () => { setPicking(true); try { await savePreferences({ defaultWorkDir: '' }); await refresh(); setStatus('✓ 已保存'); } catch (error) { setStatus(errorText(error)); } finally { setPicking(false); } }}>恢复默认</button>}</div></div></div><p role="status" className="status-message">{status}</p></section>;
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
    <label className="setting-row settings-group-body"><span>后台消息提醒</span>
      <input id="operation-notifications" type="checkbox" role="switch" checked={Boolean(enabled)} disabled={busy || enabled === null} onChange={e => change(e.target.checked)} />
    </label>
    {error && <p role="alert" className="error">{error}</p>}
  </section>;
}

const updateUrl = value => safeExternalUrl(value).startsWith('https://') && !value.includes('#');

export function UpdateSettings() {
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
  if (!info) return <section className="settings-group" data-setting-id="version">
    <h4>应用更新</h4>
    {error ? <div className="row wrap"><span role="alert" className="error">{error}</span>
      <button type="button" className="secondary-button" onClick={() => run('status')}>重试</button></div> : <span role="status">正在读取版本…</span>}
  </section>;
  const { baseVersion, runningVersion, version, status, source, fullInstallUrl } = info;
  const active = runningVersion !== baseVersion, ready = status === 'ready';
  const available = status === 'available', full = status === 'requires_full_install';
  const changed = draft !== null && draft.trim() !== source;
  const invalid = changed && draft.trim() && !updateUrl(draft.trim());
  const disabled = busy || changed;
  return <section className="settings-group update-settings" data-setting-id="version" aria-label="应用更新">
    <h4>应用更新</h4>
    <div className="row spread wrap">
      <strong>{active ? `已生效增量版 ${runningVersion} · 底座 ${baseVersion}` : `当前运行底座版 ${baseVersion}`}</strong>
      {!ready && <button type="button" className="secondary-button" disabled={disabled} onClick={() => run('check')}>{checking ? '正在检查…' : '检查更新'}</button>}
    </div>
    {info.rollbackReason && <div role="status">{info.rollbackReason}</div>}
    <div role="status" className="row spread wrap">
      {downloading ? <><span>正在下载 {info.progress ?? 0}%</span><progress aria-label="下载进度" value={info.progress ?? 0} max="100" /></>
        : !checking && <>
          {status === 'up_to_date' && <span>已是最新版本</span>}
          {available && <><span>新版本 {version} · {(info.size / 1024 ** 2).toFixed(1)} MB</span>
            <button type="button" className="primary-button" disabled={disabled} onClick={() => run('download', {version})}>下载更新</button></>}
          {ready && <><span>{version === baseVersion ? `待回退到内置版本 ${baseVersion}` : `更新 ${version} 已就绪`}</span>
            <button type="button" className="primary-button" disabled={busy} onClick={() => run('restart')}>立即重启生效</button></>}
          {full && <><span>版本 {version} 需要安装完整应用</span>
            {updateUrl(fullInstallUrl) && <button type="button" className="primary-button" disabled={disabled} onClick={() => invoke('system:openExternal', {url:fullInstallUrl}).catch(() => setError('无法打开浏览器，请稍后重试。'))}>下载完整安装包 ↗</button>}</>}
        </>}
    </div>
    {!checking && (available || full) && info.summary && <div>{info.summary}</div>}
    {(error || info.error) && <div role="alert" className="error">{error || info.error}</div>}
    {active && !(ready && version === baseVersion) && <button type="button" className="secondary-button" disabled={busy} onClick={() => run('rollback')}>回退到内置版本</button>}
    {!ready && <details className="settings-disclosure" onToggle={e => { if (!e.currentTarget.open) setDraft(null); }}>
      <summary data-setting-id="update-source">更新源<small>{source ? '自定义' : '默认'}</small></summary>
      <div className="directory-field">
        <Field label="更新清单地址" hint="留空使用 GitHub Releases。仅接受不含登录凭据的 HTTPS 地址。" type="url"
          placeholder={info.defaultSource} maxLength={2048} value={draft ?? source} disabled={busy} spellCheck={false}
          onChange={e => { setDraft(e.target.value); setError(''); }} />
        <button type="button" className="secondary-button" disabled={busy || !changed || Boolean(invalid)} onClick={() => run('configure', {source:draft.trim()})}>保存</button>
      </div>
      {invalid && <span role="alert" className="error">请填写不含登录凭据的 HTTPS 地址。</span>}
    </details>}
  </section>;
}

export default function Settings({ data, refresh, onClose, preferences, savePreferences, initialSection, onOpenSource, onOpenProject }) {
  const [profileRequest, setProfileRequest] = useState(initialSection === 'profile' ? 1 : 0);
  const [section, setSection] = useState(initialSection === 'profile' ? '个人资料' : settingsSections.find(item => item.label === initialSection)?.label ?? '模型与引擎'), [status, setStatus] = useState(''), [range, setRange] = useState('today');
  const [query, setQuery] = useState('');
  const matches = searchSettings(query);
  const target = settingTarget(query);
  const groups = target === 'group-permissions' ? data.projects.filter(project => project.status === 'active') : null;
  function select(label) {
    setSection(label); setStatus(''); setProfileRequest(0);
  }
  function search(value) {
    setQuery(value);
    const first = value.trim() && searchSettings(value)[0];
    if (first) select(first.label);
  }
  const bodyRef = useRef(), offsets = useRef(new Map());
  useLayoutEffect(() => { if (section === '个人资料' && profileRequest) bodyRef.current?.querySelector('[data-profile] input')?.focus({ preventScroll: true }); }, [section, profileRequest]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    body.scrollTop = offsets.current.get(section) ?? 0;
    return () => offsets.current.set(section,body.scrollTop);
  }, [section]);
  useLayoutEffect(() => {
    if (query.trim() && matches.some(item => item.label === section) && bodyRef.current)
      return highlightSetting(bodyRef.current, query);
  }, [section, query]);
  const [usage, setUsage] = useState(data.usage), [usageError, setUsageError] = useState('');
  useEffect(() => {
    if (section !== '用量统计') return;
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
      <input type="search" className="settings-search" value={query} aria-label="搜索设置" placeholder="搜索设置" onChange={e => search(e.target.value)} />

      {matches.some(item => item.label === '个人资料') && <button type="button" aria-current={section === '个人资料' ? 'page' : undefined} className="settings-profile-card" aria-label="编辑我的资料" onClick={() => { setSection('个人资料'); setProfileRequest(value => value + 1); }}>
        <span className="profile-avatar-edit"><Avatar {...data.userProfile} size={40} /><AvatarEditBadge /></span>
        <span className="settings-profile-copy"><strong>{data.userProfile.displayName || '我'}</strong><small>编辑资料</small></span>
      </button>}
      {matches.filter(item => !item.advanced && item.label !== '个人资料').map(navItem)}
      {matches.some(item => item.advanced) && <h4 className="settings-nav-heading">高级</h4>}
      {matches.filter(item => item.advanced).map(navItem)}
    </nav>
    <section className="settings-body settings-main settings-pane" ref={bodyRef}>{!matches.length ? <p role="status" className="muted">没有匹配的设置，请换个关键词。</p> : <><div className="settings-heading"><h3 data-setting-id={section}>{settingsSections.find(item => item.label === section)?.display ?? section}</h3>{!isDesktop && <small className="muted">浏览器预览 · 刷新后重置</small>}</div>
      {section === '模型与引擎' && <div className="general-settings"><ModelSettings data={data} refresh={refresh} /><HelperModels data={data} /></div>}
      {section === '定时任务' && <SchedulesPanel data={data} onOpenSource={onOpenSource} />}
      {section === '技能' && <SkillsPanel data={data} refresh={refresh} />}
      {section === '会议与语音' && <MeetingSettings preferences={preferences} savePreferences={savePreferences} />}
      {section === '记忆知识库' && <KnowledgePanel data={data} onOpenSource={onOpenSource} />}
      {section === 'MCP 与工具权限' && <McpPanel data={data} refresh={refresh} onOpenGrants={() => search('持续授权')} />}
      {section === '外部 IM 链接' && <IntegrationsPanel />}
      {section === '用量统计' && <>{usageError && <p className="error" role="alert">{usageError}</p>}<div>{usage && <UsagePanel usage={usage} employees={data.employees} range={range} onRangeChange={setRange} />}</div></>}
      {section === '个人资料' && <ProfileSettings data={data} refresh={refresh} />}
      {section === '公司与迁移' && <ProfileSpaces refresh={refresh} />}
      {section === '手机伴侣' && <CompanionPanel/>}
      {section === '模板分享' && <ExchangePanel data={data} refresh={refresh}/>}
      {section === '运行与审计' && <OperationsPanel data={data} />}
      {section === '通用与关于' && <div className="general-settings">
        {groups && <section className="settings-group compact-settings">
          <h4 data-setting-id="group-permissions">群权限</h4>
          {!groups.length && <p className="muted">暂无项目群</p>}
          {groups.map(project => {
            const owner = ownsProject(project);
            const link = project.joinedLinkId && data.joinedLinks?.find(row => row.id === project.joinedLinkId);
            const limit = projectPermissionOptions.find(option => option.value === (project.sandboxLimit ?? 'inherit'));
            const grant = accessLevels.find(option => option.value === link?.accessLevel);
            const action = owner ? '项目设置' : '群详情';
            return <div className="setting-row" key={project.id}>
              <div><strong>{project.name}</strong>
                <p className="muted">{owner ? '本方员工权限上限 · ' + (limit?.label ?? '未知') + (project.allowAutoReview === false ? ' · 禁用自动代审' : '')
                  : project.joinedLinkId ? '外部授权 · ' + (grant?.label ?? '未获取') : '非项目发起人'}</p>
              </div>
              <button type="button" className="text-button" aria-label={project.name + '的' + action} onClick={() => onOpenProject(project.id)}>{action}</button>
            </div>;
          })}
        </section>}
        <section className="settings-group"><h4>外观</h4><div className="settings-group-body"><div className="setting-row" data-setting-id="theme"><span>主题</span><div className="segments" role="group" aria-label="外观主题">{[['light', '浅色'], ['dark', '暗色'], ['system', '跟随系统']].map(([value, label]) => <button key={value} aria-pressed={preferences.theme === value} onClick={() => savePreferences({ theme: value }).catch(e => setStatus(errorText(e)))}>{label}</button>)}</div></div></div></section><NotificationSettings /><DirectorySettings preferences={preferences} savePreferences={savePreferences} refresh={refresh} />
        {target === 'chat-help' && <p className="settings-help" data-setting-id="chat-help">忙时排队 · 插话用待发消息旁的「立即引导」 · 停止后点「继续发送」恢复队列</p>}
        <section className="settings-group"><h4>网络</h4><NetworkPanel preferences={preferences} savePreferences={async patch => { await savePreferences(patch); await refresh(); }} /></section>
        {isDesktop && <UpdateSettings />}
        <div className="settings-about" data-setting-id={isDesktop ? undefined : 'version'}><span>CrewLink{!isDesktop && ' v' + previewVersion}</span><span>·</span><a href="https://www.apache.org/licenses/LICENSE-2.0" target="_blank" rel="noreferrer">Apache-2.0 ↗</a></div></div>}
      <p role="status" className="status-message">{status}</p>
    </>}</section></div></Modal>;
}
