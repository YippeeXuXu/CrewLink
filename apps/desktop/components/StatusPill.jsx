export function StatusPill({ tone = 'muted', tag = false, children }) {
  if (tag) return <span className={`ui-tag ui-tag--${tone}`}>{children}</span>;
  return <span className={`ui-status ui-status--${tone}`}>
    <i aria-hidden="true" className={`ui-dot ui-dot--${tone}`} />{children}
  </span>;
}
