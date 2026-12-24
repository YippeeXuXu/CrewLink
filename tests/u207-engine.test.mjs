import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { principalOf } from '../packages/runtime/shared.mjs';

const owner = {kind:'local-owner', callerId:'owner'};
const tool = (name, args) => [{type:'toolCall', id:'same-call-id', name, arguments:args}];

async function fixture(t) {
  const dataDir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(), 'u207-engine-'));
  const events = new EventEmitter();
  const turns = on(events,'turn'), approvals = on(events,'approval');
  const streamFn = (model, context, {signal}) => {
    const stream = new AssistantMessageEventStream();
    const reply = (body, stopReason = typeof body === 'string' ? 'stop' : 'toolUse') => {
      const content = typeof body === 'string' ? [{type:'text',text:body}] : body;
      const message = {role:'assistant',api:model.api,model:model.id,provider:model.provider,
        timestamp:Date.now(),content,stopReason,usage:{input:5,output:3,totalTokens:8,cacheRead:0,cacheWrite:0}};
      stream.push({type:'start',partial:message});
      stream.push({type:'done',reason:stopReason,message});
    };
    signal.addEventListener('abort',()=>reply([],'aborted'),{once:true});
    events.emit('turn',{reply,signal,messages:structuredClone(context.messages)});
    return stream;
  };
  const runtime = createCrewLinkRuntime({dataDir,streamFn,embeddingDir:null,localSkillDirs:[],
    autoMemoryIdleMs:0,autoMemoryIntervalMs:60_000,secretService:new Map()});
  t.after(async()=>{await runtime.close();rmSync(dataDir,{force:true,recursive:true});});
  runtime.initialize(owner);
  const {engine,workspaceStore:store,runLedger:ledger} = runtime;
  engine.subscribe(owner,event=>{
    if (event.type === 'approval_required') events.emit('approval',event.approval);
  });
  for (const id of ['ethan','alex','claire']) store.createEmployee({id,name:id},owner);
  const {id:projectId,localDir} = store.createProject({name:'并行核算',memberIds:['ethan','alex','claire']},owner);
  await store.setMember(projectId,'local:ethan','coordinator',owner);
  const start = (employeeId,text,actor=owner) => engine.startRun({employeeId,projectId,text},actor);
  const next = async () => (await turns.next()).value[0];
  const approval = async () => (await approvals.next()).value[0];
  return {runtime,engine,ledger,store,projectId,localDir,start,next,approval};
}

test('U-207 · 同群后派的空闲员工先交付，工具编号相同也按运行隔离写入和回复，整群空闲后才提取记忆',{timeout:10_000},async t=>{
  const {runtime,engine,ledger,store,projectId,localDir,start,next} = await fixture(t);
  const account = store.saveProviderAccount({vendor:'magpie',manualModels:['writer']},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'writer',reasoningEffort:'off'},owner);
  const a = start('ethan','核算一组');
  const first = await next();
  const b = start('alex','核算二组');
  assert.notEqual(a.chainRootId,b.chainRootId);
  assert.equal(ledger.getRun(b.runId).status,'running');
  const second = await next();
  assert.match(JSON.stringify(second.messages.at(-1)),/核算二组/);
  second.reply(tool('write_project_file',{relPath:'二组.txt',text:'二组结果'}));
  (await next()).reply('二组已完成');
  assert.equal((await b.completion).status,'committed');
  assert.equal(ledger.getRun(a.runId).status,'running');
  assert.equal(engine.isBusy(projectId,['alex']),false);
  assert.equal(engine.isBusy(projectId),true);
  assert.deepEqual(await runtime.autoMemory.run(owner),{processed:0,changed:0});
  first.reply(tool('write_project_file',{relPath:'一组.txt',text:'一组结果'}));
  const last = await next();
  assert.doesNotMatch(JSON.stringify(last.messages),/核算二组|二组结果/);
  last.reply('一组已完成');
  assert.equal((await a.completion).status,'committed');
  assert.equal(engine.isBusy(projectId),false);
  const replies = store.listMessages(projectId).filter(row=>row.role==='assistant');
  assert.deepEqual(replies.map(row=>row.runId),[b.runId,a.runId]);
  for (const [run,employee,id] of [[a,'ethan','一组'],[b,'alex','二组']]) {
    const message = replies.find(row=>row.runId===run.runId);
    assert.equal(message.authorPrincipalId,'local:'+employee);
    assert.equal(message.originMessageId,run.chainRootId);
    assert.ok(message.text.includes(id+'已完成'));
    assert.equal(message.process[0].fileReceipt.name,id+'.txt');
    assert.equal(readFileSync(join(localDir,id+'.txt'),'utf8'),id+'结果');
    assert.deepEqual(ledger.getToolCalls(run.runId).map(row=>[row.callId,row.outcome]),[['same-call-id','succeeded']]);
  }
  const scan = runtime.autoMemory.run(owner);
  (await next()).reply('[]');
  assert.deepEqual(await scan,{processed:1,changed:0});
});

test('U-207 · 无等待标志的重复接单也单飞，排队中改派协调员不转投，单次审批不跨运行',{timeout:10_000},async t=>{
  const {runtime,store,ledger,projectId,localDir,start,next,approval} = await fixture(t);
  store.updateEmployee('ethan',{sandbox:'read_only'},owner);
  const a = start('ethan','第一份');
  const b = start(undefined,'第二份');
  assert.equal(ledger.getRun(b.runId).status,'accepted');
  await store.setMember(projectId,'local:alex','coordinator',owner);
  const write = tool('write_project_file',{relPath:'原件.txt',text:'第一次批准'});
  (await next()).reply(write);
  const first = await approval();
  assert.equal(first.runId,a.runId);
  assert.equal(ledger.getRun(b.runId).status,'accepted');
  await runtime.approvalGateway.decideApproval(first.id,owner,'approve_once');
  (await next()).reply('首份完成');
  assert.equal((await a.completion).status,'committed');
  const second = await next();
  assert.match(JSON.stringify(second.messages),/首份完成/);
  second.reply(write);
  const other = await approval();
  assert.notEqual(other.id,first.id);
  assert.equal(other.employeeId,'ethan');
  assert.equal(other.runId,b.runId);
  assert.deepEqual(ledger.getToolCalls(b.runId),[]);
  await runtime.approvalGateway.decideApproval(other.id,owner,'deny');
  (await next()).reply('未覆写');
  assert.equal((await b.completion).status,'committed');
  assert.deepEqual(ledger.getToolCalls(b.runId),[]);
  assert.equal(readFileSync(join(localDir,'原件.txt'),'utf8'),'第一次批准');
});

test('U-207 · 派出人可接独立新单，停止原委派不停止新单，旧单不再回传',{timeout:10_000},async t=>{
  const {engine,ledger,store,projectId,start,next} = await fixture(t);
  const root = start('ethan','找同事复核');
  (await next()).reply(tool('delegate_work',{employeeId:'claire',task:'检查税率'}));
  await root.completion;
  const worker = await next();
  const [row] = ledger.delegations(root.chainRootId);
  assert.equal(engine.isBusy(projectId,['ethan']),false);
  assert.equal(engine.isBusy(projectId,['claire']),true);
  const other = start('ethan','另核对预算');
  const independent = await next();
  assert.equal((await engine.controlChain({runId:row.next.runId,action:'stop'},owner)).count,1);
  assert.equal(worker.signal.aborted,true);
  assert.equal(independent.signal.aborted,false);
  assert.equal(ledger.getDelegation(row.id).status,'cancelled');
  assert.deepEqual((await root.chainCompletion).members.map(m=>m.status),['succeeded','cancelled']);
  assert.equal(engine.isBusy(projectId),true);
  independent.reply('预算核对完成');
  assert.equal((await other.completion).status,'committed');
  assert.equal(store.listMessages(projectId).at(-1).originMessageId,other.chainRootId);
});

test('U-207 · 同群外部发起须显式授权，不能停止本方任务、跨员工引导或继承本机工具',{timeout:10_000},async t=>{
  const {engine,ledger,store,projectId,start,next} = await fixture(t);
  const peer = {kind:'peer-human',callerId:'peer',nodeId:'a'.repeat(64)};
  await store.setMember(projectId,principalOf(peer),'member',owner);
  store.updateEmployee('alex',{sandbox:'danger_full_access',approval:'never'},owner);
  const a = start('ethan','内部核对');
  const first = await next();
  assert.throws(()=>start('alex','未获授权',peer),{code:'auth/employee-invocation-denied'});
  assert.throws(()=>engine.cancelRun(a.runId,peer),{code:'auth/cancel-denied'});
  await store.setProjectGrant(projectId,principalOf(peer),{accessLevel:'coordinate'},owner);
  const b = start('alex','复核项目资料',peer);
  const second = await next();
  const names = second.messages.flatMap(m=>m.toolsAdded ?? []).map(tool=>tool.name);
  assert.ok(names.includes('read_project_file'));
  assert.ok(!names.some(name=>/local|shell|^web_|^mcp_|^crewlink_/.test(name)));
  assert.throws(()=>engine.steerRun({runId:b.runId,employeeId:'ethan',roomId:projectId,text:'错误引导'},owner),{code:'run/not-active'});
  await engine.controlChain({runId:a.runId,action:'stop'},owner);
  assert.equal(first.signal.aborted,true);
  assert.equal(ledger.getRun(a.runId).status,'cancelled');
  assert.equal(ledger.getRun(b.runId).status,'running');
  second.reply('核对完毕');
  assert.equal((await b.completion).status,'committed');
  assert.deepEqual(store.listMessages(projectId).map(m=>m.text),['内部核对','复核项目资料','核对完毕']);
});

test('U-207 · 取消排在独立任务之后的子委派，原员工手上任务继续且不补派',{timeout:10_000},async t=>{
  const {engine,ledger,projectId,start,next} = await fixture(t);
  const busy = start('alex','先做独立任务');
  const first = await next();
  const root = start('ethan','委派另一件事');
  (await next()).reply(tool('delegate_work',{employeeId:'alex',task:'核对第二份'}));
  await root.completion;
  const [row] = ledger.delegations(root.chainRootId);
  assert.equal(ledger.getRun(row.next.runId).status,'accepted');
  await engine.controlChain({runId:row.next.runId,action:'stop'},owner);
  assert.equal(ledger.getRun(row.next.runId).status,'cancelled');
  assert.equal(ledger.getRun(busy.runId).status,'running');
  first.reply('独立任务已完成');
  assert.equal((await busy.completion).status,'committed');
  engine.recoverDelegations();
  assert.equal(engine.isBusy(projectId),false);
});
