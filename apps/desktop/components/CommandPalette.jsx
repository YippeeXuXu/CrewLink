import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../ui.jsx';
import { searchCommands } from './commands.js';

export default function CommandPalette({ commands, recent, onChoose, onClose }) {
  const [query, setQuery] = useState(''), [cursor, setCursor] = useState(0);
  const dialog = useRef(), input = useRef(), active = useRef();
  const results = useMemo(() => searchCommands(commands, query, recent), [commands, query, recent]);
  const index = Math.min(cursor, results.length - 1);
  useLayoutEffect(() => {
    const node = dialog.current, previous = document.activeElement;
    node.showModal();
    input.current.focus({ preventScroll: true });
    return () => {
      node.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => { active.current?.scrollIntoView({ block: 'nearest' }); }, [index, query]);
  function handleKey(event) {
    if (event.nativeEvent.isComposing || !results.length) return;
    if (event.key === 'Enter') { event.preventDefault(); onChoose(results[index]); }
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      setCursor((index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
    }
  }
  return <dialog ref={dialog} className="command-palette" aria-label="命令面板" onCancel={onClose}
    onClick={e => { if (e.target !== e.currentTarget) return;
      const rect = e.currentTarget.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) onClose(); }}>
    <label className="command-input"><Icon name="search" size={18} />
      <input ref={input} value={query} role="combobox" aria-label="搜索命令" aria-expanded="true" aria-controls="command-results"
        aria-activedescendant={index >= 0 ? 'command-' + index : undefined} placeholder="搜索会话、员工、设置或操作"
        onChange={e => { setQuery(e.target.value); setCursor(0); }} onKeyDown={handleKey} />
      <kbd>Esc</kbd>
    </label>
    <div role="listbox" id="command-results" aria-label="搜索结果">
      {results.map((item, i) => <button key={item.id} id={'command-' + i} role="option" aria-selected={index === i}
        ref={index === i ? active : undefined} tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => onChoose(item)}>
        <Icon name={item.icon} size={16} /><span>{item.label}</span>
        <small>{recent.includes(item.id) ? '最近使用' : query && item.reason ? item.group + ' · ' + item.reason : item.group ?? '操作'}</small>{item.hint && <kbd>{item.hint}</kbd>}
      </button>)}
    </div>
    {!results.length && <p className="muted" role="status">没有找到匹配项</p>}
    <footer>↑ ↓ 选择　↵ 执行　Esc 关闭</footer>
  </dialog>;
}
