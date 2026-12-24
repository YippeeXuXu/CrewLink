import { useState } from 'react';
import { localDateKey } from '../../packages/shared/usage-calendar.js';
import { Avatar } from './ui.jsx';
import { usageLabel } from './presentation.js';
import { emptyDailySeries, heatLevel } from './usage-layout.js';
const format = n => n == null ? '未报告' : n.toLocaleString('zh-CN');
function missingLabel({missingCount = 0, unreportedCount = 0}) {
  return [unreportedCount && unreportedCount+' 次未报告',
    missingCount > unreportedCount && (missingCount-unreportedCount)+' 次部分缺失'].filter(Boolean).join('，');
}
const compact = n => n >= 100000000 ? `${(n / 100000000).toFixed(1)} 亿` : n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : format(n);
const share = n => n > 0 && n < .1 ? '小于 0.1%' : `${n.toFixed(1)}%`;
export function usageInsight(usage, range) {
  const total = usage.totals.totalTokens;
  if (usage.totals.missingCount || usage.range !== range || !Number.isFinite(total) || total <= 0) return '';
  const rows = usage.byEmployee ?? [];
  if (rows.reduce((sum, row) => sum + row.totalTokens, 0) !== total) return '';
  const [top, next] = [...rows].sort((a, b) => b.totalTokens - a.totalTokens);
  if (!top?.employeeId || !top.name || next?.totalTokens === top.totalTokens) return '';
  let change = '';
  if (range === '7d') {
    const dates = emptyDailySeries(new Date(), { weeks: 3 }).slice(-14);
    const counts = new Map(usage.dailySeries?.map(day => [day.date, day.missingCount ? null : day.totalTokens]));
    const values = dates.map(day => counts.get(day.date));
    const sum = items => items.reduce((a,b) => a+b, 0);
    const previous = sum(values.slice(0, 7));
    if (values.every(Number.isFinite) && previous > 0 && sum(values.slice(7)) === total) {
      const percent = Math.round((total - previous) / previous * 100);
      if (percent) change = ` · 较前 7 天 ${percent > 0 ? '+' : '−'}${Math.abs(percent)}%`;
    }
  }
  const period = { today: '今日', '7d': '近 7 天', all: '累计' }[range];
  return `${period}${change} · 用量最高 ${top.name} ${share(top.totalTokens / total * 100)}`;
}
function TokenTip({ tip }) {
  return tip && <div className="usage-tooltip" role="tooltip" style={{ left: tip.left, top: tip.top, bottom: tip.bottom }}><strong>{tip.name}</strong><span>{tip.totalTokens == null ? '未报告' : format(tip.totalTokens)+' Token'}{tip.totalTokens != null && tip.sharePct !== undefined ? ` · ${share(tip.sharePct)}` : ''}</span><small>输入 {format(tip.inputTokens)} · 输出 {format(tip.outputTokens)}</small><small>缓存 {format(tip.cachedTokens)} · {format(tip.requestCount)} 次请求</small>{tip.missingCount > 0 && <small>{missingLabel(tip)}</small>}</div>;
}
function showTip(event, row, setTip) {
  const card = event.currentTarget.closest('.usage-chart-card').getBoundingClientRect(), rect = event.currentTarget.getBoundingClientRect();
  const viewport = event.currentTarget.closest('.settings-body')?.getBoundingClientRect();
  const above = viewport && rect.bottom + 120 > viewport.bottom && rect.top > viewport.top + 120;
  setTip({ ...row, left: Math.max(8, Math.min(rect.left - card.left + rect.width / 2 - 100, card.width - 208)),
    ...(above ? { bottom:card.bottom - rect.top + 8 } : { top:rect.bottom - card.top + 8 }) });
}
function monthLabels(weekMondays) {
  const months = weekMondays.map(day => Number(day.date.slice(5, 7)));
  const firstChange = months.findIndex((month, index) => index > 0 && month !== months[index - 1]);
  return weekMondays.map((_, index) => {
    if (index === 0) return firstChange === -1 || firstChange >= 3 ? `${months[0]}月` : '';
    if (months.length - index < 3) return '';
    return months[index] !== months[index - 1] ? `${months[index]}月` : '';
  });
}
export function UsageHeatmap({ dailySeries }) {
  const [tip, setTip] = useState(null);
  const today = localDateKey(new Date());
  const days = (dailySeries?.length ? dailySeries : emptyDailySeries()).filter(day => day.date <= today);
  const [cursor,setCursor] = useState(null);
  const current = days.some(day=>day.date===cursor) ? cursor : days.at(-1)?.date;
  function navigate(event,index) {
    if (event.key === 'Escape' && tip) {
      event.preventDefault();
      event.stopPropagation();
      setTip(null);
      return;
    }
    const delta = {ArrowUp:-1, ArrowDown:1, ArrowLeft:-7, ArrowRight:7}[event.key];
    if (!delta) return;
    event.preventDefault();
    event.currentTarget.parentElement.children[index+delta]?.focus();
  }
  const weekMondays = days.filter((_, i) => i % 7 === 0);
  const weeks = Math.max(1, weekMondays.length);
  const labels = monthLabels(weekMondays);
  const max = Math.max(1, ...days.map(d => d.totalTokens));
  return <section className="usage-chart-card usage-heatmap" aria-label="每日 Token 活跃热力图"><div className="row spread"><h4 data-setting-id="activity">每日活跃</h4><small className="muted">{weeks >= 48 ? '近一年 · 固定范围' : `最近 ${weeks} 周 · 固定范围`}</small></div>
    <div className="heatmap-calendar" style={{ '--heatmap-weeks': weeks }}><div className="heatmap-dates">{labels.map((label, i) => <span key={weekMondays[i].date}>{label}</span>)}</div><div className="heatmap-body"><div className="heatmap-weekdays">{Array.from({ length: 7 }, (_, i) => <span key={i}>{['一','','三','','五','',''][i]}</span>)}</div><div className="heatmap-grid">{days.map((day,index) => <button tabIndex={current===day.date ? 0 : -1} key={day.date} type="button" className={`heat-cell heat-${heatLevel(day.totalTokens, max)}`} aria-label={`${day.date}，总计 ${format(day.totalTokens)} Token，输入 ${format(day.inputTokens)}，输出 ${format(day.outputTokens)}，缓存 ${format(day.cachedTokens)}，${day.requestCount} 次请求${day.missingCount ? "，"+missingLabel(day) : ""}`} onMouseEnter={event => showTip(event, { ...day, name: day.date }, setTip)} onMouseLeave={() => setTip(null)} onFocus={event => { setCursor(day.date); showTip(event, { ...day, name: day.date }, setTip); }}
      onClick={event => showTip(event, { ...day, name: day.date }, setTip)}
      onBlur={() => setTip(null)} onKeyDown={event => navigate(event,index)} />)}</div></div></div>
    <div className="heatmap-legend"><small>{days[0]?.date ?? today} — {today}</small><span>少</span>{[0,1,2,3,4].map(level => <i key={level} className={`heat-${level}`} />)}<span>多</span></div><TokenTip tip={tip} />
  </section>;
}
export default function UsagePanel({ usage, employees = [], range = 'today', onRangeChange }) {
  const [group, setGroup] = useState('byEmployee'), [tip, setTip] = useState(null);
  const insight = usageInsight(usage, range);
  const rows = usage[group] ?? [];
  const bars = rows.filter(row => Number.isFinite(row.totalTokens) && row.totalTokens > 0).slice().sort((a, b) => b.totalTokens - a.totalTokens);
  const max = Math.max(1, ...bars.map(row => row.totalTokens));
  return <div className="stack usage-panel">{insight && <p className="usage-insight">{insight}</p>}<div className="soft-card usage-overview"><div className="usage-total-strip">{[['totalTokens','总 Token'],['inputTokens','输入'],['outputTokens','输出'],['cachedTokens','缓存'],['requestCount','请求数']].map(([key, label]) => <div key={key}><small>{label}</small><strong title={format(usage.totals[key])}>{compact(usage.totals[key])}</strong></div>)}</div>{onRangeChange && <div className="segments" aria-label="用量时间范围">{[['today','今日'],['7d','近 7 天'],['all','全部']].map(([value,label]) => <button key={value} aria-pressed={range === value} onClick={() => { setTip(null); onRangeChange(value); }}>{label}</button>)}</div>}</div>
    {usage.totals.missingCount > 0 && <p className="muted">{missingLabel(usage.totals)}{usage.totals.totalTokens != null && '，总量与占比仅计算已报告部分。'}</p>}
    <UsageHeatmap dailySeries={usage.dailySeries} />
    <section className="usage-chart-card" aria-label="Token 用量柱状图"><div className="row spread wrap"><h4>用量分布</h4><div className="segments" aria-label="用量分摊视角">{[['byEmployee','按员工'],['byModel','按模型']].map(([value,label]) => <button key={value} aria-pressed={group === value} onClick={() => { setGroup(value); setTip(null); }}>{label}</button>)}</div></div>
      {bars.length ? <div className="usage-bar-chart"><div className="usage-bar-axis" aria-hidden="true"><span>{compact(max)}</span><span>{compact(max / 2)}</span><span>0</span></div><div className="usage-bars">{bars.map(row => <button key={row.employeeId ?? row.modelId ?? 'unassigned'} type="button" className="usage-bar" style={{ '--bar-height': `${row.totalTokens / max * 100}%` }} aria-label={`${row.name}，${share(row.sharePct ?? 0)}，${format(row.totalTokens)} Token`} onMouseEnter={e => showTip(e, row, setTip)} onMouseLeave={() => setTip(null)} onFocus={e => showTip(e, row, setTip)} onBlur={() => setTip(null)} onKeyDown={e => { if (e.key === 'Escape') setTip(null); }}><span className="usage-bar-plot"><span className="usage-bar-fill"><span className="usage-bar-value">{compact(row.totalTokens)}</span></span></span><span className="usage-bar-name">{row.name}</span></button>)}</div></div> : <p className="usage-chart-empty">{usage.totals.requestCount ? usage.totals.totalTokens == null ? '用量未报告' : '已报告 0 Token' : '暂无用量'}</p>}<TokenTip tip={tip} />
    </section>
    <details className="settings-disclosure usage-details"><summary><strong>{group === 'byEmployee' ? '员工用量明细' : '模型用量明细'} · {rows.length} 项</strong></summary>{rows.length ? rows.map(row => <article className="usage-list-row" key={row.employeeId ?? row.modelId ?? 'unassigned'}>{group === 'byEmployee' && <Avatar {...row} {...employees.find(e => e.id === row.employeeId)} size={32} />}<div className="usage-row-name"><strong>{row.name}</strong><small>{row.requestCount > 0 && usageLabel(row.sourceStatus) + ' · '}{format(row.requestCount)} 次请求{row.missingCount > 0 && ' · '+missingLabel(row)}</small></div><div className="usage-row-count"><strong>{row.totalTokens == null ? '未报告' : format(row.totalTokens)+' Token'}</strong><small>输入 {format(row.inputTokens)} · 输出 {format(row.outputTokens)}{row.totalTokens != null && ' · '+share(row.sharePct ?? 0)}</small></div></article>) : <p className="usage-empty">{group === 'byEmployee' ? '暂无员工用量记录' : '暂无模型用量记录'}</p>}</details>
  </div>;
}
