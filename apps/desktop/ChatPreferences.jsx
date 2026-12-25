import { useEffect, useRef, useState } from 'react';
import { Field, Form, Icon, Modal, errorText } from './ui.jsx';
import { useDropdownSurface } from './components/Select.jsx';
import { quoteExcerpt } from './chat-state.js';

export function PinnedMessages({ messages, onJump, onToggle, onMove }) {
  const [expanded, setExpanded] = useState(false);
  if (!messages.length) return null;
  return <section className="chat-pins" aria-label="群内置顶">
    <div className="chat-pins-head">
      <button type="button" className="chat-pins-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><Icon name="pin" size={14} />置顶 {messages.length}<Icon name="chevron" size={12} /></button>
      {!expanded && <button type="button" className="chat-pin-title" onClick={() => onJump(messages[0].messageId)}>{pinTitle(messages[0])}</button>}
    </div>
    {expanded && <ul>{messages.map((message, index) => <li key={message.messageId}>
      <button type="button" className="chat-pin-title" onClick={() => onJump(message.messageId)}>{pinTitle(message)}</button>
      <button type="button" className="icon-button chat-pin-up" aria-label={`上移第 ${index + 1} 条置顶`} title="上移" disabled={index === 0} onClick={() => onMove(message.messageId, messages[index - 1].messageId)}><Icon name="chevron" size={13} /></button>
      <button type="button" className="icon-button chat-pin-down" aria-label={`下移第 ${index + 1} 条置顶`} title="下移" disabled={index === messages.length - 1} onClick={() => onMove(message.messageId, messages[index + 1].messageId)}><Icon name="chevron" size={13} /></button>
      <button type="button" className="icon-button" aria-label={`取消第 ${index + 1} 条置顶`} title="取消置顶" onClick={() => onToggle(message.messageId)}><Icon name="close" size={13} /></button>
    </li>)}</ul>}
  </section>;
}

function pinTitle(message) {
  return quoteExcerpt(message.text || message.attachments?.map(file => file.name).join('、') || '').slice(0, 100) || '查看原消息';
}

export function CommandsMenu({ anchor, commands, highlighted, choose, close, search, onSearch, onKeyDown }) {
  const menu = useRef(null);
  useDropdownSurface(true, anchor, menu, close, onSearch ? true : 'none');
  useEffect(() => {
    if (!menu.current) return;
    const active = menu.current.querySelector('.is-highlighted');
    if (highlighted <= 0) {
      menu.current.firstElementChild.scrollTop = 0;
      if (active) active.parentElement.scrollTop = 0;
    } else active?.scrollIntoView({ block:'nearest' });
  }, [highlighted, search, commands[highlighted]?.name]);
  const groups = Map.groupBy(commands, command => command.group);
  return <div className="select-menu chat-commands-menu" popover="manual" aria-label="命令面板" ref={menu}>
    <div className="menu-surface">
      {onSearch && <input autoComplete="off" type="search" aria-label="搜索命令" placeholder="搜索命令" value={search}
        onChange={event=>onSearch(event.target.value)} onKeyDown={onKeyDown}/>}
      {Array.from(groups, ([name, items]) => <section key={name} aria-label={name}>
        <h4>{name}</h4>
        <div className={name === '会话与系统动作' ? 'chat-command-actions' : 'chat-command-options'}>
          {items.map(command => <button key={command.id ?? command.name + (command.run ? '-action' : '-phrase')} type="button"
            className={commands[highlighted] === command ? 'is-highlighted' : ''} disabled={command.disabled}
            onMouseDown={event=>event.preventDefault()} onClick={() => choose(command)}>
            <Icon name={command.selected ? 'check' : command.icon} size={16}/>
            <strong>{command.name}</strong>
            {(command.selected || command.description) && <span>{command.selected ? '已选择' : command.description}</span>}
          </button>)}
        </div>
      </section>)}
      {!commands.length && <p>没有匹配的命令</p>}
    </div>
  </div>;
}

export function ManageCommands({ commands, onChange, close }) {
  const [draft, setDraft] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [deleting, setDeleting] = useState(null);
  async function deleteCommand(command) {
    if (busy || deleting !== command.name) return;
    setBusy(true);
    setError('');
    try { await onChange(commands.filter(item => item.name !== command.name)); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); setDeleting(null); }
  }
  return <Modal title="常用指令" onClose={close}>
    {draft ? <Form label="保存指令" onCancel={() => setDraft(null)} submit={async value => {
      const name = String(value.get('name')).trim();
      const text = String(value.get('text')).trim();
      if (!name || !text || /[\s/]/u.test(name)) throw new Error('ipc/invalid-payload');
      if (commands.some(command => command.name !== draft.previous && command.name.toLocaleLowerCase() === name.toLocaleLowerCase())) throw new Error('ipc/invalid-payload');
      const next = draft.previous ? commands.map(command => command.name === draft.previous ? { name, text } : command) : [...commands, { name, text }];
      await onChange(next);
      setDraft(null);
    }}>
      <div className="inset-card inset-rows">
        <Field label="指令名称" name="name" defaultValue={draft.name} required maxLength={40} pattern="[^\s/]+" />
        <Field label="模板正文"><textarea name="text" defaultValue={draft.text} required maxLength={4000} rows={6} /></Field>
      </div>
    </Form> : <div className="chat-command-library">
      <div className="inset-card inset-rows">
        {commands.length ? commands.map(command => <div className="chat-command-row" key={command.name}>
          <span><strong>/{command.name}</strong><small>{command.text}</small></span>
          {deleting === command.name ? <>
            <button type="button" className="danger-outline-button" disabled={busy} aria-label={`确认删除指令 ${command.name}`} onClick={() => deleteCommand(command)}>确认删除</button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => setDeleting(null)}>取消</button>
          </> : <>
            <button className="icon-button" type="button" disabled={busy || deleting !== null} aria-label={`编辑指令 ${command.name}`} onClick={() => { setError(''); setDraft({ ...command, previous: command.name }); }}><Icon name="edit" size={15} /></button>
            <button className="icon-button" type="button" disabled={busy || deleting !== null} aria-label={`删除指令 ${command.name}`} onClick={() => { setError(''); setDeleting(command.name); }}><Icon name="close" size={15} /></button>
          </>}
        </div>) : <p>暂无常用指令。</p>}
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      <button type="button" className="secondary-button" disabled={busy || deleting !== null} onClick={() => setDraft({ name: '', text: '' })}><Icon name="plus" size={15} />新建指令</button>
    </div>}
  </Modal>;
}
