export function dropdownPosition(rect, viewport, contentHeight, minWidth = 220) {
  const margin = 8, gap = 5;
  const width = Math.max(0, Math.min(Math.max(rect.width, minWidth), viewport.width - margin * 2));
  const below = Math.max(0, viewport.height - rect.bottom - margin - gap);
  const above = Math.max(0, rect.top - margin - gap);
  const downward = below >= Math.min(320, contentHeight) || below >= above;
  const maxHeight = Math.min(320, downward ? below : above);
  const height = Math.min(contentHeight, maxHeight);
  return {
    width, maxHeight,
    left: Math.max(margin, Math.min(rect.left, viewport.width - width - margin)),
    top: Math.max(margin, Math.min(downward ? rect.bottom + gap : rect.top - height - gap, viewport.height - height - margin)),
  };
}

export function multiSelectValues(options, selected, action, value) {
  const locked = options.filter(option => option.disabled && selected.includes(option.value)).map(option => option.value);
  if (action === 'all') return [...new Set([...locked, ...options.filter(option => !option.disabled).map(option => option.value)])];
  if (action === 'none') return locked;
  if (options.find(option => option.value === value)?.disabled) return selected;
  return selected.includes(value) ? selected.filter(item => item !== value) : [...selected, value];
}

export function dropdownContentHeight(popup) {
  const clipped = [...popup.querySelectorAll('[data-dropdown-scroll]')]
    .reduce((height, element) => height + Math.max(0, element.scrollHeight - element.clientHeight), 0);
  return popup.scrollHeight + popup.offsetHeight - popup.clientHeight + clipped;
}
