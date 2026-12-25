import { PERMISSION_PRESETS } from '../packages/shared/employee-permissions.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const result = await build({ stdin: { contents: `
  import React from 'react'; import { renderToStaticMarkup as render } from 'react-dom/server';
  import EmployeeForm, { TemplateDefaultsForm, employeeFieldsFromTemplate } from './apps/desktop/EmployeeForm.jsx';
  import Team from './apps/desktop/Team.jsx';
  export { teamFilter } from './apps/desktop/TeamBatch.jsx';
  import PersonDetail from './apps/desktop/PersonDetail.jsx';
  import Workbench from './apps/desktop/Workbench.jsx';
  export { default as PartnerPanel } from './apps/desktop/PartnerPanel.jsx';
  import { McpCard } from './apps/desktop/McpPanel.jsx';
  import ModelSettings from './apps/desktop/ModelSettings.jsx';
  import { PixelDice } from './apps/desktop/components/PixelAvatar.jsx';
  import { preview } from './apps/desktop/api.js';
  export const data = { ...preview, defaultModelConfig: { modelId:'deepseek-chat', reasoningEffort:'off' } };
  export const employee = { id:'designer', name:'Clara', role:'产品设计师', status:'disabled', reasoningEffort:'high', persona:'关注细节' };
  export const form = (person, reviewerModelId) => render(<EmployeeForm data={data} employee={person} reviewerModelId={reviewerModelId} />);
  export const modelForms = (config, person) => render(<>
    <ModelSettings data={config} /><EmployeeForm data={config} employee={person} /><PersonDetail data={config} employee={person} />
  </>);
  export const defaults = (extraEmployees = []) => render(<TemplateDefaultsForm data={{ ...data, employees: extraEmployees }} template={data.employeeTemplates[0]} />);
  export const team = (tab, employeeTemplates = data.employeeTemplates) => render(<Team data={{ ...data, employeeTemplates, employees:[employee] }} tab={tab} />);
  export const detail = (modelId, reasoningEffort) => render(<PersonDetail employee={{...employee,reasoningEffort:'inherit'}} data={modelId ? {
    ...data, defaultModelConfig:{modelId,reasoningEffort,providerAccountId:'a'},
    providerAccounts:[{id:'a',label:'测试',enabled:true,hasApiKey:true,manualModels:[modelId]}]
  } : data} />);
  export const person = (patch,reviewerModelId) => render(<PersonDetail data={data} employee={{...employee,...patch}} reviewerModelId={reviewerModelId} />);
  export const partner = (status,connectionStatus) => render(<PersonDetail data={data} peer={{name:'同事',status}} joinedLink={{connectionStatus}} />);
  export const roster = (activeRuns) => render(<Team data={{...data, activeRuns, projects:[{id:'project',name:'设计评审',status:'active'}],
    employees:[...data.employees, {...employee,status:'active'}]}} />);
  export const permissions = (inGroup, sandboxLimit = 'workspace_write', sandbox = 'danger_full_access') => {
    const person={...employee,status:'active',sandbox,tools:['read_project_file']};
    const project={id:'p',name:'内部项目',status:'active',members:[{principalId:'local:designer'}],sandboxLimit};
    return render(<>
      <PersonDetail employee={person} project={inGroup ? project : undefined} data={{...data,projects:[project]}}/>
      <Workbench project={project} employees={[person]} initialTab="成员与联结"/>
    </>);
  };
  export const service = (id,transport,enabled=false) => render(<McpCard
    entry={data.mcpCatalog.find(item=>item.id===id) ?? {id,title:'测试服务',summary:'已导入'}}
    connection={transport && {id,transport,enabled,employeeIds:[]}} />);
  export const dice = () => render(<PixelDice />);
  export { employeeFieldsFromTemplate };
`, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx' }, jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
const module = { exports: {} };
runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), window: {}, console });
const r = module.exports;

test('伙伴详情按当前联结显示一种状态，退出后不再显示在线或允许重复退出', () => {
  const online = r.partner('active', 'connected');
  assert.match(online, /已连接/);
  assert.doesNotMatch(online, /本机预览|尚未接通/);
  const closed = r.partner('closed', 'connected');
  assert.match(closed, /已退出.*disabled=""[^>]*>退出私聊/);
  assert.doesNotMatch(closed, /已连接/);
});

test('U-169 · 员工编辑与详情按实际继承模型提醒同模型代审，未配置和不同模型分开显示', () => {
  const person={...r.employee,...PERMISSION_PRESETS.auto_review};
  assert.match(r.person({...person,status:'active'},'other'),/智能把关已生效/);
  assert.match(r.person({...person,status:'active'},null),/模型代审未生效.*公开网页仍可自动查阅/);
  for (const render of [r.form,r.person]) {
    assert.match(render(person,'deepseek-chat'),/建议配置不同模型/);
    assert.doesNotMatch(render(person,'other'),/建议配置不同模型|尚未配置裁判模型/);
    assert.match(render(person,null),/尚未配置裁判模型/);
    assert.doesNotMatch(render({...person,...PERMISSION_PRESETS.workspace_write},'deepseek-chat'),/建议配置不同模型/);
  }
});

test('partner dispatch sends the selected identity and reports pending and rejected requests after permissions change', async () => {
  const require = createRequire(import.meta.url), module = { exports: {} }, state = [], sent = [];
  const link = { id:'link', host:false, canAssign:true, access:'coordinate', employees:[],
    assignable:[{ id:'target', name:'对方员工' }], assigners:[], assignments:[] };
  let index, reply;
  const react = { ...require('react'), useEffect() {}, useRef: current => ({ current }), useState(initial) {
    const key = index++;
    if (!(key in state)) state[key] = typeof initial === 'function' ? initial() : initial;
    return [state[key], value => { state[key] = typeof value === 'function' ? value(state[key]) : value; }];
  } };
  const invoke = async (channel, input) => {
    if (channel === 'partner:state') return structuredClone({ links:[link], invites:[], running:true });
    if (channel === 'partner:resume' || channel === 'partner:sync') return {};
    assert.equal(channel, 'partner:assign');
    sent.push(structuredClone(input));
    if (reply instanceof Error) throw reply;
    return reply;
  };
  runInNewContext(result.outputFiles[0].text, { module, exports:module.exports, window:{ crewlink:{ invoke } },
    require: key => key === 'react' ? react : require(key), console });
  const nodes = node => node?.props ? [node, ...[node.props.children].flat(Infinity).flatMap(nodes)] : [];
  const draw = () => {
    index = 0;
    const panel = module.exports.PartnerPanel({ data:{ projects:[], employees:[] }, refresh:async () => {} });
    return nodes(panel).flatMap(node => node.props.link ? nodes(node.type(node.props)) : [node]);
  };
  const click = text => draw().find(node => node.type === 'button' && node.props.children === text).props.onClick();
  const sender = () => draw().find(node => node.props.label === '发起安排身份')?.props.children.props;
  const feedback = role => draw().filter(node => node.props.role === role).map(node => [node.props.children].flat().join('')).join(' ');
  const send = text => {
    draw().find(node => node.type === 'textarea').props.onChange({ target:{ value:text } });
    return click('发送安排');
  };
  await click('开启同步');
  assert.equal(sender(), undefined);
  reply = { pending:true };
  link.assignments = [{ seq:1, status:'pending', preview:'本人任务' }];
  await send('本人任务');
  assert.deepEqual(sent[0], { id:'link', text:'本人任务', employeeIds:['target'] });
  assert.match(feedback('status'), /等待对方确认.*本人任务/);
  assert.doesNotMatch(feedback('status'), /已安排|已发送|未执行/);

  link.assigners = [{ id:'author', name:'授权员工' }];
  await click('立即同步');
  assert.deepEqual(Array.from(sender().options, o => o.label), ['我本人', '授权员工']);
  sender().onChange('author');
  reply = { pending:false, assigned:{ ok:true } };
  await send('员工任务');
  assert.deepEqual(sent[1], { id:'link', text:'员工任务', employeeIds:['target'], employeeId:'author' });
  assert.match(feedback('status'), /已安排对方员工/);
  reply = new Error("Error invoking remote method 'crewlink:partner:assign': CrewLinkError: employee/unavailable");
  await send('已离开项目');
  assert.match(feedback('status'), /目标员工已停用或离开项目/);

  link.canAssign = false;
  link.assignments = [{ seq:1, status:'rejected', code:'auth/employee-invocation-denied', preview:'本人任务' },
    { seq:2, status:'rejected', code:'employee/unavailable', preview:'其他任务' },
    { seq:3, status:'rejected', code:'partner/sender-unavailable', preview:'员工任务' }];
  await click('立即同步');
  assert.equal(sender(), undefined);
  assert.equal(draw().some(node => node.type === 'textarea'), false);
  assert.match(feedback('alert'), /安排未执行.*当前权限不能安排.*本人任务.*安排未执行.*目标员工已停用或离开项目.*其他任务/);
  assert.match(feedback('alert'), /安排未执行.*发起安排的员工已停用、离开项目或失去发言权限.*员工任务/);
  assert.doesNotMatch(feedback('status'), /等待对方确认|已安排/);
});

test('team rows show the employee and current project phase without model, permission, idle or private text', () => {
  const rows = r.roster([{runId:'1',employeeId:'designer',roomId:'project',phase:'reading_files',text:'草稿正文',thinking:'思考详情'}]).split('class="team-grid inset-card inset-rows"')[1];
  assert.equal(rows.match(/class="employee-card"/g)?.length, 2);
  assert.match(rows, /公司总管.*发消息.*编辑.*查看Clara的资料.*产品设计师.*设计评审 · 正在查看资料.*发消息.*编辑.*Clara的更多操作/s);
  assert.doesNotMatch(rows, /空闲|未配置模型|项目文件夹自动|草稿正文|思考详情|默认管家的更多操作/);
  assert.doesNotMatch(r.roster([]), /正在查看资料|工作中/);
});

test('employee details distinguish personal approval from project limits and show tool recovery',()=>{
  const html=r.permissions();
  assert.equal(html.match(/项目限制 · 项目文件夹可写 · 本人确认/g)?.length,1);
  const group = r.permissions(true);
  assert.match(group, /个人权限.*审批 · 不询问.*本群 · 项目文件夹可写 · 本人确认/s);
  assert.equal(group.match(/项目文件夹可写 · 本人确认/g)?.length,1);
  const sameApproval = r.permissions(true,'read_only','workspace_write');
  assert.equal(sameApproval.match(/本人确认/g)?.length,1);
  assert.match(sameApproval,/本群 · 只读/);
  assert.match(r.permissions(true,'inherit'), /个人与本群权限.*审批 · 不询问/s);
  assert.doesNotMatch(r.person({persona:''}), /协助处理|角色职责/);
  assert.match(html,/恢复标准工具集/);
  assert.match(html,/已配置 · 读文件<\/p>/);
  const template = r.data.employeeTemplates[0];
  const bound = r.person({templateKey:template.key,role:'',tools:[],skillWarnings:[{skillId:'missing-guide',message:'技能库中不存在此技能'}]});
  assert.ok(bound.includes(template.name));
  assert.ok(!bound.includes('（' + template.key + '）'));
  assert.match(bound,/综合事务协作.*解除模板绑定.*missing-guide.*技能库中不存在此技能.*项目工具 · 7\/7 · 沿用标准集.*创建交付/s);
  assert.doesNotMatch(bound,/恢复标准工具集/);
  const detached = r.person({role:template.role,templateDetached:true,sandbox:'read_only'});
  assert.match(detached,/>未绑定</);
  assert.doesNotMatch(detached,/解除模板绑定/);
  assert.match(detached,/aria-valuetext="只读".*审批 · 本人确认.*创建交付/s);
  assert.doesNotMatch(r.service('github'),/访问代码仓库|mcp-actions/);
  assert.match(r.service('import-office','streamable-http',true),/role="switch" aria-label="启用测试服务"[^>]*checked/);
  assert.match(r.service('import-office','stdio'),/本机程序/);
  assert.doesNotMatch(r.service('import-office','stdio',true),/暂无可调用动作|已分配|可使用的员工/);
  assert.ok(!r.data.mcpCatalog.some(entry=>entry.id==='notion'));
});

test('new employee starts with template choices and blank option, while editing opens fields directly', () => {
  const start = r.form(), edit = r.form(r.employee);
  assert.match(start, /1 \/ 2/); assert.match(start, /选择起点/); assert.match(start, /自定义新岗位/);
  assert.equal((start.match(/class="onboarding-template"/g) ?? []).length, r.data.employeeTemplates.length);
  assert.doesNotMatch(start, /<textarea|class="employee-name-input"/);
  assert.match(edit, /class="employee-name-input"/); assert.match(edit, /随机换个英文名/);
  assert.match(edit, /删除员工/); assert.doesNotMatch(edit, /在岗|停用|<select\b|选择起点/);
  assert.match(edit, /aria-label="回答深度"[^>]*disabled=""/); assert.match(edit, /当前模型不支持调节/);
  assert.doesNotMatch(r.form({ ...r.employee, id:'steward' }), /删除员工/);
});

test('template start inherits custom defaults while generating a separate unused name', () => {
  const data = { ...r.data, employees: [{ name:'Clara' }, { name:'Ethan' }] };
  const fields = r.employeeFieldsFromTemplate({ role:'产品设计师', prompt:'自定义人设', avatarPreset:'designer', avatarTone:'rose', avatarImage:'image', providerAccountId:'account', modelId:'deepseek-chat', reasoningEffort:'high', skillIds:['design'] }, data);
  assert.equal(fields.role, '产品设计师'); assert.notEqual(fields.name, fields.role);
  assert.ok(!data.employees.some(e => e.name === fields.name));
  assert.equal(fields.persona, '自定义人设'); assert.equal(fields.avatarImage, 'image');
  assert.equal(fields.avatarPreset, 'designer'); assert.equal(fields.avatarTone, 'rose');
  assert.equal(fields.providerAccountId, 'account'); assert.equal(fields.modelId, 'deepseek-chat'); assert.equal(fields.reasoningEffort, 'off');
  assert.equal('skillIds' in fields,false);
  const blank = r.employeeFieldsFromTemplate(undefined, data);
  assert.equal(blank.role, ''); assert.equal(blank.persona, ''); assert.equal(blank.reasoningEffort, 'inherit');
  const inherited = r.employeeFieldsFromTemplate({ reasoningEffort:'inherit', modelId:'gpt-5' }, data);
  assert.equal(inherited.reasoningEffort, 'inherit');
  assert.equal('skillIds' in blank,false);
});

test('template defaults and personnel views expose configuration without employee state badges', () => {
  assert.match(r.team('templates'), /title="调整默认配置"/);
  const summaries = r.team('templates', Object.entries(PERMISSION_PRESETS).map(([key, policy]) =>
    ({ key, name:'模板', modelId:'deepseek-v4.1-flash', ...policy })));
  assert.doesNotMatch(summaries, /只读|项目文件夹自动|智能把关|完全访问|deepseek|通用模型/i);
  const catalog = r.team('templates');
  assert.match(catalog, /class="catalog-filters".*class="catalog-grid template-list"/s);
  for (const label of ['一键聘用','这样吩咐它','调整默认配置']) {
    assert.equal(catalog.split(label).length - 1, r.data.employeeTemplates.length);
  }
  const defaults = r.defaults();
  for (const text of ['模板默认配置', '恢复默认', '保存默认配置', '工作说明', '回答深度']) assert.ok(defaults.includes(text), text);
  assert.doesNotMatch(defaults, /同步同岗位现有员工/);
  const matchedDefaults = r.defaults([{ ...r.employee, role: r.data.employeeTemplates[0].role }]);
  assert.match(matchedDefaults, /同步同岗位现有员工（1 位）/);
  assert.doesNotMatch(matchedDefaults, /checked=""/);
  for (const markup of [r.team('team'), r.detail(), defaults]) assert.doesNotMatch(markup.replace(/<textarea[\s\S]*?<\/textarea>/g, ''), /在岗|停用|<select\b/);
});

test('random name dice renders a native 32 pixel grid at 18 pixel display size', () => {
  const dice = r.dice();
  assert.match(dice, /width="18" height="18" viewBox="0 0 32 32" shape-rendering="crispEdges"/);
  assert.doesNotMatch(dice, /<text|<circle|transform/);
});

test('person detail uses the inherited model and normalizes unsupported effort labels', () => {
  for (const [modelId, effort, label] of [
    ['gpt-6', 'xhigh', '极高'], ['deepseek-v4', 'on', '深度'],
    ['claude-sonnet-4', 'xhigh', '默认（由模型决定）'], ['gemini-3-pro', 'none', '关闭思考'],
    ['gpt-4o', 'high', '当前模型不支持调节'],
  ]) assert.ok(r.detail(modelId, effort).includes('<dd>' + label + '</dd>'), modelId);
});

test('settings, employee form and detail use the selected account’s declared levels for aliases and inherited models', () => {
  const modelId = 'private-alias';
  const providerAccounts = ['max', 'persistent'].map(level => ({ id: level, label: level, enabled: true, hasApiKey: true,
    discoveredModels: [modelId], reasoningLevelsByModel: { [modelId]: ['low', level] } }));
  const config = { ...r.data, providerAccounts, defaultModelConfig: { providerAccountId: 'max', modelId, reasoningEffort: 'max' } };
  for (const [patch, label] of [[{ reasoningEffort: 'inherit' }, '最高'], [{ providerAccountId: 'persistent', modelId, reasoningEffort: 'persistent' }, '持续']]) {
    const html = r.modelForms(config, { ...r.employee, ...patch });
    assert.match(html, /aria-label="默认回答深度"[^>]*><span>最高<\/span>/);
    assert.match(html, new RegExp('aria-label="回答深度"[^>]*><span>' + label + '</span>'));
    assert.ok(html.includes('<dd>' + label + '</dd>'));
  }
});


test('U-116 · project, role and resolved account/model filters intersect without matching an external namesake', () => {
  const data = { employees: [{ id: 'ana', role: '编辑' }, { id: 'bert', role: '编辑', providerAccountId: 'b', modelId: 'gpt-5' },
    { id: 'chen', role: '编辑' }, { id: 'dan', role: '文案' }],
    projects: [{ id: 'p', status: 'active', members: ['local:ana', 'local:bert', 'peer:zone:chen', 'local:dan'].map(principalId => ({ principalId })) }],
    defaultModelConfig: { providerAccountId: 'a', modelId: 'gpt-5' },
    providerAccounts: ['a', 'b'].map(id => ({ id, enabled: true, label: id, manualModels: ['gpt-5'] })) };
  const result = r.teamFilter(data, { projectId: 'p', role: '编辑', model: JSON.stringify(['a', 'gpt-5']) });
  assert.deepEqual(result.employees.map(row => row.id), ['ana']);
  assert.equal(result.filters[2][2].length, 2);
  assert.match(r.team('team'), /按项目筛选.*按岗位筛选.*按模型筛选.*批量配置/);
});

test('U-116 · batch form previews the chosen people and changes and submits only the selected fields', async () => {
  const result = await build({ entryPoints: [fileURLToPath(new URL('../apps/desktop/TeamBatch.jsx', import.meta.url))],
    jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
  const module = { exports: {} }, require = createRequire(import.meta.url), state = [];
  let index, submitted;
  const react = { ...require('react'), useState(initial) {
    const key = index++;
    if (!(key in state)) state[key] = initial;
    return [state[key], value => { state[key] = value; }];
  } };
  runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: key => key === 'react' ? react : require(key) });
  const employees = [{ id: 'a', name: 'Ana' }, { id: 'b', name: 'Ben' }];
  const data = { employees, projects: [{ status: 'active', members: [{ principalId: 'local:a' }], sandboxLimit: 'read_only' }],
    providerAccounts: [{ id: 'm', label: '供应商', enabled: true, manualModels: ['gpt-5'] }],
  };
  function render() {
    index = 0;
    return module.exports.TeamBatchForm({ data, employees, onApply: input => { submitted = JSON.parse(JSON.stringify(input)); } }).props.children.props;
  }
  const nodes = node => node?.props ? [node, ...[node.props.children].flat(Infinity).flatMap(nodes)] : [];
  const control = label => nodes({ props: render() }).find(node => node.props.label === label).props.children.props;
  assert.equal(render().disabled, true);
  assert.ok(!nodes({props:render()}).some(node => node.props.label?.includes('技能')));
  control('模型选择').onChange({ providerAccountId: 'm', modelId: 'gpt-5' });
  control('回答深度').onChange('high');
  control('员工权限').onChange('danger_full_access');
  let form = render();
  assert.equal(form.disabled, true);
  assert.equal(submitted, undefined);
  form.submit();
  assert.equal(submitted, undefined);
  const pending = nodes(form.children[1]).map(node => node.props.children).flat().filter(value => typeof value === 'string').join('');
  assert.match(pending, /确定让这 2 位员工/);
  const confirm = nodes(form.children[1]).find(node => node.type === 'button' && node.props.children === '确认允许');
  confirm.props.onClick();
  form = render();
  assert.equal(form.disabled, false);
  assert.equal(submitted, undefined);
  const preview = nodes(form.children[1]).map(node => node.props.children).flat().filter(value => typeof value === 'string').join('');
  assert.match(preview, /Ana、Ben.*GPT-5.*深度.*完全访问.*权限上限/);
  form.submit();
  assert.deepEqual(submitted, { employeeIds: ['a', 'b'], patch: { providerAccountId: 'm', modelId: 'gpt-5', reasoningEffort: 'high',
    ...PERMISSION_PRESETS.danger_full_access } });
  control('模型选择').onChange({ providerAccountId: null, modelId: null });
  render().submit();
  assert.equal(submitted.patch.followDefault, true);
  assert.equal(Object.hasOwn(submitted.patch, 'skillModes'), false);
  for (const key of ['providerAccountId', 'modelId', 'reasoningEffort']) assert.equal(Object.hasOwn(submitted.patch, key), false);
});
