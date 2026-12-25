import { useState } from 'react';
import { InfoTip } from './components/InfoTip.jsx';
import { CustomSelect } from './components/Select.jsx';
import { BLOCKS, businessBoard, businessEntryFields, formulaText, TASK_STATUSES, taskTone, taskLayout } from '../../packages/shared/business-board.js';
import { Modal } from './ui.jsx';

export const stamp = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
const valueText = n => n == null ? '待填报' : n.toLocaleString('zh-CN');
const statuses = { active: '当前采用', pending: '待确认', replaced: '已替换', rejected: '保留原记录' };

export function BusinessSource({ entry, app }) {
  const { source, values, kind, status, createdAt, version, resolvedAt } = entry;
  const config = app.versions.find(x => x.version === version)?.config ?? app.config;
  return <article className="biz-source">
    <div className="biz-line"><strong>{source.file}{source.sheet && ' · ' + source.sheet + ' · 第 ' + source.line + ' 行'}</strong><span>{statuses[status]}</span></div>
    <small>{stamp(createdAt)} · {source.submittedBy} · 第 {version} 版{resolvedAt ? ' · 处理于 ' + stamp(resolvedAt) : ''}</small>
    <dl>{businessEntryFields(config, kind).map(({ key, label }) => <div key={key}>
      <dt>{source.columns?.[key] || label}</dt><dd>{values[key] ?? '待填报'}</dd>
    </div>)}</dl>
    {source.deliveryId && <details><summary>查看收件来源</summary>
      {source.site && <p>{source.site} · 第 {source.originalVersion} 版 · {stamp(source.submittedAt)}</p>}
      {source.projectId && <p>站点项目 · {source.projectId}</p>}
      <p>授权编号 · {source.linkId ?? source.sourceId}</p><p>提交编号 · {source.deliveryId}</p></details>}
    {source.hash && <details><summary>核对原表</summary>
      {source.original && <><p>导入时的第 {source.line} 行 · 仅保留选中的列</p>
        <dl>{source.original.map(cell=><div key={cell.column}>
          <dt>第 {cell.column} 列 · {cell.label}</dt><dd>{cell.value || '空白'}</dd></div>)}</dl></>}
      <small>文件防伪码 {source.hash}</small></details>}
  </article>;
}

function previewEntries(config, now) {
  const month = new Date(now).toLocaleDateString('sv-SE').slice(0, 7);
  const project = config.name === '项目任务看板';
  const values = config.mode === 'tasks' ? [
    { code: 'T-001', name: project ? '确认上线范围' : '汇总上月销售数据', group: '销售部', category: project ? '需求' : '数据分析', owner: '陈宁', dueDate: month + '-08', status: '已完成', progress: 100 },
    { code: 'T-002', name: project ? '搭建客户试用环境' : '整理重点客户回访', group: '销售部', category: project ? '实施' : '客户维护', owner: '周雨', dueDate: month + '-20', status: '进行中', progress: 65 },
    { code: 'T-003', name: project ? '安排首轮验收' : '确认新品推广排期', group: '市场部', category: project ? '验收' : '活动策划', owner: '林可', dueDate: month + '-25', status: '有卡点', progress: 30, note: project ? '待客户确认' : '等待设计稿' },
  ] : config.mode === 'events' ? [
    { code: 'PO-01', title: '包装纸箱', group: '新源包装', plan: 500 },
    { code: 'PO-01', receipt: 'R-01', actual: 300 },
    { code: 'PO-02', title: '标签纸', group: '明光印务', plan: 200 },
  ] : [
    { code: 'A-01', title: '客户经理', group: '销售部', plan: 5, actual: 3, stage: '复试中' },
    { code: 'A-02', title: '产品设计师', group: '产品部', plan: 2, actual: 2, stage: '已到岗' },
  ];
  return values.map((row, i) => ({ id: 'sample' + i, values: row, status: 'active', createdAt: now,
    version: 1, kind: row.receipt ? 'event' : 'base', source: { file: '示例数据', submittedBy: '示例' } }));
}

const chartColors = ['chart-accent', 'success', 'amber', 'danger', 'muted'];
const statusColors = { 未开始: 'muted', 进行中: 'chart-accent', 已完成: 'success', 有卡点: 'amber', 已延期: 'danger' };

function DonutChart({ title, pairs, statuses = false }) {
  const total = pairs.reduce((sum, [, count]) => sum + count, 0);
  let offset = 0;
  const visible = pairs.filter(([, count]) => count > 0);
  if (visible.length > chartColors.length) {
    visible.sort((a, b) => b[1] - a[1]);
    const rest = visible.splice(chartColors.length - 1);
    visible.push(['其余 ' + rest.length + ' 组', rest.reduce((sum, [, count]) => sum + count, 0)]);
  }
  const segments = visible.map(([label, count], index) => {
    const share = count * 100 / total;
    const gap = count === total ? 0 : Math.min(0.8, share / 5);
    const color = statuses ? statusColors[label] : chartColors[index];
    const segment = { label, count, color: 'var(--' + color + ')', start: offset + gap / 2,
      length: share - gap, percent: share < 1 ? '<1%' : Math.round(share) + '%' };
    offset += share;
    return segment;
  });
  return <section className="biz-card biz-distribution"><h3>{title}</h3>
    <div className="biz-chart">
      <div className="biz-donut">
        <svg viewBox="0 0 100 100" fill="none" strokeWidth="13" aria-hidden="true">
          {!total && <circle cx="50" cy="50" r="42" stroke="var(--divider)" />}
          {segments.map(({ start, length, color }) => <circle key={color} cx="50" cy="50" r="42"
            pathLength="100" stroke={color} strokeDasharray={length + ' 100'} strokeDashoffset={-start} transform="rotate(-90 50 50)" />)}
        </svg>
        <div><strong>{valueText(total)}</strong><small>总事项</small></div>
      </div>
      <div className="biz-legend">
        {!total && <small>暂无已填报记录</small>}
        {segments.map(({ label, count, color, percent }) => <div key={color}>
          <i style={{ background: color }} /><span title={label}>{label}</span><strong>{valueText(count)}</strong><small>{percent}</small>
        </div>)}
      </div>
    </div>
  </section>;
}

function BarList({ title, pairs }) {
  const max = Math.max(...pairs.map(([, n]) => Math.abs(n)), 1);
  return <section className="biz-card"><h3>{title}</h3>{!pairs.length && <p>暂无已填报记录</p>}
    {pairs.map(([label, n]) => <div className="biz-bar" key={label}>
      <span>{label}</span><meter min="0" max={max} value={Math.abs(n)} aria-label={label} />
      <strong>{valueText(n)}</strong>
    </div>)}</section>;
}

function TaskMetrics({ totals, show }) {
  const labels = { total: '总事项', completed: '已完成', inProgress: '进行中', blockedOrDelayed: '有卡点 / 已延期', averageProgress: '平均完成度' };
  return <div className="biz-metrics biz-task-metrics">
    {Object.keys(totals).map(key =>
    <button key={key} className="biz-card" onClick={() => show(null)} title="查看计算口径与来源"
      data-tone={key === 'completed' ? 'success' : key === 'blockedOrDelayed' ? 'danger' : undefined}>
      <span>{labels[key]}</span><strong>{totals[key] == null ? '—' : totals[key] + (key === 'averageProgress' ? '%' : '')}</strong>
    </button>)}</div>;
}

function TaskCell({ field, row, show }) {
  if (field === 'code') return <>
    <button className="biz-link" onClick={() => show(row.code)}>{row.code}</button>
    {row.conflict && <small>待确认</small>}{row.stale && <small>已过期</small>}
  </>;
  if (field === 'status') return <span className="biz-badge" data-tone={taskTone(row.status)}>{row.status}</span>;
  if (field === 'progress') return <span className="biz-percent" data-tone={taskTone(row.status)}>
    <progress value={row.progress} max="100" aria-label={row.name + '完成进度'} />{row.progress}%
  </span>;
  return row[field] ?? '—';
}

function Details({ rows, config, show }) {
  const [limit, setLimit] = useState(60);
  const tasks = config.mode === 'tasks';
  const columns = tasks ? businessEntryFields(config) : ['code', 'title', 'group', 'plan', 'actual', 'gap', 'stage', 'reporter', ...config.extras.map(f => f.key)]
    .map(key => ({ key, label: config.labels[key] ?? config.extras.find(f => f.key === key)?.label }));
  return <section className="biz-card"><h3>逐项明细 · {rows.length}</h3>
    <div className="biz-table"><table><thead><tr>{columns.map(({ key, label }) => <th key={key}>{label}</th>)}{!tasks && <th>状态</th>}</tr></thead>
      <tbody>{rows.slice(0, limit).map(row => <tr key={row.code}>{columns.map(({ key, label }) => <td key={key} data-label={label} data-field={key}>{tasks
        ? <TaskCell field={key} row={row} show={show} />
        : key === 'code' ? <button className="biz-link" onClick={() => show(row.code)}>{row.code}</button>
        : ['plan', 'actual', 'gap'].includes(key) ? valueText(row[key]) : row[key] ?? '—'}</td>)}
        {!tasks && <td data-label="状态">{[row.conflict && '待确认', row.stale && '已过期', row.gap == null && '待填报'].filter(Boolean).join(' · ') || '已填报'}</td>}
      </tr>)}</tbody></table></div>
    {!rows.length && <p>暂无记录</p>}
    {limit < rows.length && <button className="biz-link" onClick={() => setLimit(limit + 60)}>加载更多</button>}
  </section>;
}

export function BusinessBoard({ app, preview = false }) {
  const config = taskLayout(app.config);
  const now = Date.now(), tasks = config.mode === 'tasks', sample = preview && !app.entries.length;
  const entries = sample ? previewEntries(config, now) : app.entries;
  const [status, setStatus] = useState(''), [category, setCategory] = useState('');
  const [page, setPage] = useState(0), [filter, setFilter] = useState(''), [drill, setDrill] = useState(null);
  const [limit, setLimit] = useState(30);
  const blocks = (config.pages[page] ?? config.pages[0]).blocks.filter(key => !tasks || config.showProgress !== false || key !== 'progress');
  const group = blocks.includes('filter') ? filter : '';
  const currentStatus = blocks.includes('filter') ? status : '';
  const categoryField = tasks && businessEntryFields(config).find(field => field.key === 'category');
  const currentCategory = categoryField && blocks.includes('filter') ? category : '';
  const clearFilters = () => { setFilter(''); setCategory(''); setStatus(''); };
  const { rows, totals, groups, categories, missing, stale, byStatus, byGroup, byCategory } =
    businessBoard(config, entries, now, group, currentStatus, currentCategory);
  const explanation = (!preview || config.periodDays > 0) && <div className="biz-line">
    <small>{config.periodDays ? '近 ' + config.periodDays + ' 天' : '统计口径'}</small>
    <InfoTip label="统计口径说明" text={formulaText(config)} />
  </div>;
  const selection = new Set(rows.map(x => x.code));
  const records = entries.filter(row => selection.has(row.values.code) && (drill?.code == null || row.values.code === drill.code));
  const show = code => { setLimit(30); setDrill({ code }); };
  const component = key => {
    switch (key) {
      case 'filter': if (tasks) return <div className="biz-line biz-filters">
        <CustomSelect label={config.labels.group} value={group} onChange={setFilter}
          options={[{ value: '', label: '全部' + config.labels.group }, ...groups.map(value => ({ value, label: value }))]} />
        {categoryField && <CustomSelect label={categoryField.label} value={currentCategory} onChange={setCategory}
          options={[{ value: '', label: '全部' + categoryField.label }, ...categories.map(value => ({ value, label: value }))]} />}
        <CustomSelect label={config.labels.gap} value={currentStatus} onChange={setStatus}
          options={[{ value: '', label: '全部状态' }, ...TASK_STATUSES.map(value => ({ value, label: value }))]} />
        {(group || currentCategory || currentStatus) && <button className="biz-link" onClick={clearFilters}>重置筛选</button>}
        {explanation}
      </div>;
      return <div className="biz-line"><label>{config.labels.group} <CustomSelect label={config.labels.group} value={group} onChange={setFilter}
        options={[{ value: '', label: '全部' }, ...groups.map(x => ({ value: x, label: x }))]} /></label>
        <span>{rows.length} 项 · {missing} 项待填报 · {stale} 项已过期</span></div>;
      case 'metrics': if (tasks) return <TaskMetrics totals={totals} show={show} />;
      return <div className="biz-metrics">{Object.entries(totals).map(([field, { value, count }]) =>
        <button key={field} className="biz-card" onClick={() => show(null)}>
          <span>{config.labels[field]}</span><strong>{valueText(value)} {value != null && <small>{config.unit}</small>}</strong>
          <small>{count}/{rows.length} 项有值 · 核对来源</small></button>)}</div>;
      case 'table': return <Details rows={rows} config={config} show={show} />;
      case 'timeline': return <section className="biz-card"><div className="biz-line"><h3>{BLOCKS[key]}</h3><button className="biz-link" onClick={() => show(null)}>全部记录</button></div>
        {records.slice(0, 8).map(x => <button className="biz-log" key={x.id} onClick={() => show(x.values.code)}>
          <span>{x.values.code} · {x.source.file}</span><span>{statuses[x.status]} · {stamp(x.createdAt)}</span></button>)}
        {!records.length && <p>暂无更新</p>}</section>;
      case 'funnel': if (tasks) return <BarList title="任务进展" pairs={[
        ['总事项', rows.length], ['已开始', rows.filter(row => row.status !== '未开始').length], ['已完成', totals.completed],
      ]} />;
      return <BarList title="达成漏斗 · 记录数" pairs={[
        ['全部记录', rows.length], ['已填报', rows.length - missing], ['达到目标', rows.filter(x => x.gap != null && x.gap <= 0).length],
      ]} />;
      case 'progress': {
        if (tasks) return <section className="biz-card"><h3>平均完成度 · {totals.averageProgress == null ? '—' : totals.averageProgress + '%'}</h3>
          <progress value={totals.averageProgress ?? 0} max="100" aria-label="平均完成度" /></section>;
        const valid = rows.filter(x => x.plan > 0 && x.actual != null);
        const amount = valid.reduce((n, row) => n + Math.min(row.actual, row.plan), 0);
        const target = valid.reduce((n, row) => n + row.plan, 0);
        return <section className="biz-card"><div className="biz-line"><h3>完成进度 <InfoTip label="完成进度说明" text={`按目标量加权，仅计目标大于零且已填报的 ${valid.length} 项，单项上限为 100%。`} /></h3><strong>{target ? (100 * amount / target).toFixed(1) + '%' : '待填报'}</strong></div>
          {target > 0 && <progress value={amount} max={target} aria-label="完成进度" />}</section>;
      }
      case 'distribution': case 'trend': {
        if (tasks && key === 'distribution') return <div className="biz-distributions">
          <DonutChart title="状态分布" pairs={byStatus} statuses />
          <DonutChart title={config.labels.group + '分布'} pairs={byGroup} />
          {categoryField && <DonutChart title={categoryField.label + '分布'} pairs={byCategory} />}
        </div>;
        const trend = key === 'trend', map = new Map();
        for (const row of rows) {
          if (!trend && row.gap == null) continue;
          const label = trend ? new Date(row.updatedAt).toLocaleDateString('sv-SE') : row.group || '未分组';
          map.set(label, (map.get(label) ?? 0) + (trend ? 1 : row.gap));
        }
        const pairs = [...map];
        if (trend) pairs.sort(([a], [b]) => a.localeCompare(b));
        return <BarList title={trend ? '按最后更新日统计的记录数' : '各' + config.labels.group + '的' + config.labels.gap + '（' + config.unit + '）'} pairs={pairs} />;
      }
    }
  };
  return <div className={['biz-stack', 'biz-board', tasks && 'biz-tasks', preview && 'biz-preview'].filter(Boolean).join(' ')}>
    {preview && <div className="biz-line biz-preview-title"><h3>{config.name || '应用预览'}</h3>
      <small>{sample ? '示例数据 · 发布后不会保留' : '实时预览 · 使用现有记录'}</small></div>}
    {config.pages.length > 1 && <div className="biz-tabs">{config.pages.map((p, i) => <button key={i} aria-pressed={page === i}
      onClick={() => { setPage(i); clearFilters(); }}>{p.name}</button>)}</div>}
    {(!tasks || !blocks.includes('filter')) && explanation}
    {!blocks.length && <small>本页没有可显示的组件。请在布局中添加组件或启用百分比进度。</small>}
    {blocks.map((key, i) => <div key={i}>{component(key)}</div>)}
    {drill && <Modal title={drill.code ? '原始记录 · ' + drill.code : '计算口径与来源'} onClose={() => setDrill(null)}>
      <div className="biz-stack"><p>{formulaText(config)}{(group || currentCategory || currentStatus) && ' 当前筛选为' + [group, currentCategory, currentStatus].filter(Boolean).join('、') + '。'}</p>
        <div className="inset-card inset-rows">{records.slice(0, limit).map(x => <BusinessSource key={x.id} entry={x} app={app} />)}</div>
        {!records.length && <p>暂无记录</p>}
        {records.length > limit && <button className="biz-link" onClick={() => setLimit(limit + 30)}>加载更多</button>}</div>
    </Modal>}
  </div>;
}
