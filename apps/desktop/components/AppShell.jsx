import { useState } from 'react';

const WIDTH_KEY = 'crewlink.sidebarWidth';
const MIN_WIDTH = 210, DEFAULT_WIDTH = 220, MAX_WIDTH = 420, KEY_STEP = 4;

function clampWidth(width) {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));
}

function readWidth() {
  try {
    const saved = window.localStorage.getItem(WIDTH_KEY);
    if (saved?.trim() && Number.isFinite(Number(saved))) return clampWidth(Number(saved));
  } catch { /* Storage may be unavailable in this window. */ }
  return DEFAULT_WIDTH;
}

export default function AppShell({ mac, sidebar, children }) {
  const [width, setWidth] = useState(readWidth);
  const [drag, setDrag] = useState(null);
  const displayedWidth = drag?.preview ?? width;

  function commit(next) {
    if (next === width) return;
    setWidth(next);
    try {
      window.localStorage.setItem(WIDTH_KEY, String(next));
    } catch { /* Keep the new width for this session. */ }
  }

  function startDrag(event) {
    if (event.button !== 0 || drag) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ pointerId: event.pointerId, startX: event.clientX, preview: width });
  }

  function updateDrag(event) {
    if (drag?.pointerId !== event.pointerId) return;
    const preview = clampWidth(width + event.clientX - drag.startX);
    if (preview !== drag.preview) setDrag({ ...drag, preview });
  }

  function finishDrag(event) {
    if (drag?.pointerId !== event.pointerId) return;
    setDrag(null);
    // A window resize can collapse the sidebar while the pointer is captured.
    if (event.type === 'pointerup' && event.currentTarget.checkVisibility()) {
      commit(clampWidth(width + event.clientX - drag.startX));
    }
  }

  function onKeyDown(event) {
    if (drag || event.altKey || event.ctrlKey || event.metaKey) return;
    let next;
    if (event.key === 'ArrowLeft') next = clampWidth(width - KEY_STEP);
    else if (event.key === 'ArrowRight') next = clampWidth(width + KEY_STEP);
    else if (event.key === 'Home') next = DEFAULT_WIDTH;
    else return;
    event.preventDefault();
    commit(next);
  }

  return <div className={`app-shell ${mac ? 'platform-mac' : ''}`} style={{ '--sidebar-expanded-width': `${displayedWidth}px` }}>
    <aside id="app-sidebar" className="sidebar" aria-label="主导航">{sidebar}</aside>
    <div className="sidebar-resizer" role="separator" tabIndex={0} aria-orientation="vertical"
      aria-label="调整侧栏宽度" aria-controls="app-sidebar" aria-valuemin={MIN_WIDTH} aria-valuemax={MAX_WIDTH}
      aria-valuenow={displayedWidth} aria-valuetext={`${displayedWidth}像素`}
      title="拖动或按左右方向键调整宽度，双击或按Home恢复默认"
      data-dragging={drag ? '' : undefined} onPointerDown={startDrag} onPointerMove={updateDrag}
      onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
      onDoubleClick={() => commit(DEFAULT_WIDTH)} onKeyDown={onKeyDown} />
    {children}
  </div>;
}
