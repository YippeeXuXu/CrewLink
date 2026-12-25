import { useEffect, useRef, useState } from 'react';
import { Icon, Modal, errorText } from './ui.jsx';
import { copyText } from './clipboard.js';
import { authorOf, roomOf } from './chat-state.js';
import { canPost } from '../../packages/shared/external-grants.js';

export function selectionText(messages, data) {
  return messages.map(message => {
    const files = (message.attachments ?? []).map(file => '[附件] ' + file.name);
    return [authorOf(message, data).name + '：', message.text?.trim(), ...files].filter(Boolean).join('\n');
  }).join('\n\n');
}

export function forwardDestinations(data, roomId) {
  const rooms = [];
  for (const employee of data.employees) {
    if (employee.status === 'active') rooms.push({ name: employee.name, group: 'AI 员工', kind: '私聊', selection: { employeeId: employee.id }, targets: [employee.id] });
  }
  for (const project of data.projects) {
    if (project.status !== 'active') continue;
    if (project.joinedLinkId) {
      const link = data.joinedLinks?.find(row => row.id === project.joinedLinkId && row.roomId === project.id);
      if (!canPost(link?.accessLevel) || !['connected','local_preview'].includes(link.connectionStatus)) continue;
    }
    const external = project.joinedLinkId || project.members.some(m => /^(peer|human):/.test(m.principalId));
    rooms.push({ name: project.name, group: '群聊', kind: external ? '外部项目群' : '项目群',
      selection: { projectId: project.id }, targets: [] });
  }
  for (const peer of data.peerDms ?? []) {
    if (peer.status === 'active') rooms.push({ name: peer.name, group: '真人伙伴', kind: '外部伙伴', selection: { kind: 'peer_dm', roomId: peer.id }, targets: [] });
  }
  return rooms.filter(room => roomOf(room.selection) !== roomId);
}

function ForwardPicker({ messages, data, roomId, onClose, onSent, onForward, onBlocked }) {
  const [search, setSearch] = useState(''), [target, setTarget] = useState(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const rooms = forwardDestinations(data, roomId).filter(row => row.name.toLowerCase().includes(search.trim().toLowerCase()));
  const destination = rooms.find(row => roomOf(row.selection) === target);
  const [note, setNote] = useState('');
  async function forward() {
    if (busy || !destination || !messages.length) return;
    setBusy(true); setError('');
    try {
      await onForward(target, note.trim());
      onSent('已转发至「' + destination.name + '」');
    } catch (error) {
      if (/chat\/forward-denied|auth\/chat-denied|chat\/room-unavailable/.test(String(error?.message ?? error))) {
        onBlocked('转发被拦截。请检查会话权限，受限消息或未经授权的来源不能转发给外部伙伴。');
      } else setError(errorText(error));
    } finally { setBusy(false); }
  }
  return <Modal title="转发消息" onClose={() => { if (!busy) onClose(); }}>
    <div className="forward-picker">
      <input data-initial-focus type="search" aria-label="搜索会话" placeholder="搜索员工、伙伴或群聊" disabled={busy} value={search}
        onChange={event => { setSearch(event.target.value); setTarget(null); }} />
      <div className="forward-rooms">
        {['AI 员工', '真人伙伴', '群聊'].map(group => {
          const items = rooms.filter(room => room.group === group);
          return items.length > 0 && <section key={group} aria-label={group}><h3>{group}</h3>
            {items.map(room => {
              const id = roomOf(room.selection);
              return <button key={id} type="button" disabled={busy} aria-pressed={id === target} onClick={() => { setTarget(id); setError(''); }}>
                <span>{room.name}</span><small>{room.kind}</small>{id === target && <Icon name="check" size={16} />}
              </button>;
            })}
          </section>;
        })}
        {!rooms.length && <small>没有可转发的会话</small>}
      </div>
      <textarea aria-label="附言（选填）" placeholder="附言（选填）" value={note} rows={2}
        disabled={busy} onChange={event => setNote(event.target.value)} />
      <small>按原顺序合并转发 {messages.length} 条消息{messages.some(m => m.attachments?.length) && '，附件仅包含文件名'}。</small>
      {error && <p role="alert" className="error">{error}</p>}
      <button className="primary-button" disabled={busy || !destination || !messages.length} onClick={forward}>{busy ? '转发中…' : '确认转发'}</button>
    </div>
  </Modal>;
}

export default function MessageSelection({ direct = false, messages, data, roomId, notify, onForward, onDiscuss, onCancel }) {
  const [forwarding, setForwarding] = useState(direct);
  const bar = useRef(null);
  useEffect(() => {
    if (forwarding) return;
    const escape = event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) {
        event.preventDefault(); onCancel();
      }
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [forwarding, onCancel]);
  useEffect(() => { if (!direct) bar.current.focus({ preventScroll: true }); }, []);
  async function copy() {
    try { await copyText(selectionText(messages, data)); notify('已复制 ' + messages.length + ' 条消息'); onCancel(); }
    catch { notify('复制未完成，请减少消息后重试。'); }
  }
  return <>
    {!direct && <div ref={bar} tabIndex={-1} className="message-selection" role="group" aria-label="多选消息">
      <span aria-live="polite">已选 {messages.length} 条</span>
      {onDiscuss && <button disabled={!messages.length} onClick={() => {
        onDiscuss(messages); onCancel();
      }}><Icon name="message" size={16} />单独讨论</button>}
      <button disabled={!messages.length} onClick={() => setForwarding(true)}><Icon name="send" size={16} />转发</button>
      <button disabled={!messages.length} onClick={copy}><Icon name="copy" size={16} />复制</button>
      <button className="icon-button" aria-label="取消" title="取消" onClick={onCancel}><Icon name="close" size={18} /></button>
    </div>}
    {forwarding && <ForwardPicker messages={messages} data={data} roomId={roomId} onClose={direct ? onCancel : () => setForwarding(false)}
      onForward={onForward} onBlocked={text => { if (direct) onCancel(); else setForwarding(false); notify(text); }}
      onSent={text => { notify(text); onCancel(); }} />}
  </>;
}
