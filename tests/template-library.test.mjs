import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_REVISION, BUILTIN_TEMPLATES, builtinTemplateId, seedBuiltinTemplates } from '../packages/company-core/builtin-templates.js';
import { filterTemplates, isTemplateMatchingEmployee, templateCategoryCounts } from '../packages/shared/template-match.js';
import { starterPrompts } from '../apps/desktop/presentation.js';

const agents = BUILTIN_TEMPLATES.filter(row => row.kind === 'agent');
const job = key => agents.find(row => row.key === key);
const originalKeys = [
  'assistant', 'project-lead', 'product-designer', 'frontend-engineer', 'code-engineer',
  'test-engineer', 'reviewer', 'researcher', 'memory-keeper', 'data-analyst', 'content-planner',
  'business-analyst', 'business-liaison', 'contract-reviewer', 'office-assistant',
];

const catalog = {
  '统筹与把关': ['assistant', 'project-lead', 'reviewer'],
  '文字与汇报': ['content-planner', 'presentation-designer', 'researcher'],
  '数据与表格': ['data-analyst', 'business-analyst', 'treasury-planner'],
  '职能与商务': ['office-assistant', 'recruitment-manager', 'contract-reviewer', 'business-liaison'],
  '技术与效率': ['product-designer', 'frontend-engineer', 'code-engineer'],
};

test('U-222 · 16 office jobs in five categories match legacy employees unambiguously', () => {
  assert.equal(agents.length, 16);
  for (const [category, keys] of Object.entries(catalog)) {
    assert.deepEqual(new Set(filterTemplates(agents, { category }).map(row => row.key)), new Set(keys));
  }
  for (const field of ['key', 'name', 'role', 'approach', 'starterPrompt']) {
    assert.equal(new Set(agents.map(row => row[field].trim())).size, agents.length, field);
  }
  for (const row of agents) {
    assert.match(row.category, /\p{Script=Han}/u);
    for (const role of [row.role, row.name]) {
      assert.deepEqual(agents.filter(t => isTemplateMatchingEmployee({ role }, t)).map(t => t.key), [row.key]);
    }
    for (const part of [row.approach, row.voice]) assert.ok(part && row.instructions.includes(part), row.key);
    assert.match(row.instructions, /【职责与专业判断】.+【工作方式】.+【边界】.+【表达与沟通】/s);
    assert.equal(row.instructions.includes('一句口头要求'), ['assistant','project-lead'].includes(row.key));
    assert.doesNotMatch(row.instructions, /不给自评分|不固定在结尾追问|①②③④|sha256 校验码/);
  }
  assert.doesNotMatch(JSON.stringify(BUILTIN_TEMPLATES), /示例甲方|股份有限公司|有限责任公司|Alex|Vivian|Ethan|Sophia|Lucas|Claire|\/(Users|Volumes)\/|~\/\.|人力资源组专用|requirement-alignment|adversarial-review|plan-and-fact-check/);
});

test('U-222 · templates and hired employees use the same distinct office examples', () => {
  for (const row of agents) {
    assert.ok(row.starterPrompt.trim(), row.key);
    assert.equal(starterPrompts(row)[0], row.starterPrompt);
    assert.equal(starterPrompts({ templateKey: row.key, role: row.role })[0], row.starterPrompt);
    assert.doesNotMatch(row.starterPrompt, /作为.*AI|很高兴为|竭诚为|从.*的角度帮我拆解需求/iu);
  }
});

test('U-133 · job instructions and defaults are independent of the skill library', () => {
  for (const row of agents) {
    assert.doesNotMatch(row.instructions, /【技能与任务】|常驻正文|触发条件命中/, row.key);
    for (const key of ['skillIds','skills','defaultSkills']) assert.equal(key in row, false, row.key);
  }
});

test('U-132 · office jobs protect private materials and use formal handoffs', () => {
  for (const { key, instructions } of agents) {
    assert.match(instructions, /保护私人材料.+留在原会话.+本人明确指定可分享的正式项目成果.+脱敏版本/s, key);
    assert.match(instructions, /【群聊协作】.+明确交办且材料、授权齐全就直接做.+delegate_work.+ask_back.+answer_work.+cancel_work.+公司卡.+项目卡.+接班前试问/s, key);
    if (!['assistant', 'project-lead', 'reviewer'].includes(key)) {
      assert.match(instructions, /在原授权内委派给能看材料的同事/, key);
      assert.doesNotMatch(instructions, /复述后等明确开工|未经明确批准不转派|@ 一人全名|最多试三次/, key);
    }
  }
});

test('U-132 · one lead coordinates an outcome and staffing depends on evidence', () => {
  const assistant = job('assistant'), lead = job('project-lead');
  assert.match(assistant.approach, /^仅在没有项目统筹时，公司管家才按以下规则临时处理派单与排队；项目已有统筹时，只核对人员、能力缺口和交接条件，把建议交项目统筹，不自行派单或改队列。/);
  assert.match(assistant.approach, /项目统筹接手后.+停止代管/);
  assert.match(lead.approach, /由你协调分工和维护队列.+公司管家.+不另派单或改队列/);
  for (const { instructions } of [assistant, lead]) {
    assert.match(instructions, /同一成果由一位主负责人协调。人员空闲属于正常状态，不为追求全员忙碌拆分工作或增加参与人。/);
    assert.match(instructions, /已排工作量、可用工时和已确认的截止时间.+满负荷仍会逾期/);
  }
});

test('U-132 · product decisions, general testing, growth recommendations and specialist boundaries', () => {
  assert.match(job('product-designer').approach, /找得到已有功能，就优先改位置和叫法；找不到现有功能，再判断是否真的需要新增入口或新功能。/);
  const tester = job('reviewer');
  assert.doesNotMatch(tester.instructions, /网页核心体验指标/);
  assert.match(tester.instructions, /隔离环境验证功能、接口、数据.+计算边界.+重复执行.+旧版升级.+缩短复现路径.+原条件复测/s);
  assert.match(job('business-analyst').instructions, /首单贡献与广告费.+停投.+预算上限和实际投放由有权人决定/s);
  assert.match(job('treasury-planner').instructions, /不代为改账，也不开票、作废、冲红或申报/);
  assert.match(job('contract-reviewer').instructions, /不代批、签署、发布或调整权限/);
});

test('U-222 · upgrading revision 6 preserves local edits and retired rows without reissuing their keys', () => {
  const state = { companies: { c: { id: 'c' } }, templates: {} };
  const id = key => builtinTemplateId('c', key);
  for (const key of [...originalKeys, 'company-soul', 'soul-rigorous']) {
    state.templates[id(key)] = { id: id(key), company_id: 'c', source: 'builtin', builtin_revision: 6, name: key, version: 3 };
  }
  const local = state.templates[id('assistant')];
  Object.assign(local, { instructions: '本地工作说明', local_overrides: { instructions: true }, skills: ['custom'] });
  const { added, patched } = seedBuiltinTemplates(state, () => 123);
  assert.deepEqual(new Set(added), new Set(['presentation-designer', 'treasury-planner', 'recruitment-manager'].map(id)));
  for (const key of ['test-engineer', 'memory-keeper']) {
    assert.equal(state.templates[id(key)].name, key);
    assert.equal(state.templates[id(key)].kind, 'agent');
    assert.equal(state.templates[id(key)].builtin_revision, 6);
    assert.ok(!agents.some(t => isTemplateMatchingEmployee({ templateKey: key, role: t.role }, t)));
  }
  assert.equal(patched, 17);
  assert.equal(local.instructions, '本地工作说明');
  assert.equal('skills' in local,false);
  assert.equal(local.version, 4);
  assert.match(state.templates[id('company-soul')].instructions, /@ 同事行动时同步正式委派/);
  for (const row of agents) {
    assert.equal(state.templates[id(row.key)].builtin_revision, BUILTIN_REVISION);
    assert.equal(state.templates[id(row.key)].category, row.category);
  }
  assert.deepEqual(seedBuiltinTemplates(state), { added: [], patched: 0 });
});

test('U-133 · revision 10 upgrades default prompts once and keeps edited instructions', () => {
  const state = { companies: { c: { id: 'c' } }, templates: {} };
  seedBuiltinTemplates(state);
  const get = key => state.templates[builtinTemplateId('c', key)];
  Object.assign(get('data-analyst'), { builtin_revision: 10, instructions:'旧版岗位', skills:['tech-validate'] });
  Object.assign(get('product-designer'), { builtin_revision: 10, instructions:'本地说明', local_overrides:{instructions:true} });
  assert.equal(seedBuiltinTemplates(state).patched, 2);
  assert.equal('skills' in get('data-analyst'),false);
  assert.equal(get('data-analyst').instructions,job('data-analyst').instructions);
  assert.equal(get('product-designer').instructions,'本地说明');
  assert.deepEqual(seedBuiltinTemplates(state), { added: [], patched: 0 });
});

test('category counts and search combine across name, role, duties, category and summary, including imports', () => {
  const templates = [...agents, { key: 'import', source: 'imported', name: '我的岗位' }];
  const counts = templateCategoryCounts(templates);
  assert.equal(counts.get('本地导入'), 1);
  assert.equal(filterTemplates(templates, { query: '   ' }).length, 17);
  for (const [category, count] of counts) {
    assert.equal(filterTemplates(templates, { category }).length, count);
  }
  const keys = (query, category) => filterTemplates(templates, { category, query }).map(row => row.key);
  assert.deepEqual(keys('本地导入'), ['import']);
  assert.deepEqual(keys('  ｐｐｔ 汇报 ', '文字与汇报'), ['presentation-designer']);
  assert.deepEqual(keys('现金流与回款'), ['treasury-planner']);
  assert.deepEqual(keys('数据与表格 最晚催款日'), ['treasury-planner']);
  assert.deepEqual(keys('现金流与回款', '技术与效率'), []);
  assert.deepEqual(keys('漏报日期'), ['data-analyst']);
  for (const row of agents) {
    assert.ok(keys(row.key).includes(row.key), row.key);
    assert.deepEqual(keys(row.starterPrompt), [row.key]);
  }
});
