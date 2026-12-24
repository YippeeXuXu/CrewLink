import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { businessBoard, businessTemplate, businessEntryFields, suggestTaskCode, TASK_STATUSES } from '../packages/shared/business-board.js';
import { BusinessApps } from '../packages/runtime/business-apps.mjs';
import { teamRoutes } from '../electron/team-routes.mjs';
import { startTeamServer } from '../server/main.mjs';
import { TeamClient } from '../server/client.mjs';

const now = Date.UTC(2026, 11, 14);
const entries = TASK_STATUSES.map((status, index) => ({
  id: String(index), kind: 'base', status: 'active', createdAt: now,
  values: { code: 'T-00' + (index + 1), name: '事项' + index, group: index < 3 ? '市场部' : '运营部', category: index % 2 ? '策划' : '回访',
    status, progress: [0, 55, null, 35, 50][index] },
}));

test('任务模板按当前采用记录、周期、分组与状态同时统计，过期与已延期分别计算', () => {
  const config = { ...businessTemplate('monthly_plan'), showProgress: true, staleDays: 1, periodDays: 7 };
  assert.equal(config.mode, 'tasks');
  assert.equal(config.unit, '%');
  for (const type of ['project_tasks', 'monthly_plan']) {
    assert.deepEqual(businessEntryFields(businessTemplate(type)).slice(2, 4).map(f => [f.key, f.label]),
      [['group', '部门'], ['category', '分类']]);
  }
  assert.deepEqual(businessEntryFields(config).filter(f => f.required).map(f => f.key), ['code', 'name']);
  assert.equal(suggestTaskCode([]), 'T-001');
  assert.equal(suggestTaskCode(entries), 'T-006');
  const history = [...entries, { ...entries[0], status: 'pending' }, { ...entries[1], status: 'rejected' },
    { ...entries[1], values: { ...entries[1].values, code: 'old' }, createdAt: now - 9 * 86400000 }];
  const board = businessBoard(config, history, now + 2 * 86400000);
  assert.deepEqual(board.totals, { total: 5, completed: 1, inProgress: 1, blockedOrDelayed: 2, averageProgress: 48 });
  assert.equal(board.stale, 5);
  assert.deepEqual(board.byStatus, TASK_STATUSES.map(x => [x, 1]));
  assert.deepEqual(board.byGroup, [['市场部', 3], ['运营部', 2]]);
  assert.deepEqual(board.byCategory, [['回访', 3], ['策划', 2]]);
  const filtered = businessBoard(config, history, now, '运营部', '已延期', '回访');
  assert.deepEqual(filtered.rows.map(row => row.code), ['T-005']);
  assert.deepEqual(filtered.categories, ['回访', '策划']);
  assert.deepEqual(filtered.groups, ['市场部', '运营部']);
  assert.deepEqual(filtered.byCategory, [['回访', 1]]);
  assert.equal(businessBoard(config, history, now, '运营部', '已延期', '策划').totals.total, 0);
  assert.equal(board.rows[0].conflict, true);
  assert.equal(businessBoard(config, history, now, '市场部').totals.averageProgress, 51.7);
  assert.equal(businessBoard(config, history, now, '运营部', '已延期').totals.averageProgress, 50);
  assert.equal(businessBoard(config, history, now, '运营部', '已完成').totals.averageProgress, null);
});

test('真实组件区分预览样例与已发布数据，保留进度、状态颜色、筛选和旧模板', async () => {
  const bundle = await build({ stdin: { contents: `
    import { renderToStaticMarkup as render } from 'react-dom/server';
    import { BusinessBoard } from './apps/desktop/BusinessBoard.jsx';
    import { BusinessDesigner } from './apps/desktop/BusinessDesigner.jsx';
    import { EntryForm, sendGroupForm } from './apps/desktop/BusinessApps.jsx';
    export { sendGroupForm };
    export const form = (app, importing, table) => render(<EntryForm app={app} importing={importing} table={table} />);
    export const board = (app, preview) => render(<BusinessBoard app={app} preview={preview} />);
    export const designer = template => render(<BusinessDesigner template={template} projects={[]} />);
  `, loader: 'jsx', resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', bundle: true, write: false });
  const module = { exports: {} };
  const calls = [];
  const window = { crewlink: { invoke(channel, payload) {
    calls.push([channel, payload]);
    if (payload.roomId === 'failed') throw Error('run/employee-busy');
  } } };
  runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), window, console });
  const { board, designer, form, sendGroupForm } = module.exports;
  const config = businessTemplate('monthly_plan');
  const html = designer('monthly_plan');
  assert.match(html, /应用名称.*放到哪里.*模板类型.*示例数据.*<details class="biz-card"><summary>高级设置.*直接创建并发布/);
  assert.doesNotMatch(html, /<select\b/);
  assert.match(html, /启用百分比进度/);
  assert.doesNotMatch(html, /<progress |平均完成度|data-field="progress"/);
  assert.equal(html.match(/class="biz-donut"/g).length, 3);
  assert.equal(html.match(/stroke-dasharray=/g).length, 8);
  assert.doesNotMatch(html, /<meter|NaN|Infinity/);
  assert.match(html, /全部部门.*全部分类.*全部状态/);
  assert.match(html, /部门分布.*销售部.*<strong>2<\/strong><small>67%<\/small>.*分类分布/);
  const app = { id: 'board', config, entries };
  assert.match(form(app), /部门<input[^>]*name="group".*分类<input[^>]*name="category"/);
  assert.doesNotMatch(form(app), /name="progress"|100%/);
  assert.match(form(app, true), /下载导入模板.*选择文件/);
  assert.doesNotMatch(form(app, true), /提交填报/);
  await sendGroupForm(app, { id: 'group' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'chat:send');
  assert.equal(calls[0][1].roomId, 'group');
  assert.ok(calls[0][1].text.includes('[crewlink-form:board|' + config.name + ']'));
  assert.match(calls[0][1].text, /去填报.*编号、工作事项/);
  await assert.rejects(sendGroupForm(app, { id: 'failed' }), /employee-busy/);
  assert.equal(calls.length, 2);
  config.showProgress = true;
  assert.match(form(app), /name="progress"/);
  const headers = ['编号 *', '工作事项 *', '完成进度'];
  const mapped = form(app, true, { file: '示例.csv', sheets: [{ headers, preview: [], count: 1, name: 'CSV' }] });
  assert.match(mapped, /1 · 编号 \*/);
  assert.match(mapped, /2 · 工作事项 \*/);
  assert.doesNotMatch(mapped, /<select\b|disabled="" type="submit"/);
  assert.doesNotMatch(board({ config, entries: [] }, false), /示例数据|汇总上月销售数据/);
  const live = board({ config, entries }, true);
  assert.doesNotMatch(live, /示例数据|汇总上月销售数据/);
  assert.equal(live.match(/role="combobox"/g).length, 3);
  assert.match(live, /data-tone="success">已完成/);
  for (const status of ['有卡点', '已延期']) assert.ok(live.includes('data-tone="danger">' + status));
  assert.match(live, /<progress value="100" max="100"/);
  const many = Array.from({ length: 12 }, (_, i) => ({ ...entries[0],
    values: { ...entries[0].values, code: 'T' + i, category: '分类' + i } }));
  assert.match(board({ config, entries: many }), /其余 8 组.*<strong>8<\/strong><small>67%/);
  assert.match(designer('recruitment'), /招聘缺口/);
  assert.match(designer('purchase'), /未到数量/);
  assert.match(designer('custom'), /目标跟踪/);
});

test('现有团队站点可提交、同步和刷新任务快照，公开范围仅限指定编号', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-wave-c-'));
  const actor = { kind: 'local-owner', callerId: 'owner' };
  const admin = { name: '任务负责人', password: 'example-test-only', device: '测试设备' };
  const server = await startTeamServer({ directory: join(dataDir, 'server'), admin });
  const runtime = { business: new BusinessApps({ dataDir, workspaceStore: { getUserProfile: () => ({ displayName: '负责人' }) } }) };
  const routes = teamRoutes({ runtime, actor, dataDir, secretService: new Map() });
  t.after(async () => { routes.close(); runtime.business.close(); await server.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const call = (key, input = {}) => routes.handlers['team:' + key](input);
  await call('login', { url: server.url, ...admin });
  const project = await call('createProject', { name: '计划' });
  const ref = runtime.business.publish({ version: 0, config: { ...businessTemplate('monthly_plan'), showProgress: true } }, actor);
  runtime.business.submit({ ...ref, kind: 'base', values: { code: 'B', name: '不共享的任务' } }, actor);
  const share = access => call('publish', { access, projectId: project.id, appId: ref.id, version: ref.version,
    code: 'A', reporter: '周雨', expiresAt: Date.now() + 600000 });
  const reader = new TeamClient({ url: server.url });
  const tokenOf = link => new URL(link.url).hash.slice(1);
  const token = tokenOf(await share('base')), form = await reader.call('open', { token });
  const fields = ['A', '回访', '市场部', '客户维护', '周雨', '2026-12-28', '进行中', '55', '待汇总'];
  const values = Object.fromEntries(form.fields.map((f, i) => [f.key, fields[i]]));
  await reader.call('submit', { token, deliveryId: 'task-1', values });
  assert.equal((await call('sync')).received, 1);
  const app = runtime.business.read({ id: ref.id }, actor);
  assert.deepEqual(app.entries.find(x => x.values.code === 'A').values, {
    code: 'A', name: '回访', group: '市场部', category: '客户维护', owner: '周雨', dueDate: '2026-12-28', status: '进行中', progress: 55, note: '待汇总',
  });
  const view = await share('view');
  await call('refresh', { id: view.id });
  const summary = await reader.call('open', { token: tokenOf(view) });
  assert.deepEqual(summary.headers, ['编号', '工作事项', '部门', '负责人', '完成进度', '当前状态', '状态']);
  assert.deepEqual(summary.rows, [['A', '回访', '市场部', '周雨', '55%', '进行中', '已填报']]);
});
