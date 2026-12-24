import { useId, useLayoutEffect, useRef, useState } from 'react';

export function InfoTip({ text, label = '查看说明' }) {
  const id = useId(), trigger = useRef(null), popup = useRef(null), timer = useRef();
  const [mode, setMode] = useState('closed');
  const open = mode !== 'closed';
  const close = () => setMode('closed');
  const toggle = () => setMode(current => current === 'pinned' ? 'closed' : 'pinned');
  const preview = () => {
    clearTimeout(timer.current);
    setMode(current => current === 'pinned' ? current : 'preview');
  };
  const leave = () => {
    if (mode !== 'preview') return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMode(current => current === 'preview' ? 'closed' : current), 120);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current, card = popup.current;
    card.showPopover();
    function position() {
      const rect = button.getBoundingClientRect();
      const { width, height } = card.getBoundingClientRect();
      const gap = 8, below = rect.bottom + gap;
      const clamp = (value, max) => Math.max(gap, Math.min(value, max - gap));
      card.style.left = clamp(rect.left + (rect.width - width) / 2, window.innerWidth - width) + 'px';
      const top = below + height + gap <= window.innerHeight ? below : rect.top - height - gap;
      card.style.top = clamp(top, window.innerHeight - height) + 'px';
    }
    function outside(event) {
      if (!button.contains(event.target) && !card.contains(event.target)) close();
    }
    function escape(event) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(card);
    const visibility = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) close(); });
    visibility.observe(button);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    return () => {
      clearTimeout(timer.current);
      visibility.disconnect();
      observer.disconnect();
      if (card.matches(':popover-open')) card.hidePopover();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('scroll', position, true);
      window.removeEventListener('resize', position);
    };
  }, [open]);

  return <span className="info-tip" onPointerEnter={event => { if (event.pointerType !== 'touch') preview(); }}
    onPointerLeave={leave} onClick={event => { event.preventDefault(); event.stopPropagation(); }}>
    <button type="button" ref={trigger} className="info-tip-trigger" aria-label={label}
      aria-describedby={id} aria-controls={id} aria-expanded={open}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible')) preview(); }}
      onClick={toggle}>ⓘ</button>
    <span ref={popup} id={id} role="tooltip" popover="manual" className="info-tip-card"
      onPointerEnter={() => clearTimeout(timer.current)} onPointerLeave={leave}>{text}</span>
  </span>;
}
