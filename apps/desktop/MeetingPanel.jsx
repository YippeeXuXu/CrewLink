import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ChatDrawer from './components/ChatDrawer.jsx';
import { invoke } from './api.js';
import { defaultProjectRecipient, projectRecipients } from './presentation.js';
import { copyText } from './clipboard.js';
import { ActionMenu, CustomSelect } from './components/Select.jsx';
import { Icon, errorText } from './ui.jsx';
import { captionBatches, captureGuidance, dispatchMeeting, meetingSent, meetingTime, parseCaptions, readCaptionFile } from './meeting-captions.js';
import { createMeetingAutosave } from './meeting-autosave.js';

const sourceOptions = [
  { value: 'unknown', label: '来源未区分' },
  { value: 'local', label: '本方字幕' },
  { value: 'remote', label: '对方字幕' },
];
const pageSize = 60;
const dateLabel = timestamp => new Date(timestamp).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const defaultTitle = () => new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' }) + '会议';
const errors = {
  'meeting/format': '字幕内容或时间格式有误，请检查后再添加。',
  'meeting/file': '请选择可读取的 TXT、SRT 或 VTT 字幕文件。',
  'meeting/limit': '会议内容无法保存，请检查输入。',
  'meeting/changed': '记录已更新。请先复制未保存的内容，再重新打开会议。',
  'meeting/ended': '会议已结束，请重新打开查看纪要。',
  'meeting/in-progress': '此会话有一场会议尚未结束，请先回到这场会议。',
  'meeting/empty': '请先写下笔记或添加字幕。',
  'meeting/unavailable': '找不到这场会议，请重新打开会议记录。',
  'meeting/recipient': '请选择当前会话中的员工。',
  'meeting/mentions': '请去掉纪要中对其他员工的提及。',
  'run/employee-busy': '员工正在处理其他消息，请稍后再发送。会议纪要已保留。',
};
function message(error) {
  return Object.entries(errors).find(([key]) => String(error?.message ?? error).includes(key))?.[1] ?? errorText(error);
}

// The drawer and global bar share one stop request while the decoder drains.
export function createCaptureStop(call) {
  const requests = new Map();
  function stop(key) {
    if (!requests.has(key.id)) {
      const pending = call('meeting:stop',key).then(async state=>{
        for (let attempt=0; state.running && attempt<180; attempt++) {
          await new Promise(resolve=>setTimeout(resolve,100));
          state = await call('meeting:poll',key);
        }
        if (state.running) requests.delete(key.id);
        return state;
      }).catch(error=>{ requests.delete(key.id); throw error; });
      requests.set(key.id,pending);
    }
    return requests.get(key.id);
  }
  return {stop, reset:id=>requests.delete(id)};
}

function Elapsed({ startedAt }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return meetingTime(Math.max(0, now - startedAt));
}

export function MeetingMiniBar({ meeting, startedAt, expanded, toggle, stop, busy }) {
  return <div className="meeting-mini" aria-label="会议录音">
    <i className="meeting-dot" aria-hidden="true" />
    <span title={meeting.title}>录音中 · <Elapsed startedAt={startedAt ?? meeting.startedAt}/> · {meeting.title}</span>
    <button type="button" aria-expanded={expanded} onClick={toggle}>{expanded ? '收起' : '展开'}</button>
    <button type="button" disabled={busy} onClick={stop}>停止</button>
  </div>;
}

export function shouldFollowTranscript(node) {
  return node.scrollHeight - node.clientHeight - node.scrollTop <= 12;
}

export function SpeakerPill({ entry, rename, disabled }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const { speakerId } = entry;
  const serial = Number(speakerId.split('-')[1]) || 1;
  const color = speakerId === 'me' ? 0 : speakerId === 'unknown' ? 4 :
    1 + (serial - 1) % 3;
  if (!editing) return <button type="button" className="meeting-speaker" data-color={color}
    title={entry.label + ' · 点击改名'} disabled={disabled}
    onClick={() => { setValue(entry.label); setEditing(true); }}>{entry.label}</button>;
  return <input autoFocus className="meeting-rename" aria-label="修改发言人称呼" maxLength={32}
    value={value} onFocus={event => event.target.select()} onBlur={() => setEditing(false)}
    onChange={event => setValue(event.target.value)} onKeyDown={event => {
      if (event.nativeEvent.isComposing || !['Escape', 'Enter'].includes(event.key)) return;
      event.stopPropagation();
      event.preventDefault();
      if (event.key === 'Enter') {
        if (!value.trim() || /[@＠]/u.test(value)) return;
        if (value.trim() !== entry.label) rename(entry.speakerId, value.trim());
      }
      setEditing(false);
    }} />;
}

function Timeline({ timeline, live, rename, disabled, busy, historical }) {
  const content = useRef(null), previousHeight = useRef(null);
  // Keep the tail small while following. Freeze the first row while reading older text.
  const [pinnedStart, setPinnedStart] = useState(null);
  const following = pinnedStart === null;
  const start = pinnedStart ?? Math.max(0, timeline.length - pageSize);
  const partials = Object.entries(live?.partial ?? {});
  useLayoutEffect(() => {
    const node = content.current;
    if (previousHeight.current != null) {
      node.scrollTop += node.scrollHeight - previousHeight.current;
      previousHeight.current = null;
    } else if (following) node.scrollTop = node.scrollHeight;
  }, [following, start, timeline, live?.partial?.local, live?.partial?.remote]);
  useLayoutEffect(() => {
    if (!following) return;
    const node = content.current;
    const resize = new ResizeObserver(() => { node.scrollTop = node.scrollHeight; });
    resize.observe(node);
    return () => resize.disconnect();
  }, [following]);
  return <div className="meeting-transcript">
    <div className="meeting-scroll" ref={content} onScroll={event => {
      const atEnd = shouldFollowTranscript(event.currentTarget);
      if (atEnd !== following) setPinnedStart(atEnd ? null : start);
    }}>
      {start > 0 && <button className="meeting-earlier text-button" onClick={() => {
        previousHeight.current = content.current.scrollHeight;
        setPinnedStart(Math.max(0, start - pageSize));
      }}>查看更早字幕</button>}
      {!timeline.length && !partials.length && (historical || live?.running || busy) && <div className="meeting-empty" role="status">
        <Icon name={live?.running ? 'activity' : 'mic'} size={16}/>
        {historical ? '本场会议没有字幕' : live?.running ? '正在聆听…' : '正在准备…'}
      </div>}
      <ol className="meeting-timeline" aria-label="会议字幕">
        {timeline.slice(start).map((entry, index) => <li key={start + index}>
          <time title={entry.timed ? undefined : '按录入时间显示'}>{meetingTime(entry.at)}</time>
          <div className="meeting-utterance">
            <SpeakerPill key={entry.speakerId} {...{ entry, rename, disabled }}/>
            <span>{entry.text}</span>
            {entry.echo && <details><summary>查看另一路原文</summary>
              <time>{meetingTime(entry.echo.at)}</time> <SpeakerPill entry={entry.echo} {...{rename, disabled}}/>{entry.echo.text}
            </details>}
          </div>
        </li>)}
        {partials.map(([source, text]) => <li className="meeting-partial" key={source}>
          <span>{source === 'local' ? '麦克风' : '系统声音'}</span><span>{text}…</span>
        </li>)}
      </ol>
    </div>
    {live?.running && !following && <button className="meeting-return" onClick={() => setPinnedStart(null)}>回到实时</button>}
  </div>;
}

export function LiveTranscript({ timeline, live, collapsed, toggle, busy, rename }) {
  const latest = timeline.at(-1);
  const partial = Object.values(live?.partial ?? {}).at(-1);
  const preview = partial ? partial + '…' : latest ? latest.label + '：' + latest.text : live?.running ? '正在聆听…' : '还没有字幕';
  return <section className="meeting-content meeting-live" aria-labelledby="meeting-live-title">
    <div className="meeting-card-head">
      <h3 id="meeting-live-title">实时字幕 · {timeline.length} 条</h3>
      <button type="button" className="quiet-button" aria-expanded={!collapsed} aria-controls="meeting-live-body"
        onClick={toggle}>{collapsed ? '展开' : '收起'}</button>
    </div>
    <div id="meeting-live-body" className={collapsed ? 'meeting-preview' : 'meeting-live-body'}>
      {collapsed ? preview : <Timeline {...{timeline, live, busy, rename}} disabled={busy}/>}
    </div>
  </section>;
}

function NotesEditor({ notes, saved, error, busy, edit, persist, children }) {
  return <section className="meeting-content meeting-notes" aria-labelledby="meeting-notes-title">
    <div className="meeting-card-head">
      <h3 id="meeting-notes-title">我的笔记</h3>
      {error ? <button className="text-button" disabled={busy} onClick={persist}>重试保存</button> :
        (notes || !saved) && <small className="muted">{saved ? '已自动保存' : '保存中…'}</small>}
    </div>
    <textarea aria-label="我的笔记" readOnly={busy} value={notes} aria-invalid={!!error}
      placeholder="记下重点或关键词…"
      onChange={event => edit(event.target.value)} onBlur={persist}/>
    {error && <small role="alert" className="error">笔记未保存。{error}</small>}
    {children}
  </section>;
}

function CaptionInput({ busy, raw, setRaw, source, setSource, chooseFile, append }) {
  const input = useRef();
  return <section className="meeting-captions" aria-label="导入字幕">
    <textarea autoFocus rows={2} placeholder="粘贴字幕，每行一条" aria-label="待添加的字幕" value={raw} disabled={busy} onChange={event => setRaw(event.target.value)} />
    <div className="row wrap">
      <CustomSelect compact label="字幕来源" value={source} options={sourceOptions} onChange={setSource} disabled={busy}/>
      <button className="secondary-button" disabled={busy || Boolean(raw)} onClick={() => input.current?.click()}>
        <Icon name="file" size={14}/>选择文件
      </button>
      <input hidden type="file" ref={input} accept=".txt,.srt,.vtt" aria-label="选择字幕文件" disabled={busy || Boolean(raw)} onChange={event => {
        const file = event.currentTarget.files[0];
        event.currentTarget.value = '';
        if (file) chooseFile(file);
      }}/>
      <button className="primary-button" disabled={busy || !raw.trim()} onClick={append}>添加字幕</button>
    </div>
  </section>;
}

function MeetingHeader({ meeting, title, setTitle, history, busy, running, select, remove, loadMore }) {
  const [deleting, setDeleting] = useState(false);
  const ongoing = history.find(item => item.endedAt === null);
  useEffect(() => { if (busy || running) setDeleting(false); }, [busy, running]);
  return <>
    {meeting ? <h2 title={meeting.title}>{meeting.title}</h2> :
      <input aria-label="会议名称" placeholder={defaultTitle()} value={title} disabled={busy} maxLength={120} onChange={event => setTitle(event.target.value)}/>}
    <ActionMenu className="quiet-button meeting-history" label="历史记录" triggerContent={<>历史记录 <span aria-hidden="true">▾</span></>}
      onOpenChange={() => setDeleting(false)}>
      {meeting && !ongoing && <button role="menuitem" disabled={busy} onClick={() => select(null)}><Icon name="plus" size={14}/>新建会议</button>}
      {!history.length && <p className="select-empty">{busy ? '正在读取…' : '还没有会议记录'}</p>}
      {history.map(item => <button role="menuitem" className="meeting-record" key={item.id} disabled={busy || running}
        aria-current={item.id === meeting?.id} onClick={() => select(item.id)}>
        <span><strong title={item.title}>{item.title}</strong>
          <small>{dateLabel(item.startedAt)}{item.endedAt === null && ' · 进行中'}</small>
        </span>
        {item.id === meeting?.id && <Icon name="check" size={14}/>}
      </button>)}
      {loadMore && <button role="menuitem" disabled={busy} onClick={event => { event.stopPropagation(); loadMore(); }}>更多历史</button>}
    </ActionMenu>
    {meeting && !running && (deleting ? <div className="row" onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); setDeleting(false); }
    }}>
      <button type="button" className="danger-text" title="永久删除本场笔记、字幕、待转写音频和纪要" onClick={remove}>确认删除</button>
      <button type="button" className="quiet-button" onClick={() => setDeleting(false)}>取消</button>
    </div> : <button className="quiet-button meeting-delete" disabled={busy} onClick={() => setDeleting(true)}>删除</button>)}
  </>;
}

export function MeetingStatus({ status, generatedBy, generationError }) {
  if (status) return <small role="status" className="muted">{status}</small>;
  if (generatedBy === 'local') return <small role="status" className="meeting-warning">
    {generationError || '默认模型未生成纪要'}，已用本地简版。
  </small>;
  if (generationError) return <small role="status" className="meeting-warning">
    {generationError}，已保留原纪要。
  </small>;
  return null;
}

const tabs = [['minutes', '纪要'], ['notes', '笔记'], ['timeline', '字幕']];
export function MeetingTabs({ tab, switchTab }) {
  return <div className="segments meeting-tabs" role="tablist" aria-label="会议内容">
    {tabs.map(([key, label], index) => <button type="button" key={key} role="tab" id={'meeting-' + key}
      aria-controls="meeting-content" aria-selected={key === tab} tabIndex={key === tab ? 0 : -1}
      onClick={() => switchTab(key)} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const step = event.key === 'ArrowRight' ? 1 : -1;
        const next = event.key === 'Home' ? 'minutes' : event.key === 'End' ? 'timeline' : tabs[(index + step + tabs.length) % tabs.length][0];
        switchTab(next);
        document.getElementById('meeting-' + next)?.focus();
      }}>{label}</button>)}
  </div>;
}

function AudioSwitch({ value, onChange, disabled, children }) {
  return <label><input type="checkbox" role="switch" disabled={disabled} checked={value}
    onChange={event => onChange(event.target.checked)} onKeyDown={event => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        onChange(event.key === 'ArrowRight');
      }
    }}/>{children}</label>;
}

function MeetingDispatch({ roomId, projects, employees, busy, publish }) {
  const groups = projects.filter(group => group.status === 'active' && !group.joinedLinkId &&
    !group.members.some(member => /^(peer|human):/.test(member.principalId)));
  const [groupId, setGroupId] = useState(roomId);
  const [target, setTarget] = useState('');
  const group = groups.find(item => item.id === groupId) ?? groups[0];
  if (!group) return null;
  const members = projectRecipients(group, employees);
  const selected = members.find(row => row.employee.id === target)?.employee ?? defaultProjectRecipient(group, employees);
  return <div className="meeting-footer meeting-dispatch">
    <CustomSelect compact label="目标项目群" value={group.id} disabled={busy}
      options={groups.map(item => ({ value: item.id, label: item.name }))}
      onChange={id => { setGroupId(id); setTarget(''); }}/>
    {selected && <CustomSelect compact label="行动项负责人" value={selected.id} disabled={busy} onChange={setTarget}
      options={members.map(({ member, employee }) => ({ value: employee.id,
        label: '@' + employee.name + (member.role === 'coordinator' ? ' · 统筹人' : '') }))}/>}
    <button className="quiet-button" disabled={busy} onClick={() => publish(group.id)}>仅发纪要</button>
    <button className="primary-button" disabled={busy || !selected} onClick={() => publish(group.id, selected.id)}>发群并派活</button>
  </div>;
}

export default function MeetingPanel({ roomId, recipients = [], projects = [], employees = [], onClose, expanded = true, onExpand, onCapture }) {
  const [history, setHistory] = useState([]), [more, setMore] = useState(false);
  const [meeting, setMeeting] = useState(null), [title, setTitle] = useState(defaultTitle);
  const [busy, setBusy] = useState(true), [error, setError] = useState(''), [status, setStatus] = useState('');
  const [reload, setReload] = useState(0), [importing, setImporting] = useState(false);
  const [raw, setRaw] = useState(''), [source, setSource] = useState('unknown');
  const [tab, setTab] = useState('timeline'), [minutes, setMinutes] = useState('');
  const [notes, setNotes] = useState(''), [noteError, setNoteError] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [writer] = useState(() => createMeetingAutosave({
    invoke, roomId, onRecord: setMeeting, onStart: remember,
    onError: failure => {
      setNoteError(failure ? message(failure) : '');
      if (failure) setError(message(failure));
    },
    onSaved: () => { setStatus('已自动保存'); setError(''); },
  }));
  const [target, setTarget] = useState(''), [sent, setSent] = useState(false);
  const [capture] = useState(() => createCaptureStop(invoke));
  const [live, setLive] = useState(null), [starting, setStarting] = useState(false);
  const [mic, setMic] = useState(true), [system, setSystem] = useState(true);
  const active = meeting?.endedAt === null, finished = meeting?.endedAt != null;
  const running = Boolean(live?.running);
  const dirtyMinutes = finished && minutes !== meeting.minutes;
  const people = recipients.filter(person => person.status !== 'disabled');
  const selected = target || (people.length === 1 ? people[0].id : '');
  const guidance = live ? captureGuidance(live) : [];
  const timeline = meeting?.timeline ?? [];
  const identifier = current => ({ roomId, id: current.id, expectedRevision: current.revision });
  const locked = useRef(false);

  // Keep the source room pinned even if the drawer closes while the helper is starting.
  const pinned = starting || running || (busy && !meeting);
  useLayoutEffect(() => { onCapture?.(pinned); }, [pinned, onCapture]);
  // Escape, navigation and unmount may remove the focused textarea without a blur.
  useLayoutEffect(() => {
    if (expanded) return writer.persist;
  }, [expanded, writer]);
  useEffect(() => {
    if (!status || busy) return;
    const timer = setTimeout(() => setStatus(''), 4000);
    return () => clearTimeout(timer);
  }, [status, busy]);
  useEffect(() => {
    if (!finished || !people.length || !roomId.startsWith('private:')) return;
    let valid = true;
    meetingSent(invoke, roomId, meeting.id).then(found => {
      if (valid && found) setSent(true);
    }).catch(() => {}); // Recheck on send, before submitting anything.
    return () => { valid = false; };
  }, [finished, people.length, roomId, meeting?.id]);

  function display(next, state = null) {
    writer.publish(next); setLive(state); setMinutes(next?.minutes ?? '');
    setNotes(next?.notes ?? ''); setNoteError(''); setCollapsed(false);
    // Regenerating the same meeting must not re-enable an already sent message.
    if (next?.id !== meeting?.id) { setTarget(''); setSent(false); }
    setTitle(defaultTitle());
    setSource('unknown'); setRaw(''); setImporting(false);
    setTab(next?.endedAt != null ? 'minutes' : 'timeline');
    setStatus(''); setError('');
  }
  async function load(id) {
    if (!id) return [null, null];
    const key = { roomId, id };
    const next = await invoke('meeting:read', key);
    return [next, next.endedAt === null || next.pendingAudio ? await invoke('meeting:poll', key) : null];
  }
  useEffect(() => {
    let valid = true;
    setBusy(true);
    (async () => {
      const result = await invoke('meeting:list', { roomId });
      const current = result.items.find(item => item.endedAt === null);
      const record = await load(current?.id);
      if (valid) { setHistory(result.items); setMore(result.more); display(...record); }
    })().catch(failure => { if (valid) setError(message(failure)); }).finally(() => { if (valid) setBusy(false); });
    return () => { valid = false; };
  }, [roomId, reload]);

  useEffect(() => {
    if (busy || !running) return;
    let valid = true, timer, revision = meeting.revision;
    const key = { id: meeting.id, roomId };
    async function poll() {
      try {
        const state = await invoke('meeting:poll', key);
        if (!valid) return;
        // The main process commits captions even when this view is hidden or throttled.
        if (!state.running || (expanded && state.revision > revision)) {
          const next = await invoke('meeting:read', key);
          if (!valid) return;
          revision = next.revision;
          writer.publish(next);
          if (!state.running && finished && !next.pendingAudio) setStatus('已补全字幕，可结合笔记重新生成纪要。');
        }
        if (expanded || !state.running) setLive(state);
        setError('');
        if (!state.running) return;
      } catch {
        if (!valid) return;
        setError('字幕暂时无法刷新，正在重试。');
      }
      timer = setTimeout(poll, 850);
    }
    void poll();
    return () => { valid = false; clearTimeout(timer); };
  }, [busy, running, finished, expanded, meeting?.id, roomId]);

  async function run(operation, { stopFirst = false } = {}) {
    if (busy || locked.current) return;
    locked.current = true;
    setBusy(true); setError(''); setStatus('');
    try { await operation(stopFirst ? null : await writer.flush()); }
    catch (failure) { setError(message(failure)); }
    finally { locked.current = false; setBusy(false); }
  }
  function select(id) {
    if (id === meeting?.id || running) return;
    run(async () => display(...await load(id)));
  }
  function remember(next) {
    const { id, title, startedAt, endedAt } = next;
    setHistory(previous => [{ id, title, startedAt, endedAt }, ...previous.filter(item => item.id !== id)]);
  }
  function editNotes(value) {
    setNotes(value);
    writer.edit(value, title.trim() || defaultTitle());
  }
  const importCursor=useRef(null);
  function append() {
    run(async () => {
      const cues = parseCaptions(raw, source);
      let current = await writer.ensure(title.trim() || defaultTitle());
      const prior=importCursor.current;
      let offset=prior?.id===current.id && prior.raw===raw && prior.source===source ? prior.offset : 0;
      let skipped=0;
      for (const batch of captionBatches(cues.slice(offset))) {
        current=await invoke('meeting:append', { ...identifier(current), cues:batch });
        writer.publish(current);
        skipped+=Math.max(0,batch.length-current.added);
        offset+=batch.length;
        importCursor.current={id:current.id,raw,source,offset};
        if (offset<cues.length) setStatus('已处理 '+offset+' / '+cues.length+' 条字幕，重试将从此处继续');
      }
      importCursor.current=null;
      setRaw(''); setImporting(false);
      setStatus(skipped?'已跳过'+skipped+'条重复字幕':'已处理 '+cues.length+' 条字幕');
    });
  }
  function remove() {
    run(async current => {
      await invoke('meeting:delete', identifier(current));
      const rest = history.filter(item => item.id !== meeting.id);
      setHistory(rest);
      display(...await load(rest.find(item => item.endedAt === null)?.id));
      setStatus('已删除会议');
    });
  }
  function rename(speakerId, name) {
    run(async () => {
      const next = await invoke('meeting:renameSpeaker', { roomId, meetingId: meeting.id, speakerId, name });
      writer.publish(next); setMinutes(next.minutes);
    });
  }
  function sendMinutes() {
    if (sent || dirtyMinutes || !finished || !selected) return;
    run(async current => {
      const result = await dispatchMeeting(invoke, { roomId, meeting: current, target: selected, recipients: people });
      setSent(true);
      setStatus(result === 'sent' ? '纪要已发送到会话' : '本场纪要已发送过');
    });
  }
  function publish(group, employeeId) {
    run(async current => {
      const result = await invoke('meeting:publish', { ...identifier(current), projectId: group, ...(employeeId && { employeeId }) });
      setStatus(result.recorded ? (employeeId ? '本场会议已在该群派活' : '纪要已发到该群')
        : employeeId ? '已发群并派活' : '纪要已发群');
    });
  }
  function startCapture() {
    run(async () => {
      setStarting(true);
      try {
        const { id } = await writer.ensure(title.trim() || defaultTitle());
        setImporting(false);
        const key = { roomId, id };
        const state = live ?? await invoke('meeting:poll', key);
        if (!state.available || state.running) { setLive(state); return; }
        capture.reset(id);
        setLive(await invoke('meeting:live', { ...key, local: mic, remote: system }));
      } finally { setStarting(false); }
    });
  }
  async function finish(current) {
    if (!current.timeline.length && !current.notes.trim()) {
      setStatus('请先写下笔记或添加字幕。');
      return;
    }
    setStatus('正在生成纪要…');
    const next = await invoke('meeting:finish', identifier(current));
    if (current.endedAt === null) remember(next);
    display(next);
  }
  function stopCapture(generate = false) {
    run(async () => {
      const key = { roomId, id: meeting.id };
      setStatus('正在保存最后一段字幕…');
      const state = await capture.stop(key);
      if (state.running) { setStatus('录音仍在停止中，请稍后重试。'); return; }
      setLive(state);
      await writer.flush();
      const current = await invoke('meeting:read', key);
      writer.publish(current);
      setStatus('');
      if (generate && !current.pendingAudio && !state.failed && !state.reason) await finish(current);
    }, { stopFirst: true });
  }
  function retryAudio() {
    run(async current => {
      capture.reset(current.id);
      setLive(await invoke('meeting:retry', { roomId, id: current.id }));
    });
  }
  async function cancelAudio() {
    const key = {roomId, id:meeting.id};
    try {
      const state = await invoke('meeting:cancel', key);
      setLive(state);
      writer.publish(await invoke('meeting:read', key));
    } catch (failure) { setError(message(failure)); }
  }

  const hasCaptions = timeline.length > 0;
  const canGenerate = hasCaptions || !!notes.trim();
  const regenerateHint = dirtyMinutes ? '请先保存纪要修改' : !canGenerate ? '请先补充笔记' : '根据当前笔记和字幕替换原纪要';
  const pendingInput = Boolean(raw.trim());
  const recordingDisabled = busy || (!mic && !system) || pendingInput || live?.available === false;
  const mini = active && running && !live.retrying && <MeetingMiniBar meeting={meeting} startedAt={live.startedAt} expanded={expanded}
    toggle={expanded ? onClose : onExpand} stop={() => stopCapture()} busy={busy}/>;
  const slot = typeof document !== 'undefined' && document.getElementById('meeting-companion-slot');
  const notesEditor = <NotesEditor {...{ notes, busy }} saved={meeting ? notes === meeting.notes : !notes.trim()} error={noteError}
    edit={editNotes} persist={writer.persist}>
    {finished && <div className="meeting-footer">
      <button className="primary-button" title={regenerateHint} disabled={busy || dirtyMinutes || !canGenerate}
        onClick={() => run(finish)}>结合笔记重新生成纪要</button>
      {(dirtyMinutes || !canGenerate) && <small className="muted">{regenerateHint}</small>}
    </div>}
  </NotesEditor>;
  const header = <MeetingHeader key={meeting?.id} {...{ meeting, title, setTitle, history, busy, running, select, remove }}
    loadMore={more && (() => run(async () => {
      const result = await invoke('meeting:list', { roomId, offset: history.length });
      setHistory(old => [...old, ...result.items]); setMore(result.more);
    }))}/>;
  return <>
    {slot && mini ? createPortal(mini, slot) : mini}
    {expanded && <ChatDrawer className="meeting-drawer" title="会议记录" header={header} onClose={onClose}>
      <div className="meeting-layout">
        {live?.retrying ? null : finished ? <MeetingTabs tab={tab} switchTab={next => { writer.persist(); setTab(next); }}/> :
          <div className="meeting-controls">
            {running ? <>
              <span className="meeting-elapsed" aria-label="录音时长"><i className="meeting-dot" aria-hidden="true"/>
                <Elapsed startedAt={live.startedAt ?? meeting.startedAt}/></span>
              <button className="primary-button" disabled={busy} onClick={() => stopCapture(true)}><Icon name="stop" size={16}/>停止并生成纪要</button>
              <button className="quiet-button" disabled={busy} onClick={() => stopCapture()}>仅停止</button>
            </> : <>
              {canGenerate && <button className="primary-button" disabled={busy || pendingInput} onClick={() => run(finish)}>生成纪要</button>}
              <button className={canGenerate ? 'quiet-button' : 'primary-button'} disabled={recordingDisabled} onClick={startCapture}>
                {!canGenerate && <Icon name="mic" size={16}/>}{starting ? '正在启动…' : hasCaptions ? '继续录音' : '开始录音'}
              </button>
              <AudioSwitch value={mic} onChange={setMic} disabled={busy}>麦克风</AudioSwitch>
              <AudioSwitch value={system} onChange={setSystem} disabled={busy}>系统声音</AudioSwitch>
              <button className="text-button" disabled={busy} aria-expanded={importing} onClick={() => setImporting(!importing)}>
                {importing ? '收起导入' : '导入字幕'}
              </button>
            </>}
          </div>}
        {running && (live.retrying || live.engine === 'cloud') && <div className="row wrap">
          <small className="muted">{live.retrying ? (live.engine === 'cloud' ? '正在重试云端转写' : '正在本机补录字幕') : '云端转写中'}</small>
          <button className="text-button" onClick={cancelAudio}>{live.retrying ? '取消重试' : '停止录音并取消转写'}</button>
        </div>}
        {!running && meeting?.pendingAudio > 0 && <div className="row wrap">
          <small className="meeting-warning">本机保留了 {meeting.pendingAudio} 段未转写音频。可在「会议与语音」切换为本机识别。</small>
          <button className="secondary-button" disabled={busy} onClick={retryAudio}>按当前设置重试转写</button>
        </div>}
        {!finished && !running && importing && <CaptionInput {...{busy, raw, setRaw, source, setSource, append}}
          chooseFile={file => run(async () => setRaw(await readCaptionFile(file)))}/>}
        {!finished && !running && !importing && pendingInput && <small className="muted">请先添加或清空待导入的字幕。</small>}
        {!finished && !running && !mic && !system && <small className="muted">录音需开启至少一个声音来源。</small>}
        {live?.available === false && <small className="muted">当前设备不支持录音，请导入字幕。</small>}
        {live?.droppedFrames > 0 && <small className="meeting-warning" role="status">
          转写积压，已丢弃 {live.droppedFrames} 帧音频，部分字幕可能缺失。
        </small>}
        {guidance.map(text => <small className="meeting-warning" role="status" key={text}>{text}</small>)}
        {live?.failed && !guidance.length && <small className="error">录音已中断，请检查音频设备后重试。</small>}
        {error && <div className="row"><span role="alert" className="error">{error}</span>
          {!meeting && <button className="text-button" disabled={busy} onClick={() => setReload(value => value + 1)}>重试</button>}
        </div>}
        {!error && <MeetingStatus status={status} generatedBy={tab === 'minutes' ? meeting?.generatedBy : null} generationError={tab === 'minutes' && meeting?.generationError}/>}
        {!finished ? <div className="meeting-split" data-collapsed={collapsed}>
          {notesEditor}
          <LiveTranscript key={meeting?.id} {...{timeline, live, collapsed, busy, rename}} toggle={() => setCollapsed(value => !value)}/>
        </div> : <div className="meeting-page" id="meeting-content" role="tabpanel" aria-labelledby={'meeting-' + tab}>
          {tab === 'notes' ? notesEditor : tab === 'minutes' ? <div className="meeting-content">
            <textarea aria-label="会议纪要" disabled={busy} value={minutes}
              onBlur={writer.persist} onChange={event => { setMinutes(event.target.value); writer.editMinutes(event.target.value); setStatus(''); }}/>
            <div className="meeting-footer">
              <button className="quiet-button" disabled={busy || !minutes.trim()}
                onClick={() => run(async () => { await copyText(minutes); setStatus('已复制纪要'); })}>复制纪要</button>
              <button className={dirtyMinutes ? 'primary-button' : 'secondary-button'}
                disabled={busy || !dirtyMinutes || !minutes.trim()} title={!dirtyMinutes ? '纪要已保存' : undefined} onClick={() => run(() => setStatus('纪要已保存'))}>保存修改</button>
              <button className={!dirtyMinutes && (!people.length || sent) ? 'primary-button' : 'quiet-button'}
                title={regenerateHint} disabled={busy || dirtyMinutes || !canGenerate}
                onClick={() => run(finish)}>重新生成纪要</button>
              {roomId.startsWith('private:') && !!people.length && !sent && <>
                <CustomSelect compact label="选择员工" placeholder="选择员工" value={selected} disabled={busy}
                  options={people.map(person => ({ value: person.id, label: person.name }))} onChange={setTarget}/>
                <button className={dirtyMinutes ? 'secondary-button' : 'primary-button'} disabled={busy || dirtyMinutes || !selected || !minutes.trim()}
                  title={dirtyMinutes ? '请先保存修改' : undefined} onClick={sendMinutes}>发送到会话</button>
              </>}
              {sent && <small className="muted">已发送到会话</small>}
            </div>
            <MeetingDispatch key={meeting.id} {...{ roomId, projects, employees, publish }} busy={busy || !minutes.trim()}/>
          </div> : <div className="meeting-content">
            {dirtyMinutes && <small className="muted">请先保存纪要修改，再为发言人改名。</small>}
            <Timeline key={meeting.id} historical {...{timeline, live, rename, busy}} disabled={busy || dirtyMinutes}/>
          </div>}
        </div>}
      </div>
    </ChatDrawer>}
  </>;
}
