import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {build} from 'esbuild';
import {renderToStaticMarkup} from 'react-dom/server';
import {searchSettings,settingTarget} from '../apps/desktop/settings-search.js';
import {createCrewLinkRuntime} from '../packages/runtime/index.mjs';
import {createSetupTools} from '../packages/runtime/setup-tools.mjs';
import {createDesktopService, DESKTOP_ACTOR as owner} from '../electron/desktop-service.mjs';
import {IpcRouter,registerDesktopRoutes} from '../electron/ipc-router.mjs';

const roomId = 'private:local-owner:owner:steward';
const scope = {actor:owner,roomId,employeeId:'steward'};
const trust = {fileUrl:'file:///controlled/renderer/index.html',webContentsId:12};
const frame = {url:trust.fileUrl,parent:null};
const sender = {senderFrame:frame,sender:{id:12,mainFrame:frame}};
const update = 'crewlink_update_prompt_optimizer', status = 'crewlink_get_setup_status';
const input = {roomId,requestId:'r1',draft:'帮我看看这表',attachmentNames:['本月结算.xlsx']};
const fast = 'deepseek-v4-flash', helper = 'deepseek-reasoner', editor = 'gpt-5-mini';
const headers = {'content-type':'text/event-stream'};
function chunk(delta,finish_reason=null) {
  return 'data: '+JSON.stringify({id:'r',choices:[{index:0,delta,finish_reason}],
    ...(finish_reason && {usage:{prompt_tokens:83,completion_tokens:17,total_tokens:100}})})+'\n\n';
}
function reply(...parts) {
  return new Response(parts.map(content=>chunk({content})).join('')+chunk({},'stop')+'data: [DONE]\n\n',{headers});
}
function callTool(name,args) {
  const tool_calls = [{id:'call-'+name,type:'function',index:0,function:{name,arguments:JSON.stringify(args)}}];
  return new Response(chunk({role:'assistant',tool_calls},'tool_calls')+'data: [DONE]\n\n',{headers});
}
function fixture(t) {
  const dataDir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'u163-'));
  const calls=[], replies=[], events=[];
  const secretService = {has:name=>name.startsWith('provider_'),get:()=> 'fixture-only-credential'};
  let runtime,service,router;
  function open() {
    runtime=createCrewLinkRuntime({dataDir,secretService,localSkillDirs:[],fetchFn:async(_url,init)=>{
      calls.push(JSON.parse(init.body));
      return await (replies.shift() ?? reply('请核对','本月结算表。'));
    }});
    service=createDesktopService({runtime,dataDir,secretService,partnerLoopback:true});
    service.subscribe(event=>events.push(event));
    router=registerDesktopRoutes(new IpcRouter(trust),service);
  }
  async function close(){await service.close();await runtime.close();}
  open();
  t.after(async()=>{await close();rmSync(dataDir,{recursive:true,force:true});});
  const store=runtime.workspaceStore;
  const account=store.saveProviderAccount({vendor:'magpie',manualModels:['writer',fast,helper,editor]},owner);
  const model=modelId=>({providerAccountId:account.id,modelId});
  store.setDefaultModelConfig({...model('writer'),reasoningEffort:'high'},owner);
  store.updateEmployee('steward',{role:'财务主管',persona:'岗位说明不应发送'},owner);
  const invoke=(name,args={})=>router.dispatch('crewlink:'+name,sender,args);
  return {calls,replies,events,model,invoke,get runtime(){return runtime;},restart:async()=>{await close();open();},
    subscribe:listener=>service.subscribe(listener),
    optimize:(patch={})=>invoke('prompt:optimize',{...input,...patch}),
    execute:(name,args={},context={})=>createSetupTools(runtime).execute(name,args,{...scope,...context})};
}

test('U-163 · 私聊只发规则、草稿、岗位和附件名，真实 SDK 单次流式关闭思考，保留技能并独立计量',async t=>{
  const f=fixture(t), store=f.runtime.workspaceStore;
  store.appendMessage({roomId,text:'不发送旧消息',audience:['local-owner:owner','local:steward'],visibilityScope:'room_public'},owner);
  const draft='[skill:tech-charts] '+input.draft;
  const result=await f.optimize({draft});
  assert.deepEqual(result,{text:'[skill:tech-charts] 请核对本月结算表。'});
  assert.equal(f.calls.length,1);
  const [body]=f.calls;
  assert.equal(body.model,fast);
  assert.equal(body.stream,true);
  assert.equal(body.reasoning_effort,'none');
  assert.equal(body.tools,undefined);
  assert.deepEqual(body.messages.map(m=>m.role),['system','user']);
  const rules=body.messages[0].content;
  assert.ok(rules.match(/\p{Script=Han}/gu).length>=600 && rules.length<=700);
  assert.match(rules,/\[skill:slug\].*术语.*一手材料.*独立核验.*验收条件.*审批.*待填/s);
  assert.deepEqual(JSON.parse(body.messages[1].content),{draft,role:'财务主管',attachmentNames:input.attachmentNames});
  assert.doesNotMatch(JSON.stringify(body),/不发送旧消息|岗位说明不应发送|fixture-only-credential|read_skill|crewlink_update/);
  assert.deepEqual(f.events,['请核对','本月结算表。'].map(delta=>({type:'prompt_delta',requestId:'r1',roomId,delta})));
  assert.equal(store.listMessages(roomId).length,1);
  assert.deepEqual((await f.invoke('runtime:bootstrap')).activeRuns,[]);
  const [row]=f.runtime.usageLedger.listAttempts();
  assert.deepEqual([row.purpose,row.employeeId,row.model,row.inputTokens,row.outputTokens,row.outcome],
    ['prompt_optimize','steward',fast,83,17,'succeeded']);
  const records=await f.invoke('operations:query');
  assert.deepEqual(records.filter(r=>r.action==='prompt_optimize').map(r=>r.status),['succeeded']);
  assert.doesNotMatch(JSON.stringify([records,row]),/帮我看看|本月结算|财务主管|fixture-only-credential/);
});

test('U-163 · 本人内部群按指定成员选副手，禁用后走快速通道，外部会话、冒名、越权和非法附件拒绝出站',async t=>{
  const f=fixture(t),store=f.runtime.workspaceStore;
  const project=store.createProject({name:'内部项目',includeSteward:true},owner);
  const group={roomId:project.id,employeeId:'steward'};
  store.setHelperModel({employeeId:'steward',model:f.model(helper)},owner);
  await f.optimize(group);
  assert.equal(f.calls[0].model,helper);
  assert.deepEqual(f.calls[0].thinking,{type:'disabled'});
  assert.equal(f.runtime.usageLedger.listAttempts()[0].projectId,project.id);
  await f.invoke('operations:configure',{helpersEnabled:false});
  await f.optimize(group);
  assert.equal(f.calls[1].model,fast);
  await f.optimize({roomId:project.id});
  assert.equal(JSON.parse(f.calls[2].messages[1].content).role,'项目群');
  assert.equal(f.runtime.usageLedger.listAttempts()[2].employeeId,null);
  for (const patch of [{draft:'  '},{attachmentNames:['/private/工资.xlsx']},{attachmentNames:['C:\\工作\\工资.xlsx']},
    {actor:owner},{attachmentNames:[{name:'x'}]},{apiKey:'forbidden'}])
    await assert.rejects(f.optimize(patch),{code:'ipc/invalid-payload'});
  const outsider=store.createEmployee({name:'其他员工'},owner);
  for (const patch of [{employeeId:outsider.id},{...group,employeeId:outsider.id},{roomId:'private:local-owner:other:steward'},{roomId:'peer-dm'}])
    await assert.rejects(f.optimize(patch),{code:'auth/room-access-denied'});
  const remote={kind:'im-user',callerId:'other'};
  await assert.rejects(f.runtime.engine.optimizePrompt(input,remote),{code:'auth/local-owner-required'});
  assert.throws(()=>f.runtime.engine.cancelPrompt(input,remote),{code:'auth/local-owner-required'});
  await store.setMember(project.id,'human:'+'a'.repeat(64),'member',owner);
  await assert.rejects(f.optimize(group),{code:'auth/room-access-denied'});
  assert.equal(f.calls.length,3);
});

test('U-163 · 流式首片可见即停止，不串请求，失效权限不再输出，无重试、无工具执行、无上游错误或密钥外泄',async t=>{
  const f=fixture(t),store=f.runtime.workspaceStore;
  let stream;
  const pending=()=>new Response(new ReadableStream({start(controller){stream=controller;}}),{headers});
  const push=text=>stream.enqueue(new TextEncoder().encode(chunk({content:text})));
  f.replies.push(pending());
  const first=Promise.withResolvers();
  const unsubscribe=f.subscribe(first.resolve);
  const task=f.optimize();
  push('首片');
  assert.equal((await first.promise).delta,'首片');
  unsubscribe();
  await assert.rejects(f.optimize(),{code:'ipc/invalid-payload'});
  assert.deepEqual(await f.invoke('prompt:cancel',{requestId:'other'}),{cancelled:false});
  assert.deepEqual(await f.invoke('prompt:cancel',{requestId:'r1'}),{cancelled:true});
  await assert.rejects(task,{code:'run/cancelled'});
  assert.equal(stream.desiredSize,0);
  const project=store.createProject({name:'权限变更',includeSteward:true},owner);
  f.replies.push(pending());
  const group=f.optimize({roomId:project.id,employeeId:'steward'});
  await new Promise(resolve=>setImmediate(resolve));
  await store.setMember(project.id,'human:'+'a'.repeat(64),'member',owner);
  push('撤权后内容');
  await assert.rejects(group,{code:'auth/room-access-denied'});
  f.replies.push(Response.json({error:{message:'上游私有报错'}},{status:503}),callTool(update,{rules:'未授权'}),reply('[skill:added] 新增技能'));
  for (let i=0;i<3;i++) await assert.rejects(f.optimize(),{code:'provider/request-failed',message:'provider/request-failed'});
  assert.equal((await f.invoke('operations:device')).optimizerPrompt,'');
  f.replies.push(reply('fixture-only-','credential','结果'));
  assert.equal((await f.optimize()).text,'[密钥已隐藏]结果');
  assert.doesNotMatch(JSON.stringify(f.events),/fixture-only-|credential|撤权后内容|上游私有报错/);
  assert.equal(f.calls.length,6);
  assert.deepEqual(f.runtime.usageLedger.listAttempts().map(row=>row.outcome),['cancelled','failed','failed','failed','failed','succeeded']);
  const rows=(await f.invoke('operations:query')).filter(row=>row.action==='prompt_optimize' && row.kind==='model');
  assert.deepEqual(rows.reverse().map(r=>r.status),['cancelled','failed','failed','failed','failed','succeeded']);
});

test('U-163 · 设置与管家双向读写、重开、恢复，真实管家工具回合和下一次改写生效，审计只记动作',async t=>{
  const f=fixture(t), rules='先写范围。\n'+'核实各项金额。'.repeat(600)+'列出核验依据。';
  const device=()=>f.invoke('operations:device');
  const builtin=(await device()).defaultRules.optimizerPrompt;
  await f.invoke('operations:configure',{promptModel:f.model(editor),optimizerPrompt:rules});
  await f.restart();
  assert.deepEqual(f.execute(status).promptOptimizer,{model:f.model(editor),rules,usingDefaultRules:false});
  await f.optimize();
  assert.equal(f.calls[0].messages[0].content,rules);
  assert.equal(f.calls[0].model,editor);
  f.runtime.workspaceStore.updateEmployee('steward',{sandbox:'danger_full_access'},owner);
  f.replies.push(callTool(status,{}),callTool(update,{model:f.model(helper),rules:'逐项写清验收方式。'}),reply('已修改。'));
  const run=f.runtime.engine.startRun({text:'调整提示词优化规则和模型'},owner);
  assert.equal((await run.completion).status,'committed');
  assert.ok(f.calls[1].tools.some(tool=>tool.function.name===update));
  const results=f.calls[3].messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
  assert.equal(results[0].promptOptimizer.rules,rules);
  assert.equal(results[1].promptOptimizer.rules,'逐项写清验收方式。');
  assert.doesNotMatch(JSON.stringify(results),/fixture-only-credential|baseUrl|apiKey|secretName/);
  await f.restart();
  assert.deepEqual((await device()).promptModel,f.model(helper));
  assert.equal((await device()).optimizerPrompt,'逐项写清验收方式。');
  await f.optimize();
  assert.equal(f.calls.at(-1).model,helper);
  assert.equal(f.calls.at(-1).messages[0].content,'逐项写清验收方式。');
  assert.deepEqual(f.execute(update,{autoModel:true,rules:''}).promptOptimizer,{model:null,rules:builtin,usingDefaultRules:true});
  await f.restart();
  await f.optimize();
  assert.equal(f.calls.at(-1).model,fast);
  assert.equal(f.calls.at(-1).messages[0].content,builtin);
  const audit=await f.invoke('operations:query');
  assert.ok(audit.some(row=>row.action===update && row.status==='succeeded'));
  assert.doesNotMatch(JSON.stringify(audit),/逐项写清验收方式|先写范围|fixture-only-credential/);
});

test('U-163 · 管家审批、并发修改与只读边界，不可用模型不改投，设置可单独恢复规则和模型',async t=>{
  const f=fixture(t),store=f.runtime.workspaceStore;
  const model=f.model(editor),rules='使用短句。';
  for(const context of [{employeeId:'other'},{projectId:'group'},{external:true}])
    assert.throws(()=>f.execute(update,{rules},context),{code:'auth/setup-denied'});
  for(const args of [{},{model,autoModel:true},{model:{...model,apiKey:'forbidden'}},{rules:'  '}])
    assert.throws(()=>f.execute(update,args),{code:'setup/invalid-arguments'});
  assert.equal((await f.execute(update,{rules},{confirmSetup:()=>({selectedIds:['decline']})})).status,'declined');
  await assert.rejects(f.execute(update,{rules,model},{confirmSetup:async prompt=>{
    assert.ok(prompt.question.includes(rules) && prompt.question.includes(editor));
    await f.invoke('operations:configure',{optimizerPrompt:'保留本次新规则'});
    return {selectedIds:['confirm']};
  }}),{code:'setup/plan-changed'});
  await f.execute(update,{model},{confirmSetup:()=>({selectedIds:['confirm']})});
  store.updateEmployee('steward',{sandbox:'read_only'},owner);
  assert.throws(()=>f.execute(update,{rules}),{code:'auth/setup-denied'});
  assert.equal(f.execute(status).promptOptimizer.rules,'保留本次新规则');
  await f.invoke('operations:configure',{optimizerPrompt:''});
  assert.deepEqual(f.execute(status).promptOptimizer.model,model);
  store.saveProviderAccount({...store.getProviderAccount(model.providerAccountId),enabled:false},owner);
  await assert.rejects(f.optimize(),{code:'provider/default-model-required'});
  await assert.rejects(f.invoke('operations:configure',{promptModel:model}),{code:'provider/default-model-required'});
  await assert.rejects(f.invoke('operations:configure',{promptModel:{...model,apiKey:'forbidden'}}),{code:'ipc/invalid-payload'});
  await f.invoke('operations:configure',{promptModel:null});
  assert.equal(f.execute(status).promptOptimizer.model,null);
  assert.equal(f.calls.length,0);
});

test('U-163 · 设置组件查找、展开和编辑规则，选模型、保存和恢复经桌面 IPC 由管家回读',async t=>{
  const f=fixture(t),accounts=f.runtime.workspaceStore.listProviderAccounts();
  const bundle=await build({entryPoints:['apps/desktop/OperationsPanel.jsx'],bundle:true,format:'cjs',
    jsx:'automatic',platform:'node',packages:'external',write:false});
  const require=createRequire(import.meta.url),module={exports:{}},hooks=[];
  let index,config=await f.invoke('operations:device');
  const react={...require('react'),useState(initial){
    if (index===undefined) return require('react').useState(initial);
    const i=index++;
    if (!(i in hooks)) hooks[i]=initial;
    return [hooks[i],value=>{ hooks[i]=value; }];
  }};
  runInNewContext(bundle.outputFiles[0].text,{module,exports:module.exports,require:id=>id==='react'?react:require(id)});
  const save=async patch=>{
    await f.invoke('operations:configure',structuredClone(patch));
    config=await f.invoke('operations:device');
    return true;
  };
  const draw=()=>module.exports.PromptOptimizerSettings({config,accounts,save});
  const flatten=node=>!node?.props ? [] : [node,...[node.props.children].flat(Infinity).flatMap(flatten)];
  const model=()=>flatten(draw()).find(node=>node.props.label==='提示词优化模型');
  function control(name) {
    index=0;
    const rules=flatten(draw()).find(node=>node.props.title==='改写规则');
    const tree=rules.type(rules.props);
    index=undefined;
    return flatten(tree).find(node=>node.type===name || node.props.children===name).props;
  }
  for (const keyword of ['改写规则','提示词优化模型','优化提示词','润色提问']) {
    assert.equal(searchSettings(keyword)[0].label,'运行与操作记录');
    assert.equal(settingTarget(keyword),draw().props['data-setting-id']);
  }
  assert.match(renderToStaticMarkup(model()),/自动选择副手或快速模型/);
  control('查看/编辑规则').onClick();
  assert.equal(control('textarea').value,config.defaultRules.optimizerPrompt);
  control('textarea').onChange({target:{value:'核对明细并列出差异。'}});
  await control('保存规则').onClick();
  await model().props.onChange(f.model(editor));
  assert.match(renderToStaticMarkup(model()),/gpt-5-mini/);
  assert.deepEqual(f.execute(status).promptOptimizer,{model:f.model(editor),rules:'核对明细并列出差异。',usingDefaultRules:false});
  await f.optimize();
  assert.equal(f.calls[0].messages[0].content,'核对明细并列出差异。');
  assert.equal(f.calls[0].model,editor);
  await control('恢复默认').onClick();
  await model().props.onChange({providerAccountId:null,modelId:null});
  assert.equal(control('textarea').value,config.defaultRules.optimizerPrompt);
  assert.deepEqual(f.execute(status).promptOptimizer,{model:null,rules:config.defaultRules.optimizerPrompt,usingDefaultRules:true});
});
