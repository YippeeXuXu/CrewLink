import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { businessTemplate } from '../packages/shared/business-board.js';
import { readBackup } from '../packages/runtime/profile-backup.mjs';
import { portable, restoreSnapshot, snapshot } from '../packages/runtime/profile-snapshot.mjs';
import { profileSpaces } from '../packages/runtime/profile-spaces.mjs';
import { PROFILE_SCHEMAS, profileHandlers, resolveActiveDirectory } from '../electron/profile-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';
import { createDesktopService } from '../electron/desktop-service.mjs';
import { SecretService } from '../electron/secret-service.mjs';

const actor = { kind: 'local-owner', callerId: 'owner' };
const passphrase = '合成数据测试口令-2026';
const owner = 'local-owner:owner';

function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-profiles-')));
  const rootDir = join(temp, 'legacy');
  const old = {};
  for (const name of ['CREWLINK_DATA_DIR','HOME','USERPROFILE','CREWLINK_EXTRA_SKILL_DIRS']) {
    old[name] = process.env[name];
    process.env[name] = name === 'CREWLINK_EXTRA_SKILL_DIRS' ? '' : rootDir;
  }
  const sessions = [];
  const file = join(rootDir, 'offline.crewlink-backup');
  const state = { save: file, open: file, busy: false, restarts: 0 };
  function open(dataDir = resolveActiveDirectory(rootDir)) {
    const secretService = new SecretService({ filePath: join(dataDir, 'secrets.json'), backend: {
      isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString(),
    } });
    const runtime = createCrewLinkRuntime({ dataDir, rootDir, secretService });
    const store = runtime.workspaceStore;
    store.initialize(actor);
    const options = { rootDir, dataDir, actor, runtime, secretService, pickSavePath: async () => state.save,
      pickBackupPath: async () => state.open, restartForProfile: () => { state.restarts++; },
      isBusy: () => state.busy, redact: value => JSON.parse(JSON.stringify(value).replaceAll('SYNTHETIC_KEY','已隐藏')) };
    const handlers = profileHandlers(options);
    const call = (key, payload = {}) => handlers['profile:' + key](validateSchema(payload, PROFILE_SCHEMAS['profile:' + key]));
    const session = { runtime, store, call, options, dataDir };
    sessions.push(session);
    return session;
  }
  t.after(async () => {
    for (const session of sessions) {
      await session.desktop?.close();
      await session.runtime.close();
    }
    for (const [name,value] of Object.entries(old)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    rmSync(temp, { recursive: true, force: true });
  });
  return Object.assign(open(), { open, state, rootDir, file });
}

test('legacy data stays in place and independent company databases and identities switch only on restart', async t => {
  const f = fixture(t);
  assert.equal(resolveActiveDirectory(f.rootDir), f.rootDir);
  assert.equal(existsSync(join(f.rootDir,'profiles.json')), false);
  f.store.updateCompany({ name: '第一家公司' }, actor);
  f.store.createEmployee({ name: '测试甲', id: 'a' }, actor);
  f.runtime.audit.record({ kind: 'project', status: 'ok' });
  f.runtime.knowledge.save({ scope: 'company', title: '准则', text: '第一家公司常识' }, actor);
  const first = f.desktop = createDesktopService(f.options);
  f.options.secretService.set('team.current', 'SYNTHETIC_SESSION');
  f.options.secretService.set('provider.deepseek', 'SYNTHETIC_PROVIDER_KEY');
  f.store.appendMessage({ text: 'SYNTHETIC_PROVIDER_KEY', roomId: 'private:' + owner + ':steward', audience: [owner], visibilityScope: 'owner_only' }, actor);
  assert.equal(first.handlers['profile:list']()[0].name, '第一家公司');
  const receipt = await first.handlers['profile:export']({ passphrase });
  assert.equal(receipt.summary.messages, 1);
  const [profile] = first.handlers['profile:list']();
  assert.ok(profile.databaseBytes > 0);
  assert.equal(profile.lastBackupAt, receipt.summary.createdAt);
  const exported = await readBackup({ filename: f.file, passphrase, actor });
  assert.equal(exported.rows.messages[0].text, '[密钥已隐藏]');
  const project = f.store.createProject({ name: '甲专属项目' }, actor);
  const request = f.runtime.approvalGateway.requestApproval({ projectId: project.id, employeeId: 'steward', operation: 'sensitive_read', resource: 'file.txt' }, actor);
  await f.runtime.approvalGateway.decideApproval(request.id, actor, 'approve_project');
  assert.equal(f.runtime.approvalGateway.listActiveGrants().length, 1);
  const identity = first.handlers['runtime:bootstrap']({}).nodeIdentity;
  const space = await f.call('create', { name: '第二家公司' });
  assert.equal(f.state.restarts, 0);
  assert.equal(f.call('list')[0].name, '第一家公司');
  await assert.rejects(f.call('create', { name: '第二家公司' }), { code: 'profile/duplicate' });
  f.state.busy = true;
  await assert.rejects(f.call('switch', { id: space.id }), { code: 'profile/busy' });
  f.state.busy = false;
  await assert.rejects(profileSpaces(f.options).switchTo(space.id, () => { throw new Error(); }), { code: 'profile/restart' });
  assert.equal(resolveActiveDirectory(f.rootDir), f.rootDir);
  await f.call('switch', { id: space.id });
  assert.equal(f.state.restarts, 1);
  const second = f.open();
  assert.equal(second.store.getCompany().name, '第二家公司');
  assert.equal(second.store.getEmployee('a'), null);
  const defaults = second.runtime.knowledge.list({ scope: 'company' }, actor);
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0].builtinKey, 'communication');
  assert.ok(defaults[0].enabled);
  assert.doesNotMatch(defaults[0].text, /第一家公司/);
  assert.deepEqual(second.runtime.audit.query({}, actor), []);
  second.desktop = createDesktopService(second.options);
  assert.notDeepEqual(second.desktop.handlers['runtime:bootstrap']({}).nodeIdentity, identity);
  assert.equal(second.options.secretService.has('team.current'), false);
  assert.deepEqual(second.runtime.approvalGateway.listActiveGrants(), []);
  assert.throws(() => second.store.createProject({ name: '错误目录', workspaceDir: project.localDir }, actor), { code: 'file/protected-path' });
  assert.deepEqual(await second.desktop.handlers['team:state']({}), { connected: false });
  assert.deepEqual(second.store.listOutgoingLinks(actor), []);
  second.store.createEmployee({ name: '测试乙', id: 'b' }, actor);
  await second.call('switch', { id: 'default' });
  assert.equal(resolveActiveDirectory(f.rootDir), f.rootDir);
  assert.equal(f.store.getEmployee('a').name, '测试甲');
  assert.equal(f.store.getEmployee('b'), null);
  assert.equal(f.options.secretService.get('team.current'), 'SYNTHETIC_SESSION');
});

test('the WAL snapshot retains portable history while restored copies have new folders and no connection authority', async t => {
  const { runtime, rootDir, store, call, file, open } = fixture(t);
  const avatarImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1WQAAAAASUVORK5CYII=';
  store.updateCompany({ name: '测试单位', description: '第一版' }, actor);
  store.updateUserProfile({ displayName: '合成用户', avatarImage }, actor);
  const employee = store.createEmployee({ id: 'e1', name: '助理甲', avatarImage, sandbox: 'danger_full_access' }, actor);
  const policies = [employee, ...[{ sandbox: 'workspace_write', reviewer: 'auto_review' }, { sandbox: 'workspace_write' }, { sandbox: 'read_only' }].map((policy, i) =>
    store.createEmployee({ name: '员工' + i, ...policy }, actor))];
  const project = store.createProject({ name: '合成项目', workspaceDir: join(dirname(rootDir), 'synthetic-external'), allowExternalDownload: true }, actor);
  await store.setMember(project.id, 'local:' + employee.id, 'coordinator', actor);
  store.configureNodeIdentity({ nodeId: 'a'.repeat(64) }, actor);
  const invite = store.createInvite({ kind: 'project_group', projectId: project.id }, actor);
  const message = store.appendMessage({ text: '未检查点的中文消息 SYNTHETIC_KEY ' + invite.inviteCode, roomId: project.id, audience: [owner,'local:e1'],
    visibilityScope: 'room_public', attachments: [{ id: 'attachment', name: 'synthetic.xlsx', text: 'PRIVATE_ATTACHMENT' }],
    toolCalls: [{ secret: 'PRIVATE_TOOL' }] }, actor);
  for (const scope of ['company','project','personal']) runtime.knowledge.save({ scope, title: scope, text: '记忆内容', ...(scope === 'project' && { projectId: project.id }) }, actor);
  const skill = runtime.skillRegistry.save({ content: '---\nname: 合成技能\ndescription: 测试数据\n---\n规则正文' }, actor);
  const imported = store.restoreImportedTemplate({ key: 'imported-99999999-9999-9999-9999-999999999999', name: '合成岗位', role: '编写', instructions: '按要求编写' }, actor);
  store.updateTemplate(imported.key, { prompt: '新岗位说明' }, actor);
  runtime.audit.record({ kind: 'work', status: 'committed', employeeId: employee.id });
  runtime.usageLedger.recordAttempt({ attemptId: 'synthetic', runId: 'run', status: 'provider_reported', inputTokens: 5, outputTokens: 2,
    cachedTokens: 0, cacheWriteTokens: 0, outcome: 'succeeded', provider: 'test', model: 'test' }, actor);
  const app = runtime.business.publish({ version: 0, config: businessTemplate('recruitment') }, actor);
  runtime.business.submit({ id: app.id, version: app.version, kind: 'base', values: { code: 'HR-1', plan: '5', actual: '2' } }, actor);
  writeFileSync(join(project.localDir,'external.txt'),'EXTERNAL_FILE');
  for (const filename of ['secrets.json','node-identity.pem','team-bindings.sqlite','desktop.json']) writeFileSync(join(rootDir,filename), 'PRIVATE_SYNTHETIC');
  const { summary } = await call('export', { passphrase });
  assert.equal(summary.messages, 1);
  assert.equal(summary.knowledge, 3);
  const bytes = readFileSync(file);
  assert.equal(bytes.includes(Buffer.from('测试单位')), false);
  assert.equal(bytes.includes(Buffer.from(passphrase)), false);
  const { rows } = await readBackup({ filename: file, passphrase, actor });
  for (const excluded of [rootDir,project.localDir,'PRIVATE_SYNTHETIC','PRIVATE_ATTACHMENT','PRIVATE_TOOL','EXTERNAL_FILE','SYNTHETIC_KEY',invite.inviteCode,'a'.repeat(64)])
    assert.equal(JSON.stringify(rows).includes(excluded), false);
  store.updateCompany({ description: '原始数据继续修改' }, actor);
  const restore = async name => {
    const preview = await call('restore', { passphrase });
    assert.deepEqual(preview.summary, summary);
    const result = await call('restore', { name, ticket: preview.ticket, passphrase });
    await assert.rejects(call('restore', { name, ticket: preview.ticket, passphrase }), { code: 'profile/changed' });
    return result;
  };
  const copy = await restore('恢复一');
  const copy2 = await restore('恢复二');
  assert.notEqual(copy2.id, copy.id);
  assert.equal(store.getCompany().description, '原始数据继续修改');
  assert.equal(resolveActiveDirectory(rootDir), rootDir);
  assert.equal(call('list').length, 3);
  await call('switch', { id: copy.id });
  const restored = open(), saved = restored.store;
  assert.equal(saved.getCompany().description, '第一版');
  assert.equal(saved.getUserProfile().avatarImage, avatarImage);
  assert.equal(saved.getEmployee(employee.id).avatarImage, avatarImage);
  for (const before of policies) {
    const after = saved.getEmployee(before.id);
    assert.deepEqual([after.sandbox, after.approval, after.reviewer], [before.sandbox, before.approval, before.reviewer]);
  }
  assert.equal(saved.getTemplate(imported.key).prompt, '新岗位说明');
  const current = saved.getProject(project.id);
  assert.equal(dirname(current.localDir), join(restored.dataDir, 'projects'));
  assert.deepEqual(readdirSync(current.localDir), []);
  assert.equal(current.allowExternalDownload, true);
  assert.deepEqual(current.grants, {});
  assert.equal(current.members.find(m => m.principalId === 'local:e1').role, 'coordinator');
  assert.deepEqual(saved.listOutgoingLinks(actor), []);
  assert.deepEqual(saved.listJoinedLinks(actor), []);
  assert.match(saved.getMessage(message.messageId).text, /未检查点的中文消息 已隐藏/);
  assert.deepEqual(saved.getMessage(message.messageId).attachments, []);
  assert.equal(restored.runtime.knowledge.list({ scope: 'project', projectId: project.id }, actor)[0].text, '记忆内容');
  assert.equal('employeeIds' in restored.runtime.skillRegistry.get(skill.id,actor),false);
  assert.equal(restored.runtime.skillRegistry.get(skill.id,actor).enabled, false);
  assert.equal(restored.runtime.audit.query({},actor).length, 1);
  assert.equal(restored.runtime.usageLedger.listAttempts().length, 1);
  assert.equal(restored.runtime.business.read({ id: app.id },actor).entries[0].values.actual, 2);
  for (const name of ['secrets.json','team-bindings.sqlite','node-identity.pem','desktop.json']) assert.equal(existsSync(join(restored.dataDir,name)), false);
});

test('cancel, wrong password, truncation, corruption, substitution and invalid imports leave no profile or overwritten backup', async t => {
  const { call, file, state, rootDir, options } = fixture(t);
  state.save = null; state.open = null;
  assert.deepEqual(await call('export', { passphrase }), { canceled: true });
  assert.deepEqual(await call('restore', { passphrase }), { canceled: true });
  state.save = file; state.open = file;
  await call('export', { passphrase });
  const bytes = readFileSync(file);
  await assert.rejects(call('export', { passphrase }), { code: 'profile/exists' });
  assert.deepEqual(readFileSync(file), bytes);
  await assert.rejects(call('restore', { passphrase: 'wrong-password' }), { code: 'profile/invalid' });
  const preview = await call('restore', { passphrase });
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 25] ^= 1;
  writeFileSync(file, corrupt);
  await assert.rejects(call('restore', { passphrase, name: '错包', ticket: preview.ticket }), { code: 'profile/changed' });
  await assert.rejects(call('restore', { passphrase }), { code: 'profile/invalid' });
  writeFileSync(file, bytes.subarray(0,20));
  await assert.rejects(call('restore', { passphrase }), { code: 'profile/invalid' });
  assert.equal(existsSync(join(rootDir,'profiles')), false);
  assert.throws(() => profileSpaces(options).create('失败的导入', path => { writeFileSync(join(path,'partial'),'partial'); throw new Error('error'); }));
  assert.deepEqual(readdirSync(join(rootDir,'profiles')), []);
  assert.equal(call('list').length, 1);
  assert.equal(existsSync(join(rootDir,'profiles.json')), false);
});

test('profile IPC rejects raw paths, injected fields, nonowners and redirection of the active directory', async t => {
  const { options, call, rootDir } = fixture(t);
  assert.throws(() => call('restore', { filename: '/other', passphrase }), { code: 'ipc/invalid-payload' });
  assert.throws(() => call('switch', { id: '../other' }), { code: 'ipc/invalid-payload' });
  assert.throws(() => call('create', { name: '    ' }), { code: 'ipc/invalid-payload' });
  assert.throws(() => profileHandlers({ ...options, actor: { kind: 'local-employee', callerId: 'owner', employeeId: 'steward' } }), { code: 'auth/local-owner-required' });
  const { id } = await call('create', { name: '合成空间' });
  await call('switch', { id });
  const path = join(rootDir,'profiles',id);
  rmSync(path,{recursive:true});
  symlinkSync(rootDir, path, 'junction');
  assert.throws(() => resolveActiveDirectory(rootDir), { code: 'profile/unavailable' });
  writeFileSync(join(rootDir,'profiles.json'), '{broken');
  assert.throws(() => resolveActiveDirectory(rootDir), { code: 'profile/unavailable' });
});

test('meeting backups round-trip 40,000 cues and two million characters and still accept legacy rows', async t => {
  const f = fixture(t);
  f.desktop = createDesktopService(f.options);
  const commands = f.desktop.handlers, roomId = 'private:' + owner + ':steward';
  for (let i = 0; i < 31; i++) f.store.appendMessage({ roomId, text:'决定 ' + i,
    audience:[owner,'local:steward'], visibilityScope:'room_public' }, actor);
  const { sources } = commands['knowledge:compress']({ roomId });
  const meeting = commands['meeting:start']({ roomId, title:'长会议' });
  const text = '字'.repeat(50);
  commands['meeting:append']({ roomId, id:meeting.id, expectedRevision:meeting.revision,
    cues:Array(40000).fill({ source:'unknown', text }) });
  await f.call('export', { passphrase });
  const { rows } = await readBackup({ filename:f.file, passphrase, actor });
  const [record] = rows.meetings;
  assert.equal(record.cues.length, 40000);
  assert.equal(record.cues.at(-1).text, text);
  const copy = profileSpaces(f.options).create('恢复长会议', dir => restoreSnapshot(dir, rows, actor));
  await f.call('switch', { id:copy.id });
  const target = f.open();
  target.desktop = createDesktopService(target.options);
  const after = target.desktop.handlers;
  assert.equal(after['meeting:read']({ roomId, id:meeting.id }).cueCount, 40000);
  assert.deepEqual(after['knowledge:status']({ roomId }).sources, sources);
  const legacy = { ...record, cue_count:1, cues:[{source:'unknown',text,at:0,timed:false}] };
  delete legacy.speaker_names;
  delete legacy.notes;
  assert.equal(portable({ ...rows, meetings:[legacy] }, actor).meetings[0].cues[0].text, text);
});

test('saved internal topics and in-progress or completed meetings reopen, excluding temporary discussions and external or revoked rooms', async t => {
  const f = fixture(t);
  f.desktop = createDesktopService(f.options);
  const commands = f.desktop.handlers;
  t.mock.method(f.runtime.engine,'discuss',async ({text}) => '内部答复 ' + text);
  const roomId = 'private:' + owner + ':steward';
  async function ask(room,title,save) {
    const message = f.store.appendMessage({roomId:room,text:'引用记录',role:'user',audience:[owner,'local:steward'],visibilityScope:'room_public'},actor);
    const topic = await commands['discussion:ask']({roomId:room,requestId:message.messageId,messageIds:[message.messageId],
      employeeIds:['steward'],text:title + ' SYNTHETIC_KEY'});
    if (save) commands['discussion:keep']({roomId:room,topicId:topic.topicId,title});
    return topic;
  }
  const topic = await ask(roomId,'内部问题',true);
  for (let i=2;i<=52;i++) await commands['discussion:ask']({
    roomId,topicId:topic.topicId,requestId:'follow-'+i,messageIds:topic.messageIds,employeeIds:['steward'],text:'追问'+i,
  });
  await ask(roomId,'临时内容',false);
  const external = f.store.createProject({includeSteward:true,name:'协作项目'},actor);
  await ask(external.id,'外部话题',true);
  commands['meeting:start']({roomId:external.id,title:'外部会议'});
  await f.store.setMember(external.id,'human:'+'a'.repeat(64),'member',actor);
  const revoked = f.store.createProject({includeSteward:true,name:'人员变化'},actor);
  await ask(revoked.id,'已失去来源的讨论',true);
  await f.store.setMember(revoked.id,'local:steward',null,actor);
  const meeting = commands['meeting:start']({roomId,title:'内部例会'});
  const input = { id:meeting.id,roomId };
  const partial = commands['meeting:append']({...input,expectedRevision:meeting.revision,
    cues:[{source:'remote',speakerId:'remote-2',text:'确认采用第二版。',at:1250},{source:'local',speakerId:'local-2',text:'本周完成 SYNTHETIC_KEY'}]});
  const named = commands['meeting:renameSpeaker']({roomId,meetingId:partial.id,speakerId:'remote-2',name:'张总'});
  const finished = await commands['meeting:finish']({...input,expectedRevision:named.revision});
  const edited = commands['meeting:update']({...input,expectedRevision:finished.revision,minutes:'核对后的纪要 SYNTHETIC_KEY',notes:'手写笔记 SYNTHETIC_KEY'});
  const draft = commands['meeting:start']({roomId,title:'笔记会议'});
  const notesOnly = commands['meeting:update']({roomId,id:draft.id,expectedRevision:draft.revision,notes:'周五交付'});
  await commands['meeting:finish']({roomId,id:draft.id,expectedRevision:notesOnly.revision});
  const inProgress = commands['meeting:start']({roomId,title:'待补充字幕'});
  const {summary} = await f.call('export',{passphrase});
  assert.equal(summary.topics,1);
  assert.equal(summary.meetings,3);
  const {rows} = await readBackup({filename:f.file,passphrase,actor});
  assert.doesNotMatch(JSON.stringify(rows),/临时内容|外部话题|外部会议|已失去来源的讨论|SYNTHETIC_KEY/);
  assert.throws(() => portable({...rows,meetings:[{...rows.meetings[0],cue_count:-1}]},actor),{code:'profile/invalid'});
  const bad = structuredClone(rows);
  bad.topics[0].body.turns[0].answers[0].employeeId = 'other';
  assert.throws(() => portable(bad,actor),{code:'profile/invalid'});
  const clean = structuredClone(rows);
  clean.topics[0].body.model = {apiKey:'SECRET'};
  clean.meetings.find(row => row.cues.length).cues[0].path = 'SECRET';
  assert.doesNotMatch(JSON.stringify(portable(clean,actor)),/SECRET/);
  const preview = await f.call('restore',{passphrase});
  assert.deepEqual(preview.summary,summary);
  const restored = await f.call('restore',{passphrase,ticket:preview.ticket,name:'保留话题与会议'});
  await f.call('switch',{id:restored.id});
  const target = f.open();
  target.desktop = createDesktopService(target.options);
  const after = target.desktop.handlers;
  const saved = after['discussion:open']({roomId,topicId:topic.topicId});
  assert.deepEqual(saved.messageIds,topic.messageIds);
  assert.equal(saved.turns[0].answers[0].text,'内部答复 内部问题 已隐藏');
  assert.equal(saved.turns.length,52);
  assert.equal(saved.turns.at(-1).answers[0].text,'内部答复 追问52');
  const record = after['meeting:read'](input);
  assert.equal(record.minutes,'核对后的纪要 已隐藏');
  assert.equal(record.generatedBy,null);
  assert.equal(record.notes,'手写笔记 已隐藏');
  const written = after['meeting:read']({roomId,id:draft.id});
  assert.equal(written.notes,'周五交付');
  assert.equal(written.generatedBy,'local');
  assert.equal(written.cueCount,0);
  assert.ok(written.endedAt);
  assert.equal(record.revision,edited.revision);
  assert.equal(record.speakerNames['remote-2'],'张总');
  assert.ok(record.timeline.some(cue => cue.source === 'remote' && cue.at === 1250));
  assert.equal(after['meeting:read']({roomId,id:inProgress.id}).endedAt,null);
  const resumed = after['meeting:append']({roomId,id:inProgress.id,expectedRevision:inProgress.revision,cues:[{source:'local',text:'继续会议'}]});
  assert.equal(resumed.cueCount,1);
});

test('U-169 · 旧库和旧备份中的接力轮数忽略，成员、权限和长记忆不变',async t=>{
  const f=fixture(t);
  const project=f.store.createProject({name:'旧项目',includeSteward:true,sandboxLimit:'read_only',allowExternalDownload:false},actor);
  const db=new DatabaseSync(join(f.dataDir,'workspace.sqlite'));
  try {
    db.prepare("UPDATE projects SET data=json_set(data,'$.maxHops',1,'$.maxConsecutiveTurns',1) WHERE id=?").run(project.id);
    assert.deepEqual(f.store.getProject(project.id),project);
    assert.equal(JSON.parse(db.prepare('SELECT data FROM projects WHERE id=?').get(project.id).data).maxHops,1);
  } finally { db.close(); }
  const text='旧版制度。'.repeat(3000)+'末尾';
  const scope={scope:'project',projectId:project.id};
  f.runtime.knowledge.save({...scope,title:'规则',text},actor);
  const rows=snapshot(f.dataDir,actor);
  assert.ok(!('maxHops' in rows.projects[0]));
  Object.assign(rows.projects[0],{maxHops:1,maxConsecutiveTurns:1});
  const copy=profileSpaces(f.options).create('恢复旧项目',dir=>restoreSnapshot(dir,portable(rows,actor),actor));
  await f.call('switch',{id:copy.id});
  const restored=f.open();
  const actual=restored.store.getProject(project.id);
  assert.deepEqual(actual.members,project.members);
  assert.equal(actual.sandboxLimit,'read_only');
  assert.equal(actual.allowExternalDownload,false);
  assert.ok(!('maxHops' in actual) && !('maxConsecutiveTurns' in actual));
  assert.equal(restored.runtime.knowledge.list(scope,actor)[0].text,text);
});

test('original backup payloads without optional conversation or imported-template fields restore into independent spaces',async t => {
  const f = fixture(t);
  f.store.updateCompany({name:'旧版资料'},actor);
  await f.call('export',{passphrase});
  const {rows} = await readBackup({filename:f.file,passphrase,actor});
  delete rows.meetings; delete rows.topics; delete rows.importedTemplates;
  rows.work=[{title:'旧工作卡',status:'running',history:[],versions:[]}];
  rows.skills.push({id:'work-alignment',source:'builtin',scope:'all',enabled:true,employeeIds:[]});
  rows.templates.push({id:'data-analyst',skillIds:['table-audit','tech-validate']});
  rows.employees[0].skillIds = ['doc-structuring','company-steward'];
  const original = portable(rows,actor);
  assert.equal('work' in original,false);
  assert.equal(rows.work[0].status,'running');
  const copy = profileSpaces(f.options).create('旧版恢复',dir => restoreSnapshot(dir,original,actor));
  await f.call('switch',{id:copy.id});
  const result = f.open();
  assert.equal(result.store.getCompany().name,'旧版资料');
  assert.equal(existsSync(join(result.dataDir,'work.sqlite')),false);
  assert.equal(result.runtime.skillRegistry.get('work-alignment',actor),null);
  assert.equal('skillIds' in result.store.getTemplate('data-analyst'),false);
  assert.equal('skillIds' in result.store.getEmployee('steward'),false);
  assert.equal(existsSync(join(result.dataDir,'topics.sqlite')),false);
  assert.equal(existsSync(join(result.dataDir,'meetings.sqlite')),false);
});
test('migration keeps adopted preferences reversible and preserves the source of a disabled imported skill', async t=>{
  const {runtime,rootDir,store,call,open}=fixture(t);
  const roomId='private:local-owner:owner:steward';
  store.appendMessage({roomId,text:'以后请先说结论。',role:'user',audience:[owner,'local:steward'],visibilityScope:'room_public'},actor);
  const suggestionId='conclusion-first';
  const {entry}=runtime.knowledge.decide({suggestionId,action:'adopt'},room=>store.listMessages(room),actor);
  const file=join(rootDir,'SKILL.md');
  writeFileSync(file,'---\nname: 本机导入示例\ndescription: 用于验证换机来源\n---\n整理示例。');
  const before=runtime.skillRegistry.importFromPath(file,actor);
  await call('export',{passphrase});
  const {ticket}=await call('restore',{passphrase});
  const copy=await call('restore',{ticket,name:'纠偏迁移',passphrase});
  await call('switch',{id:copy.id});
  const restored=open(), knowledge=restored.runtime.knowledge;
  const visible=room=>restored.store.listMessages(room);
  const {active,pending}=knowledge.suggestions(visible,actor);
  assert.equal(active.length,1);assert.equal(active[0].entryId,entry.id);
  assert.equal(active[0].sources.length,1);assert.equal(pending.length,0);
  knowledge.decide({suggestionId,action:'rollback'},visible,actor);
  assert.deepEqual(knowledge.list({scope:'personal'},actor),[]);
  assert.deepEqual(knowledge.suggestions(visible,actor),{active:[],pending:[]});
  const after=restored.runtime.skillRegistry.get(before.id,actor);
  assert.equal(after.source,'imported');assert.equal(after.enabled,false);
});
test('restoring a snapshot retains permanent entries, minutes format and directory-specific file history', async t => {
  const f = fixture(t);
  f.desktop = createDesktopService(f.options);
  const project = f.store.createProject({ name:'交付', workspaceDir:join(dirname(f.rootDir),'original') },actor);
  const projectId = project.id, options = { projectId, actor };
  f.runtime.knowledge.save({scope:'company',title:'前台',text:'在东门'}, actor, true);
  const privateRules = f.runtime.knowledge.updateCommunication({expectedRevision:1, text:'沿用已核实的内部表达口径。', enabled:false},actor);
  const format = '依次列出结论、负责人、日期';
  f.desktop.handlers['preferences:save']({ meetingMinutesFormat: format });
  await f.desktop.handlers['project:createDeliverable']({projectId, relPath:'报告.md', text:'交付原件', uploadId:'receipt'});
  await f.runtime.fileGateway.importProjectFile({...options,relPath:'记录.txt',data:Buffer.from('导入原件')});
  const history = f.runtime.fileGateway.projectFileHistory(options);
  assert.deepEqual(history.map(row => row.imported), [true,false]);
  await f.desktop.handlers['profile:export']({passphrase});
  const { rows } = await readBackup({filename:f.file,passphrase,actor});
  assert.doesNotMatch(JSON.stringify(rows), /交付原件|导入原件|original|receipt/);
  const copy = profileSpaces(f.options).create('恢复', dir => restoreSnapshot(dir, rows, actor));
  await f.call('switch', {id:copy.id});
  const restored = f.open();
  assert.equal(restored.store.getMeetingMinutesFormat(), format);
  restored.runtime.knowledge.initialize(actor);
  assert.deepEqual(restored.runtime.knowledge.communication(actor), privateRules);
  assert.equal(restored.runtime.knowledge.library(actor).indexable, 0);
  assert.deepEqual(restored.runtime.fileGateway.projectFileHistory(options), []);
  await restored.store.updateProject(projectId,{workspaceDir:project.localDir},actor);
  assert.deepEqual(restored.runtime.fileGateway.projectFileHistory(options), history);
  delete rows.uploads;
  delete rows.knowledge[0].permanent;
  delete rows.preferences.meetingMinutesFormat;
  const legacy = portable(rows, actor);
  assert.equal(legacy.knowledge[0].permanent,0);
  assert.deepEqual(legacy.uploads,[]);
  assert.deepEqual(legacy.preferences,{});
});

test('long timed subtitle parts survive backups and reimport once with or without legacy part numbers', async t => {
  const f = fixture(t);
  f.desktop = createDesktopService(f.options);
  const roomId = 'private:' + owner + ':steward';
  const { id } = f.desktop.handlers['meeting:start']({roomId,title:'字幕'});
  const input = { roomId, id, cues:[{source:'remote',at:120,text:'同'.repeat(4100)}] };
  const { revision, added } = f.desktop.handlers['meeting:append']({...input,expectedRevision:1});
  assert.equal(added,3);
  const rows = snapshot(f.dataDir,actor);
  assert.deepEqual(rows.meetings[0].cues.map(c => c.part),[0,1,2]);
  for (const legacy of [false,true]) {
    if (legacy) for (const cue of rows.meetings[0].cues) delete cue.part;
    const copy = profileSpaces(f.options).create('字幕' + legacy,dir => restoreSnapshot(dir,portable(rows,actor),actor));
    await f.call('switch',{id:copy.id});
    const restored = f.open();
    restored.desktop = createDesktopService(restored.options);
    assert.equal(restored.desktop.handlers['meeting:append']({...input,expectedRevision:revision}).added,0);
    await restored.call('switch',{id:'default'});
  }
});

test('preferences migrate only commands and pins that point to retained work',async t=>{
  const f=fixture(t);f.desktop=createDesktopService(f.options);
  const {id:roomId}=f.store.createProject({name:'核对'},actor);
  const {messageId}=f.store.appendMessage({roomId,text:'复核决定',role:'user',audience:[owner,'local:steward'],visibilityScope:'room_public'},actor);
  const quickCommands=[{name:'复核',text:'请按实际数据复核。'}];
  await f.desktop.handlers['preferences:save']({quickCommands,pinnedMessages:[{roomId,messageIds:[messageId,'absent']}],
    pinnedRoomKeys:['employee:steward','peer:old','project:'+roomId],theme:'dark'});
  await f.desktop.handlers['profile:export']({passphrase});
  const {ticket}=await f.call('restore',{passphrase});
  const {id}=await f.call('restore',{ticket,name:'保留快捷操作',passphrase});
  await f.call('switch',{id});
  const target=f.open();
  const persisted=JSON.parse(readFileSync(join(target.dataDir,'desktop.json'),'utf8'));
  assert.deepEqual(persisted,{preferences:{quickCommands,pinnedMessages:[{roomId,messageIds:[messageId]}],pinnedRoomKeys:['employee:steward','project:'+roomId]}});
  target.desktop=createDesktopService(target.options);
  assert.deepEqual(target.desktop.handlers['runtime:bootstrap']().preferences.quickCommands,quickCommands);
  assert.deepEqual(target.desktop.handlers['runtime:bootstrap']().providerAccounts,[]);
});

test('local space labels survive restart independently of company names and cannot collide', async t => {
  const f=fixture(t);
  const other=await f.call('create',{name:'第二空间'});
  await f.call('rename',{id:'default',name:'第一空间'});
  f.store.updateCompany({name:'公司对外名称'},actor);
  await assert.rejects(f.call('rename',{id:other.id,name:' 第一空间 '}),/profile\/duplicate/);
  const reopened=f.open();
  assert.deepEqual(reopened.call('list').map(item=>item.name),['第一空间','第二空间']);
  assert.equal(reopened.store.getCompany().name,'公司对外名称');
});

test('a rejected working directory is never persisted or selected on next startup', async t => {
  const f=fixture(t);
  const service=f.desktop=createDesktopService(f.options);
  await service.handlers['preferences:save']({theme:'light'});
  const file=join(f.rootDir,'desktop.json');
  const before=readFileSync(file,'utf8'), previous=f.store.defaultProjectsRoot;
  const other=await f.call('create',{name:'隔离目录'});
  assert.throws(()=>service.handlers['preferences:save']({defaultWorkDir:join(f.rootDir,'profiles',other.id)}),/file\/protected-path/);
  assert.equal(f.store.defaultProjectsRoot,previous);
  assert.equal(readFileSync(file,'utf8'),before);
  const reopened=f.open();
  reopened.desktop=createDesktopService(reopened.options);
  assert.equal(reopened.store.defaultProjectsRoot,previous);
});

test('旧库会话记忆保留在原库，旧备份可恢复且不把旧记录引入当前知识库',t=>{
  const f = fixture(t);
  const project = f.store.createProject({name:'原项目',includeSteward:true},actor);
  const db = new DatabaseSync(join(f.dataDir,'workspace.sqlite'));
  try {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memories'").get(),undefined);
    db.exec("CREATE TABLE memories (id TEXT PRIMARY KEY,room_id TEXT,data TEXT); UPDATE projects SET data=json_remove(data,'$.coordinationMode'); UPDATE employees SET data=json_remove(data,'$.status')");
    const legacy = {id:'old',roomId:project.id,text:'旧会话正文',audience:[owner],visibilityScope:'room_public'};
    db.prepare('INSERT INTO memories VALUES(?,?,?)').run('old',project.id,JSON.stringify(legacy));
    f.store.initialize(actor);
    assert.equal(f.store.getEmployee('steward').status,'active');
    assert.equal(f.store.getProject(project.id).coordinationMode,'coordinator_summary');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n,1);
    const rows = portable({...snapshot(f.dataDir,actor,undefined,f.runtime),memories:[legacy]},actor);
    assert.doesNotMatch(JSON.stringify(rows),/旧会话正文/);
    const restored=mkdtempSync(join(f.rootDir,'restored-'));
    restoreSnapshot(restored,rows,actor);
    const knowledge = new DatabaseSync(join(restored,'knowledge.sqlite'),{readOnly:true});
    try { assert.equal(knowledge.prepare('SELECT COUNT(*) AS n FROM knowledge_entries').get().n,0); }
    finally {knowledge.close();}
  } finally {db.close();}
});

test('U-137 · upgrade and second launch remove only the obsolete journal and never replay legacy entries',async t=>{
  const f=fixture(t),roomId='private:'+owner+':steward';
  const prior=f.store.appendMessage({roomId,text:'原会话交付内容',role:'user',audience:[owner,'local:steward']},actor);
  await f.runtime.close();
  const file=join(f.dataDir,'work.sqlite'),db=new DatabaseSync(file);
  db.exec('CREATE TABLE work(id TEXT PRIMARY KEY,data TEXT);');
  for (const status of ['running','completed','archived']) db.prepare('INSERT INTO work VALUES(?,?)').run(status,JSON.stringify({status,origin:prior.messageId}));
  db.close();
  const backup=join(f.dataDir,'旧备份副本');
  const data=readFileSync(file);writeFileSync(backup,data);
  for (let n=0;n<2;n++) {
    const next=f.open();
    next.runtime.initialize(actor);
    assert.equal(existsSync(file),false);
    assert.equal(next.store.listMessages(roomId).length,1);
    assert.equal(next.store.getMessage(prior.messageId).text,prior.text);
    assert.equal(next.runtime.usageLedger.listAttempts().length,0);
    assert.deepEqual(readFileSync(backup),data);
    f.state.save=join(f.dataDir,'after-'+n+'.crewlink-backup');
    const receipt=await next.call('export',{passphrase});
    assert.ok(!Object.hasOwn(receipt.summary,'work'));
    await next.runtime.close();
  }
});

test('chunked backups exceed 250000 rows and 64 MiB, reject a missing middle block and restore into a separate space', async t=>{
  const f=fixture(t);
  const app=f.runtime.business.publish({version:0,config:businessTemplate('custom')},actor);
  const db=new DatabaseSync(join(f.dataDir,'business.sqlite'));
  try {
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<250001)
      INSERT INTO entries SELECT 'row-'||i,?,'base',i,json_object('code',CAST(i AS TEXT),'title',?),'{}',1,'active',1,NULL FROM n`)
      .run(app.id,'隔离记录'.repeat(10));
  } finally { db.close(); }
  const {summary}=await f.call('export',{passphrase});
  assert.equal(summary.entries,250001);
  const bytes=readFileSync(f.file);
  assert.ok(bytes.length>64*1024*1024);
  const gap=join(f.rootDir,'gap.crewlink-backup');
  writeFileSync(gap,Buffer.concat([bytes.subarray(0,1024*1024),bytes.subarray(2*1024*1024)]));
  await assert.rejects(readBackup({filename:gap,passphrase,actor}),{code:'profile/invalid'});
  const {rows}=await readBackup({filename:f.file,passphrase,actor});
  const copy=profileSpaces(f.options).create('大表恢复',dir=>restoreSnapshot(dir,rows,actor));
  assert.notEqual(copy.id,(await f.call('list')).find(p=>p.current).id);
  const restored=new DatabaseSync(join(f.rootDir,'profiles',copy.id,'business.sqlite'),{readOnly:true});
  try {
    assert.equal(restored.prepare('SELECT count(*) n FROM entries').get().n,250001);
    assert.equal(JSON.parse(restored.prepare("SELECT payload FROM entries WHERE id='row-250001'").get().payload).code,'250001');
  } finally { restored.close(); }
});

test('U-205 · 备份还原保留自动来源、关闭状态和游标，不将自动偏好误作常驻规则', async t => {
  const f = fixture(t), {knowledge} = f.runtime;
  knowledge.initialize(actor);
  const roomId = 'private:' + owner + ':steward';
  const {seq} = f.store.appendMessage({text:'每月整理简报。',roomId,audience:[owner],visibilityScope:'owner_only'},actor);
  const [entry] = knowledge.mergeAuto({roomId,roomName:'管家',throughSeq:seq,entries:[
    {scope:'personal',title:'月度简报偏好',text:'每月第一天整理简报。'},
  ]},actor);
  for (const extra of [{forwarded:true},{external:true},{audience:[owner,'human:'+'a'.repeat(64)]}])
    f.store.appendMessage({text:'不得作为本地证据',roomId,audience:[owner],visibilityScope:'room_public',...extra},actor);
  const project = f.store.createProject({name:'跨公司协作'},actor);
  await f.store.setMember(project.id,'human:'+'a'.repeat(64),'member',actor);
  f.store.appendMessage({text:'原外部项目历史',roomId:project.id,audience:[owner],visibilityScope:'room_public'},actor);
  knowledge.configureAutoMemory({enabled:false},actor);
  await f.call('export',{passphrase});
  const {rows} = await readBackup({filename:f.file,passphrase,actor});
  const copy = profileSpaces(f.options).create('自动记忆恢复',dir => restoreSnapshot(dir,rows,actor));
  await f.call('switch',{id:copy.id});
  const {runtime,store} = f.open();
  const restored = runtime.knowledge;
  restored.initialize(actor);
  for (const room of [roomId,project.id])
    assert.deepEqual(store.memoryPage(room,0,store.latestMessageSequence(),0,actor),[]);
  assert.equal(restored.autoMemory(actor).enabled,false);
  assert.equal(restored.autoMemoryCursor(roomId,actor),seq);
  assert.equal(rows.knowledge.find(row => row.id===entry.id).source_seq,seq);
  assert.deepEqual(restored.list({scope:'personal'},actor),[entry]);
  assert.equal(restored.library(actor).indexable,1);
  delete rows.autoMemory;
  delete rows.autoCursors;
  const legacy = portable(rows,actor);
  assert.deepEqual(legacy.autoMemory,[]);
  assert.equal(legacy.autoCursors.find(row => row.room_id===roomId).through_seq,store.latestMessageSeq(roomId));
});
