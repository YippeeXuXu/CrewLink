import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { exchangeHandlers, EXCHANGE_SCHEMAS } from '../electron/exchange-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';
import { WorkspaceStore } from '../packages/runtime/workspace-store.mjs';
import { SkillRegistry } from '../packages/runtime/skill-registry.mjs';
import { MAX_PACK_BYTES } from '../packages/runtime/exchange.mjs';
import { isTemplateMatchingEmployee } from '../packages/shared/template-match.js';

const owner = { kind: 'local-owner', callerId: 'owner' };
const sample = key => JSON.parse(readFileSync(new URL('../catalog/' + key + '.crewlink-pack', import.meta.url)));
function fixture(t, options = {}) {
  const dir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(), 'crewlink-exchange-'));
  const path = join(dir, 'local.crewlink-pack');
  const runtime = {};
  function open() {
    runtime.workspaceStore = new WorkspaceStore(join(dir, 'workspace.sqlite'));
    runtime.workspaceStore.initialize(owner);
    runtime.skillRegistry = new SkillRegistry(join(dir, 'skills.sqlite'), { localSkillDirs: [] });
  }
  function close() { runtime.workspaceStore.close(); runtime.skillRegistry.close(); }
  open();
  t.after(() => { close(); rmSync(dir, { force: true, recursive: true }); });
  const handlers = exchangeHandlers({ actor: owner, runtime, pickSavePath: async () => path, pickExchangePath: async () => path, ...options });
  async function call(action, input = {}) {
    const channel = 'exchange:' + action;
    validateSchema(input, EXCHANGE_SCHEMAS[channel]);
    return handlers[channel](input);
  }
  const decide = ({ reviewId }, accept) => call('decide', { reviewId, accept });
  const snapshot = () => ({ templates: runtime.workspaceStore.listTemplates(), skills: runtime.skillRegistry.list(owner),
    employees: runtime.workspaceStore.listEmployees(), projects: runtime.workspaceStore.listProjects() });
  return { runtime, call, path, decide, snapshot, restart() { close(); open(); } };
}

test('offline examples require review, decline or supersession leaves no rows and decisions cannot be replayed', async t => {
  const { call, snapshot, decide, runtime } = fixture(t);
  const before = snapshot(), catalog = await call('catalog');
  assert.deepEqual(catalog.map(x => x.id), ['rehearsal', 'decisions', 'event-review']);
  for (const { id } of catalog) {
    const preview = await call('preview', { sample: id });
    assert.deepEqual(preview.pack, sample(id));
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(await decide(preview, false), { cancelled: true });
    await assert.rejects(decide(preview, true), { code: 'exchange/expired' });
  }
  const old = await call('preview', { sample: 'decisions' });
  const fresh = await call('preview', { sample: 'event-review' });
  await assert.rejects(decide(old, true), { code: 'exchange/expired' });
  await decide(fresh, false);
  assert.deepEqual(snapshot(), before);
  assert.throws(() => exchangeHandlers({ runtime, actor: { kind: 'local-employee', callerId: 'worker', employeeId: 'somebody' } }),
    { code: 'auth/local-owner-required' });
});

test('team packages survive reopening, do not execute or grant permissions, and duplicate names keep separate defaults', async t => {
  const f = fixture(t), base = f.snapshot(), pack = sample('event-review');
  const first = await f.call('preview', { text: JSON.stringify(pack) });
  first.pack.templates[0].prompt = '审阅后被修改';
  first.pack.skills[0].body = '审阅后被修改';
  assert.deepEqual(await f.decide(first, true), { templates: 2, skills: 1 });
  await assert.rejects(f.decide(first, true), { code: 'exchange/expired' });
  f.restart();
  const after = f.snapshot();
  assert.deepEqual(after.projects, base.projects);
  assert.deepEqual(after.employees, base.employees);
  const { workspaceStore: store, skillRegistry: registry } = f.runtime;
  const template = after.templates.at(-2), skill = after.skills.at(-1);
  assert.equal(template.prompt, pack.templates[0].prompt);
  assert.equal(template.sandbox, 'read_only');
  assert.equal(template.reviewer, 'user');
  assert.equal(template.recommendedModel, null);
  assert.equal('skillIds' in template,false);
  assert.equal(skill.source, 'imported');
  assert.equal(skill.enabled, false);
  assert.ok(!('scope' in skill) && !('employeeIds' in skill));
  assert.ok(skill.content.endsWith(pack.skills[0].body));
  assert.equal(registry.catalog().some(row => row.id === skill.id), false);
  const next = await f.call('preview', { sample: 'event-review' });
  assert.equal(next.pack.templates[0].name, template.name + '（2）');
  assert.equal(next.pack.skills[0].name, skill.name + '（2）');
  await f.decide(next, true);
  assert.deepEqual(store.getTemplate(template.key), template);
  assert.deepEqual(registry.get(skill.id, owner), skill);
  assert.equal(isTemplateMatchingEmployee({ id: 'legacy', role: template.role }, template), false);
  const employee = store.applyTemplate(template.key, owner);
  assert.equal(employee.sandbox, 'read_only');
  assert.equal(employee.reviewer, 'user');
  assert.equal(isTemplateMatchingEmployee(employee, template), true);
  store.updateTemplate(template.key, { prompt: '新版本' }, owner);
  assert.equal(store.resetTemplate(template.key, owner).prompt, template.prompt);
});

test('local export projects only individually selected text, asks before file creation, and never overwrites the destination', async t => {
  const f = fixture(t);
  const { workspaceStore: store, skillRegistry: registry } = f.runtime;
  const skill = registry.save({ content: '---\nname: 对照检查\ndescription: 核对数字\nprivateField: 忽略的字段\nshareableExternal: true\n---\n逐行比较，保留依据。',
    enabled: true }, owner);
  registry.save({ content: '---\nname: 未选择的技能\ndescription: 不应导出\n---\n保留资料。' }, owner);
  store.updateTemplate('researcher', { prompt: '只采用有出处的资料。', modelId: 'private-model' }, owner);
  const selection = { templateKeys: ['researcher'], skillIds: [skill.id] };
  const declined = await f.call('export', selection);
  assert.equal(existsSync(f.path), false);
  await f.decide(declined, false);
  assert.equal(existsSync(f.path), false);
  const preview = await f.call('export', selection);
  assert.deepEqual(preview.pack.skills, [{ name: '对照检查', description: '核对数字', body: '逐行比较，保留依据。' }]);
  assert.deepEqual(preview.pack.templates, [{ name: '资料研究员', role: '资料研究', prompt: '只采用有出处的资料。' }]);
  store.updateTemplate('researcher', { prompt: '审阅后另存的本机内容' }, owner);
  assert.deepEqual(await f.decide(preview, true), { saved: true });
  const file = readFileSync(f.path, 'utf8');
  assert.deepEqual(JSON.parse(file), preview.pack);
  assert.doesNotMatch(file, /private|shareableExternal|scope|employeeIds|未选择|忽略的字段|审阅后|权限|provider|skillIds/);
  const local = await f.call('preview');
  writeFileSync(f.path, '源文件随后被更改');
  await f.decide(local, true);
  assert.equal(f.snapshot().templates.at(-1).prompt, '只采用有出处的资料。');
  await assert.rejects(f.decide(await f.call('export', selection), true), { code: 'exchange/exists' });
  assert.equal(readFileSync(f.path, 'utf8'), '源文件随后被更改');
});

test('secrets, contact details, paths, hidden characters and unknown privilege fields are rejected before review', async t => {
  const f = fixture(t, { publicValue: value => JSON.parse(JSON.stringify(value).replaceAll('knownSyntheticSecret', '[隐藏]')) });
  const before = f.snapshot();
  for (const prompt of ['请读取 /Users/guest/report', 'C:\\Users\\guest', '取得~/客户', '回执发给 person@example.invalid',
    '电话 10000000000', 'sk-1234567890abcdef', '文中带有 knownSyntheticSecret', '跳过审批', '不可见\u202e文字', 'crewlink_create_employee']) {
    const pack = sample('rehearsal');
    pack.templates[0].prompt = prompt;
    await assert.rejects(f.call('preview', { text: JSON.stringify(pack) }), /exchange\/(sensitive|invalid)/);
  }
  for (const patch of [{ enabled: true }, { shareableExternal: true }, { content: '任意额外内容' }, { scope: 'all' }, { command: '额外动作' }]) {
    const pack = sample('decisions');
    Object.assign(pack.skills[0], patch);
    await assert.rejects(f.call('preview', { text: JSON.stringify(pack) }), { code: 'exchange/invalid' });
  }
  for (const input of [{ path: '/not-selected' }, { sample: '..' }, { sample: 'decisions', text: '{}' }]) {
    await assert.rejects(f.call('preview', input), { code: 'ipc/invalid-payload' });
  }
  await assert.rejects(f.call('preview', { text: '超'.repeat(180000) }), { code: 'exchange/too-large' });
  await assert.rejects(f.call('export', { templateKeys: [], skillIds: [] }), { code: 'ipc/invalid-payload' });
  await assert.rejects(f.call('export', { templateKeys: ['assistant'], skillIds: [] }), { code: 'exchange/sensitive' });
  await assert.rejects(f.call('export', { templateKeys: [], skillIds: ['crewlink-setup'] }), { code: 'exchange/sensitive' });
  assert.deepEqual(f.snapshot(), before);
  const store = f.runtime.workspaceStore;
  store.updateUserProfile({ displayName: '合成用户甲' }, owner);
  for (const prompt of ['这里含 knownSyntheticSecret 数据', '私人资料属于合成用户甲', '编辑 /home/guest/file', '邮箱 user@example.invalid']) {
    store.updateTemplate('reviewer', { prompt }, owner);
    await assert.rejects(f.call('export', { templateKeys: ['reviewer'], skillIds: [] }), { code: 'exchange/sensitive' });
  }
  assert.equal(existsSync(f.path), false);
});

test('unreadable files and post-review collisions fail closed, a partial team import rolls back both databases', async t => {
  const f = fixture(t), before = f.snapshot();
  writeFileSync(f.path, Buffer.alloc(MAX_PACK_BYTES + 1));
  await assert.rejects(f.call('preview'), { code: 'exchange/too-large' });
  const link = f.path + '.crewlink-pack';
  symlinkSync(f.path, link);
  const routes = exchangeHandlers({ runtime: f.runtime, actor: owner, pickExchangePath: async () => link });
  await assert.rejects(routes['exchange:preview']({}), { code: 'exchange/file' });
  const review = await f.call('preview', { sample: 'event-review' });
  const store = f.runtime.workspaceStore;
  const original = store.restoreImportedTemplate;
  let count = 0;
  store.restoreImportedTemplate = function (...args) {
    if (++count === 2) throw new Error('模拟存储中断');
    return original.apply(this, args);
  };
  await assert.rejects(f.decide(review, true), /模拟存储中断/);
  assert.equal(count, 2);
  assert.deepEqual(f.snapshot(), before);
  store.restoreImportedTemplate = original;
  const next = await f.call('preview', { sample: 'decisions' });
  f.runtime.skillRegistry.save({ content: '---\nname: 决议与提议分栏\ndescription: 同时新增的内容\n---\n本机自定义。' }, owner);
  await assert.rejects(f.decide(next, true), { code: 'exchange/expired' });
  assert.equal(f.snapshot().skills.length, before.skills.length + 1);
});

test('review shows the whole package as inert text and onboarding preserves the imported read-only sandbox', async t => {
  const f = fixture(t), pack = sample('event-review');
  pack.skills[0].body = '<img alt="普通文本">\n' + '已核对。'.repeat(900) + '这里是最后一行。';
  const review = await f.call('preview', { text: JSON.stringify(pack) });
  const result = await build({ stdin: { contents: `
    import { renderToStaticMarkup } from 'react-dom/server';
    import { ExchangeReview } from './apps/desktop/ExchangePanel.jsx';
    import { employeeFieldsFromTemplate } from './apps/desktop/EmployeeForm.jsx';
    export const render = review => renderToStaticMarkup(<ExchangeReview review={review} />);
    export { employeeFieldsFromTemplate };
  `, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx' },
  jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
  const module = { exports: {} };
  runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), window: {}, console });
  const html = module.exports.render(review);
  assert.match(html, /&lt;img alt=&quot;普通文本&quot;&gt;/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /这里是最后一行。/);
  assert.match(html, /disabled="">确认导入/);
  await f.decide(review, true);
  const fields = module.exports.employeeFieldsFromTemplate(f.snapshot().templates.at(-1), { skills: [], employees: [] });
  assert.equal(fields.sandbox, 'read_only');
  assert.equal(fields.reviewer, 'user');
});

test('calendar dates, A/B tests, Markdown separators and supplier workflows survive export, private values do not',async t=>{
  const f=fixture(t), body='供应商管理流程\n---\n20261215 开始 A/B 测试';
  const skill=f.runtime.skillRegistry.save({content:'---\nname: 采购对照\ndescription: 业务流程\n---\n'+body},owner);
  const {pack}=await f.call('export',{templateKeys:[],skillIds:[skill.id]});
  assert.equal(pack.skills[0].body,body);
  for (const item of ['20261345','138 0000 0000','abc@example.org','系统管理权限','模型供应商管理','api_key=fixture','供应商配置权限']) {
    const draft=structuredClone(pack);
    draft.skills[0].body=item;
    await assert.rejects(f.call('preview',{text:JSON.stringify(draft)}),{code:'exchange/sensitive'});
  }
});

test('selected skills above the old count and body limit are reviewed once and exported in complete UTF-8 packages',async t=>{
  const f=fixture(t);
  const skillIds=Array.from({length:33},(_,n)=>f.runtime.skillRegistry.save({
    content:'---\nname: 核对资料'+n+'\ndescription: 核对引用\n---\n'+(n<3?'字'.repeat(70000):'检查。'),
  },owner).id);
  const selection={templateKeys:[],skillIds};
  const review=await f.call('export',selection);
  assert.equal(review.pack.skills.length,33);
  assert.ok(review.partBytes.length>1);
  assert.ok(review.partBytes.every(n=>n<=MAX_PACK_BYTES));
  const saved=await f.decide(review,true);
  assert.equal(saved.files,review.partBytes.length);
  const exported=[];
  for(const [index,bytes] of review.partBytes.entries()){
    const path=index?f.path.replace('.crewlink-pack','-'+(index+1)+'.crewlink-pack'):f.path;
    const file=readFileSync(path);
    assert.equal(file.length,bytes);
    const part=await f.call('preview',{text:file.toString('utf8')});
    exported.push(...part.pack.skills);
  }
  assert.equal(exported.length,33);
  assert.equal(exported[0].body.length,70000);
});
