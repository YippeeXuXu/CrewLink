import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar, Icon } from './ui.jsx';
import GroupAvatar from './components/GroupAvatar.jsx';
import { searchPreviewText } from '../../packages/shared/search-preview.js';
import { employeeRole, formatShortTime } from './presentation.js';
import { invoke, subscribe } from './api.js';
import { taskKeywords } from '../../packages/shared/template-match.js';
import { mentionsOwner, roomOf } from './chat-state.js';

export const selectionKey = selection => selection.projectId ? `project:${selection.projectId}` : selection.roomId ? `peer:${selection.roomId}` : `employee:${selection.employeeId}`;
const orderKey = 'crewlink.roomOrder';
function readOrder() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(orderKey));
    if (saved?.opens && typeof saved.opens === 'object') {
      return { mode: saved.mode === 'frequent' ? 'frequent' : 'latest', opens: saved.opens };
    }
  } catch { /* Storage can be unavailable in preview windows. */ }
  return { mode: 'latest', opens: {} };
}

function compareRooms(a, b, summaries, mode = 'latest') {
  if (mode === 'frequent') {
    const byVisits = (b.visit?.count ?? 0) - (a.visit?.count ?? 0) ||
      (b.visit?.lastOpened ?? 0) - (a.visit?.lastOpened ?? 0);
    if (byVisits) return byVisits;
  }
  const latest = room => summaries.get(roomOf(room.selection))?.createdAt ?? 0;
  return latest(b) - latest(a);
}

export function useRoomOrder(rooms, summaries) {
  const [order, setOrder] = useState(readOrder);
  const { mode, opens } = order;
  function save(next) {
    setOrder(next);
    try { window.localStorage.setItem(orderKey, JSON.stringify(next)); }
    catch { /* Keep this window's order even when storage is unavailable. */ }
  }
  function recordOpen(selection) {
    const key = selectionKey(selection);
    const visit = { count: (opens[key]?.count ?? 0) + 1, lastOpened: Date.now() };
    save({ mode, opens: { ...opens, [key]: visit } });
  }
  const ordered = useMemo(() => rooms.map(room => opens[room.key] ? { ...room, visit: opens[room.key] } : room).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'group' ? -1 : 1;
    return compareRooms(a, b, summaries);
  }), [rooms,opens,summaries]);
  return { ordered, mode, recordOpen, changeMode: next => save({ mode: next, opens }) };
}

function CollapsedRooms({ open, id, children }) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) { setMounted(true); return; }
    const timer = setTimeout(() => setMounted(false), 180);
    return () => clearTimeout(timer);
  }, [open]);
  return <div className={`room-collapse ${open ? 'is-open' : ''}`} inert={!open ? true : undefined} aria-hidden={!open}><div id={id}>{(open || mounted) && children()}</div></div>;
}

export function useRoomActivity(rooms, selection, active, data) {
  const selected = active ? roomOf(selection) : null;
  const [unread, setUnread] = useState(new Map());
  const [live, setLive] = useState(new Map());
  const latest = useRef(), cursors = useRef(new Map());
  const byId = useMemo(() => new Map(rooms.map(room => [roomOf(room.selection),room])), [rooms]);
  latest.current = { byId, selected, displayName: data.userProfile?.displayName };
  const entry = useRef(null);
  if (entry.current?.selected !== selected) entry.current = { selected, id: unread.get(selected)?.[0]?.messageId };
  const markRead = useCallback((roomId, message) => {
    if (!message?.seq || (cursors.current.get(roomId) ?? 0) >= message.seq) return;
    const previous=cursors.current.get(roomId) ?? 0;
    cursors.current.set(roomId,message.seq);
    void invoke('chat:markRead',{roomId,messageId:message.messageId}).then(seq=>{
      setUnread(old=>{
        const items=old.get(roomId);
        if (!items?.length || items[0].seq>seq) return old;
        const next=new Map(old), remaining=items.filter(row=>row.seq>seq);
        if (remaining.length) next.set(roomId,remaining); else next.delete(roomId);
        return next;
      });
    }).catch(()=>{ if (cursors.current.get(roomId)===message.seq) cursors.current.set(roomId,previous); });
  },[]);
  const register = useCallback(messages=>{
    setUnread(old=>{
      const next=new Map(old), changed=new Set();
      for (const message of messages) {
        const {roomId,seq,authorPrincipalId,authorLabel,messageId} = message;
        if (!latest.current.byId.has(roomId) || seq <= (cursors.current.get(roomId) ?? 0) ||
          authorPrincipalId === 'local-owner:owner' || (!authorPrincipalId && message.role==='user')) continue;
        if (!changed.has(roomId)) { next.set(roomId,[...(old.get(roomId) ?? [])]); changed.add(roomId); }
        const text=searchPreviewText(message.text) || '[附件]';
        const mentioned=mentionsOwner(message,latest.current.displayName) || mentionsOwner({...message,text},latest.current.displayName);
        next.get(roomId).push({messageId,seq,authorPrincipalId,authorLabel,mentioned,text:text.slice(0,120)});
      }
      for (const id of changed) {
        const rows=new Map(next.get(id).map(row=>[row.seq,row]));
        next.set(id,[...rows.values()].sort((a,b)=>a.seq-b.seq));
      }
      return changed.size ? next : old;
    });
  },[]);
  const restore = useRef();
  restore.current ??= data.unreadRooms;
  useEffect(()=>{
    if (!restore.current) return;
    let cancelled=false;
    async function recover() {
      for (const {roomId,after,through} of restore.current) {
        let cursor=after;
        const rows=[];
        while (!cancelled && cursor!==null && cursor<through && (cursors.current.get(roomId) ?? 0)<through) {
          const result=await invoke('chat:unread',{roomId,after:cursor,through}).catch(()=>null);
          if (!result || cancelled) break;
          rows.push(...result.rows);
          cursor=result.cursor;
        }
        if (!cancelled && rows.length) register(rows);
      }
    }
    void recover();
    return ()=>{cancelled=true;};
  },[restore.current,register]);
  useEffect(() => subscribe(event => {
      const { roomId } = event;
      if (!roomId) return;
      const room = latest.current.byId.get(roomId);
      if (!room) return;
      const message = event.message;
      if (!message?.messageId || (!message.text && !message.attachments?.length)) return;
      const {seq,createdAt}=message, text=searchPreviewText(message.text) || '[附件]';
      setLive(old => old.get(roomId)?.seq >= seq ? old : new Map(old).set(roomId, { seq, createdAt, text: text.slice(0, 120) }));
      register([message]);
    }), [register]);
  const summaries = useMemo(() => {
    const result = new Map(data.roomSummaries?.map(item => [item.roomId,item]));
    for (const [id,item] of live) if (!result.has(id) || item.seq > result.get(id).seq) result.set(id,item);
    return result;
  }, [data.roomSummaries,live]);
  const mentions = useMemo(() => {
    const result = new Map();
    for (const [id,items] of unread) if (id !== selected) result.set(id,items.filter(item => item.mentioned));
    return result;
  }, [unread,selected]);
  return { unread, mentions, summaries, markRead, firstUnread: entry.current.id };
}

export function sidebarRooms(data) {
  return [
    ...data.projects.filter(p => p.status !== 'archived').map(p => ({ key: `project:${p.id}`, entity: p, selection: { projectId: p.id }, kind: 'group', subtitle: `${p.members.length} 位成员` })),
    ...data.employees.map(e => ({ key: `employee:${e.id}`, entity: e, selection: { employeeId: e.id }, kind: 'private', subtitle: employeeRole(e) })),
    ...data.peerDms.map(p => ({ key: `peer:${p.id}`, entity: p, selection: { kind: 'peer_dm', roomId: p.id }, kind: 'private', peer: true, subtitle: p.status === 'active' ? '外部伙伴' : '已退出' })),
  ];
}

const runningLabel = { thinking:'思考中', typing:'工作中', using_tool:'工作中', reading_files:'工作中', compacting:'整理中', retrying:'工作中' };

export default function SidebarRooms({ data, work = data.activeRuns ?? [], selection, active, openRoom, pendingConfirmations, preferences, savePreferences, createProject, sortMode = 'latest', onSortChange,
  rooms = sidebarRooms(data), unread = new Map(), mentions = new Map(), summaries = new Map() }) {
  const [search, setSearch] = useState(''), [expanded, setExpanded] = useState({ group: false, private: true }), [saving, setSaving] = useState(false);
  const running = new Map();
  for (const { roomId, phase } of work) {
    const label = runningLabel[phase];
    if (label && (!running.has(roomId) || label === '工作中')) running.set(roomId, label);
  }
  const current = selectionKey(selection), pinned = preferences.pinnedRoomKeys ?? [];
  const needle = search.trim().toLocaleLowerCase(), pinnedKeys = new Set(pinned);
  const matches = room => !needle || room.entity.name.toLocaleLowerCase().includes(needle) || (room.selection.employeeId && taskKeywords(room.entity).toLocaleLowerCase().includes(needle));
  const byKey = pinned.length ? new Map(rooms.map(room=>[room.key,room])) : null;
  const pins = pinned.map(key => byKey.get(key)).filter(room => room && matches(room))
    .sort((a, b) => compareRooms(a, b, summaries, sortMode));
  const cardsFor = room => pendingConfirmations?.get(roomOf(room.selection)) ?? [];
  // Count each incoming question or approval once, until its conversation is visited.
  const seen = useRef(new Set());
  useEffect(() => {
    const retained = new Set();
    for (const [id,cards] of pendingConfirmations ?? []) {
      for (const card of cards) if ((active && id===roomOf(selection)) || seen.current.has(card.key)) retained.add(card.key);
    }
    seen.current = retained;
  },[active,current,pendingConfirmations]);
  const unreadFor = room => (unread.get(roomOf(room.selection))?.length ?? 0) +
    (active && current===room.key ? 0 : cardsFor(room).filter(card=>!seen.current.has(card.key)).length);
  const mentionsFor = room => active && current === room.key ? [] : mentions.get(roomOf(room.selection)) ?? [];
  const row = room => {
    const cards = cardsFor(room), roomMentions = mentionsFor(room);
    const count = cards.length, total = unreadFor(room), id = roomOf(room.selection);
    const summary = summaries.get(id);
    const time = formatShortTime(summary?.createdAt).replace(/^今天 /, '').replace(/^昨天 .*/, '昨天');
    const status = running.get(id);
    const features = [status, total ? `${total} 条未读` : '', roomMentions.length ? `${roomMentions.length} 条提到我` : ''].filter(Boolean);
    return <div key={room.key} className={`room-row ${active && current === room.key ? 'selected' : ''}`}>
      <button className="room-button" aria-current={active && current === room.key ? 'page' : undefined} title={status ? room.entity.name + ' · ' + status : room.entity.name}
        aria-label={features.length ? [room.entity.name, ...features].join('，') : undefined} onClick={() => openRoom(room.selection, count > 0)}>
        {room.kind === 'group' ? <GroupAvatar project={room.entity} employees={data.employees} userProfile={data.userProfile} outgoingLinks={data.outgoingLinks} /> : <Avatar {...room.entity} />}
        <span className="room-copy" title={room.subtitle}>
          <strong>{room.entity.name}</strong>
          <small>{room.peer && <Icon name="link" size={11} />}<span>{needle && !room.entity.name.toLocaleLowerCase().includes(needle) ? room.subtitle : summary?.text || room.subtitle}</span></small>
        </span>
        <span className="room-meta">
          {status ? <span className="room-running">{status}</span> : <time>{time}</time>}
          <span>{roomMentions.length > 0 && <span className="room-mention" title="@我">@</span>}
            {total > 0 && <span key={total} className="ui-count ui-count--accent">{total}</span>}</span>
        </span></button>
      <button className={`icon-button pin-button ${pinnedKeys.has(room.key) ? 'is-pinned' : ''}`} disabled={saving} aria-label={`${pinnedKeys.has(room.key) ? '取消置顶' : '置顶'}${room.entity.name}`} aria-pressed={pinnedKeys.has(room.key)} title={pinnedKeys.has(room.key) ? '取消置顶' : '置顶'} onClick={async () => { setSaving(true); try { await savePreferences({ pinnedRoomKeys: pinnedKeys.has(room.key) ? pinned.filter(key => key !== room.key) : [...pinned, room.key] }); } catch { /* App displays the persistence error. */ } finally { setSaving(false); } }}><Icon name="pin" size={14} /></button>
    </div>;
  };
  return <>
    <div className="sidebar-tools"><div className="sidebar-search"><Icon name="search" size={14} /><input aria-label="搜索对话" placeholder="搜索对话或职责" value={search} onChange={e => setSearch(e.target.value)} /></div><button className="icon-button new-project" title="新建项目群" aria-label="新建项目群" onClick={createProject}><Icon name="plus" size={16}/></button>
    </div>
    <div className="rooms" role="region" aria-label="会话列表">
    {pins.length > 0 && <section className="pinned-rooms" aria-label="置顶对话">
      <div className="pinned-heading">
        <h3 className="section-label"><Icon name="pin" size={12} />置顶</h3>
        <div className="room-sort" role="group" aria-label="置顶对话排序">
          {[['latest', '最新消息', 'clock'], ['frequent', '最常打开', 'activity']].map(([mode, label, icon]) =>
            <button key={mode} type="button" aria-pressed={sortMode === mode} aria-label={label} title={`按${label}排序`}
              onClick={() => onSortChange(mode)}><Icon name={icon} size={14} /><span>{label}</span></button>)}
        </div>
      </div>
      {pins.map(row)}
    </section>}
    {[['group', '群聊'], ['private', '私聊']].map(([kind, label]) => {
      const items = rooms.filter(room => room.kind === kind && !pinnedKeys.has(room.key) && matches(room));
      const open = Boolean(search.trim()) || expanded[kind];
      const total = items.reduce((sum, room) => sum + unreadFor(room), 0);
      const mentionCount = open ? 0 : items.reduce((total, room) => total + mentionsFor(room).length, 0);
      const features = [total ? `${total} 条未读` : '', mentionCount ? `${mentionCount} 条提到我` : ''].filter(Boolean);
      return <section className="room-group" key={kind}><button className="room-group-heading" aria-expanded={open} aria-controls={`rooms-${kind}`}
        aria-label={features.length ? [label, ...features].join('，') : undefined} onClick={() => setExpanded(old => ({ ...old, [kind]: !open }))}><Icon name="chevron" size={12} /><span>{label}</span><small>{items.length}</small>{total > 0 && <span key={total} className="ui-count ui-count--accent">{total}</span>}{mentionCount > 0 && <span className="awaiting-mark room-awaiting-mark" aria-hidden="true">@我</span>}</button>
        <CollapsedRooms open={open} id={`rooms-${kind}`}>{() => <>{items.map(row)}{!items.length && <p className="sidebar-note">{search ? '没有匹配的对话' : `暂无${label}`}</p>}</>}</CollapsedRooms>
      </section>;
    })}</div>
  </>;
}
