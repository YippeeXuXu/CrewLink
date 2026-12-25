import { InfoTip } from './components/InfoTip.jsx';
import CommandJob from './components/CommandJob.jsx';
import { fileTarget, openDocument, ProjectFileMenu } from './DocumentActions.jsx';
import { messageFileReferences } from './message-references.js';
import { deliveredPaths } from '../../packages/shared/delivery-reference.js';
import { useLayoutEffect, useEffect, useRef, useState } from 'react';
import { recommendedIds } from '../../packages/shared/choice.js';
import { LOCAL_TOOL_LABELS, toolStatusLabel } from '../../packages/shared/tool-status.js';
import { invoke, isDesktop } from './api.js';
import { CustomSelect } from './components/Select.jsx';
import { Avatar, Icon, Modal, toolLabel as baseToolLabel, errorText } from './ui.jsx';
import Markdown from './components/Markdown.jsx';
import { transferNote, fileSize, formatShortTime } from './presentation.js';
import { authorOf, highlightedParts, quoteExcerpt, roomOf } from './chat-state.js';
import { searchPreviewText } from '../../packages/shared/search-preview.js';
import { useDeliveryActions, messageActions, ActionCards } from './DeliveryMessage.jsx';

const operationLabels = { ...LOCAL_TOOL_LABELS, propose_memory:'建议记忆', delegate_review:'独立复核',
  crewlink_delete_employee:'删除员工',crewlink_remove_project_member:'移出项目',crewlink_dissolve_project:'解散项目',
  local_read:'查阅本机资料',local_task:'执行项目任务',web_read:'查阅网页',read_local_document:'查阅本机资料',
  run_shell:'执行项目任务',web_fetch:'查阅网页',web_search:'搜索公开网页',mcp_read:'查阅外部服务',mcp_write:'调用外部工具',  crewlink_plan_team:'确认组队安排', crewlink_propose_team_setup:'确认组队安排', crewlink_update_project:'修改项目群', crewlink_update_employee:'修改员工', crewlink_batch_update_employees:'批量配置员工',  read_public_github: '查阅公开资料', business_catalog: '查看应用结构', business_draft: '起草业务应用' };
const toolLabel = name => Object.hasOwn(operationLabels, name) ? operationLabels[name] : baseToolLabel(name);

export function AttachmentCard({ attachment, roomId, onRemove, compact = false, lazy = !compact, onOpen, draftImage, sentImage, children }) {
  const [url, setUrl] = useState(''), [error, setError] = useState(''), [open, setOpen] = useState(false);
  const card = useRef();
  useEffect(() => {
    let live = true, observer;
    setUrl(''); setError('');
    if (attachment.transferStatus || attachment.kind !== 'image') return;
    const load = () => invoke('attachment:readPreview', { roomId, attachmentId: attachment.id }).then(result => {
      if (live && /^data:image\/(png|jpeg|webp|gif|bmp);base64,/i.test(result.dataUrl)) setUrl(result.dataUrl);
    }).catch(() => { if (live) setError('图片预览暂不可用'); });
    // Drafts need an immediate preview. Avoid pulling an entire room's image
    // bytes through IPC before any of its historical cards are on screen.
    if (!lazy || !card.current || typeof IntersectionObserver === 'undefined') void load();
    else {
      observer = new IntersectionObserver(entries => {
        if (live && entries.some(entry => entry.isIntersecting)) { observer.disconnect(); void load(); }
      }, { rootMargin:'400px' });
      observer.observe(card.current);
    }
    return () => { live = false; observer?.disconnect(); };
  }, [attachment.id, attachment.kind, attachment.transferStatus, roomId, lazy]);
  if (attachment.transferStatus) return <span className="message-file">
    <Icon name={attachment.kind === 'image' ? 'image' : 'file'} size={18} />
    <span className="attachment-info">{attachment.name}<small>{transferNote[attachment.transferStatus]}</small></span>
  </span>;
  if (draftImage && attachment.kind==='image') {
    return <div className="draft-image" ref={card}>
      <div className="draft-image-preview">
        {url ? <img src={url} alt={attachment.name} draggable={false}/> : <Icon name="file" size={18}/>}
      </div>
      {onRemove && <button type="button" className="icon-button draft-image-remove" aria-label={'移除附件 '+attachment.name}
        onClick={onRemove}><Icon name="close" size={14}/></button>}
      {error && <small className="attachment-error">{error}</small>}
    </div>;
  }
  if (sentImage) {
    return <>
      <button className="sent-image" ref={card} type="button" aria-label={'查看'+attachment.name}
        onClick={() => url ? setOpen(true) : onOpen?.()}>
        {url ? <img decoding="async" src={url} alt={attachment.name}/> : error || <Icon name="file" size={22}/>}
      </button>
      {open && <Modal title={attachment.name} wide onClose={() => setOpen(false)}>
        <img className="attachment-full-image" src={url} alt={attachment.name}/>
        {children}
      </Modal>}
    </>;
  }
  const note = (attachment.ocrLanguageMissing ? '请在 Windows 语言设置中安装简体中文光学字符识别包' : attachment.extractionStatus === 'unavailable' && attachment.kind !== 'image'
    ? attachment.extractionError || '已保存原件，暂不可预览'
    : !compact && ({unavailable:'正文未能提取', unsupported:'暂不支持读取正文', truncated:'正文已截取'})[attachment.extractionStatus]);
  const content = <><span className="attachment-art">{url ? <img loading="lazy" decoding="async" src={url} alt="" /> : <Icon name="file" size={22} />}</span><span className="attachment-info"><strong title={attachment.name}>{attachment.name}</strong><small>{fileSize(attachment.size)}{note && ` · ${note}`}</small></span></>;
  return <><div ref={card} className={`attachment-card ${compact ? 'compact' : 'ui-card'}`}>
    {!attachment.transferStatus && (url || onOpen) ? <button className="attachment-open" onClick={() => url ? setOpen(true) : onOpen?.()} aria-label={`查看${attachment.name}`}>{content}</button> : <div className="attachment-open">{content}</div>}
    {onRemove && <button type="button" className="icon-button" aria-label={`移除附件 ${attachment.name}`} onClick={onRemove}><Icon name="close" size={14} /></button>}
    {error && <small className="attachment-error">{error}</small>}
  </div>{open && <Modal title={attachment.name} wide onClose={() => setOpen(false)}><img className="attachment-full-image" src={url} alt={attachment.name} /></Modal>}</>;
}

function MemoryGroup({ message, section, items }) {
  const [loaded, setLoaded] = useState(null), [error, setError] = useState('');
  if (!items.length) return null;
  const { roomId, messageId } = message;
  const render = ({ source, title, text }, index) => <div className="trace-memory" key={index}>
    <strong>{source}</strong> {title && title !== text && <span>{title} · </span>}{text ?? '原记录已修改或移除'}
  </div>;
  if (!messageId && section === 'recalled') return items.map(render);
  async function toggle(event) {
    if (!messageId || !event.currentTarget.open) return;
    setLoaded(null); setError('');
    try { setLoaded(await invoke('chat:trace', { roomId, messageId, section })); }
    catch (failure) { setError(errorText(failure)); }
  }
  return <details onToggle={toggle}>
    <summary>{section === 'fixed' ? '固定记忆' : '找到相关记忆'} {items.length} 条</summary>
    {!messageId ? items.map(render) : loaded ? loaded.map(render) : <small>{error || '正在读取…'}</small>}
  </details>;
}

const entryStatus = { injected: '已参考', truncated: '已参考部分内容', skipped: '本次未使用', empty: '未设置' };
function ContextManifest({ entries, budget }) {
  return <details className="trace-manifest">
    <summary>本次参考的资料</summary>
    {(budget?.reduced || budget?.toolHistoryCompacted) && <p className="trace-memory">已自动整理前文</p>}
    {entries.map(row => <div key={row.key} className="trace-entry" data-status={row.status}>
      <span>{row.label}{row.input === 'ocr' && ' · 图片识别'}</span>
      <span>{entryStatus[row.status]}</span>
    </div>)}
  </details>;
}

export function ToolInventory({trace, caption='本次请求'}) {
  if (!trace?.toolNames) return null;
  const label = name => name==='run_shell' && trace.assignment==='direct' ? '执行本机任务' : toolLabel(name);
  const names = [...new Set(trace.toolNames.map(label))];
  const assignment = {direct:'本人交办',delegated:'同事委派',review:'复核',external:'外部协作'}[trace.assignment];
  const missing = ['list_project_files','read_project_file','write_project_file','create_deliverable','run_shell']
    .filter(tool=>!trace.toolNames.includes(tool)).map(label);
  return <details className="tool-inventory">
    <summary>{caption}的工具{assignment && ' · '+assignment}</summary>
    <p>已提供 · {names.join('、') || '无'}</p>
    {!!missing.length && <p>未提供 · {missing.join('、')}</p>}
  </details>;
}

function ContextTrace({ message }) {
  const { recentCount = 0, fixedCount = 0, items = [], windowLimited, entries, window: budget } = message.contextTrace;
  return <>
    <div className="trace-step"><span>近期对话 {recentCount} 条</span>
      {(!message.messageId || items.length === fixedCount) && <small>找到相关记忆 {items.length - fixedCount} 条</small>}
    </div>
    {entries?.length ? <ContextManifest entries={entries} budget={budget} /> :
      windowLimited && <small className="muted">已自动整理前文。</small>}
    {!!message.contextTrace.steeringMessageIds?.length && <p className="trace-memory">本次请求已带入 {message.contextTrace.steeringMessageIds.length} 条引导</p>}
    <ToolInventory trace={message.contextTrace}/>
    <MemoryGroup message={message} section="recalled" items={items.slice(fixedCount)} />
    <MemoryGroup message={message} section="fixed" items={items.slice(0, fixedCount)} />
  </>;
}

function ChoiceReview({ message }) {
  const [loaded, setLoaded] = useState(null), [error, setError] = useState('');
  const rows = loaded;
  async function toggle(event) {
    if (!event.currentTarget.open || loaded?.length === message.choiceCount) return;
    setError('');
    try { setLoaded(await invoke('chat:trace', { roomId:message.roomId, messageId:message.messageId, section:'choices' })); }
    catch (failure) { setError(errorText(failure)); }
  }
  return <details className="choice-review" onToggle={toggle}>
    <summary>已回答提问</summary>
    {rows ? rows.map(({ question, answer }, index) => <div className="trace-memory" key={index}>
      <strong>{question}</strong><br/>{answer}
    </div>) : <small>{error || '正在读取…'}</small>}
  </details>;
}

export function TraceContent({ message: summary }) {
  const [detail, setDetail] = useState(null), [error, setError] = useState('');
  const { roomId, messageId, hasProcess } = summary;
  useEffect(() => {
    if (!hasProcess) return;
    let live = true;
    invoke('chat:trace', { roomId, messageId, section: 'process' }).then(
      value => { if (live) setDetail(value); }, failure => { if (live) setError(errorText(failure)); });
    return () => { live = false; };
  }, [roomId, messageId, hasProcess]);
  const message = detail ? { ...summary, ...detail } : summary;
  return <div className="trace-content inset-card inset-rows">
    {message.contextTrace && <ContextTrace message={message} />}
    {hasProcess && !detail && <small>{error || '正在读取…'}</small>}
    {message.thinking && <Markdown text={message.thinking} />}
    {(message.process ?? []).map((entry, i) => {
      if (entry.toolName === 'ask_user_choice' && !entry.isError) return null;
      if (['delegate_work','ask_back','answer_work'].includes(entry.toolName) && !entry.isError) {
        const args = message.toolCalls?.find(call => call.id === entry.callId && call.name === entry.toolName)?.arguments;
        if (args) return <div className="trace-memory" key={entry.callId ?? i}>
          <strong>{args.kind === 'review' ? '请同事复核' : toolLabel(entry.toolName)}
            {entry.result?.details?.employeeName && ' · ' + entry.result.details.employeeName}</strong>
          {[[null,args.task ?? args.question ?? args.answer],['材料',args.materials],['版本',args.version],['验收要求',args.criteria]]
            .map(([label,value]) => typeof value === 'string' && <div key={label ?? 'task'}>{label && label + ' · '}{value}</div>)}
        </div>;
      }
      if (entry.toolName === 'run_shell' && entry.result?.details?.jobId)
        return <CommandJob key={entry.callId} roomId={roomId} runId={message.runId} callId={entry.callId} jobId={entry.result.details.jobId}/>;
      if (['web_fetch','web_search','mcp_read','mcp_write'].includes(entry.toolName) && entry.result?.details?.reason)
        return <div className="trace-memory" key={entry.callId ?? i}><strong>{toolLabel(entry.toolName)} · {toolStatusLabel(entry)}</strong>
          <div>{entry.result.details.reason}</div></div>;
      return <div className="trace-step" key={entry.callId ?? i}><span>{toolLabel(entry.toolName)}</span><small>{toolStatusLabel(entry)}</small></div>;
    })}
    {!message.process?.length && (message.toolCalls ?? []).map((entry, i) => <div className="trace-step" key={entry.id ?? i}>{toolLabel(entry.name)}</div>)}
    {Object.entries(message.tools ?? {}).map(([id, entry]) => <div className="trace-step" key={id}><span>{toolLabel(entry.name)}</span><small>{entry.status}</small></div>)}
    {!hasProcess && !message.contextTrace && !message.thinking && !message.process?.length && !message.toolCalls?.length && !Object.keys(message.tools ?? {}).length && <p className="muted">正在准备回复</p>}
  </div>;
}
function MessageMenu({ point, close, groups }) {
  const menu = useRef(null);
  useLayoutEffect(() => {
    const node = menu.current;
    node.showPopover();
    const { width, height } = node.getBoundingClientRect();
    node.style.left = Math.max(8, Math.min(point.x, window.innerWidth - width - 8)) + 'px';
    node.style.top = Math.max(8, Math.min(point.y, window.innerHeight - height - 8)) + 'px';
    node.querySelector('button')?.focus({ preventScroll: true });
    const outside = event => { if (!node.contains(event.target)) close(null); };
    const dismiss = () => close(null);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
    };
  }, [point, close]);
  function keys(event) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.stopPropagation();
      if (event.key === 'Escape') event.preventDefault();
      point.trigger.focus({ preventScroll: true });
      close(null);
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [...menu.current.querySelectorAll('button')];
    const next = items.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1);
    items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (next + items.length) % items.length].focus();
  }
  return <div ref={menu} popover="manual" role="menu" aria-label="消息操作" className="message-menu" onKeyDown={keys}
    onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}>
    {groups.map(group => group.filter(Boolean)).filter(group => group.length).map(group =>
      <div role="group" key={group[0][0]}>{group.map(([label, action]) =>
        <button type="button" key={label} role="menuitem" tabIndex={-1} onClick={() => {
          close(null); point.trigger.focus({ preventScroll: true }); return action();
        }}>{label}</button>)}</div>)}
  </div>;
}

export function MessageText({ text, highlighted, actions, initiallyExpanded = false }) {
  const content = useRef();
  const [long, setLong] = useState(false);
  // A new reply starts open. Its own state survives the next message and manual folding.
  const [expanded, setExpanded] = useState(initiallyExpanded);
  useLayoutEffect(() => {
    const node = content.current;
    const measure = () => setLong(node.scrollHeight > 600);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [text]);
  useLayoutEffect(() => { if (highlighted) setExpanded(true); }, [highlighted]);
  return <>
    <div ref={content} className={long && !expanded ? 'message-text collapsed' : 'message-text'}
      onFocus={() => setExpanded(true)}><Markdown text={text} actions={actions} /></div>
    {long && <button type="button" className="message-expand" aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '展开全文'}</button>}
  </>;
}

export function Message({ references, onAuthor, grouped, initiallyExpanded, message, data, external, onQuote, onJump, onPin, pinned, onEdit, onDiscuss, onRetry, onResume, onSelect, onForward, downloadBlocked, selected, onDeliveryOpen, onAction, notify, streaming = false, highlighted }) {
  const [trace, setTrace] = useState(false), [point, setPoint] = useState(null), article = useRef();
  const { run } = useDeliveryActions(message, article, notify);
  const { text, cards } = messageActions(message);
  if (streaming || (!text && !message.attachments?.length && !cards.length)) return null;
  const paths = deliveredPaths(message);
  const author = authorOf(message, data), hasTrace = Boolean(message.hasProcess || message.contextTrace || message.thinking || message.process?.length || message.toolCalls?.length);
  const selecting = selected !== undefined, canExport = !downloadBlocked && Boolean(text?.trim());
  function openMenu(event) {
    if (event.target.closest('dialog')) return;
    event.preventDefault();
    if (selecting) return;
    const selection = window.getSelection()?.toString();
    const text = selection?.trim() ? selection : '';
    const keyboard = event.type === 'keydown';
    const rect = keyboard && article.current.getBoundingClientRect();
    setPoint({ text, trigger: article.current, x: keyboard ? rect.left : event.clientX, y: keyboard ? rect.top : event.clientY });
  }
  const identity = <Avatar {...author} size={32} />;
  const attachments = (message.attachments ?? []).map(item => downloadBlocked ? {...item,transferStatus:'restricted'} : item);
  const files = attachments.filter(item => item.kind !== 'image' || item.transferStatus);
  const images = attachments.filter(item => item.kind === 'image' && !item.transferStatus);
  const targets = files.map(file=>({kind:'attachment',roomId:message.roomId,messageId:message.messageId,
    attachmentId:file.id,name:file.name,size:file.size,transferStatus:file.transferStatus,...(file.versionId && {versionId:file.versionId})}));
  const matchFile = messageFileReferences(message,paths,targets,external);
  function open(target) {
    if ((downloadBlocked && (target.attachmentId || target.relPath || target.receiptId)) || target.transferStatus) return;
    if (target.receiptId) return openDocument(target,notify);
    if (target.attachmentId || !references?.open) return onDeliveryOpen?.(target);
    return references.open(target.relPath ? {...target, messageId:message.messageId} : target);
  }
  async function download(target) {
    if (downloadBlocked || target.transferStatus || target.receiptId) return;
    try {
      const input = fileTarget(target);
      const { versionId } = await invoke('delivery:resolve', input);
      const result = await invoke('delivery:save', { ...input, versionId });
      if (!result.cancelled) notify?.('文件已保存');
    } catch (error) { notify?.(errorText(error)); }
  }
  function attachment(target) {
    const key = target.receiptId ?? target.relPath ?? target.attachmentId;
    const blocked = downloadBlocked || target.transferStatus;
    const size = target.size ?? (target.relPath && message.process?.find(step =>
      step.result?.details?.relPath === target.relPath)?.result.details.size);
    const note = blocked ? transferNote[downloadBlocked ? 'restricted' : target.transferStatus] : '';
    if (target.receiptId && !blocked) return <span className="message-file" key={key}>
      <Icon name="file" size={20} />
      <button type="button" className="message-reference" onClick={()=>open(target)}>{target.name}</button>
      {!selecting && <ProjectFileMenu {...target} notify={notify} triggerContent={<Icon name="chevron" size={14} />} />}
    </span>;
    return <span className="message-file" key={key}>
      <Icon name="file" size={20} />
      <span className="attachment-info">
        {blocked ? target.name : <button type="button" className="message-reference" onClick={()=>open(target)}>{target.name}</button>}
        {(Number.isFinite(size) || note) && <small>{[fileSize(size),note].filter(Boolean).join(' · ')}</small>}
      </span>
      {!blocked && !selecting && <>
        <button type="button" className="text-button" onClick={() => download(target)}>下载</button>
        <ProjectFileMenu {...target} triggerContent={<Icon name="chevron" size={14} />} notify={notify} onQuote={versionId=>onQuote(message,{...target,versionId})}/>
      </>}
    </span>;
  }
  function remaining(used) {
    const rest = targets.filter(target=>!used?.has(target));
    return rest.length ? <div className="message-files">{rest.map(attachment)}</div> : null;
  }
  const receipts = message.process?.filter(step => ['crewlink_plan_team','crewlink_propose_team_setup'].includes(step.toolName) && step.result?.details?.summary);
  const separateFiles = Boolean(text && !message.replyTo && !images.length && !receipts?.length &&
    (files.length || paths.length || message.process?.some(step => step.fileReceipt)));
  const fileActions = {
    separateFiles,
    open, attachment, remaining,
    match(value,start) {
      const file = matchFile(value,start);
      if (file) return file;
      const match = references?.match(value,start);
      if (match?.target.employeeId || match?.target.projectId) return match;
    },
  };
  const copyPlain = () => run('copy', 'plain');
  const prose = text && <MessageText text={text} highlighted={highlighted} actions={fileActions} initiallyExpanded={initiallyExpanded} />;
  const body = <>
    {separateFiles ? prose : (text || message.attachments?.length > 0 || message.replyTo) && <div className="bubble">
      {message.replyTo && <div className="message-quote"><button className="text-button" onClick={() => onJump(message.replyTo.messageId)} title="定位引用的消息">{message.replyTo.senderName}</button><Markdown text={quoteExcerpt(message.replyTo.excerpt)} /></div>}
      {receipts?.map(step =>
        <p className="visibility-hint" key={step.callId}>组队回执 · {step.result.details.summary}</p>)}
      {prose}
      {!text && remaining()}
      {!!images.length && <div className="message-attachments">{images.map(attachment => {
        const target = {roomId:message.roomId,messageId:message.messageId,kind:'attachment',attachmentId:attachment.id};
        return <AttachmentCard key={attachment.id} sentImage attachment={attachment} roomId={message.roomId}
          onOpen={onDeliveryOpen ? () => onDeliveryOpen(target) : undefined}>
          {!selecting && <ProjectFileMenu {...target} notify={notify} onQuote={versionId => onQuote(message,{...target,versionId})} />}</AttachmentCard>;
      })}</div>}
    </div>}
    {!!message.choiceCount && <ChoiceReview key={message.choiceCount} message={message} />}
    {message.failures?.map(failure=><div className="message-failure" key={failure.runId} role="status">
      <span className="error">{data.employees.find(person=>person.id===failure.employeeId)?.name ?? '员工'}未完成 · {failure.reason}</span>
      {!selecting && onResume && <>
        {failure.canContinue && <button className="text-button" onClick={()=>onResume(message,failure)}>继续完成</button>}
        <button className="text-button" title="在单独讨论中仅重新生成文字答复" onClick={()=>onResume(message,failure,true)}>重新回答</button>
      </>}
    </div>)}
    <ActionCards cards={cards} onAction={onAction} notify={notify} />
    {!selecting && !author.mine && hasTrace && <div className="message-actions" role="group" aria-label="消息操作">
      <button type="button" onClick={() => setTrace(true)}><Icon name="chevron" size={12} />过程</button>
    </div>}
  </>;
  return <article ref={article} tabIndex={selecting ? -1 : 0} aria-haspopup={selecting ? undefined : 'menu'} data-message-id={message.messageId}
    aria-label={author.name}
    className={`message ${grouped ? 'grouped ' : ''}${author.mine ? 'mine' : ''} ${highlighted ? 'message-highlight' : ''}${selecting ? ' selecting' : ''}${selected ? ' selected' : ''}`}
    onContextMenu={openMenu} onKeyDown={event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openMenu(event);
    }} onClick={selecting ? () => onSelect(message.messageId) : undefined}>
    {selecting && <button type="button" role="checkbox" aria-checked={selected} className="message-check"
      aria-label={`选择${author.name}的消息：${(message.text || message.attachments?.[0]?.name || cards[0]?.name || '').slice(0, 36)}`}>
      {selected && <Icon name="check" size={14} />}</button>}
    {onAuthor && author.id && !author.mine && !selecting
      ? <button type="button" className="message-author" aria-label={`查看${author.name}的资料`} onClick={() => onAuthor(author.id)}>{identity}</button>
      : <div className="message-author">{identity}</div>}
    <div className="message-content" inert={selecting || undefined}>
      <small className="message-sender" title={author.name}>{author.name}</small>
      {body}
    </div>
    {point && !selecting && <MessageMenu point={point} close={setPoint} groups={[
      [point.text && ['复制选中文字', () => run('selection', point.text)], ['复制', copyPlain], onQuote && ['引用', () => onQuote(message)], onForward && ['转发', () => onForward(message.messageId)]],
      [canExport && ['复制富文本', () => run('copy', 'rich')], canExport && ['导出为 Word', () => run('export', 'docx')],
        canExport && ['导出为 PDF', () => run('export', 'pdf')]],
      [onDiscuss && ['单独讨论', () => onDiscuss([message])], onSelect && ['多选消息', () => onSelect(message.messageId)]],
      [onEdit && ['编辑重发', () => onEdit(message)], onRetry && ['重试', () => onRetry(message, false)],
        onRetry && ['换模型重试', () => onRetry(message, true)], onPin && [pinned ? '取消置顶' : '置顶消息', () => onPin(message.messageId)]],
    ]} />}
    {trace && <Modal title={`${author.name}的处理过程`} onClose={() => setTrace(false)}><TraceContent message={message} /></Modal>}
  </article>;
}

export { default as LiveActivity } from './components/LiveActivityPopover.jsx';

function MemoryCard({ choice, busy, error, finish }) {
  const { scope, content, previous, reason, title } = choice.memoryProposal;
  return <div className="dock-body memory-proposal" aria-busy={busy}>
    <div className="dock-scroll">
      <small>{choice.employeeName} · {{ personal:'个人偏好', company:'公司知识', project:'项目记忆' }[scope]}</small>
      {previous && <><h4>原记忆{title && title !== previous && ' · ' + title}</h4><DockText text={previous} /></>}
      <h4>{previous ? '建议改为' : '建议记住'}</h4><DockText text={content} />
      <small>{reason}</small>
    </div>
    <footer className="dock-footer">
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dock-actions">
        {choice.options.slice().reverse().map(option => <button key={option.id} type="button" disabled={busy}
          className={option.id === 'accept' ? 'primary-button' : 'quiet-button'}
          onClick={() => finish({selectedIds:[option.id]})}>{option.label}</button>)}
      </div>
    </footer>
  </div>;
}

function DockText({ text }) {
  const content = useRef();
  const [long, setLong] = useState(false), [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const node = content.current;
    if (open) return;
    const measure = () => setLong(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open, text]);
  return <>
    <div ref={content} className={`dock-copy${open ? ' open' : long ? ' folded' : ''}`}>{text}</div>
    {long && <button type="button" className="text-button dock-details" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? '收起详情' : '展开查看详情'}</button>}
  </>;
}

function pager(index, count, select, unit) {
  if (count < 2) return null;
  const move = offset => select((index + offset + count) % count);
  return <div className="dock-pager">
    <button type="button" className="icon-button" aria-label={`上一${unit}`} onClick={() => move(-1)}><Icon name="chevron" size={12} /></button>
    <small aria-live="polite" aria-label={`第 ${index + 1} ${unit}，共 ${count} ${unit}`}>{index + 1} / {count}{unit === '题' && ' 题'}</small>
    <button type="button" className="icon-button" aria-label={`下一${unit}`} onClick={() => move(1)}><Icon name="chevron" size={12} /></button>
  </div>;
}

function AnswerField({label,value,disabled,onChange,position,remember}) {
  const input = useRef();
  useLayoutEffect(()=>{
    const el = input.current;
    if (position) {
      el.setSelectionRange(position.start,position.end);
      el.scrollTop=position.top;
    }
  },[]);
  const save = ({currentTarget:el})=> {
    if (position?.start!==el.selectionStart || position?.end!==el.selectionEnd || position?.top!==el.scrollTop)
      remember({start:el.selectionStart,end:el.selectionEnd,top:el.scrollTop});
  };
  return <textarea ref={input} rows={2} autoFocus aria-label={label} placeholder={label} value={value} disabled={disabled}
    onChange={event=>onChange(event.target.value)} onSelect={save} onScroll={save}/>;
}

function ChoiceCard({ choice, navigation, collapse, answer = {}, setAnswer, finish, cancel, busy, error }) {
  const batch = choice.questions;
  const questions = batch ?? [choice], page = answer.page ?? 0, question = questions[page];
  const defaults = questions.map(q => ({ selected: recommendedIds(q), custom: '' }));
  const drafts = questions.map((q, index) => ({ ...defaults[index], ...(batch ? answer.answers?.[index] : answer) }));
  const touched = batch ? Object.keys(answer.answers ?? {}).length > 0 : false;
  const canFill = batch && questions.some((_,i)=> !answer.answers?.[i] && defaults[i].selected.length);
  const { selected, custom, supplement = '', writing, adding } = drafts[page], recommended = defaults[page].selected;
  const options = [...question.options].sort((a, b) => Number(recommended.includes(b.id)) - Number(recommended.includes(a.id)));
  const last = page === questions.length - 1;
  const answered = ({ selected, custom, writing }) => selected.length || (writing && custom.trim());
  const valid = last ? drafts.every(answered) : answered(drafts[page]);
  function advance(event) {
    event.preventDefault();
    if (busy || !valid) return;
    if (last) submit(drafts);
    else setAnswer(old => ({ ...old, page: page + 1 }));
  }
  function edit(patch) {
    setAnswer(old => {
      const draft = { ...defaults[page], ...(batch ? old.answers?.[page] : old), ...patch };
      return batch ? { ...old, answers: { ...old.answers, [page]: draft } } : draft;
    });
  }
  function toggle(id) {
    edit(question.multiSelect ? { selected: selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id] }
      : { selected: [id], writing: false });
  }
  function submit(values) {
    if (busy) return;
    const answers = values.map(({ selected, custom, supplement, writing }, i) => ({
      selectedIds: selected, ...(questions[i].allowCustom && { customText: [writing || questions[i].multiSelect ? custom : '', supplement].filter(Boolean).join('\n') }),
    }));
    finish(batch ? { answers } : answers[0]);
  }
  return <form className="choice-card dock-body" aria-busy={busy} onSubmit={advance}>
    <div className="dock-scroll" key={page}>
      <div className="choice-heading">
        <div><DockText text={question.question} /></div>
        <div className="row">{navigation}
          {batch && pager(page, batch.length, next => setAnswer(old => ({ ...old, page: next })), '题')}
          <button type="button" className="quiet-button dock-collapse" aria-expanded="true" aria-label="收起提问" onClick={collapse}><Icon name="chevron" size={14}/></button>
        </div>
      </div>
      <fieldset className="choice-options" disabled={busy}><legend className="sr-only">{question.multiSelect ? '可多选' : '请选择一项'}</legend>
        {options.map((option,index) => <label key={option.id} className={selected.includes(option.id) ? 'selected' : ''}>
          <input name={`choice-${choice.id}-${page}`} type={question.multiSelect ? 'checkbox' : 'radio'} checked={selected.includes(option.id)} onChange={() => toggle(option.id)} />
          <span className="choice-number" aria-hidden="true">{index+1}.</span>
          <span className="choice-label"><strong>{option.label}</strong>{recommended.includes(option.id) && <span className="choice-recommended">推荐</span>}
            {option.description && <small>{option.description}</small>}</span>
          {selected.includes(option.id) && <Icon name="check" size={16}/>}
        </label>)}
      </fieldset>
      {question.allowCustom && <>
        <button type="button" className="text-button choice-write" aria-label="另行输入" disabled={busy} aria-expanded={Boolean(writing)}
          onClick={()=>edit({ writing:true, ...(!question.multiSelect && {selected:[]}) })}><Icon name="edit" size={14}/>另行输入</button>
        {writing && <AnswerField label="自定义回答" value={custom} disabled={busy} onChange={custom=>edit({custom})}
          position={drafts[page].customPosition} remember={customPosition=>edit({customPosition})}/>}
        {(selected.length>0 || adding) && <button type="button" className="text-button" disabled={busy}
          aria-expanded={Boolean(adding)} onClick={()=>edit({adding:!adding})}>补充条件</button>}
        {adding && <AnswerField label="补充条件" value={supplement} disabled={busy} onChange={supplement=>edit({supplement})}
          position={drafts[page].notePosition} remember={notePosition=>edit({notePosition})}/>}
      </>}
    </div>
    <footer className="dock-footer">
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dock-actions">
        <button type="button" className="secondary-button danger-text" disabled={busy} onClick={cancel}>停止本次回复</button>
        {canFill && <button type="button" className="secondary-button" disabled={busy}
          onClick={() => setAnswer(old => ({ ...old, page: questions.length - 1, answers: { ...defaults, ...old.answers } }))}>
          {touched ? '其余用推荐' : '采纳全部推荐'}</button>}
        <button className="primary-button" type="submit" disabled={busy || !valid}>{busy ? '正在提交…' : last ? '提交' : '下一题'}</button>
      </div>
    </footer>
  </form>;
}

export function InteractionDock({ cards, card, expanded, active, focusRequest, returnFocus, selectCard, expand, collapse, answer, setAnswer, employees, busy = false, error, decide, respond, cancel }) {
  const capsule = useRef(), heading = useRef(), focused = useRef(false), lastRequest = useRef(), previousKey = useRef();
  const cardKey = card?.key;
  useEffect(() => {
    const focusedHere = focused.current;
    const requested = focusRequest && lastRequest.current !== focusRequest;
    const changed = cardKey !== previousKey.current;
    previousKey.current = cardKey;
    if (!active) { focused.current = false; return; }
    if (expanded) {
      lastRequest.current = focusRequest;
      heading.current?.focus();
    }
    else if (requested || focusedHere) {
      if (capsule.current) { lastRequest.current = focusRequest; capsule.current.focus(); }
      else if (changed) { focused.current = false; (returnFocus.current?.querySelector?.('textarea') ?? returnFocus.current)?.focus(); }
    }
  }, [cardKey, expanded, focusRequest, active, returnFocus]);
  if (!card) return null;
  const isChoice = card.kind === 'choice';
  const title = isChoice ? (card.question ?? card.questions[0].question).split('\n', 1)[0].slice(0, 160) : card.title ?? toolLabel(card.operation);
  const label = card.memoryProposal ? '记忆建议' : isChoice ? '待选择' : '待审批';
  const panelId = 'chat-confirmation-card';
  const index = cards.findIndex(item => item.key === card.key);
  function keyDown(e) {
    if (!expanded || e.nativeEvent?.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); collapse(); }
    if (e.key === 'Enter' && !e.target.closest('button,textarea')) e.preventDefault();
  }
  return <div className="interaction-dock" onFocusCapture={() => { focused.current = true; }} onBlurCapture={e => {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) focused.current = false;
  }} onKeyDown={keyDown}>
    {!expanded ? <button type="button" ref={capsule} className="dock-capsule" aria-expanded={false} title={title}
      aria-label={`展开${label}：${title}${cards.length > 1 ? `，共 ${cards.length} 项` : ''}`}
      onClick={() => { focused.current = true; expand(); }}>
      <span className="awaiting-mark" aria-hidden="true">{label}</span><span className="dock-title">{title}</span>
      {card.questions?.length > 1 && <small>{card.questions.length} 题</small>}{cards.length > 1 && <small>{cards.length} 项</small>}<Icon name="chevron" size={12} />
    </button> : <section className="dock-panel" id={panelId} aria-labelledby={`${panelId}-heading`}>
      {isChoice && !card.memoryProposal ? <h3 className="sr-only" id={panelId+'-heading'} ref={heading} tabIndex={-1}>{card.employeeName}的提问</h3> :
      <header className="dock-heading"><h3 id={`${panelId}-heading`} ref={heading} tabIndex={-1}>{label}</h3>
        {pager(index, cards.length, next => selectCard(cards[next]), '项待确认')}
        <button type="button" className="quiet-button dock-collapse" aria-expanded={true} aria-controls={panelId} onClick={collapse}>收起<Icon name="chevron" size={12} /></button>
      </header>}
      {isChoice && card.memoryProposal ? <MemoryCard key={card.key} choice={card} busy={busy} error={error} finish={respond} />
        : isChoice ? <ChoiceCard key={card.key} choice={card} collapse={collapse}
          navigation={pager(index,cards.length,next=>selectCard(cards[next]),'项待确认')} answer={answer} setAnswer={setAnswer} busy={busy} error={error} finish={respond} cancel={cancel} /> : <div className="permission-card dock-body" key={card.key} aria-busy={busy}>
        <div className="dock-scroll"><h4>{card.commandInfo ? (card.employeeName ?? '员工')+' 请求执行本机命令' : title} <InfoTip label="授权范围说明"
            text={card.directoryAccess ? '会话授权仅限此员工在该目录及子目录中'+card.directoryAccess+'，退出应用后失效。' :
              `单次允许仅限${card.employeeId ? '此员工' : '此申请人'}本次操作。${card.onceOnly ? '' : '持续允许适用于' + (card.projectScopeLabel ?? '本项目所有员工') + '的同类操作，直至撤销。'}`} /></h4>
          {!card.commandInfo && <DockText text={card.summary ?? `${card.employeeName ?? '员工'}请求${toolLabel(card.operation)}：${card.targetLabel ?? (card.resource === '.' ? '项目目录' : card.resource)}`} />}
          {card.mcpArguments && <div className="approval-details"><strong>调用参数</strong><code>{card.mcpArguments}</code></div>}
          {card.commandInfo && <div className="approval-details">
            <code>{card.commandInfo.line}</code>
            <div>工作目录 · {card.commandInfo.cwd}</div>
            <div>{card.commandInfo.network ? '允许联网' : '禁止联网'} · {card.commandInfo.impact}</div>
          </div>}
          {card.directories?.filter(path=>path!==card.commandInfo?.cwd).map(path=><div className="approval-details" key={path}>目标目录 · {path}</div>)}
          {card.review && <p>{card.review}</p>}
          {card.directoryAccess && <p>会话授权 · {card.directoryAccess} · 目录及子目录</p>}
          {!card.onceOnly && <p>持续授权 · {card.projectScopeLabel ?? '本项目所有员工'}</p>}
        </div>
        <footer className="dock-footer">
          {error && <p className="error" role="alert">{error}</p>}
          {busy && <small role="status">正在处理…</small>}
          <div className="dock-actions">{[['approve_once', '仅本次允许'], ...(card.directoryAccess ? [['approve_directory','本会话允许该目录']] : []), ...(!card.onceOnly ? [['approve_project', '持续允许']] : []), ['deny', '拒绝']].map(([decision, label]) => <button type="button" key={decision} className={decision === 'approve_once' ? 'primary-button' : decision === 'deny' ? 'secondary-button danger-text' : 'secondary-button'} disabled={busy} onClick={() => decide(decision)}>{label}</button>)}</div>
        </footer>
      </div>}
    </section>}
  </div>;
}

function localMidnight(day, offset = 0) {
  const date = new Date(day + 'T00:00:00');
  date.setDate(date.getDate() + offset);
  return date.getTime();
}

export function SearchPanel({ roomId, data, rooms, initial, onClose, onJump }) {
  const [criteria, setCriteria] = useState(initial?.criteria ?? { query:'', filter:'all', senderId:'', allRooms:false, start:'', end:'' });
  const { query, filter, senderId, allRooms, start, end } = criteria;
  const [page, setPage] = useState(initial?.page ?? { results:[], nextCursor:null });
  const { results, nextCursor } = page;
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [senders, setSenders] = useState([]);
  const input = useRef(), list = useRef(), request = useRef(0);
  useLayoutEffect(() => {
    input.current.focus();
    list.current.scrollTop = initial?.scrollTop ?? 0;
  }, []);
  useEffect(() => {
    if (!isDesktop) return;
    let live = true;
    invoke('chat:senders', { roomId }).then(rows => { if (live) setSenders(rows); },
      failure => { if (live) setError(errorText(failure)); });
    return () => { live = false; };
  }, [roomId]);
  function change(patch) {
    request.current++;
    setPage({ results:[], nextCursor:null });
    setCriteria({ ...criteria, ...patch });
    setError('');
    list.current.scrollTop = 0;
  }
  async function load(cursor) {
    const id = ++request.current;
    setBusy(true); setError('');
    try {
      const next = await invoke('chat:search', {
        roomId, allRooms, query:query.trim(), filter, paged:true, limit:50,
        ...(senderId && { senderId }), ...(cursor && { cursor }),
        ...(start && { from:localMidnight(start) }), ...(end && { until:localMidnight(end, 1) }),
      });
      if (id === request.current) setPage({ results:cursor ? [...results, ...next.results] : next.results, nextCursor:next.nextCursor });
    } catch (e) { if (id === request.current) setError(errorText(e)); }
    finally { if (id === request.current) setBusy(false); }
  }
  useEffect(() => {
    if (criteria === initial?.criteria) return;
    if (start && end && start > end) { setError('结束日期不能早于开始日期'); setBusy(false); return; }
    setBusy(true);
    const timer = setTimeout(() => load(), 240);
    return () => { request.current++; clearTimeout(timer); };
  }, [criteria]);
  const browsing = !query.trim() && filter !== 'text';
  const media = browsing ? results.flatMap(result => (result.attachments ?? []).filter(attachment => ['image', 'file'].includes(attachment.kind) && (filter === 'all' || attachment.kind === filter)).map(attachment => ({ attachment, result }))) : [];
  const names = new Map(rooms.map(room => [roomOf(room.selection), room.entity.name]));
  const authors = new Map(senders.map(row => [row.senderId, row.senderName]));
  if (allRooms) {
    for (const employee of data.employees) authors.set('local:' + employee.id, employee.name);
    for (const result of results) authors.set(result.senderId, result.senderName);
  }
  const senderOptions = [{ value: '', label: '全部成员' }, ...Array.from(authors, ([value, name]) => ({ value, label: name ?? '伙伴' }))];
  const openResult = (result,attachment) => openDocument({roomId:result.roomId,messageId:result.messageId,versionId:attachment.versionId,
    ...(attachment.relPath ? {kind:'project-file',relPath:attachment.relPath} : {kind:'attachment',attachmentId:attachment.id})},setError);
  const jumpTo = result => onJump(result, result.matchedField === 'content' ? searchPreviewText(query.trim()) : undefined,
    { criteria, page, scrollTop:list.current.scrollTop });
  return <aside className="chat-search-panel" aria-label="查找聊天记录" onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
    <header className="row spread"><h2>查找聊天记录</h2><button className="icon-button" onClick={onClose} aria-label="关闭聊天记录搜索"><Icon name="close" size={18} /></button></header>
    <div className="chat-search-controls">
      <label className="search-field"><Icon name="search" size={16} /><input ref={input} aria-label="搜索聊天记录" maxLength={1000} value={query} placeholder={allRooms ? '在全部会话中查找' : '在本会话中查找'} onChange={e => change({ query:e.target.value })} /></label>
      <div className="tabs" role="tablist" aria-label="聊天记录类型">{[['all', '全部'], ['text', '文字'], ['file', '文件'], ['image', '图片']].map(([value, label], i, tabs) => <button key={value} role="tab" aria-selected={value === filter} tabIndex={value === filter ? 0 : -1} onClick={() => change({ filter: value })} onKeyDown={e => { if (['ArrowLeft', 'ArrowRight'].includes(e.key)) { const next = (i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length; change({ filter: tabs[next][0] }); e.currentTarget.parentElement.children[next].focus(); } }}>{label}</button>)}</div>
      <div className="search-filters">
        <CustomSelect compact label="搜索范围" value={allRooms ? 'all' : 'current'} options={[{ value:'current', label:'本会话' }, { value:'all', label:'全部会话' }]} onChange={scope => change({ allRooms:scope === 'all', senderId:'' })} />
        <CustomSelect compact label="按成员筛选" value={senderId} options={senderOptions} onChange={value => change({ senderId:value })} />
        <label>从<input type="date" aria-label="开始日期" min="1970-01-01" max={end} value={start} onChange={e => change({ start:e.target.value })} /></label>
        <label>至<input type="date" aria-label="结束日期" min={start || '1970-01-01'} value={end} onChange={e => change({ end:e.target.value })} /></label>
      </div>
    </div>
    <div className="search-results" ref={list} aria-busy={busy}>
      {error && <p className="error" role="alert">{error}</p>}
      {!error && !results.length && <p className="panel-empty">{busy ? '正在查找…' : browsing ? '还没有共享的图片或文件' : '没有找到相关记录'}</p>}
      {browsing && <div className="search-media-browser">
        {['image','file'].map(kind => {
          const entries = media.filter(item => item.attachment.kind === kind);
          return entries.length ? <section key={kind}>
            <h3>{kind === 'image' ? '图片' : '文件'}</h3>
            <div className={kind === 'image' ? 'search-image-grid' : 'search-file-list inset-card inset-rows'}>
              {entries.map(({ attachment, result }) => <div key={JSON.stringify([result.roomId,result.messageId,attachment.id])}>
                <AttachmentCard attachment={attachment} roomId={result.roomId} compact lazy onOpen={() => openResult(result,attachment)} />
                <button className="text-button" onClick={() => jumpTo(result)}>{names.get(result.roomId)} · {result.senderName} · {formatShortTime(result.createdAt)} · {result.imported ? '导入记录' : '原消息'}{attachment.versionNumber && ' · 第 '+attachment.versionNumber+' 版'}</button>
              </div>)}
            </div>
          </section> : null;
        })}
      </div>}
      {!browsing && results.length > 0 && <div className="inset-card inset-rows">{results.map(result => {
        const author = authorOf({ authorPrincipalId: result.senderId, authorLabel: result.senderName }, data);
        return <div className="search-result" key={result.messageId ?? result.roomId+result.snippet}><button className="text-button" onClick={() => jumpTo(result)}>
          <span className="row">
            <Avatar {...author} size={24} /><strong>{result.senderName}</strong>
            {allRooms && <small className="search-room">{names.get(result.roomId)}</small>}
            <time title={new Date(result.createdAt).toLocaleString('zh-CN')}>{formatShortTime(result.createdAt)}</time>
          </span>
          {result.matchedField !== 'name' && <p>{highlightedParts(searchPreviewText(result.snippet), searchPreviewText(query.trim())).map((part, i) =>
            part.match ? <mark key={i}>{part.text}</mark> : <span key={i}>{part.text}</span>)}</p>}
          </button>
          {result.attachments?.map(a => <button className="search-file-badge" key={a.id} disabled={Boolean(a.transferStatus)} title={transferNote[a.transferStatus]} onClick={() => openResult(result,a)}>
            <Icon name={a.kind === 'image' ? 'image' : 'file'} size={13} />{a.name}{a.versionNumber && ' · 第 '+a.versionNumber+' 版'}
          </button>)}
        </div>;
      })}</div>}
      {nextCursor && <button className="quiet-button search-more" disabled={busy} onClick={() => load(nextCursor)}>{busy ? '正在加载…' : '加载更多'}</button>}
    </div></aside>;
}
