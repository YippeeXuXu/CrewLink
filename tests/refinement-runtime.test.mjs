import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, renameSync, realpathSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { WorkspaceStore } from '../packages/runtime/workspace-store.mjs';
import { FileCommitGateway } from '../packages/runtime/file-commit-gateway.mjs';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createDesktopService, DESKTOP_ACTOR as owner } from '../electron/desktop-service.mjs';
import { IpcRouter, registerDesktopRoutes } from '../electron/ipc-router.mjs';

const peer = { kind: 'peer-human', callerId: 'peer', nodeId: 'a'.repeat(64) };
function temp() { return mkdtempSync(join(tmpdir(), 'crewlink-refinement-')); }
function fixture(t, options = {}) {
  const dataDir = realpathSync(temp()); let runtime, service, router;
  const secretValues = new Map(); const secrets = { has: key => secretValues.has(key), get: key => secretValues.get(key), set: (key, value) => secretValues.set(key, value), delete: key => secretValues.delete(key) };
  const trust = { fileUrl: 'file:///crewlink/index.html', webContentsId: 1 };
  function open() {
    runtime = createCrewLinkRuntime({ dataDir, secretService: secrets });
    service = createDesktopService({ runtime, secretService: secrets, dataDir, ...options });
    router = registerDesktopRoutes(new IpcRouter(trust), service);
  }
  open(); t.after(async () => { service.close(); await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { dataDir, get runtime() { return runtime; }, async restart() { service.close(); await runtime.close(); open(); },
    invoke(channel, payload = {}) { const frame = { url: trust.fileUrl, parent: null }; return router.dispatch(`crewlink:${channel}`, { sender: { id: 1, mainFrame: frame }, senderFrame: frame }, payload); } };
}

test('project roots resolve macOS aliases and listings skip links and unsupported names without blocking normal files', async t => {
  const dir = temp(); mkdirSync(join(dir, 'real')); symlinkSync(join(dir, 'real'), join(dir, 'alias'));
  const store = new WorkspaceStore(':memory:', { defaultProjectsRoot: join(dir, 'alias', 'projects') }); store.initialize(owner);
  const gateway = new FileCommitGateway({ workspaceStore: store }); t.after(() => { gateway.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const project = store.createProject({ id: 'p', name: '新项目' }, owner);
  assert.equal(project.localDir, realpathSync(project.localDir)); assert.equal(project.workspaceDir, project.localDir);
  assert.deepEqual(await gateway.listProjectFiles({ projectId: 'p', actor: owner }), []);
  mkdirSync(join(dir, 'real', 'selected'));
  const updated = await store.updateProject('p', { workspaceDir: join(dir, 'alias', 'selected') }, owner);
  assert.equal(updated.localDir, realpathSync(join(dir, 'real', 'selected')));
  writeFileSync(join(updated.localDir, 'input.txt'), 'source');
  assert.equal((await gateway.readProjectFile({ projectId: 'p', relPath: 'input.txt', actor: owner })).text, 'source');
  const request = { projectId: 'p', actor: owner };
  symlinkSync(dir, join(updated.localDir, 'escape'));
  const relPath = '资料/说明.txt';
  await gateway.writeProjectFile({ ...request, relPath, text: '可读写' });
  writeFileSync(join(updated.localDir, '资料', '异常\x01.txt'), 'invalid');
  symlinkSync(join(dir, 'outside.txt'), join(updated.localDir, '资料', '链接.txt'));
  const files = await gateway.listProjectFiles(request);
  assert.deepEqual(files.map(file => file.path).sort(), ['input.txt', '资料', relPath]);
  assert.equal((await gateway.readProjectFile({ ...request, relPath })).text, '可读写');
  await assert.rejects(gateway.listProjectFiles({ ...request, relPath: 'escape' }), { code: 'file/unsafe-path' });
  await assert.rejects(gateway.writeProjectFile({ ...request, relPath: 'escape/outside.txt', text: 'blocked' }), { code: 'file/unsafe-path' });
});

test('legacy persisted /tmp roots migrate on initialization before gateway validation', async t => {
  const dir = temp(), filename = join(dir, 'workspace.sqlite');
  let store = new WorkspaceStore(filename); store.initialize(owner);
  const original = store.createProject({ id: 'legacy', localDir: join(dir, 'project') }, owner); store.close();
  const db = new DatabaseSync(filename);
  db.prepare('UPDATE projects SET data=? WHERE id=?').run(JSON.stringify({ ...original, localDir: join(dir, 'project'), workspaceDir: join(dir, 'project') }), 'legacy'); db.close();
  store = new WorkspaceStore(filename); store.initialize(owner);
  const gateway = new FileCommitGateway({ workspaceStore: store }); t.after(() => { gateway.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(store.getProject('legacy').localDir, realpathSync(join(dir, 'project')));
  assert.deepEqual(await gateway.listProjectFiles({ projectId: 'legacy', actor: owner }), []);
});

test('a replaced ancestor is rejected even when the original project inode is moved beneath it', async t => {
  const dir = realpathSync(temp()), parent = join(dir, 'parent'); mkdirSync(parent);
  const store = new WorkspaceStore(); store.initialize(owner); store.createProject({ id: 'p', localDir: join(parent, 'project') }, owner);
  const gateway = new FileCommitGateway({ workspaceStore: store }); t.after(() => { gateway.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  await gateway.listProjectFiles({ projectId: 'p', actor: owner });
  renameSync(parent, join(dir, 'old')); mkdirSync(parent); renameSync(join(dir, 'old', 'project'), join(parent, 'project'));
  await assert.rejects(gateway.listProjectFiles({ projectId: 'p', actor: owner }), { code: 'file/project-directory-changed' });
});

test('a root ancestor replaced with a symlink before first file access is rejected', async t => {
  const dir = realpathSync(temp()), parent = join(dir, 'parent'); mkdirSync(parent);
  const store = new WorkspaceStore(); store.initialize(owner); store.createProject({ id: 'p', localDir: join(parent, 'project') }, owner);
  const gateway = new FileCommitGateway({ workspaceStore: store }); t.after(() => { gateway.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  renameSync(parent, join(dir, 'old')); symlinkSync(join(dir, 'old'), parent);
  const saved = await store.updateProject('p', { name: 'Same directory', workspaceDir: join(parent, 'project') }, owner);
  assert.equal(saved.localDir, join(parent, 'project'));
  await assert.rejects(gateway.listProjectFiles({ projectId: 'p', actor: owner }), { code: 'file/unsafe-path' });
});

test('employee delete requires owner, protects steward, removes rooms/membership/pins and preserves recorded usage', async t => {
  const f = fixture(t), employee = await f.invoke('employee:create', { name: 'Clara' }), project = await f.invoke('project:create', { name: '项目' });
  await f.invoke('project:addMember', { projectId: project.id, employeeId: employee.id });
  await f.invoke('preferences:save', { pinnedRoomKeys: [`employee:${employee.id}`] });
  f.runtime.usageLedger.beginAttempt({ runId: 'run-kept', attemptId: 'attempt-kept', employeeId: employee.id, projectId: project.id, provider: 'deepseek', model: 'deepseek-chat' }, owner);
  await assert.rejects(f.runtime.workspaceStore.deleteEmployee(employee.id, peer));
  await assert.rejects(f.invoke('employee:delete', { employeeId: 'steward' }), { code: 'employee/protected' });
  await assert.rejects(f.invoke('employee:delete', { employeeId: employee.id, actor: owner }), { code: 'ipc/invalid-payload' });
  assert.equal((await f.invoke('employee:delete', { employeeId: employee.id })).deleted, true);
  const boot = await f.invoke('runtime:bootstrap');
  assert.ok(!boot.employees.some(x => x.id === employee.id)); assert.ok(!boot.projects[0].members.some(x => x.principalId === `local:${employee.id}`)); assert.deepEqual(boot.preferences.pinnedRoomKeys, []);
  await assert.rejects(f.invoke('chat:listMessages', { employeeId: employee.id }), { code: 'employee/not-found' });
  assert.equal(f.runtime.usageLedger.listAttempts()[0].employeeId, employee.id);
  assert.equal(boot.usageSummary.byEmployee.find(x => x.employeeId === employee.id).requestCount, 1);
  await f.restart(); assert.equal(f.runtime.workspaceStore.getEmployee(employee.id), null); assert.equal(f.runtime.usageLedger.listAttempts().length, 1);
});

test('legacy disabled employees remain disabled and IPC no longer offers status writes', async t => {
  const f = fixture(t), employee = await f.invoke('employee:create', { name: 'Ethan' });
  f.runtime.workspaceStore.updateEmployee(employee.id, {status:'disabled'}, owner); await f.restart();
  assert.equal(f.runtime.workspaceStore.getEmployee(employee.id).status, 'disabled');
  await assert.rejects(f.invoke('employee:update', { employeeId: employee.id, patch: { status: 'disabled' } }), { code: 'ipc/invalid-payload' });
});

test('dissolving a group revokes invites and joined access without deleting project files', async t => {
  const f = fixture(t), project = await f.invoke('project:create', { name: '保留文件' });
  writeFileSync(join(project.localDir, 'keep.txt'), 'keep');
  const invite = await f.invoke('link:createInvite', { kind: 'project_group', projectId: project.id, accessLevel: 'read_only' });
  const joined = await f.invoke('link:joinByCode', { inviteCode: invite.inviteCode, broughtEmployeeIds: [] });
  assert.throws(() => f.runtime.workspaceStore.dissolveProject(project.id, peer));
  assert.equal((await f.invoke('project:dissolve', { projectId: project.id })).status, 'archived');
  const boot = await f.invoke('runtime:bootstrap');
  assert.equal(boot.outgoingLinks.find(x => x.id === invite.id).status, 'revoked');
  assert.equal(boot.joinedLinks.find(x => x.id === joined.id).connectionStatus, 'offline');
  assert.equal(readFileSync(join(project.localDir, 'keep.txt'), 'utf8'), 'keep');
  await assert.rejects(f.invoke('project:listFiles', { projectId: project.id }));
});

test('template defaults persist, hire with unique names/model/avatar, and reset to built-in defaults', async t => {
  const f = fixture(t), initial = (await f.invoke('runtime:bootstrap')).employeeTemplates[0];
  const account = await f.invoke('provider:saveAccount', { vendor: 'deepseek', manualModels: ['deepseek-chat'] });
  const patch = { avatarPreset: 'designer', avatarTone: 'rose', prompt: '自定义默认人设', providerAccountId: account.id, modelId: 'deepseek-chat', reasoningEffort: 'high' };
  assert.throws(() => f.runtime.workspaceStore.updateTemplate(initial.key, patch, peer));
  const updated = await f.invoke('template:update', { templateKey: initial.key, patch }); assert.equal(updated.reasoningEffort, 'off');
  await f.restart();
  const template = (await f.invoke('runtime:bootstrap')).employeeTemplates.find(x => x.key === initial.key);
  assert.equal(template.prompt, patch.prompt); assert.equal(template.persona, patch.prompt);
  const first = await f.invoke('employee:applyTemplate', { templateKey: initial.key }), second = await f.invoke('employee:applyTemplate', { templateKey: initial.key });
  assert.notEqual(first.name, second.name); assert.match(first.name, /^[A-Z][a-z]+$/); assert.notEqual(first.name, first.role);
  assert.equal(first.avatarTone, patch.avatarTone); assert.equal(first.persona, patch.prompt); assert.equal(first.modelId, patch.modelId);
  await f.invoke('template:reset', { templateKey: initial.key }); await f.restart();
  const restored = (await f.invoke('runtime:bootstrap')).employeeTemplates.find(x => x.key === initial.key);
  assert.equal(restored.prompt, initial.prompt); assert.equal(restored.avatarTone, initial.avatarTone);
  await f.invoke('template:update', { templateKey: initial.key, patch });
  await f.invoke('provider:removeAccount', { accountId: account.id });
  assert.equal(f.runtime.workspaceStore.getTemplate(initial.key).providerAccountId, null);
});

test('native file import writes project root, preserves originals on duplicate and supports cancellation', async t => {
  let selected = []; const f = fixture(t, { pickFiles: async () => selected });
  const source = join(f.dataDir, 'report.txt'); writeFileSync(source, 'imported');
  const project = await f.invoke('project:create', { name: '导入' });
  assert.deepEqual(await f.invoke('project:importFiles', { projectId: project.id }), { cancelled: true, files: [] });
  selected = [source];
  const first = await f.invoke('project:importFiles', { projectId: project.id });
  assert.equal(first.files[0].relPath, 'report.txt'); assert.equal(readFileSync(join(project.localDir, 'report.txt'), 'utf8'), 'imported');
  const second = await f.invoke('project:importFiles', { projectId: project.id }); assert.notEqual(second.files[0].relPath, first.files[0].relPath);
  assert.equal(existsSync(join(project.localDir, 'deliverables')), false);
});

test('template:update syncs selected employees only and rejects stale previews', async t => {
  const f = fixture(t);
  const tpl = (await f.invoke('runtime:bootstrap')).employeeTemplates.find(x => x.key === 'product-designer');
  const matched = await f.invoke('employee:applyTemplate', { templateKey: tpl.key });
  const manualSameRole = await f.invoke('employee:create', { name: 'ManualDesigner', role: tpl.role, persona: '旧人设' });
  const unrelated = await f.invoke('employee:create', { name: 'CodeDev', role: '代码开发', persona: '开发人设' });

  // Without syncEmployees, existing employees are untouched
  await f.invoke('template:update', { templateKey: tpl.key, patch: { prompt: '第一版新模板人设' } });
  assert.equal(f.runtime.workspaceStore.getEmployee(manualSameRole.id).persona, '旧人设');

  const detached = await f.invoke('employee:applyTemplate', {templateKey:tpl.key});
  await f.invoke('employee:update', {employeeId:detached.id,patch:{unbindTemplate:true}});
  const retained = await f.invoke('employee:applyTemplate', {templateKey:tpl.key});
  const preview = await f.invoke('template:previewSync', {templateKey:tpl.key,patch:{prompt:'同步后的模板人设'}});
  assert.deepEqual(preview.matched.map(row => row.id),[matched.id, retained.id]);
  assert.equal(preview.matched[0].persona.changed,true);
  assert.deepEqual(Object.keys(preview.matched[0]).sort(),['id','name','persona']);
  assert.ok(preview.skipped.some(row => row.id === detached.id));
  assert.notEqual(f.runtime.workspaceStore.getEmployee(matched.id).persona,'同步后的模板人设');
  const sync = { templateKey: tpl.key, patch: { prompt: '同步后的模板人设' },
    syncEmployees:[{ id:matched.id, before:preview.matched[0].persona.before, persona:'同步后的模板人设' }] };
  await f.invoke('template:update',sync);
  assert.equal(f.runtime.workspaceStore.getEmployee(retained.id).persona,retained.persona);
  await assert.rejects(f.invoke('template:update',sync));
  assert.equal(f.runtime.workspaceStore.getEmployee(matched.id).persona, '同步后的模板人设');
  assert.equal(f.runtime.workspaceStore.getEmployee(detached.id).persona,detached.persona);
  assert.equal(f.runtime.workspaceStore.getEmployee(detached.id).templateDetached,true);
  assert.equal(f.runtime.workspaceStore.getEmployee(manualSameRole.id).persona, '旧人设');
  assert.equal(f.runtime.workspaceStore.getEmployee(unrelated.id).persona, '开发人设');
});

test('bootstrap previews skip newer messages outside the owner audience or project file scope', async t => {
  const f = fixture(t), store = f.runtime.workspaceStore;
  const { id: roomId } = store.createProject({ id: 'preview-room', name: '摘要' }, owner);
  const post = { roomId, audience: ['local-owner:owner'], visibilityScope: 'room_public' };
  const visible = store.appendMessage({ ...post, text: '## **进度**\n已完成', thinking: '私有过程' }, owner);
  store.appendMessage({ ...post, text: '不可见', audience: ['local:other'] }, owner);
  store.appendMessage({ ...post, text: '其他项目', visibilityScope: 'file_read_required', fileIds: ['other'] }, owner);
  const { roomSummaries } = await f.invoke('runtime:bootstrap');
  assert.deepEqual(roomSummaries.find(row => row.roomId === roomId),
    { roomId, seq: visible.seq, createdAt: visible.createdAt, text: '进度 已完成' });
});

test('opening a project directory checks just the pinned root and listing metadata is opt-in', async t=>{
  const opened=[], f=fixture(t,{openPath:async path=>{opened.push(path);return '';}});
  const project=await f.invoke('project:create',{name:'项目根目录'}), input={projectId:project.id};
  writeFileSync(join(project.localDir,'ok.md'),'content');
  symlinkSync(f.dataDir,join(project.localDir,'broken'),'junction');
  const scan=await f.invoke('project:listFiles',{...input,withMetadata:true});
  assert.equal(scan.truncated,false);
  assert.equal(scan.skipped,1);
  assert.deepEqual(scan.files.map(row=>row.path),['ok.md']);
  assert.deepEqual(await f.invoke('project:listFiles',input),scan.files);
  f.runtime.fileGateway.listProjectFiles=()=>{throw new Error('must not enumerate');};
  assert.deepEqual(await f.invoke('project:openDir',input),{opened:true});
  renameSync(project.localDir,project.localDir+'-moved');
  await assert.rejects(f.invoke('project:openDir',input));
  assert.deepEqual(opened,[project.localDir]);
});

test('workbench history uses durable, project-specific delivery and import receipts without directory enumeration', async t => {
  const selected = [];
  const f = fixture(t, { pickFiles: async () => selected });
  const project = await f.invoke('project:create', { name: '交付历史' });
  const other = await f.invoke('project:create', { name: '其他项目' });
  const input = { projectId: project.id, historyOnly: true };
  const history = () => f.invoke('project:listFiles', input);
  writeFileSync(join(project.localDir, '旧文件.md'), 'old');
  await f.runtime.fileGateway.writeProjectFile({ projectId: project.id, actor: owner, relPath: '草稿.md', text: 'draft' });
  f.runtime.fileGateway.listProjectFiles = () => { throw Error('must not scan'); };
  assert.deepEqual(await history(), []);
  const deliver = (uploadId, relPath, projectId = project.id) =>
    f.invoke('project:createDeliverable', { projectId, relPath, text: 'done', uploadId });
  const first = await deliver('one', '报告.md');
  const second = await deliver('two', '报告.md');
  await deliver('three', '其他.md', other.id);
  for (const name of ['资料.txt', '~$锁定.txt', '副本.tmp', '.DS_Store', '缓存~']) {
    const path = join(f.dataDir, name);
    writeFileSync(path, 'source');
    selected.push(path);
  }
  await f.invoke('project:importFiles', { projectId: project.id });
  const rows = await history();
  assert.deepEqual(rows.map(row => row.path), ['资料.txt', second.relPath, first.relPath]);
  assert.equal(rows[0].imported, true);
  assert.equal(rows[1].imported, false);
  assert.ok(rows.every(row => row.size > 0 && row.recordedAt > 0));
  await f.restart();
  assert.deepEqual(await history(), rows);
  await f.invoke('project:update', { projectId: project.id, patch: { localDir: other.localDir } });
  assert.deepEqual(await history(), []);
});

test('minutes format survives restart, validates IPC, and resets without changing other preferences', async t => {
  const f = fixture(t);
  const format = '决策清单\n责任人与截止时间';
  await f.invoke('preferences:save', { theme:'dark', meetingMinutesFormat: format });
  await f.restart();
  assert.equal((await f.invoke('runtime:bootstrap')).preferences.meetingMinutesFormat, format);
  await assert.rejects(f.invoke('preferences:save', { meetingMinutesFormat:'字'.repeat(4001) }), { code:'ipc/invalid-payload' });
  const prefs = await f.invoke('preferences:save', { meetingMinutesFormat:'' });
  assert.equal(prefs.meetingMinutesFormat, '');
  assert.equal(prefs.theme, 'dark');
});
