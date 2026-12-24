import { historyScopeOf } from '../../packages/shared/history-scope.js';
import InvitePreview, { HistoryScopeSelect, historyLabel } from './InvitePreview.jsx';
import { accessLevels as accessOptions } from './presentation.js';
import { canPost } from '../../packages/shared/external-grants.js';
import { useEffect, useRef, useState } from 'react';
import { invoke, isDesktop } from './api.js';
import { copyText } from './clipboard.js';
import { Field, Icon } from './ui.jsx';
import { CustomSelect } from './components/Select.jsx';

const call = (action, input = {}) => invoke('partner:' + action, input);
const messages = {
  relay:'请在网络设置中填写支持 HTTPS 的盲中继地址，或留空使用默认中继。',
  paused:'跨设备同步已暂停。', duplicate:'这是本机发出的邀请，或此邀请已使用。请核对联结码。',
  invalid:'请输入完整的跨设备联结码。', expiry:'请重新选择邀请有效期。',
  denied:'项目或成员权限已变更，请重新选择。', timeout:'连接超时，请确认对方已开启跨设备同步。',
  'employee-invocation-denied':'当前权限不能安排对方员工，请联系项目发起人调整权限。',
  'sender-unavailable':'发起安排的员工已停用、离开项目或失去发言权限。',
  'room-access-denied':'目标员工已不在该项目，请同步后重新选择。', 'employee/unavailable':'目标员工已停用或离开项目。',
  'acknowledgement-missing':'尚未收到对方确认，请先核对这次安排的执行情况。', 'dispatch-failed':'对方未能启动这次安排，请稍后重试。'
};
const readable = error => {
  const code = String(error?.message ?? error).match(/(?:partner|employee|auth)\/[a-z-]+/)?.[0];
  return messages[code] ?? messages[code?.split('/').at(-1)]
    ?? '连接未完成，请检查双方网络、项目权限和联结码是否仍有效。';
};
const options = pairs => pairs.map(([value, label]) => ({ value, label }));
const accessLabel = level => accessOptions.find(o => o.value === level)?.label ?? (canPost(level) ? '旧授权 · 可发言' : '旧授权 · 仅查看');
const durationOptions = options([[1,'1 小时'],[24,'1 天'],[168,'7 天'],[720,'30 天']]);
const pretty = node => node?.match(/.{1,8}/g)?.join(' ');
const status = link => !link.online ? '离线' : ({ direct:'直连', relay:'中继' }[link.path] ?? '已连接');
function invitedNode(code) {
  try {
    if (!code.startsWith('crewlink://partner/')) return '';
    const b64 = code.split('/').at(-1).replace(/-/g,'+').replace(/_/g,'/');
    const { nodeId } = JSON.parse(atob(b64));
    return typeof nodeId === 'string' && /^[a-f0-9]{64}$/.test(nodeId) ? nodeId : '';
  } catch { return ''; }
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

export default function PartnerPanel({ data, refresh, openRoom }) {
  const [state, update] = useState({ links:[], invites:[], running:false });
  const [mode, change] = useState('invite'), [selected, choose] = useState('');
  const [employees, share] = useState([]), [historyScope, setHistoryScope] = useState('none');
  const [preview, setPreview] = useState(null);
  const [hours, duration] = useState(24), [maxUses, uses] = useState(1), [access, grant] = useState('read_only');
  const [code, setCode] = useState(''), [issued, setIssued] = useState(null);
  const [busy, lock] = useState(false), [notice, tell] = useState(''), [confirm, ask] = useState(null);
  const [copied, setCopied] = useState(null);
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
      if (action === 'rotate' || (action === 'revoke' && input.id === issued?.id)) setIssued(null);
      if (['rotate','assign','updateAccess','setEmployees'].includes(action)) await refresh();
      await load();
      tell(feedback);
      return result;
    } catch (error) { tell(readable(error)); }
    finally { lock(false); }
    return null;
  }
  const request = (action, input, question, feedback) => ask({ action, input, question, feedback });
  async function submit() {
    const input = { projectId:project.id, employeeIds:employees, allowEmployees:true };
    if (inviting) void run('invite', { ...input, expiresAt:Date.now() + hours * 3600000, maxUses, access, historyScope }, '联结码只在本次显示，请复制后发给伙伴。');
    else {
      const details = await run('preview', { code:code.trim() }, '');
      if (details) { share([]); setPreview({ details, projectId:project.id, code:code.trim() }); }
    }
  }
  if (!isDesktop) return <div className="page-content muted">请在桌面端使用跨设备联结。</div>;
  return <div className="page-content partner-panel"><div className="stack">
    <div className="row wrap spread"><div className="row"><span className={'status-pill' + (state.running ? ' online' : '')}><i/>{state.running ? '同步已开启' : '同步已暂停'}</span>
      <span className="muted">{state.links.filter(l => l.online).length} 台设备在线</span></div>
      <button className="secondary-button" disabled={busy} onClick={() => run(state.running ? 'pause' : 'resume', {}, state.running ? '已暂停全部跨设备联结。' : '已开启跨设备同步。')}>{state.running ? '暂停同步' : '开启同步'}</button>
    </div>
    <section className="soft-card stack">
      <div className="row spread wrap"><h3>跨设备项目群</h3><div className="segments">
        {options([['invite','邀请伙伴'],['join','加入联结']]).map(o => <button key={o.value} disabled={busy} aria-pressed={mode === o.value}
          onClick={() => { change(o.value); grant('read_only'); choose(''); share([]); setHistoryScope('none'); tell(''); }}>{o.label}</button>)}
      </div></div>
      {projects.length ? <>
        <div className="partner-fields">
          <Field label="本机项目群" hint="生成或加入联结时会开启跨设备同步。双方在线时同步授权的公开文字。直连受限时可用加密中继。"><CustomSelect disabled={busy} value={selected} onChange={v => { choose(v); grant('read_only'); share([]); setHistoryScope('none'); }} placeholder="选择要联结的项目群" options={projects.map(p => ({ value:p.id, label:p.name }))}/></Field>
          {inviting ? <>
            <Field label="伙伴权限" hint="「可读可发言、可安排」允许伙伴在设备列表中安排对方全部在职员工。"><CustomSelect value={access} options={accessOptions} onChange={grant}/></Field>
            <Field label="邀请有效期"><CustomSelect value={hours} options={durationOptions} onChange={duration}/></Field>
            <Field label="最多加入设备" hint="同一邀请下的伙伴可以互相看到公开发言。" type="number" min={1} step={1} value={maxUses} onChange={e=>uses(Number(e.target.value))}/>
          </> : <Field label="跨设备联结码" disabled={busy} value={code} maxLength={8192} autoComplete="off" spellCheck={false} onChange={e => setCode(e.target.value)} placeholder="粘贴伙伴发来的联结码"/>}
        </div>
        {!inviting && code.trim() && <p className="break">{host ? '请与发起人核对设备指纹 · ' + pretty(host) : '联结码不完整，请检查是否来自跨设备邀请。'}</p>}
        {inviting && project && <div className="partner-choices">
          <details><summary>同步员工的公开回复 · 已选 {employees.length} 位 / 共 {staff.length} 位</summary><div className="row wrap">
          {staff.map(e => <label className="row" key={e.id}><input type="checkbox" checked={employees.includes(e.id)} onChange={event => share(event.target.checked ? [...employees,e.id] : employees.filter(id => id !== e.id))}/>{e.name}</label>)}
          {!staff.length && <small>该项目尚无在岗员工</small>}</div></details>
          <HistoryScopeSelect value={historyScope} onChange={setHistoryScope} disabled={busy} />
        </div>}
        <div className="row wrap">
          <button className="primary-button" disabled={busy || !project || (inviting && (!Number.isSafeInteger(maxUses) || maxUses<1)) || (!inviting && !host)} onClick={submit}>{busy ? '正在处理…' : inviting ? '生成联结码' : '核验邀请'}</button></div>
      </> : <p>请先新建一个项目群，再邀请或加入伙伴。</p>}
      {preview && <InvitePreview invite={preview.details} employees={staff} selected={employees} onChange={share}
        busy={busy} error={notice} onClose={() => { if (!busy) { setPreview(null); share([]); tell(''); } }}
        onJoin={() => run('join', { code:preview.code, projectId:preview.projectId, employeeIds:employees, allowEmployees:true }, '已核验对方身份。')} />}
      {issued && <div className="row partner-code"><input readOnly aria-label="本次联结码" value={issued.code} onFocus={e => e.target.select()}/>
        <button className="secondary-button" onClick={() => copyText(issued.code).then(() => {
          const remaining = Math.ceil((issued.expiresAt - Date.now()) / 3600000);
          setCopied({ id: issued.id, text: remaining > 0 ? `已复制 · ${remaining} 小时内有效` : '已复制 · 已过期' });
        }, () => tell('请选择联结码后手动复制。'))}><Icon name="copy" size={16}/>{copied?.id === issued.id ? copied.text : '复制'}</button>
        <button className="quiet-button" onClick={() => setIssued(null)}>隐藏</button></div>}
      {!preview && notice && <div role="status">{notice}</div>}
    </section>
    {state.links.length > 0 && <section className="soft-card"><h3>已联结的设备</h3>
      {state.links.map(link => <article className="partner-record" key={link.id}>
        <div className="row spread wrap"><strong>{link.label} · {title(link.projectId)}</strong><span className={'status-pill' + (link.online ? ' online' : '')}>{status(link)}</span></div>
        {link.omitted?.length>0 && <details><summary>有 {link.omitted.length} 条消息未同步到这台设备</summary>
          {link.omitted.map(({seq,reason})=><p key={seq}>第 {seq} 条 · {reason==='attachment'?'含附件，整条消息保留在本机':'消息超过单次接收内存预算，请拆分发送'}</p>)}
        </details>}
        <p>{link.host ? '伙伴权限 · ' + accessLabel(link.access) : '我的权限 · ' + accessLabel(link.access)} · {historyLabel(link)}{link.canAssign ? (link.host ? ' · 可安排我方员工' : ' · 可安排对方员工') : ''}{link.employees.length ? ' · 对方员工 ' + link.employees.join('、') : ''}{link.lastSync ? ' · 最近同步 ' + new Date(link.lastSync).toLocaleString() : ''}</p>
        {link.host && <div className="row wrap"><CustomSelect compact label={`${link.label}的伙伴权限`}
          value={accessOptions.some(option => option.value === link.access) ? link.access : ''} placeholder="旧授权，选择新档位后生效"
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
        <details><summary>已核验设备指纹</summary><p className="break">{pretty(link.nodeId)}</p></details>
        <div className="row wrap">
          {projects.some(p => p.id === link.projectId) && <button className="quiet-button" onClick={() => openRoom({ projectId:link.projectId })}>进入项目群</button>}
          {!link.host && <button className="quiet-button" disabled={busy || !state.running} onClick={() => run('sync',{ id:link.id },'已完成本轮同步。')}>立即同步</button>}
          <button className="danger-text" disabled={busy} onClick={() => request('remove',{ id:link.id },'断开与「' + link.label + '」的联结，并移除对方及其员工？','已在本机移除联结。')}>{link.host ? '移除伙伴' : '退出联结'}</button>
        </div>
      </article>)}
    </section>}
    {state.invites.length > 0 && <section className="soft-card"><h3>我发出的邀请</h3>
      {state.invites.map(invite => <article key={invite.id} className="partner-record">
        <div className="row spread wrap"><div><strong>{title(invite.projectId)}</strong><p>{accessLabel(invite.access)} · {historyLabel(invite)} · 已加入 {invite.uses}/{invite.maxUses} 台 · {invite.expiresAt <= Date.now() ? '已过期' : new Date(invite.expiresAt).toLocaleString() + ' 到期'}</p></div>
          <button className="danger-text" disabled={busy} onClick={() => request('revoke',{ id:invite.id },'撤销邀请，并断开通过它加入的所有伙伴？','已撤销邀请。')}>撤销邀请</button></div>
        <HistoryScopeSelect value={historyScopeOf(invite)} disabled={busy}
          onChange={historyScope => run('updateAccess', { inviteId:invite.id, historyScope }, '已更新历史消息范围。')} />
        <div className="row wrap"><CustomSelect compact label={`邀请的伙伴权限`}
          value={accessOptions.some(option => option.value === invite.access) ? invite.access : ''} placeholder="旧授权，选择新档位后生效"
          options={accessOptions} disabled={busy} onChange={next => {
            if (next === invite.access) return;
            void run('updateAccess', { inviteId:invite.id, access:next }, '已更新邀请及当前设备的伙伴权限。');
          }} /></div>
      </article>)}
    </section>}
    <details className="soft-card"><summary>本机身份</summary><p className="break">{pretty(state.nodeId)}</p>
      <button className="danger-text" disabled={busy || !state.nodeId} onClick={() => request('rotate',{nodeId:state.nodeId},'更换本机身份后，所有跨设备联结和邀请都将失效。继续更换？','本机身份已更换，请重新交换联结码。')}>更换本机身份</button>
    </details>
    {confirm && <div className="soft-card partner-confirm row wrap" role="alert"><strong>{confirm.question}</strong><button className="secondary-button" onClick={() => ask(null)}>取消</button><button className="danger-text" disabled={busy} onClick={() => run(confirm.action,confirm.input,confirm.feedback)}>确认</button></div>}
  </div></div>;
}
