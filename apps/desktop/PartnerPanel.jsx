import { historyScopeOf } from '../../packages/shared/history-scope.js';
import InvitePreview, { HistoryScopeSelect, historyLabel } from './InvitePreview.jsx';
import { accessLevels as accessOptions } from './presentation.js';
import { canonicalExternalAccess, DEFAULT_EXTERNAL_ACCESS } from '../../packages/shared/external-grants.js';
import { useEffect, useRef, useState } from 'react';
import { invoke, isDesktop } from './api.js';
import { copyText } from './clipboard.js';
import { Field, Icon } from './ui.jsx';
import { CustomSelect } from './components/Select.jsx';

const call = (action, input = {}) => invoke('partner:' + action, input);
const messages = {
  relay:'请在网络设置中填写支持 HTTPS 的盲中继地址，或留空使用默认中继。',
  paused:'跨设备同步已暂停。', duplicate:'这是本机发出的邀请，或此邀请已使用。请核对邀请码。',
  invalid:'请输入完整的跨设备邀请码。', expiry:'请重新选择邀请有效期。',
  denied:'项目或成员权限已变更，请重新选择。', timeout:'连接超时，请确认对方已开启跨设备同步。',
  'employee-invocation-denied':'当前权限不能安排对方员工，请联系项目发起人调整权限。',
  'sender-unavailable':'发起安排的员工已停用、离开项目或失去发言权限。',
  'room-access-denied':'目标员工已不在该项目，请同步后重新选择。', 'employee/unavailable':'目标员工已停用或离开项目。',
  'acknowledgement-missing':'尚未收到对方确认，请先核对这次安排的执行情况。', 'dispatch-failed':'对方未能启动这次安排，请稍后重试。'
};
const readable = error => {
  const code = String(error?.message ?? error).match(/(?:partner|employee|auth)\/[a-z-]+/)?.[0];
  return messages[code] ?? messages[code?.split('/').at(-1)]
    ?? '连接未完成，请检查双方网络、项目权限和邀请码是否仍有效。';
};
const options = pairs => pairs.map(([value, label]) => ({ value, label }));
const accessLabel = level => accessOptions.find(o => o.value === canonicalExternalAccess(level))?.label ?? '待授权';
const durationOptions = options([[1,'1 小时'],[24,'1 天'],[168,'7 天'],[720,'30 天']]);
const status = link => !link.online ? '离线' : ({ direct:'直连', relay:'中继' }[link.path] ?? '已连接');
function invitedNode(code) {
  try {
    if (!code.startsWith('crewlink://partner/')) return '';
    const b64 = code.split('/').at(-1).replace(/-/g,'+').replace(/_/g,'/');
    const { nodeId } = JSON.parse(atob(b64));
    return typeof nodeId === 'string' && /^[a-f0-9]{64}$/.test(nodeId) ? nodeId : '';
  } catch { return ''; }
}

export function DeviceDiagnostics({data, refresh}) {
  const [state, setState] = useState(null), [notice, tell] = useState('');
  const [confirm, ask] = useState(false), [busy, lock] = useState(false);
  const [code, setCode] = useState('');
  useEffect(() => {
    let live = true;
    if (isDesktop) call('state').then(value => { if (live) setState(value); }, e => { if (live) tell(readable(e)); });
    return () => { live = false; };
  }, []);
  async function rotate() {
    if (busy || !confirm) return;
    lock(true); ask(false);
    try {
      await call('rotate', {nodeId:state.nodeId});
      setState(null);
      await refresh();
      setState(await call('state'));
      tell('我的名片已更换，请重新交换邀请码。');
    } catch (e) { tell(readable(e)); }
    finally { lock(false); }
  }
  const device = (name, id) => id && <div className="setting-row">
    <span>{name}<small className="break">{id}</small></span>
    <button type="button" className="secondary-button" onClick={() => copyText(id).then(() => tell('已复制'), () => tell('未能复制，请手动选择编号。'))}>复制</button>
  </div>;
  return <section className="settings-group" data-setting-id="device">
    <h4>设备排查</h4>
    <div className="settings-card">
      <div className="setting-row"><small>连接遇到问题时，可与伙伴核对设备编号，确认连的是哪台设备。</small></div>
      {device('本机名片编号', data.nodeIdentity?.nodeId)}
      {device('跨设备节点 ID', state?.nodeId)}
      {state?.links?.map(link => <div key={link.id}>{device(link.label + ' · 已核验设备指纹', link.nodeId)}</div>)}
      <details className="settings-disclosure"><summary>核对邀请设备</summary>
        <Field row label="跨设备邀请码" value={code} maxLength={8192} autoComplete="off" onChange={e=>setCode(e.target.value)} />
        {code.trim() && (device('发起人设备指纹', invitedNode(code.trim())) || <small>请检查邀请码是否完整。</small>)}
      </details>
      {state?.nodeId && <div className="setting-row">
        {confirm ? <><span role="alert">更换后，所有跨设备协作和邀请都将失效。继续更换？</span>
          <div className="row"><button className="secondary-button" onClick={()=>ask(false)}>取消</button>
            <button className="danger-text" disabled={busy} onClick={rotate}>确认更换</button></div></>
          : <button className="danger-text" disabled={busy} onClick={()=>ask(true)}>更换我的名片</button>}
      </div>}
      {notice && <div className="setting-row" role="status">{notice}</div>}
    </div>
  </section>;
}

function PartnerDispatch({ link, busy, onSubmit }) {
  const employees = link.assignable ?? [], ids = employees.map(item => item.id);
  const assigners = link.assigners ?? [], assignerKey = assigners.map(item => item.id + '\u0000' + item.name).join('\u0001');
  const signature = employees.map(item => item.id + '\u0000' + item.name).join('\u0001');
  const [selected, setSelected] = useState(() => ids), [text, setText] = useState(''), [sender, setSender] = useState('');
  const previous = useRef(ids);
  useEffect(() => {
    const before = previous.current, hadAll = before.length > 0 && before.every(id => selected.includes(id));
    setSelected(current => hadAll ? ids : current.filter(id => ids.includes(id)));
    previous.current = ids;
  }, [signature]);
  useEffect(() => { if (sender && !assigners.some(item => item.id === sender)) setSender(''); }, [assignerKey, sender]);
  if (!employees.length) return <p className="muted">对方暂无可安排的在职员工。</p>;
  async function submit() {
    if (busy || !text.trim() || !selected.length) return;
    if (await onSubmit({ id:link.id, text:text.trim(), employeeIds:selected, ...(sender && { employeeId:sender }) })) setText('');
  }
  return <details><summary>安排对方员工</summary>
    <div className="partner-choices">
      {assigners.length > 0 && <Field label="发起安排身份"><CustomSelect value={sender}
        options={[{ value:'', label:'我本人' }, ...assigners.map(item => ({ value:item.id, label:item.name }))]}
        onChange={setSender} /></Field>}
      <div className="row wrap"><span>选择员工</span>
        {employees.map(item => <label className="row" key={item.id}><input type="checkbox"
          checked={selected.includes(item.id)} onChange={event => setSelected(old => event.target.checked
            ? [...old, item.id] : old.filter(id => id !== item.id))} />{item.name}</label>)}
      </div>
      <Field label="任务内容"><textarea rows="3" value={text}
        onChange={event => setText(event.target.value)} placeholder="说明要做什么、交付物和期限" /></Field>
      <div className="row wrap"><small className="muted">{selected.length ? `已选 ${selected.length}/${employees.length} 位员工` : '请至少选择一位员工'}</small>
        <button type="button" className="primary-button" disabled={busy || !text.trim() || !selected.length} onClick={submit}>发送安排</button></div>
    </div>
  </details>;
}

function PartnerAssignmentStatus({ link }) {
  const pending = (link.assignments ?? []).filter(item => item.status === 'pending');
  const rejected = (link.assignments ?? []).filter(item => item.status === 'rejected');
  if (!pending.length && !rejected.length) return null;
  return <div className="partner-choices">
    {pending.map(item => <p key={`pending:${item.seq}`} role="status">安排等待对方确认。{item.preview && `「${item.preview}」`}</p>)}
    {rejected.map(item => <p key={`rejected:${item.seq}`} role="alert">{item.code !== 'partner/acknowledgement-missing' && '安排未执行。'}{readable(item.code)}{
      item.preview ? `「${item.preview}」` : ''}</p>)}
  </div>;
}

export default function PartnerPanel({ pageActions = actions => actions, data, refresh, openRoom, inviteDefaults }) {
  const [state, update] = useState({ links:[], invites:[], running:false });
  const [mode, change] = useState('invite'), [selected, choose] = useState('');
  const [employees, share] = useState([]), [historyScope, setHistoryScope] = useState(inviteDefaults?.historyScope ?? 'none');
  const [preview, setPreview] = useState(null);
  const [hours, duration] = useState(24), [maxUses, uses] = useState(1), [access, grant] = useState(inviteDefaults?.accessLevel ?? DEFAULT_EXTERNAL_ACCESS);
  const [code, setCode] = useState(''), [issued, setIssued] = useState(null);
  const [busy, lock] = useState(false), [notice, tell] = useState(''), [confirm, ask] = useState(null);
  const [copied, setCopied] = useState(null);
  useEffect(() => { setIssued(null); }, [state.nodeId]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2200);
    return () => clearTimeout(timer);
  }, [copied]);
  const revision = useRef(0), members = useRef('');
  const projects = data.projects.filter(p => p.status === 'active' && !p.joinedLinkId);
  const project = projects.find(p => p.id === selected);
  const staff = data.employees.filter(e => e.status === 'active' && project?.members.some(m => m.principalId === 'local:' + e.id));
  const title = id => projects.find(p => p.id === id)?.name ?? '已归档项目';
  const host = invitedNode(code.trim());
  const inviting = mode === 'invite';
  async function load() {
    const seq = ++revision.current;
    const result = await call('state');
    if (seq !== revision.current) return;
    update(result);
    const next = result.links.map(l => l.id).sort().join('|');
    if (next !== members.current) { members.current = next; await refresh(); }
  }
  useEffect(() => {
    if (!isDesktop) return;
    const poll = () => { void load().catch(e => tell(readable(e))); };
    poll();
    const interval = setInterval(poll, 3000);
    return () => { ++revision.current; clearInterval(interval); };
  }, []);
  async function run(action, input, feedback) {
    lock(true); tell(''); ask(null);
    try {
      const result = await call(action, input);
      if (action === 'invite') setIssued({ ...result, expiresAt: input.expiresAt });
      if (action === 'join') { setCode(''); share([]); setPreview(null); }
      if (action === 'revoke' && input.id === issued?.id) setIssued(null);
      if (['assign','updateAccess','setEmployees'].includes(action)) await refresh();
      await load();
      tell(feedback);
      return result;
    } catch (error) { tell(readable(error)); }
    finally { lock(false); }
    return null;
  }
  const request = (action, input, question, feedback) => ask({ action, input, question, feedback });
  async function submit() {
    const input = { projectId:project.id, employeeIds:staff.map(e => e.id), allowEmployees:true };
    if (inviting) void run('invite', { ...input, expiresAt:Date.now() + hours * 3600000, maxUses, access, historyScope }, '邀请码只在本次显示，请复制后发给伙伴。');
    else {
      const details = await run('preview', { code:code.trim() }, '');
      if (details) { share([]); setPreview({ details, projectId:project.id, code:code.trim() }); }
    }
  }
  if (!isDesktop) return <div className="page-content muted">请在桌面端使用跨设备协作。</div>;
  return <div className="page-content partner-panel"><div className="stack">
    <div className="row wrap spread"><div className="row"><span className={'status-pill' + (state.running ? ' online' : '')}><i/>{state.running ? '同步已开启' : '同步已暂停'}</span>
      <span className="muted">{state.links.filter(l => l.online).length} 台设备在线</span></div>
      {pageActions(<button className="secondary-button" disabled={busy} onClick={() => run(state.running ? 'pause' : 'resume', {}, state.running ? '已暂停全部跨设备协作。' : '已开启跨设备同步。')}>{state.running ? '暂停同步' : '开启同步'}</button>)}
    </div>
    <section className="stack">
      <div className="row spread wrap"><h3>跨设备项目群</h3><div className="segments">
        {options([['invite','邀请外部同事'],['join','接受邀请']]).map(o => <button key={o.value} disabled={busy} aria-pressed={mode === o.value}
          onClick={() => { change(o.value); grant(inviteDefaults?.accessLevel ?? DEFAULT_EXTERNAL_ACCESS); choose(''); share([]); setHistoryScope(inviteDefaults?.historyScope ?? 'none'); tell(''); }}>{o.label}</button>)}
      </div></div>
      <div className="inset-card inset-body stack">
        {projects.length ? <>
          <div className="partner-fields">
            <Field label="本机项目群" hint="生成或接受邀请时会开启跨设备同步。双方在线时同步群消息和获准的附件。直连受限时可用加密中继。"><CustomSelect disabled={busy} value={selected} onChange={v => { choose(v); grant(inviteDefaults?.accessLevel ?? DEFAULT_EXTERNAL_ACCESS); share([]); setHistoryScope(inviteDefaults?.historyScope ?? 'none'); }} placeholder="选择要连接的项目群" options={projects.map(p => ({ value:p.id, label:p.name }))}/></Field>
            {inviting ? <>
              <Field label="伙伴权限" hint="协同成员可发言、上传文件并安排群内 AI 员工。"><CustomSelect value={access} options={accessOptions} onChange={grant}/></Field>
              <Field label="邀请有效期"><CustomSelect value={hours} options={durationOptions} onChange={duration}/></Field>
              <Field label="最多加入设备" hint="同一项目群内的伙伴可以互相看到公开发言。" type="number" min={1} step={1} value={maxUses} onChange={e=>uses(Number(e.target.value))}/>
            </> : <Field label="跨设备邀请码" disabled={busy} value={code} maxLength={8192} autoComplete="off" spellCheck={false} onChange={e => setCode(e.target.value)} placeholder="粘贴伙伴发来的邀请码"/>}
          </div>
          {!inviting && code.trim() && <p className="break">{host ? '请确认邀请码来自你认识的发起人。' : '邀请码不完整，请检查是否来自跨设备邀请。'}</p>}
          {inviting && project && <div className="partner-choices">
            <HistoryScopeSelect value={historyScope} onChange={setHistoryScope} disabled={busy} />
          </div>}
          <div className="row wrap">
            <button className="primary-button" disabled={busy || !project || (inviting && (!Number.isSafeInteger(maxUses) || maxUses<1)) || (!inviting && !host)} onClick={submit}>{busy ? '正在处理…' : inviting ? '生成邀请码' : '核验邀请'}</button></div>
        </> : <p>请先新建一个项目群，再邀请或加入伙伴。</p>}
        {preview && <InvitePreview invite={preview.details} employees={staff} selected={employees} onChange={share}
          busy={busy} error={notice} onClose={() => { if (!busy) { setPreview(null); share([]); tell(''); } }}
          onJoin={() => run('join', { code:preview.code, projectId:preview.projectId, employeeIds:employees, allowEmployees:true }, '已核验对方身份。')} />}
        {issued && <div className="row partner-code"><input readOnly aria-label="本次邀请码" value={issued.code} onFocus={e => e.target.select()}/>
          <button className="secondary-button" onClick={() => copyText(issued.code).then(() => {
            const remaining = Math.ceil((issued.expiresAt - Date.now()) / 3600000);
            setCopied({ id: issued.id, text: remaining > 0 ? `已复制 · ${remaining} 小时内有效` : '已复制 · 已过期' });
          }, () => tell('请选择邀请码后手动复制。'))}><Icon name="copy" size={16}/>{copied?.id === issued.id ? copied.text : '复制'}</button>
          <button className="quiet-button" onClick={() => setIssued(null)}>隐藏</button></div>}
        {!preview && notice && <div role="status">{notice}</div>}
      </div>
    </section>
    {state.links.length > 0 && <section><h3>已连接的设备</h3>
      <div className="inset-card inset-rows">{state.links.map(link => <article className="partner-record" key={link.id}>
        <div className="row spread wrap"><strong>{link.label} · {title(link.projectId)}</strong><span className={'status-pill' + (link.online ? ' online' : '')}>{status(link)}</span></div>
        {link.omitted?.length>0 && <details><summary>有 {link.omitted.length} 条消息未同步到这台设备</summary>
          {link.omitted.map(({seq,reason})=><p key={seq}>第 {seq} 条 · {reason==='attachment'?'含附件，整条消息保留在本机':'消息超过单次接收内存预算，请拆分发送'}</p>)}
        </details>}
        <p>{link.host ? '伙伴权限 · ' + accessLabel(link.access) : '我的权限 · ' + accessLabel(link.access)} · {historyLabel(link)}{link.canAssign ? (link.host ? ' · 可安排我方员工' : ' · 可安排对方员工') : ''}{link.employees.length ? ' · 对方员工 ' + link.employees.join('、') : ''}{link.lastSync ? ' · 最近同步 ' + new Date(link.lastSync).toLocaleString() : ''}</p>
        {link.host && <div className="row wrap"><CustomSelect compact label={`${link.label}的伙伴权限`}
          value={canonicalExternalAccess(link.access) ?? ''} placeholder="待授权"
          options={accessOptions} disabled={busy} onChange={next => {
            if (next === link.access) return;
            void run('updateAccess', { linkId:link.id, access:next }, '已同步更新伙伴权限。');
          }} /></div>}
        {!link.host && <details><summary>带入本方员工 · {link.employeeIds?.length ?? 0} 位</summary>
          <div className="row wrap">{data.employees.filter(e => e.status === 'active' && projects.find(p => p.id === link.projectId)
            ?.members.some(m => m.principalId === 'local:' + e.id)).map(e => {
            const ids = link.employeeIds ?? [];
            return <label className="row" key={e.id}><input type="checkbox" disabled={busy || !link.online} checked={ids.includes(e.id)}
              onChange={event => run('setEmployees', { id:link.id, employeeIds:event.target.checked ? [...ids,e.id] : ids.filter(id => id !== e.id) }, '已更新本方员工。')} />{e.name}</label>;
          })}</div></details>}
        {!link.host && link.canAssign && <PartnerDispatch key={link.id} link={link} busy={busy}
          onSubmit={async input => {
            const result = await run('assign', input, '');
            if (!result) return false;
            if (result.assigned?.ok) tell('已安排对方员工。');
            return true;
          }} />}
        <PartnerAssignmentStatus link={link} />
        <div className="row wrap">
          {projects.some(p => p.id === link.projectId) && <button className="quiet-button" onClick={() => openRoom({ projectId:link.projectId })}>进入项目群</button>}
          {!link.host && <button className="quiet-button" disabled={busy || !state.running} onClick={() => run('sync',{ id:link.id },'已完成本轮同步。')}>立即同步</button>}
          <button className="danger-text" disabled={busy} onClick={() => request('remove',{ id:link.id },'断开与「' + link.label + '」的连接，并移除对方及其员工？','已在本机移除连接。')}>{link.host ? '移除伙伴' : '退出连接'}</button>
        </div>
      </article>)}</div>
    </section>}
    {state.invites.length > 0 && <section><h3>我发出的邀请</h3>
      <div className="inset-card inset-rows">{state.invites.map(invite => <article key={invite.id} className="partner-record">
        <div className="row spread wrap"><div><strong>{title(invite.projectId)}</strong><p>{accessLabel(invite.access)} · {historyLabel(invite)} · 已加入 {invite.uses}/{invite.maxUses} 台 · {invite.expiresAt <= Date.now() ? '已过期' : new Date(invite.expiresAt).toLocaleString() + ' 到期'}</p></div>
          <button className="danger-text" disabled={busy} onClick={() => request('revoke',{ id:invite.id },'撤销邀请，并断开通过它加入的所有伙伴？','已撤销邀请。')}>撤销邀请</button></div>
        <HistoryScopeSelect value={historyScopeOf(invite)} disabled={busy}
          onChange={historyScope => run('updateAccess', { inviteId:invite.id, historyScope }, '已更新历史消息范围。')} />
        <div className="row wrap"><CustomSelect compact label={`邀请的伙伴权限`}
          value={canonicalExternalAccess(invite.access) ?? ''} placeholder="待授权"
          options={accessOptions} disabled={busy} onChange={next => {
            if (next === invite.access) return;
            void run('updateAccess', { inviteId:invite.id, access:next }, '已更新邀请及当前设备的伙伴权限。');
          }} /></div>
      </article>)}</div>
    </section>}
    {confirm && <div className="inset-card inset-body partner-confirm row wrap" role="alert"><strong>{confirm.question}</strong><button className="secondary-button" onClick={() => ask(null)}>取消</button><button className="danger-text" disabled={busy} onClick={() => run(confirm.action,confirm.input,confirm.feedback)}>确认</button></div>}
  </div></div>;
}
