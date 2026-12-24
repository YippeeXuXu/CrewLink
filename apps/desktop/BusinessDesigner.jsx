import { useState } from 'react';
import { CustomSelect } from './components/Select.jsx';
import { businessTemplate, businessDiff, businessBoard, BLOCKS, LABELS, TASK_LABELS, TASK_SLOTS, configIssue, taskLayout, businessEntryFields } from '../../packages/shared/business-board.js';
import { BusinessBoard, stamp } from './BusinessBoard.jsx';

export function BusinessDesigner({ app, template, projects, projectId, save, busy, restore, cancel }) {
  const [config, setConfig] = useState(() => taskLayout(restore?.config ?? app?.draft?.config ?? app?.config ?? businessTemplate(template)));
  const [target, setTarget] = useState((app ? app.projectId : projectId) ?? '');
  const [layouts, setLayouts] = useState({});
  const tasks = config.mode === 'tasks';
  const hideProgress = tasks && config.showProgress === false;
  const switchMode = mode => {
    if (mode === config.mode) return;
    setLayouts({ ...layouts, [config.mode]: config });
    const types = { tasks: 'monthly_plan', snapshot: 'recruitment', events: 'purchase' };
    const next = layouts[mode] ?? businessTemplate(types[mode]);
    const defaultName = [template, ...Object.values(types)].some(type => businessTemplate(type).name === config.name);
    setConfig({ ...next, name: defaultName ? next.name : config.name });
    setError('');
  };
  const [preview, setPreview] = useState(Boolean(restore || app?.draft));
  const [error, setError] = useState('');
  const patch = update => setConfig(previous => ({ ...previous, ...update }));
  const editPage = (i, fields) => patch({ pages: config.pages.map((p, j) => i === j ? { ...p, ...fields } : p) });
  const toggle = (items, item) => items.includes(item) ? items.filter(x => x !== item) : [...items, item];
  const swap = (blocks, i) => { const next = [...blocks]; [next[i], next[i - 1]] = [next[i - 1], next[i]]; return next; };
  const submit = () => {
    const issue = configIssue(config);
    setError(issue);
    if (issue) return;
    if (!preview && app) { setPreview(true); return; }
    if (restore) return save('restore', { id: app.id, version: app.version, target: restore.version });
    return save('publish', { version: app?.version ?? 0, config, ...(target && { projectId: target }),
      ...(app?.id && { id: app.id }), ...(app?.draft && { draftId: app.draft.id, draftUpdatedAt: app.draft.createdAt }) });
  };
  const obsolete = app?.draft && app.version !== app.draft.version;
  const changes = businessDiff(app?.config, config);
  const changeLabel = (key, value) => {
    if (key.startsWith('x')) patch({ extras: config.extras.map(f => f.key === key ? { ...f, label: value } : f) });
    else patch({ labels: { ...config.labels, [tasks ? TASK_SLOTS[key] : key]: value } });
  };
  const fieldLabels = tasks ? TASK_LABELS : LABELS;
  const shownFields = tasks ? businessEntryFields(config).map(field => field.key)
    : [...Object.keys(fieldLabels), ...config.extras.map(x => x.key)].filter(k => k !== 'receipt' || config.mode === 'events');
  const board = <BusinessBoard key={config.mode} app={{ ...app, entries: app?.entries ?? [], versions: app?.versions ?? [], config }} preview />;
  return <div className="biz-stack biz-designer">
    {app?.draft && <p>{app.draft.employee} 于 {stamp(app.draft.createdAt)} 更新草案，尚未发布。</p>}
    {obsolete && <p className="error">应用已有新版本。请丢弃过时的草案并根据最新版本重新起草。</p>}
    {preview ? <>
      <section className="biz-card">
        <h3>{config.name} · {projects.find(p => p.id === target)?.name || '本机应用库'}</h3>
        {changes.map((x, i) => <p key={i}>{x}</p>)}
        {!changes.length && <p>布局与当前版本一致。</p>}
        {app?.id && <p>全部 {app.entries.length} 条原始记录保留。新口径显示 {businessBoard(config, app.entries, Date.now()).rows.length} 项。</p>}
      </section>
      {board}
    </> : <>
      <div className="biz-grid biz-basics">
        <label>应用名称<input maxLength={200} value={config.name} onChange={e => patch({ name: e.target.value })} /></label>
        <label>放到哪里<CustomSelect label="放到哪里" value={target} disabled={Boolean(app)} onChange={setTarget}
          options={[{ value: '', label: '本机应用库' }, ...projects.map(p => ({ value: p.id, label: p.name }))]} /></label>
        <label>模板类型<CustomSelect label="模板类型" disabled={Boolean(app)} value={config.mode} onChange={switchMode}
          options={[{ value: 'tasks', label: '任务与进度跟踪' }, { value: 'snapshot', label: '数量缺口汇总' }, { value: 'events', label: '分批明细核对' }]} /></label>
      </div>
      {tasks && <label className="biz-check"><input type="checkbox" checked={!hideProgress}
        onChange={event => patch({ showProgress: event.target.checked })} />启用百分比进度</label>}
      {board}
      <details className="biz-card"><summary>高级设置（口径、字段与页面组件）</summary>
      <div className="biz-stack">
      <small>数据关系 · {config.mode === 'events' ? '按编号关联分批明细' : '按唯一编号更新'}</small>
      <div className="biz-grid">
        {!hideProgress && <label>计量单位<input maxLength={100} disabled={tasks} value={config.unit} onChange={e => patch({ unit: e.target.value })} /></label>}
        {!tasks && <label>差额口径<CustomSelect label="差额口径" value={config.formula} onChange={formula => patch({ formula })}
          options={[{ value: 'shortfall', label: '目标减完成，最低为零' }, { value: 'balance', label: '目标减完成，保留负数' }]} /></label>}
        {['staleDays', 'periodDays'].map(key => <label key={key}>{key === 'staleDays' ? '超过几天视为过期（0 表示不限）' : '统计最近几天更新（0 表示全部）'}
          <input type="number" min="0" max="36500" value={config[key]} onChange={e => patch({ [key]: Math.min(36500, Math.max(0, Math.trunc(Number(e.target.value)))) })} /></label>)}
      </div>
      <details className="biz-card"><summary>字段名与必填项</summary>
        <div className="biz-grid">{shownFields.map(key => {
          const extra = config.extras.find(x => x.key === key);
          return <div key={key}><label>{fieldLabels[key] ?? '附加字段'}
            <input maxLength={100} value={extra?.label ?? config.labels[tasks ? TASK_SLOTS[key] : key]} onChange={e => changeLabel(key, e.target.value)} /></label>
            <div className="biz-line">{['receipt', 'code'].includes(key) ? <small>必填 · 用于去重</small> : key === 'name' ? <small>必填</small> : key === 'gap' ? <small>自动计算</small> :
              <label className="biz-check"><input type="checkbox" checked={config.required.includes(key)} onChange={() => patch({ required: toggle(config.required, key) })} />必填</label>}
              {extra && <button className="biz-link" onClick={() => patch({ extras: config.extras.filter(f => f.key !== key), required: config.required.filter(k => k !== key) })}>移除字段</button>}</div>
          </div>;
        })}</div>
        <button className="biz-link" disabled={config.extras.length >= 50} onClick={() => patch({ extras: [...config.extras, { key: 'x' + crypto.randomUUID().replaceAll('-', ''), label: '附加字段' + (config.extras.length + 1) }] })}>添加文本字段</button>
      </details>
      <h3>页面与组件布局</h3>
      {config.pages.map((p, i) => <section key={i} className="biz-card biz-stack">
        <div className="biz-line"><label>第 {i + 1} 页<input maxLength={100} value={p.name} onChange={e => editPage(i, { name: e.target.value })} /></label>
          {config.pages.length > 1 && <button className="biz-link" onClick={() => patch({ pages: config.pages.filter((_, j) => j !== i) })}>删除此页</button>}</div>
        <div className="biz-blocks">{p.blocks.map((key, j) => <span key={j}>
          <button title="移到前一位" disabled={!j} onClick={() => editPage(i, { blocks: swap(p.blocks, j) })}>←</button>{BLOCKS[key]}{hideProgress && key === 'progress' && '（已隐藏）'}
          <button aria-label={'移除' + BLOCKS[key]} onClick={() => editPage(i, { blocks: p.blocks.filter((_, index) => index !== j) })}>×</button></span>)}</div>
        <div className="biz-blocks">{Object.entries(BLOCKS).filter(([key]) => (!hideProgress || key !== 'progress')).map(([key, label]) =>
          <button key={key} disabled={p.blocks.length >= 50} onClick={() => editPage(i, { blocks: [...p.blocks, key] })}>＋ {label}</button>)}</div>
      </section>)}
      <button className="biz-link" disabled={config.pages.length >= 50} onClick={() => patch({ pages: [...config.pages, { name: '新页面', blocks: ['table'] }] })}>添加页面</button>
      </div></details>
    </>}
    {error && <p className="error" role="alert">{error}</p>}
    <footer className="biz-actions">
      {app?.draft && <button className="quiet-button" disabled={busy} onClick={() => save('dismiss', { id: app.draft.id, draftUpdatedAt: app.draft.createdAt })}>丢弃草案</button>}
      <button className="secondary-button" disabled={busy} onClick={preview && !restore ? () => setPreview(false) : cancel}>{preview && !restore ? '返回编辑' : '取消'}</button>
      <button className="primary-button" disabled={busy || obsolete || (preview && !restore && !changes.length)} onClick={submit}>
        {restore ? '确认恢复布局' : preview ? '确认发布' : app ? '预览变更' : '直接创建并发布'}</button>
    </footer>
  </div>;
}
