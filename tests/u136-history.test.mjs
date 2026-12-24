import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { handoffSections } from '../packages/runtime/context-compaction.mjs';
import { createDesktopService, DESKTOP_ACTOR as owner } from '../electron/desktop-service.mjs';
import { IpcRouter, registerDesktopRoutes } from '../electron/ipc-router.mjs';

const principal = 'local-owner:owner', steward = 'local:steward';
const dm = {roomId:'private:' + principal + ':steward',employeeId:'steward'};
const summary = marker => handoffSections.map((title,i)=>`${i+1}. ${title}：${i === 0 ? marker : '无'}`).join('\n');
const usage = {input:72,output:11,cacheRead:0,cacheWrite:0,totalTokens:83,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(),'crewlink-u136-history-'));
  const requests = [], secretService = new Map();
  let runtime, service, router, gate, nextSummary, nextTurn, sequence = 0;
  const frame = {url:'file:///test.html'};
  function streamFn(model, request, {signal}) {
    const output = new AssistantMessageEventStream();
    const compact = request.systemPrompt?.includes('上下文交接') === true;
    requests.push({compact,model:model.id,body:JSON.stringify(request)});
    const turn = !compact && nextTurn;
    const text = compact ? nextSummary ?? summary('核验交接-' + ++sequence) : turn?.text ?? '工作已完成。';
    if (compact) nextSummary = undefined;
    else nextTurn = undefined;
    const pause = compact && gate;
    if (pause) { gate = undefined; pause.started.resolve(); }
    queueMicrotask(async () => {
      if (pause && !signal.aborted) {
        signal.addEventListener('abort',pause.end.resolve,{once:true});
        await pause.end.promise;
      }
      const message = { role:'assistant',api:model.api,provider:model.provider,model:model.id,usage:structuredClone(usage),
        timestamp:Date.now(),stopReason:signal.aborted?'aborted':turn?'toolUse':'stop',
        content:[{type:'text',text},...(turn?.tools ?? [])] };
      if (signal.aborted) return output.push({type:'error',reason:'aborted',error:message});
      output.push({type:'start',partial:message});
      output.push({type:'text_delta',contentIndex:0,delta:text,partial:message});
      output.push({type:'done',reason:message.stopReason,message});
    });
    return output;
  }
  function open() {
    runtime = createCrewLinkRuntime({dataDir,secretService,streamFn});
    service = createDesktopService({runtime,dataDir,secretService});
    router = registerDesktopRoutes(new IpcRouter({fileUrl:frame.url,webContentsId:1}),service);
  }
  async function close() { await service.close(); await runtime.close(); }
  open();
  t.after(async () => { await close(); rmSync(dataDir,{recursive:true,force:true}); });
  const store = runtime.workspaceStore;
  const account = store.saveProviderAccount({vendor:'magpie',manualModels:['wide','small'],
    contextWindowByModel:{small:64000,wide:256000}},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'wide',reasoningEffort:'off'},owner);
  const invoke = (method, input) => router.dispatch('crewlink:knowledge:'+method,
    {sender:{id:1,mainFrame:frame},senderFrame:frame},input);
  const post = (roomId,text,extra) => runtime.workspaceStore.appendMessage({roomId,text,
    audience:[principal,steward],visibilityScope:'room_public',...extra},owner);
  return {dataDir,requests,post,invoke,account,get runtime(){return runtime;},get store(){return runtime.workspaceStore;},
    async restart() { await close(); open(); },
    replyOnce(text) { nextSummary = text; },
    useTools(text,tools) { nextTurn={text,tools}; },
    pause() { gate = {started:Promise.withResolvers(),end:Promise.withResolvers()};return gate; },
    async send(input,actor=owner) {
      const run = runtime.engine.startRun({text:'下一步',...input},actor);
      assert.equal((await run.completion).status,'committed');
      return requests.at(-1).body;
    }};
}

test('U-136 · 手动整理、更新、原文检索与重启后恢复均改变真实请求，未决写入不重放',async t => {
  const f = fixture(t);
  const first = f.post(dm.roomId,'原始样本-19025。' + '甲'.repeat(4000));
  f.post(dm.roomId,'最近纠正：本周交付。');
  const state = await f.invoke('compress',dm);
  assert.equal(state.modelId,'wide');
  assert.equal(state.contextWindow,256000);
  assert.ok(state.active && state.beforeTokens > state.afterTokens && state.releasedTokens > 0);
  assert.match(state.summary,/核验交接-1/);
  assert.equal(state.sources[0].messageId,first.messageId);
  assert.match(f.requests[0].body,/原始样本-19025/);
  assert.equal(f.store.listMessages(dm.roomId).length,2);
  assert.equal((await f.invoke('search',{roomId:dm.roomId,query:'19025'}))[0].messageId,first.messageId);
  for (const finished of [false,true]) {
    const ledger = f.runtime.runLedger;
    const {runId} = ledger.recordAccepted({roomId:dm.roomId,triggerMessageId:'old-'+finished,employeePrincipalId:steward});
    ledger.markRunning(runId);
    ledger.recordToolDispatched(runId,{callId:'write',idempotency:'non_idempotent'});
    if (finished) ledger.recordToolFinished(runId,{callId:'write'});
  }
  await f.restart();
  assert.equal(f.requests.length,1);
  assert.deepEqual(f.runtime.recoveredRuns.map(row=>[row.status,row.autoRetryAllowed]),
    [['outcome_unknown',false],['interrupted',false]]);
  const next = await f.send({});
  assert.match(next,/核验交接-1/);
  assert.match(next,/最近纠正/);
  assert.doesNotMatch(next,/原始样本-19025/);
  const measured = await f.invoke('status',dm);
  assert.equal(measured.occupancySource,'request');
  assert.equal(measured.estimatedTokens,f.store.listMessages(dm.roomId).at(-1).contextTrace.window.estimatedTokens);
  const updated = await f.invoke('compress',dm);
  assert.match(f.requests.at(-1).body,/核验交接-1/);
  assert.match(updated.summary,/核验交接-2/);
  assert.equal(updated.occupancySource,'history');
  assert.equal((await f.invoke('restore',dm)).restored,true);
  await f.restart();
  const restored = await f.send({});
  assert.match(restored,/原始样本-19025/);
  assert.doesNotMatch(restored,/核验交接-/);
});

test('U-136 · 同群两位员工使用不同窗口并发执行，窄窗整理不阻塞宽窗，不串项目', {timeout:15000},async t=>{
  const f = fixture(t);
  const roomId='shared';
  f.store.createProject({id:roomId,includeSteward:true},owner);
  f.store.createProject({id:'another',includeSteward:true},owner);
  f.store.createEmployee({id:'small',name:'小窗',providerAccountId:f.account.id,modelId:'small'},owner);
  await f.store.setMember(roomId,'local:small','executor',owner);
  for (let i=0;i<12;i++) f.post(roomId,'组内样本-'+i+'。'+'乙'.repeat(3200),{audience:[principal,steward,'local:small']});
  const gate=f.pause();
  const {runs}=f.runtime.engine.startGroupRuns({projectId:roomId,employeeIds:['small','steward'],text:'分头整理'},owner);
  await gate.started.promise;
  const wide=await runs.find(row=>row.employeeId==='steward').completion;
  assert.equal(wide.status,'committed');
  const wideBody=f.requests.find(row=>row.model==='wide').body;
  assert.match(wideBody,/组内样本-0/);
  assert.doesNotMatch(wideBody,/核验交接/);
  gate.end.resolve();
  assert.equal((await runs.find(row=>row.employeeId==='small').completion).status,'committed');
  const small=f.requests.find(row=>row.model==='small' && !row.compact);
  assert.match(small.body,/核验交接-1/);
  assert.doesNotMatch(small.body,/组内样本-0。乙{500}/);
  assert.equal((await f.invoke('status',{roomId,employeeId:'small'})).contextWindow,64000);
  assert.equal((await f.invoke('status',{roomId,employeeId:'small'})).active,true);
  assert.equal((await f.invoke('status',{roomId,employeeId:'steward'})).active,false);
  assert.doesNotMatch(await f.send({projectId:'another'}),/核验交接|组内样本/);
  await assert.rejects(f.invoke('status',{roomId:'another',employeeId:'small'}),{code:'auth/context-revoked'});
});

test('U-136 · 汇总按发起人、文件与受众重验，外部伙伴授权收紧后请求中不再出现摘要或原文',async t=>{
  const f=fixture(t), roomId='external';
  const actor={kind:'peer-human',callerId:'peer',nodeId:'b'.repeat(64)}, peer='human:'+actor.nodeId;
  f.store.createProject({id:roomId,includeSteward:true},owner);
  await f.store.setMember(roomId,peer,'member',owner);
  await f.store.setProjectGrant(roomId,peer,{accessLevel:'coordinate'},owner);
  const file=f.post(roomId,'共享报表-835',{audience:[principal,steward,peer],fileIds:[roomId],visibilityScope:'file_read_required'});
  f.post(roomId,'员工不可见-317',{audience:[principal,peer]});
  const ctx={actor,roomId,projectId:roomId,employeeId:'steward'};
  const knowledge=f.runtime.knowledge;
  knowledge.saveCheckpoint(ctx,{scope:knowledge.checkpointScope(ctx),sources:[file],summary:summary('外部交接-824'),
    throughSeq:file.seq,tainted:true,beforeTokens:2800,afterTokens:500,expectedCreatedAt:null});
  assert.doesNotMatch(await f.send({projectId:roomId}),/外部交接-824|员工不可见-317/);
  const valid=await f.send({projectId:roomId},actor);
  assert.match(valid,/外部交接-824/);
  assert.doesNotMatch(valid,/员工不可见-317/);
  await f.store.setProjectGrant(roomId,peer,{accessLevel:'same_as_owner',fileGrant:'chat_only'},owner);
  const revoked=await f.send({projectId:roomId},actor);
  assert.doesNotMatch(revoked,/外部交接-824|共享报表-835|员工不可见-317/);
});

test('U-136 · 压缩期间改动原消息受众会丢弃在途结果，后续请求不会使用过期摘要',async t=>{
  const f=fixture(t), input={roomId:'changed',employeeId:'steward'};
  f.store.createProject({id:input.roomId,includeSteward:true},owner);
  const row=f.post(input.roomId,'核准前原文。'+'丙'.repeat(2000));
  const gate=f.pause(), pending=f.invoke('compress',input);
  await gate.started.promise;
  assert.equal((await f.invoke('status',input)).compacting,true);
  const db=new DatabaseSync(join(f.dataDir,'workspace.sqlite'));
  try { db.prepare("UPDATE messages SET data=json_set(data,'$.audience',json(?)) WHERE message_id=?")
    .run(JSON.stringify(['local:steward']),row.messageId); }
  finally { db.close(); }
  gate.end.resolve();
  await assert.rejects(pending,{code:'auth/context-revoked'});
  assert.equal((await f.invoke('status',input)).active,false);
  assert.doesNotMatch(await f.send({projectId:input.roomId}),/核验交接|核准前原文/);
});

test('U-136 · 停止与无效结果保留旧检查点，恢复操作不会被较晚返回的压缩覆盖',async t=>{
  const f=fixture(t);
  f.post(dm.roomId,'可恢复的原文。'+'丁'.repeat(2000));
  const saved=await f.invoke('compress',dm);
  f.replyOnce('不完整的摘要');
  await assert.rejects(f.invoke('compress',dm),{code:'knowledge/invalid-summary'});
  assert.equal((await f.invoke('status',dm)).summary,saved.summary);
  const gate=f.pause(), pending=f.invoke('compress',dm);
  await gate.started.promise;
  const cancellation=assert.rejects(pending,{code:'run/cancelled'});
  await f.invoke('compress',{...dm,cancel:true});
  await cancellation;
  assert.equal((await f.invoke('status',dm)).summary,saved.summary);
  assert.match(await f.send({}),/核验交接-1/);
  const late=f.pause(), update=f.invoke('compress',dm);
  await late.started.promise;
  await f.invoke('restore',dm);
  late.end.resolve();
  await assert.rejects(update,{code:'knowledge/changed'});
  const body=await f.send({});
  assert.doesNotMatch(body,/核验交接/);
  assert.match(body,/可恢复的原文/);
});

test('U-136 · 窗口回读实际注入量，只列单次与批量读取成功的文件名，移除权限后隐藏',async t=>{
  const f=fixture(t), input={roomId:'evidence',employeeId:'steward'};
  const project=f.store.createProject({id:input.roomId,includeSteward:true},owner);
  f.store.updateEmployee(input.employeeId,{providerAccountId:f.account.id,modelId:'small'},owner);
  for (const name of ['一.txt','二.txt','三.txt']) writeFileSync(join(project.localDir,name),'测算-'+name);
  f.useTools('分段核对'+'戊'.repeat(28000),[
    {type:'toolCall',id:'read-one',name:'read_project_file',arguments:{relPath:join(project.localDir,'一.txt')}},
    {type:'toolCall',id:'read-many',name:'read_project_files',arguments:{relPaths:['二.txt','不存在.txt','三.txt']}},
  ]);
  const body=await f.send({projectId:project.id});
  assert.match(body,/核验交接-/);
  const saved=await f.invoke('status',input);
  assert.equal(saved.occupancySource,'request');
  assert.deepEqual(new Set(saved.fileSources),new Set(['一.txt','二.txt','三.txt']));
  assert.ok(!JSON.stringify(saved).includes(project.localDir));
  await f.store.updateProject(project.id,{sandboxLimit:'read_only'},owner);
  const after=await f.invoke('status',input);
  assert.equal(after.active,false);
  assert.equal(after.occupancySource,'history');
  assert.deepEqual(after.fileSources,[]);
});

test('U-136 · 切换小窗不发送过大的旧摘要，重新整理失败时大窗仍能复用原检查点',async t=>{
  const f=fixture(t);
  f.post(dm.roomId,'原始依据。'+'己'.repeat(40000)+'仍可恢复的原文');
  f.replyOnce(summary('大窗口专用交接'+'庚'.repeat(36000)));
  const saved=await f.invoke('compress',dm);
  assert.ok(saved.active);
  f.store.updateEmployee(dm.employeeId,{providerAccountId:f.account.id,modelId:'small'},owner);
  const narrow=await f.invoke('status',dm);
  assert.equal(narrow.checkpointTooLarge,true);
  assert.equal(narrow.active,false);
  f.replyOnce('摘要失效');
  const retried=await f.send({});
  assert.doesNotMatch(retried,/大窗口专用交接/);
  assert.match(retried,/仍可恢复的原文/);
  f.store.updateEmployee(dm.employeeId,{modelId:'wide'},owner);
  assert.equal((await f.invoke('status',dm)).createdAt,saved.createdAt);
  assert.match(await f.send({}),/大窗口专用交接/);
});
