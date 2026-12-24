import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {createDesktopService} from '../electron/desktop-service.mjs';
import { join } from 'node:path';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { handoffSections } from '../packages/runtime/context-compaction.mjs';
import { modelWindow, transcriptTokens } from '../packages/runtime/model-window.mjs';

const owner = {kind:'local-owner',callerId:'owner'};
const roomId = 'private:local-owner:owner:steward';
const summary = handoffSections.map((name,i) => (i+1)+'. '+name+'：'+(i===4 ? '已核验总额 756 元' : '无')).join('\n');
const call = (name,id,args={}) => ({type:'toolCall',name,id,arguments:args});
const schedule = {title:'日报',targetType:'dm',employeeId:'steward',prompt:'核对账单',cronExpr:'0 9 * * 1-5',timezone:'Asia/Shanghai'};

function fixture(t, contextWindow, respond) {
  const dataDir = mkdtempSync(join(tmpdir(),'crewlink-u136-engine-'));
  const drafts = [], requests = [], events = [];
  let runtime;
  function streamFn(model,request,options) {
    const stream = new AssistantMessageEventStream();
    const compact = request.systemPrompt?.includes('上下文交接') === true;
    const rows = compact ? drafts : requests;
    const index = rows.push(structuredClone(request)) - 1;
    const step = respond({compact,index,request,model,signal:options.signal});
    if (step.wait) return stream;
    const text = step.text ?? (compact ? summary : '已完成');
    const content = [...(text ? [{type:'text',text}] : []),...(step.calls ?? [])];
    const input = step.input ?? 20;
    const message = {role:'assistant',model:model.id,provider:model.provider,api:model.api,timestamp:Date.now(),
      content,stopReason:step.error?'error':step.calls?'toolUse':'stop',
      usage:{input,output:8,cacheRead:0,cacheWrite:0,totalTokens:input+8}};
    if (step.error) stream.push({type:'error',reason:'error',error:{...message,errorMessage:step.error}});
    else {
      if (text) stream.push({type:'text_delta',delta:text,contentIndex:0,partial:message});
      stream.push({type:'done',reason:message.stopReason,message});
    }
    return stream;
  }
  const open = () => {
    runtime = createCrewLinkRuntime({dataDir,localSkillDirs:[],embeddingDir:join(dataDir,'unused'),streamFn,streamRetryBaseMs:0});
    runtime.initialize(owner);
    runtime.engine.subscribe(owner,event=>events.push(event));
  };
  open();
  const store = runtime.workspaceStore;
  const account = store.saveProviderAccount({vendor:'magpie',manualModels:['writer'],contextWindow},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'writer',reasoningEffort:'off'},owner);
  store.updateEmployee('steward',{sandbox:'danger_full_access',approval:'never'},owner);
  t.after(async ()=>{ await runtime.close(); rmSync(dataDir,{recursive:true,force:true}); });
  return {dataDir,get runtime(){return runtime;},drafts,requests,events,
    start:(text,projectId)=>runtime.engine.startRun({text,projectId},owner),
    async reopen(){ await runtime.close(); open(); },
    append:text=>runtime.workspaceStore.appendMessage({roomId,text,visibilityScope:'room_public',audience:['local-owner:owner','local:steward']},owner),
    status:()=>runtime.knowledge.status({roomId,employeeId:'steward'},runtime.workspaceStore.listMessages(roomId),owner)};
}

test('U-136 · 私聊大窗口按用量整理至目标区间，重启后只复用本人的交接与近期原文',async t=>{
  const f = fixture(t,256000,()=>({}));
  const {workspaceStore,knowledge} = f.runtime;
  knowledge.save({scope:'personal',title:'固定习惯',text:'本周一律用人民币列示'},owner);
  for (let i=0;i<55;i++) f.append('核对记录第'+i+'项，'+'甲'.repeat(3000));
  const run = f.start('本轮只核验汇总金额');
  assert.equal((await run.completion).status,'committed');
  assert.equal(f.drafts.length,1);
  assert.equal(f.requests.length,1);
  const body = JSON.stringify(f.requests[0]);
  assert.match(body,/本周一律用人民币列示.*已核验总额 756 元.*核对记录第54项.*本轮只核验汇总金额/s);
  assert.doesNotMatch(body,/核对记录第0项/);
  assert.match(f.drafts[0].messages[0].content,/核对记录第0项/);
  assert.deepEqual(f.drafts[0].tools,[]);
  const snapshot = f.status();
  const ratio = snapshot.afterTokens / modelWindow({contextWindow:256000,maxTokens:65536}).usable;
  assert.ok(ratio >= .30 && ratio <= .40, '实际占用 '+ratio);
  assert.equal(snapshot.afterTokens,transcriptTokens(f.requests[0].messages));
  assert.ok(workspaceStore.listMessages(roomId)[0].text.startsWith('核对记录第0项'));
  assert.equal(f.events.filter(row=>row.phase==='compacting').length,1);
  assert.equal(f.events.some(row=>row.type==='text_delta'&&row.delta.includes('已核验总额')),false);
  await f.reopen();
  assert.equal(f.requests.length,1);
  assert.equal((await f.start('按昨日口径复核').completion).status,'committed');
  assert.match(JSON.stringify(f.requests[1]),/已核验总额 756 元.*核对记录第54项.*按昨日口径复核/s);
  assert.doesNotMatch(JSON.stringify(f.requests[1]),/核对记录第0项/);
  assert.equal(f.drafts.length,1);
  assert.equal(f.runtime.workspaceStore.listMessages(roomId).filter(row=>row.role==='assistant').length,2);
});

test('U-136 · 用户选择后正式委派同事，小窗口子运行自动整理并携带摘要提交',async t=>{
  const f = fixture(t,256000,({compact,index})=>{
    if (compact) return {};
    if (!index) return {text:'',calls:[call('ask_user_choice','basis',{questions:[
      {question:'按哪个口径核对？',options:[{id:'a',label:'含税'},{id:'b',label:'未税'}]},
    ]})]};
    if (index===1) return {text:'',calls:[call('delegate_work','hand',{employeeId:'reviewer',task:'请核对账单。',kind:'review'})]};
    return {text:'复核完成。'};
  });
  const {workspaceStore:store,engine,interactions,runLedger} = f.runtime;
  const account = store.saveProviderAccount({vendor:'magpie',manualModels:['small'],contextWindow:64000},owner);
  const project = store.createProject({name:'接力核验',includeSteward:true},owner);
  store.createEmployee({id:'reviewer',name:'复核员',providerAccountId:account.id,modelId:'small'},owner);
  await store.setMember(project.id,'local:reviewer','executor',owner);
  const audience = store.getProject(project.id).members.map(m=>m.principalId);
  for (let i=0;i<20;i++) store.appendMessage({roomId:project.id,text:'凭证'+i+'甲'.repeat(1850),audience},owner);
  t.after(engine.subscribe(owner,event=>{
    if (event.type==='interaction' && event.interaction.status==='pending')
      interactions.respond({interactionId:event.interaction.id,answers:[{selectedIds:['b']}]},owner);
  }));
  const run = f.start('确认口径后交给复核员',project.id);
  const {members} = await run.chainCompletion;
  const parent = members.find(m=>m.runId===run.runId);
  const child = members.find(m=>m.employeeId==='reviewer');
  assert.deepEqual(store.getMessage(parent.messageId).process[0].result.details.answers[0].selectedIds,['b']);
  assert.equal(child.triggerMessageId,parent.messageId);
  assert.equal(runLedger.getRun(child.runId).status,'committed');
  assert.equal(f.drafts.length,1);
  assert.match(JSON.stringify(f.requests[2].messages),/已核验总额 756 元.*请核对账单/s);
  const saved = f.runtime.knowledge.status({roomId:project.id,employeeId:child.employeeId},store.listMessages(project.id),owner);
  assert.equal(saved.summary,summary);
  assert.match(saved.sources.find(row=>row.messageId===parent.messageId).text,/【用户决定】按哪个口径核对？ → 未税/);
});

test('U-136 · 执行中跨多个完整工具组整理，保留最近一组配对、先前写盘回执与原任务，自动继续',async t=>{
  const f = fixture(t,100000,({compact,index})=>{
    if (compact) return {};
    if (!index) return {text:'完成逐项比对。'+'甲'.repeat(17000),calls:[call('write_project_file','once',{relPath:'核对.txt',text:'只写一次'})]};
    if (index===1) return {text:'检查交付目录。'+'乙'.repeat(15000),calls:[call('list_project_files','list')]};
    return {};
  });
  const project = f.runtime.workspaceStore.createProject({name:'核验',includeSteward:true},owner);
  const run = f.start('先把结论写入核对.txt，列出目录再确认',project.id);
  assert.equal((await run.completion).status,'committed');
  assert.equal(f.drafts.length,1);
  assert.match(f.drafts[0].messages[0].content,/完成逐项比对.*write_project_file.*只写一次.*toolResult.*once/s);
  assert.equal(f.requests.length,3);
  const last = f.requests[2].messages;
  assert.match(JSON.stringify(last),/已核验总额 756 元.*实际操作回执.*write_project_file.*先把结论写入核对.txt.*检查交付目录/s);
  assert.doesNotMatch(JSON.stringify(last),/完成逐项比对/);
  const calls = last.filter(row=>row.role==='assistant').flatMap(row=>row.content.filter(p=>p.type==='toolCall').map(p=>p.id));
  assert.deepEqual(calls,['list']);
  assert.deepEqual(last.filter(row=>row.role==='toolResult').map(row=>row.toolCallId),calls);
  assert.equal(readFileSync(join(project.localDir,'核对.txt'),'utf8'),'只写一次');
  assert.deepEqual(f.runtime.runLedger.getToolCalls(run.runId).map(row=>row.callId),['once','list']);
  assert.equal(f.runtime.workspaceStore.listMessages(project.id).length,2);
  assert.equal(f.runtime.workspaceStore.listMessages(project.id).at(-1).process.length,2);
  const attempts=f.runtime.usageLedger.listAttempts({runId:run.runId});
  assert.equal(attempts.filter(row=>row.purpose==='compact').length,1);
  assert.ok(attempts.every(row=>row.employeeId==='steward' && row.model==='writer'));
  assert.equal(f.runtime.usageLedger.summary().totals.totalTokens,4*28);
});

test('U-136 · 校准实际用量触发压缩，摘要遗漏日程且换编号重试时，真实日程和派发账本各一条',async t=>{
  const f = fixture(t,64000,({compact,index})=>{
    if (compact) return {};
    if (!index) return {text:'执行前核验。'+'甲'.repeat(7000),input:23300,calls:[call('crewlink_create_schedule','first',schedule)]};
    if (index===1) return {text:'',calls:[call('crewlink_create_schedule','again',Object.fromEntries(Object.entries(schedule).reverse()))]};
    return {};
  });
  const run = f.start('请创建每天九点核对账单的日报日程');
  assert.equal((await run.completion).status,'committed');
  assert.equal(f.drafts.length,1);
  assert.equal(f.requests.length,3);
  assert.match(JSON.stringify(f.requests[1]),/实际操作回执.*crewlink_create_schedule.*first/s);
  assert.match(JSON.stringify(f.requests[2]),/相同操作已有执行回执/);
  assert.equal(f.runtime.scheduler.list().length,1);
  assert.deepEqual(f.runtime.runLedger.getToolCalls(run.runId).map(row=>row.callId),['first']);
  assert.equal((await f.start('新的任务，核查日报').completion).status,'committed');
});

test('U-136 · 压缩返回业务调用时拒绝执行并保留原文，随后业务请求可正常完成',async t=>{
  const f = fixture(t,64000,({compact})=>compact?{calls:[call('crewlink_create_schedule','fake',schedule)]}:{});
  f.append('原文可核对'+'丙'.repeat(11500));
  assert.equal((await f.start('检查进度').completion).status,'committed');
  assert.equal(f.drafts.length,1);
  assert.equal(f.runtime.scheduler.list().length,0);
  assert.equal(f.status().active,false);
  assert.doesNotMatch(JSON.stringify(f.requests[0]),/已核验总额 756 元/);
  assert.match(JSON.stringify(f.requests[0]),/原文可核对/);
});

test('U-136 · 供应商拒绝活跃工具历史时在原请求上缩减重试，已执行操作不重放',async t=>{
  const f = fixture(t,256000,({compact,index})=>{
    if (compact) return {};
    if (!index) return {text:'核验原始流水。'+'丁'.repeat(9000),calls:[call('crewlink_create_schedule','single',schedule)]};
    if (index===1) return {error:'context_length_exceeded'};
    return {};
  });
  const run = f.start('按要求安排日报');
  assert.equal((await run.completion).status,'committed');
  assert.equal(f.runtime.scheduler.list().length,1);
  assert.equal(f.requests.length,3);
  assert.ok(transcriptTokens(f.requests[2].messages)<transcriptTokens(f.requests[1].messages));
  assert.match(JSON.stringify(f.requests[2]),/按要求安排日报/);
  assert.equal(f.runtime.runLedger.getToolCalls(run.runId).length,1);
});

test('U-136 · 自动压缩期间停止取消请求和计量，未发出业务请求或保存半成品', {timeout:10000}, async t=>{
  const began=Promise.withResolvers();
  const f=fixture(t,64000,({compact,signal})=>{
    if (compact) { began.resolve(signal);return {wait:true}; }
    return {};
  });
  f.append('仅供验证'+'丙'.repeat(12000));
  const run=f.start('整理当前资料');
  const signal=await began.promise;
  assert.equal((await f.runtime.engine.cancelRun(run.runId,owner)).status,'cancelled');
  assert.equal(signal.aborted,true);
  assert.deepEqual(f.runtime.usageLedger.listAttempts({runId:run.runId}).map(row=>row.outcome),['cancelled']);
  assert.equal(f.status().active,false);
  assert.equal(f.requests.length,0);
  assert.equal(f.runtime.workspaceStore.listMessages(roomId).filter(row=>row.role==='assistant').length,0);
});

for (const enabled of [true,false]) test('U-136 · 溢出且无旧消息可减，'+(enabled?'AI 失败':'关闭自动整理')+'后只精简完成步骤的说明，保留调用结果',async t=>{
  const f = fixture(t,256000,({compact,index,request})=>{
    if (compact) return {text:'无效摘要'};
    if (!index) return {text:'逐笔核查原文'+'庚'.repeat(9000),calls:[call('crewlink_create_schedule','created',schedule)]};
    if (JSON.stringify(request).includes('逐笔核查原文')) return {error:'context_length_exceeded'};
    return {};
  });
  f.runtime.audit.configure({compaction:{enabled}},owner);
  const run = f.start('按要求安排本月日报');
  assert.equal((await run.completion).status,'committed');
  assert.equal(f.drafts.length,enabled?1:0);
  assert.equal(f.requests.length,3);
  const last = f.requests.at(-1).messages;
  assert.ok(last.some(row=>row.role==='assistant' && row.content.some(part=>part.type==='toolCall'&&part.id==='created')));
  assert.ok(last.some(row=>row.role==='toolResult'&&row.toolCallId==='created'));
  assert.doesNotMatch(JSON.stringify(last),/逐笔核查原文|无效摘要/);
  assert.equal(f.runtime.scheduler.list().length,1);
  assert.equal(f.status().active,false);
  assert.match(f.runtime.workspaceStore.listMessages(roomId).at(-1).thinking,/逐笔核查原文/);
});

test('U-136 · 恢复原文不禁止后续长任务整理，新的模型进度超线时仍在同一运行续接',async t=>{
  const f = fixture(t,64000,({compact,index})=>!compact && !index?
    {text:'逐项计算'+'庚'.repeat(13500),calls:[call('crewlink_get_company_detail','company')]}:{});
  f.append('本轮原始要求');
  f.runtime.knowledge.restore({roomId,employeeId:'steward'},f.runtime.workspaceStore.listMessages(roomId),owner);
  const run=f.start('继续校验');
  assert.equal((await run.completion).status,'committed');
  assert.equal(f.drafts.length,1);
  assert.equal(f.requests.length,2);
  assert.match(JSON.stringify(f.requests[0]),/本轮原始要求/);
  assert.match(JSON.stringify(f.requests[1]),/已核验总额 756 元.*本轮原始要求.*继续校验/s);
  assert.equal(f.status().active,true);
});

test('U-138 · 正式委派、回问答复、原作者两次改稿和复审、同单只交付一次',async t=>{
  const steps=[
    ['delegate_work',{employeeId:'sophia',task:'按含税口径起草通知书'}],
    ['ask_back',{question:'使用哪个季度？'}],
    ['answer_work',{answer:'第二季度'}],
    ['delegate_work',{employeeId:'claire',task:'看签字栏',kind:'review',version:'初稿'}],
    '签字栏跨页，请合并。',
    ['delegate_work',{employeeId:'claire',task:'再看签字栏',kind:'review',version:'第二稿'}],
    '落款还缺日期。',
    ['delegate_work',{employeeId:'claire',task:'检查落款',kind:'review',version:'第三稿'}],
    '复核通过。',
    '交付第三稿。',
    ['no_reply',{}],
  ];
  const f=fixture(t,128000,({index})=>{
    const step=steps[index];
    if (typeof step==='string') return {text:step};
    return step ? {text:'',calls:[call(step[0],'step'+index,step[1])]} : {text:'异常重复派单'};
  });
  const {workspaceStore:store,engine,runLedger}=f.runtime;
  const {id:projectId}=store.createProject({name:'含税通知书'},owner);
  for (const [id,name] of [['alex','Alex'],['sophia','Sophia'],['claire','Claire']]) {
    store.createEmployee({id,name},owner);
    await store.setMember(projectId,'local:'+id,id==='alex'?'coordinator':'executor',owner);
  }
  const run=engine.startRun({employeeId:'alex',projectId,text:'准备通知书'},owner);
  const {members}=await run.chainCompletion;
  assert.deepEqual(members.map(m=>m.employeeId),['alex','sophia','alex','sophia','claire','sophia','claire','sophia','claire','sophia','alex']);
  assert.ok(members.every(m=>m.status==='succeeded'));
  const trace=store.getMessage(members[4].messageId).contextTrace;
  assert.equal(trace.assignment,'review');
  assert.ok(trace.toolNames.includes('read_project_file'));
  assert.ok(trace.toolNames.includes('write_project_file'));
  assert.equal(store.getMessage(members[0].messageId).contextTrace.assignment,'direct');
  const prompts=f.requests.map(request=>JSON.stringify(request.messages.at(-1).content));
  assert.match(prompts[2],/使用哪个季度/); assert.match(prompts[3],/第二季度/);
  assert.match(prompts[5],/签字栏跨页/); assert.match(prompts[7],/还缺日期/);
  assert.match(prompts[8],/第三稿/); assert.match(prompts[9],/复核通过/);
  assert.equal(store.listMessages(projectId).filter(m=>m.text==='交付第三稿。').length,1);
  const records=runLedger.delegations(run.chainRootId);
  assert.equal(records.length,4);
  assert.ok(records.every(r=>r.status==='received'));
  engine.recoverDelegations();
  assert.equal(f.requests.length,steps.length);
});

test('U-206 · 同批委派一人成功、一人 ID 截断，派出人收到纠错名单后补齐，两人各开工一次',async t=>{
  const f = fixture(t,128000,({index,request})=>{
    if (!index) return {text:'',calls:[
      call('delegate_work','first',{employeeId:first,task:'核对收入'}),
      call('delegate_work','short',{employeeId:second.slice(0,8),task:'核对支出'}),
    ]};
    const error = request.messages.find(m=>m.role==='toolResult' && m.toolCallId==='short' && m.isError);
    if (index===1 && error && JSON.stringify(error.content).includes(second))
      return {text:'',calls:[
        call('delegate_work','again',{employeeId:'local:'+first,task:'核对收入'}),
        call('delegate_work','corrected',{employeeId:second,task:'核对支出'}),
      ]};
    return {text:'已核对'};
  });
  const {workspaceStore:store,engine,runLedger} = f.runtime;
  const [first,second] = ['甲同事','乙同事'].map(name=>store.createEmployee({name},owner).id);
  const {id:projectId} = store.createProject({name:'收支核对',includeSteward:true,memberIds:[first,second]},owner);
  const run = engine.startRun({projectId,employeeId:'steward',text:'请甲同事核对收入，乙同事核对支出'},owner);
  const {members} = await run.chainCompletion;
  const error = f.requests[1].messages.find(m=>m.role==='toolResult' && m.toolCallId==='short' && m.isError);
  assert.ok(error,'同批有成功项也要把失败回执交还派出人');
  assert.match(JSON.stringify(error.content),/乙同事/);
  assert.ok(JSON.stringify(error.content).includes(second));
  const rows = runLedger.delegations(run.chainRootId);
  assert.equal(rows.length,2);
  for (const id of [first,second]) {
    assert.deepEqual(members.filter(m=>m.employeeId===id).map(m=>m.status),['succeeded']);
    assert.equal(rows.find(row=>row.args.employeeId===id)?.status,'received');
  }
});

for (const ending of ['只回复文字','no_reply']) test('U-206 · 同批纠错时'+ending+'也保留已成功的委派',async t=>{
  const f = fixture(t,128000,({index})=>{
    if (!index) return {text:'',calls:[call('delegate_work','lead',{employeeId:'lead',task:'安排核对'})]};
    if (index===1) return {text:'',calls:[
      call('delegate_work','valid',{employeeId:'checker',task:'复核收入'}),
      call('delegate_work','missing',{employeeId:'missing',task:'复核支出'}),
    ]};
    if (index===2 && ending==='no_reply') return {text:'',calls:[call('no_reply','silent')]};
    return {text:index===2?'暂时无法确认第二位接手人。':'已收到'};
  });
  const {workspaceStore:store,engine,runLedger} = f.runtime;
  for (const id of ['lead','checker']) store.createEmployee({id,name:id},owner);
  const {id:projectId} = store.createProject({name:'收支核对',includeSteward:true,memberIds:['lead','checker']},owner);
  const run = engine.startRun({projectId,employeeId:'steward',text:'安排核对'},owner);
  const {members} = await run.chainCompletion;
  const turn = f.requests[2];
  assert.ok(turn.messages.some(m=>m.role==='toolResult' && m.toolCallId==='missing' && m.isError));
  const lead = members.find(m=>m.employeeId==='lead');
  assert.ok(store.getMessage(lead.messageId).contextTrace.toolNames.includes('no_reply'));
  assert.deepEqual(members.filter(m=>m.employeeId==='checker').map(m=>m.status),['succeeded']);
  const rows = runLedger.delegations(run.chainRootId);
  assert.deepEqual(rows.map(row=>row.args.employeeId).sort(),['checker','lead']);
  assert.ok(rows.every(row=>row.status==='received'));
});

test('U-138 · restart admits only a never-started assignment, consumes a committed result once, and leaves uncertain writes untouched',async t=>{
  const f=fixture(t,128000,({index})=>{
    if (!index) return {text:'',calls:[call('delegate_work','handoff',{employeeId:'author',task:'拟定通知书'})]};
    if (index===1) return {text:'',calls:[call('write_project_file','save',{relPath:'通知书.md',text:'原始唯一版本'})]};
    return {text:index===2?'通知书拟定完毕':'收到结果'};
  });
  const {workspaceStore:store,runLedger,engine}=f.runtime;
  const {id:projectId}=store.createProject({name:'断点交接',includeSteward:true},owner);
  store.createEmployee({id:'author',name:'作者'},owner);
  await store.setMember(projectId,'local:author','executor',owner);
  const snapshots=new Map();
  function capture(stage) {
    const dir=mkdtempSync(join(f.dataDir,'restart-'));
    snapshots.set(stage,dir);
    for (const file of ['workspace.sqlite','runs.sqlite']) {
      const db=new DatabaseSync(join(f.dataDir,file),{readOnly:true});
      try { db.prepare('VACUUM INTO ?').run(join(dir,file)); } finally { db.close(); }
    }
  }
  for (const [method,stage] of [['markRunning','accepted'],['recordToolDispatched','unknown'],['markCommitted','committed']]) {
    const apply=runLedger[method].bind(runLedger);
    t.mock.method(runLedger,method,(runId,...args)=>{
      const author=runLedger.getRun(runId).employeePrincipalId==='local:author';
      if (author && method==='markRunning') capture(stage);
      const result=apply(runId,...args);
      if (author && method!=='markRunning') capture(stage);
      return result;
    });
  }
  const run=engine.startRun({projectId,employeeId:'steward',text:'交给作者拟定'},owner);
  await run.chainCompletion;
  assert.deepEqual([...snapshots.keys()],['accepted','unknown','committed']);
  for (const [stage,dataDir] of snapshots) {
    const calls=[];
    const streamFn=(model,request)=>{
      const stream=new AssistantMessageEventStream();
      calls.push(request.messages[0].content.split('。')[0]);
      const message={role:'assistant',model:model.id,provider:model.provider,api:model.api,timestamp:Date.now(),
        content:[{type:'text',text:'回执已核对'}],stopReason:'stop',usage:{input:10,output:8,cacheRead:0,cacheWrite:0,totalTokens:18}};
      stream.push({type:'done',reason:'stop',message});
      return stream;
    };
    const secretService={get:()=>undefined,has:()=>false};
    const restored=createCrewLinkRuntime({dataDir,localSkillDirs:[],streamFn,secretService});
    const desktop=createDesktopService({runtime:restored,dataDir,secretService});
    try {
      while (restored.engine.isBusy(projectId)) await new Promise(resolve=>setImmediate(resolve));
      const [row]=restored.runLedger.delegations(run.chainRootId);
      assert.equal(row.status,'received',stage);
      assert.equal(calls.length,stage==='accepted'?2:1,stage);
      if (stage==='unknown') {
        assert.equal(row.result.status,'outcome_unknown');
        assert.doesNotMatch(calls[0],/作者/);
      }
      if (stage==='accepted') assert.match(calls[0],/作者/);
      if (stage==='committed') assert.doesNotMatch(calls[0],/作者/);
      restored.engine.recoverDelegations();
      assert.equal(restored.engine.isBusy(projectId),false);
    } finally { await desktop.close(); await restored.close(); }
  }
});

test('U-139 · 定时任务复核失败后只补派原审查人，重试保留岗位权限、材料和版本',async t=>{
  const f=fixture(t,128000,({index})=>{
    if (!index) return {text:'',calls:[call('delegate_work','review',{employeeId:'checker',kind:'review',
      task:'查看签字栏',materials:'通知书.docx',version:'三稿'})]};
    if (index===1) return {text:'',error:'simulated unavailable'};
    return {text:'本次已核对'};
  });
  const {workspaceStore:store,engine}=f.runtime;
  const {id:projectId}=store.createProject({name:'复核重试',coordinationMode:'coordinator_summary'},owner);
  for (const [id,name,role] of [['lead','负责人','coordinator'],['checker','复核人','executor']]) {
    store.createEmployee({id,name},owner);await store.setMember(projectId,'local:'+id,role,owner);
  }
  const input={projectId,employeeId:'lead',text:'检查通知书'};
  const {members}=await engine.startRun(input,owner).chainCompletion;
  const retry=members.filter(m=>m.status==='failed');
  assert.deepEqual(retry.map(m=>m.employeeId),['checker']);
  const again=await engine.startRun({...input,previousMembers:members,retryMembers:retry},owner).chainCompletion;
  assert.equal(again.members.length,3);
  assert.equal(f.requests.length,5);
  const message=store.getMessage(again.members.find(m=>m.employeeId==='checker').messageId);
  assert.equal(message.contextTrace.assignment,'review');
  assert.ok(message.contextTrace.toolNames.includes('read_project_file'));
  assert.ok(message.contextTrace.toolNames.includes('run_shell'));
  assert.ok(message.contextTrace.toolNames.includes('write_project_file'));
  assert.ok(message.contextTrace.toolNames.includes('create_deliverable'));
  assert.match(JSON.stringify(f.requests[3].messages.at(-1)),/通知书.docx.*三稿/s);
});

test('U-138 · 两层回问的正式答复都回到各自的原委派，其他接力不会收错',async t=>{
  const steps=[
    ['delegate_work',{employeeId:'author',task:'核对口径'}],
    ['delegate_work',{employeeId:'reviewer',task:'复核口径',kind:'review'}],
    ['ask_back',{question:'是否含税'}],
    ['ask_back',{question:'复核员在问是否含税'}],
    ['answer_work',{answer:'含税，税率13%'}],
    ['answer_work',{answer:'按含税13%执行'}],
    '复核通过','已处理','全部已核实',
  ];
  const f=fixture(t,128000,({index})=>{
    const step=steps[index];
    return typeof step==='string'?{text:step}:step?{text:'',calls:[call(step[0],'call'+index,step[1])]}:{text:'错误分支'};
  });
  const {workspaceStore:store,runLedger,engine}=f.runtime;
  const {id:projectId}=store.createProject({name:'逐级核实',includeSteward:true},owner);
  for (const id of ['author','reviewer']) {
    store.createEmployee({id,name:id},owner);
    await store.setMember(projectId,'local:'+id,'executor',owner);
  }
  const run=engine.startRun({employeeId:'steward',projectId,text:'准备方案'},owner);
  const {members}=await run.chainCompletion;
  assert.deepEqual(members.map(m=>m.employeeId),['steward','author','reviewer','author','steward','author','reviewer','author','steward']);
  assert.match(JSON.stringify(f.requests[6].messages.at(-1)),/按含税13%执行/);
  assert.ok(runLedger.delegations(run.chainRootId).every(row=>row.status==='received'));
});

test('U-138 · 写入结果不明的运行单列待核实，定时补派不能重放',async t=>{
  const f=fixture(t,128000,({index})=>index?{text:'已处理'}:
    {text:'',calls:[call('write_project_file','write',{relPath:'待核.md',text:'仅写一次'})]});
  const {workspaceStore:store,runLedger,engine}=f.runtime;
  const {id:projectId}=store.createProject({name:'待核',includeSteward:true},owner);
  t.mock.method(f.runtime.fileGateway,'writeProjectFile',async options=>{
    options.onDispatched();
    throw Object.assign(new Error('unknown'),{code:'file/io-outcome-unknown'});
  });
  const input={employeeId:'steward',projectId,text:'写入文档'};
  const {members}=await engine.startRun(input,owner).chainCompletion;
  assert.equal(members[0].status,'outcome_unknown');
  assert.equal(runLedger.getToolCalls(members[0].runId).length,1);
  assert.throws(()=>engine.startRun({...input,previousMembers:members,retryMembers:members},owner),{code:'schedule/retry-unavailable'});
  assert.equal(f.requests.length,1);
});

test('U-147 · 定时交付重启按运行和工具回执核实文件，不重复发已交付消息，不把同名替换算成原件',async t=>{
  const f=fixture(t,128000,({index})=>index ? {text:'正常完成并交付'} :
    {text:'',calls:[call('create_deliverable','save-order',{relPath:'日报.md',text:'乙稿'})]});
  const {workspaceStore:store,runLedger,scheduler,engine}=f.runtime;
  const project=store.createProject({name:'日报组',includeSteward:true},owner);
  const snapshots=new Map();
  const capture=stage=>{
    const dir=mkdtempSync(join(f.dataDir,'schedule-'));
    snapshots.set(stage,dir);
    for (const file of ['workspace.sqlite','runs.sqlite','uploads.sqlite']) {
      const db=new DatabaseSync(join(f.dataDir,file),{readOnly:true});
      try { db.prepare('VACUUM INTO ?').run(join(dir,file)); } finally { db.close(); }
    }
  };
  const end=runLedger.recordToolFinished.bind(runLedger);
  t.mock.method(runLedger,'recordToolFinished',(id,args)=>{
    capture('unknown');
    const result=end(id,args);
    capture('interrupted');
    capture('replaced');
    return result;
  });
  const commit=runLedger.markCommitted.bind(runLedger);
  t.mock.method(runLedger,'markCommitted',(id,...args)=>{
    const result=commit(id,...args);
    capture('committed');
    return result;
  });
  let chain;
  scheduler.start(owner,input=>(chain=engine.startRun(input,owner)));
  const task=scheduler.create({...schedule,targetType:'project',roomId:project.id,enabled:false});
  scheduler.runNow(task.id);
  await chain.chainCompletion;
  assert.equal(snapshots.size,4);
  for (const stage of ['unknown','interrupted','committed','replaced']) {
    const dataDir=snapshots.get(stage),secretService={get:()=>undefined,has:()=>false};
    if (stage==='replaced') writeFileSync(join(project.localDir,'deliverables','日报.md'),'外部替换');
    for (let restart=0;restart<2;restart++) {
      let requests=0;
      const restored=createCrewLinkRuntime({dataDir,localSkillDirs:[],secretService,
        streamFn:()=>{requests++;throw new Error('unexpected model request');}});
      const desktop=createDesktopService({runtime:restored,dataDir,secretService});
      try {
        const [row]=restored.scheduler.history(task.id);
        const messages=restored.workspaceStore.listMessages(project.id).filter(m=>m.role==='assistant');
        assert.equal(row.status,stage==='committed'?'succeeded':stage==='replaced'?'failed':'partial_failed',stage);
        assert.equal(row.members[0].status,stage==='committed'?'succeeded':stage==='unknown'?'outcome_unknown':'interrupted');
        assert.equal(messages.length,stage==='replaced'?0:1);
        if (stage!=='replaced') {
          assert.equal(messages[0].messageId,row.members[0].messageId);
          assert.match(messages[0].text,stage==='committed'?/正常完成/:/上次运行中断/);
          assert.deepEqual(row.members[0].files,['deliverables/日报.md']);
        }
        assert.equal(requests,0);
        assert.equal(restored.scheduler.get(task.id).retryChainRootId,null);
      } finally { await desktop.close(); await restored.close(); }
    }
  }
});
