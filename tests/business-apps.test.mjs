import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BusinessApps } from '../packages/runtime/business-apps.mjs';
import { businessTemplate, businessBoard, businessEntryFields, importHeader, buildImportTemplateCsv } from '../packages/shared/business-board.js';
import { BUSINESS_SCHEMAS, businessHandlers } from '../electron/business-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';
import { DocWorkerHost } from '../electron/doc-worker-host.mjs';
import ExcelJS from 'exceljs';
import { xlsxCreate } from '../packages/office/xlsx-write.js';

const actor = { kind: 'local-owner', callerId: 'owner' };
function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'crew-business-'));
  const project = { id: 'group', status: 'active', ownerPrincipalId: 'local-owner:owner', members: [{ principalId: 'local:a' }] };
  const workspaceStore = {
    getProject: id => id === project.id ? project : null, getUserProfile: () => ({ displayName: '负责人' }),
    getEmployee: id => id === 'a' ? { name: '员工甲', status: 'active' } : null,
  };
  const docWorkerHost = new DocWorkerHost(), deps = { dataDir, docWorkerHost, workspaceStore, loopbackOnly: true };
  const runtime = { business: new BusinessApps(deps) };
  const state = { project, dataDir, paths: [] };
  const handlers = businessHandlers({ runtime, actor, pickFiles: async () => state.paths });
  t.after(async () => { runtime.business.close(); await docWorkerHost.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const call = (name, payload = {}) => {
    const channel = 'business:' + name;
    validateSchema(payload, BUSINESS_SCHEMAS[channel]);
    return handlers[channel](payload);
  };
  return {
    state, runtime, call,
    restart() { runtime.business.close(); runtime.business = new BusinessApps(deps); },
    create: (template, extra = {}) => call('publish', { version: 0, config: businessTemplate(template), ...extra }),
    board(id, group = '', now = Date.now()) {
      const { config, entries } = call('read', { id });
      return businessBoard(config, entries, now, group);
    },
  };
}

test('招聘按岗位编号去重，空白、零、过期、冲突及负责人决定分别呈现', t => {
  const { call, create, board } = fixture(t);
  const ref = create('recruitment');
  const submit = (code, actual) => call('submit', { ...ref, kind: 'base', values: { code, plan: '5', actual, group: '销售' } });
  assert.equal(submit('A', '0').added, 1);
  assert.equal(submit('A', '00').duplicates, 1);
  assert.equal(submit('B', '').added, 1);
  assert.equal(board(ref.id).totals.actual.value, 0);
  assert.deepEqual(board(ref.id).totals.gap, { count: 1, value: 5 });
  assert.equal(board(ref.id).missing, 1);
  assert.equal(board(ref.id, '', Date.now() + 31 * 86400000).stale, 2);
  assert.equal(board(ref.id, '其他').totals.gap.value, null);
  assert.throws(() => submit('C', '-1'), /business\/number/);
  assert.equal(submit('A', '2').conflicts, 1);
  assert.equal(submit('A', '2').duplicates, 1);
  const rows = call('read', { id: ref.id }).entries;
  const currentId = rows.find(x => x.values.code === 'A' && x.status === 'active').id;
  const entryId = rows.find(x => x.status === 'pending').id;
  assert.equal(board(ref.id).totals.gap.value, 5);
  const second = submit('A', '4');
  assert.equal(second.conflicts, 1);
  call('resolve', { id: ref.id, entryId, currentId, choice: 'accept' });
  assert.equal(board(ref.id).totals.gap.value, 3);
  const next = call('read', { id: ref.id }).entries.find(x => x.status === 'pending');
  assert.throws(() => call('resolve', { id: ref.id, entryId: next.id, currentId, choice: 'accept' }), /business\/changed/);
  call('resolve', { id: ref.id, entryId: next.id, currentId: entryId, choice: 'keep' });
  assert.equal(board(ref.id).rows.some(x => x.conflict), false);
  assert.equal(board(ref.id).totals.gap.value, 3);
});

test('采购 Excel 与 CSV 经隔离解析，重复收货不累加，恢复布局保留后续记录，重启可复算、复制不带数据', async t => {
  const { state, call, create, board, restart } = fixture(t);
  const ref = create('purchase', { projectId: 'group' });
  const xlsx = join(state.dataDir, '采购.xlsx');
  writeFileSync(xlsx, (await xlsxCreate({ sheets: [
    { name: '订单', rows: [['编号', '数量', '厂商'], ['PO-1', 100, '甲']] },
    { name: '分批', rows: [['订单', '收货', '数量'], ['PO-1', 'R1', 40]] },
  ] })).buffer);
  state.paths = [xlsx];
  const load = async (kind, sheet, mapping) => {
    const selected = await call('pick', { id: ref.id });
    assert.ok(!JSON.stringify(selected).includes(state.dataDir));
    return call('import', { ...ref, token: selected.token, kind, sheet, mapping });
  };
  assert.equal((await load('base', 0, { code: 0, plan: 1, group: 2 })).added, 1);
  assert.equal(board(ref.id).totals.actual.value, null);
  const event = { code: 0, receipt: 1, actual: 2 };
  assert.equal((await load('event', 1, event)).added, 1);
  state.paths = [join(state.dataDir, '分批.csv')];
  writeFileSync(state.paths[0], '\uFEFF订单,收货,数量\r\nPO-1,"R2,上海",35\r\n');
  assert.equal((await load('event', 0, event)).added, 1);
  assert.equal((await load('event', 0, event)).duplicates, 1);
  assert.equal(board(ref.id).totals.gap.value, 25);
  const source = board(ref.id).rows[0].source.find(x => x.values.receipt === 'R2,上海').source;
  assert.ok(source.original.some(cell=>cell.label==='数量' && cell.value==='35'));
  assert.deepEqual([source.file, source.sheet, source.line, source.columns.actual], ['分批.csv', 'CSV', 2, '数量']);
  const config = businessTemplate('purchase');
  config.pages[0].blocks.unshift('filter');
  const next = call('publish', { ...ref, config });
  assert.throws(() => call('publish', { ...ref, config }), /business\/changed/);
  call('submit', { ...next, kind: 'event', values: { code: 'PO-1', receipt: 'R3', actual: '5' } });
  const restored = call('restore', { ...next, target: 1 });
  restart();
  assert.equal(board(ref.id, '甲').totals.gap.value, 20);
  assert.deepEqual(call('read', { id: ref.id }).config, businessTemplate('purchase'));
  const copy = call('copy', restored);
  const blank = call('read', { id: copy.id });
  assert.equal(blank.entries.length, 0);
  assert.equal(blank.versions.length, 1);
  assert.equal(blank.projectId, null);
  assert.equal(JSON.stringify(blank).includes('PO-1'), false);
  assert.equal(call('list', { projectId: 'group' }).length, 1);
});

test('导入批次失败时全部回滚，未关联收货不入账，IPC 拒绝伪造路径、身份和未登记字段', async t => {
  const { state, call, create, runtime } = fixture(t);
  const ref = create('purchase');
  state.paths = [join(state.dataDir, '批量.csv')];
  writeFileSync(state.paths[0], '单号,数量\nA,9\nB,错误');
  const { token } = await call('pick', { id: ref.id });
  assert.throws(() => call('import', { ...ref, token, sheet: 0, mapping: { code: 0, plan: 1 }, kind: 'base' }), /business\/number/);
  assert.equal(call('read', { id: ref.id }).entries.length, 0);
  assert.throws(() => call('submit', { ...ref, kind: 'event', values: { code: 'A', receipt: 'R', actual: '1' } }), /business\/missing-base/);
  assert.throws(() => call('pick', { id: ref.id, path: 'demo.csv' }), /ipc\/invalid-payload/);
  assert.throws(() => call('submit', { ...ref, kind: 'base', values: { code: 'A', actor: 'owner' } }), /ipc\/invalid-payload/);
  assert.throws(() => call('publish', { ...ref, config: { ...businessTemplate('purchase'), token: 'test' } }), /ipc\/invalid-payload/);
  assert.throws(() => runtime.business.read({ id: ref.id }, { kind: 'local-employee', employeeId: 'a', callerId: 'a' }), /auth\/local-owner-required/);
});

test('对话只能起草结构，确认前不发布，群与私聊隔离，归档或外部参与后收回入口', t => {
  const { state, call, runtime } = fixture(t);
  const ctx = { actor, employeeId: 'a', roomId: 'group', projectId: 'group' };
  const service = runtime.business;
  const { draftId } = service.execute('business_draft', { template: 'purchase', patch: { name: '订单跟进' } }, ctx);
  assert.deepEqual(call('list'), []);
  assert.equal(call('list', { includeDrafts: true })[0].draft, true);
  const draft = call('read', { id: draftId }).draft;
  const ref = call('publish', { draftId, projectId: 'group', version: 0, config: draft.config });
  call('submit', { ...ref, kind: 'base', values: { code: '隐藏编号', plan: '11' } });
  assert.equal(JSON.stringify(service.execute('business_catalog', {}, ctx)).includes('隐藏编号'), false);
  const dm = { actor, employeeId: 'a', roomId: 'private:local-owner:owner:a' };
  assert.deepEqual(service.execute('business_catalog', {}, dm), []);
  assert.throws(() => service.execute('business_draft', { id: ref.id }, dm), /business\/unavailable/);
  const update = service.execute('business_draft', { id: ref.id, patch: { pages: [{ name: '明细', blocks: ['filter', 'table'] }] } }, ctx);
  assert.equal(call('read', { id: ref.id }).version, 1);
  assert.equal(call('read', { id: update.draftId }).draft.config.pages[0].name, '明细');
  call('dismiss', { id: update.draftId });
  state.project.members.push({ principalId: 'peer:p' });
  assert.equal(service.canUse(ctx), false);
  state.project.status = 'archived';
  assert.deepEqual(call('list'), []);
  assert.throws(() => call('read', { id: ref.id }), /business\/unavailable/);
});

test('离线回收按核验来源与交付编号持久去重，旧回执可重试但不可改写', t => {
  const { runtime, restart, create, call } = fixture(t);
  const ref = create('recruitment');
  const grant = { sourceId: 'office-forms', reporter: '负责人乙', code: 'A' };
  const request = { ...ref, kind: 'base', deliveryId: 'sub-1', values: { code: 'A', plan: '5', actual: '2' } };
  const first = runtime.business.receiveDelivery(request, grant, actor);
  assert.equal(first.added, 1);
  restart();
  call('publish', { ...ref, config: businessTemplate('recruitment') });
  assert.deepEqual(runtime.business.receiveDelivery(request, grant, actor), first);
  assert.throws(() => runtime.business.receiveDelivery({ ...request, values: { code: 'A', actual: '3' } }, grant, actor), /business\/changed/);
  assert.throws(() => runtime.business.receiveDelivery({ ...request, values: { code: 'B' } }, grant, actor), /business\/invalid-input/);
  const app = call('read', { id: ref.id });
  assert.equal(app.entries.length, 1);
  assert.equal(app.entries[0].values.reporter, '负责人乙');
});

test('仅在回环地址实测授权网页，限定编号、填报与查看分开，撤销、换版、归档和关停停止服务', async t => {
  const { state, create, call, restart, runtime } = fixture(t);
  const ref = create('recruitment', { projectId: 'group' });
  const share = (access, version = 1) => call('share', { ...ref, access, version, reporter: '负责人乙', code: 'A' });
  const request = async (link, route, body = {}) => {
    const { origin, hash } = new URL(link.url);
    return fetch(origin + '/' + route, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ token: hash.slice(1), ...body }), signal: AbortSignal.timeout(3000) });
  };
  const first = await share('base');
  assert.equal(new URL(first.url).hostname, '127.0.0.1');
  assert.ok(!JSON.stringify(call('read', { id: ref.id })).includes(first.url));
  const form = await (await request(first, 'form')).json();
  assert.equal(form.code, 'A');
  assert.equal(form.rows, undefined);
  const input = { deliveryId: 'client1', values: { code: 'A', plan: '8', actual: '0' } };
  assert.equal((await request(first, 'submit', { ...input, values: { code: 'B' } })).status, 403);
  assert.match((await (await request(first, 'submit', input)).json()).message, /已收件/);
  assert.equal((await request(first, 'submit', input)).status, 200);
  assert.equal(call('read', { id: ref.id }).entries.length, 1);
  call('submit', { ...ref, kind: 'base', values: { code: 'B', plan: '3' } });
  const view = await share('view');
  assert.equal((await request(view, 'submit', input)).status, 403);
  const summary = await (await request(view, 'form')).json();
  assert.equal(summary.rows.length, 1);
  assert.equal(summary.rows[0][5], 8);
  call('revoke', { id: ref.id, grantId: first.grantId });
  await assert.rejects(request(first, 'form'));
  call('publish', { ...ref, config: businessTemplate('recruitment') });
  await assert.rejects(request(view, 'form'));
  const archived = await share('base', 2);
  state.project.status = 'archived';
  assert.equal((await request(archived, 'submit', input)).status, 403);
  runtime.business.stopProject('group');
  await assert.rejects(request(archived, 'form'));
  state.project.status = 'active';
  const shutdown = await share('view', 2);
  restart();
  await assert.rejects(request(shutdown, 'form'));
  assert.deepEqual(call('read', { id: ref.id }).grants, []);
});

test('任务模式通过桌面校验、按编号去重，待核对版本不影响进度，重启保留历史', t => {
  const { create, call, board, restart, runtime } = fixture(t);
  const ref = create('monthly_plan', { config: { ...businessTemplate('monthly_plan'), showProgress: true } }), submit = values => call('submit', { ...ref, kind: 'base', values });
  const item = { code: 'T-001', name: '完成回访', owner: '小林', dueDate: '2028-02-29' };
  assert.equal(submit(item).added, 1);
  assert.equal(submit({ ...item, status: '进行中' }).duplicates, 1);
  assert.equal(board(ref.id).rows[0].status, '进行中');
  assert.equal(board(ref.id).rows[0].progress, 0);
  assert.equal(submit({ ...item, status: '已完成' }).conflicts, 1);
  assert.equal(submit({ ...item, status: '已完成', progress: '100' }).duplicates, 1);
  assert.equal(board(ref.id).totals.completed, 0);
  assert.equal(board(ref.id).rows[0].conflict, true);
  const entries = call('read', { id: ref.id }).entries;
  call('resolve', { id: ref.id, currentId: entries.find(x => x.status === 'active').id,
    entryId: entries.find(x => x.status === 'pending').id, choice: 'accept' });
  restart();
  assert.deepEqual(board(ref.id).totals, { total: 1, completed: 1, inProgress: 0, blockedOrDelayed: 0, averageProgress: 100 });
  assert.equal(call('read', { id: ref.id }).entries.find(x => x.status === 'replaced').values.owner, '小林');
  const next = call('publish', { ...ref, config: { ...businessTemplate('monthly_plan'), required: ['owner'], labels: {
    ...businessTemplate('monthly_plan').labels, plan: '经办人' } } });
  assert.throws(() => call('submit', { ...next, kind: 'base', values: { code: 'T-002', name: '新事项' } }), /business\/required/);
  assert.throws(() => call('publish', { ...next, config: businessTemplate('purchase') }), /business\/mode/);
  call('restore', { ...next, target: 1 });
  assert.equal(board(ref.id).rows[0].owner, '小林');
  const ctx = { actor, employeeId: 'a', roomId: 'group', projectId: 'group' };
  for (const template of ['monthly_plan', 'project_tasks']) {
    const draft = runtime.business.execute('business_draft', { template }, ctx);
    assert.equal(draft.published, false);
    assert.deepEqual(call('read', { id: draft.draftId }).draft.config, businessTemplate(template));
  }
});

test('任务拒绝空编号、空事项、非法状态、日期、非整数进度和分批明细', t => {
  const { call, create, board } = fixture(t);
  const ref = create('project_tasks', { config: { ...businessTemplate('project_tasks'), showProgress: true } });
  const submit = (patch, kind = 'base') => call('submit', { ...ref, kind, values: { code: 'A', name: '评审', ...patch } });
  for (const progress of ['-1', '101', '1.5', '50%', 'NaN']) assert.throws(() => submit({ progress }), /business\/progress/);
  for (const dueDate of ['2026-02-29', '2026-13-02', '2月2日']) assert.throws(() => submit({ dueDate }), /business\/date/);
  for (const key of ['code', 'name']) assert.throws(() => submit({ [key]: ' ' }), /business\/required/);
  assert.throws(() => submit({ status: '暂停' }), /business\/status/);
  assert.throws(() => submit({ plan: '100' }), /business\/field/);
  assert.throws(() => submit({}, 'event'), /business\/mode/);
  assert.equal(board(ref.id).rows.length, 0);
  submit({ progress: '0', status: '已完成' });
  assert.equal(board(ref.id).rows[0].progress, 0);
  assert.equal(submit({ code: 'B', progress: '100' }).added, 1);
  assert.equal(board(ref.id).totals.averageProgress, 50);
});

test('任务 Excel、CSV 经隔离解析，支持百分号、列映射、导入去重、冲突与错误批次回滚', async t => {
  const { state, call, create, board } = fixture(t);
  const ref = create('monthly_plan', { config: { ...businessTemplate('monthly_plan'), showProgress: true } });
  const headers = ['编号', '工作事项', '当前状态', '完成进度', '截止日期', '卡点与备注'];
  const load = async (file, data) => {
    state.paths = [join(state.dataDir, file)];
    writeFileSync(state.paths[0], data);
    const { token, fractionToken } = await call('pick', { id: ref.id });
    const payload = { ...ref, token, sheet: 0, kind: 'base', mapping: { code: 0, name: 1, status: 2, progress: 3, dueDate: 4, note: 5 } };
    if (!fractionToken) return call('import', payload);
    assert.throws(() => call('import', payload), /business\/progress/);
    const result = call('import', { ...payload, token: fractionToken });
    assert.throws(() => call('import', payload), /business\/expired/);
    return result;
  };
  const file = await xlsxCreate({ sheets: [{ name: '计划', rows: [headers, ['A', '对账', '有卡点', 0.45, '2026-12-18', '等回单'],
    ['B', '复盘', '已完成', 1, '2026-12-11', '']] }] });
  assert.equal((await load('任务.xlsx', file.buffer)).added, 2);
  const csv = headers.join(',') + '\nA,对账,有卡点,45%,2026-12-18,等回单\nB,复盘,已延期,20,,';
  const receipt = await load('补录.csv', csv);
  assert.deepEqual([receipt.duplicates, receipt.conflicts], [1, 1]);
  assert.equal(board(ref.id).totals.averageProgress, 72.5);
  assert.equal(board(ref.id).rows.find(row => row.code === 'A').source[0].source.original[3].value, '0.45');
  await assert.rejects(load('错误.csv', headers.join(',') + '\nC,报告,进行中,50,,\nD,评审,,120,,'), /business\/progress/);
  assert.equal(board(ref.id).rows.length, 2);
});

test('局域网任务表限定编号，校验状态和进度，按权限返回任务列', async t => {
  const { create, call } = fixture(t);
  const ref = create('monthly_plan', { config: { ...businessTemplate('monthly_plan'), showProgress: true } });
  const share = access => call('share', { ...ref, access, reporter: '经办人', code: 'A' });
  const request = async (link, path, body) => {
    const { origin, hash } = new URL(link.url);
    return fetch(origin + '/' + path, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ token: hash.slice(1), ...body }), signal: AbortSignal.timeout(3000) });
  };
  const form = await share('base'), fields = (await (await request(form, 'form')).json()).fields;
  assert.deepEqual(fields.map(x => x.key), ['code', 'name', 'group', 'category', 'owner', 'dueDate', 'status', 'progress', 'note']);
  const send = patch => request(form, 'submit', { deliveryId: 'task-upload', values: { code: 'A', name: '回访', status: '已完成', ...patch } });
  assert.equal((await send({ code: 'B' })).status, 403);
  assert.match((await (await send({ progress: '101' })).json()).message, /未提交/);
  assert.match((await (await send({})).json()).message, /已收件/);
  call('submit', { ...ref, kind: 'base', values: { code: 'B', name: '其他事项' } });
  const view = await share('view'), summary = await (await request(view, 'form')).json();
  assert.equal(summary.rows.length, 1);
  assert.equal(summary.rows[0][summary.headers.indexOf('完成进度')], '100%');
  assert.equal(summary.rows[0][summary.headers.indexOf('当前状态')], '已完成');
  assert.equal((await request(view, 'submit', {})).status, 403);
});

test('任务显式必填字段先于状态和进度默认值校验', t => {
  const { call, create } = fixture(t);
  const required = create('monthly_plan', { config: { ...businessTemplate('monthly_plan'), required: ['status'] } });
  const submit = (ref, values) => call('submit', { ...ref, kind: 'base', values: { code: 'A', name: '对账', ...values } });
  for (const values of [{}, { status: '  ' }]) assert.throws(() => submit(required, values), { code: 'business/required' });
  assert.equal(submit(required, { status: '进行中' }).added, 1);
  const progress = create('monthly_plan', { config: { ...businessTemplate('monthly_plan'), showProgress: true, required: ['progress'] } });
  assert.throws(() => submit(progress, { status: '已完成' }), { code: 'business/required' });
  assert.equal(submit(progress, { progress: '0' }).added, 1);
  assert.equal(call('read', { id: progress.id }).entries[0].values.status, '进行中');
});

test('Excel 进度 1、0 按单元格百分比格式或指定单位导入，保留原值', async t => {
  const { state, call, create } = fixture(t);
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('进度');
  sheet.addRows([['编号', '工作事项', '百分比', '无格式', '混合', '自定义'],
    ['A', '对账', 1, 1, 1, 1], ['B', '复盘', 0, 0, 1, 0]]);
  sheet.getCell('C2').numFmt = '0%';
  sheet.getCell('C3').numFmt = '0.00%';
  sheet.getCell('E2').numFmt = '0%';
  sheet.getCell('E3').numFmt = '0"%"';
  sheet.getCell('F2').numFmt = '0.0%;[Red]-0.0%';
  sheet.getCell('F3').numFmt = '0.0%';
  state.paths = [join(state.dataDir, '进度.xlsx')];
  await workbook.xlsx.writeFile(state.paths[0]);
  for (const [column, unit, expected] of [[2, 'integer', [100, 0]], [3, 'integer', [1, 0]], [3, 'fraction', [100, 0]],
    [4, 'integer', [100, 1]], [5, 'integer', [100, 0]]]) {
    const ref = create('monthly_plan', { config: { ...businessTemplate('monthly_plan'), showProgress: true } });
    const { token, fractionToken, sheets: [preview] } = await call('pick', { id: ref.id });
    assert.deepEqual(preview.progressUnits.slice(2), ['formatted', '', '', 'formatted']);
    assert.deepEqual(preview.previewPercentColumns, [[2, 4, 5], [2, 5]]);
    const result = call('import', { ...ref, token: unit === 'fraction' ? fractionToken : token, sheet: 0,
      kind: 'base', mapping: { code: 0, name: 1, progress: column } });
    assert.equal(result.added, 2);
    const rows = call('read', { id: ref.id }).entries.sort((a, b) => a.values.code.localeCompare(b.values.code));
    assert.deepEqual(rows.map(row => row.values.progress), expected);
    assert.equal(rows[0].source.original[2].value, '1');
  }
});

test('新建同名草案按员工和项目复用，按草案编号修改、失败回滚、重启与发布均保留原关联', t => {
  const { runtime, call, restart } = fixture(t);
  const group = { actor, employeeId: 'a', projectId: 'group', roomId: 'group' };
  const dm = { actor, employeeId: 'a', roomId: 'private:local-owner:owner:a' };
  const run = (args, ctx = group) => runtime.business.execute('business_draft', args, ctx).draftId;
  const template = 'monthly_plan';
  const id = run({ template, patch: { labels: { plan: '经办人' } } });
  const before = call('read', { id }).draft;
  assert.equal(run({ template, patch: { staleDays: 3 } }), id);
  assert.equal(run({ template, patch: { periodDays: 7 } }), id);
  assert.equal(call('list', { includeDrafts: true }).length, 1);
  const patch = { name: '本月回访', labels: { group: '片区' }, required: ['owner'], showProgress: true,
    pages: [{ name: '汇总', blocks: ['metrics', 'table'] }] };
  assert.equal(run({ id, patch }), id);
  const updated = call('read', { id }).draft;
  assert.ok(updated.createdAt > before.createdAt);
  assert.throws(() => call('dismiss', { id, draftUpdatedAt: before.createdAt }), /business\/changed/);
  assert.throws(() => call('publish', { draftId: id, projectId: 'group', version: 0,
    config: before.config, draftUpdatedAt: before.createdAt }), /business\/changed/);
  assert.deepEqual(updated.config, { ...before.config, ...patch, labels: { ...before.config.labels, group: '片区' }, staleDays: 3, periodDays: 7 });
  assert.throws(() => run({ id, patch: { name: ' ' } }), /invalid-config/);
  assert.throws(() => run({ id, patch: { mode: 'events' } }), /business\/mode/);
  assert.throws(() => run({ id }, dm), /unavailable/);
  assert.deepEqual(call('read', { id }).draft, updated);
  assert.equal(runtime.business.execute('business_catalog', {}, group)[0].id, id);
  const separate = run({ template, patch }, dm);
  assert.notEqual(separate, id);
  assert.equal(run({ template, patch }, dm), separate);
  restart();
  const ref = call('publish', { version: 0, draftId: id, projectId: 'group', config: updated.config });
  const revision = run({ id: ref.id, patch: { showProgress: false } });
  assert.equal(run({ id: revision, patch: { name: '第二版' } }), revision);
  const saved = call('read', { id: revision });
  assert.equal(saved.draft.target, ref.id);
  assert.equal(saved.draft.version, ref.version);
  assert.equal(saved.draft.config.showProgress, false);
  assert.deepEqual(saved.config, updated.config);
  call('dismiss', { id: revision });
  assert.throws(() => run({ id: revision }), /unavailable/);
});

test('旧看板继续显示百分比，隐藏时不要求进度，接受状态修改后历史值仍可恢复', t => {
  const { create, call, board } = fixture(t);
  const { showProgress, ...legacy } = businessTemplate('project_tasks');
  const ref = create('project_tasks', { config: { ...legacy, required: ['progress'] } });
  const values = { code: 'T-1', name: '回访' };
  call('submit', { ...ref, kind: 'base', values: { ...values, progress: '42' } });
  assert.equal(board(ref.id).totals.averageProgress, 42);
  const off = call('publish', { ...ref, config: { ...legacy, showProgress, required: ['progress'] } });
  const submit = values => call('submit', { ...off, kind: 'base', values });
  assert.equal(submit(values).duplicates, 1);
  assert.equal(submit({ ...values, status: '有卡点' }).conflicts, 1);
  const [pending, current] = call('read', { id: ref.id }).entries;
  call('resolve', { id: ref.id, currentId: current.id, entryId: pending.id, choice: 'accept' });
  assert.equal(submit({ ...values, code: 'T-2', status: '已完成' }).added, 1);
  assert.throws(() => submit({ ...values, progress: '50' }), /business\/field/);
  const hidden = board(ref.id);
  assert.deepEqual(hidden.totals, { total: 2, completed: 1, inProgress: 0, blockedOrDelayed: 1 });
  assert.ok(hidden.rows.every(row => !('progress' in row) && !('actual' in row)));
  call('restore', { ...off, target: 1 });
  assert.equal(board(ref.id).rows.find(row => row.code === values.code).progress, 42);
});

test('导入模板含 BOM、必填标记和可回读的示例，匹配任务开关、自定义列、招聘与分批收货', async t => {
  const { state, call, create } = fixture(t);
  for (const [type, showProgress] of [['monthly_plan', false], ['project_tasks', true], ['recruitment'], ['purchase'], ['custom']]) {
    const config = businessTemplate(type);
    if (config.mode === 'tasks') config.showProgress = showProgress;
    config.labels.code = '单号,"内部"';
    config.extras = [{ key: 'xarea', label: '所属区域' }, { key: 'xremark', label: '=1+1' }];
    config.required = ['xarea'];
    const ref = create(type, { config });
    for (const kind of type === 'purchase' ? ['base', 'event'] : ['base']) {
      const csv = buildImportTemplateCsv(config, kind);
      if (config.mode === 'tasks') assert.match(csv, /工作事项 \*,部门,分类,负责人/);
      assert.equal(Buffer.from(csv).subarray(0, 3).toString('hex'), 'efbbbf');
      assert.equal(csv.includes('完成进度'), Boolean(showProgress));
      assert.equal(csv.includes('所属区域 *'), kind === 'base');
      assert.equal(csv.includes("'=1+1"), kind === 'base');
      state.paths = [join(state.dataDir, '模板.csv')];
      writeFileSync(state.paths[0], csv);
      const { token, sheets: [{ headers }] } = await call('pick', { id: ref.id });
      const fields = businessEntryFields(config, kind);
      assert.deepEqual(headers, fields.map(importHeader));
      const mapping = Object.fromEntries(fields.map(field => [field.key, headers.indexOf(importHeader(field))]));
      assert.equal(call('import', { ...ref, token, kind, sheet: 0, mapping }).added, 1);
    }
  }
});


test('旧任务布局保留原分组，旧表补录不会清掉新增分类，空值可显式清空', t => {
  const { create, call, restart } = fixture(t);
  const config = businessTemplate('monthly_plan');
  config.labels.group = '部门 / 分类';
  config.labels.reporter = '填报人';
  const ref = create('monthly_plan', { config });
  const read = () => call('read', { id: ref.id });
  const submit = values => call('submit', { ...ref, kind: 'base', values });
  const old = { code: 'A', name: '回访', group: '客户组' };
  assert.equal(submit(old).added, 1);
  restart();
  assert.equal(read().entries[0].values.group, '客户组');
  assert.equal(read().entries[0].values.category, undefined);
  assert.deepEqual(businessEntryFields(read().config).slice(2, 4).map(x => x.label), ['部门', '分类']);
  assert.equal(submit({ ...old, category: '售后' }).conflicts, 1);
  const [pending, active] = read().entries;
  call('resolve', { id: ref.id, currentId: active.id, entryId: pending.id, choice: 'accept' });
  assert.equal(submit(old).duplicates, 1);
  assert.equal(submit({ ...old, category: '' }).conflicts, 1);
  assert.equal(read().entries[0].values.category, undefined);
});

test('业务 CSV 支持第 1024 列与超过五千条的事务导入，第 1025 列拒绝且保留既有记录',async t=>{
  const {state,call,create} = fixture(t);
  const ref = create('purchase');
  const path = join(state.dataDir,'large.csv');
  state.paths = [path];
  const gap = ','.repeat(1023);
  writeFileSync(path,'编号'+gap+'数量\n'+Array.from({length:5001},(_,i)=>'p'+i+gap+'5\n').join(''));
  const {token} = await call('pick',{id:ref.id});
  const receipt = call('import',{...ref,token,kind:'base',sheet:0,mapping:{code:0,plan:1023}});
  assert.equal(receipt.added,5001);
  writeFileSync(path,'编号'+gap+',数量\nA'+gap+',1\n');
  await assert.rejects(call('pick',{id:ref.id}),{code:'business/too-large'});
  const codes = new Set();
  for (let batch=0;batch<3;batch++) {
    const page=call('read',{id:ref.id,batch});
    assert.deepEqual(page.batch,{index:batch,size:2000,total:5001});
    for (const entry of page.entries) codes.add(entry.values.code);
  }
  assert.equal(codes.size,5001);
  const code = call('read',{id:ref.id,batch:2}).entries.at(-1).values.code;
  call('submit',{...ref,kind:'event',values:{code,receipt:'r1',actual:'2'}});
  const page = call('read',{id:ref.id,batch:2});
  assert.equal(businessBoard(page.config,page.entries,Date.now()).rows.find(row=>row.code===code).actual,2);
});
