import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {createDesktopService} from '../electron/desktop-service.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { discussionRoutes } from '../electron/discussion-routes.mjs';
import { DESKTOP_SCHEMAS, validateSchema } from '../electron/ipc-router.mjs';
const actor={kind:'local-owner',callerId:'owner'};
async function fixture(t, options = {}) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-discuss-')));
  const records=[], events=[], pending=[];
  const streamFn=(model,context,{signal})=>{
    const stream=new AssistantMessageEventStream();
    records.push({model:model.id,context:structuredClone(context)});
    let finished=false;
    const done=(content,stopReason='stop')=>{
      if(finished) return;
      finished=true;
      const message={role:'assistant',content:typeof content==='string'?[{type:'text',text:content}]:content,model:model.id,api:model.api,
        provider:model.provider,timestamp:Date.now(),usage:{input:10,output:3,cacheRead:0,cacheWrite:0,totalTokens:13},stopReason};
      stream.push({type:'start',partial:message});stream.push({type:'done',reason:stopReason,message});
    };
    signal?.addEventListener('abort',()=>done([],'aborted'),{once:true});
    pending.push(done);
    return stream;
  };
  const runtime=createCrewLinkRuntime({dataDir:root,rootDir:root,localSkillDirs:[],secretService:new Map(),streamFn,...options});
  runtime.initialize(actor);
  runtime.engine.subscribe(actor,event=>events.push(event));
  const store=runtime.workspaceStore;
  const projectId=store.createProject({name:'报价'},actor).id;
  for(const [id,name] of [['sales','业务员'],['audit','审核员']]) {
    store.createEmployee({id,name},actor);
    await store.setMember(projectId,'local:'+id,'executor',actor);
  }
  const makeRoutes=()=>discussionRoutes({runtime,actor,dataDir:root,redact:value=>value,requireRoomId:id=>id});
  let routes=makeRoutes();
  t.after(async()=>{routes.close();await runtime.close();rmSync(root,{recursive:true,force:true});});
  const wait=async(count=1)=>{
    for(let i=0;i<600 && pending.length<count;i++) await new Promise(r=>setTimeout(r,5));
    assert.ok(pending.length>=count,'waiting for '+count+' model calls, got '+pending.length);
    return pending.shift();
  };
  return {root,projectId,runtime,store,records,events,wait,call:(name,input)=>routes.handlers['discussion:'+name](input),reopen:()=>{routes.close();routes=makeRoutes();}};
}
test('steering stays on one run, a paused chain never starts its mentioned successor',async t=>{
  const {projectId,runtime,wait,store,events,records}=await fixture(t);
  const run=runtime.engine.startRun({projectId,employeeId:'sales',text:'核算含税价'},actor);
  const first=await wait();
  runtime.engine.steerRun({runId:run.runId,text:'更正，按未税价'},actor);
  await runtime.engine.controlChain({runId:run.runId,action:'pause'},actor);
  first('先看含税价');
  const next=await wait();
  assert.match(JSON.stringify(records[1].context),/更正，按未税价/);
  next('未税价 80 元。@审核员 帮忙复核');
  assert.equal((await run.completion).status,'committed');
  assert.equal(records.length,2);
  assert.ok(events.some(e=>e.chain?.paused && e.chain.chainRootId===run.chainRootId && !('remaining' in e.chain)));
  assert.deepEqual(store.listMessages(projectId).map(m=>m.text),['核算含税价','更正，按未税价','未税价 80 元。@审核员 帮忙复核']);
  assert.throws(()=>runtime.engine.steerRun({runId:run.runId,text:'已结束'},actor),{code:'run/not-active'});
});
test('Wave 1 · steering accepts more than 64,000 characters in both IPC and the running turn',async t=>{
  const {runtime,wait,store,records,projectId}=await fixture(t);
  const run=runtime.engine.startRun({projectId,employeeId:'sales',text:'首轮要求'},actor);
  const finish=await wait();
  const text='a'.repeat(65_537)+'末尾标', valid={runId:run.runId,text};
  const invalid={...valid,text:123};
  const schema=DESKTOP_SCHEMAS['chat:steer'];
  assert.throws(()=>validateSchema(invalid,schema),{code:'ipc/invalid-payload'});
  assert.throws(()=>runtime.engine.steerRun(invalid,actor),{code:'chat/invalid-text'});
  runtime.engine.steerRun(validateSchema(valid,schema),actor);
  finish('收到补充');
  (await wait())('已按补充完成');
  assert.equal((await run.completion).status,'committed');
  assert.ok(JSON.stringify(records[1].context).includes(text));
  assert.equal(store.listMessages(projectId).filter(m=>m.text===text).length,1);
});
test('steering adds an owner directory and document to the running tool set',async t=>{
  const {runtime,wait,store,records}=await fixture(t);
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-steer-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'note.md'),'原文');
  store.updateEmployee('sales',{sandbox:'danger_full_access',approval:'never'},actor);
  const run=runtime.engine.startRun({employeeId:'sales',text:'整理材料'},actor);
  const first=await wait();
  runtime.engine.steerRun({runId:run.runId,text:'使用 '+dir+' 和 '+join(dir,'note.md')},actor);
  first('收到');
  const second=await wait();
  assert.match(JSON.stringify(records[1].context),/read_local_document/);
  second([{type:'toolCall',name:'write_local_file',id:'write',arguments:{path:join(dir,'done.md'),content:'完成'}}],'toolUse');
  (await wait())('完成');
  assert.equal((await run.completion).status,'committed');
  assert.ok(existsSync(join(dir,'done.md')));
  assert.deepEqual(runtime.approvalGateway.listApprovals(),[]);
});
test('U-190 · a correction between serial writes keeps the first receipt, holds the next write and suppresses replay',async t=>{
  const {runtime,root,wait,store,events,records}=await fixture(t);
  store.updateEmployee('sales',{sandbox:'danger_full_access',approval:'never'},actor);
  const file=join(root,'完成.md'), next=join(root,'过期.md');
  const write=(id,path)=>({type:'toolCall',id,name:'write_local_file',arguments:{path,content:'本轮结果'}});
  const run=runtime.engine.startRun({employeeId:'sales',text:'在 '+root+' 写两份结果'},actor);
  const unsubscribe=runtime.engine.subscribe(actor,event=>{
    if (event.type==='tool_end' && event.callId==='first')
      runtime.engine.steerRun({runId:run.runId,text:'后面那份先别写'},actor);
  });
  t.after(unsubscribe);
  (await wait())([write('first',file),write('later',next)],'toolUse');
  const second=await wait();
  assert.equal(existsSync(file),true);
  assert.equal(existsSync(next),false);
  const messages=records[1].context.messages;
  assert.equal(messages.filter(m=>m.role==='toolResult' && m.toolCallId==='first' && !m.isError).length,1);
  assert.match(JSON.stringify(messages),/这步尚未执行.*后面那份先别写/s);
  assert.equal(events.some(e=>e.type==='tool_start' && e.callId==='later'),false);
  assert.equal(events.filter(e=>e.steeringApplied===true).length,1);
  second([write('duplicate',file)],'toolUse');
  (await wait())('只写了第一份');
  assert.equal((await run.completion).status,'committed');
  assert.match(JSON.stringify(records[2].context.messages),/已有执行回执/);
  assert.deepEqual(runtime.runLedger.getToolCalls(run.runId).map(row=>row.callId),['first']);
});

test('U-190 · live file events use a safe basename and search receipts carry the returned count',async t=>{
  const {root,runtime,store,wait,events}=await fixture(t);
  store.updateEmployee('sales',{sandbox:'danger_full_access',approval:'never'},actor);
  const file=join(root,'项目资料.md');
  writeFileSync(file,'唯一匹配内容');
  const run=runtime.engine.startRun({employeeId:'sales',text:'核对 '+file},actor);
  (await wait())([{type:'toolCall',id:'read',name:'read_local_file',arguments:{path:file}}],'toolUse');
  (await wait())([{type:'toolCall',id:'search',name:'search_local_files',arguments:{path:root,query:'唯一匹配内容',extensions:['md']}}],'toolUse');
  (await wait())('完成');
  assert.equal((await run.completion).status,'committed');
  const start=events.find(e=>e.type==='tool_start' && e.callId==='read');
  assert.equal(start.fileName,'项目资料.md');
  assert.ok(!JSON.stringify(start).includes(root));
  assert.equal(events.find(e=>e.type==='tool_end' && e.callId==='search').result.details.count,1);
});

test('stopping a chain interrupts parallel members, unrelated rooms finish normally',async t=>{
  const {projectId,runtime,wait}=await fixture(t);
  const {runs}=runtime.engine.startGroupRuns({projectId,employeeIds:['sales','audit'],text:'分头作答'},actor);
  const other=runtime.engine.startRun({employeeId:'sales',text:'单聊'},actor);
  await wait(3);await wait(2);
  const last=await wait();
  const {count}=await runtime.engine.controlChain({runId:runs[0].runId,action:'stop'},actor);
  assert.equal(count,2);
  for(const run of runs) assert.equal((await run.completion).status,'cancelled');
  last('不受影响');assert.equal((await other.completion).status,'committed');
});
test('parallel answers are blind, only selected sources are included, saved topics reopen and revoke',async t=>{
  const {projectId,wait,store,call,records,events,reopen}=await fixture(t);
  const audience=store.getProject(projectId).members.map(m=>m.principalId);
  const earlier=store.appendMessage({roomId:projectId,audience,text:'绝不带入的阶段甲',visibilityScope:'room_public'},actor);
  const row=store.appendMessage({roomId:projectId,audience,text:'阶段乙预算五万',visibilityScope:'room_public',replyTo:{messageId:earlier.messageId}},actor);
  const input={roomId:projectId,messageIds:[row.messageId],employeeIds:['sales','audit'],requestId:'ask-one',text:'给出估算'};
  const answers=call('ask',input);
  (await wait(2))('独立意见甲'); (await wait())('独立意见乙');
  const topic=await answers;
  assert.equal(topic.turns[0].answers.length,2);
  assert.deepEqual(call('list',input),[]);
  assert.equal(events.length,0);
  for(const {context} of records){
    assert.doesNotMatch(JSON.stringify(context),/绝不带入|独立意见/);assert.match(JSON.stringify(context),/阶段乙预算/);
    assert.deepEqual(context.tools,[]);
  }
  const more=call('ask',{...input,topicId:topic.topicId,requestId:'ask-two',text:'继续分析'});
  (await wait(2))('甲续'); (await wait())('乙续'); await more;
  assert.doesNotMatch(JSON.stringify(records[2]),/独立意见乙/);
  assert.doesNotMatch(JSON.stringify(records[3]),/独立意见甲/);
  const key={roomId:input.roomId,topicId:topic.topicId};
  call('keep',{...key,title:'第二期'});reopen();
  assert.equal(call('open',key).turns.length,2);
  assert.equal(store.listMessages(projectId).length,2);
  const other=store.createProject({includeSteward:true,name:'不同项目'},actor);
  await assert.rejects(call('ask',{...input,employeeIds:['steward'],roomId:other.id}),{code:'auth/context-revoked'});
  await store.setMember(projectId,'local:audit',null,actor);
  assert.deepEqual(call('list',input),[]);
  assert.throws(()=>call('open',key));
});
test('discussion saves long answers before slower participants finish and isolates errors without expiring an active discussion',async t=>{
  const {projectId:roomId,call,wait,reopen}=await fixture(t, {streamIdleTimeoutMs:600_000});
  const input={roomId,messageIds:[],employeeIds:['sales','audit'],requestId:'separate',text:'分别核对'};
  const first=call('ask',input);
  (await wait(2))([], 'error');
  (await wait())('第一份答复');
  const topic=await first;
  assert.deepEqual(topic.turns[0].answers[0],{employeeId:'sales',failed:true});
  const key={roomId,topicId:topic.topicId};
  call('keep',{...key,title:'独立计时'});
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=call('ask',{...input,...key,requestId:'long'});
  await new Promise(setImmediate);
  const slow=await wait(2), fast=await wait();
  const long='完整意见'.repeat(7000);
  fast(long);
  await new Promise(setImmediate);
  assert.equal(call('open',key).turns[1].answers[0].text,long);
  t.mock.timers.tick(299_999);
  assert.equal(call('open',key).turns[1].answers.length,1);
  t.mock.timers.tick(2);
  slow('继续完成');
  const result=await pending;
  assert.equal(result.turns[1].answers[0].text,'继续完成');
  assert.equal(result.turns[1].answers[1].text,long);
  reopen();
  assert.deepEqual(call('open',key),result);
});

test('Wave 1 · an eleven-person discussion waits for light-mode slots, keeps independent answers and accepts longer questions',async t=>{
  const {projectId:roomId,store,call,wait,runtime,records}=await fixture(t);
  runtime.audit.configure({lightMode:true},actor);
  const employeeIds=['sales','audit'];
  for(let i=2;i<11;i++){
    const id='discuss'+i;
    store.createEmployee({id,name:'讨论成员'+i},actor);
    await store.setMember(roomId,'local:'+id,'executor',actor);
    employeeIds.push(id);
  }
  const audience=store.getProject(roomId).members.map(row=>row.principalId);
  const source=store.appendMessage({roomId,text:'a'.repeat(98_000)+'资料尾部',visibilityScope:'room_public',audience},actor);
  const input={roomId,requestId:'large',messageIds:[source.messageId],employeeIds,text:'b'.repeat(16_001)};
  const schema=DESKTOP_SCHEMAS['discussion:ask'];
  for (const patch of [{employeeIds:[]},{employeeIds:[...employeeIds,'sales']},{text:' '}])
    assert.throws(()=>validateSchema({...input,...patch},schema),{code:'ipc/invalid-payload'});
  const waiting=call('ask',validateSchema(input,schema));
  (await wait(8))('第一位答复');
  assert.equal(records.length,8);
  for(let i=1;i<11;i++) (await wait())('独立答复'+i);
  const {turns}=await waiting;
  assert.deepEqual(turns[0].answers.map(answer=>answer.employeeId),employeeIds);
  assert.ok(turns[0].answers.every(answer=>!answer.failed));
  assert.equal(records.length,11);
  for(const {context} of records) {
    assert.ok(JSON.stringify(context).includes('资料尾部'));
    assert.ok(!JSON.stringify(context).includes('第一位答复'));
  }
});

test('discussion continues past turn 51 and keeps its history after saving and reopening',async t=>{
  const {projectId:roomId,call,wait,records,reopen}=await fixture(t);
  const input={roomId,requestId:'continuing',messageIds:[],employeeIds:['sales'],text:'继续'};
  for(let i=1;i<=52;i++){
    const next=call('ask',input);
    (await wait())('答复'+i);
    const topic=await next;
    input.topicId=topic.topicId;
    assert.equal(topic.turns.length,i);
    if(i===51){
      call('keep',{roomId,topicId:topic.topicId,title:'长讨论'});
      reopen();
    }
  }
  assert.equal(records.length,52);
  assert.match(JSON.stringify(records.at(-1).context.messages),/答复51/);
  reopen();
  const saved=call('open',{roomId,topicId:input.topicId});
  assert.equal(saved.turns.length,52);
  assert.equal(saved.turns.at(-1).answers[0].text,'答复52');
});

test('separate profiles cannot bind each other or the installation data root as working folders',async t=>{
  const {store,projectId}=await fixture(t);
  assert.equal(store.canBindPath(store.defaultProjectsRoot),true);
  const sibling=join(store.defaultProjectsRoot,'..','profiles','other','projects','data');
  assert.equal(store.canBindPath(sibling),false);
  await assert.rejects(store.updateProject(projectId,{workspaceDir:sibling},actor),{code:'file/protected-path'});
  assert.throws(()=>store.setDefaultProjectsRoot(join(store.defaultProjectsRoot,'..'),actor),{code:'file/protected-path'});
});
test('opt-in helper models have separate prompts, attribution, no tools, and no separate public message',async t=>{
  const {store,wait,call,records,runtime}=await fixture(t);
  const account=store.saveProviderAccount({vendor:'magpie',manualModels:['fast-mini','main']},actor);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'main',reasoningEffort:'off'},actor);
  assert.equal(store.helperModel('sales'),null);
  const model={providerAccountId:account.id,modelId:'fast-mini'};
  call('configure',{employeeId:'sales',model});
  assert.equal(runtime.audit.metrics(actor,store).helpersEnabled,true);
  runtime.audit.configure({helperPrompt:'只核对单价。'},actor);
  const run=runtime.engine.startRun({employeeId:'sales',text:'起草报价'},actor);
  (await wait())([{type:'toolCall',name:'delegate_review',id:'independent',arguments:{questions:['只算甲','只算乙']}}],'toolUse');
  (await wait(2))('甲 100');(await wait())('乙 101');
  const last=await wait();
  assert.equal(records[1].model,'fast-mini');assert.equal(records[2].model,'fast-mini');
  assert.doesNotMatch(JSON.stringify(records[1].context),/只算乙/);
  assert.deepEqual(records[1].context.tools,[]);
  assert.match(records[1].context.systemPrompt,/只核对单价。不可执行操作/);
  assert.match(JSON.stringify(records[3].context),/乙 101/);
  last('核定报价 101');assert.equal((await run.completion).status,'committed');
  const log=store.listMessages('private:local-owner:owner:sales');
  assert.equal(log.length,2);assert.doesNotMatch(JSON.stringify(log),/只算甲|甲 100/);
  const summary=runtime.usageLedger.summary();
  assert.equal(summary.totals.requestCount,4);
  assert.equal(summary.totals.totalTokens,52);
  assert.deepEqual(summary.byEmployee.map(row=>[row.employeeId,row.totalTokens]),[['sales',52]]);
  assert.deepEqual(summary.byModel.map(row=>[row.modelId,row.totalTokens]),[['main',26],['fast-mini',26]]);
  assert.deepEqual(runtime.usageLedger.listAttempts().map(row=>row.purpose),['main','helper','helper','main']);
  runtime.audit.configure({helperPrompt:'',helpersEnabled:false},actor);
  const paused=runtime.engine.startRun({employeeId:'sales',text:'再起草'},actor);
  (await wait())('独立完成');
  assert.equal((await paused.completion).status,'committed');
  assert.doesNotMatch(JSON.stringify(records.at(-1).context),/delegate_review/);
  assert.deepEqual(store.helperModel('sales'),model);
  call('configure',{employeeId:'sales',model:null});
  assert.equal(store.helperModel('sales'),null);
  call('configure',{employeeId:'sales',model});
  store.updateEmployee('sales',{sandbox:'read_only'},actor);
  assert.deepEqual(store.helperModel('sales'),model);
  call('configure',{employeeId:'sales',model});
  assert.deepEqual(store.helperModel('sales'),model);
});

const toolCall = (name, args = {}, id = name) => ({ type:'toolCall', name, id, arguments:args });
const delegate = (questions = ['核对材料']) => toolCall('delegate_review', {questions});
async function helperFixture(t) {
  const f = await fixture(t);
  const account = f.store.saveProviderAccount({vendor:'magpie',manualModels:['fast-mini','main']},actor);
  f.store.setDefaultModelConfig({providerAccountId:account.id,modelId:'main',reasoningEffort:'off'},actor);
  f.call('configure',{employeeId:'sales',model:{providerAccountId:account.id,modelId:'fast-mini'}});
  f.runtime.audit.configure({helpersEnabled:true},actor);
  const start = (extra = {}) => f.runtime.engine.startRun({projectId:f.projectId,employeeId:'sales',text:'请复核',...extra},actor);
  const stage = async (room, text) => {
    const path = join(f.root,'材料.txt');
    writeFileSync(path,text);
    return f.runtime.attachments.stage(room,{path},actor);
  };
  return {...f,start,stage,dir:f.store.getProject(f.projectId).localDir};
}

test('helper lists and reads authorized project files in isolation, with repeated reviews, additional reads and private findings',async t=>{
  const {dir,start,store,projectId,wait,records,runtime,events} = await helperFixture(t);
  writeFileSync(join(dir,'报价.txt'),'文件底价 861');
  store.appendMessage({roomId:projectId,text:'不应传给助手的往事',audience:['local-owner:owner','local:sales'],visibilityScope:'room_public'},actor);
  const run = start();
  (await wait())([delegate()],'toolUse');
  (await wait())([toolCall('list_project_files')],'toolUse');
  const read = await wait();
  assert.deepEqual(records[1].context.tools.map(tool=>tool.name).sort(),['list_project_files','read_chat_attachment','read_project_file','read_project_files']);
  assert.doesNotMatch(JSON.stringify(records[1]),/往事|文件底价/);
  assert.match(JSON.stringify(records[2].context.messages.at(-1)),/报价.txt/);
  read([toolCall('read_project_file',{relPath:'报价.txt'})],'toolUse');
  const finish = await wait();
  assert.match(JSON.stringify(records[3].context.messages.at(-1)),/文件底价 861/);
  assert.ok(records[3].context.tools.some(tool=>tool.name==='read_project_file'));
  finish(Array.from({length:11},(_,i)=>toolCall('read_project_file',{relPath:'报价.txt'},'extra'+i)),'toolUse');
  (await wait())('核对结果为 861');
  assert.equal(records[4].context.messages.filter(row=>row.role==='toolResult').length,13);
  const main = await wait();
  assert.equal(records[5].model,'main');
  const result = records[5].context.messages.find(m=>m.role==='toolResult');
  assert.deepEqual(JSON.parse(result.content[0].text),{findings:[{question:1,completed:true,finding:'核对结果为 861'}]});
  assert.doesNotMatch(JSON.stringify(result),/文件底价/);
  main([toolCall('delegate_review',{questions:['再查']},'retry')],'toolUse');
  (await wait())('再次核实');
  assert.equal(records.at(-1).model,'fast-mini');
  (await wait())('已复核');
  assert.equal((await run.completion).status,'committed');
  const reply = store.listMessages(projectId).at(-1);
  assert.equal(reply.visibilityScope,'file_read_required');
  assert.doesNotMatch(JSON.stringify([reply,events]),/核对结果为 861|文件底价/);
  assert.equal(runtime.usageLedger.summary().byModel.find(m=>m.modelId==='fast-mini').requestCount,5);
});

test('helper can inspect a shared chat attachment but cannot see staged, hidden or other-room attachments',async t=>{
  const {stage,start,wait,records,store,projectId} = await helperFixture(t);
  const visible = await stage(projectId,'本轮资料 298');
  const staged = await stage(projectId,'未发出的资料');
  const hidden = await stage(projectId,'仅审核员可见');
  const other = await stage(store.createProject({name:'隔离项目'},actor).id,'另一项目资料');
  store.appendMessage({roomId:projectId,text:'限审核',attachments:[hidden],audience:['local-owner:owner','local:audit'],visibilityScope:'room_public'},actor);
  for (const item of [visible,staged,hidden,other]) {
    const run = start({attachments:[visible]});
    (await wait())([delegate(['查附件 '+item.id])],'toolUse');
    (await wait())([toolCall('read_chat_attachment',{attachmentId:item.id})],'toolUse');
    if (item === visible) {
      const finish = await wait();
      assert.equal(records.at(-1).model,'fast-mini');
      assert.match(JSON.stringify(records.at(-1).context.messages.at(-1)),/本轮资料 298/);
      assert.doesNotMatch(JSON.stringify(records.at(-1).context.messages),/readOnlyPath|inputs-/);
      finish('附件相符');
    }
    const main = await wait();
    assert.equal(records.at(-1).model,'main');
    assert.equal(JSON.parse(records.at(-1).context.messages.at(-1).content[0].text).findings[0].completed,item===visible);
    main('结束');
    assert.equal((await run.completion).status,'committed');
  }
  assert.doesNotMatch(JSON.stringify(records.filter(row=>row.model==='fast-mini')),/未发出的资料|仅审核员可见|另一项目资料/);
});

test('helper rejects fabricated tools, recursive delegation, path escapes and caller-supplied project overrides',async t=>{
  const {start,dir,wait,records,runtime,store} = await helperFixture(t);
  const other = store.createProject({name:'别处'},actor);
  writeFileSync(join(other.localDir,'报价.txt'),'其他项目底价');
  for (const call of [
    toolCall('write_project_file',{relPath:'副本.txt',text:'不应写入'}), toolCall('create_deliverable'),
    toolCall('run_shell'), toolCall('mcp_write'), toolCall('propose_memory'), delegate(),
    toolCall('read_project_file',{relPath:'../报价.txt'}), toolCall('list_project_files',{projectId:other.id}),
  ]) {
    const run = start();
    (await wait())([delegate()],'toolUse');
    (await wait())([call],'toolUse');
    const main = await wait();
    assert.equal(records.at(-1).model,'main',call.name);
    assert.match(JSON.stringify(records.at(-1).context.messages.at(-1)),/该项未完成/);
    main('未完成');
    assert.equal((await run.completion).status,'committed');
  }
  assert.equal(existsSync(join(dir,'副本.txt')),false);
  assert.equal(runtime.knowledge.list({scope:'personal'},actor).length,0);
  assert.equal(records.filter(r=>r.model==='fast-mini').length,8);
  assert.doesNotMatch(JSON.stringify(records),/其他项目底价/);
});

test('helper permissions are checked at dispatch and after a policy change, and never cross room types',async t=>{
  const {start,wait,records,runtime,store,projectId} = await helperFixture(t);
  const run = start({projectId:undefined});
  (await wait())([delegate()],'toolUse');
  const helper = await wait();
  assert.deepEqual(records.at(-1).context.tools.map(t=>t.name),['read_chat_attachment']);
  runtime.audit.configure({helpersEnabled:false},actor);
  helper('撤销后的结果');
  (await wait())('不引用');
  assert.equal((await run.completion).status,'committed');
  assert.doesNotMatch(JSON.stringify(records.at(-1)),/撤销后的结果/);
  runtime.audit.configure({helpersEnabled:true},actor);
  await store.updateProject(projectId,{sandboxLimit:'read_only'},actor);
  const readOnly=start();
  const main=await wait();
  const names=records.at(-1).context.messages[0].toolsAdded.map(tool=>tool.name);
  assert.ok(names.includes('delegate_review'));
  assert.ok(!names.includes('propose_memory'));
  assert.ok(names.includes('write_project_file'));
  main([delegate()],'toolUse');
  (await wait())('核对无误');
  assert.deepEqual(records.at(-1).context.tools.map(t=>t.name).sort(),['list_project_files','read_chat_attachment','read_project_file','read_project_files']);
  (await wait())('完成');
  assert.equal((await readOnly.completion).status,'committed');
  for (const change of [
    async()=>{runtime.audit.configure({lightMode:false},actor);await store.updateProject(projectId,{sandboxLimit:'inherit'},actor);await store.setMember(projectId,'human:'+'a'.repeat(64),'member',actor);},
  ]) {
    await change();
    const next = start();
    (await wait())('自己处理');
    assert.equal((await next.completion).status,'committed');
    assert.doesNotMatch(JSON.stringify(records.at(-1).context),/delegate_review/);
  }
});

test('helper directly reads the parent’s scoped file under a read-only policy', async t=>{
  const {start,wait,records,dir,store,runtime} = await helperFixture(t);
  writeFileSync(join(dir,'资料.txt'),'可直接查阅的正文');
  store.updateEmployee('sales',{sandbox:'read_only'},actor);
  const run = start();
  (await wait())([delegate()],'toolUse');
  (await wait())([toolCall('read_project_file',{relPath:'资料.txt'})],'toolUse');
  (await wait())('核对完成');
  assert.match(JSON.stringify(records),/可直接查阅的正文/);
  (await wait())('完成');
  assert.equal((await run.completion).status,'committed');
  assert.deepEqual(runtime.approvalGateway.listApprovals(),[]);
});

for (const lightMode of [false,true]) test('Wave 1 · ten independent helper questions can all read beyond 24k, lightMode='+lightMode,async t=>{
  const {dir,start,wait,records,runtime}=await helperFixture(t);
  runtime.audit.configure({helpersEnabled:true,lightMode},actor);
  const document='文'.repeat(42000)+'最终条款';
  writeFileSync(join(dir,'复核.md'),document);
  const readFile=runtime.fileGateway.readProjectFile.bind(runtime.fileGateway);
  let active=0, peak=0;
  runtime.fileGateway.readProjectFile=async options=>{
    peak=Math.max(peak,++active);
    try {
      await new Promise(resolve=>setImmediate(resolve));
      return await readFile(options);
    } finally { active--; }
  };
  const run=start({text:'甲'.repeat(64001)+'任务尾部'});
  (await wait())([delegate(Array.from({length:10},(_,i)=>'问题'+i))],'toolUse');
  const count=lightMode?8:10;
  const first=await wait(count);
  assert.equal(records.length,count+1);
  const request=()=>[toolCall('read_project_file',{relPath:'复核.md'})];
  first(request(),'toolUse');
  for(let i=1;i<count;i++) (await wait())(request(),'toolUse');
  for(let i=0;i<20-count;i++) {
    const finish=await wait();
    const current=records[count+i+1];
    assert.equal(current.model,'fast-mini');
    const messages=current.context.messages;
    assert.ok(messages[0].content.includes('任务尾部'));
    if(messages.length===1) { finish(request(),'toolUse'); continue; }
    assert.equal(JSON.parse(messages.at(-1).content[0].text).text,document);
    finish('审'.repeat(7998)+'定稿多余');
  }
  const main=await wait();
  const {findings}=JSON.parse(records.at(-1).context.messages.at(-1).content[0].text);
  assert.equal(findings.length,10);
  assert.ok(findings.every(row=>row.completed && row.finding.length===8002 && row.finding.endsWith('定稿多余')));
  assert.equal(records.filter(r=>r.model==='fast-mini' && r.context.messages.length>1).length,10);
  assert.equal(peak,lightMode ? 4 : 10);
  main('已复核');
  assert.equal((await run.completion).status,'committed');
});

const assignmentCall = (id,employeeId,task) => ({type:'toolCall',id,name:'delegate_work',arguments:{employeeId,task}});
test('U-138 · duplicate tool calls, an ask-back cycle and stopped descendants cannot produce an extra run',async t=>{
  const {projectId,runtime,wait,records,store}=await fixture(t);
  const run=runtime.engine.startRun({projectId,employeeId:'sales',text:'请核对报价'},actor);
  const repeat=assignmentCall('b','audit','看报价');
  repeat.arguments.kind='execute';
  (await wait())([assignmentCall('a','audit','看报价'),repeat],'toolUse');
  const review=await wait();
  const [row]=runtime.runLedger.delegations(run.chainRootId);
  assert.equal(runtime.runLedger.delegations(run.chainRootId).length,1);
  runtime.engine.recoverDelegations();
  assert.equal(runtime.runLedger.getRun(row.next.runId).status,'running');
  review([assignmentCall('cycle','sales','请再给我派任务')],'toolUse');
  const retry=await wait();
  assert.match(JSON.stringify(records.at(-1).context.messages.at(-1)),/原委派|原单/);
  assert.equal((await runtime.engine.controlChain({runId:row.next.runId,action:'stop'},actor)).count,1);
  retry('迟到的意见');
  const {members}=await run.chainCompletion;
  assert.deepEqual(members.map(m=>m.status),['succeeded','cancelled']);
  runtime.engine.recoverDelegations();
  assert.equal(records.length,3);
  assert.equal(runtime.runLedger.getDelegation(row.id).status,'cancelled');
  assert.ok(!store.listMessages(projectId).some(m=>m.text==='迟到的意见'));
});

test('U-138 · cancel_work cancels only a named delegation, its independent sibling returns once',async t=>{
  const {projectId,runtime,store,wait,records}=await fixture(t);
  store.createEmployee({id:'copy',name:'文案'},actor);
  await store.setMember(projectId,'local:copy','executor',actor);
  const run=runtime.engine.startRun({projectId,employeeId:'sales',text:'分别核实'},actor);
  (await wait())([assignmentCall('q','audit','看报价'),assignmentCall('c','copy','起草通知书')],'toolUse');
  const review=await wait(2),write=await wait();
  const [first,second]=runtime.runLedger.delegations(run.chainRootId);
  const stop=runtime.engine.startRun({projectId,employeeId:'sales',text:'撤回报价复核'},actor);
  (await wait())([{id:'stop-one',type:'toolCall',name:'cancel_work',arguments:{delegationId:first.id}}],'toolUse');
  (await wait())('已撤回报价复核');
  assert.equal((await stop.completion).status,'committed');
  assert.equal(runtime.runLedger.getDelegation(first.id).status,'cancelled');
  assert.equal(runtime.runLedger.getRun(second.next.runId).status,'running');
  review('迟到回复');
  write('通知书已完成');
  (await wait())('收到通知书');
  assert.match(JSON.stringify(records.at(-1).context.messages.at(-1)),/通知书已完成/);
  assert.doesNotMatch(JSON.stringify(records.at(-1).context.messages.at(-1)),/迟到回复/);
  const {members}=await run.chainCompletion;
  assert.equal(members.filter(m=>m.employeeId==='copy').length,1);
  assert.equal(members.filter(m=>m.employeeId==='sales').length,2);
  assert.equal(runtime.runLedger.getDelegation(second.id).status,'received');
});

test('U-138 · changing project directory while a delegation waits invalidates the old file scope',async t=>{
  const {projectId,runtime,store,wait,records}=await fixture(t);
  const other=store.createProject({name:'其他资料'},actor);
  const busy=runtime.engine.startRun({projectId,employeeId:'audit',text:'先处理另一题'},actor);
  const release=await wait();
  const run=runtime.engine.startRun({projectId,employeeId:'sales',text:'看原项目文件'},actor);
  (await wait())([assignmentCall('d','audit','请读报价')],'toolUse');
  await run.completion;
  const [row]=runtime.runLedger.delegations(run.chainRootId);
  assert.equal(runtime.runLedger.getRun(row.next.runId).status,'accepted');
  await store.updateProject(projectId,{localDir:other.localDir},actor);
  release('先前任务已处理');
  await busy.completion;
  await run.chainCompletion;
  assert.equal(runtime.runLedger.getRun(row.next.runId).status,'failed');
  assert.equal(records.length,2);
});

test('U-138 · 本步后暂停保留当前结果，重开也不再自动回传',async t=>{
  const {root,runtime,projectId,wait,store}=await fixture(t);
  const run=runtime.engine.startRun({projectId,employeeId:'sales',text:'核对报价'},actor);
  (await wait())([assignmentCall('start','audit','复核报价')],'toolUse');
  const finish=await wait();
  const [job]=runtime.runLedger.delegations(run.chainRootId);
  await runtime.engine.controlChain({runId:job.next.runId,action:'pause'},actor);
  finish('本步已核实');
  await run.chainCompletion;
  const prior=store.listMessages(projectId);
  assert.equal(prior.at(-1).text,'本步已核实');
  await runtime.close();
  let started=0;
  const next=createCrewLinkRuntime({dataDir:root,rootDir:root,localSkillDirs:[],streamFn:()=>{started++;throw new Error('unexpected wakeup');}});
  t.after(()=>next.close());
  next.initialize(actor);
  assert.equal(next.engine.isBusy(projectId),false);
  assert.equal(started,0);
  assert.deepEqual(next.workspaceStore.listMessages(projectId),prior);
});

for (const silent of [true,false]) test('U-138 · 独立完成的并行结果不被'+(silent?'下游静默退出':'未正式答复的回问')+'吞掉',async t=>{
  const {runtime,store,projectId,wait,records}=await fixture(t);
  for (const [id,name] of [['copy','文案'],['detail','排版']]) {
    store.createEmployee({id,name},actor);
    await store.setMember(projectId,'local:'+id,'executor',actor);
  }
  const root=runtime.engine.startRun({projectId,employeeId:'sales',text:'分别核对'},actor);
  (await wait())([assignmentCall('audit','audit','复核'),assignmentCall('copy','copy','文案')],'toolUse');
  const audit=await wait(2),copy=await wait();
  copy('独立的文案结果');
  audit(silent?[assignmentCall('sub','detail','看一下排版')]:
    [{id:'q',name:'ask_back',type:'toolCall',arguments:{question:'是否按含税？'}}],'toolUse');
  if (silent) {
    (await wait())([{id:'silent',name:'no_reply',type:'toolCall',arguments:{}}],'toolUse');
    const proceed=await wait();
    assert.match(JSON.stringify(records.at(-1).context.messages.at(-1)),/静默结束/);
    proceed('排版没有补充意见，已核实其余内容');
  }
  else {
    (await wait())('按含税处理');
    (await wait())('普通回复不当作工具答复');
  }
  const final=await wait();
  assert.match(JSON.stringify(records.at(-1).context.messages.at(-1)),/独立的文案结果/);
  final('已收到可用结论');
  const {members}=await root.chainCompletion;
  assert.equal(members.some(m=>m.status==='failed'),!silent);
  assert.ok(runtime.runLedger.delegations(root.chainRootId).every(r=>!['waiting','pending','queued'].includes(r.status)));
  runtime.engine.recoverDelegations();
  assert.equal(runtime.engine.isBusy(projectId),false);
});

test('U-139 · 直接交办与同组已排队的操作都不可读到新绑定目录',async t=>{
  const {runtime,projectId,store,wait,records}=await fixture(t);
  const target=store.createProject({name:'新目录'},actor);
  writeFileSync(join(target.localDir,'说明.txt'),'新目录的同名资料');
  const first=runtime.engine.startRun({projectId,employeeId:'sales',text:'读原目录文件'},actor);
  const done=await wait();
  const second=runtime.engine.startRun({projectId,employeeId:'sales',text:'下一份原目录文件',waitForAll:true},actor);
  await store.updateProject(projectId,{localDir:target.localDir},actor);
  done([{id:'read',type:'toolCall',name:'read_project_file',arguments:{relPath:'说明.txt'}}],'toolUse');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(records.length,1);
  assert.equal((await first.completion).status,'failed');
  assert.equal((await second.completion).status,'failed');
});

test('U-139 · 成员在执行时被移出，回执指出授权变化，不把故障误报成模型问题',async t=>{
  const {projectId,runtime,store,wait,records}=await fixture(t);
  const root=runtime.engine.startRun({projectId,employeeId:'sales',text:'安排核验'},actor);
  (await wait())([assignmentCall('audit','audit','查看报价')],'toolUse');
  const release=await wait();
  await store.setMember(projectId,'local:audit',null,actor);
  release('撤权后不可传回的原文');
  const receive=await wait();
  const result=JSON.stringify(records.at(-1).context.messages.at(-1));
  assert.match(result,/访问权限|授权已失效/);
  assert.doesNotMatch(result,/模型请求失败|撤权后不可传回的原文/);
  receive('已知会');
  const {members}=await root.chainCompletion;
  assert.equal(members[1].status,'failed');
  assert.equal(runtime.runLedger.getRun(members[1].runId).reason,'auth/room-access-denied');
});

test('U-138 · 桌面恢复并行委派时，已完成和中断或结果不明的工作一同回传一次',async t=>{
  const {root,runtime,projectId,wait,store}=await fixture(t);
  store.createEmployee({id:'copy',name:'文案'},actor);
  await store.setMember(projectId,'local:copy','executor',actor);
  const run=runtime.engine.startRun({projectId,employeeId:'sales',text:'分头处理'},actor);
  (await wait())([assignmentCall('audit','audit','核价'),assignmentCall('copy','copy','拟稿')],'toolUse');
  const audit=await wait(2),copy=await wait();
  const [first,second]=runtime.runLedger.delegations(run.chainRootId);
  audit('报价已核对，预算是 800 元。');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(runtime.runLedger.getDelegation(first.id).status,'pending');
  for (const unknown of [false,true]) {
    if (unknown) runtime.runLedger.recordToolDispatched(second.next.runId,{callId:'outbound',idempotency:'non_idempotent'});
    const dataDir=mkdtempSync(join(root,'interrupted-'));
    for (const file of ['workspace.sqlite','runs.sqlite']) {
      const db=new DatabaseSync(join(root,file),{readOnly:true});
      try { db.prepare('VACUUM INTO ?').run(join(dataDir,file)); } finally { db.close(); }
    }
    const requests=[],secretService={get:()=>undefined,has:()=>false};
    const restored=createCrewLinkRuntime({dataDir,localSkillDirs:[],secretService,streamFn:(model,request)=>{
      requests.push(request);
      const stream=new AssistantMessageEventStream();
      const message={role:'assistant',model:model.id,provider:model.provider,api:model.api,timestamp:Date.now(),
        content:[{type:'text',text:'正常部分已收到，另一项先核实'}],stopReason:'stop',usage:{input:1,output:1,totalTokens:2}};
      stream.push({type:'done',reason:'stop',message});
      return stream;
    }});
    const desktop=createDesktopService({runtime:restored,dataDir,secretService});
    try {
      await restored.engine.chainCompletion(run.chainRootId);
      assert.equal(requests.length,1);
      assert.match(requests[0].messages[0].content,/你是「业务员」/);
      const reply=JSON.stringify(requests[0].messages.at(-1));
      assert.match(reply,/预算是 800 元/);
      assert.match(reply,unknown?/结果尚未确认/:/中断/);
      assert.ok(restored.runLedger.delegations(run.chainRootId).every(r=>r.status==='received'));
      restored.engine.recoverDelegations();
      assert.equal(restored.engine.isBusy(projectId),false);
    } finally { await desktop.close(); await restored.close(); }
  }
  await runtime.engine.controlChain({runId:second.next.runId,action:'stop'},actor);
  copy('撤回');
});

test('副手按原授权续读超过旧文本提取限制的聊天附件，不能获得本机路径',async t=>{
  const {stage,start,wait,records,projectId}=await helperFixture(t);
  const row=await stage(projectId,'甲'.repeat(710000)+'原件末尾');
  const run=start({attachments:[row]});
  (await wait())([delegate(['核对附件末尾 '+row.id])],'toolUse');
  (await wait())([toolCall('read_chat_attachment',{attachmentId:row.id,offset:709998,limit:2})],'toolUse');
  const next=await wait();
  const page=()=>JSON.parse(records.at(-1).context.messages.at(-1).content[0].text);
  assert.deepEqual([page().text,page().offset,page().nextOffset,page().totalChars],['甲甲',709998,710000,710004]);
  next([toolCall('read_chat_attachment',{attachmentId:row.id,offset:page().nextOffset},'tail')],'toolUse');
  const done=await wait();
  assert.deepEqual([page().text,page().truncated,page().nextOffset],['原件末尾',false,null]);
  assert.doesNotMatch(JSON.stringify(records.at(-1).context),/readOnlyPath|inputs-/);
  done('末尾已核对');
  (await wait())('完成');
  assert.equal((await run.completion).status,'committed');
});
