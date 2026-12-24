import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as settle} from 'node:timers/promises';
import {createCrewLinkRuntime} from '../packages/runtime/index.mjs';
import {citeSource} from '../packages/runtime/agent-engine.mjs';
import {handoffSections, summarizeContext} from '../packages/runtime/context-compaction.mjs';
import {estimateTokens, transcriptTokens} from '../packages/runtime/model-window.mjs';

const owner = {kind:'local-owner',callerId:'owner'};
const checkpoint = name => handoffSections.map((label,i)=>`${i+1}. ${label}：${i===4 ? name+'已核验价格128元' : '无'}`).join('\n');
const done = text => ({stopReason:'stop',content:[{type:'text',text}]});

test('U-136 · 小窗口按内容分段，溢出缩小输入，交接传递到末段且无工具、私有元数据、隐藏思考或原图',async()=>{
  const rows = [], model = {contextWindow:6000,maxTokens:1800};
  const result = await summarizeContext({model, targetTokens:950, previous:checkpoint('原结论'),
    messages:[
      {role:'assistant',content:[{type:'thinking',thinking:'隐藏推理'},{type:'toolCall',name:'read_project_file',id:'p1',arguments:{relPath:'原始.pdf'}}]},
      {role:'toolResult',toolCallId:'p1',toolName:'read_project_file',details:{internal:'本机字段'},content:[
        {type:'text',text:'开头甲'+'批😀注'.repeat(3700)+'末尾乙'},{type:'image',data:'原图字节'}]},
    ],
    isOverflow:e=>e.message==='overflow',
    send:async(request,n)=>{
      const tokens = transcriptTokens([{role:'system',content:request.systemPrompt},...request.messages]);
      assert.ok(tokens+n<=model.contextWindow);
      assert.deepEqual(request.tools,[]);
      assert.doesNotMatch(JSON.stringify(request),/隐藏推理|本机字段|原图字节|�/);
      assert.match(request.systemPrompt,/已完成、已验证、未验证和推测/);
      rows.push({tokens,text:request.messages[0].content});
      if (rows.length===1) throw new Error('overflow');
      return done(checkpoint('第'+rows.length+'段'));
    }});
  assert.ok(rows.length>3 && rows[1].tokens<rows[0].tokens);
  assert.match(rows[1].text,/原结论.*128元/s);
  const records=rows.slice(1).map(r=>r.text.split('新增记录：\n')[1]).join('');
  assert.match(records,/read_project_file.*原始\.pdf.*开头甲.*末尾乙/s);
  assert.equal((records.match(/批😀注/gu)||[]).length,3700);
  assert.ok(rows.at(-1).text.includes('第'+(rows.length-1)+'段'));
  assert.equal(result,checkpoint('第'+rows.length+'段'));
});

test('U-136 · 无效输出、缺项、伪造工具调用和持续超窗都不能生成检查点',async()=>{
  const input = {model:{contextWindow:18000},messages:[{role:'user',content:'交付核对'.repeat(2800)}]};
  for (const reply of [done(''),done('没有处理'),done(checkpoint('甲').split('\n').slice(0,10).join('\n')),
    {...done(checkpoint('甲')),stopReason:'length'}, {...done(''),content:[...done(checkpoint('乙')).content,{type:'toolCall',name:'write_project_file'}]}]) {
    await assert.rejects(summarizeContext({...input,send:async()=>reply}),{code:'knowledge/invalid-summary'});
  }
  const sizes=[];
  await assert.rejects(summarizeContext({...input,isOverflow:()=>true,send:async request=>{
    sizes.push(estimateTokens(JSON.stringify(request)));
    throw new Error('overflow');
  }}),{code:'knowledge/summary-window'});
  assert.ok(sizes.length>1 && sizes.slice(1).every((n,i)=>n<sizes[i]));
});

function response(text,anthropic=false) {
  if (text instanceof Response) return text;
  if (text?.tool) {
    const delta={role:'assistant',...(text.text && {content:text.text}),tool_calls:[{id:'formal-assignment',type:'function',index:0,
      function:{name:text.tool,arguments:JSON.stringify(text.args)}}]};
    const data={id:'a',choices:[{index:0,delta,finish_reason:'tool_calls'}],
      usage:{prompt_tokens:120,completion_tokens:45,total_tokens:165}};
    return new Response('data: '+JSON.stringify(data)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  }
  const usage = {input_tokens:120,output_tokens:45};
  const events = anthropic ? [
    {type:'message_start',message:{id:'a',type:'message',role:'assistant',model:'editor',content:[],usage}},
    {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text}},
    {type:'content_block_stop',index:0},
    {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage},
    {type:'message_stop'},
  ].map(event=>'event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n').join('') :
    'data: '+JSON.stringify({id:'a',choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:'stop'}],
      usage:{prompt_tokens:120,completion_tokens:45,total_tokens:165}})+'\n\ndata: [DONE]\n\n';
  return new Response(events,{headers:{'content-type':'text/event-stream'}});
}
async function team(t,respond,historyCount=20,publicFetch) {
  const dataDir=mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'u136-protocol-')), calls=[];
  const runtime=createCrewLinkRuntime({dataDir,localSkillDirs:[],publicFetch,fetchFn:async (_url,init)=>{
    const body=JSON.parse(init.body), compact=JSON.stringify(body.system || body.messages[0]).includes('上下文交接');
    calls.push({body,compact});
    return response(await respond(body,compact),Boolean(body.system));
  }});
  t.after(async()=>{await runtime.close();rmSync(dataDir,{recursive:true,force:true});});
  runtime.initialize(owner);
  const store=runtime.workspaceStore;
  const account=store.saveProviderAccount({vendor:'magpie',manualModels:['small','large'],contextWindowByModel:{small:64000,large:256000}},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'small',reasoningEffort:'off'},owner);
  const group=store.createProject({name:'交接小组',coordinationMode:'coordinator_summary'},owner);
  for (const [id,name,role] of [['small','甲主管','coordinator'],['large','乙同事','executor']]) {
    store.createEmployee({id,name,role:'会计',persona:'按原始金额核对',providerAccountId:account.id,modelId:id},owner);
    await store.setMember(group.id,'local:'+id,role,owner);
  }
  const audience=store.getProject(group.id).members.map(m=>m.principalId);
  for(let i=0;i<historyCount;i++) store.appendMessage({roomId:group.id,text:'第'+i+'份原始材料'+'甲'.repeat(1850),audience},owner);
  return {runtime,store,projectId:group.id,calls};
}

test('U-136 · 同群并发按实际模型窗口整理，小窗口等待时大窗口已交付且不收到同事的交接', {timeout:15000}, async t=>{
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const {runtime,calls,projectId,store}=await team(t,async(body,compact)=>{
    if(compact){started.resolve();await release.promise;return checkpoint('小窗口专用');}
    return body.model+'完成';
  });
  const start=runtime.engine.startGroupRuns({employeeIds:['small','large'],projectId,text:'分头核验，同步交付'},owner);
  try {
    assert.equal((await start.runs[1].completion).status,'committed');
    await started.promise;
    assert.ok(!calls.some(r=>r.body.model==='small'&&!r.compact));
    assert.match(JSON.stringify(calls.find(r=>r.body.model==='large').body.messages),/第0份原始材料/);
    runtime.engine.steerRun({runId:start.runs[0].runId,text:'取消发送，改为内部核对。'},owner);
  } finally {release.resolve();}
  assert.equal((await start.runs[0].completion).status,'committed');
  const current=calls.find(r=>!r.compact&&r.body.model==='small').body;
  assert.match(JSON.stringify(current.messages),/小窗口专用.*分头核验，同步交付/s);
  assert.doesNotMatch(JSON.stringify(current.messages),/第0份原始材料/);
  assert.equal(JSON.stringify(current.messages).match(/取消发送，改为内部核对。/g)?.length,1);
  assert.equal(calls.filter(r=>!r.compact && r.body.model==='small').length,1);
  assert.equal(store.listMessages(projectId).filter(row=>row.text==='取消发送，改为内部核对。').length,1);
  assert.equal(store.listMessages(projectId).filter(row=>row.text==='分头核验，同步交付').length,1);
  assert.equal(store.listMessages(projectId).filter(row=>row.role==='assistant').length,2);
});

test('U-136 · 独立 Anthropic 压缩、OpenAI 继续执行，实际 HTTP 请求隔离工具与用量',async t=>{
  const {runtime,store,projectId,calls}=await team(t,(_body,compact)=>compact?checkpoint('跨协议交接'):'核验完毕');
  const editor=store.saveProviderAccount({vendor:'custom',baseUrl:'http://localhost:8998',apiKind:'anthropic',
    manualModels:['editor'],contextWindow:16000},owner);
  runtime.audit.configure({compaction:{...runtime.audit.config.compaction, model:{providerAccountId:editor.id,modelId:'editor'}}},owner);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'按新口径交付，不外发'},owner);
  assert.equal((await run.completion).status,'committed');
  const summaries=calls.filter(r=>r.compact);
  assert.ok(summaries.length>=2);
  for (const {body} of summaries) {
    assert.equal(body.model,'editor');
    assert.ok(body.system && (!body.tools || !body.tools.length));
    assert.ok(body.max_tokens>0 && estimateTokens(JSON.stringify(body))+body.max_tokens<=16000);
    assert.deepEqual(body.messages.map(m=>m.role),['user']);
  }
  const request=calls.at(-1).body;
  assert.equal(request.model,'small');
  assert.ok(request.tools.length>0);
  assert.match(JSON.stringify(request.messages),/跨协议交接.*按新口径交付，不外发/s);
  const ledger=runtime.usageLedger.listAttempts({runId:run.runId});
  assert.equal(ledger.length,calls.length);
  assert.ok(ledger.slice(0,-1).every(x=>x.model==='editor'&&x.outputTokens===45));
  assert.ok(runtime.audit.query({employeeId:'small'},owner).some(x=>x.action==='compact'));
});

test('U-136 · 定时任务整理后仅派单一次、接力一次并自动汇总，任务保留同一条进度链',async t=>{
  const {runtime,calls,projectId,store}=await team(t,(body,compact)=>{
    if(compact) return checkpoint('日报进展');
    if(body.model==='large') return '已核验，结论为128元。';
    return JSON.stringify(body.messages).includes('本轮为收口汇总')?'汇总完毕。':{tool:'delegate_work',args:{employeeId:'large',kind:'review',task:'请复核金额。'}};
  });
  const {scheduler,engine}=runtime;
  let run;
  scheduler.start(owner,input=>(run=engine.startRun(input,owner)));
  const task=scheduler.create({title:'复核日报',targetType:'project',roomId:projectId,employeeId:'small',
    prompt:'请分工检查并汇总',cronExpr:'0 8 * * 1-5',timezone:'Asia/Shanghai'},owner);
  scheduler.runNow(task.id);
  const result=await run.chainCompletion;
  await settle();
  assert.deepEqual(result.members.map(m=>[m.employeeId,m.role,m.status]),[
    ['small','lead','succeeded'],['large','member','succeeded'],['small','summary','succeeded']]);
  const entries=scheduler.history(task.id);
  assert.equal(entries.length,1);
  assert.equal(entries[0].chainRootId,result.chainRootId);
  assert.equal(entries[0].status,'succeeded');
  const tasks=calls.filter(r=>!r.compact).map(r=>JSON.stringify(r.body.messages));
  assert.equal(tasks.length,3);
  assert.match(tasks[0],/日报进展.*请分工检查并汇总/s);
  assert.doesNotMatch(tasks[1],/日报进展/);
  assert.match(tasks[2],/日报进展.*已核验，结论为128元/s);
  assert.equal(store.listMessages(projectId).filter(row=>row.process?.some(step=>step.toolName==='delegate_work')).length,1);
});

test('U-136 · 等待首段时撤回压缩模型不再发第二段、不保存旧结果，业务请求继续',async t=>{
  const {runtime,store,projectId,calls}=await team(t,(_body,compact)=>{
    if (!compact) return '按原文继续';
    runtime.audit.configure({compaction:{model:null}},owner);
    return checkpoint('撤回的结果');
  });
  const editor=store.saveProviderAccount({vendor:'magpie',manualModels:['editor'],contextWindow:12000},owner);
  runtime.audit.configure({compaction:{model:{providerAccountId:editor.id,modelId:'editor'}}},owner);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'核验本月订单'},owner);
  assert.equal((await run.completion).status,'committed');
  assert.deepEqual(calls.map(r=>r.body.model),['editor','small']);
  assert.doesNotMatch(JSON.stringify(calls.at(-1).body),/撤回的结果/);
  assert.equal(runtime.knowledge.status({roomId:projectId,employeeId:'small'},store.listMessages(projectId),owner).active,false);
});

test('U-136 · 独立大模型交回超过执行预算的摘要时，自动和手动均不会污染当前及后续请求',async t=>{
  const {runtime,store,projectId,calls}=await team(t,(_body,compact)=>compact?
    checkpoint('超大候选'+'甲'.repeat(32500)):'根据当前要求处理');
  const editor=store.saveProviderAccount({vendor:'magpie',manualModels:['editor'],contextWindow:256000},owner);
  runtime.audit.configure({compaction:{model:{providerAccountId:editor.id,modelId:'editor'}}},owner);
  const input={roomId:projectId,employeeId:'small'};
  await assert.rejects(runtime.engine.compressConversation(input,owner),/knowledge\/(invalid-summary|summary-window)/);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'根据最新安排复核'},owner);
  assert.equal((await run.completion).status,'committed');
  assert.equal(runtime.knowledge.status(input,store.listMessages(projectId),owner).active,false);
  const execution=calls.filter(r=>!r.compact);
  assert.equal(execution.length,1);
  assert.doesNotMatch(JSON.stringify(execution[0].body),/超大候选/);
  assert.match(JSON.stringify(execution[0].body),/根据最新安排复核/);
  assert.ok(calls.filter(r=>r.compact).length===2);
});

test('U-136 · 调整目标后宽窗口保留完整近期材料至新目标区间，追问复用检查点且不重复整理',async t=>{
  const {runtime,store,projectId,calls}=await team(t,(_body,compact)=>compact?checkpoint('采购口径'):'已整理');
  const audience=store.getProject(projectId).members.map(m=>m.principalId);
  for (let i=0;i<43;i++) store.appendMessage({roomId:projectId,text:'合同序号'+i+'。'+'合'.repeat(3100)+'本条完毕',audience},owner);
  runtime.audit.configure({compaction:{targetMinPercent:47,targetMaxPercent:53}},owner);
  const input={projectId,employeeId:'large',text:'继续核对订单'};
  assert.equal((await runtime.engine.startRun(input,owner).completion).status,'committed');
  const {window}=store.listMessages(projectId).at(-1).contextTrace;
  assert.ok(window.estimatedTokens/window.usable>=0.47 && window.estimatedTokens/window.usable<=0.53,
    '实际占用 '+window.estimatedTokens+' / '+window.usable);
  const first=JSON.stringify(calls.at(-1).body.messages);
  assert.match(first,/采购口径.*合同序号42。合{3100}本条完毕.*继续核对订单/s);
  assert.equal((await runtime.engine.startRun({...input,text:'再核对金额'},owner).completion).status,'committed');
  const current=JSON.stringify(calls.at(-1).body.messages);
  assert.match(current,/采购口径.*再核对金额/s);
  assert.equal(calls.filter(r=>r.compact).length,1);
});

test('U-162 · 纯正文派活、卡材料答复、完稿送审在同轮补派，群里只留一次自然交接',async t=>{
  const steps=[
    '@乙同事 请按清单开工。',
    {tool:'delegate_work',args:{employeeId:'large',task:'请按清单开工。',materials:'原始清单和附件',criteria:'逐行对照含税金额'}},
    {tool:'ask_back',args:{question:'缺少第二页原件，请补充。'}},
    '材料已经补齐，@乙同事 请继续。',
    {tool:'answer_work',args:{answer:'第二页原件已放入材料目录，请继续。'}},
    '@丙审计 （复核岗位）已完成初稿，请复核。',
    {tool:'delegate_work',args:{employeeId:'audit',task:'请复核初稿。',version:'第一稿',kind:'review',criteria:'检查含税总额'}},
    '总额无误。',
    '核对完毕，已交付。',
    {tool:'no_reply',args:{}},
  ];
  const {runtime,store,projectId,calls}=await team(t,()=>steps.shift() ?? '异常重复',0);
  store.createEmployee({id:'audit',name:'丙审计'},owner);
  await store.setMember(projectId,'local:audit','executor',owner);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'按清单核对并送审'},owner);
  const {members}=await run.chainCompletion;
  assert.deepEqual(members.map(row=>row.employeeId),['small','large','small','large','audit','large','small']);
  assert.ok(members.every(row=>row.status==='succeeded'));
  const prompts=calls.map(({body})=>JSON.stringify(body.messages.at(-1).content));
  assert.match(prompts[1],/尚未收到任务.*delegate_work/);
  assert.match(prompts[2],/原始清单和附件.*逐行对照含税金额/);
  assert.match(prompts[4],/answer_work/);
  assert.match(prompts[5],/第二页原件已放入材料目录/);
  assert.match(prompts[6],/丙审计.*delegate_work/);
  assert.match(prompts[7],/第一稿.*检查含税总额.*勿直接改动原稿/);
  assert.ok(calls[7].body.tools.some(tool=>tool.function.name==='write_project_file'));
  const replies=store.listMessages(projectId).filter(m=>m.role==='assistant');
  assert.deepEqual(replies.map(m=>m.text),['@乙同事 请按清单开工。','@甲主管 缺少第二页原件，请补充。',
    '材料已经补齐，@乙同事 请继续。','@丙审计 （复核岗位）已完成初稿，请复核。','总额无误。','核对完毕，已交付。']);
  assert.equal(replies[0].toolCalls.find(c=>c.id===replies[0].process[0].callId).arguments.criteria,'逐行对照含税金额');
  assert.equal(runtime.runLedger.delegations(run.chainRootId).length,2);
  runtime.engine.recoverDelegations();
  assert.equal(calls.length,10);
});

test('U-206 · 项目群实际请求给出派单编号，短 ID 失败后按工具提示纠正，仅启动一次',async t=>{
  const delegate=employeeId=>({tool:'delegate_work',args:{employeeId,task:'请核对总额。'}});
  const recipient=text=>[...text.matchAll(/\{[^{}]*"employeeId"[^{}]*\}/g)]
    .map(([row])=>JSON.parse(row)).find(row=>row.name==='丙审计');
  const {runtime,store,projectId,calls}=await team(t,body=>{
    if (calls.length===1) return delegate(target.id.slice(0,8));
    if (calls.length===2) {
      const id=recipient(body.messages.at(-1).content)?.employeeId;
      return id ? delegate(id) : '没有可用编号。';
    }
    return calls.length===3 ? '核对无误。' : {tool:'no_reply',args:{}};
  },0);
  const target=store.createEmployee({name:'丙审计',role:'财务审计'},owner);
  await store.setMember(projectId,'local:'+target.id,'executor',owner);
  const outsider=store.createEmployee({name:'群外会计'},owner);
  store.updateEmployee('large',{status:'disabled'},owner);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'安排核对总额'},owner);
  const {members}=await run.chainCompletion;
  const first=calls[0].body, error=calls[1].body.messages.at(-1);
  assert.equal(error.role,'tool');
  assert.equal(recipient(error.content)?.employeeId,target.id);
  const failed=store.getMessage(members[0].messageId).process.find(step=>step.isError);
  assert.equal(failed.toolName,'delegate_work');
  assert.ok(!JSON.stringify(failed).includes(target.id),'纠错名单不进入群消息过程记录');
  const system=first.messages[0].content;
  assert.deepEqual(recipient(system),{employeeId:target.id,name:target.name,role:'executor',job:target.role});
  const schema=first.tools.find(tool=>tool.function.name==='delegate_work').function.parameters;
  assert.match(schema.properties.employeeId.description,/employeeId/);
  for (const text of [system,error.content]) {
    assert.doesNotMatch(text,/乙同事|群外会计/);
    assert.ok(!text.includes(outsider.id));
  }
  assert.deepEqual(runtime.runLedger.delegations(run.chainRootId).map(d=>d.args.employeeId),[target.id]);
  assert.deepEqual(members.map(m=>m.employeeId),['small',target.id,'small']);
  assert.ok(members.every(m=>m.status==='succeeded'));
});

test('U-206 · 本轮带入限人历史后，首轮派单名单和纠错提示均排除无权接收的在职同事',async t=>{
  const steps=[{tool:'delegate_work',args:{employeeId:'invalid-id',task:'请核对总额。'}},'未派出。'];
  const {runtime,store,projectId,calls}=await team(t,()=>steps.shift(),0);
  const hidden=store.createEmployee({name:'丁同事'},owner);
  await store.setMember(projectId,'local:'+hidden.id,'executor',owner);
  store.appendMessage({roomId:projectId,text:'仅核查本月金额',
    audience:[store.getProject(projectId).ownerPrincipalId,'local:small','local:large']},owner);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'安排核对总额'},owner);
  await run.chainCompletion;
  assert.match(JSON.stringify(calls[0].body.messages),/仅核查本月金额/);
  const error=calls[1].body.messages.at(-1);
  assert.equal(error.role,'tool');
  for (const text of [calls[0].body.messages[0].content,error.content]) {
    assert.match(text,/乙同事/);
    assert.ok(!text.includes(hidden.name) && !text.includes(hidden.id));
  }
  assert.equal(runtime.runLedger.delegations(run.chainRootId).length,0);
});

test('U-206 · 正文交办重名成员先核实，不私自选定接手人或要求立即补派',async t=>{
  const steps=['@乙同事 请处理。','请确认由哪位同事接手。'];
  const {runtime,store,projectId,calls}=await team(t,()=>steps.shift(),0);
  const other=store.createEmployee({name:'乙同事'},owner);
  await store.setMember(projectId,'local:'+other.id,'executor',owner);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'安排核对总额'},owner);
  const {members}=await run.chainCompletion;
  assert.equal(calls.length,2);
  const nudge=calls[1].body.messages.at(-1).content;
  assert.match(nudge,/重名|同名/);
  assert.match(nudge,/核实|确认|澄清/);
  assert.doesNotMatch(nudge,/large|立即用 delegate_work 补派/);
  assert.ok(!nudge.includes(other.id));
  assert.deepEqual(members.map(m=>m.employeeId),['small']);
  assert.equal(runtime.runLedger.delegations(run.chainRootId).length,0);
});

test('U-203 · 裸网址紧邻中文时原地标注来源，显式中文路径不截断也不与前缀混淆',()=>{
  const url='https://example.org/news', note='仅查阅了部分内容';
  const query='https://example.com/a_(b)?q=%E4%B8%AD&n=1#L2';
  for (const link of [query,'[资料]('+query+')'])
    assert.equal(citeSource(link+'（'+note+'）',query,note),link+'（'+note+'）');
  for (const suffix of ['相关资料','《资料》','「链接」']) {
    assert.equal(citeSource(url+suffix,url,note),url+'（'+note+'）'+suffix);
  }
  for (const link of ['[原文]('+url+'公告)','<'+url+'公告>']) {
    assert.equal(citeSource(link,url+'公告',note),link+'（'+note+'）');
    assert.equal(citeSource(link,url,note),link+'\n\n资料来源 · '+url+'（'+note+'）');
  }
});

test('U-204 · 网页查阅后正式委派，分片、换行、续写和原始短答均按实落库且只派一次',async t=>{
  const url='https://www.court.gov.cn/zixun/xiangqing/233181.html';
  const prefix='@Iris Chen 已', suffix='查阅公开资料，请复核适用范围。';
  const delegate=task=>({tool_calls:[{index:0,id:'handoff',type:'function',function:{name:'delegate_work',
    arguments:JSON.stringify({employeeId:'large',task,materials:'文件甲，第二页'})}}]});
  const assignment=delegate('请复核适用范围。');
  const stream=(deltas,finish='tool_calls')=>new Response(deltas.map((delta,i)=>
    'data: '+JSON.stringify({id:'a',choices:[{index:0,delta,finish_reason:i===deltas.length-1?finish:null}]})+'\n\n'
  ).join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  const steps=[], events=[];
  const {runtime,store,projectId}=await team(t,()=>steps.shift() ?? '意外请求',0,async()=>new Response('公开资料'));
  store.updateEmployee('small',{name:'Leo',reviewer:'auto_review'},owner);
  store.updateEmployee('large',{name:'Iris Chen'},owner);
  t.after(runtime.engine.subscribe(owner,event=>{if (event.type==='text_delta') events.push(event);}));
  const draft='正在核对。\n'+prefix+'\n'+suffix+'\n材料：文件甲，第二页';
  const mail='将结果发给业务邮箱，请核对 team@example.org 的回函。';
  const brief=prefix+'查阅资料';
  for (const [responses,expected,raw=expected] of [
    [[stream([{content:prefix},assignment,{content:suffix}])],prefix+suffix],
    [[stream([{content:prefix},assignment])],prefix],
    [[stream([{content:prefix}],'length'),stream([{content:suffix},assignment])],prefix+suffix],
    [[stream([{content:prefix},{content:'\n'+suffix},assignment])],prefix+'\n'+suffix],
    [[stream([{content:draft},assignment])],prefix+'\n'+suffix,draft],
    [[stream([delegate('已\n'+suffix+'\n材料：文件甲，第二页')])],prefix+'\n'+suffix,''],
    [[stream([{content:prefix+'\n'+mail},assignment])],prefix+'\n'+mail],
    [[stream([{content:prefix+mail},assignment])],prefix+mail],
    ...['\n@Leo 请知悉。','\n材料：文件甲','\n\n这是另一个段落。'].map(tail=>
      [[stream([{content:brief+tail},assignment])],brief,brief+tail]),
    [[stream([{content:brief+'，＠Leo 请知悉。'},assignment])],'@Iris Chen 请复核适用范围。',brief+'，＠Leo 请知悉。'],
  ]) {
    steps.push({tool:'web_fetch',args:{url,limit:2}},...responses,'复核完成。',{tool:'no_reply',args:{}});
    const run=runtime.engine.startRun({projectId,employeeId:'small',text:'查阅公开资料，交给 Iris 复核。'},owner);
    const {members}=await run.chainCompletion;
    assert.deepEqual(members.map(m=>m.employeeId),['small','large','small']);
    assert.equal(runtime.runLedger.delegations(run.chainRootId).length,1);
    assert.equal(events.filter(e=>e.runId===run.runId).map(e=>e.delta).join(''),raw);
    const message=store.getMessage(members[0].messageId);
    assert.equal(message.text,expected+'\n\n资料来源 · '+url+'（仅查阅了部分内容）');
    assert.equal(message.toolCalls.find(c=>c.name==='delegate_work').arguments.materials,'文件甲，第二页');
  }
});

test('U-162 · 知会、引文、致谢、无权与外部提及不纠偏，不把重复口头指令报告成已派单',async t=>{
  const steps=[];
  const {runtime,projectId,calls,store}=await team(t,()=>steps.shift() ?? 'unexpected',0);
  const say=async text=>{
    steps.push(text);
    const run=runtime.engine.startRun({projectId,employeeId:'small',text:'核查进展'},owner);
    const {members}=await run.chainCompletion;
    assert.equal(members.length,1);
    assert.equal(runtime.runLedger.delegations(run.chainRootId).length,0);
    return run.completion;
  };
  for (const reply of ['@乙同事 收到请知悉。','“@乙同事 请开工”是旧指令。','谢谢 @乙同事 已经核对。','@乙同事 请勿开工。','@群外同事 请核对。','@所有人 请开工。'])
    assert.equal((await say(reply)).status,'committed');
  assert.equal(calls.length,6);
  steps.push('@乙同事\n请复核。');
  assert.equal((await say('@乙同事 再请复核。')).reason,'run/unsent-delegation');
  assert.equal(calls.length,8);
  assert.match(store.listMessages(projectId).at(-1).text,/尚未派给乙同事/);
  await store.setMember(projectId,'human:'+'f'.repeat(64),'member',owner);
  await say('@乙同事 请开工。');
  assert.equal(calls.length,9);
});

test('U-162 · 空行后的交办触发纠偏，中途成功查文件不重复提醒或伪造派单',async t=>{
  const steps=['@乙同事\n\n请核对初稿。',{tool:'list_project_files',args:{}},'@乙同事 请核对初稿。'];
  const {runtime,projectId,calls,store}=await team(t,()=>steps.shift() ?? '意外重复',0);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'安排核对初稿'},owner);
  const {members}=await run.chainCompletion;
  assert.equal(calls.length,3);
  assert.match(calls[1].body.messages.at(-1).content,/乙同事.*尚未收到任务.*delegate_work/);
  assert.equal(calls[2].body.messages.at(-1).role,'tool');
  assert.equal((await run.completion).reason,'run/unsent-delegation');
  const reply=store.listMessages(projectId).at(-1);
  assert.equal(reply.process.find(step=>step.toolName==='list_project_files').outcome,'succeeded');
  assert.match(reply.text,/尚未派给乙同事/);
  assert.equal(members.length,1);
  assert.equal(runtime.runLedger.delegations(run.chainRootId).length,0);
});

test('U-162 · 同条消息按交办对象纠偏，完成者和抄送人不接单，已派单汇报不重复唤起',async t=>{
  const steps=[];
  const {runtime,projectId,calls,store}=await team(t,()=>steps.shift() ?? '异常重复',0);
  for (const [id,name] of [['author','李四'],['review','张三']]) {
    store.createEmployee({id,name},owner);
    await store.setMember(projectId,'local:'+id,'executor',owner);
  }
  const start=()=>runtime.engine.startRun({projectId,employeeId:'small',text:'处理附件'},owner);
  for (const [draft,targets] of [
    ['@李四 已改完，请 @张三 复核。',['review']],
    ['@李四 已完成核对，请 @张三 复核。',['review']],
    ['@李四 请核对，抄送 @张三。',['author']],
    ['@李四 请核对并抄送 @张三。',['author']],
    ['@李四\n请核对。',['author']],
    ['@李四 已完成\n\n请核对，@张三 请复核。',['review']],
    ['@李四\n\n@张三 请复核。',['review']],
    ['@李四\r\n\r\n请核对。',['author']],
    ['请 @李四 和 @张三 并行核对。',['author','review']],
    ['@李四，@张三 请并行核对。',['author','review']],
    ['@李四 请核对，@张三 请复核。',['author','review']],
  ]) {
    const before=calls.length;
    steps.push(draft,'仅演示，不实际交办。');
    await start().chainCompletion;
    assert.equal(calls.length,before+2,draft);
    const nudge=calls.at(-1).body.messages.at(-1).content;
    assert.match(nudge,/尚未收到任务.*delegate_work/);
    assert.deepEqual([...nudge.matchAll(/（employeeId=(\w+)）/g)].map(m=>m[1]).sort(),targets,draft);
  }
  const before=calls.length;
  steps.push({text:'已委派给 @张三 核对。',tool:'delegate_work',args:{employeeId:'review',task:'请核对。'}},
    '已核对完成。','已委派给 @张三 核对，结果已返回。');
  const run=start();
  assert.deepEqual((await run.chainCompletion).members.map(m=>m.employeeId),['small','review','small']);
  assert.equal(runtime.runLedger.delegations(run.chainRootId).length,1);
  assert.equal(calls.length,before+3);
});

test('U-165 · HTTP 只给当轮本人请求注入完整已启用技能，转派、引用、转发、后续、伙伴均不继承',async t=>{
  const steps=[];
  const {runtime,store,projectId,calls}=await team(t,()=>steps.shift() ?? '核对完成。',0);
  const content='---\nname: 本机复算\ndescription: 核对票据\n---\n核对明细\nUNIQUE-SKILL-PAYLOAD\n保留完整结论';
  const id=runtime.skillRegistry.save({content},owner).id;
  const marker='[skill:'+id+']';
  const start=(text,extra={})=>runtime.engine.startRun({projectId,employeeId:'small',text,...extra},owner).chainCompletion;
  const contains=row=>JSON.stringify(row.body.messages).includes('UNIQUE-SKILL-PAYLOAD');
  await start('核对');
  steps.push({tool:'delegate_work',args:{employeeId:'large',task:'请核对 '+marker}},'结果返回。',{tool:'no_reply',args:{}});
  await start(marker+' '+marker+' 核对');
  assert.deepEqual(calls.map(contains),[false,true,false,false]);
  const guides=calls[1].body.messages.find(row=>row.content?.includes('UNIQUE-SKILL-PAYLOAD'));
  assert.equal(guides.role,'user');
  assert.deepEqual(JSON.parse(guides.content.split('\n').at(-1)),[{id,content}]);
  assert.deepEqual(calls[1].body.tools,calls[0].body.tools);
  const message=store.listMessages(projectId).find(m=>m.role==='user' && m.text.includes(marker));
  await start('查一下',{replyTo:{messageId:message.messageId}});
  await start(marker,{forwarded:true});
  await start('> '+marker+'\n讨论示例');
  assert.ok(calls.slice(4).every(r=>!contains(r)));
  await start(marker,{projectId:undefined});
  assert.ok(contains(calls.at(-1)));
  runtime.skillRegistry.save({id,enabled:false},owner);
  await start(marker);
  assert.ok(!contains(calls.at(-1)));
  runtime.skillRegistry.save({id,enabled:true},owner);
  await store.setMember(projectId,'human:'+'c'.repeat(64),'member',owner);
  await start(marker);
  assert.ok(!contains(calls.at(-1)));
  assert.doesNotMatch(JSON.stringify(calls.at(-1).body.messages),/本机复算/);
});

test('U-162 · 回问等材料时误调新委派，纠回原单续办，不重开工作',async t=>{
  const steps=[
    {tool:'delegate_work',args:{employeeId:'large',task:'核验支出',materials:'收据'}},
    {tool:'ask_back',args:{question:'缺原始清单'}},
    {tool:'delegate_work',args:{employeeId:'large',task:'原始清单已齐，请继续'}},
    {tool:'answer_work',args:{answer:'请用补交的清单继续'}},
    '核验完成。',{tool:'no_reply',args:{}},
  ];
  const {runtime,projectId,calls}=await team(t,()=>steps.shift() ?? '异常重复',0);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'核验支出'},owner);
  const {members}=await run.chainCompletion;
  assert.deepEqual(members.map(m=>m.employeeId),['small','large','small','large','small']);
  assert.match(JSON.stringify(calls[3].body.messages.at(-1)),/answer_work/);
  assert.match(JSON.stringify(calls[4].body.messages.at(-1)),/补交的清单.*核验支出/);
  assert.deepEqual(runtime.runLedger.delegations(run.chainRootId).map(row=>row.status),['received']);
});

test('U-165 · 本人插话实时带入技能，下一步撤销启用立即停止注入',async t=>{
  const started=Promise.withResolvers(), resume=Promise.withResolvers();
  let index=0;
  const {runtime,projectId,calls,store}=await team(t,async()=>{
    if (++index===1) {
      started.resolve(); await resume.promise;
      return {tool:'list_project_files',args:{}};
    }
    if (index===2) {
      runtime.skillRegistry.save({id:'audit-guidance',enabled:false},owner);
      return {tool:'list_project_files',args:{}};
    }
    return '已复核';
  },0);
  runtime.skillRegistry.save({id:'audit-guidance',content:'---\nname: 核验要求\ndescription: 核查\n---\nGUIDE-FOR-STEERING'},owner);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'核查资料'},owner);
  await started.promise;
  try { runtime.engine.steerRun({runId:run.runId,text:'[skill:audit-guidance] 按指定要求核查'},owner); }
  finally { resume.resolve(); }
  assert.equal((await run.completion).status,'committed');
  assert.deepEqual(calls.map(({body})=>JSON.stringify(body.messages).includes('GUIDE-FOR-STEERING')),[false,true,false]);
  const trace=store.listMessages(projectId).at(-1).contextTrace;
  assert.equal(trace.entries.find(entry=>entry.key==='skills.explicit.audit-guidance').status,'skipped');
  assert.doesNotMatch(JSON.stringify(trace),/GUIDE-FOR-STEERING/);
});

test('U-162 · 漏派后的静默或口头声称已通知不能伪造送审回执',async t=>{
  const steps=[];
  const {runtime,projectId,store,calls}=await team(t,()=>steps.shift() ?? '意外重派',0);
  store.createEmployee({id:'checking',name:'复核员'},owner);
  await store.setMember(projectId,'local:checking','executor',owner);
  for (const response of [{tool:'no_reply',args:{}},'已通知复核员。']) {
    steps.push({tool:'delegate_work',args:{employeeId:'large',task:'编写并送审'}},
      '@复核员 送审，请核对初稿。',response,'尚未完成复核。');
    const start=runtime.engine.startRun({projectId,employeeId:'small',text:'准备初稿并送审'},owner);
    const {members}=await start.chainCompletion;
    assert.deepEqual(members.map(m=>m.employeeId),['small','large','small']);
    assert.equal(members[1].status,'failed');
    assert.match(store.getMessage(members[1].messageId).text,/没有收到正式委派回执/);
    assert.match(JSON.stringify(calls.at(-1).body.messages.at(-1)),/未收到正式委派回执/);
  }
});

test('U-165 · 内部技能已加载后临时增加伙伴，不再带旧范围继续请求或发布回复',async t=>{
  const seen=Promise.withResolvers(), resume=Promise.withResolvers();
  const {runtime,projectId,store,calls}=await team(t,async()=>{
    seen.resolve(); await resume.promise;
    return calls.length===1 ? {tool:'list_project_files',args:{}} : '不可发布的回复';
  },0);
  const {id}=runtime.skillRegistry.save({content:'---\nname: 内部审核\ndescription: 审核\n---\nPRIVATE-GUIDE-BODY'},owner);
  const run=runtime.engine.startRun({projectId,employeeId:'small',text:'[skill:'+id+'] 核实清单'},owner);
  await seen.promise;
  try { await store.setMember(projectId,'human:'+'b'.repeat(64),'member',owner); }
  finally { resume.resolve(); }
  assert.equal((await run.completion).status,'failed');
  assert.equal(calls.length,1);
  assert.match(JSON.stringify(calls[0].body.messages),/PRIVATE-GUIDE-BODY/);
  assert.equal(store.listMessages(projectId).filter(row=>row.role==='assistant').length,0);
});
