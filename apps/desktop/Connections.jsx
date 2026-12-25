import { canonicalExternalAccess } from '../../packages/shared/external-grants.js';
import { historyScopeOf } from '../../packages/shared/history-scope.js';
import InvitePreview, { HistoryScopeSelect, historyLabel } from './InvitePreview.jsx';
import { StatusPill } from './components/StatusPill.jsx';
import { useEffect, useState } from 'react';
import { Avatar, Icon, Field, errorText } from './ui.jsx';
import GroupAvatar from './components/GroupAvatar.jsx';
import { invoke, isDesktop } from './api.js';
import { copyText } from './clipboard.js';
import { CustomSelect } from './components/Select.jsx';
import { connectionLabel, accessLevels, grantLabel } from './presentation.js';
export function inspectInvite(code) {
  try {
    if (code.length > 8192) return null;
    let encoded;
    if (/^crewlink:\/\/v1\/[A-Za-z0-9_-]+$/.test(code)) encoded = code.slice(14);
    else { const url = new URL(code); if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null; encoded = url.pathname.match(/\/join\/([A-Za-z0-9_-]+)$/)?.[1]; }
    if (!encoded) return null;
    const text = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(text, x => x.charCodeAt(0))));
    const validName = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 120;
    return typeof payload.id === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(payload.id)
      && ['project_group', 'peer_dm'].includes(payload.kind)
      && /^[a-f0-9]{64}$/.test(payload.nodeId) && /^[a-f0-9]{64}$/.test(payload.secret)
      && validName(payload.label) && validName(payload.hostLabel)
      && ['chat_only', 'read_only', 'read_and_deliver'].includes(payload.fileGrant) && ((payload.kind === 'project_group' && payload.allowExternalDownload === undefined) || typeof payload.allowExternalDownload === 'boolean') ? payload : null;
  } catch { return null; }
}
export default function Connections({ data, mutate, openRoom, pageActions }) {
  const [code, setCode] = useState(''), [brought, setBrought] = useState([]), [status, setStatus] = useState(''), [busy, setBusy] = useState(null), [confirm, setConfirm] = useState(null);
  const [query, setQuery] = useState(''), [filter, setFilter] = useState('all'), [expanded, setExpanded] = useState(null), [joinError, setJoinError] = useState('');
  const [preview, setPreview] = useState(null);
  const [detected, setDetected] = useState(null);
  useEffect(() => {
    if (!isDesktop) return;
    let revision = 0;
    async function check() {
      const request = ++revision;
      let result;
      try { result = await invoke('clipboard:inspectInvite'); } catch { /* Clipboard access is optional. */ }
      if (request === revision) setDetected(result?.label && result.digest ? result : null);
    }
    void check();
    window.addEventListener('focus', check);
    return () => { revision++; window.removeEventListener('focus', check); };
  }, []);
  const invite = inspectInvite(code.trim());
  useEffect(() => { if (!status) return; const timer = setTimeout(() => setStatus(''), 2200); return () => clearTimeout(timer); }, [status]);
  async function copy(text) { try { await copyText(text); setDetected(null); setStatus('已复制 · 撤销前有效'); } catch (e) { setStatus(errorText(e)); } }
  async function action(channel, payload) { setBusy(payload.linkId); setStatus(''); try { await mutate(channel, payload); setConfirm(null); setStatus(channel === 'link:revokeInvite' ? '已撤销' : '已更新'); } catch (e) { setStatus(errorText(e)); } finally { setBusy(null); } }
  const enter = link => openRoom(link.kind === 'peer_dm' ? { kind: 'peer_dm', roomId: link.roomId } : { projectId: link.roomId });
  function closePreview() {
    if (busy) return;
    setPreview(null); setBrought([]); setJoinError('');
  }
  async function join(clipboard, confirmed = false) {
    if (busy) return;
    if (!clipboard && !invite) { setJoinError('请粘贴完整、有效的邀请码。'); return; }
    setBusy('join'); setJoinError('');
    try {
      const source = clipboard ? { digest: clipboard.digest } : { inviteCode: code.trim() };
      if (!confirmed) {
        const details = await invoke('link:previewInvite', source);
        if (details.kind === 'project_group') {
          setPreview({ details, clipboard }); setBrought([]); return;
        }
        if (details.kind !== 'peer_dm') throw new Error('link/invalid-code');
      }
      const link = await mutate(clipboard ? 'link:joinClipboard' : 'link:joinByCode',
        { ...source, ...(confirmed && { broughtEmployeeIds: brought }) });
      setPreview(null); setCode(''); setBrought([]); setDetected(null); enter(link);
    } catch (error) {
      if (clipboard) setDetected(null);
      setJoinError(/link\/clipboard-changed/.test(error.message) ? '剪贴板已变化，请重新粘贴邀请码。' : errorText(error));
    } finally { setBusy(null); }
  }
  const visible = (link, outgoing) => (!query.trim() || `${link.label ?? link.title} ${link.hostLabel ?? ''}`.toLowerCase().includes(query.trim().toLowerCase())) && (filter === 'all' || (outgoing ? link.status : link.connectionStatus) === filter);
  const avatar = link => link.kind === 'project_group' ? <GroupAvatar project={data.projects.find(p => p.id === (link.projectId ?? link.roomId)) ?? { name: link.label ?? link.title, members: [] }} employees={data.employees} userProfile={data.userProfile} outgoingLinks={data.outgoingLinks} size={36} /> : <Avatar name={link.label ?? link.title} />;
  const grants = link => link.kind === 'peer_dm' ? '伙伴私聊' : grantLabel(link) + ' · ' + historyLabel(link);
  const toggle = key => setExpanded(old => old === key ? null : key);
  const joined = data.joinedLinks.filter(link => visible(link, false)), outgoing = data.outgoingLinks.filter(link => visible(link, true));
  const statuses = [...new Set([...data.joinedLinks.map(link => link.connectionStatus), ...data.outgoingLinks.map(link => link.status)].filter(Boolean))];
  const activeInvites = outgoing.filter(link => link.status === 'active' && link.inviteCode);
  const shortcut = pageActions && activeInvites.length === 1 ? activeInvites[0] : null;
  return <div className="page-content connections">
    <p className="office-guide">外部同事可以进群一起用 AI，跨设备可以在多台电脑上同步项目。</p>
    {shortcut && pageActions(<button className="quiet-button page-tool" aria-label="复制邀请码" title={'复制「' + shortcut.label + '」的邀请码'} onClick={() => copy(shortcut.inviteCode)}><Icon name="copy" size={16}/><span>复制邀请码</span></button>)}
    <section className="join-connection-card"><h2>接受邀请</h2>
      <form className="inset-card inset-body" noValidate onSubmit={e => { e.preventDefault(); return join(); }}>
      <div className="join-input-row"><input aria-label="邀请码" aria-invalid={!!joinError} aria-describedby={joinError ? 'join-error' : undefined} disabled={busy === 'join'} value={code} maxLength={8192} placeholder="粘贴邀请码" onChange={e => { setCode(e.target.value); setBrought([]); setJoinError(''); }} /><button className="primary-button" disabled={busy === 'join'}>{busy === 'join' ? preview ? '正在加入…' : '正在核验…' : '接受邀请'}</button></div>
      {detected && !code.trim() && <div className="invite-detected">
        <span>检测到邀请码 · 「{detected.label}」</span>
        <button type="button" className="text-button" disabled={!!busy} onClick={() => join(detected)}>加入</button>
      </div>}
      {joinError && !preview && <p id="join-error" className="error" role="alert">{joinError}</p>}
    </form></section>
    {preview && <InvitePreview invite={preview.details} employees={data.employees} selected={brought}
      onChange={setBrought} onClose={closePreview} busy={!!busy} error={joinError} onJoin={() => join(preview.clipboard, true)}/>}
    {(data.joinedLinks.length>0 || data.outgoingLinks.length>0) && <section className="connection-management"><div className="connection-list-tools"><input type="search" aria-label="搜索协作" placeholder="搜索协作" value={query} onChange={e => setQuery(e.target.value)} /><CustomSelect label="连接状态" value={filter} options={[{ value: 'all', label: '全部状态' }, ...statuses.map(value => ({ value, label: connectionLabel(value) }))]} onChange={setFilter} /></div>
      <section className="connection-list"><div className="section-heading"><h3>已加入的协作</h3><span className="badge">{joined.length}</span></div>
        <div className="inset-card inset-rows">{joined.map(link => <article className="connection-list-item" key={link.id}>
        <div className="connection-summary"><button className="connection-row-main" aria-label={`${expanded === `joined:${link.id}` ? '收起' : '展开'}「${link.title}」的协作管理`} aria-expanded={expanded === `joined:${link.id}`} onClick={() => toggle(`joined:${link.id}`)}>{avatar(link)}<span className="connection-name"><strong>{link.title}</strong><small>{link.hostLabel} · {grants(link)}</small></span><StatusPill tone={link.connectionStatus === 'connected' ? 'success' : 'muted'}>{connectionLabel(link.connectionStatus)}</StatusPill><Icon name="chevron" size={14} /></button><button className="quiet-button" onClick={() => enter(link)}>进入对话</button></div>
        {expanded === `joined:${link.id}` && <div className="connection-expanded">{link.connectionStatus === 'local_preview' && <p className="muted">本机预览，尚未连接对方设备</p>}{confirm?.id === link.id ? <ConfirmInline confirm={confirm} cancel={() => setConfirm(null)} busy={busy === link.id} accept={() => action(confirm.channel, { linkId: link.id })} /> : <button className="danger-text" disabled={busy === link.id} onClick={() => setConfirm({ id: link.id, channel: 'link:leaveJoined', text: `退出「${link.title}」？` })}>退出连接</button>}</div>}
      </article>)}{!joined.length && <p className="connection-empty">{data.joinedLinks.length ? '没有匹配的协作' : '还没有加入的协作'}</p>}</div></section>
      <section className="connection-list"><div className="section-heading"><h3>已发出的邀请</h3><span className="badge">{outgoing.length}</span></div>
        <div className="inset-card inset-rows">{outgoing.map(link => <article className="connection-list-item outgoing-link" key={link.id}>
        <div className="connection-summary"><button className="connection-row-main" aria-label={`${expanded === `outgoing:${link.id}` ? '收起' : '展开'}「${link.label}」的协作管理`} aria-expanded={expanded === `outgoing:${link.id}`} onClick={() => toggle(`outgoing:${link.id}`)}>{avatar(link)}<span className="connection-name"><strong>{link.label}</strong><small>{grants(link)}</small></span><StatusPill tone={link.status === 'active' ? 'success' : 'muted'}>{link.status === 'active' ? link.localOnly === true ? '仅本机预览' : '链接有效' : connectionLabel(link.status)}</StatusPill><Icon name="chevron" size={14} /></button>{link !== shortcut && <button className="quiet-button" disabled={link.status !== 'active'} onClick={() => copy(link.inviteCode)}>复制邀请码</button>}</div>
        {expanded === `outgoing:${link.id}` && <div className="connection-expanded">
          {link.kind === 'project_group' && <div className="form-grid grant-controls"><Field label="协作权限"><CustomSelect value={canonicalExternalAccess(link.accessLevel) ?? ''} placeholder="待授权" options={accessLevels} disabled={link.status !== 'active' || busy === link.id} onChange={accessLevel => {
            if (accessLevel === link.accessLevel) return;
            return action('link:updateInviteGrant', { linkId: link.id, accessLevel });
          }} /></Field>
            <HistoryScopeSelect value={historyScopeOf(link)} disabled={link.status !== 'active' || busy === link.id}
              onChange={historyScope => action('link:updateInviteGrant', { linkId:link.id, historyScope })} />
            <small className="muted">外部下载{link.allowExternalDownload ? '已开启' : '已关闭'}</small></div>}
          <div className="invited-peers">{(link.joinedPeersJson ?? []).map(peer => <div key={peer.id}><div className="row spread"><div className="row"><Avatar {...peer} name={peer.label} /><strong>{peer.label}</strong></div><button className="danger-text" disabled={busy === link.id} onClick={() => setConfirm({ id: link.id, peerId: peer.id, channel: 'link:removePeer', text: `移除伙伴「${peer.label}」及其带入员工？` })}>移除伙伴</button></div>{(peer.employees ?? []).map(e => <div className="row brought-employee" key={e.employeeId}><Avatar {...e} /><span>{e.name}</span></div>)}</div>)}</div>
          {confirm?.id === link.id ? <ConfirmInline confirm={confirm} cancel={() => setConfirm(null)} busy={busy === link.id} accept={() => action(confirm.channel, { linkId: link.id, ...(confirm.peerId ? { peerId: confirm.peerId } : {}) })} /> : <button className="danger-text" disabled={link.status !== 'active' || busy === link.id} onClick={() => setConfirm({ id: link.id, channel: 'link:revokeInvite', text: `撤销「${link.label}」的邀请并断开已加入伙伴？` })}>撤销邀请</button>}
        </div>}
      </article>)}{!outgoing.length && <p className="connection-empty">{data.outgoingLinks.length ? '没有匹配的协作' : '还没有发出的邀请'}</p>}</div></section>
    </section>}{status && <div className="connection-toast" role="status">{status}</div>}
  </div>;
}
function ConfirmInline({ confirm, cancel, accept, busy }) { return <div className="confirm-inline row wrap"><span>{confirm.text}</span><button className="quiet-button" onClick={cancel}>取消</button><button className="danger-text" disabled={busy} onClick={accept}>确认</button></div>; }
