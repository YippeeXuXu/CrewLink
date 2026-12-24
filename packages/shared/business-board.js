// The desktop preview and the local service use exactly the same arithmetic.
export const BLOCKS = {
  filter: '分组筛选', metrics: '指标卡', progress: '完成进度', distribution: '分组分布',
  trend: '更新趋势', funnel: '达成漏斗', table: '逐项明细', timeline: '更新记录',
};
export const LABELS = {
  code: '唯一编号', title: '名称', group: '分组', plan: '目标量', actual: '完成量', gap: '差额',
  stage: '进度说明', receipt: '分批记录编号', reporter: '填报人',
};
export const TASK_STATUSES = ['未开始', '进行中', '已完成', '有卡点', '已延期'];
export const TASK_LABELS = {
  code: '编号', name: '工作事项', group: '部门', category: '分类', owner: '负责人',
  dueDate: '截止日期', status: '当前状态', progress: '完成进度', note: '卡点与备注',
};
// Keep the existing nine layout slots and six-column team snapshot contract.
// Only the layout uses these slots. Task entry payloads use the domain keys above.
export const TASK_SLOTS = {
  code: 'code', name: 'title', group: 'group', category: 'reporter', owner: 'plan',
  dueDate: 'stage', status: 'gap', progress: 'actual', note: 'receipt',
};
const siteKeys = { name: 'title', owner: 'xowner', dueDate: 'stage', status: 'xstatus', progress: 'actual', note: 'xnote' };
// The unused reporter label slot stores the task category. Legacy layouts and
// entries stay on disk verbatim, including existing department/phase values.
export function taskLayout(config) {
  if (config.mode !== 'tasks' || config.labels.reporter !== LABELS.reporter) return config;
  const labels = { ...config.labels };
  const used = new Set([...Object.values(labels), ...config.extras.map(field => field.label)].map(label => label.trim()));
  if (['部门 / 分类', '项目阶段'].includes(labels.group) && !used.has('部门')) labels.group = '部门';
  labels.reporter = '分类';
  for (let n = 1; used.has(labels.reporter); n++) labels.reporter = '任务分类' + (n === 1 ? '' : n);
  return { ...config, labels };
}

function taskWireKeys(config = { extras: [] }) {
  // A custom xcategory may already exist on a published board.
  let category = 'xcategory';
  for (let i = 1; config.extras.some(f => f.key === category); i++) category = 'xcategory' + i;
  return { ...siteKeys, category };
}
export function taskSiteValues(values, config) {
  const fields = Object.entries(taskWireKeys(config));
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [fields.find(([, wire]) => wire === key)?.[0] ?? key, value]));
}
export function taskTone(status) {
  return status === '已完成' ? 'success' : ['有卡点', '已延期'].includes(status) ? 'danger' : status === '进行中' ? 'active' : 'muted';
}
// Shared by the import preview and persistence. Empty is distinct from invalid.
export function importedProgress(raw, unit) {
  if (!raw) return '';
  if (/^\d+[%％]$/.test(raw)) raw = raw.slice(0, -1);
  else if (unit === 'fraction') {
    if (!/^(?:0(?:\.\d{1,2})?|1(?:\.0{1,2})?)$/.test(raw)) return null;
    return String(Math.round(Number(raw) * 100));
  }
  return /^\d{1,3}$/.test(raw) && Number(raw) <= 100 ? String(Number(raw)) : null;
}
export function suggestTaskCode(entries) {
  const used = new Set(entries.map(row => row.values.code));
  let index = 1;
  while (used.has('T-' + String(index).padStart(3, '0'))) index++;
  return 'T-' + String(index).padStart(3, '0');
}
export function businessTemplate(type = 'custom') {
  if (type === 'monthly_plan' || type === 'project_tasks') {
    const project = type === 'project_tasks';
    const labels = {};
    for (const [key, slot] of Object.entries(TASK_SLOTS)) labels[slot] = TASK_LABELS[key];
    return {
      name: project ? '项目任务看板' : '每月工作计划完成进度', mode: 'tasks', unit: '%', showProgress: false,
      formula: 'shortfall', staleDays: 0, periodDays: 0, labels, required: [], extras: [],
      pages: [{ name: '任务总览', blocks: ['filter', 'metrics', 'distribution', 'table'] }],
    };
  }
  const events = type === 'purchase', jobs = type === 'recruitment';
  return {
    name: events ? '采购收货' : jobs ? '招聘进度' : '目标跟踪', unit: jobs ? '人' : '件',
    mode: events ? 'events' : 'snapshot', formula: 'shortfall', staleDays: 30, periodDays: 0,
    labels: { ...LABELS, ...(events
      ? { code: '订单行号', title: '物料', group: '供应商', plan: '订货量', actual: '到货量', gap: '未到数量', receipt: '收货单号' }
      : jobs ? { code: '岗位编号', title: '岗位', group: '部门', plan: '需求人数', actual: '到岗人数', gap: '招聘缺口', stage: '面试进度' } : {}) },
    required: [], extras: [],
    pages: events ? [
      { name: '收货概况', blocks: ['metrics', 'progress', 'table'] },
      { name: '分批记录', blocks: ['trend', 'timeline'] },
    ] : [
      { name: '总览', blocks: ['filter', 'metrics', 'distribution', 'table'] },
      { name: '跟进', blocks: ['funnel', 'timeline'] },
    ],
  };
}

export const fieldKey = /^(?:code|title|group|category|plan|actual|stage|receipt|reporter|name|owner|dueDate|status|progress|note|x[a-z0-9]{1,32})$/;
// Team publications use the existing base-form wire format, including its x* text fields.
export function businessFields(config, kind) {
  const fields = businessEntryFields(config, kind);
  if (config.mode !== 'tasks' || kind !== 'base') return fields;
  const wire = taskWireKeys(config);
  return fields.map(field => ({ ...field, key: wire[field.key] ?? field.key }));
}

export function businessEntryFields(config, kind) {
  if (config.mode === 'tasks') {
    config = taskLayout(config);
    // Saved task layouts predating the switch always included percentages.
    const keys = Object.keys(TASK_SLOTS).filter(key => key !== 'progress' || config.showProgress !== false);
    return [...keys, ...config.extras.map(x => x.key)].map(key => ({
      key, label: config.labels[TASK_SLOTS[key]] ?? config.extras.find(x => x.key === key)?.label,
      required: key === 'code' || key === 'name' || config.required.includes(key), number: key === 'progress',
    }));
  }
  const keys = kind === 'event' ? ['code', 'receipt', 'actual', 'reporter'] :
    ['code', 'title', 'group', 'plan', ...(config.mode === 'snapshot' ? ['actual'] : []), 'stage', 'reporter', ...config.extras.map(x => x.key)];
  return keys.map(key => ({
    key, label: config.labels[key] ?? config.extras.find(x => x.key === key)?.label,
    required: key === 'code' || key === 'receipt' || config.required.includes(key),
    number: ['plan', 'actual'].includes(key),
  }));
}

export function importHeader({ label, required }) {
  const title = label.trim();
  // A spreadsheet may evaluate even a quoted cell starting with a formula prefix.
  return (/^[=+@-]/.test(title) ? "'" : '') + title + (required ? ' *' : '');
}

export function buildImportTemplateCsv(config, kind = 'base') {
  const fields = businessEntryFields(config, kind);
  const example = config.mode === 'tasks'
    ? { code: 'T-001', name: '完成客户回访', owner: '周雨', group: '销售部', category: '客户维护',
        dueDate: '2026-12-28', status: '进行中', progress: '60%', note: '等待客户确认时间' }
    : config.mode === 'events'
      ? { code: 'PO-001', title: '包装纸箱', group: '新源包装', plan: '500', receipt: 'R-001', actual: '300', stage: '分批到货', reporter: '陈宁' }
      : { code: 'A-001', title: config.unit === '人' ? '客户经理' : '客户回访', group: '销售部',
          plan: '5', actual: '3', stage: config.unit === '人' ? '复试中' : '跟进中', reporter: '林可' };
  const cell = value => /[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
  const rows = [fields.map(importHeader), fields.map(({ key }) => example[key] ?? '示例文本')];
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function configIssue(config) {
  const labels = [...Object.values(config.labels), ...config.extras.map(x => x.label)].map(x => x.trim());
  if (!config.name.trim() || !config.unit.trim() || labels.some(x => !x)) return '请填写应用名称、单位和全部字段名。';
  if (new Set(labels).size !== labels.length || new Set(config.extras.map(x => x.key)).size !== config.extras.length) return '请为每个字段使用不同的名称。';
  const tasks = config.mode === 'tasks';
  if (tasks && (config.unit !== '%' || config.extras.some(x => Object.values(siteKeys).includes(x.key)))) return '请检查任务单位和附加字段。';
  if (config.required.some(key => !fieldKey.test(key) || !(Object.hasOwn(tasks ? TASK_SLOTS : config.labels, key) || config.extras.some(x => x.key === key)))) return '请检查必填字段。';
  if (!config.pages.length || config.pages.some(x => !x.name.trim() || !x.blocks.length || x.blocks.some(b => !Object.hasOwn(BLOCKS, b)))) return '每页请至少添加一个组件，并检查组件类型。';
  return '';
}
export function formulaText({ mode, labels: l, formula, showProgress }) {
  if (mode === 'tasks' && showProgress === false) return '每个编号只计一次，分布占比按当前筛选后的事项总数计算。';
  if (mode === 'tasks') return '平均完成度按事项等权计算，已完成且未填进度按 100% 计，其他空白按 0% 计。';
  const diff = l.plan + ' − ' + (mode === 'events' ? '逐笔去重后的' + l.actual + '合计' : l.actual);
  return '每项' + l.gap + ' = ' + diff + (formula === 'shortfall' ? '，小于零按零计' : '，保留负值') + '。合计只计已填报的数值，空白不当作零。';
}

function taskSummary(rows, showProgress) {
  const byStatus = new Map(TASK_STATUSES.map(status => [status, 0])), byGroup = new Map(), byCategory = new Map();
  let sum = 0;
  for (const row of rows) {
    const group = row.group || '未分组';
    byStatus.set(row.status, byStatus.get(row.status) + 1);
    byGroup.set(group, (byGroup.get(group) ?? 0) + 1);
    const category = row.category || '未分类';
    byCategory.set(category, (byCategory.get(category) ?? 0) + 1);
    if (showProgress) sum += row.progress;
  }
  return {
    totals: {
      total: rows.length, completed: byStatus.get('已完成'), inProgress: byStatus.get('进行中'),
      blockedOrDelayed: byStatus.get('有卡点') + byStatus.get('已延期'),
      ...(showProgress && { averageProgress: rows.length ? Math.round(sum / rows.length * 10) / 10 : null }),
    },
    byStatus: [...byStatus], byGroup: [...byGroup], byCategory: [...byCategory],
  };
}

export function businessBoard(config, entries, now, group = '', status = '', category = '') {
  const bases = new Map(), events = new Map(), pending = new Set();
  for (const row of entries) {
    const { code } = row.values;
    if (row.status === 'pending') pending.add(code);
    if (row.status !== 'active') continue;
    if (row.kind === 'base') bases.set(code, row);
    else {
      if (!events.has(code)) events.set(code, []);
      events.get(code).push(row);
    }
  }
  const rows = [], groups = new Set(), categories = new Set();
  for (const [code, base] of bases) {
    const linked = events.get(code) ?? [], source = [base, ...linked];
    const updatedAt = source.reduce((t, x) => Math.max(t, x.createdAt), 0);
    if (config.periodDays && updatedAt < now - 86400000 * config.periodDays) continue;
    const values = base.values;
    if (values.group) groups.add(values.group);
    if (values.category) categories.add(values.category);
    if (group && values.group !== group) continue;
    const metadata = { updatedAt, source, conflict: pending.has(code),
      stale: Boolean(config.staleDays && updatedAt < now - 86400000 * config.staleDays) };
    if (config.mode === 'tasks') {
      const current = values.status || '进行中';
      if ((status && current !== status) || (category && values.category !== category)) continue;
      const { progress: reported, ...task } = values;
      const progress = reported ?? (current === '已完成' ? 100 : 0);
      rows.push({ ...task, ...metadata, status: current,
        // Legacy team snapshots read these slots by name.
        title: values.name, plan: values.owner, gap: current,
        ...(config.showProgress !== false && { progress, actual: progress + '%' }) });
      continue;
    }
    const actual = config.mode === 'events'
      ? (!linked.length || linked.some(x => x.values.actual == null) ? null : linked.reduce((sum, x) => sum + x.values.actual, 0))
      : values.actual;
    const diff = values.plan == null || actual == null ? null : values.plan - actual;
    rows.push({ ...values, actual, gap: diff == null || config.formula === 'balance' ? diff : Math.max(0, diff),
      ...metadata });
  }
  if (config.mode === 'tasks') return {
    rows, groups: [...groups], categories: [...categories], ...taskSummary(rows, config.showProgress !== false), missing: 0, stale: rows.filter(x => x.stale).length,
  };
  const totals = {};
  for (const field of ['plan', 'actual', 'gap']) {
    const known = rows.filter(x => x[field] != null);
    totals[field] = { value: known.length ? known.reduce((sum, x) => sum + x[field], 0) : null, count: known.length };
  }
  return { rows, totals, groups: [...groups], missing: rows.filter(x => x.gap == null).length, stale: rows.filter(x => x.stale).length };
}

export function businessDiff(previous, next) {
  if (!previous) return ['首次发布后可导表或填报。'];
  const changes = [];
  if (next.mode === 'tasks' && (previous.showProgress !== false) !== (next.showProgress !== false)) {
    changes.push(next.showProgress ? '启用百分比进度' : '隐藏百分比进度，保留历史值');
  }
  for (const [key, label] of Object.entries({ name: '名称', unit: '单位', staleDays: '过期天数', periodDays: '统计天数' })) {
    if (previous[key] !== next[key]) changes.push(label + '从“' + previous[key] + '”改为“' + next[key] + '”');
  }
  for (const key of Object.keys(LABELS)) if (previous.labels[key] !== next.labels[key]) changes.push(previous.labels[key] + ' 改为 ' + next.labels[key]);
  if (previous.formula !== next.formula) changes.push(formulaText(next));
  if (JSON.stringify(previous.required) !== JSON.stringify(next.required)) changes.push('必填项调整仅用于后续填报');
  for (const field of previous.extras) {
    const current = next.extras.find(x => x.key === field.key);
    if (!current) changes.push('隐藏“' + field.label + '”，保留历史值');
    else if (field.label !== current.label) changes.push(field.label + ' 改为 ' + current.label);
  }
  for (const field of next.extras) if (!previous.extras.some(x => x.key === field.key)) changes.push('显示“' + field.label + '”，缺少历史值时留空');
  if (JSON.stringify(previous.pages) !== JSON.stringify(next.pages)) changes.push('页面调整为 ' + next.pages.map(p => p.name + '（' + p.blocks.map(b => BLOCKS[b]).join('、') + '）').join('、'));
  return changes;
}
