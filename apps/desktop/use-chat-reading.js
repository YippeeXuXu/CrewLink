import { useLayoutEffect, useRef, useState } from 'react';

export function locateText(element, article, query) {
  const root = article.querySelector('.message-text');
  if (!root || !query) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let text = '';
  for (let node; (node = walker.nextNode());) {
    nodes.push({node, offset:text.length});
    text += node.data;
  }
  const start = text.toLowerCase().indexOf(query.toLowerCase());
  if (start < 0) return;
  const end = start + query.length;
  const first = nodes.findLast(item=>item.offset<=start);
  const last = nodes.findLast(item=>item.offset<end);
  const range = document.createRange();
  range.setStart(first.node,start-first.offset);
  range.setEnd(last.node,end-last.offset);
  const rect = range.getClientRects()[0];
  if (!rect) return;
  const top = Math.min(element.clientHeight/3, element.clientHeight-rect.height-12);
  element.scrollTop += rect.top-element.getBoundingClientRect().top-top;
  return range;
}

const endThreshold = 1;
const defaultPosition = () => ({ top: 0, following: true, lastId: null, count: 0, marker: null, returnTo: null, clipped: null });
const initialDisplay = { roomId: null, following: true, marker: null, clipped: null, canReturn: false };

function visibleMessage(scroller) {
  const viewport = scroller.getBoundingClientRect();
  const items = scroller.querySelectorAll('[data-message-id]');
  let first = 0, last = items.length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (items[middle].getBoundingClientRect().bottom <= viewport.top) first = middle + 1;
    else last = middle;
  }
  const bounds = items[first]?.getBoundingClientRect();
  return bounds && { node: items[first], offset: bounds.top - viewport.top, height: bounds.height };
}

export function useChatReading({ startAtTop = false, roomId, firstUnread, messages, ready, active, panel, layoutVersion, positions, onRead, newer }) {
  const scroll = useRef(), content = useRef(), placedElement = useRef(null);
  const anchor = useRef();
  const match = useRef();
  function clearMatch() {
    match.current?.();
    match.current = null;
  }
  const [display, setDisplay] = useState(initialDisplay);
  const position = positions.current.get(roomId) ?? defaultPosition();
  positions.current.set(roomId, position);

  useLayoutEffect(() => () => {
    clearMatch();
    position.returnTo = position.clipped = null;
    position.dismissed = anchor.current?.visible?.node.dataset.messageId;
    anchor.current = null;
  }, [roomId]);

  useLayoutEffect(()=>{
    const element=scroll.current;
    if (!active || !ready || !onRead || !element || !messages.length) return;
    // Defer until layout, scroll restoration and any search jump have settled.
    let frame;
    const check=()=>{
      frame=undefined;
      if (document.hidden || !document.hasFocus() || !element.clientHeight || element.inert || document.querySelector('dialog[open]')) return;
      const viewport=element.getBoundingClientRect();
      const items=element.querySelectorAll('[data-message-id]');
      let lo=0,hi=items.length;
      while(lo<hi){
        const mid=Math.floor((lo+hi)/2);
        if(items[mid].getBoundingClientRect().top<viewport.bottom) lo=mid+1;
        else hi=mid;
      }
      const last=items[lo-1];
      if (last && last.getBoundingClientRect().bottom>viewport.top) {
        const message=messages[lo-1];
        if (message?.messageId===last.dataset.messageId) onRead(roomId,message);
      }
    };
    const schedule=()=>{ frame ??= requestAnimationFrame(check); };
    schedule();
    window.addEventListener('focus',schedule);
    document.addEventListener('visibilitychange',schedule);
    element.addEventListener('scroll',schedule);
    const resize=new ResizeObserver(schedule);
    resize.observe(element);
    return ()=>{
      resize.disconnect();
      window.removeEventListener('focus',schedule);
      document.removeEventListener('visibilitychange',schedule);
      element.removeEventListener('scroll',schedule);
      if (frame!==undefined) cancelAnimationFrame(frame);
    };
  },[active,ready,onRead,messages,roomId,panel,layoutVersion]);

  function publish() {
    const next = { roomId, count: position.count, following: position.following, marker: position.marker, clipped: position.clipped, canReturn: Boolean(position.returnTo), targetId: position.returnTo?.article.dataset.messageId };
    setDisplay(old => Object.keys(next).every(key => old[key] === next[key]) ? old : next);
  }

  function measure(element, follow) {
    position.top = element.scrollTop;
    position.following = !newer && (follow === true || (!position.returnTo?.query && element.scrollHeight - element.scrollTop - element.clientHeight <= endThreshold));
    if (position.following) { position.marker = null; position.count = 0; position.returnTo = null; }
    const visible = visibleMessage(element);
    anchor.current = { panel, visible, bottom: element.scrollHeight - element.clientHeight - element.scrollTop <= 1 };
    const id = visible?.node.dataset.messageId;
    position.saved = !position.following && id ? {id,offset:visible.offset} : null;
    if (position.dismissed !== id) position.dismissed = null;
    const target = position.returnTo?.article;
    if (target) {
      const overflowing = target.getBoundingClientRect().height > element.clientHeight;
      if (target.isConnected === false || (position.returnTo.overflowing && !overflowing)) position.returnTo = null;
      else position.returnTo.overflowing = overflowing;
    }
    position.clipped = !position.following && id !== position.dismissed && visible?.offset < -24 && visible.height > element.clientHeight ? id : null;
    publish();
  }

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!active || !ready || !element) { placedElement.current = null; return; }
    const restoring = placedElement.current !== element;
    const lastId = messages.at(-1)?.messageId ?? null;
    const olderIndex = messages.findIndex(message => message.messageId === position.lastId);
    const entry = restoring && firstUnread && messages.some(item => item.messageId === firstUnread);
    if (entry) {
      position.marker = null;
      position.count = 0;
      const divider = element.querySelector('.new-message-divider');
      if (divider) element.scrollTop += divider.getBoundingClientRect().top - element.getBoundingClientRect().top - 12;
    } else if (!position.following && lastId !== position.lastId && olderIndex >= 0) {
      position.marker ??= messages[olderIndex + 1]?.messageId;
      position.count += messages.length - olderIndex - 1;
    }
    if (position.marker && !messages.some(message => message.messageId === position.marker)) {
      position.marker = null;
      position.count = 0;
    }
    position.lastId = lastId;
    if (!entry) {
      // Width changes rewrap earlier messages. Restore the last measured line before paint.
      const previous = anchor.current;
      const saved=restoring && position.saved;
      const restored=saved && [...element.querySelectorAll('[data-message-id]')].find(node=>node.dataset.messageId===saved.id);
      if (restored) {
        element.scrollTop += restored.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.offset;
      } else if (!restoring && previous && !position.following && previous.visible?.node.isConnected) {
        const { node, offset } = previous.visible;
        const bounds = node.getBoundingClientRect();
        // A shorter rewrapped message must still have a visible line.
        const retained = offset <= -bounds.height ? Math.min(0, 20 - bounds.height) : offset;
        element.scrollTop += bounds.top - element.getBoundingClientRect().top - retained;
      } else if (position.following || (!restoring && previous?.panel !== panel && previous?.bottom)) element.scrollTop = startAtTop ? 0 : element.scrollHeight;
      else if (restoring) element.scrollTop = position.top;
    }
    placedElement.current = element;
    measure(element, entry ? undefined : position.following);
  }, [active, ready, roomId, firstUnread, messages, panel, layoutVersion,newer,startAtTop]);

  function followLayout() {
    const element = scroll.current;
    if (element && placedElement.current === element && position.following) {
      element.scrollTop = startAtTop ? 0 : element.scrollHeight;
      position.top = element.scrollTop;
    }
  }

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!active || !ready || !element || typeof ResizeObserver === 'undefined') return;
    // A growing image/table changes scrollHeight without resizing the viewport.
    // Keep the user's prior intent until both dimensions have settled.
    const observer = new ResizeObserver(() => {
      followLayout();
      measure(element);
    });
    observer.observe(element);
    if (content.current) observer.observe(content.current);
    const target = position.returnTo?.article;
    if (target) observer.observe(target);
    if (position.clipped) observer.observe(anchor.current.visible.node);
    return () => observer.disconnect();
  }, [roomId, active, ready, messages, panel, display.clipped, display.targetId, newer, startAtTop]);

  function locate(messageId, block = 'center', query) {
    const element = scroll.current;
    const article = [...(element?.querySelectorAll('[data-message-id]') ?? [])].find(node => node.dataset.messageId === messageId);
    if (!article) return false;
    const bounds = article.getBoundingClientRect();
    position.returnTo ??= {
      top: element.scrollTop, visible: visibleMessage(element),
      bottom: element.scrollHeight - element.clientHeight - element.scrollTop <= 1,
    };
    clearMatch();
    position.returnTo.article = article;
    position.returnTo.query = query;
    if (query) {
      // Measure after React has committed MessageText's expanded layout.
      let timer;
      const frame = requestAnimationFrame(() => {
        if (!article.isConnected || position.returnTo?.article !== article) return;
        const range = locateText(element,article,query);
        if (!range) return;
        CSS.highlights.set('chat-match',new Highlight(range));
        article.dataset.matched = 'true';
        measure(element);
        timer = setTimeout(clearMatch,2200);
      });
      match.current = () => {
        cancelAnimationFrame(frame);
        clearTimeout(timer);
        delete article.dataset.matched;
        CSS.highlights.delete('chat-match');
      };
    }
    position.returnTo.overflowing = bounds.height > element.clientHeight;
    const offset = bounds.top - element.getBoundingClientRect().top;
    const padding = block === 'start' ? 12 : Math.max(12, (element.clientHeight - bounds.height) / 2);
    element.scrollTop += offset - padding;
    article.focus({ preventScroll: true });
    measure(element);
    return true;
  }

  function latest() {
    const element = scroll.current;
    if (!element) return;
    clearMatch();
    element.scrollTop = element.scrollHeight;
    measure(element, true);
  }

  function goBack() {
    const target = position.returnTo;
    if (!scroll.current || !target) return;
    clearMatch();
    position.returnTo = null;
    // A highlighted reply may have expanded above the original reading position.
    const element = scroll.current;
    const { node, offset } = target.visible ?? {};
    if (target.bottom) element.scrollTop = element.scrollHeight;
    else if (node?.isConnected) element.scrollTop += node.getBoundingClientRect().top - element.getBoundingClientRect().top - offset;
    else element.scrollTop = target.top;
    position.dismissed = visibleMessage(scroll.current)?.node.dataset.messageId;
    measure(scroll.current);
  }

  return { scroll, content, followLayout, locate, latest, goBack, display: display.roomId === roomId ? display : initialDisplay, onScroll: event => {
    if (!active || !ready) return;
    const element = event.currentTarget;
    // A layout-induced scroll can arrive ahead of ResizeObserver. Only upward
    // movement away from the last measured bottom should interrupt a live follow.
    if (position.following && element.scrollTop >= position.top && placedElement.current === element) followLayout();
    measure(element);
  } };
}
