export function SettingsMetrics({ items }) {
  return <dl className="settings-metrics">
    {items.map(([label, value, detail]) => <div key={label}>
      <dt>{label}</dt>
      <dd>{value ?? '—'}</dd>
      {detail && <dd className="metric-detail">{detail}</dd>}
    </div>)}
  </dl>;
}
