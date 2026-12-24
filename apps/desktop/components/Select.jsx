import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { dropdownPosition, dropdownContentHeight, multiSelectValues } from './dropdown-position.js';

function SelectMenu({ compact, value, onChange, options, groups, name, inputRef, required, label, id: controlId, placeholder = '请选择', disabled = false }) {
  const [open, setOpen] = useState(false), [collapsed, setCollapsed] = useState(new Set()), [active, setActive] = useState(-1);
  const trigger = useRef(), menu = useRef(), id = useId();
  const all = groups ? [...options, ...groups.flatMap(g => g.options)] : options;
  const visible = groups ? [...options, ...groups.filter(g => !collapsed.has(g.id)).flatMap(g => g.options)] : options;
  const selected = all.find(o => o.value === value);
  const close = (focus = false) => { setOpen(false); if (focus) trigger.current?.focus(); };
  useDropdownSurface(open, trigger, menu, close);
  useEffect(() => { if (open) menu.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' }); }, [active, open]);
  const choose = option => { if (!option || option.disabled) return; onChange?.(option.value); close(true); };
  const keys = e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === 'Tab') close();
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const enabled = visible.map((o, i) => o.disabled ? -1 : i).filter(i => i >= 0), current = enabled.indexOf(active);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? enabled.length - 1 : current < 0 ? (e.key === 'ArrowUp' ? enabled.length - 1 : 0) : (current + (e.key === 'ArrowUp' ? -1 : 1) + enabled.length) % enabled.length;
      setActive(enabled[next] ?? -1); menu.current.focus({ preventScroll: true });
    } else if (e.key === 'Enter' || e.key === ' ') { if (e.target === menu.current || e.target.getAttribute('role') === 'option') { e.preventDefault(); choose(visible[active]); } }
  };
  const renderOption = o => {
    const index = visible.indexOf(o);
    return <button type="button" role="option" id={`${id}-${index}`} data-index={index} tabIndex={-1} aria-selected={o.value === value} disabled={o.disabled} key={o.value} className={`select-option ${active === index ? 'highlighted' : ''}`} onPointerMove={() => setActive(index)} onClick={() => choose(o)}><span>{o.label}</span>{o.value === value && <span aria-hidden="true">✓</span>}</button>;
  };
  return <div className={compact ? "custom-select ui-select--sm" : "custom-select"}>
    {name && <input ref={inputRef} type="hidden" name={name} value={value ?? ''} disabled={disabled} />}
    <button ref={trigger} id={controlId} type="button" className="select-trigger" role="combobox" aria-required={required} aria-label={label} aria-haspopup="listbox" aria-controls={id} aria-expanded={open} disabled={disabled} onClick={() => { if (!open) setActive(visible.findIndex(o => o.value === value)); setOpen(!open); }} onKeyDown={e => { if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); const selectedIndex = visible.findIndex(o => o.value === value && !o.disabled); const enabled = visible.map((o, i) => o.disabled ? -1 : i).filter(i => i >= 0); setActive(selectedIndex >= 0 ? selectedIndex : (e.key === 'ArrowUp' ? enabled.at(-1) : enabled[0]) ?? -1); setOpen(true); } }}><span>{selected?.displayLabel ?? selected?.label ?? placeholder}</span><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg></button>
    {open && <div ref={menu} id={id} popover="manual" className="select-menu" role="listbox" aria-label={label} tabIndex={-1} aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined} onKeyDown={keys}>
      <div className="menu-surface">{options.map(renderOption)}{groups?.map(g => <div key={g.id} role="group" aria-label={g.label}><button type="button" className="select-group" aria-expanded={!collapsed.has(g.id)} onClick={() => { setActive(-1); setCollapsed(old => { const next = new Set(old); next.has(g.id) ? next.delete(g.id) : next.add(g.id); return next; }); }}><span><span aria-hidden="true">{collapsed.has(g.id) ? '▸' : '▾'}</span> {g.label}</span><span>{g.options.length}</span></button>{!collapsed.has(g.id) && (g.options.length ? g.options.map(renderOption) : <p className="select-empty">请先拉取或补充模型</p>)}</div>)}
      {!all.length && <p className="select-empty">暂无可选项</p>}</div>
    </div>}
  </div>;
}
export function CustomSelect({ value, defaultValue, options = [], onChange, 'aria-label': ariaLabel, ...props }) {
  const inputRef = useRef();
  const initial = defaultValue ?? options[0]?.value ?? '';
  const [local, setLocal] = useState(initial);
  useEffect(() => {
    const form = inputRef.current?.form;
    if (!form || value != null) return;
    const reset = () => setLocal(initial);
    form.addEventListener('reset', reset);
    return () => form.removeEventListener('reset', reset);
  }, [initial, props.name, value]);
  const current = value ?? (options.some(option => option.value === local) ? local : initial);
  return <SelectMenu {...props} inputRef={inputRef} label={ariaLabel ?? props.label} value={current} options={options} onChange={next => { setLocal(next); onChange?.(next); }} />;
}
export const modelValue = config => config?.providerAccountId && config?.modelId ? JSON.stringify([config.providerAccountId, config.modelId]) : '';
export function GroupedModelSelect({ accounts = [], value, onChange, inherit = false, inheritLabel = '跟随全局默认', allowUnchanged = false, label = '模型选择', id, disabled = false }) {
  const groups = accounts.filter(a => a.enabled).map(a => ({ id: a.id, label: a.label, options: [...new Set([...(a.discoveredModels ?? []), ...(a.manualModels ?? [])])].map(model => ({ value: JSON.stringify([a.id, model]), label: model })) }));
  // Disambiguate identical model IDs without repeating the selected ID below the field.
  const current = groups.find(group => group.id === value?.providerAccountId);
  const selected = current?.options.find(option => option.label === value.modelId);
  if (selected && groups.some(group => group !== current && group.options.some(option => option.label === selected.label))) {
    selected.displayLabel = `${selected.label} · ${current.label}`;
  }
  const options = inherit ? [{ value: '', label: inheritLabel }] : [];
  if (allowUnchanged) options.unshift({ value: 'keep', label: '不修改' });
  return <SelectMenu id={id} disabled={disabled} label={label} groups={groups} options={options}
    value={allowUnchanged && value === undefined ? 'keep' : modelValue(value)} placeholder="选择可用模型" onChange={next => {
      if (next === 'keep') return onChange(undefined);
      const [providerAccountId, modelId] = next ? JSON.parse(next) : [null, null];
      onChange({ providerAccountId, modelId });
    }} />;
}

// Native popovers escape overflow clipping while staying inside the active modal's focus scope.
export function useDropdownSurface(open, trigger, menu, close, focusSearch = false) {
  const reposition = useRef(), latestClose = useRef(close);
  latestClose.current = close;
  useLayoutEffect(() => {
    if (!open) return;
    const popup = menu.current;
    popup.showPopover();
    const position = () => {
      const rect = trigger.current.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) { latestClose.current(); return; }
      const geometry = dropdownPosition(rect, { width: window.innerWidth, height: window.innerHeight }, dropdownContentHeight(popup.firstElementChild));
      popup.dataset.edge = geometry.top < rect.top ? 'bottom' : 'top';
      Object.assign(popup.style, Object.fromEntries(Object.entries(geometry).map(([key, value]) => [key, `${value}px`])));
    };
    reposition.current = position;
    position();
    if (focusSearch !== 'none') (focusSearch ? popup.querySelector('input[type="search"]') : popup)?.focus({ preventScroll: true });
    const outside = event => { if (!popup.contains(event.target) && !trigger.current.contains(event.target)) latestClose.current(); };
    const scroll = event => { if (!popup.contains(event.target)) position(); };
    const observer = new ResizeObserver(position);
    observer.observe(popup);
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', scroll, true);
    return () => {
      reposition.current = undefined;
      observer.disconnect();
      if (popup.matches(':popover-open')) popup.hidePopover();
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('resize', position);
      document.removeEventListener('scroll', scroll, true);
    };
  }, [open]);
  useLayoutEffect(() => { if (open) reposition.current?.(); });
}

export function MultiSelect({ value = [], options = [], onChange, label = '选择项目', id: controlId, placeholder = '未选择', disabled = false }) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState('');
  const trigger = useRef(), menu = useRef(), id = useId();
  const close = (focus = false) => { setOpen(false); if (focus) trigger.current?.focus(); };
  useDropdownSurface(open, trigger, menu, close, true);
  const selected = options.filter(option => value.includes(option.value));
  const visible = options.filter(option => option.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const selectedLabel = selected.length === 1 ? selected[0].label : selected.length ? `已选 ${selected.length} 项` : placeholder;
  const content = <>
    <div className="multi-select-toolbar"><input type="search" aria-label={`搜索${label}`} placeholder="搜索" value={query} onChange={event => setQuery(event.target.value)} /><div className="row"><button type="button" className="text-button" onClick={() => onChange(multiSelectValues(options, value, 'all'))}>全选</button><button type="button" className="text-button" onClick={() => onChange(multiSelectValues(options, value, 'none'))}>全不选</button></div></div>
    <div className="multi-select-options" data-dropdown-scroll>{visible.map(option => <label className="multi-select-option" key={option.value}><input type="checkbox" disabled={option.disabled} checked={value.includes(option.value)} onChange={() => onChange(multiSelectValues(options, value, 'toggle', option.value))} /><span>{option.label}</span>{option.note && <small>{option.note}</small>}</label>)}{!visible.length && <p className="select-empty">{query ? '没有匹配项' : '暂无可选项'}</p>}</div>
  </>;
  return <div className="custom-select multi-select">
    <button ref={trigger} id={controlId} type="button" className="select-trigger" aria-label={label} aria-haspopup="dialog" aria-controls={id} aria-expanded={open} disabled={disabled} onClick={() => { setQuery(''); setOpen(!open); }} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); } }}><span>{selectedLabel}</span><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg></button>
    {open && <div ref={menu} id={id} popover="manual" className="select-menu multi-select-menu" role="dialog" aria-label={label} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); } }} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) close(); }}><div className="menu-surface">{content}</div></div>}
  </div>;
}

export function ActionMenu({ label, children, open: controlledOpen, onOpenChange, anchor, className = 'icon-button', triggerContent = '⋯' }) {
  const [localOpen, setLocalOpen] = useState(false), localTrigger = useRef(), menu = useRef(), id = useId();
  const open = controlledOpen ?? localOpen, trigger = anchor ?? localTrigger;
  const setOpen = next => { setLocalOpen(next); onOpenChange?.(next); };
  const close = (focus = false) => { setOpen(false); if (focus) trigger.current?.focus(); };
  useDropdownSurface(open, trigger, menu, close);
  return <>{!anchor && <button ref={localTrigger} type="button" className={className} aria-label={label} aria-haspopup="menu" aria-controls={id} aria-expanded={open} onClick={() => setOpen(!open)}>{triggerContent}</button>}{open && <div ref={menu} id={id} popover="manual" className="select-menu action-popover" role="menu" aria-label={label} tabIndex={-1} onClick={event => { if (event.target.closest('button')) close(true); }} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) close(); }} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const buttons = [...menu.current.querySelectorAll('button:not(:disabled)')]; const current = buttons.indexOf(document.activeElement); const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length; buttons[index]?.focus(); } }}><div className="menu-surface">{children}</div></div>}</>;
}

export function MentionMenu({ anchor, items = [], onChoose, onClose, selectedId }) {
  const menu = useRef(), id = useId(), [activeId, setActiveId] = useState(selectedId);
  const active = items.find(item => item.id === activeId) ?? items[0];
  useEffect(() => {
    if (!items.some(item => item.id === activeId)) setActiveId(items.find(item => item.id === selectedId)?.id ?? items[0]?.id);
  }, [items, activeId, selectedId]);
  useDropdownSurface(true, anchor, menu, onClose, 'none');
  useEffect(() => {
    const input = anchor.current;
    if (!input) return;
    const keys = event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
      else if (event.key === 'Tab') onClose();
      else if (['ArrowDown', 'ArrowUp'].includes(event.key) && items.length) {
        event.preventDefault(); event.stopPropagation();
        const index = items.findIndex(item => item.id === active?.id);
        setActiveId(items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.id);
      } else if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault(); event.stopPropagation();
        if (active) onChoose(active);
      }
    };
    input.setAttribute('aria-controls', id);
    input.setAttribute('aria-expanded', 'true');
    if (active) input.setAttribute('aria-activedescendant', `${id}-${active.id}`);
    else input.removeAttribute('aria-activedescendant');
    input.addEventListener('keydown', keys);
    return () => {
      input.removeEventListener('keydown', keys);
      input.removeAttribute('aria-controls');
      input.removeAttribute('aria-expanded');
      input.removeAttribute('aria-activedescendant');
    };
  }, [anchor, items, active?.id, onChoose, onClose, id]);
  useEffect(() => { menu.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [active?.id]);
  return <div ref={menu} id={id} popover="manual" className="select-menu mention-popover" role="listbox" aria-label="选择成员" onPointerDown={event => event.preventDefault()}>
    <div className="menu-surface">{items.map(item => <button key={item.id} id={`${id}-${item.id}`} type="button" className="select-option" role="option" tabIndex={-1} aria-selected={item.id === active?.id} onPointerMove={() => setActiveId(item.id)} onClick={() => onChoose(item)}><span>{item.label}</span>{item.description && <small>{item.description}</small>}</button>)}
    {!items.length && <p className="select-empty">没有匹配的成员</p>}</div>
  </div>;
}
