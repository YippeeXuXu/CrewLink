import './helpers/partner-memory.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createNodeIdentity } from '../packages/core/contracts/actor.mjs';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { partnerRoutes, PARTNER_SCHEMAS } from '../electron/partner-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';
import { joinedMembers } from '../apps/desktop/joined-members.js';
import { hostMentionMembers } from '../packages/shared/project-mentions.js';

const actor = {kind:'local-owner',callerId:'owner'};
const owner = 'local-owner:owner';
function side(t, label, onChanged) {
  const dataDir = mkdtempSync(join(tmpdir(),'crewlink-u210-'));
  const runtime = createCrewLinkRuntime({dataDir,secretService:{get:() => 'test-key'}});
  runtime.initialize(actor);
  const store = runtime.workspaceStore;
  store.setDefaultProjectsRoot(join(dataDir,'projects'),actor);
  store.updateUserProfile({displayName:label},actor);
  const key = generateKeyPairSync('ed25519').privateKey;
  writeFileSync(join(dataDir,'node-identity.pem'),key.export({format:'pem',type:'pkcs8'}),{mode:0o600});
  const identity = createNodeIdentity(createPublicKey(key).export({format:'pem',type:'spki'}));
  store.configureNodeIdentity(identity,actor);
  const routes = partnerRoutes({runtime,dataDir,identity,actor,loopback:true,onChanged});
  t.after(async () => {
    await routes.close();
    await runtime.close();
    rmSync(dataDir,{recursive:true,force:true});
  });
  const call = (method,input = {}) => {
    const key = 'partner:' + method;
    return routes.handlers[key](validateSchema(input,PARTNER_SCHEMAS[key]));
  };
  const send = (roomId,text,patch = {}) => store.appendMessage({roomId,text,
    visibilityScope:'room_public', audience:store.getProject(roomId).members.map(m => m.principalId),...patch},actor);
  return {store,routes,call,send,runtime,dataDir,nodeId:identity.nodeId};
}

test('U-213 · 再次使用项目码带入员工后，双方成员栏与提及列表保留各自同 ID 的员工', async t => {
  const host = side(t,'发起人'), guest = side(t,'来宾');
  const room = host.store.createProject({name:'协作群',includeSteward:true},actor);
  guest.store.updateEmployee('steward',{name:'来宾管家'},actor);
  const invite = host.store.createInvite({kind:'project_group',projectId:room.id,accessLevel:'participate',
    ticket:await host.routes.ticket()},actor);
  const payload = guest.store.invitePayload(invite.inviteCode,actor);
  const initial = await guest.routes.joinRemote(payload,[]);
  await assert.rejects(guest.routes.joinRemote({...payload,secret:'0'.repeat(64)},['steward']));
  assert.equal(host.store.getProject(room.id).members.length,3);
  const joined = await guest.routes.joinRemote(payload,['steward']);
  assert.equal(joined.id,initial.id);
  assert.deepEqual((await guest.routes.joinRemote(payload)).broughtEmployeeIdsJson,['steward']);
  const left = host.store.getProject(room.id), right = guest.store.getProject(joined.roomId);
  host.routes.decorateMembers([left]);
  const a = hostMentionMembers(left,host.store.listEmployees());
  const b = joinedMembers(right,joined,guest.store.listEmployees(),guest.store.getUserProfile());
  for (const [project, mentions, node, name] of [[left,a,guest.nodeId,'来宾管家'],[right,b,host.nodeId,'默认管家']]) {
    const id = 'peer:' + node + ':steward';
    assert.equal(project.members.length,4);
    assert.equal(project.members.find(m => m.principalId === id).name,name);
    assert.equal(mentions.find(m => m.id === id).name,name);
    assert.equal(mentions.find(m => m.id === id).callable,project === right);
    assert.ok(mentions.some(m => m.id === 'steward'));
  }
});

test('U-213 · 传统直连增减和改名仅在新名册可以回读后通知加入方刷新，不依赖新消息', async t => {
  const host = side(t,'发起人'), snapshots = [];
  const guest = side(t,'加入方',id => {
    const room = guest.store.getProject(id);
    guest.routes.decorateMembers([room]);
    snapshots.push(room.members.filter(m => m.principalId.startsWith('peer:')).map(m => m.name));
  });
  const projectId = host.store.createProject({name:'项目',includeSteward:true},actor).id;
  const roomId = guest.store.createProject({name:'本地项目'},actor).id;
  const invite = await host.call('invite',{projectId,employeeIds:[],allowEmployees:true,
    expiresAt:Date.now()+60000,maxUses:1,access:'participate'});
  const {id} = await guest.call('join',{code:invite.code,projectId:roomId,employeeIds:[],allowEmployees:true});
  assert.deepEqual(snapshots.at(-1),['默认管家']);
  snapshots.length = 0;
  host.store.updateEmployee('steward',{name:'新名字'},actor);
  await guest.call('sync',{id});
  await host.store.setMember(projectId,'local:steward',null,actor);
  await guest.call('sync',{id});
  await host.store.setMember(projectId,'local:steward','executor',actor);
  await guest.call('sync',{id});
  await guest.call('sync',{id});
  assert.deepEqual(snapshots,[['新名字'],[],['新名字']]);
});

test('U-210 双端工作区与真实协议握手（内存传输）· 预览、分页历史、随行员工同权、动态撤回和退群',async t => {
  const host = side(t,'发起人'), guest = side(t,'来访者');
  const ids = Array.from({length:5},(_,i) => 'staff-' + i);
  for (const id of ids) host.store.createEmployee({id,name:'员工' + id,role:'助教',persona:'不可见提示词'},actor);
  guest.store.createEmployee({id:'reader',name:'小读',role:'编辑'},actor);
  const {id:roomId} = host.store.createProject({name:'学习群',memberIds:ids,includeSteward:true},actor);
  for (let n=0;n<40;n++) host.send(roomId,'学习笔记' + n,{thinking:'不可见推理',process:[{value:'不可见工具'}]});
  host.send(roomId,'不可见小圈子',{audience:[owner]});
  host.send(roomId,'不可见个人',{visibilityScope:'owner_only'});
  host.send(roomId,'不可见文件',{visibilityScope:'file_read_required',fileIds:[roomId]});
  host.send(roomId,'公开正文 /Users/test/private.txt token=不可见密钥',{
    attachments:[{id:'不可见标识',name:'资料.pdf',path:'/tmp/不可见文件'}]});
  const invite = host.store.createInvite({kind:'project_group',projectId:roomId,accessLevel:'coordinate',
    ticket:await host.routes.ticket(),shareHistory:true},actor);
  const payload = guest.store.invitePayload(invite.inviteCode,actor);
  await assert.rejects(guest.routes.previewRemote({...payload,secret:'0'.repeat(64)}));
  const preview = await guest.routes.previewRemote(payload);
  assert.equal(preview.members.length,7);
  assert.equal(preview.members.filter(m => m.assignable).length,6);
  assert.doesNotMatch(JSON.stringify(preview),/不可见|学习笔记|secret|ticket/);
  assert.equal(host.store.getProject(roomId).members.length,7);
  const joined = await guest.routes.joinRemote(payload,[]);
  const messages = () => guest.store.listMessages(joined.roomId);
  const roster = () => guest.store.getProject(joined.roomId).members;
  const sync = () => guest.routes.ensureRemote(joined.id);
  assert.equal(roster().length,8);
  assert.equal(roster().some(m => m.principalId === 'local:steward'),false);
  assert.equal(messages().filter(m => m.text.startsWith('学习笔记')).length,40);
  assert.doesNotMatch(JSON.stringify(messages()),/不可见|private.txt/);
  assert.equal(messages().filter(m => m.systemEvent === 'member_joined').length,1);
  await guest.routes.setRemoteEmployees(joined.id,['reader','steward']);
  assert.equal(roster().length,10);
  assert.equal(host.store.getProject(roomId).members.length,10);
  for (const {store,room} of [{store:host.store,room:roomId},{store:guest.store,room:joined.roomId}])
    assert.equal(store.listMessages(room).filter(m => m.systemEvent === 'member_joined').length,2);
  await assert.rejects(guest.routes.setRemoteEmployees(joined.id,['staff-0']));
  await assert.rejects(guest.store.setMember(joined.roomId,'human:' + host.nodeId,null,actor));
  await host.store.updateProject(roomId,{allowExternalDownload:true},actor);
  await sync();
  assert.match(JSON.stringify(messages()),/资料.pdf/);
  await host.store.updateProject(roomId,{allowExternalDownload:false},actor);
  await sync();
  assert.match(JSON.stringify(messages()),/资料.pdf/);
  assert.equal(messages().find(m=>m.attachments.length).attachments[0].transferStatus,'restricted');
  const human = 'human:' + guest.nodeId, peer = 'peer:' + guest.nodeId + ':reader';
  for (const accessLevel of ['coordinate','participate','read_only']) {
    await host.store.updateInviteGrant({linkId:invite.id,accessLevel,shareHistory:false},actor);
    await sync();
    assert.deepEqual(host.store.capabilities(roomId,human),host.store.capabilities(roomId,peer));
    const cap = guest.store.capabilities(joined.roomId,owner);
    assert.deepEqual(cap,guest.store.capabilities(joined.roomId,'local:reader'));
    assert.equal(cap.canChat,accessLevel !== 'read_only');
    assert.equal(cap.canInvokeEmployees,accessLevel !== 'read_only');
    assert.equal(cap.allowExternalDownload,false);
    assert.equal(roster().filter(m => m.assignable).length,accessLevel !== 'read_only' ? 6 : 0);
    if (accessLevel === 'read_only') await assert.rejects(guest.routes.assignRemote(joined.id,
      ['peer:' + host.nodeId + ':steward'],'不应执行','reader'));
    guest.send(joined.roomId,'读者发言' + accessLevel,{authorPrincipalId:'local:reader',role:'assistant'});
    await sync();
    assert.equal(host.store.listMessages(roomId).some(m => m.text === '读者发言' + accessLevel),cap.canChat);
  }
  assert.doesNotMatch(JSON.stringify(messages()),/学习笔记/);
  await guest.routes.setRemoteEmployees(joined.id,['reader']);
  assert.equal(roster().length,9);
  assert.equal(guest.store.capabilities(joined.roomId,'local:steward').roomIds.length,0);
  await guest.call('pause');
  assert.equal(guest.store.listJoinedLinks(actor)[0].connectionStatus,'offline');
  assert.equal(guest.store.capabilities(joined.roomId,owner).roomIds.length,0);
  guest.store.updateEmployee('reader',{status:'disabled'},actor);
  await host.store.updateInviteGrant({linkId:invite.id,accessLevel:'coordinate'},actor);
  await guest.call('resume');
  await sync();
  assert.equal(guest.store.listJoinedLinks(actor)[0].connectionStatus,'connected');
  assert.equal(guest.store.capabilities(joined.roomId,owner).canInvokeEmployees,true);
  assert.equal(roster().length,8);
  assert.equal(host.store.capabilities(roomId,peer).roomIds.length,0);
  assert.equal(host.store.listMessages(roomId).some(m => m.text === '读者发言read_only'),false);
  await guest.routes.leaveRemote(joined.id);
  assert.equal(guest.store.listJoinedLinks(actor).length,0);
  assert.equal(host.store.getProject(roomId).members.length,7);
});

test('U-210 传统直连（内存传输）· 预览不消耗限额，默认无历史，授权变更后补收或收回，撤权拒绝通信',async t => {
  const host = side(t,'发起人'), guest = side(t,'加入方');
  const projectId = host.store.createProject({name:'作业群',includeSteward:true},actor).id;
  const room = guest.store.createProject({name:'本机项目',includeSteward:true},actor).id;
  host.send(projectId,'历史一');
  const invite = await host.call('invite',{projectId,employeeIds:[],allowEmployees:true,
    expiresAt:Date.now()+60000,maxUses:1,access:'read_only'});
  const preview = await guest.call('preview',{code:invite.code});
  assert.equal(preview.members.length,2);
  assert.equal(preview.shareHistory,false);
  assert.equal(preview.historyScope,'none');
  assert.equal((await host.call('state')).invites[0].uses,0);
  const {id} = await guest.call('join',{code:invite.code,projectId:room,employeeIds:[],allowEmployees:true});
  await guest.call('setEmployees',{id,employeeIds:['steward']});
  const peer = 'peer:' + guest.nodeId + ':steward';
  assert.equal(host.store.capabilities(projectId,peer).canChat,false);
  const snapshot = host.store.getProject(projectId);
  host.routes.decorateMembers([snapshot]);
  const employee = snapshot.members.find(m => m.principalId === peer);
  assert.equal(employee.name,guest.store.getEmployee('steward').name);
  assert.equal(employee.partnerName,'加入方');
  assert.equal(employee.assignable,false);
  assert.equal(employee.accessLevel,'read_only');
  guest.store.updateUserProfile({displayName:'来访伙伴'},actor);
  guest.store.updateEmployee('steward',{name:'随行管家'},actor);
  await guest.call('sync',{id});
  const renamed = host.store.getProject(projectId);
  host.routes.decorateMembers([renamed]);
  assert.equal(renamed.members.find(m => m.principalId === peer).name,'随行管家');
  assert.equal(renamed.members.find(m => m.principalId === peer).partnerName,'来访伙伴');
  const history = () => guest.store.listMessages(room).filter(m => m.text === '历史一');
  for (const shareHistory of [false,true,false,true]) {
    await host.call('updateAccess',{inviteId:invite.id,access:'participate',shareHistory});
    await guest.call('sync',{id});
    assert.equal(history().length,Number(shareHistory));
  }
  const device = (await host.call('state')).links[0];
  await host.call('updateAccess',{linkId:device.id,access:'read_only'});
  await host.call('updateAccess',{inviteId:invite.id,shareHistory:false});
  await guest.call('sync',{id});
  assert.equal(history().length,0);
  assert.equal(host.store.capabilities(projectId,peer).canChat,false);
  assert.equal((await guest.call('state')).links[0].access,'read_only');
  await guest.call('setEmployees',{id,employeeIds:[]});
  assert.equal(host.store.capabilities(projectId,peer).roomIds.length,0);
  await host.call('revoke',{id:invite.id});
  await assert.rejects(guest.call('sync',{id}));
  assert.equal(host.store.capabilities(projectId,'human:' + guest.nodeId).roomIds.length,0);
});

test('U-210 · 跨设备码先按可公开正文筛选，再取入群前最新 30 条，重连改档保留新消息',async t => {
  const host = side(t,'发起人'), guest = side(t,'加入方');
  const projectId = host.store.createProject({name:'资料群',includeSteward:true},actor).id;
  const room = guest.store.createProject({name:'接收群',includeSteward:true},actor).id;
  const notes = Array.from({length:43},(_,i) => '笔记' + (i+1));
  for (const [i,text] of notes.entries()) {
    host.send(projectId,text + '<think>内部推理</think>', i % 2
      ? {role:'assistant',authorPrincipalId:'local:steward',toolCalls:[{name:'内部操作'}]} : {});
    if (i % 3 === 0) host.send(projectId,'限本人',{audience:[owner]});
  }
  host.send(projectId,'<tool_result>内部操作</tool_result>');
  host.send(projectId,'限定文件',{visibilityScope:'file_read_required',fileIds:[projectId]});
  host.send(projectId,'私密笔记',{visibilityScope:'owner_only'});
  const options = {projectId,employeeIds:['steward'],allowEmployees:true,expiresAt:Date.now()+60000,
    maxUses:1,access:'participate',historyScope:'recent_30'};
  assert.throws(() => host.call('invite',{...options,historyScope:'recent_31'}),{code:'ipc/invalid-payload'});
  const invite = await host.call('invite',options);
  assert.equal((await guest.call('preview',{code:invite.code})).historyScope,'recent_30');
  const {id} = await guest.call('join',{code:invite.code,projectId:room,employeeIds:[],allowEmployees:true});
  const check = async (scope,expected,newCount) => {
    await guest.call('sync',{id});
    const rows = guest.store.listMessages(room);
    assert.deepEqual(rows.filter(m => !m.systemEvent && m.text !== '入群之后').map(m => m.text),expected);
    assert.equal(rows.filter(m => m.text === '入群之后').length,newCount);
    assert.doesNotMatch(JSON.stringify(rows),/内部推理|内部操作|限定文件|限本人|私密笔记/);
    assert.equal((await guest.call('state')).links[0].historyScope,scope);
  };
  await check('recent_30',notes.slice(-30),0);
  host.send(projectId,'入群之后');
  await check('recent_30',notes.slice(-30),1);
  await host.call('updateAccess',{inviteId:invite.id,historyScope:'all'});
  await check('all',notes,1);
  await guest.call('pause');
  await host.call('updateAccess',{inviteId:invite.id,historyScope:'recent_30'});
  await guest.call('resume');
  await check('recent_30',notes.slice(-30),1);
  const device = (await host.call('state')).links[0];
  await host.call('updateAccess',{linkId:device.id,historyScope:'none'});
  await check('none',[],1);
  assert.equal((await host.call('state')).invites[0].historyScope,'recent_30');
});

test('U-210 工作区联结撤销或移除即断开，另一邀请不能复活同节点早先的历史授权', async t => {
  const host = side(t,'发起人'), guest = side(t,'来访者');
  const projectId = host.store.createProject({name:'外部项目',includeSteward:true},actor).id;
  host.send(projectId,'绝密历史');
  const ticket = await host.routes.ticket();
  const issue = shareHistory => host.store.createInvite({kind:'project_group',projectId,ticket,
    accessLevel:shareHistory ? 'coordinate':'read_only',shareHistory},actor);
  const first = issue(true), second = issue(false);
  const original = host.store.invitePayload(first.inviteCode,actor);
  const before = await guest.routes.joinRemote(original,['steward']);
  const peerId = host.store.listOutgoingLinks(actor).find(i => i.id === first.id).joinedPeersJson[0].id;
  await host.store.removePeer({linkId:first.id,peerId},actor);
  const after = await guest.routes.joinRemote(host.store.invitePayload(second.inviteCode,actor),['steward']);
  await assert.rejects(guest.routes.ensureRemote(before.id));
  await assert.rejects(guest.routes.previewRemote(original));
  assert.equal(guest.store.getProject(before.roomId).status,'archived');
  assert.equal(guest.store.capabilities(before.roomId,'local:steward').canChat,false);
  assert.doesNotMatch(JSON.stringify(guest.store.listMessages(before.roomId)),/绝密历史/);
  assert.doesNotMatch(JSON.stringify(guest.store.listMessages(after.roomId)),/绝密历史/);
  assert.equal(guest.store.capabilities(after.roomId,owner).canChat,false);
  assert.equal(host.store.capabilities(projectId,'human:' + guest.nodeId).roomIds.length,1);
  await host.store.revokeInvite({linkId:second.id},actor);
  await assert.rejects(guest.routes.ensureRemote(after.id));
  assert.equal(guest.store.listJoinedLinks(actor).length,0);
  assert.equal(host.store.capabilities(projectId,'peer:' + guest.nodeId + ':steward').roomIds.length,0);
});

test('U-216 · 拒绝越界文件名、超限、损坏摘要及跨房间缓存引用',async t => {
  const {partnerFiles,manifest} = await import('../packages/p2p/partner-attachments.mjs');
  const {createHash} = await import('node:crypto');
  const sha256 = createHash('sha256').update('good').digest('hex');
  const meta = {name:'资料.txt',size:4,sha256};
  for (const patch of [{name:'../x'},{name:'dir\\x'},{name:'/tmp/x'},{name:'C:secret'},
    {size:50*1024*1024+1},{size:-1},{sha256:'bad'}])
    assert.throws(()=>partnerFiles([{...meta,...patch}],true),{code:'auth/file-access-denied'});
  assert.throws(()=>partnerFiles(Array(31).fill(meta),true));
  assert.deepEqual(manifest({text:'请查看 `deliverables/资料.txt`',attachments:[],role:'assistant',authorPrincipalId:'local:steward',
    process:['read_project_file','write_local_file'].map(toolName=>({toolName,result:{details:{...meta,relPath:'deliverables/资料.txt'}}}))},v=>v),[]);
  const host = side(t,'主机'), guest = side(t,'伙伴');
  const projectId = host.store.createProject({name:'资料'},actor).id;
  const link = host.store.createInvite({projectId,kind:'project_group',ticket:await host.routes.ticket()},actor);
  const joined = await guest.routes.joinRemote(guest.store.invitePayload(link.inviteCode,actor));
  const doc = await host.runtime.attachments.stageMarkdown(projectId,'good',actor);
  host.send(projectId,'校验前可见',{attachments:[doc]});
  t.mock.method(host.runtime.attachments,'partnerBytes',async ()=>Buffer.from('evil'));
  await guest.call('sync',{id:joined.id});
  const received = () => guest.store.listMessages(joined.roomId).find(m=>m.text==='校验前可见').attachments[0];
  for (let i=0;i<150 && received().transferStatus==='pending';i++) await new Promise(r=>setTimeout(r,10));
  assert.equal(received().transferStatus,'unavailable');
  assert.throws(()=>guest.runtime.attachments.get(joined.roomId,received().id));
  assert.throws(()=>host.runtime.attachments.get(joined.roomId,doc.id));
});
