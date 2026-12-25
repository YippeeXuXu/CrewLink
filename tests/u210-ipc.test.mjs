import iroh from './helpers/partner-memory.mjs';
import native from '@number0/iroh';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createDesktopService, DESKTOP_ACTOR as owner } from '../electron/desktop-service.mjs';
import { IpcRouter, registerDesktopRoutes } from '../electron/ipc-router.mjs';

async function desktop(t,label,partnerLoopback = true) {
  const dataDir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'invite-'));
  const secretService = {has:() => true, get:() => 'fake-credential-210'};
  const requests = [], steps = [];
  const runtime = createCrewLinkRuntime({dataDir,secretService,streamFn(model, context) {
    requests.push(context);
    const stream = new AssistantMessageEventStream(), call = steps.shift();
    const reason = call ? 'toolUse' : 'stop';
    const message = {role:'assistant',api:model.api,model:model.id,provider:model.provider,
      stopReason:reason,timestamp:Date.now(),usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
      content:call ? [{type:'toolCall',name:'assign_partner',arguments:call,id:'assign-one'}] :
        [{type:'thinking',thinking:'禁止跨端传输'}, {type:'text',text:label + '已完成'}]};
    queueMicrotask(() => stream.push({type:'done',reason,message}));
    return stream;
  }});
  const clipboard = {text:''}, events = [];
  const service = createDesktopService({dataDir,runtime,secretService,partnerLoopback,readClipboardText:() => clipboard.text});
  const unsubscribe = service.subscribe(e => events.push(e));
  t.after(async () => { unsubscribe(); await service.close(); await runtime.close(); rmSync(dataDir,{recursive:true,force:true}); });
  const frame = {url:'file:///crewlink/index.html',parent:null};
  const router = registerDesktopRoutes(new IpcRouter({fileUrl:frame.url,webContentsId:1}),service);
  const call = (channel,payload={}) => router.dispatch('crewlink:' + channel,{sender:{id:1,mainFrame:frame},senderFrame:frame},payload);
  const store = runtime.workspaceStore;
  store.updateUserProfile({displayName:label},owner);
  const account = await call('provider:saveAccount',{vendor:'deepseek',manualModels:['deepseek-chat']});
  await call('defaultModel:save',{providerAccountId:account.id,modelId:'deepseek-chat',reasoningEffort:'off'});
  return {call,store,clipboard,requests,steps,events,runtime,service};
}

test('U-210 · 普通码使用不可达中继后，独立 Node 进程必须自行退出', t => {
  const dataDir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'invite-exit-'));
  t.after(() => rmSync(dataDir,{recursive:true,force:true}));
  // No memory transport hook or process.exit() in the child. A timed-out
  // native relay wait can keep Node alive after every JS assertion passes.
  const child = spawnSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import { createCrewLinkRuntime } from './packages/runtime/index.mjs';
    import { createDesktopService, DESKTOP_ACTOR } from './electron/desktop-service.mjs';
    const dataDir = process.env.CREWLINK_DATA_DIR;
    const runtime = createCrewLinkRuntime({dataDir});
    const service = createDesktopService({runtime,dataDir});
    const store = runtime.workspaceStore;
    store.setNetworkConfig({customRelayUrl:'https://127.0.0.1:1'},DESKTOP_ACTOR);
    const {id:projectId} = store.createProject({name:'离线回归'},DESKTOP_ACTOR);
    const invite = await service.handlers['link:createInvite']({kind:'project_group',projectId});
    const bound = Boolean(store.invitePayload(invite.inviteCode,DESKTOP_ACTOR).ticket);
    assert.equal((await service.handlers['partner:state']()).running,bound);
    service.close();
    await runtime.close();
    console.log(bound ? 'native' : 'local-only');
  `],{cwd:new URL('../',import.meta.url),env:{...process.env,CREWLINK_DATA_DIR:dataDir},
    encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});
  assert.ifError(child.error);
  assert.equal(child.status,0,child.stderr);
  assert.match(child.stdout.trim(),/^(native|local-only)$/);
  t.diagnostic(child.stdout.trim() === 'native' ? '原生 Iroh 端点已启动并退出' : '绑定受限，仅验证本机预览回退及退出');
});

test('U-210 · 中继一直不可用时，普通码超时回退和关闭都要收回等待与监听', async t => {
  const build = iroh.Endpoint.builder;
  let endpoints = 0, listeners = 0, relayWaits = 0, closed = 0;
  t.mock.method(iroh.Endpoint,'builder',() => {
    const builder = build(), bind = builder.bind.bind(builder);
    builder.bind = () => {
      const endpoint = bind(), {acceptNext,close} = endpoint;
      endpoints++;
      // A native online() wait has no cancellation API, even after close().
      endpoint.online = () => { relayWaits++; return new Promise(() => {}); };
      endpoint.watchHomeRelay = () => {
        relayWaits++;
        return { async stop() { relayWaits--; } };
      };
      endpoint.acceptNext = async () => {
        listeners++;
        try { return await acceptNext(); } finally { listeners--; }
      };
      endpoint.close = async () => {
        await new Promise(resolve => setImmediate(resolve));
        await close();
        endpoints--; closed++;
      };
      return endpoint;
    };
    return builder;
  });
  const host = await desktop(t,'离线发起方',false);
  const {projectId} = createGroup(host);
  const create = () => host.call('link:createInvite',{kind:'project_group',projectId});
  t.mock.timers.enable({apis:['setTimeout']});
  const warn = t.mock.method(console,'warn',() => {});
  const issued = create();
  await until(() => relayWaits === 1);
  t.mock.timers.tick(10000);
  assert.ok(host.store.invitePayload((await issued).inviteCode,owner).ticket);
  assert.equal(relayWaits,0);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments),[['partner/relay-unavailable: issuing a direct-only ticket']]);
  const pending = assert.rejects(create());
  await until(() => relayWaits === 1);
  host.service.close(); // Existing callers immediately await the runtime on restart.
  await host.runtime.close();
  assert.deepEqual([endpoints,listeners,relayWaits,closed],[0,0,0,1]);
  await pending;
});

test('U-210 · 关闭加入方时中止在途同步，清除请求超时并等待连接退出', async t => {
  const host = await desktop(t,'发起人'), guest = await desktop(t,'加入方');
  const {projectId} = createGroup(host);
  const {inviteCode} = await host.call('link:createInvite',{kind:'project_group',projectId});
  const build = iroh.Endpoint.builder;
  let client;
  t.mock.method(iroh.Endpoint,'builder',() => {
    const builder = build(), bind = builder.bind.bind(builder);
    builder.bind = () => {
      const endpoint = bind(), connect = endpoint.connect;
      endpoint.connect = async address => (client = await connect(address));
      return endpoint;
    };
    return builder;
  });
  const {id} = await guest.call('link:joinByCode',{inviteCode});
  const reading = Promise.withResolvers(), blocked = Promise.withResolvers();
  const open = client.openBi;
  t.mock.method(client,'openBi',() => {
    const stream = open();
    stream.recv.read = () => { reading.resolve(); return blocked.promise; };
    return stream;
  });
  const timers = t.mock.method(globalThis,'setTimeout'), clear = t.mock.method(globalThis,'clearTimeout');
  const sync = assert.rejects(guest.call('partner:sync',{id}));
  await reading.promise;
  const timeout = timers.mock.calls.find(call => call.arguments[1] === 15000).result;
  try {
    await guest.service.close();
    assert.ok(client.closeReason());
    assert.ok(clear.mock.calls.some(call => call.arguments[0] === timeout));
    await sync;
  } finally { blocked.resolve([]); }
});

test('U-210 · 撤销和解散只保留仍在使用的端点，单独释放运行时也能停止轮询', async t => {
  const host = await desktop(t,'发起人');
  const issue = projectId => host.call('link:createInvite',{kind:'project_group',projectId});
  const first = await issue(createGroup(host).projectId);
  const {projectId} = createGroup(host);
  await issue(projectId);
  await host.call('link:revokeInvite',{linkId:first.id});
  assert.equal((await host.call('partner:state')).running,true);
  await host.call('project:dissolve',{projectId});
  assert.equal((await host.call('partner:state')).running,false);
  const interval = t.mock.method(globalThis,'setInterval');
  const clear = t.mock.method(globalThis,'clearInterval');
  await issue(createGroup(host).projectId);
  const polling = interval.mock.calls.find(call => call.arguments[1] === 3000).result;
  assert.equal(polling.hasRef(),false);
  await host.runtime.dispose();
  assert.ok(clear.mock.calls.some(call => call.arguments[0] === polling));
});
async function until(check) {
  for (let i=0;i<300;i++) { if (await check()) return; await delay(15); }
  assert.fail('未收到预期的跨端回执');
}
function createGroup(host,{withHistory=true}={}) {
  const ids = Array.from({length:6},(_,i) => host.store.createEmployee({name:'学员' + i,role:'讲师',persona:'仅在发起方可见'},owner).id);
  const group = host.store.createProject({name:'研习室',memberIds:ids},owner);
  const audience = group.members.map(m => m.principalId);
  const post = (text,extra) => host.store.appendMessage({roomId:group.id,text,audience,visibilityScope:'room_public',...extra},owner);
  if (withHistory) {
    post('公开课 fake-credential-210 /Users/private/讲义.md',{thinking:'秘密',process:[{text:'内部执行'}],toolCalls:[{id:'内部操作'}]});
    post('隐私',{visibilityScope:'owner_only'});
    post('仅给发起人',{audience:[group.ownerPrincipalId]});
  }
  return {projectId:group.id,ids,post};
}

test('U-210 · 普通联结码经剪贴板预览、确认，发言、本人和随行员工跨端派单实时核权（内存端点）',async t => {
  const host = await desktop(t,'老师'), guest = await desktop(t,'来宾');
  const {projectId,ids} = createGroup(host);
  const invite = await host.call('link:createInvite',{kind:'project_group',projectId,accessLevel:'participate'});
  guest.clipboard.text = invite.inviteCode;
  const {digest} = await guest.call('clipboard:inspectInvite');
  const preview = await guest.call('link:previewInvite',{digest});
  assert.equal(preview.members.length,7);
  assert.equal(preview.shareHistory,false);
  assert.equal(preview.historyScope,'none');
  assert.doesNotMatch(JSON.stringify(preview),/仅在发起方可见|credential|ticket|secret|persona/);
  guest.clipboard.text = 'changed';
  await assert.rejects(guest.call('link:joinClipboard',{digest}),{code:'link/clipboard-changed'});
  guest.clipboard.text = invite.inviteCode;
  const joined = await guest.call('link:joinClipboard',{digest,broughtEmployeeIds:['steward']});
  const roomId = joined.roomId;
  const messages = () => guest.call('chat:listMessages',{projectId:roomId});
  const sync = () => guest.call('partner:sync',{id:joined.id});
  const send = extra => guest.call('chat:send',{projectId:roomId,text:'请协作',...extra});
  const target = preview.members.find(m => m.principalId.endsWith(ids[0])).principalId;
  const remote = {remoteEmployeeIds:[target]};
  assert.equal(guest.store.getProject(roomId).members.length,9);
  assert.deepEqual((await messages()).map(m => m.role),['system']);
  assert.equal(preview.members.find(m=>m.principalId===target).assignable,true);
  await assert.rejects(guest.call('attachment:readPreview',{roomId,attachmentId:'untrusted'}),{code:'attachment/not-found'});
  await assert.rejects(guest.call('project:setExternalDownload',{projectId:roomId,allowExternalDownload:true}),{code:'auth/project-owner-required'});
  await assert.rejects(send({employeeId:ids[0]}));
  await assert.rejects(send({actor:owner}),{code:'ipc/invalid-payload'});
  await assert.rejects(guest.call('link:setBroughtEmployees',{linkId:joined.id,employeeIds:['steward','steward']}));
  const run = await send({employeeId:'steward'});
  await until(() => guest.runtime.runLedger.getRun(run.runId)?.status === 'committed');
  const tools = () => guest.requests.flatMap(request => request.messages.flatMap(m => (m.toolsAdded ?? []).map(t => t.name)));
  assert.ok(tools().includes('read_skill'));
  assert.ok(tools().includes('assign_partner'));
  assert.ok(!tools().includes('run_shell'));
  assert.ok(!tools().includes('read_project_file'));
  await sync();
  assert.ok(host.store.listMessages(projectId).some(m => m.text === '来宾已完成' && m.authorPrincipalId.startsWith('peer:')));
  assert.doesNotMatch(JSON.stringify(host.store.listMessages(projectId)),/禁止跨端传输/);
  await host.call('link:updateInviteGrant',{linkId:invite.id,accessLevel:'coordinate',shareHistory:true});
  await sync();
  const visible = JSON.stringify(await messages());
  assert.match(visible,/公开课/);
  assert.doesNotMatch(visible,/隐私|仅给发起人|秘密|内部执行|内部操作|credential|Users/);
  await assert.rejects(send({remoteEmployeeIds:['peer:' + joined.hostNodeId + ':steward']}));
  const triggerMessageId = '9818d610-1171-4831-8cc7-c5800a5296a9';
  await send({...remote,triggerMessageId});
  await send({...remote,triggerMessageId});
  assert.equal(host.store.listMessages(projectId).filter(m => m.messageId.startsWith('partner:assign:')).length,1);
  await until(() => host.store.listMessages(projectId).some(m => m.text === '老师已完成'));
  guest.steps.push({employeeId:target,task:'请核对今天的作业'});
  const turn = await send({employeeId:'steward',text:'请交给对方讲师核对'});
  await until(() => guest.runtime.runLedger.getRun(turn.runId)?.status === 'committed');
  assert.ok(tools().includes('assign_partner'));
  assert.ok(host.store.listMessages(projectId).some(m => m.text === '请核对今天的作业' && m.authorPrincipalId.startsWith('peer:')));
  const peer = host.store.listOutgoingLinks(owner)[0].joinedPeersJson[0];
  await host.call('project:setExternalPolicy',{projectId,principalId:peer.principalId,accessLevel:'read_only'});
  await host.call('link:updateInviteGrant',{linkId:invite.id,shareHistory:false});
  await assert.rejects(send({employeeId:'steward'}),{code:'auth/chat-denied'});
  await assert.rejects(send({}));
  await assert.rejects(send(remote));
  assert.doesNotMatch(JSON.stringify(await messages()),/公开课/);
  assert.ok(guest.events.some(e => e.type === 'partner_changed' && e.roomId === roomId));
  await host.call('link:revokeInvite',{linkId:invite.id});
  assert.equal((await host.call('partner:state')).running,false);
  await until(async () => !(await guest.call('partner:state')).running);
  assert.equal(guest.store.listJoinedLinks(owner).length,0);
  await assert.rejects(send({}));
  assert.equal(host.store.getProject(projectId).members.length,7);
  assert.equal(guest.store.capabilities(roomId,'local:steward').canChat,false);
});

test('U-210 · 项目码三档覆盖预览、加入、在线降档、跨页补收和旧布尔授权',async t => {
  const host = await desktop(t,'老师'), guest = await desktop(t,'来宾');
  const {projectId,post} = createGroup(host);
  const notes = Array.from({length:37},(_,i) => '讲义' + (i+1));
  for (const text of notes) post(text);
  post('个人记录',{visibilityScope:'owner_only'});
  post('限定受众',{audience:[host.store.getProject(projectId).ownerPrincipalId]});
  post('<thinking>隐藏过程</thinking><tool_call>内部工具</tool_call>');
  const input = {kind:'project_group',projectId,accessLevel:'participate'};
  await assert.rejects(host.call('link:createInvite',{...input,historyScope:'recent'}),{code:'ipc/invalid-payload'});
  const invite = await host.call('link:createInvite',{...input,historyScope:'recent_30'});
  const code = {inviteCode:invite.inviteCode};
  assert.equal(invite.historyScope,'recent_30');
  assert.equal((await guest.call('link:previewInvite',code)).historyScope,'recent_30');
  const joined = await guest.call('link:joinByCode',code);
  const update = patch => host.call('link:updateInviteGrant',{linkId:invite.id,...patch});
  await assert.rejects(update({historyScope:true}),{code:'ipc/invalid-payload'});
  const check = async (scope,expected) => {
    await guest.call('partner:sync',{id:joined.id});
    const messages = guest.store.listMessages(joined.roomId);
    assert.equal(guest.store.listJoinedLinks(owner)[0].historyScope,scope);
    assert.deepEqual(messages.filter(m => m.text.startsWith('讲义')).map(m => m.text),expected);
    assert.equal(messages.filter(m => m.text.startsWith('公开课')).length,Number(scope === 'all'));
    assert.equal(messages.filter(m => m.systemEvent === 'member_joined').length,1);
    assert.doesNotMatch(JSON.stringify(messages),/个人记录|限定受众|隐藏过程|内部工具|秘密|credential|Users/);
  };
  await check('recent_30',notes.slice(-30));
  await update({historyScope:'all'});
  await check('all',notes);
  await update({historyScope:'recent_30'});
  await check('recent_30',notes.slice(-30));
  await update({historyScope:'none'});
  await check('none',[]);
  await update({shareHistory:true});
  await check('all',notes);
  await update({shareHistory:false});
  await check('none',[]);
});

test('U-210 · 发起方成员快照、仅提及伙伴与随行员工免派单，混合提及只派本机指定员工且双方收件',async t => {
  const host = await desktop(t,'老师'), guest = await desktop(t,'来宾');
  // Keep this turn's whole model context visible to the visitor. Earlier private
  // context would correctly limit the model reply to its original audience.
  const {projectId,ids,post} = createGroup(host,{withHistory:false});
  // Employee IDs are device-local. The visitor's ID deliberately collides with 学员0.
  const helper = guest.store.createEmployee({id:ids[0],name:'小读',role:'编辑',persona:'仅在来宾本机可见'},owner);
  const invite = await host.call('link:createInvite',{kind:'project_group',projectId,accessLevel:'coordinate'});
  const joined = await guest.call('link:joinByCode',{inviteCode:invite.inviteCode,broughtEmployeeIds:[helper.id]});
  const sync = () => guest.call('partner:sync',{id:joined.id});
  const roster = async () => (await host.call('runtime:bootstrap',{deferUsage:true})).projects.find(p => p.id === projectId).members;
  const members = await roster();
  assert.equal(members.length,9);
  const human = members.find(m => m.principalId.startsWith('human:'));
  const employee = members.find(m => m.principalId.startsWith('peer:'));
  assert.equal(human.name,'来宾');
  assert.equal(employee.name,'小读');
  assert.equal(employee.partnerName,human.name);
  assert.equal(employee.principalId,'peer:' + human.principalId.slice(6) + ':' + helper.id);
  for (const member of [human,employee]) {
    assert.equal(member.assignable,false);
    assert.equal(member.online,true);
    assert.equal(member.accessLevel,'coordinate');
    assert.doesNotMatch(JSON.stringify(member),/仅在来宾本机可见|persona|ticket|secret/);
  }
  await guest.call('partner:pause');
  const external = async () => (await roster()).filter(m => /^(human|peer):/.test(m.principalId));
  await until(async () => (await external()).every(m => m.online === false));
  assert.equal((await external()).length,2);
  await guest.call('partner:resume');
  await sync();
  assert.ok((await external()).every(m => m.online));
  const send = extra => host.call('chat:send',{projectId,...extra});
  await assert.rejects(send({text:'@来宾 重复',externalMentionIds:[human.principalId,human.principalId]}),{code:'ipc/invalid-payload'});
  await assert.rejects(send({text:'@来宾 拒绝冒用',externalMentionIds:['human:' + '0'.repeat(64)]}));
  const plain = '@来宾 请看';
  const picked = {text:'@来宾 请确认',externalMentionIds:[human.principalId]};
  const named = {text:'@小读 请查收',externalMentionIds:[employee.principalId],triggerMessageId:'u210-peer-only'};
  assert.equal((await send({text:plain})).message.text,plain);
  assert.equal((await send(picked)).message.text,picked.text);
  assert.equal((await send(named)).message.text,named.text);
  assert.equal((await send(named)).message.messageId,named.triggerMessageId);
  // Let the online poll deliver these without a manual sync.
  const received = () => guest.store.listMessages(joined.roomId);
  await until(() => received().some(m => m.text === named.text));
  for (const text of [plain,picked.text,named.text]) assert.equal(received().filter(m => m.text === text).length,1);
  assert.equal(host.requests.length,0);
  assert.equal(guest.requests.length,0);
  const mixed = '@学员2 @来宾 请共同确认';
  const run = await send({employeeId:ids[2],text:mixed,waitForAll:true});
  await until(() => host.runtime.runLedger.getRun(run.runId)?.status === 'committed');
  await sync();
  assert.equal(host.requests.length,1);
  assert.equal(guest.requests.length,0);
  assert.equal(received().filter(m => m.text === mixed).length,1);
  assert.ok(received().some(m => m.text === '老师已完成' && m.authorPrincipalId.endsWith(':' + ids[2])));
  assert.doesNotMatch(JSON.stringify(received()),/禁止跨端传输/);
  // The fixture's original audience excludes the visitor. A mention must not
  // override this source restriction on the next model reply.
  post('仅在发起方内部可见的草稿');
  const followUp = '@学员2 @来宾 请复核';
  const next = await send({employeeId:ids[2],text:followUp,waitForAll:true});
  await until(() => host.runtime.runLedger.getRun(next.runId)?.status === 'committed');
  await sync();
  assert.equal(host.store.listMessages(projectId).filter(m => m.text === '老师已完成').length,2);
  assert.equal(received().filter(m => m.text === followUp).length,1);
  assert.equal(received().filter(m => m.text === '老师已完成').length,1);
  assert.ok(received().every(m => !m.text.includes('内部可见的草稿')));
  guest.store.updateEmployee(helper.id,{name:'小阅'},owner);
  await sync();
  assert.equal((await external()).find(m => m.principalId === employee.principalId).name,'小阅');
  await host.call('project:setExternalPolicy',{projectId,principalId:human.principalId,accessLevel:'read_only'});
  await sync();
  assert.ok((await external()).every(m => m.accessLevel === 'read_only' && !m.assignable));
  await guest.call('link:setBroughtEmployees',{linkId:joined.id,employeeIds:[]});
  assert.equal((await roster()).length,8);
  await assert.rejects(send({...named,text:'@小阅 失效提及',triggerMessageId:'u210-removed'}));
  await guest.call('link:leaveJoined',{linkId:joined.id});
  assert.equal((await roster()).length,7);
  assert.equal(host.requests.length,2);
});

test('U-210 · 本机预览 0/1/多名，入群边界、历史切换、名单变更、退出和防伪',async t => {
  const side = await desktop(t,'伙伴');
  const {call,store} = side, {projectId,ids} = createGroup(side);
  for (const broughtEmployeeIds of [[],['steward'],['steward',ids[0]]]) {
    const invite = await call('link:createInvite',{kind:'project_group',projectId,accessLevel:'coordinate',shareHistory:true});
    const {inviteCode} = invite;
    assert.equal((await call('link:previewInvite',{inviteCode})).members.length,7);
    await assert.rejects(call('link:previewInvite',{inviteCode,secret:'forged'}),{code:'ipc/invalid-payload'});
    const link = await call('link:joinByCode',{inviteCode,broughtEmployeeIds});
    const room = () => store.getProject(link.roomId);
    const messages = () => store.listMessages(link.roomId);
    assert.equal(room().members.length,8+broughtEmployeeIds.length);
    assert.equal(messages().filter(m => m.systemEvent).length,1);
    assert.ok(messages().some(m => m.text.includes('公开课')));
    assert.doesNotMatch(JSON.stringify(messages()),/隐私|仅给发起人|秘密|内部执行|内部操作|credential|Users/);
    await call('link:updateInviteGrant',{linkId:invite.id,shareHistory:false});
    assert.equal(messages().some(m => m.text.includes('公开课')),false);
    store.appendMessage({roomId:projectId,text:'新消息',visibilityScope:'room_public',audience:store.getProject(projectId).members.map(m => m.principalId)},owner);
    assert.equal(messages().at(-1).text,'新消息');
    await call('link:setBroughtEmployees',{linkId:link.id,employeeIds:[ids[1]]});
    assert.equal(room().members.length,9);
    assert.ok(messages().at(-1).text.includes('学员1'));
    await call('project:removeMember',{projectId,employeeId:ids[2]});
    assert.equal(room().members.length,8);
    await call('project:addMember',{projectId,employeeId:ids[2]});
    await call('link:leaveJoined',{linkId:link.id});
    assert.equal(store.getProject(projectId).members.length,7);
    assert.deepEqual(await call('chat:listMessages',{projectId:link.roomId}),[]);
  }
});

test('U-210 · 公开正文保留学习链接，过滤内嵌推理、工具、绝对路径和凭据', async () => {
  const {publicMessage} = await import('../packages/runtime/partner-public.mjs');
  const safe = publicMessage({role:'assistant',visibilityScope:'room_public',text:[
    '课程 https://example.org/course/1',
    '文件:/Users/Hidden Name/Private Folder/plan.txt',
    '路径:C:\\Users\\Hidden Name\\plan.txt',
    '打开 file:///private/tmp/Hidden.pdf',
    '<think>Hidden</think><tool_result>Hidden</tool_result>',
    'Cookie: account=Hidden; session=Hidden', 'stderr: Hidden', 'Authorization: Basic Hidden',
    '{"api_key":"Hidden"} token=Hidden Bearer Hidden',
  ].join('\n')});
  assert.match(safe.text,/https:\/\/example.org\/course\/1/);
  assert.doesNotMatch(safe.text,/Hidden|plan.txt|Private Folder|Users/);
});

for (const direction of ['发起方','加入方']) test('U-213 · '+direction+'有历史时点名本方 AI，公开回复跨端落库、通知且不重复',async t => {
  const host = await desktop(t,'老师'), guest = await desktop(t,'来宾');
  const helper = host.store.createEmployee({name:'讲师',role:'讲师'},owner);
  const project = host.store.createProject({name:'共同学习',includeSteward:true,memberIds:[helper.id]},owner);
  const projectId = project.id;
  const privateSource = host.store.appendMessage({roomId:projectId,text:'入群前内部草案',role:'user',visibilityScope:'room_public',
    audience:project.members.map(m=>m.principalId)},owner);
  const {inviteCode} = await host.call('link:createInvite',{kind:'project_group',projectId,accessLevel:'coordinate'});
  const joined = await guest.call('link:joinByCode',{inviteCode,broughtEmployeeIds:['steward']});
  const sync = () => guest.call('partner:sync',{id:joined.id});
  const hostSide = direction === '发起方';
  const [sender,receiver,roomId,remoteId] = hostSide ? [host,guest,projectId,joined.roomId] : [guest,host,joined.roomId,projectId];
  const remoteRows = async () => (await receiver.call('chat:listMessages',{projectId:remoteId,page:true})).messages;
  const result = hostSide ? '老师已完成' : '来宾已完成';
  // A real, received, public turn precedes the assignment on both sides.
  if (hostSide) await guest.call('chat:send',{projectId:joined.roomId,text:'共享讨论开场'});
  else await host.call('chat:send',{projectId,text:'@来宾 共享讨论开场'});
  await sync();
  assert.ok(sender.store.listMessages(roomId).some(m=>m.text.includes('共享讨论开场')));
  receiver.events.length = 0;
  const run = await sender.call('chat:send',{projectId:roomId,text:'@默认管家 请确认',employeeId:'steward'});
  await until(()=>sender.runtime.runLedger.getRun(run.runId)?.status==='committed');
  await sync();
  await sync();
  const received = (await remoteRows()).filter(m=>m.text===result);
  assert.equal(received.length,1);
  assert.equal(received[0].role,'assistant');
  assert.match(received[0].authorPrincipalId,/^peer:[a-f0-9]{64}:steward$/);
  assert.ok(receiver.store.getMessage(received[0].messageId));
  assert.equal(receiver.events.filter(e=>e.type==='message' && e.roomId===remoteId &&
    e.message?.messageId===received[0].messageId && e.message.text===result).length,1);
  assert.doesNotMatch(JSON.stringify(received),/禁止跨端传输|内部草案/);
  assert.match(JSON.stringify(sender.requests),/共享讨论开场/);
  assert.doesNotMatch(JSON.stringify(sender.requests),/入群前内部草案/);
  assert.equal(receiver.requests.length,0);
  if (hostSide) {
    const {message:quote} = await guest.call('chat:send',{projectId:joined.roomId,
      text:'收到公开答复',replyTo:{messageId:received[0].messageId}});
    assert.equal(quote.replyTo.messageId,received[0].messageId);
    await sync();
    const ack = host.store.listMessages(projectId).find(m=>m.text==='收到公开答复');
    assert.equal(ack.replyTo,null);
    const all = await host.call('chat:send',{projectId,text:'@所有人 再确认',employeeIds:['steward',helper.id]});
    assert.equal(all.runId,undefined);
    await sync();
    assert.equal((await remoteRows()).filter(m=>m.text==='@所有人 再确认').length,1);
    assert.equal((await remoteRows()).filter(m=>m.text===result).length,1);
    const named = await host.call('chat:send',{projectId,text:'@默认管家 @'+helper.name+' 再确认',employeeIds:['steward',helper.id]});
    await until(()=>named.runs.every(r=>host.runtime.runLedger.getRun(r.runId)?.status==='committed'));
    await sync();
    assert.equal((await remoteRows()).filter(m=>m.text===result).length,3);
    const restricted = await host.call('chat:send',{projectId,text:'请私下复核这条旧草案',employeeId:'steward',
      replyTo:{messageId:privateSource.messageId}});
    await until(()=>host.runtime.runLedger.getRun(restricted.runId)?.status==='committed');
    await sync();
    assert.ok(!host.store.replyForRun(projectId,restricted.runId).audience.some(id=>id.startsWith('human:')));
    assert.equal((await remoteRows()).filter(m=>m.text===result).length,3);
    assert.doesNotMatch(JSON.stringify(await remoteRows()),/内部草案|私下复核/);
  }
});

function patchEndpoint(t, patch) {
  const build = iroh.Endpoint.builder;
  t.mock.method(iroh.Endpoint,'builder',() => {
    const builder = build(), bind = builder.bind.bind(builder);
    builder.bind = () => {
      const endpoint = bind();
      patch(endpoint);
      return endpoint;
    };
    return builder;
  });
}

test('U-212 · 原生拨号、acceptNext 和关闭悬挂，核验仍返回原始超时且后续 IPC 能继续', {timeout:5000}, async t => {
  const host = await desktop(t,'发起人'), guest = await desktop(t,'加入方');
  const {projectId} = createGroup(host);
  const {inviteCode} = await host.call('link:createInvite',{kind:'project_group',projectId});
  const late = Promise.withResolvers();
  let dials = 0, closing = 0, discarded = 0;
  patchEndpoint(t, endpoint => {
    const close = endpoint.close;
    endpoint.connect = async () => {
      if (++dials === 1) return late.promise;
      throw Error('native error with private details');
    };
    endpoint.acceptNext = () => new Promise(() => {});
    endpoint.close = async () => {
      closing++;
      await close();
      if (closing === 1) await new Promise(() => {});
      throw Error('native close error');
    };
  });
  t.mock.timers.enable({apis:['setTimeout']});
  const preview = () => guest.call('link:previewInvite',{inviteCode});
  const timeout = assert.rejects(preview(),{code:'partner/timeout'});
  const next = guest.call('partner:state');
  await until(() => dials === 1);
  t.mock.timers.tick(15000);
  await until(() => closing === 1);
  t.mock.timers.tick(2000);
  await timeout;
  assert.equal((await next).running,false);
  late.resolve({close() { discarded++; }});
  await until(() => discarded === 1);
  const failed = assert.rejects(preview(),{code:'partner/unavailable'});
  await until(() => closing === 2);
  t.mock.timers.tick(2000);
  await failed;
  assert.equal((await guest.call('partner:state')).running,false);
});

test('U-212 · 中继快照、回调和订阅竞态使用真实 Iroh 票据编解码，停止订阅失败不阻塞', {timeout:5000}, async t => {
  const id = native.SecretKey.generate().public(), url = native.RelayMode.defaultMode().relayMap().urls()[0];
  const sockets = ['127.0.0.1:8123'];
  const {EndpointAddr,EndpointTicket} = iroh;
  Object.assign(iroh,{EndpointAddr:native.EndpointAddr,EndpointTicket:native.EndpointTicket});
  t.after(() => Object.assign(iroh,{EndpointAddr,EndpointTicket}));
  let mode, snapshot, stops = 0, watches = 0;
  patchEndpoint(t, endpoint => {
    endpoint.id = () => id;
    endpoint.addr = () => new native.EndpointAddr(id,snapshot,sockets);
    endpoint.watchHomeRelay = callback => {
      watches++;
      callback([]);
      if (mode === 'error-first') callback(null,[url]);
      if (mode === 'urls') callback([url]);
      if (mode === 'race') snapshot = url;
      return {stop() {
        if (++stops === 1) return new Promise(() => {});
        throw Error('watcher failed');
      }};
    };
  });
  const host = await desktop(t,'发起人',false), {projectId} = createGroup(host);
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  for (mode of ['ready','error-first','urls','race','snapshot-only']) {
    snapshot = mode === 'ready' ? url : null;
    const issued = host.call('link:createInvite',{kind:'project_group',projectId});
    if (mode === 'snapshot-only') {
      await until(() => watches === 4);
      snapshot = url;
      t.mock.timers.tick(100);
    }
    const {ticket} = host.store.invitePayload((await issued).inviteCode,owner);
    const address = native.EndpointTicket.fromString(ticket).endpointAddr();
    assert.equal(address.relayUrl(),url,mode);
    assert.deepEqual(address.directAddresses(),sockets);
    assert.ok(address.id().toString() === id.toString());
    if (mode === 'ready') assert.equal(watches,0);
  }
  assert.equal(stops,4);
  t.mock.timers.tick(500);
  await host.call('partner:pause');
});

test('U-212 · 两端重开工作区自动恢复监听和同步，撤销后本机预览不会唤起端点', {timeout:10000}, async t => {
  const dir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'restart-'));
  const sides = new Map();
  t.after(async () => {
    for (const side of sides.values()) await side.close();
    rmSync(dir,{recursive:true,force:true});
  });
  async function open(label) {
    await sides.get(label)?.close();
    const dataDir = join(dir,label), runtime = createCrewLinkRuntime({dataDir});
    const service = createDesktopService({runtime,dataDir,partnerLoopback:true});
    const side = {store:runtime.workspaceStore, call:(name,args={}) => service.handlers[name](args),
      async close() { await service.close(); await runtime.close(); }};
    sides.set(label,side);
    return side;
  }
  let host = await open('host'), guest = await open('guest');
  const {id:projectId} = host.store.createProject({name:'跨机'},owner);
  const input = {kind:'project_group',projectId,accessLevel:'participate'};
  assert.equal(host.store.createInvite(input,owner).localOnly,true);
  const {id,inviteCode} = await host.call('link:createInvite',input);
  host = await open('host');
  assert.equal((await host.call('partner:state')).running,true);
  assert.equal((await guest.call('link:previewInvite',{inviteCode})).label,'跨机');
  const joined = await guest.call('link:joinByCode',{inviteCode});
  guest = await open('guest');
  assert.equal((await guest.call('partner:state')).running,true);
  await until(() => guest.store.listJoinedLinks(owner).find(l => l.id === joined.id)?.connectionStatus === 'connected');
  await guest.call('link:leaveJoined',{linkId:joined.id});
  await host.call('link:revokeInvite',{linkId:id});
  host = await open('host');
  guest = await open('guest');
  for (const side of [host,guest]) assert.equal((await side.call('partner:state')).running,false);
});

test('U-216 · 两个邀请码共享群聊，双向多块原件、仅图消息、禁下载及重新开放', async t => {
  const host = await desktop(t,'主机'), guest = await desktop(t,'伙伴'), other = await desktop(t,'旁听');
  const {projectId} = createGroup(host,{withHistory:false});
  const enroll = async (side,accessLevel) => {
    const {inviteCode} = await host.call('link:createInvite',{kind:'project_group',projectId,...(accessLevel && {accessLevel})});
    return side.call('link:joinByCode',{inviteCode,broughtEmployeeIds:[]});
  };
  const a = await enroll(guest), b = await enroll(other,'read_only');
  assert.notEqual(a.sourceInviteId,b.sourceInviteId);
  const sync = () => guest.call('partner:sync',{id:a.id});
  const receive = () => other.call('partner:sync',{id:b.id});
  const text = '项目样本·'.repeat(42000);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XwZiAAAAAElFTkSuQmCC';
  const stage = async (side,id) => {
    const image = await side.call('chat:stageImageBytes',{projectId:id,name:'照片.png',mime:'image/png',dataBase64:png});
    const doc = await side.runtime.attachments.stageMarkdown(id,text,owner);
    return [{id:image.id},{id:doc.id}];
  };
  const incoming = (side,id,label) => side.store.listMessages(id).find(m=>m.text.endsWith(label) && m.attachments.length);
  const verify = async (side,id,label) => {
    await until(()=>incoming(side,id,label)?.attachments.every(f=>!f.transferStatus));
    const row = incoming(side,id,label);
    const [image,doc] = row.attachments;
    assert.equal(image.kind,'image');
    assert.equal((await side.call('attachment:readPreview',{roomId:id,attachmentId:image.id})).dataUrl,'data:image/png;base64,'+png);
    assert.equal(side.runtime.attachments.readBytes(id,doc.id,owner).data.toString(),text);
    assert.equal((await side.call('delivery:resolve',{roomId:id,messageId:row.messageId,attachmentId:doc.id,kind:'attachment'})).name,doc.name);
    assert.equal(row.visibilityScope,'room_public');
    return row;
  };
  await assert.rejects(other.call('chat:stageImageBytes',{projectId:b.roomId,mime:'image/png',dataBase64:png}));
  await assert.rejects(other.call('chat:send',{projectId:b.roomId,text:'观察者越权'}));
  const fromHost = await stage(host,projectId), fromGuest = await stage(guest,a.roomId);
  await host.call('chat:send',{projectId,text:'主机附件',attachments:fromHost});
  await guest.call('chat:send',{projectId:a.roomId,text:'伙伴附件',attachments:fromGuest});
  await guest.call('chat:send',{projectId:a.roomId,text:'',attachments:[fromGuest[0]]});
  await guest.call('chat:send',{projectId:a.roomId,text:'下一条文字'});
  await sync();
  assert.ok(host.store.listMessages(projectId).some(m=>m.text==='下一条文字'));
  await until(()=>host.store.listMessages(projectId).some(m=>!m.text && m.attachments[0]?.kind==='image'));
  const downloaded = await verify(guest,a.roomId,'主机附件');
  const uploaded = await verify(host,projectId,'伙伴附件');
  assert.notEqual(downloaded.attachments[0].id,fromHost[0].id);
  assert.notEqual(uploaded.attachments[0].id,fromGuest[0].id);
  await receive();
  const relayed = await verify(other,b.roomId,'伙伴附件');
  const sender = other.store.getProject(b.roomId).members.find(m=>m.principalId===relayed.authorPrincipalId);
  assert.equal(sender.name,'伙伴');
  assert.equal(sender.assignable,false);
  assert.notEqual(sender.principalId,'human:'+b.hostNodeId);
  const secrets = ['AKIAIOSFODNN7EXAMPLE','AIzaSyDUMMY_VALUE_123456789012345','xoxb-1234567890-secretvalue',
    'npm_abcdefghijklmnopqrstuvwxyz123456','eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signaturesample','sid=secret-session','password="first second"'];
  await guest.call('chat:send',{projectId:a.roomId,text:'安全结论 '+secrets.join(' ')});
  await sync();
  await receive();
  const scrubbed = other.store.listMessages(b.roomId).find(m=>m.text.includes('安全结论')).text;
  assert.doesNotMatch(scrubbed,/AKIA|AIza|xoxb|npm_|eyJ|signaturesample|secret-session|first|second/);
  await receive();
  assert.equal(other.store.listMessages(b.roomId).filter(m=>m.text.includes('伙伴附件')).length,1);
  assert.equal(host.requests.length+guest.requests.length+other.requests.length,0);
  await host.call('project:setExternalDownload',{projectId,allowExternalDownload:false});
  await host.call('chat:send',{projectId,text:'只看名称',attachments:fromHost});
  await sync();
  const restricted = incoming(guest,a.roomId,'只看名称');
  assert.equal(restricted.attachments[0].name,'照片.png');
  assert.ok(restricted.attachments.every(f=>f.transferStatus==='restricted'));
  assert.equal(incoming(guest,a.roomId,'主机附件').attachments[0].transferStatus,'restricted');
  const [image,doc] = downloaded.attachments;
  await assert.rejects(guest.call('attachment:readPreview',{roomId:a.roomId,attachmentId:image.id}),{code:'auth/file-access-denied'});
  await assert.rejects(guest.call('delivery:save',{roomId:a.roomId,messageId:downloaded.messageId,attachmentId:doc.id,kind:'attachment'}),{code:'auth/file-access-denied'});
  await assert.rejects(guest.call('chat:send',{projectId:a.roomId,text:'复用旧引用',attachments:[{id:doc.id}]}));
  await guest.call('chat:send',{projectId:a.roomId,text:'仍可上传',attachments:fromGuest});
  await sync();
  await verify(host,projectId,'仍可上传');
  await host.call('project:setExternalDownload',{projectId,allowExternalDownload:true});
  await sync();
  await verify(guest,a.roomId,'只看名称');
  assert.equal(guest.store.listMessages(a.roomId).filter(m=>m.text==='只看名称').length,1);
  await host.call('link:revokeInvite',{linkId:a.sourceInviteId});
  const [photo,report] = uploaded.attachments;
  await assert.rejects(host.call('attachment:readPreview',{roomId:projectId,attachmentId:photo.id}),{code:'auth/file-access-denied'});
  await assert.rejects(host.call('delivery:save',{roomId:projectId,messageId:uploaded.messageId,attachmentId:report.id,kind:'attachment'}),{code:'auth/file-access-denied'});
  await assert.rejects(host.runtime.attachments.readPage(projectId,report.id),{code:'auth/file-access-denied'});
  await assert.rejects(host.call('chat:send',{projectId,text:'旧文件',attachments:[{id:report.id}]}),{code:'auth/file-access-denied'});
});

test('U-216 · 外部点名并上传附件，主机验证群缓存后仅派发一次', async t => {
  const host = await desktop(t,'主机'), guest = await desktop(t,'伙伴');
  const {projectId,ids} = createGroup(host,{withHistory:false});
  const {inviteCode} = await host.call('link:createInvite',{kind:'project_group',projectId});
  const joined = await guest.call('link:joinByCode',{inviteCode,broughtEmployeeIds:[]});
  const file = await guest.runtime.attachments.stageMarkdown(joined.roomId,'已核实的原始材料',owner);
  const input = {projectId:joined.roomId,remoteEmployeeIds:['peer:'+joined.hostNodeId+':'+ids[0]],
    triggerMessageId:'5818d610-1171-4831-8cc7-c5800a5296a9',text:'请审核附件',attachments:[{id:file.id}]};
  await guest.call('chat:send',input);
  await until(()=>host.requests.length===1);
  const trigger = host.store.listMessages(projectId).find(m=>m.text==='请审核附件');
  assert.equal(host.runtime.attachments.readBytes(projectId,trigger.attachments[0].id,owner).data.toString(),'已核实的原始材料');
  assert.match(JSON.stringify(host.requests[0].messages),new RegExp(trigger.attachments[0].id));
  await guest.call('chat:send',input);
  await guest.call('partner:sync',{id:joined.id});
  assert.equal(host.requests.length,1);
});
