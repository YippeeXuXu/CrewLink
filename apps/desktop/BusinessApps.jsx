import { useEffect, useRef, useState } from 'react';
import { InfoTip } from './components/InfoTip.jsx';
import { CustomSelect } from './components/Select.jsx';
import { invoke } from './api.js';
import { Icon, Modal, errorText } from './ui.jsx';
import { buildImportTemplateCsv, businessEntryFields, importHeader, importedProgress, suggestTaskCode, TASK_STATUSES } from '../../packages/shared/business-board.js';
import { BusinessBoard, BusinessSource, stamp } from './BusinessBoard.jsx';
import { BusinessDesigner } from './BusinessDesigner.jsx';
import { copyText } from './clipboard.js';

const messages = {
  'business/no-network': '未能开启局域网服务，请检查本机是否连接了可用的局域网。',
  'business/grant-limit': '本机最多同时开启 20 个授权链接，请先撤销不再使用的链接。',
  'business/changed': '内容已有变化，请关闭后刷新再试。',
  'business/unavailable': '应用或项目已不可用，请刷新列表。',
  'business/expired': '导入预览已过期，请重新选择文件。',
  'business/progress': '请填写 0 到 100 的整数。导入 Excel 时请核对进度单位。',
  'business/status': '当前状态请填写未开始、进行中、已完成、有卡点或已延期。',
  'business/date': '截止日期请填写有效日期，如 2026-12-31。',
  'business/number': '数量请填写 0 至 999999999999999 的整数，也可留空待填报。',
  'business/required': '请检查每行必填项。',
  'business/field': '请检查字段内容，单项最多 4,000 字。',
  'business/missing-base': '找不到对应的主记录，请先填报主表并核对编号。',
  'business/invalid-table': '表格没有有效数据或格式有误，请将字段名放在第一行。',
  'business/mapping': '请为必填字段选择对应列，不能重复使用同一列。',
  'business/file-type': '每次请选择一个 Excel（.xlsx）或 UTF-8 CSV 文件。',
  'business/too-large': '表格或应用记录过多，请拆分数据。每次最多导入 100 万行、1,024 列，文件上限 200 MB。',
  'business/formula': '所选列含公式，请先将结果粘贴为数值后导入。',
  'business/invalid-config': '请核对字段、页面和组件设置。',
  'doc/': '无法读取表格，请检查文件格式、编码和大小。',
};
function friendly(error) {
  return Object.entries(messages).find(([key]) => String(error?.message).includes(key))?.[1] ?? errorText(error);
}
function kindLabel(config, kind) {
  if (config.mode === 'tasks') return '工作事项';
  return config.mode === 'snapshot' ? '填报' : kind === 'base' ? config.labels.plan + '主表' : config.labels.actual + '明细';
}
function downloadTemplate(config, kind) {
  const blob = new Blob([buildImportTemplateCsv(config, kind)], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = (config.name + '-' + kindLabel(config, kind)).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') + '-导入模板.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function EntryForm({ app, save, busy, table, initialKind, importing = Boolean(table) }) {
  const [kind, setKind] = useState(initialKind ?? 'base'), [sheet, setSheet] = useState(0);
  const [overrides, setOverrides] = useState({});
  const tasks = app.config.mode === 'tasks';
  const requireStatus = tasks && app.config.required.includes('status');
  const [status, setStatus] = useState(requireStatus ? '' : '进行中');
  const [scale, setScale] = useState('');
  const fields = businessEntryFields(app.config, kind), selected = table?.sheets[sheet];
  const mapping = {};
  const aliases = tasks ? { group: ['部门', '部门 / 分类', '部门 / 分类 *', '项目阶段', '项目阶段 *', '分组'], category: ['分类'], status: ['状态'], progress: ['进度', '完成度', '完成进度（%）'], note: ['备注'], name: ['事项', '任务名称'] } : {};
  if (selected) for (const field of fields) {
    const { key, label } = field;
    const exact = selected.headers.indexOf(importHeader(field));
    const index = overrides[key] ?? (exact >= 0 ? exact : selected.headers.findIndex(h =>
      h === label.trim() || h === key || (aliases[key]?.includes(h) && !fields.some(other => other.key !== key && other.label.trim() === h))));
    if (index >= 0) mapping[key] = index;
  }
  const progressColumn = mapping.progress;
  const excelProgress = table?.fractionToken && progressColumn != null;
  const hint = selected?.progressUnits?.[progressColumn];
  const chooseScale = excelProgress && hint !== 'formatted';
  const unit = scale || hint;
  const missingUnit = chooseScale && !unit;
  const previewCell = (raw, row, col) => {
    if (!excelProgress || col !== progressColumn || !raw) return raw ?? '';
    const formatted = selected.previewPercentColumns?.[row]?.includes(col);
    if (!formatted && missingUnit && !/[%％]$/.test(raw)) return raw + ' → 待选单位';
    const value = importedProgress(raw, formatted ? 'fraction' : unit);
    return raw + ' → ' + (value === null ? '格式有误' : value + '%');
  };
  const missingColumn = selected && fields.some(({ required, key }) => required && mapping[key] == null);
  const incomplete = missingColumn || missingUnit || (!selected && requireStatus && !status);
  const submit = event => {
    event.preventDefault();
    if (incomplete || (importing && !selected)) return;
    const payload = { id: app.id, version: app.version, kind };
    if (selected) return save('import', { ...payload, token: chooseScale && unit === 'fraction' ? table.fractionToken : table.token, sheet, mapping });
    save('submit', { ...payload, values: Object.fromEntries(new FormData(event.currentTarget)) });
  };
  return <form className="biz-stack" onSubmit={submit}>
    {app.config.mode === 'events' && <div className="biz-tabs">{['base', 'event'].map(k =>
      <button type="button" disabled={busy} key={k} aria-pressed={k === kind} onClick={() => { setOverrides({}); setKind(k); }}>{kindLabel(app.config, k)}</button>)}</div>}
    {importing && <>
      <div className="biz-line">
        <button type="button" className="secondary-button" onClick={() => downloadTemplate(app.config, kind)}>下载导入模板</button>
        <InfoTip label="导入模板说明" text="支持 Excel（.xlsx）和 UTF-8 CSV。模板中 * 为必填项，请替换示例行后导入。" />
        <button type="button" className={selected ? 'secondary-button' : 'primary-button'} disabled={busy}
          onClick={() => save('pick', { id: app.id }, kind)}>{selected ? '重新选择文件' : '选择文件'}</button>
      </div>
    </>}
    {(!importing || selected) && <>
    {selected && <><p>{table.file} · {selected.count} 行</p>
      <label>工作表<CustomSelect label="工作表" value={sheet} onChange={index => { setOverrides({}); setScale(''); setSheet(index); }}
        options={table.sheets.map((s, i) => ({ value: i, label: s.name }))} /></label>
      <div className="biz-table"><table><thead><tr>{selected.headers.map((x, i) => <th key={i}>{x || '未命名列'}</th>)}</tr></thead>
        <tbody>{selected.preview.map((row, i) => <tr key={i}>{selected.headers.map((header, j) => <td key={j} data-label={header || `第 ${j + 1} 列`}>{previewCell(row[j], i, j)}</td>)}</tr>)}</tbody></table></div></>}
    <div className="biz-grid" key={kind}>
      {fields.map(({ key, label, required, number }) => <label key={key}>{label}{required && ' *'}
        {selected ? <CustomSelect label={label} required={required} value={mapping[key] ?? ''}
          onChange={index => { if (key === 'progress') setScale(''); setOverrides({ ...overrides, [key]: index === '' ? -1 : index }); }}
          options={[{ value: '', label: required ? '请选择对应列' : '不导入此列' },
            ...selected.headers.flatMap((x, i) => x ? [{ value: i, label: `${i + 1} · ${x}` }] : [])]} />
          : tasks && key === 'status' ? <CustomSelect name={key} label={label} required={required} value={status} onChange={setStatus}
            options={TASK_STATUSES.map(value => ({ value, label: value }))} />
          : tasks && key === 'progress' ? <input name={key} type="number" min="0" max="100" step="1" required={required}
            placeholder={!required && status === '已完成' ? '留空按 100% 计' : '0–100，单位为 %'} />
          : tasks && key === 'dueDate' ? <input name={key} type="date" required={required} />
          : <input name={key} defaultValue={tasks && key === 'code' ? suggestTaskCode(app.entries) : undefined} maxLength={number ? 15 : 4000} required={required} inputMode={number ? 'numeric' : 'text'} placeholder={number ? '整数，0 表示已确认没有' : ''} />}
      </label>)}
    </div>
    {chooseScale && <label>无百分号的进度数值<CustomSelect label="进度单位" required value={unit ?? ''} onChange={setScale}
      placeholder="请选择进度单位" options={[{ value: 'integer', label: '整数 0–100（1 表示 1%）' },
        { value: 'fraction', label: '比例 0–1（1 表示 100%）' }]} /></label>}
    {missingUnit && <small role="status">仅凭 0 和 1 无法判断进度单位。请选择 1 → 1% 或 1 → 100%，再确认导入。</small>}
    <footer className="biz-actions">
      <InfoTip label="去重和填报规则" text={<>{kind === 'event' ? '按' + app.config.labels.code + '与' + app.config.labels.receipt + '联合去重。' : '按' + app.config.labels.code + '去重。'}重复记录跳过，内容不同的记录留待确认。{!tasks ? '空白表示待填报。' : app.config.showProgress !== false && (app.config.required.includes('progress') ? '请填写完成进度。' : '已完成的事项留空按 100% 计，其他空白进度按 0% 计。')}</>} />
      <button className="primary-button" disabled={busy || incomplete} type="submit">{selected ? '确认导入' : '提交填报'}</button></footer>
    </>}
  </form>;
}

function Conflicts({ app, save, busy }) {
  const active = app.entries.filter(x => x.status === 'active');
  return <div className="biz-stack">{app.entries.filter(x => x.status === 'pending').slice(0, 30).map(x => {
    const current = active.find(a => x.kind === a.kind && x.key === a.key);
    const decide = choice => save('resolve', { id: app.id, entryId: x.id, currentId: current.id, choice });
    return <section key={x.id} className="biz-card biz-stack">
      <h3>{x.values.code} · {kindLabel(app.config, x.kind)}</h3>
      <div className="biz-grid"><BusinessSource entry={current} app={app} /><BusinessSource entry={x} app={app} /></div>
      <div className="biz-actions"><button className="secondary-button" disabled={busy} onClick={() => decide('keep')}>保留原记录</button>
        <button className="primary-button" disabled={busy} onClick={() => decide('accept')}>采用新记录</button></div>
    </section>;
  })}</div>;
}

const templates = [
  ['monthly_plan', '每月工作计划完成进度', '跟踪事项、负责人、截止日与状态，可选百分比进度', 'chart'],
  ['project_tasks', '项目任务看板', '按部门、分类与负责人跟进任务和卡点', 'apps'],
  ['recruitment', '招聘进度', '按岗位汇总需求、到岗与缺口', 'team'],
  ['purchase', '采购收货', '关联订单与分批收货，核对未到数量', 'work'],
];

function LinkForm({ app, save, busy, link }) {
  const [copied, setCopied] = useState('');
  const accessName = access => access === 'view' ? '仅查看汇总' : '仅填报 · ' + kindLabel(app.config, access);
  const submit = e => {
    e.preventDefault();
    save('share', { id: app.id, version: app.version, ...Object.fromEntries(new FormData(e.currentTarget)) });
  };
  return <div className="biz-stack">
    <div className="biz-line"><strong>局域网访问</strong>
      <InfoTip label="局域网授权说明" text="仅适用于可信局域网，使用 HTTP。持链接者可按授权范围访问，维护和冲突处理只在本机进行。主机需保持在线。链接 8 小时后过期，退出应用、发布新版本、恢复布局或解散项目群也会停止访问。" />
    </div>
    {link ? <div className="biz-stack inset-card inset-body"><label>授权链接（仅显示一次）<input readOnly value={link.url} onFocus={e => e.target.select()} /></label>
      <button className="primary-button" onClick={async () => {
        try { await copyText(link.url); setCopied('已复制'); } catch { setCopied('请选中上方链接手动复制'); }
      }}>{copied || '复制链接'}</button></div> :
      <form className="biz-stack inset-card inset-rows" onSubmit={submit}>
        <label>授权给<input name="reporter" maxLength={60} required pattern=".*\S.*" placeholder="填写姓名，作为填报来源" /></label>
        <label>访问范围<CustomSelect label="访问范围" name="access"
          options={['base', ...(app.config.mode === 'events' ? ['event'] : []), 'view'].map(value => ({ value, label: accessName(value) }))} /></label>
        <label>限定{app.config.labels.code}<input name="code" maxLength={4000} placeholder="留空允许全部编号" /></label>
        <button className="primary-button" disabled={busy}>开启局域网并生成链接</button>
      </form>}
    <div className="inset-card inset-rows">{app.grants.map(grant => <div className="biz-line" key={grant.grantId}>
      <div><strong>{grant.reporter} · {accessName(grant.access)}</strong><p>{grant.code || '全部编号'} · {stamp(grant.expires)} 到期</p></div>
      <button className="secondary-button" disabled={busy} onClick={() => save('revoke', { id: app.id, grantId: grant.grantId })}>撤销</button>
    </div>)}</div>
  </div>;
}

function formSummary(config) {
  const fields = businessEntryFields(config, 'base');
  const required = fields.filter(field => field.required).map(field => field.label);
  const optional = fields.filter(field => !field.required).map(field => field.label);
  return ('请点击「去填报」，填写' + required.join('、') + '。' +
    (optional.length ? '可补充' + optional.join('、') + '。' : '')).replace(/[\[\]\r\n]/g, ' ');
}

export async function sendGroupForm(app, project) {
  const targetProjectId = project.id;
  const name = app.config.name.replace(/[\[\]|\r\n]/g, ' ').trim() || '业务填报';
  const text = formSummary(app.config) + '\n[crewlink-form:' + app.id + '|' + name + ']';
  return invoke('chat:send', { roomId: targetProjectId, text });
}

function GroupForm({ app, projects, busy, send }) {
  const [target, setTarget] = useState(app.projectId ?? '');
  const project = projects.find(p => p.id === target);
  return <div className="biz-stack">
    <label>项目群<CustomSelect label="项目群" value={target} placeholder="请选择项目群" disabled={busy || !projects.length}
      onChange={setTarget} options={projects.map(p => ({ value: p.id, label: p.name }))} /></label>
    {!projects.length && <small>暂无可选项目群，请先创建项目群。</small>}
    <section className="biz-card"><h3>{app.config.name}</h3><p>{formSummary(app.config)}</p></section>
    <footer className="biz-actions"><button className="primary-button" disabled={busy || !project}
      onClick={() => send(project)}>发送填报卡片</button></footer>
  </div>;
}

export function BusinessApps({ projects = [], projectId = '', initialId = '' }) {
  const [scope, setScope] = useState(projectId || ''), [list, setList] = useState([]), [app, setApp] = useState(null);
  const [modal, setModal] = useState(null), [error, setError] = useState('');
  const [busy, setBusy] = useState(false), [loaded, setLoaded] = useState(false);
  const sequence = useRef(0);
  const available = projects.filter(p => p.status === 'active' && !p.joinedLinkId);
  const scoped = (items, id) => id ? items.filter(item => item.projectId === id) : items;
  const boards = scoped(list, scope);
  const scopes = available.filter(project => list.some(item => item.projectId === project.id));
  const close = () => {
    if (busy) return;
    setModal(null); setError('');
    if (app?.draft) refresh(app.id);
  };
  const show = (title, params = {}) => { setError(''); setModal({ title, ...params }); };
  const refresh = async (wanted, nextScope = scope, batch = 0) => {
    const ticket = ++sequence.current;
    setError(''); setBusy(true);
    try {
      const all = await invoke('business:list', { includeDrafts: true });
      // Dismissing a project's last draft can also remove its scope.
      const effectiveScope = all.some(item => item.projectId === nextScope) ? nextScope : '';
      const items = scoped(all, effectiveScope);
      const target = items.find(x => x.id === wanted) ?? items.find(x => !x.draft);
      const result = target ? await invoke('business:read', { id: target.id, ...(batch && {batch}) }) : null;
      if (ticket !== sequence.current) return;
      setScope(effectiveScope); setList(all); setApp(result); setLoaded(true);
      if (result?.draft) show('预览草案', { designer: true });
    } catch (e) { if (ticket === sequence.current) { setApp(null); setList([]); setError(friendly(e)); } }
    finally { if (ticket === sequence.current) setBusy(false); }
  };
  useEffect(() => {
    setScope(projectId || ''); setModal(null);
    refresh(initialId, projectId || '');
    return () => { sequence.current++; };
  }, [projectId, initialId]);
  const send = async project => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await sendGroupForm(app, project);
      setModal(null);
    } catch (e) { setError(friendly(e)); }
    finally { setBusy(false); }
  };
  const save = async (action, payload, initialKind) => {
    if (busy) return;
    setError(''); setBusy(true);
    try {
      const result = await invoke('business:' + action, payload);
      if (action === 'pick') { if (!result.cancelled) show('导入表格', { entry: true, importing: true, table: result, initialKind }); return; }
      if (action === 'share' || action === 'revoke') {
        if (action === 'share') {
          const { url, ...details } = result;
          setApp(previous => ({ ...previous, grants: [...previous.grants, details] }));
          show('局域网授权', { sharing: true, link: result });
        } else {
          setApp(previous => ({ ...previous, grants: previous.grants.filter(x => x.grantId !== payload.grantId) }));
          show('局域网授权', { sharing: true });
        }
        return;
      }
      const nextScope = action === 'copy' || (action === 'publish' && !payload.id) ? payload.projectId ?? '' : scope;
      setScope(nextScope); setModal(null);
      await refresh(result.id ?? app?.id, nextScope);
    } catch (e) { setError(friendly(e)); }
    finally { setBusy(false); }
  };
  const pending = app?.entries.filter(x => x.status === 'pending').length ?? 0;
  const active = app?.id && !app.draft;
  const create = type => show('设计应用', { designer: true, template: type });
  const starters = <div className="biz-stack biz-picker">
    <div className="biz-starters">{templates.map(([type, name, detail, icon]) =>
      <button className="biz-card" key={type} onClick={() => create(type)}>
        <span className="biz-line"><Icon name={icon} />{type === 'monthly_plan' && <span className="biz-recommend">推荐</span>}</span>
        <strong>{name}</strong><small>{detail}</small>
      </button>)}</div>
    <button className="biz-link" onClick={() => create('custom')}>＋ 空白自定义</button>
  </div>;
  return <section className="biz-workspace">
    <div className="biz-top">
      <div className="biz-switcher" role="group" aria-label="切换应用">
        {boards.map(item => <button key={item.id} disabled={busy} aria-pressed={item.id === (app?.draft?.id ?? app?.id)}
          title={[item.employee, item.name, available.find(p => p.id === item.projectId)?.name].filter(Boolean).join(' · ')}
          onClick={() => refresh(item.id)}>{item.draft && '草案 · '}{item.name}</button>)}
      </div>
      <div className="biz-line">
        {scopes.length > 0 && <CustomSelect aria-label="应用范围" disabled={busy} value={scope} onChange={next => {
          setScope(next); refresh(null, next);
        }} options={[{ value: '', label: '所有应用' }, ...scopes.map(p => ({ value: p.id, label: p.name }))]} />}
        <button className="icon-button" aria-label="刷新应用" title="刷新应用" disabled={busy} onClick={() => refresh(app?.id)}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 4v6h-6M20 10a8 8 0 1 0-1 6" />
          </svg>
        </button>
        <button className="primary-button" disabled={busy} onClick={() => show('新建应用', { start: true })}><Icon name="plus" size={15} />新建应用</button>
      </div>
    </div>
    <div className="biz-stack biz-content">
      {!modal && error && <p role="alert" className="error">{error}</p>}
      {active ? <>
        <div className="biz-line"><div><h2>{app.config.name}</h2><small>{available.find(x => x.id === app.projectId)?.name || '本机应用库'} · 第 {app.version} 版 · 更新于 {stamp(app.updatedAt)}</small></div>
          <div className="biz-line"><button disabled={busy} className="quiet-button" onClick={() => show('管理应用', { manage: true })}>管理</button>
            <button disabled={busy} className="secondary-button" onClick={() => show('发到群聊收集填报', { group: true })}>发到群聊收集填报</button>
            <button disabled={busy} className="secondary-button" onClick={() => show('导入表格', { entry: true, importing: true })}>导入表格</button>
            <button disabled={busy} className="primary-button" onClick={() => show('填报', { entry: true })}>填报</button></div></div>
        {app.batch && <div className="biz-notice biz-line">
          <span>共 {app.batch.total} 个编号，当前显示第 {app.batch.index * app.batch.size + 1}–{Math.min(app.batch.total, (app.batch.index + 1) * app.batch.size)} 个。统计、筛选和冲突仅含本批。</span>
          <div className="biz-line">
            <button className="secondary-button" disabled={busy || !app.batch.index} onClick={() => refresh(app.id, scope, app.batch.index - 1)}>上一批</button>
            <button className="secondary-button" disabled={busy || (app.batch.index + 1) * app.batch.size >= app.batch.total} onClick={() => refresh(app.id, scope, app.batch.index + 1)}>下一批</button>
          </div>
        </div>}
        {pending > 0 && <button className="biz-notice biz-line" disabled={busy} onClick={() => show('核对冲突', { conflicts: true })}>
          <span>{pending} 条冲突待确认，当前沿用原记录。</span><strong>逐条核对</strong></button>}
        <BusinessBoard key={app.id + '-' + app.version + '-' + app.updatedAt + '-' + (app.batch?.index ?? 0)} app={app} />
      </> : loaded && !busy && <><h2>选择一个工作场景</h2>{starters}</>}
    </div>
    {modal && <Modal title={modal.title} wide={Boolean(modal.start || modal.designer || modal.conflicts || modal.table)} onClose={close}>
      <div className="biz-stack">{modal.start && starters}
        {modal.designer && <BusinessDesigner key={modal.template ?? modal.restore?.version ?? 'edit'} app={modal.template ? null : app} template={modal.template} projects={available} projectId={scope} restore={modal.restore} save={save} busy={busy} cancel={close} />}
        {modal.entry && <EntryForm key={modal.table?.token ?? 'entry'} {...{ app, save, busy }} table={modal.table}
          importing={modal.importing} initialKind={modal.initialKind} />}
        {modal.group && <GroupForm {...{ app, busy, send }} projects={available} />}
        {modal.conflicts && <Conflicts {...{ app, save, busy }} />}
        {modal.sharing && <LinkForm {...{ app, save, busy }} link={modal.link} />}
        {modal.manage && <>
          <div className="biz-line"><button className="secondary-button" onClick={() => show('编辑应用', { designer: true })}>编辑字段和布局</button>
            <button className="secondary-button" onClick={() => show('局域网授权', { sharing: true })}>局域网授权 · {app.grants.length}</button>
            <button disabled={busy} className="secondary-button" title="副本保存到本机应用库，仅包含当前结构与规则。" onClick={() => save('copy', { id: app.id, version: app.version })}>复制为空白模板</button></div>
          <details><summary>版本历史 · {app.versions.length} 版</summary><div className="inset-card inset-rows">{app.versions.map(x => <div className="biz-line" key={x.version}>
            <span>第 {x.version} 版 · {stamp(x.createdAt)}{x.restoredFrom ? ' · 恢复自第 ' + x.restoredFrom + ' 版' : ''}</span>
            {app.version === x.version ? <small>当前版本</small> : <button className="biz-link" onClick={() => show('预览旧布局', { designer: true, restore: x })}>预览恢复</button>}</div>)}</div></details>
        </>}
        {error && <p className="error" role="alert">{error}</p>}</div>
    </Modal>}
  </section>;
}
export default BusinessApps;
