import { Avatar, Field, Form, Modal } from './ui.jsx';
import { CustomSelect } from './components/Select.jsx';
import { historyScopeOf } from '../../packages/shared/history-scope.js';
import { remoteBadge } from './joined-members.js';
import { grantLabel } from './presentation.js';

const historyOptions = [
  { value:'none', label:'不共享' },
  { value:'recent_30', label:'最近 30 条' },
  { value:'all', label:'全部' },
];
export const historyLabel = link => '历史消息 · ' + historyOptions.find(option => option.value === historyScopeOf(link)).label;

export function HistoryScopeSelect({ value, onChange, disabled, row }) {
  return <Field row={row} label="共享历史消息" hint="仅共享加入前的公开群消息。更改范围不能收回对方已另存的内容。">
    <CustomSelect value={value} options={historyOptions} disabled={disabled} onChange={onChange} />
  </Field>;
}

export default function InvitePreview({ invite, employees, selected, onChange, onJoin, onClose, busy, error }) {
  const staff = employees.filter(e => e.status === 'active');
  const members = invite.members ?? [];
  return <Modal title="加入项目群" onClose={onClose}>
    <Form label="确认加入" submit={onJoin} onCancel={onClose} locked={busy} className="join-preview">
      <div className="project-settings-group">
        <h3>{invite.label}</h3>
        <div className="inset-card inset-body">
          <div className="row wrap"><span>{grantLabel(invite)}</span><span className="badge">{historyLabel(invite)}</span>
            <span className="badge">外部下载{invite.allowExternalDownload ? '已开启' : '已关闭'}</span></div>
          {members.length ? <div className="invite-members">{members.map(member =>
            <div className="row" key={member.principalId}>
              <Avatar {...member} size={24} /><span className="member-info">{member.name}{member.role !== 'owner' && member.jobTitle && <small>{member.jobTitle}</small>}</span>
              <span className="badge">{remoteBadge(member)}</span>
            </div>)}</div> : <div>发起人 · {invite.hostLabel}</div>}
        </div>
      </div>
      <section className="project-settings-group">
        <h3>带入本方员工 · 已选 {selected.length} 位</h3>
        <div className="inset-card inset-body">
          <div className="invite-members">{staff.map(e => <label className="row" key={e.id}>
            <input type="checkbox" checked={selected.includes(e.id)} onChange={event =>
              onChange(event.target.checked ? [...selected, e.id] : selected.filter(id => id !== e.id))} />
            <Avatar {...e} size={24} /><span className="member-info">{e.name}</span>
          </label>)}</div>
          {!staff.length && <span>暂无在职员工</span>}
        </div>
      </section>
      {error && <span className="error" role="alert">{error}</span>}
    </Form>
  </Modal>;
}
