import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createSetupTools } from '../packages/runtime/setup-tools.mjs';

import { BUILTIN_TEMPLATES } from '../packages/company-core/builtin-templates.js';
import { popularColleagues, starterPrompts } from '../apps/desktop/presentation.js';
import { parsePack } from '../packages/runtime/exchange.mjs';

const owner = { kind: 'local-owner', callerId: 'owner' };
const base = { actor: owner, roomId: 'private:local-owner:owner:steward', employeeId: 'steward' };
const yes = { selectedIds: ['confirm'] };
const team = {
  projectName: '招聘周报', goal: '核对本月招聘缺口。需招 5 人、到岗 0 人的岗位应列出缺口 5 人。空白保留为待填报。',
  roles: [{ templateKey: 'business-analyst', name: 'Iris' }, { templateKey: 'office-assistant', name: 'Lily' }],
};
function fixture(t, streamFn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-steward-'));
  const open = () => {
    const runtime = createCrewLinkRuntime({ dataDir, localSkillDirs: [], streamFn, secretService: { get: () => undefined, has: () => false } });
    runtime.initialize(owner);
    return runtime;
  };
  let runtime = open();
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const { workspaceStore: store, skillRegistry: skills } = runtime;
  const account = store.saveProviderAccount({ vendor: 'magpie', manualModels: ['fast-mini', 'deep-reasoner'] }, owner);
  store.setDefaultModelConfig({ providerAccountId: account.id, modelId: 'fast-mini', reasoningEffort: 'low' }, owner);
  const dispatched = [];
  const tools = createSetupTools({ workspaceStore: store, skillRegistry: skills, postProjectMessage(message, employeeId) {
    dispatched.push({ message, employeeId });
    return { runId: 'first-run' };
  } });
  const execute = (args, ctx) => tools.execute('crewlink_plan_team', args, ctx);
  return { runtime, store, skills, tools, execute, dispatched, async restart() { await runtime.close(); return runtime = open(); } };
}

test('organization cleanup requires one explicit decision even under full access and rechecks the target',async t=>{
  const {tools,store}=fixture(t);
  store.updateEmployee('steward',{sandbox:'danger_full_access'},owner);
  const {id:employeeId}=store.createEmployee({name:'待调整员工'},owner);
  const {id:projectId}=store.createProject({name:'清理项目'},owner);
  await store.setMember(projectId,'local:'+employeeId,'coordinator',owner);
  const prompts=[];
  const run=(name,args,answer=()=>yes)=>tools.execute('crewlink_'+name,args,{...base,confirmSetup:async card=>{
    prompts.push(card.question);
    assert.equal(card.recommended,'decline');
    return answer();
  }});
  assert.throws(()=>run('delete_employee',{employeeId:'steward'}),{code:'auth/setup-denied'});
  await run('delete_employee',{employeeId},()=>({selectedIds:['decline']}));
  assert.match(prompts[0],/待调整员工.*清理项目.*历史消息/);
  assert.ok(store.getEmployee(employeeId));
  await assert.rejects(run('remove_project_member',{projectId,employeeId},async()=>{
    await store.updateProject(projectId,{name:'新项目名'},owner);
    return yes;
  }),{code:'setup/plan-changed'});
  await run('remove_project_member',{projectId,employeeId});
  assert.ok(!store.getProject(projectId).members.some(m=>m.principalId==='local:'+employeeId));
  assert.ok(store.getEmployee(employeeId));
  await run('delete_employee',{employeeId});
  assert.equal(store.getEmployee(employeeId),null);
  await run('dissolve_project',{projectId});
  assert.equal(store.getProject(projectId).status,'archived');
  assert.match(prompts.at(-1),/新项目名.*邀请失效.*保留.*文件/);
  assert.equal(prompts.length,5);
});

test('steward self-service and reuse avoid unnecessary hiring and groups', async t => {
  const f = fixture(t);
  assert.equal((await f.execute({ goal: '把这句话改短一点' }, { ...base })).status, 'private');
  assert.equal(f.dispatched.length, 0);
  const employee = f.store.applyTemplate('business-analyst', owner, { name: 'Clara', sandbox: 'read_only' });
  const before = f.store.getEmployee(employee.id);
  const result = await f.execute({ goal: team.goal, roles: [team.roles[0]] }, { ...base, confirmSetup: async card => {
    assert.match(card.question, /现有同事 Clara/);
    assert.match(card.question, /只读/);
    assert.doesNotMatch(card.question, /Iris|新聘/);
    return yes;
  } });
  assert.equal(result.roomId, 'private:local-owner:owner:' + employee.id);
  assert.deepEqual(f.store.getEmployee(employee.id), before);
  assert.equal(f.store.listProjects().length, 0);
  assert.equal(f.dispatched[0].employeeId, employee.id);
  assert.deepEqual(f.dispatched[0].message.audience, ['local-owner:owner', 'local:' + employee.id]);
});

test('U-222 · 管家按目录组队，复用在岗同事并保留每岗的首句示例', async t => {
  const f = fixture(t);
  const employeeTemplates = f.store.listTemplates();
  const recommended = () => popularColleagues({ employees:f.store.listEmployees(), employeeTemplates }).slice(0, 3);
  const keys = ['content-planner', 'data-analyst', 'project-lead'];
  assert.deepEqual(recommended().map(row => row.key), keys);
  const existing = f.store.applyTemplate('data-analyst', owner, {name:'已聘分析员'});
  assert.equal(recommended()[1].id, existing.id);
  const ctx = {...base, confirmSetup:async () => yes};
  const { templates } = await f.tools.execute('crewlink_get_setup_status', {}, ctx);
  assert.deepEqual(templates.map(row => row.key), employeeTemplates.map(row => row.key));
  const roles = templates.filter(row => row.key !== 'assistant').map(row => ({templateKey:row.key}));
  const result = await f.execute({projectName:'季度汇报', goal:'汇总材料', roles}, ctx);
  assert.equal(result.createdEmployees.length, 14);
  assert.deepEqual(result.reusedEmployees.map(row => row.id), [existing.id]);
  const { workspaceStore } = await f.restart();
  for (const [i, id] of result.employeeIds.entries()) {
    const person = workspaceStore.getEmployee(id);
    const template = workspaceStore.getTemplate(roles[i].templateKey);
    assert.equal(person.templateKey, template.key);
    assert.equal(person.persona, template.prompt);
    assert.equal(starterPrompts(person)[0], template.starterPrompt);
  }
});

test('a single confirmation commits roles and one kickoff, surviving restart', async t => {
  const f = fixture(t), cards = [];
  const ctx = { ...base, confirmSetup: async card => { cards.push(card); return yes; } };
  const result = await f.execute(team, ctx);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].allowCustom, false);
  for (const text of [team.goal, '新聘 Iris', '新聘 Lily', '协调员', '执行人', '项目文件夹自动', 'deep-reasoner，回答深度设为「深度」', 'fast-mini，回答深度设为「快速」']) {
    assert.ok(cards[0].question.includes(text), text);
  }
  assert.doesNotMatch(cards[0].question, /http|providerAccountId|workspaceDir|private:/);
  assert.equal(result.status, 'started');
  assert.equal(result.confirmed, true);
  assert.deepEqual(result.createdEmployees, result.employeeIds.map((id, i) => ({ id, name: team.roles[i].name })));
  assert.deepEqual(result.reusedEmployees, []);
  assert.equal(result.projectName, team.projectName);
  assert.equal(result.firstTaskSent, true);
  assert.equal(result.firstTaskRunStarted, true);
  assert.equal(result.summary, '已确认并建群「招聘周报」，首单已发出并启动运行。');
  await assert.rejects(f.execute(team, ctx), { code: 'project/already-exists' });
  await f.tools.execute('crewlink_update_project',{projectId:result.projectId,goal:'更新后目标'},ctx);
  assert.equal(f.store.getProject(result.projectId).goal,'更新后目标');
  assert.equal(f.dispatched.length, 1);
  const [lead, assistant] = result.employeeIds;
  const { workspaceStore: store } = await f.restart();
  const project = store.getProject(result.projectId);
  assert.deepEqual(project.members.filter(member => member.role === 'coordinator' && member.principalId.startsWith('local:')), [{ principalId: 'local:' + lead, role: 'coordinator' }]);
  assert.equal(store.listMessages(project.id).length, 1);
  assert.equal(store.listMessages(project.id)[0].text, team.goal);
  assert.equal(store.getEmployee(lead).modelId, 'deep-reasoner');
  assert.equal(store.getEmployee(assistant).modelId, 'fast-mini');
  assert.ok(!('skillIds' in store.getEmployee(lead)));
});

test('refusal does not lock subsequent confirmations, missing consent, external context, stale profile and revoked skills all fail closed', async t => {
  const f = fixture(t);
  const ctx = { ...base, confirmSetup: async () => ({ selectedIds: ['decline'] }) };
  assert.deepEqual(await f.execute(team, ctx), {
    confirmed:false, status:'denied', projectId:null, projectName:team.projectName, createdEmployees:[], reusedEmployees:[],
    firstTaskSent:false, firstTaskRunStarted:false, summary:'已拒绝组队，未建群或聘用员工，首单未发出。',
  });
  assert.equal((await f.tools.execute('crewlink_create_employee', { name: 'Iris' }, ctx)).status,'declined');
  await assert.rejects(f.execute(team, { ...base }), { code: 'auth/setup-denied' });
  assert.throws(() => f.execute(team, { ...base, external: true }), { code: 'auth/setup-denied' });
  assert.throws(() => f.execute({ ...team, roles: [{ employeeId: 'peer:someone' }] }, { ...base, projectId: 'partner' }), { code: 'auth/setup-denied' });
  await assert.rejects(f.execute(team, { ...base, confirmSetup: async () => {
    f.store.updateTemplate('office-assistant', { prompt: '改动后的人设' }, owner);
    return yes;
  } }), { code: 'setup/plan-changed' });
  await assert.rejects(f.execute(team, { ...base, confirmSetup: async () => {
    f.skills.save({ id: 'company-steward', enabled: false }, owner);
    return yes;
  } }), { code: 'auth/setup-denied' });
  assert.equal(f.store.listEmployees().length, 1);
  assert.equal(f.store.listProjects().length, 0);
  assert.equal(existsSync(f.store.defaultProjectsRoot), false);
  assert.equal(f.dispatched.length, 0);
});

test('a confirmed team retains one posted task and a precise receipt when the launch fails', async t => {
  const f = fixture(t);
  const person = f.store.applyTemplate('business-analyst', owner, { name: 'Clara' });
  const tools = createSetupTools({ workspaceStore: f.store, skillRegistry: f.skills,
    postProjectMessage: async () => { throw new Error('offline'); } });
  const result = await tools.execute('crewlink_plan_team', team, { ...base, confirmSetup: async () => yes });
  assert.equal(result.confirmed, true);
  assert.equal(result.status, 'created_not_started');
  assert.equal(result.firstTaskSent, true);
  assert.equal(result.firstTaskRunStarted, false);
  assert.deepEqual(result.reusedEmployees, [{ id: person.id, name: person.name }]);
  assert.deepEqual(result.createdEmployees, [{ id: result.employeeIds[1], name: 'Lily' }]);
  assert.match(result.summary, /已确认并建群.*首单已发出，员工尚未启动/);
  assert.equal(f.store.listMessages(result.projectId).length, 1);
});

test('an interrupted kickoff rolls back the employees, directory and project', async t => {
  const f = fixture(t);
  const before = f.skills.list(owner);
  f.store.appendMessage = () => { throw new Error('模拟写入失败'); };
  await assert.rejects(f.execute(team, { ...base, confirmSetup: async () => yes }), /模拟写入失败/);
  assert.equal(f.store.listEmployees().length, 1);
  assert.equal(f.store.listProjects().length, 0);
  assert.deepEqual(f.skills.list(owner), before);
  assert.deepEqual(existsSync(f.store.defaultProjectsRoot) ? readdirSync(f.store.defaultProjectsRoot) : [], []);
  assert.equal(f.dispatched.length, 0);
});

test('five office roles have distinct working instructions, with setup unavailable in any group', async t => {
  const f = fixture(t);
  const roles = [
    ['content-planner', '对照新旧文件列出改动'],
    ['business-analyst', '分母'],
    ['data-analyst', '分母'],
    ['contract-reviewer', '签收能否同时算验收'],
    ['product-designer', '脱敏样例'],
  ];
  for (const [key, action] of roles) {
    const tpl = f.store.getTemplate(key);
    assert.ok(tpl.prompt.includes(action), key);
    assert.ok(!('skillIds' in tpl));
    assert.equal(tpl.sandbox, key === 'contract-reviewer' ? 'read_only' : 'workspace_write');
  }
  assert.equal(f.tools.canUse({ ...base, projectId:'internal' }), false);
});

test('real agent tool flow loads the steward guide on demand, asks once and starts the coordinator', { timeout: 5000 }, async t => {
  const seen = [], cards = [], steps = [{ name: 'read_skill', arguments: { skillId: 'company-steward' } }, { name: 'crewlink_plan_team', arguments: team }];
  const f = fixture(t, (model, context) => {
    seen.push(structuredClone(context));
    const step = steps.shift(), stream = new AssistantMessageEventStream();
    const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: step ? [{ type: 'toolCall', id: 'call-' + seen.length, ...step }] : [{ type: 'text', text: '已收到周报要求。' }], stopReason: step ? 'toolUse' : 'stop' };
    queueMicrotask(() => stream.push({ type: 'done', reason: message.stopReason, message }));
    return stream;
  });
  const stop = f.runtime.engine.subscribe(owner, event => {
    if (event.type === 'interaction' && event.interaction.status === 'pending') {
      cards.push(event.interaction);
      f.runtime.interactions.respond({ interactionId: event.interaction.id, selectedIds: ['confirm'] }, owner);
    }
  });
  t.after(stop);
  const run = f.runtime.engine.startRun({ text: '请安排招聘周报小组，核对缺口并整理会议纪要。' }, owner);
  assert.equal((await run.completion).status, 'committed');
  const system = JSON.stringify(seen[0].messages.filter(row => row.role === 'system'));
  assert.match(system, /\[company-steward\]/);
  assert.doesNotMatch(system, /已有同名群先回原群|应报清单减去实报清单/);
  assert.match(JSON.stringify(seen[1].messages.filter(row => row.role === 'toolResult')), /已有同名群先回原群/);
  assert.equal(cards.length, 1);
  const [project] = f.store.listProjects();
  const receipts = f.runtime.audit.query({}, owner).filter(row => row.kind === 'tool');
  assert.deepEqual(receipts.map(row => row.action), ['crewlink_plan_team', 'read_skill']);
  assert.equal(receipts[0].projectId, project.id);
  assert.ok(receipts.every(row => /^[a-f0-9]{16}$/.test(row.callId) && row.status === 'succeeded'));
  assert.doesNotMatch(JSON.stringify(receipts), /Iris|Lily|招聘周报|已有同名群|call-/);
  assert.match(system, /\[crewlink-setup\]/);
  assert.doesNotMatch(system, /先查现状再定位问题|完全访问时直接建员/);
  const lead = project.members.find(row => row.role === 'coordinator' && row.principalId.startsWith('local:')).principalId;
  for (let n = 0; n < 100 && f.store.listMessages(project.id).length < 2; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(f.store.listMessages(project.id).map(row => row.authorPrincipalId), ['local:steward', lead]);
  assert.throws(() => f.runtime.interactions.respond({ interactionId: cards[0].id, selectedIds: ['confirm'] }, owner), { code: 'interaction/not-pending' });
});
test('two reviewers may use one template but cannot reuse one existing employee twice', async t=>{
  const f=fixture(t);
  const result=await f.execute({...team,roles:['Iris','Lily'].map(name=>({templateKey:'reviewer',name}))},
    {...base,confirmSetup:async card=>{
      assert.match(card.question,/新聘 Iris/);assert.match(card.question,/新聘 Lily/);return yes;
    }});
  assert.equal(new Set(result.employeeIds).size,2);
  assert.deepEqual(result.employeeIds.map(id=>f.store.getEmployee(id).name),['Iris','Lily']);
  await assert.rejects(f.execute({...team,projectName:'重复复核',roles:result.employeeIds.map(()=>({employeeId:result.employeeIds[0]}))},
    {...base,confirmSetup:async()=>yes}),{code:'setup/invalid-arguments'});
  assert.equal(f.dispatched.length,1);
});

test('setup status reports effective models and active projects with long-term goals but no credentials or private employee instructions', t => {
  const f = fixture(t);
  const { providerAccountId } = f.store.getDefaultModelConfig();
  f.store.saveProviderAccount({ id: 'second', vendor: 'magpie', label: '运营账户',
    discoveredModels: ['shared'], manualModels: ['shared', 'office-fast'] }, owner);
  f.store.saveProviderAccount({ id: 'offline', vendor: 'magpie', enabled: false, manualModels: ['disabled-model'] }, owner);
  const employee = f.store.createEmployee({ name: 'Clara', role: '复核', persona: 'PRIVATE_PERSONA',
    sandbox: 'read_only', skillIds: ['stale-id'] }, owner);
  f.skills.save({ id: 'local-report', content: '---\nname: 周报\ndescription: 核对每周数据\n---\nPRIVATE_BODY' }, owner);
  f.skills.save({ id: 'hidden', content: '---\nname: 测试\ndescription: token=PRIVATE_TOKEN\n---\nPRIVATE_BODY' }, owner);
  f.skills.save({ id: 'tech-validate', enabled: false }, owner);
  f.store.createProject({ name: '在办', goal: 'PRIVATE_GOAL' }, owner);
  f.store.createProject({ name: '已归档', status: 'archived' }, owner);
  const status = f.tools.execute('crewlink_get_setup_status', {}, { ...base });
  assert.deepEqual(status.providers.find(row => row.id === 'second').models, ['shared', 'office-fast']);
  assert.equal(status.providers.some(row => row.id === 'offline'), false);
  assert.equal('skills' in status,false);
  assert.deepEqual(status.projects.map(row => row.name), ['在办']);
  const person = status.employees.find(row => row.id === employee.id);
  assert.equal(person.sandbox, 'read_only');
  assert.deepEqual(person.model, { providerAccountId, modelId: 'fast-mini' });
  assert.equal('skillIds' in person,false);
  assert.equal(status.projects[0].goal, 'PRIVATE_GOAL');
  assert.ok(status.projects[0].workspaceDir);
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_(?:TOKEN|PERSONA|BODY)|disabled-model|baseUrl|apiKey|secretName|sourcePath|stale-id/);
  f.store.removeProviderAccount(providerAccountId, owner);
  assert.equal(f.tools.execute('crewlink_get_setup_status', {}, { ...base }).employees[0].model, null);
});

test('one card applies and persists each new hire’s model and permissions', async t => {
  const f = fixture(t), cards = [];
  const account = f.store.saveProviderAccount({ vendor: 'magpie', label: '业务专用', manualModels: ['office-small'] }, owner);
  const model = { providerAccountId: account.id, modelId: 'office-small' };
  const roles = [
    { ...team.roles[0], model, sandbox: 'read_only' },
    { ...team.roles[1], sandbox: 'workspace_write', reviewer: 'auto_review' },
  ];
  const result = await f.execute({ ...team, roles }, { ...base, confirmSetup: async card => {
    cards.push(card);
    assert.equal(f.store.listEmployees().length, 1);
    return yes;
  } });
  assert.equal(cards.length, 1);
  assert.match(cards[0].question, /新聘 Iris.*\n通过「业务专用」使用 office-small.*只读.*\n新聘 Lily.*\n.*使用 fast-mini.*智能把关/);
  assert.doesNotMatch(cards[0].question, /数据核对与报告复算|http|providerAccountId/);
  const { workspaceStore: store } = await f.restart();
  const [lead, other] = result.employeeIds.map(id => store.getEmployee(id));
  assert.equal(lead.sandbox, 'read_only');
  assert.equal(lead.providerAccountId, account.id);
  assert.equal(lead.modelId, 'office-small');
  assert.equal(other.reviewer, 'auto_review');
  assert.equal(other.modelId, 'fast-mini');
  assert.equal(store.getTemplate('business-analyst').sandbox, 'workspace_write');
  assert.equal(store.getTemplate('business-analyst').recommendedModel.modelId, 'deep-reasoner');
});

test('unsafe or unavailable hire choices fail before confirmation', async t => {
  const f = fixture(t);
  const { providerAccountId } = f.store.getDefaultModelConfig();
  const model = { providerAccountId, modelId: 'fast-mini' };
  f.store.saveProviderAccount({ id: 'disabled', vendor: 'magpie', enabled: false, manualModels: ['fast-mini'] }, owner);
  const request = patch => ({ goal: team.goal, roles: [{ ...team.roles[0], ...patch }] });
  const ctx = { ...base, confirmSetup: async () => assert.fail('unexpected card') };
  for (const patch of [{ sandbox: 'invalid' }, { model: { ...model, apiKey: 'invalid' } }, { model: { modelId: 'fast-mini' } }]) {
    assert.throws(() => f.execute(request(patch), { ...ctx }), { code: 'setup/invalid-arguments' });
  }
  for (const patch of [{ model: { ...model, modelId: 'imagined' } }, { model: { ...model, providerAccountId: 'disabled' } }]) {
    await assert.rejects(f.execute(request(patch), { ...ctx }), { code: 'setup/invalid-arguments' });
  }
  for (const patch of [{skillIds:[]},{skills:['tech-validate']}]) {
    assert.throws(() => f.execute(request(patch), { ...ctx }), { code: 'setup/invalid-arguments' });
  }
  assert.equal(f.store.listEmployees().length, 1);
  assert.equal(f.dispatched.length, 0);
});

test('failure applying a confirmed hire configuration rolls back the entire team and kickoff', async t => {
  const f = fixture(t), before = f.skills.list(owner);
  const update = f.store.updateEmployee.bind(f.store);
  f.store.updateEmployee = (id, patch, actor) => {
    if (patch.reviewer === 'auto_review') throw new Error('模拟配置写入失败');
    return update(id, patch, actor);
  };
  await assert.rejects(f.execute({ ...team, roles: [team.roles[0], { ...team.roles[1], sandbox: 'workspace_write', reviewer: 'auto_review' }] },
    { ...base, confirmSetup: async () => yes }), /模拟配置写入失败/);
  assert.equal(f.store.listEmployees().length, 1);
  assert.equal(f.store.listProjects().length, 0);
  assert.deepEqual(f.skills.list(owner), before);
  assert.deepEqual(existsSync(f.store.defaultProjectsRoot) ? readdirSync(f.store.defaultProjectsRoot) : [], []);
  assert.equal(f.dispatched.length, 0);
});

test('startup keeps a customized steward’s global skill catalog and persona', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-steward-upgrade-'));
  const open = () => createCrewLinkRuntime({ dataDir, localSkillDirs: [], secretService: { get: () => undefined, has: () => false } });
  let runtime = open();
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  runtime.initialize(owner);
  runtime.workspaceStore.updateEmployee('steward', { persona: '自定义管家人设', sandbox: 'read_only' }, owner);
  const registry = runtime.skillRegistry;
  registry.save({ id: 'owner-guide', content: '---\nname: 自用流程\ndescription: 沿用我的流程\n---\n自定义正文' }, owner);
  const before = registry.catalog().map(row => row.id);
  await runtime.close();
  runtime = open();
  runtime.initialize(owner);
  const steward = runtime.workspaceStore.getEmployee('steward');
  assert.equal(steward.persona, '自定义管家人设');
  assert.equal(steward.sandbox, 'read_only');
  assert.deepEqual(runtime.skillRegistry.catalog().map(row => row.id).sort(), before.sort());
});

test('内置岗位与可导入示例保留工作判断和验证，团队项目保留群聊约定', () => {
  for (const {instructions} of BUILTIN_TEMPLATES.filter(row => row.kind === 'agent')) {
    assert.match(instructions, /用户指定.*优先/);
    assert.match(instructions, /同一问题查因换法，核实结果再继续/);
    if (instructions.includes('【个人事务与隐私】')) {
      assert.match(instructions, /私人事务不进入团队流程/);
    } else {
      assert.match(instructions, /结果回到原派出人[\s\S]+由约定交付人按项目设置交一次最终版/);
      assert.doesNotMatch(instructions, /不重复别人的交付|不例行催问/);
    }
    assert.doesNotMatch(instructions, /普通答复默认不超过|方案确认默认不超过/);
  }
  const prompts = [];
  const catalog = new URL('../catalog/', import.meta.url);
  for (const file of readdirSync(catalog).filter(name => name.endsWith('.crewlink-pack'))) {
    const pack = parsePack(readFileSync(new URL(file, catalog), 'utf8'));
    prompts.push(...pack.templates.map(item => item.prompt));
  }
  for (const prompt of prompts) {
    assert.match(prompt, /【岗位】.+【职责】.+【工作方式】.+【表达与沟通】.+【群聊协作】/s);
    assert.match(prompt, /用户指定.*优先/);
    assert.match(prompt, /直接做/);
    assert.match(prompt, /最多尝试三次/);
    assert.match(prompt, /少做一步/);
    assert.match(prompt, /写入.*真实.*验证/);
    assert.match(prompt, /先给结论.*按任务需要简洁清晰/);
    assert.doesNotMatch(prompt, /普通答复默认不超过|方案确认默认不超过/);
    assert.match(prompt, /不复述/);
  }
});

test('owner confirmation gates custom hires, updates, existing directories and team setup', async t => {
  const f = fixture(t), { store } = f;
  const localDir = mkdtempSync(join(tmpdir(), 'crewlink-bound-'));
  t.after(() => rmSync(localDir, { recursive: true, force: true }));
  const run = (tool, args, confirmSetup = async () => yes) => f.tools.execute('crewlink_' + tool, args, { ...base, confirmSetup });
  const provider = store.saveProviderAccount({ vendor:'magpie', manualModels:['gpt-5','office-small'] }, owner);
  const model = { providerAccountId:provider.id, modelId:'gpt-5' };
  const custom = { name:'Ray', roleTitle:'主笔', instructions:'核对数据。'.repeat(500), sandbox:'danger_full_access', reasoningEffort:'max', model };
  const decline = async card => {
    assert.match(card.question, /完全访问/);
    assert.doesNotMatch(card.question, /权限 ·|模型 ·|思考 ·|auto\//);
    assert.equal(card.recommended, 'confirm');
    return { selectedIds:['decline'] };
  };
  assert.equal((await run('create_employee', custom, decline)).status, 'declined');
  assert.equal(store.listEmployees().length, 1);
  const { id } = await run('create_employee', custom);
  const employee = store.getEmployee(id);
  assert.equal(employee.role, '主笔');
  assert.equal(employee.persona, custom.instructions);
  assert.equal(employee.reasoningEffort, 'xhigh');
  assert.equal(employee.sandbox, 'danger_full_access');
  await run('update_employee', { employeeId:id, name:'Bo', model:{...model,modelId:'office-small'}, persona:'新职责',
    role:'复核', sandbox:'read_only', reasoningEffort:'max' });
  const updated = store.getEmployee(id);
  assert.deepEqual([updated.name, updated.role, updated.persona, updated.reasoningEffort, updated.sandbox], ['Bo','复核','新职责','high','read_only']);
  await run('update_employee', { employeeId:id, sandbox:'danger_full_access' }, decline);
  assert.equal(store.getEmployee(id).sandbox, 'read_only');
  const { id:projectId } = await run('create_project', { name:'日报', workspaceDir:localDir });
  assert.equal(store.getProject(projectId).localDir, store.existingProjectDirectory(localDir));
  const other = mkdtempSync(join(localDir, '资料'));
  const patch = { projectId, name:'周报', localDir:other, sandboxLimit:'workspace_write' };
  await run('update_project', patch, async card => { assert.ok(card.question.includes('资料')); return { selectedIds:['decline'] }; });
  assert.equal(store.getProject(projectId).name, '日报');
  await run('update_project', patch);
  const project = store.getProject(projectId);
  assert.deepEqual([project.name,project.localDir,project.sandboxLimit], ['周报',store.existingProjectDirectory(other),'workspace_write']);
  assert.throws(() => run('create_project', { name:'缺失', localDir:join(other,'missing') }), { code:'file/project-unavailable' });
  const proposal = { projectName:'新组', localDir, goal:'交付', roles:[{ ...custom, name:'May', templateKey:'business-analyst' }] };
  await run('propose_team_setup', proposal, decline);
  assert.equal(store.listEmployees().length, 2);
  const result = await run('propose_team_setup', proposal);
  const lead = store.getEmployee(result.employeeIds[0]);
  assert.deepEqual([lead.role,lead.persona,lead.reasoningEffort,lead.sandbox], ['主笔',custom.instructions,'xhigh','danger_full_access']);
  assert.equal(store.getProject(result.projectId).localDir,store.existingProjectDirectory(localDir));
});

test('完全访问的管家按发起人权限直接配置员工、改绑项目和派单，外部项目仍隔离', async t => {
  const f = fixture(t);
  const ctx = { ...base, confirmSetup: () => assert.fail('本机操作不应弹卡') };
  const run = (name, args) => f.tools.execute('crewlink_' + name, args, ctx);
  f.store.updateEmployee('steward', { sandbox: 'danger_full_access' }, owner);
  const worker = await run('create_employee', { name:'Ada', sandbox:'workspace_write' });
  await run('update_employee', { employeeId:worker.id, roleTitle:'财务', instructions:'核对付款', sandbox:'read_only' });
  assert.equal(f.store.getEmployee(worker.id).persona, '核对付款');
  const project = await run('create_project', { name:'财务' });
  const dir = mkdtempSync(join(tmpdir(), 'crewlink-rebind-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  await run('update_project', { projectId:project.id, name:'日报', workspaceDir:dir });
  assert.equal(f.store.getProject(project.id).localDir, f.store.existingProjectDirectory(dir));
  await run('add_project_member', { projectId:project.id, employeeId:worker.id, role:'coordinator' });
  const receipt = await run('propose_team_setup', team);
  assert.equal(receipt.automatic, true);
  assert.doesNotMatch(receipt.summary, /已确认/);
  assert.equal(f.dispatched.length, 1);
  await f.store.setMember(project.id, 'human:external', 'member', owner);
  assert.throws(() => run('update_project', { projectId:project.id, name:'不可修改' }), { code:'auth/setup-denied' });
  assert.equal(f.store.getProject(project.id).name, '日报');
});

test('a long first task arrives intact and empty input cannot create a project',async t=>{
  const f=fixture(t), goal='核'.repeat(64001)+'终';
  const ctx={...base,confirmSetup:async()=>yes};
  assert.throws(()=>f.execute({...team,goal:' '},ctx),{code:'setup/invalid-arguments'});
  assert.equal(f.store.listProjects().length,0);
  const result=await f.execute({...team,goal},ctx);
  assert.equal(f.dispatched[0].message.text,goal);
  assert.equal(f.store.getProject(result.projectId).goal,'');
});

test('首单与长期资料独立保存，项目设置可清空，持续授权须逐项确认撤销', async t => {
  const f = fixture(t);
  const cards = [];
  const ctx = () => ({...base, confirmSetup:async card => {cards.push(card); return yes;}});
  const tools = createSetupTools(f.runtime);
  const call = (name,args = {}) => tools.execute('crewlink_' + name,args,ctx());
  const result = await f.execute({...team,projectGoal:'全年招聘计划',projectDescription:'每周更新看板',
    coordinationMode:'off',sandboxLimit:'workspace_write',allowAutoReview:false,allowExternalDownload:true},ctx());
  const projectId = result.projectId;
  assert.match(cards[0].question,/管家不加入项目群.*全年招聘计划.*每周更新看板.*关闭自动汇总.*项目内禁用智能把关/s);
  const [kickoff] = f.store.listMessages(projectId);
  assert.equal(kickoff.authorPrincipalId,'local:steward');
  assert.equal(kickoff.text,team.goal);
  assert.ok(!kickoff.audience.includes('local:steward'));
  assert.equal(result.firstTaskRunStarted,true);
  const detail = () => call('get_project_detail',{projectId});
  assert.equal(detail().goal,'全年招聘计划');
  assert.equal(detail().description,'每周更新看板');
  assert.equal(detail().defaultCoordinationMode,'direct');
  assert.equal(detail().coordinationMode,'off');
  assert.ok(!('defaultMaxHops' in detail()));
  assert.equal(detail().allowAutoReview,false);
  assert.equal(detail().allowExternalDownload,true);
  assert.equal(detail().workspaceDir,f.store.getProject(projectId).localDir);
  assert.deepEqual(call('get_setup_status').projects[0],detail());
  await call('update_project',{projectId,goal:'',description:'' ,coordinationMode:'direct',allowAutoReview:true,allowExternalDownload:false});
  assert.match(cards.at(-1).question,/长期目标：清空.*项目背景：清空/s);
  assert.equal(detail().goal,'');
  assert.equal(detail().description,'');
  assert.ok(!('maxHops' in detail()));
  assert.equal(detail().allowExternalDownload,false);
  assert.equal(detail().allowAutoReview,true);
  assert.throws(() => call('update_project',{projectId,coordinationMode:'invalid'}),{code:'setup/invalid-arguments'});
  const gateway = f.runtime.approvalGateway;
  for (const decision of ['approve_once','approve_project']) {
    const request = gateway.requestApproval({projectId,employeeId:result.employeeIds[0],operation:'file_delivery',resource:'测试文件'},owner);
    await gateway.decideApproval(request.id,owner,decision);
  }
  const [grant] = detail().activeGrants;
  assert.equal(detail().activeGrants.length,1);
  assert.equal(grant.actionKind,'file_delivery');
  f.store.updateEmployee('steward',{sandbox:'danger_full_access'},owner);
  await call('revoke_project_grant',{projectId,grantId:grant.id});
  assert.equal(cards.at(-1).recommended,'decline');
  assert.deepEqual(detail().activeGrants,[]);
  assert.equal(gateway.listActiveGrants({projectId})[0].scope,'approve_once');
  const created = await call('create_project',{name:'显式加入',includeSteward:true,sandboxLimit:'read_only',allowAutoReview:false});
  assert.equal(f.store.getProject(created.id).members[1].principalId,'local:steward');
  await f.store.setMember(projectId,'human:'+'f'.repeat(64),'member',owner);
  assert.throws(detail,{code:'auth/setup-denied'});
  assert.equal('goal' in call('get_setup_status').projects.find(p => p.id === projectId),false);
});

test('管家完整读取公司和员工资料，回执核对真实变更和技能引用，解绑后保留设置',async t => {
  const f = fixture(t);
  const execute = (name,args = {},extra = {}) => f.tools.execute('crewlink_' + name,args,{...base,confirmSetup:() => yes,...extra});
  await execute('update_company',{name:'设计中心',description:'负责新产品'});
  assert.deepEqual(execute('get_company_detail'),{name:'设计中心',description:'负责新产品'});
  assert.equal(execute('get_setup_status').company.description,'负责新产品');
  await execute('update_company',{description:''});
  assert.equal(execute('get_company_detail').description,'');
  const {id:employeeId} = await execute('create_employee',{name:'甲',templateKey:'business-analyst',reviewer:'auto_review'});
  f.store.updateEmployee(employeeId,{tools:[]},owner);
  const detail = () => execute('get_employee_detail',{employeeId});
  const before = detail();
  assert.equal(before.reviewer,'auto_review');
  assert.equal(before.templateKey,'business-analyst');
  assert.ok(before.tools.includes('read_project_file'));
  assert.equal('skills' in before,false);
  assert.equal(before.effectiveModel.modelId,'deep-reasoner');
  f.skills.save({id:'tech-charts',enabled:false},owner);
  const persona = '技能：`tech-validate`、`tech-charts`、`missing-guide`。\n代码 `foo_bar` 和 `npm-install` 无须检查。';
  const updated = await execute('update_employee',{employeeId,role:'复核',instructions:persona,reviewer:'user',unbindTemplate:true});
  assert.equal(detail().persona,persona);
  assert.equal(detail().templateDetached,true);
  assert.equal(detail().templateKey,null);
  assert.equal(detail().reviewer,'user');
  assert.deepEqual(updated.personaLength,{before:before.persona.length,after:persona.length});
  assert.deepEqual(updated.roleLength,{before:before.role.length,after:2});
  assert.ok(updated.changedFields.includes('templateDetached'));
  assert.deepEqual(updated.skillWarnings,detail().skillWarnings);
  assert.deepEqual(updated.skillWarnings.map(w => [w.skillId,w.reason]),[['tech-charts','disabled'],['missing-guide','missing']]);
  const other = f.store.applyTemplate('office-assistant',owner);
  const batch = await execute('batch_update_employees',{employeeIds:[employeeId,other.id],patch:{reviewer:'auto_review',unbindTemplate:true,instructions:'技能：`missing-guide`'}});
  assert.equal(batch.count,2);
  assert.ok(batch.changes.every(row => row.changedFields.includes('persona') && row.skillWarnings[0].reason === 'missing'));
  assert.equal(detail().reviewer,'auto_review');
  assert.equal(f.store.getEmployee(other.id).templateDetached,true);
  f.store.undoEmployeeBatch(f.store.employeeBatchUndo.undoId,owner);
  assert.equal(f.store.getEmployee(other.id).templateKey,'office-assistant');
  assert.equal(detail().persona,persona);
  f.store.updateEmployee('steward',{sandbox:'read_only'},owner);
  assert.equal(detail().role,'复核');
  assert.throws(() => execute('update_company',{name:'无权'}),{code:'auth/setup-denied'});
  for (const extra of [{external:true},{projectId:'foreign'},{roomId:'private:local-owner:other:steward'}])
    assert.throws(() => execute('get_employee_detail',{employeeId},extra),{code:'auth/setup-denied'});
  assert.doesNotMatch(JSON.stringify(detail()),/apiKey|baseUrl|secretName/);
});

test('组队七岗只需一张确认卡，等候时锁定写操作，结束后可继续配置', async t=>{
  const f=fixture(t), decision=Promise.withResolvers();
  const ctx={...base,confirmSetup:()=>decision.promise};
  const run=f.execute({...team,roles:Array.from({length:7},(_,i)=>({templateKey:'office-assistant',name:'成员'+i}))},ctx);
  assert.throws(()=>f.tools.execute('crewlink_create_employee',{name:'新人'},ctx),{code:'auth/setup-denied'});
  decision.resolve(yes);
  const result=await run;
  assert.equal(result.createdEmployees.length,7);
  assert.equal(f.dispatched.length,1);
  assert.equal(f.store.listMessages(result.projectId).length,1);
});

test('U-179 · 管家读写限授权私聊和当前版本，拒绝、撤权或只读时不改全员规则', async t => {
  const {runtime, store} = fixture(t);
  const tools = createSetupTools(runtime);
  const read = context => tools.execute('crewlink_get_communication', {}, context);
  const edit = (args, context) => tools.execute('crewlink_update_communication',args,context);
  const current = read({...base});
  const args = {expectedRevision:current.revision, text:'编辑后口径。'};
  for (const patch of [{employeeId:'other'}, {projectId:'project'}, {foreignSource:true}, {external:true}]) {
    assert.throws(() => read({...base,...patch}), {code:'auth/setup-denied'});
    assert.throws(() => edit(args,{...base,...patch}), {code:'auth/setup-denied'});
  }
  const declined = await edit(args,{...base,confirmSetup:async()=>({selectedIds:['decline']})});
  assert.equal(declined.status,'declined');
  assert.deepEqual(read({...base}),current);
  await assert.rejects(edit(args,{...base, confirmSetup:async()=>{
    runtime.knowledge.updateCommunication({expectedRevision:current.revision,enabled:false},owner);
    return yes;
  }}), {code:'knowledge/changed'});
  assert.equal(read({...base}).enabled,false);
  const restored = await edit({expectedRevision:current.revision+1,reset:true},{...base, confirmSetup:async()=>yes});
  assert.equal(restored.enabled,true);
  assert.equal(restored.text,current.text);
  store.updateEmployee('steward',{sandbox:'read_only'},owner);
  assert.throws(()=>edit({...args,expectedRevision:restored.revision},{...base}), {code:'auth/setup-denied'});
  assert.deepEqual(read({...base}),restored);
});

test('U-205 · 管家管理仅限授权私聊中的自动记事，开关持久化，删除与升格复核版本', async t => {
  const {runtime, store, restart} = fixture(t);
  const tools = createSetupTools(runtime);
  const read = (args={}, extra={}) => tools.execute('crewlink_get_auto_memory', args, {...base, ...extra});
  const write = (args,extra={}) => tools.execute('crewlink_update_auto_memory', args, {...base,confirmSetup:async()=>yes,...extra});
  const toggle = {action:'configure',enabled:false};
  const {knowledge} = runtime;
  const manual = knowledge.save({scope:'personal',title:'手写偏好',text:'邮件使用简体中文。'},owner);
  const [entry] = knowledge.mergeAuto({roomId:base.roomId,roomName:'默认管家',entries:[
    {scope:'personal',title:'例会简报',text:'例会简报优先列出应收账款。'}]},owner);
  const ref = row => ({entryId:row.id, expectedRevision:row.revision});
  assert.equal(read().enabled,true);
  assert.deepEqual(read({query:'应收'}).entries,[entry]);
  for (const extra of [{external:true},{foreignSource:true},{projectId:'other'},{employeeId:'other'},{roomId:'private:local-owner:other:steward'}]) {
    assert.throws(()=>read({},extra),{code:'auth/setup-denied'});
    assert.throws(()=>write(toggle,extra),{code:'auth/setup-denied'});
  }
  for (const row of [manual,knowledge.communication(owner)]) {
    assert.throws(()=>write({action:'delete',...ref(row)}),{code:'knowledge/entry-unavailable'});
  }
  assert.throws(()=>write({...toggle,...ref(entry)}),{code:'setup/invalid-arguments'});
  assert.throws(()=>write({action:'edit',...ref(entry),text:'不完整'}),{code:'setup/invalid-arguments'});
  const edit = {action:'edit',...ref(entry),title:'周会简报',text:'周会简报需列出回款金额。'};
  assert.throws(()=>write({...edit,text:'DB_PASS=fixture-value'},{confirmSetup:()=>assert.fail('凭据不能进入确认卡')}),
    {code:'knowledge/invalid-entry'});
  await assert.rejects(write(edit,{confirmSetup:async()=>{
    knowledge.save({...ref(entry),title:entry.title,text:'本人刚刚修改。'},owner);
    return yes;
  }}),{code:'knowledge/changed'});
  const changed = await write({...edit,...ref(read().entries[0])});
  assert.equal(changed.source,'auto');
  assert.equal(read().entries[0].text,edit.text);
  const promoted = await write({action:'promote',...ref(changed)});
  assert.equal(promoted.source,'manual');
  assert.deepEqual(read().entries,[]);
  assert.throws(()=>write({action:'delete',...ref(promoted)}),{code:'knowledge/entry-unavailable'});
  const [other] = knowledge.mergeAuto({roomId:base.roomId,roomName:'默认管家',entries:[
    {scope:'company',title:'财务对账',text:'财务每月最后一个周五对账。'}]},owner);
  store.updateEmployee('steward',{sandbox:'danger_full_access'},owner);
  const remove = {action:'delete',...ref(other)};
  assert.equal((await write(remove,{confirmSetup:async card=>{
    assert.match(card.question,/财务对账/);
    return {selectedIds:['decline']};
  }})).status,'declined');
  assert.equal(read().entries.length,1);
  assert.equal((await write(remove)).forgotten,true);
  assert.equal(read().entries.length,0);
  store.updateEmployee('steward',{sandbox:'read_only'},owner);
  assert.throws(()=>write(toggle),{code:'auth/setup-denied'});
  assert.equal(read().enabled,true);
  store.updateEmployee('steward',{sandbox:'workspace_write'},owner);
  await write(toggle);
  assert.equal(knowledge.library(owner).autoMemory.enabled,false);
  const reopened = await restart();
  assert.equal(reopened.knowledge.autoMemory(owner).enabled,false);
  assert.equal(reopened.knowledge.library(owner).entries.find(row=>row.id===promoted.id).source,'manual');
});

test('U-205 · 项目改为外部后，管家无法查询或升格原项目自动记事', async t => {
  const {runtime,store} = fixture(t);
  const project = store.createProject({name:'合同审查',includeSteward:true},owner);
  const [entry] = runtime.knowledge.mergeAuto({roomId:project.id,projectId:project.id,
    entries:[{scope:'project',title:'合同核对',text:'每年由法务部门复核。'}]},owner);
  const tools = createSetupTools(runtime);
  const entries = () => tools.execute('crewlink_get_auto_memory',{},base).entries;
  assert.deepEqual(entries(),[entry]);
  const get = store.getProject.bind(store);
  t.mock.method(store,'getProject',id => id === project.id ? {...get(id),external:true} : get(id));
  assert.deepEqual(entries(),[]);
  assert.throws(()=>tools.execute('crewlink_update_auto_memory',
    {action:'promote',entryId:entry.id,expectedRevision:entry.revision},{...base,confirmSetup:()=>yes}),
    {code:'knowledge/entry-unavailable'});
});
