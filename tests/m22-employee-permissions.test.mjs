import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { PERMISSION_PRESETS as presets } from '../packages/shared/employee-permissions.js';
import { portable } from '../packages/runtime/profile-snapshot.mjs';
import { DocWorkerHost } from '../electron/doc-worker-host.mjs';
import { prepareOfficeDeliverable } from '../packages/runtime/delivery-office.mjs';
import { WorkspaceStore } from '../packages/runtime/workspace-store.mjs';
import { ApprovalGateway } from '../packages/runtime/approval-gateway.mjs';
import { FileCommitGateway, sha256 } from '../packages/runtime/file-commit-gateway.mjs';
import { normalizeExternalGrant, patchExternalGrant } from '../packages/runtime/permission-policy.mjs';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';

const owner = { kind: 'local-owner', callerId: 'owner' };
const request = { projectId: 'p', employeeId: 'steward', actor: owner, runId: 'run', callId: 'call', ownerTask: '新建一份会议纪要', relPath: '会议纪要.md', text: '讨论记录' };

function fixture(t, docWorkerHost) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-permission-')));
  const filename = join(dir, 'workspace.sqlite'), records = [];
  const store = new WorkspaceStore(filename);
  store.initialize(owner);
  const project = store.createProject({ id: 'p', includeSteward:true, name:'内部项目' }, owner);
  const shared = { workspaceStore: store, serializer: store.serializer, audit: { record: row => records.push(row) } };
  const approvals = new ApprovalGateway(':memory:', shared);
  const files = new FileCommitGateway({ ...shared, approvalGateway: approvals, docWorkerHost });
  t.after(() => { files.close(); approvals.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, filename, store, project, approvals, files, records };
}
async function pending(operation) {
  let card;
  await assert.rejects(operation, error => {
    assert.equal(error.code, 'approval/required');
    card = error.approval;
    return true;
  });
  return card;
}

function scriptedStream(steps, seen = []) {
  return (model, context) => {
    seen.push(structuredClone(context));
    const stream = new AssistantMessageEventStream(), step = steps.shift() ?? { text: '完成' };
    const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(), stopReason: step.tool ? 'toolUse' : 'stop' };
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: message });
      message.content.push({ type: 'thinking', thinking: '核对权限' });
      stream.push({ type: 'thinking_start', contentIndex: 0, partial: message });
      stream.push({ type: 'thinking_delta', contentIndex: 0, delta: '核对权限', partial: message });
      stream.push({ type: 'thinking_end', contentIndex: 0, content: '核对权限', partial: message });
      message.content.push({ type: 'text', text: step.text ?? (step.tool ? '正在处理' : '完成') });
      stream.push({ type: 'text_start', contentIndex: 1, partial: message });
      stream.push({ type: 'text_delta', contentIndex: 1, delta: message.content[1].text, partial: message });
      stream.push({ type: 'text_end', contentIndex: 1, content: message.content[1].text, partial: message });
      if (step.tool) {
        const toolCall = { type: 'toolCall', id: `call-${seen.length}`, name: step.tool, arguments: step.args ?? {} };
        message.content.push(toolCall);
        stream.push({ type: 'toolcall_start', contentIndex: 2, partial: message });
        stream.push({ type: 'toolcall_end', contentIndex: 2, toolCall, partial: message });
      }
      stream.push({ type: 'done', reason: message.stopReason, message });
    });
    return stream;
  };
}

function reviewStream(text) {
  const chunk = { id: 'review', choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('legacy SQLite and portable policies migrate on read without changing existing rows or new defaults', async t => {
  const { filename, store, files, project, approvals } = fixture(t);
  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  const removedReadField = ['confirm', 'Reads'].join('');
  const legacyEmployee = db.prepare(`UPDATE employees SET data=json_set(json_remove(data,'$.sandbox','$.approval','$.reviewer'),'$.permissionLevel',?,'$.${removedReadField}',json('true')) WHERE id='steward'`);
  const legacyProject = db.prepare(`UPDATE projects SET data=json_set(json_remove(data,'$.sandboxLimit','$.allowAutoReview'),'$.permissionMode',?,'$.${removedReadField}',json('true')) WHERE id='p'`);
  const rows = () => ({
    createdAt: 1, company: [store.getCompany()], user: [], templates: [], messages: [], knowledge: [], work: [],
    compression: [], skills: [], events: [], usage: [], apps: [], layouts: [], entries: [],
    employees: [JSON.parse(db.prepare("SELECT data FROM employees WHERE id='steward'").get().data)],
    projects: [JSON.parse(db.prepare("SELECT data FROM projects WHERE id='p'").get().data)],
  });
  for (const [level, expected, mode, sandboxLimit, allowAutoReview] of [
    ['read_only', presets.read_only, 'read_only', 'read_only', false],
    ['ask', presets.workspace_write, 'ask', 'read_only', false],
    ['smart_review', presets.auto_review, 'smart_review', 'workspace_write', true],
    ['full_access', presets.danger_full_access, 'inherit', 'inherit', true],
  ]) {
    legacyEmployee.run(level);
    legacyProject.run(mode);
    const original = rows();
    store.initialize(owner);
    assert.deepEqual(rows(),original);
    assert.equal(JSON.parse(db.prepare("SELECT data FROM employees WHERE id='steward'").get().data)[removedReadField], true);
    assert.equal(JSON.parse(db.prepare("SELECT data FROM projects WHERE id='p'").get().data)[removedReadField], true);
    assert.deepEqual(store.effectiveEmployeePolicy('steward'), expected);
    const backup = portable(original, owner);
    for (const profile of [store.getEmployee('steward'), backup.employees[0]]) {
      assert.equal(profile.sandbox, expected.sandbox);
      assert.equal(profile.approval, expected.approval);
      assert.equal(profile.reviewer, expected.reviewer);
      assert.equal('permissionLevel' in profile || removedReadField in profile, false);
    }
    for (const group of [store.getProject('p'), backup.projects[0]]) {
      assert.equal(group.sandboxLimit, sandboxLimit);
      assert.equal(group.allowAutoReview, allowAutoReview);
      assert.equal('permissionMode' in group || removedReadField in group, false);
    }
  }
  writeFileSync(join(project.localDir, '原件.txt'), '原件');
  legacyEmployee.run('read_only');
  legacyProject.run('strict_audit');
  assert.equal((await files.readProjectFile({ ...request, relPath: '原件.txt' })).text, '原件');
  assert.deepEqual(approvals.listPendingApprovals(), []);
  const created = store.createEmployee({ name: '新员工' }, owner);
  assert.deepEqual(store.effectiveEmployeePolicy(created.id), presets.workspace_write);
});

test('legacy collaboration roles share one preset while restricted observer grants retain their file ceiling', async t => {
  const cases = [
    [{ accessLevel: 'read_only', fileGrant: 'chat_only', allowExternalDownload: true }, { accessLevel: 'view_only', fileGrant: 'chat_only', allowExternalDownload: true }],
    [{ accessLevel: 'read_only', fileGrant: 'chat' }, { accessLevel: 'view_only', fileGrant: 'chat_only', allowExternalDownload: false }],
    [{ accessLevel: 'read_only', fileGrant: 'read_only' }, { accessLevel: 'read_only', fileGrant: 'read_only', allowExternalDownload: false }],
    [{ accessLevel: 'read_only' }, { accessLevel: 'read_only', fileGrant: 'read_only', allowExternalDownload: false }],
    [{ accessLevel: 'read', fileGrant: 'read' }, { accessLevel: 'view_only', fileGrant: 'read_only', allowExternalDownload: false }],
    [{ accessLevel: 'chat', fileGrant: 'chat' }, { accessLevel: 'coordinate', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ accessLevel: 'collaborate', fileGrant: 'collaborate' }, { accessLevel: 'same_as_owner', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ accessLevel: 'read_and_deliver', fileGrant: 'read_and_deliver' }, { accessLevel: 'same_as_owner', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ accessLevel: 'view_only', fileGrant: 'read_only' }, { accessLevel: 'view_only', fileGrant: 'read_only', allowExternalDownload: false }],
    [{ accessLevel: 'view_only', fileGrant: 'chat_only' }, { accessLevel: 'view_only', fileGrant: 'chat_only', allowExternalDownload: false }],
    [{ accessLevel: 'view_only', fileGrant: 'read_and_deliver' }, { accessLevel: 'view_only', fileGrant: 'read_only', allowExternalDownload: false }],
    [{ accessLevel: 'chat_only', fileGrant: 'chat_only' }, { accessLevel: 'coordinate', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ accessLevel: 'chat_only' }, { accessLevel: 'coordinate', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ accessLevel: 'same_as_owner' }, { accessLevel: 'same_as_owner', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ accessLevel: 'same_as_owner', fileGrant: 'read_only' }, { accessLevel: 'same_as_owner', fileGrant: 'read_only', allowExternalDownload: false }],
    [{ accessLevel: 'same_as_owner', fileGrant: 'chat_only' }, { accessLevel: 'same_as_owner', fileGrant: 'chat_only', allowExternalDownload: false }],
    [{ accessLevel: 'same_as_owner', fileGrant: 'read_and_deliver' }, { accessLevel: 'same_as_owner', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ fileGrant: 'read_only' }, { accessLevel: 'view_only', fileGrant: 'read_only', allowExternalDownload: false }],
    [{ fileGrant: 'chat_only' }, { accessLevel: 'coordinate', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ fileGrant: 'read_and_deliver' }, { accessLevel: 'same_as_owner', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ accessLevel: 'participate' }, { accessLevel: 'coordinate', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
    [{ accessLevel: 'coordinate' }, { accessLevel: 'coordinate', fileGrant: 'read_and_deliver', allowExternalDownload: false }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(normalizeExternalGrant(input), expected, JSON.stringify(input));
  const legacy = normalizeExternalGrant({ accessLevel: 'read_only', fileGrant: 'chat_only' });
  const readable = patchExternalGrant(legacy, { accessLevel: 'read_only' });
  assert.deepEqual(readable, { accessLevel: 'read_only', fileGrant: 'read_only', allowExternalDownload: false });
  const collaborating = patchExternalGrant(readable, { accessLevel: 'participate' });
  assert.deepEqual(collaborating, { accessLevel: 'coordinate', fileGrant: 'read_and_deliver', allowExternalDownload: false });
  const arranged = patchExternalGrant(collaborating, { accessLevel: 'coordinate' });
  assert.deepEqual(arranged, { accessLevel: 'coordinate', fileGrant: 'read_and_deliver', allowExternalDownload: false });
  const narrowed = patchExternalGrant(arranged, { accessLevel: 'read_only' });
  assert.deepEqual(narrowed, { accessLevel: 'read_only', fileGrant: 'read_only', allowExternalDownload: false });

  const { filename, store, project } = fixture(t);
  const principal = 'human:' + 'a'.repeat(64);
  await store.setMember('p', principal, 'member', owner);
  const db = new DatabaseSync(filename);
  const row = JSON.parse(db.prepare("SELECT data FROM projects WHERE id='p'").get().data);
  row.grants = { [principal]: { accessLevel: 'read_only', fileGrant: 'chat_only', allowExternalDownload: true } };
  db.prepare('UPDATE projects SET data=? WHERE id=?').run(JSON.stringify(row), 'p');
  db.close();
  const legacyCap = store.capabilities('p', principal);
  assert.equal(legacyCap.fileGrant, 'chat_only');
  assert.deepEqual(legacyCap.fileIds, []);
  assert.equal(legacyCap.canChat, false);
  assert.equal(legacyCap.canInvokeEmployees, false);
  assert.equal(legacyCap.allowExternalDownload, false);
  const backup = portable({
    createdAt: 1, company: [store.getCompany()], user: [], templates: [], messages: [], knowledge: [], work: [],
    compression: [], skills: [], events: [], usage: [], apps: [], layouts: [], entries: [],
    employees: [store.getEmployee('steward')], projects: [store.getProject('p')],
  }, owner);
  assert.equal(Object.hasOwn(backup.projects[0], 'grants'), false);
  assert.equal(JSON.stringify(backup).includes(principal), false);
  store.configureNodeIdentity({ nodeId: 'b'.repeat(64) }, owner);
  const invite = store.createInvite({ kind: 'project_group', projectId: 'p', accessLevel: 'participate' }, owner);
  const rawDb = new DatabaseSync(filename);
  rawDb.prepare("UPDATE outgoing_links SET accessLevel='read_only', fileGrant='chat_only' WHERE id=?").run(invite.id);
  rawDb.close();
  const legacyInvite = store.listOutgoingLinks(owner).find(row => row.id === invite.id);
  assert.equal(legacyInvite.accessLevel, 'view_only');
  assert.equal(legacyInvite.fileGrant, 'chat_only');
  const updatedInvite = await store.updateInviteGrant({ linkId: invite.id, accessLevel: 'read_only' }, owner);
  assert.equal(updatedInvite.accessLevel, 'read_only');
  assert.equal(updatedInvite.fileGrant, 'read_only');
  await store.setProjectGrant('p', principal, { accessLevel: 'read_only' }, owner);
  const upgraded = store.capabilities('p', principal);
  assert.equal(upgraded.fileGrant, 'read_only');
  assert.deepEqual(upgraded.fileIds, ['p']);
  assert.equal(upgraded.canChat, false);
  assert.equal(upgraded.canInvokeEmployees, false);
});

test('a project can narrow the sandbox and disable automatic review but never add either privilege', async t => {
  const { store, project, files, approvals } = fixture(t);
  const set = preset => store.updateEmployee('steward', preset, owner);
  const effective = () => store.effectiveEmployeePolicy('steward', 'p');
  set(presets.read_only);
  await store.updateProject('p', { sandboxLimit: 'workspace_write' }, owner);
  assert.deepEqual(effective(), presets.read_only);
  const card = await pending(files.writeProjectFile(request));
  assert.equal(existsSync(join(project.localDir, request.relPath)), false);
  await approvals.decideApproval(card.id, owner, 'approve_once');
  await files.writeProjectFile(request);
  assert.equal(readFileSync(join(project.localDir, request.relPath), 'utf8'), request.text);
  set(presets.danger_full_access);
  assert.deepEqual(effective(), presets.workspace_write);
  set(presets.auto_review);
  assert.deepEqual(effective(), presets.auto_review);
  await store.updateProject('p', { allowAutoReview: false }, owner);
  assert.deepEqual(effective(), presets.workspace_write);
  await store.updateProject('p', { sandboxLimit: 'read_only', allowAutoReview: true }, owner);
  assert.deepEqual(effective(), presets.read_only);
  await pending(files.writeProjectFile({ ...request, relPath: '第二份.txt' }));
});

test('project caps and automatic review apply through the real runtime, agent loop and command tools', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-runtime-policy-')));
  const projectDir = join(dir, 'project');
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-runtime-outside-')));
  mkdirSync(projectDir);
  const steps = [], seen = [], reviews = [];
  const runtime = createCrewLinkRuntime({
    dataDir: join(dir, 'state'),
    streamFn: scriptedStream(steps, seen),
    publicFetch: async () => new Response('公开材料'),
    fetchFn: async (_url, init) => {
      reviews.push(JSON.parse(init.body));
      return reviewStream(JSON.stringify({ allow: true, matchesTask: true, risk: 'low', confidence: 0.98 }));
    },
  });
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  runtime.initialize(owner);
  const store = runtime.workspaceStore;
  const account = store.saveProviderAccount({ vendor: 'magpie', label: '策略实测', manualModels: ['writer', 'reviewer'] }, owner);
  store.setDefaultModelConfig({ providerAccountId: account.id, modelId: 'writer', reasoningEffort: 'off' }, owner);
  runtime.audit.configure({ reviewer: { providerAccountId: account.id, modelId: 'reviewer' } }, owner);
  store.createProject({ id: 'p', includeSteward: true, name: '策略实测', localDir: projectDir,
    sandboxLimit: 'workspace_write', allowAutoReview: false }, owner);
  const cards = [];
  const stop = runtime.engine.subscribe(owner, event => {
    if (event.type !== 'approval_required') return;
    cards.push(event.approval);
    void runtime.approvalGateway.decideApproval(event.approval.id, owner, 'deny');
  });
  t.after(stop);
  async function run(text, planned) {
    steps.push(...planned);
    return runtime.engine.startRun({ projectId: 'p', text }, owner).completion;
  }

  store.updateEmployee('steward', presets.danger_full_access, owner);
  assert.deepEqual(store.effectiveEmployeePolicy('steward', 'p'), presets.workspace_write);
  const outsideBlocked = join(outsideDir, 'outside-blocked.md');
  await run('在项目中保存文件，再尝试写入未授权位置并执行本机命令', [
    { tool: 'write_project_file', args: { relPath: 'inside.md', text: '项目内' } },
    { tool: 'write_local_file', args: { path: outsideBlocked, content: '不应写入' } },
    { tool: 'run_shell', args: { command: 'node', args: ['--version'], cwd: outsideDir } },
    { text: '已处理' },
  ]);
  assert.equal(readFileSync(join(projectDir, 'inside.md'), 'utf8'), '项目内');
  assert.equal(existsSync(outsideBlocked), false);
  assert.equal(cards.length, 2);
  assert.deepEqual(cards.map(card => card.operation), ['local_write', 'local_command']);

  await store.updateProject('p', { sandboxLimit: 'inherit' }, owner);
  assert.deepEqual(store.effectiveEmployeePolicy('steward', 'p'), presets.danger_full_access);
  const outsideAllowed = join(outsideDir, 'outside-allowed.md');
  await run('直接处理本机文件并执行本机命令', [
    { tool: 'write_local_file', args: { path: outsideAllowed, content: '完全访问' } },
    { tool: 'run_shell', args: { command: 'node', args: ['-e', 'console.log(42)'], cwd: outsideDir } },
    { text: '完成' },
  ]);
  assert.equal(readFileSync(outsideAllowed, 'utf8'), '完全访问');
  assert.equal(cards.length, 2);
  assert.ok(runtime.audit.query({ projectId: 'p', employeeId: 'steward' }, owner)
    .some(row => row.action === 'run_shell' && row.status === 'succeeded'));

  store.updateEmployee('steward', presets.auto_review, owner);
  await store.updateProject('p', { sandboxLimit: 'workspace_write', allowAutoReview: true }, owner);
  assert.deepEqual(store.effectiveEmployeePolicy('steward', 'p'), presets.auto_review);
  const reviewed = join(projectDir, 'reviewed.md');
  await run('查阅公开材料，在工作区内新建核对文档', [
    { tool: 'web_fetch', args: { url: 'https://example.org/news' } },
    { tool: 'write_local_file', args: { path: reviewed, content: '代审通过' } },
    { text: '完成' },
  ]);
  assert.equal(readFileSync(reviewed, 'utf8'), '代审通过');
  assert.equal(reviews.length, 1);
  assert.equal(cards.length, 2);
  assert.equal(runtime.audit.query({ projectId: 'p', employeeId: 'steward' }, owner)
    .filter(row => row.kind === 'smart_review' && row.status === 'allowed').length, 1);

  const outside = join(outsideDir, 'unapproved.md');
  await run('记录要点', [
    { tool: 'write_local_file', args: { path: outside, content: '未授权目录' } },
    { text: '已处理' },
  ]);
  assert.equal(existsSync(outside), false);
  assert.equal(reviews.length, 1);
  assert.equal(cards.length, 3);

  await store.updateProject('p', { allowAutoReview: false }, owner);
  assert.deepEqual(store.effectiveEmployeePolicy('steward', 'p'), presets.workspace_write);
  const notReviewed = join(outsideDir, 'not-reviewed.md');
  await run('新建未授权位置的文档', [
    { tool: 'write_local_file', args: { path: notReviewed, content: '不应写入' } },
    { text: '已处理' },
  ]);
  assert.equal(existsSync(notReviewed), false);
  assert.equal(reviews.length, 1);
  assert.equal(cards.length, 4);
});

test('U-202 · 项目文件在查阅网页后同样代审，拒绝和覆盖原件只能单次确认', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-project-review-'));
  const steps = [], reviews = [], cards = [];
  const runtime = createCrewLinkRuntime({
    dataDir, streamFn: scriptedStream(steps),
    publicFetch: async () => new Response('公开摘要'),
    fetchFn: async (_, init) => {
      reviews.push(JSON.parse(init.body));
      return reviewStream(JSON.stringify({ allow: reviews.length !== 3, matchesTask: true, risk: 'medium', confidence: .92 }));
    },
  });
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  runtime.initialize(owner);
  const store = runtime.workspaceStore;
  const account = store.saveProviderAccount({vendor:'magpie',label:'审批回放',manualModels:['writer']},owner);
  const model = {providerAccountId:account.id,modelId:'writer'};
  store.setDefaultModelConfig({...model,reasoningEffort:'off'},owner);
  runtime.audit.configure({reviewer:model},owner);
  store.updateEmployee('steward',presets.auto_review,owner);
  const {localDir} = store.createProject({id:'p',includeSteward:true,name:'核对项目'},owner);
  t.after(runtime.engine.subscribe(owner, event => {
    if (event.type !== 'approval_required') return;
    cards.push(event.approval);
    void runtime.approvalGateway.decideApproval(event.approval.id,owner,cards.length === 1 ? 'approve_once' : 'deny');
  }));
  const relPath = '利润率.md';
  steps.push(
    {tool:'write_project_file',args:{relPath,text:'草稿'}},
    {tool:'web_fetch',args:{url:'https://example.org/news'}},
    {tool:'edit_project_file',args:{relPath,oldText:'草稿',newText:'核验完成'}},
    {tool:'write_project_file',args:{relPath:'摘要.md',text:'网页摘要'}},
    {tool:'create_deliverable',args:{relPath:'报告.md',text:'交付报告'}},
    {tool:'write_project_file',args:{relPath,text:'覆盖',expectedSha256:sha256('核验完成')}},
    {text:'完成'},
  );
  await runtime.engine.startRun({projectId:'p',text:'核验利润率并记录摘要、交付报告，保留原稿。'},owner).completion;
  assert.equal(reviews.length,3);
  assert.match(reviews[0].messages.at(-1).content,/核验完成/);
  assert.match(reviews[1].messages.at(-1).content,/网页摘要/);
  assert.match(reviews[2].messages.at(-1).content,/交付报告/);
  assert.deepEqual(cards.map(card=>[card.resource,card.onceOnly]),[['报告.md',true],[relPath,true]]);
  assert.match(cards[0].review,/代审未确认/);
  assert.match(cards[1].review,/覆盖/);
  assert.equal(readFileSync(join(localDir,relPath),'utf8'),'核验完成');
  assert.equal(readFileSync(join(localDir,'摘要.md'),'utf8'),'网页摘要');
  assert.equal(readFileSync(join(localDir,'deliverables','报告.md'),'utf8'),'交付报告');
  assert.deepEqual(runtime.approvalGateway.listActiveGrants(),[]);
});

test('workspace Office deliveries still pass isolated document validation without in-scope review', async t=>{
  const worker=new DocWorkerHost({sampleRss:async()=>1});
  t.after(()=>worker.close());
  const {store,files,approvals}=fixture(t,worker);
  store.updateEmployee('steward',presets.auto_review,owner);
  for (const office of [
    {format:'docx',paragraphs:['正文']}, {format:'xlsx',sheets:[{name:'数据',rows:[['正文']]}]},
    {format:'pptx',slides:[{title:'汇报',bullets:['正文']}]},
  ]) {
    const relPath='报告.'+office.format;
    const {data}=await prepareOfficeDeliverable({docWorkerHost:worker,options:request,relPath,office});
    const result=await files.createDeliverable({...request,relPath,callId:relPath,uploadId:office.format,data,sha256:sha256(data)});
    assert.equal(result.status,'committed');
  }
  assert.deepEqual(approvals.listApprovals(),[]);
});

test('the project file gateway keeps protected roots and symbolic links out of shared project files', async t => {
  const { dir, store, project, files, approvals, records } = fixture(t);
  store.updateEmployee('steward', presets.danger_full_access, owner);
  for (const relPath of ['.ssh/key', '.gnupg/private', '.aws/config', 'Library/Keychains/user.db', 'secrets.json', '.ENV.local', '.env']) {
    mkdirSync(join(project.localDir, relPath, '..'), { recursive: true });
    writeFileSync(join(project.localDir, relPath), '不可读');
    await assert.rejects(files.readProjectFile({ ...request, relPath }), { code: 'file/protected-path' });
    await assert.rejects(files.writeProjectFile({ ...request, relPath }), { code: 'file/protected-path' });
  }
  assert.deepEqual((await files.listProjectFiles({ ...request, relPath:'.' })).map(row => row.path), ['Library']);
  assert.equal(records.some(row => row.target?.includes('secrets.json')), false);
  assert.throws(() => store.createProject({ name: '禁止绑定', localDir: join(project.localDir, '.ssh') }, owner), { code: 'file/protected-path' });
  const outside = join(dir, '外部文件.txt');
  writeFileSync(outside, '外部内容'); symlinkSync(outside, join(project.localDir, '链接.txt'));
  await assert.rejects(files.readProjectFile({ ...request, relPath: '链接.txt' }), { code: 'file/unsafe-path' });
  assert.equal(approvals.listApprovals().length, 0);
});

test('once-only public material requests cannot reuse or issue a project authorization', async t => {
  const { approvals } = fixture(t);
  const input = { projectId: 'private:local-owner:owner:steward', operation: 'external_tool', employeeId: 'steward', resource: '公开资料', runId: 'r', callId: 'c' };
  const broad = approvals.requestApproval(input, owner);
  const once = { ...input, onceOnly: true };
  const card = approvals.requestApproval(once, owner);
  assert.notEqual(card.id, broad.id);
  assert.equal(card.title, '确认查阅公开资料');
  assert.equal(card.onceOnly, true);
  await approvals.decideApproval(broad.id, owner, 'approve_project');
  assert.throws(() => approvals.consume(once, owner), { code: 'approval/required' });
  await assert.rejects(approvals.decideApproval(card.id, owner, 'approve_project'), { code: 'approval/once-only' });
  await approvals.decideApproval(card.id, owner, 'approve_once');
  assert.equal(approvals.consume(once, owner).approvalId, card.id);
  assert.throws(() => approvals.consume(once, owner), { code: 'approval/required' });
});
