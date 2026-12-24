import { useLayoutEffect, useRef } from 'react';
import { Icon } from '../ui.jsx';

// A visual snapshot lets the live panel release focus and resources immediately.
let cancelExit;
function exitDrawer(node) {
  cancelExit?.();
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (motion.matches || !node.offsetWidth) return;
  const {left,top,width,height} = node.getBoundingClientRect();
  const copy = node.cloneNode(true);
  copy.inert = true;
  copy.setAttribute('aria-hidden','true');
  copy.classList.add('drawer-exit');
  copy.querySelectorAll('[id]').forEach(child=>child.removeAttribute('id'));
  Object.assign(copy.style,{position:'fixed',left:left+'px',top:top+'px',width:width+'px',height:height+'px'});
  document.body.append(copy);
  const originals = node.querySelectorAll('*');
  copy.querySelectorAll('*').forEach((child,i)=>{ if (originals[i].scrollTop) child.scrollTop = originals[i].scrollTop; });
  const finish = () => {
    copy.remove();
    motion.removeEventListener('change',finish);
    clearTimeout(timer);
    cancelExit = undefined;
  };
  const timer = setTimeout(finish,160);
  cancelExit = finish;
  motion.addEventListener('change',finish);
  copy.addEventListener('animationend',event=>{ if (event.target===copy) finish(); });
}

export default function ChatDrawer({ title, header, className, onClose, children }) {
  const drawer = useRef(null);
  useLayoutEffect(() => {
    cancelExit?.();
    const node = drawer.current;
    node.focus({ preventScroll: true });
    return () => {
      exitDrawer(node);
    };
  }, []);
  return <aside ref={drawer} className={'chat-drawer ' + className} tabIndex={-1} aria-label={title}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing ||
          document.querySelector('dialog[open]')) return;
      event.preventDefault();
      onClose();
    }}>
    <header className="chat-drawer-head">
      {header ?? <h2 title={title}>{title}</h2>}
      <button type="button" className="icon-button" aria-label={'收起' + title} title="收起（Esc）" onClick={onClose}>
        <Icon name="close" size={16} />
      </button>
    </header>
    {children}
  </aside>;
}
