import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {build} from 'esbuild';
import {AssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createCrewLinkRuntime} from '../packages/runtime/index.mjs';
import {createSetupTools} from '../packages/runtime/setup-tools.mjs';
import {handoffSections} from '../packages/runtime/context-compaction.mjs';
import {createDesktopService, DESKTOP_ACTOR as owner} from '../electron/desktop-service.mjs';
import {IpcRouter,registerDesktopRoutes} from '../electron/ipc-router.mjs';
import {reduceRunEvent} from '../apps/desktop/chat-state.js';

const setup = 'crewlink_get_setup_status', update = 'crewlink_update_compaction';
const scope = {actor:owner, roomId:'private:local-owner:owner:steward', employeeId:'steward'};
const trust = {fileUrl:'file:///controlled/renderer/index.html',webContentsId:99};
const frame = {url:trust.fileUrl,parent:null};
const sender = {senderFrame:frame,sender:{id:99,mainFrame:frame}};
const defaults = {enabled:true,lightPercent:80,aiPercent:85,targetMinPercent:30,targetMaxPercent:40,model:null};

function fixture(t,streamFn) {
  const dataDir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'controls-'));
  const secretService = {has:()=>false,get:()=>undefined};
  let runtime, service, router;
  function open() {
    runtime = createCrewLinkRuntime({dataDir,localSkillDirs:[],secretService,streamFn});
    service = createDesktopService({runtime,dataDir,secretService,partnerLoopback:true});
    router = registerDesktopRoutes(new IpcRouter(trust),service);
  }
  const close = async()=>{await service.close(); await runtime.close();};
  open();
  t.after(async()=>{await close();rmSync(dataDir,{recursive:true,force:true});});
  const store = runtime.workspaceStore;
  const account = store.saveProviderAccount({vendor:'magpie',manualModels:['worker','editor'],contextWindow:128000},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'worker',reasoningEffort:'off'},owner);
  const invoke = (channel,payload={})=>router.dispatch('crewlink:'+channel,sender,payload);
  return {invoke,model:{providerAccountId:account.id,modelId:'editor'},get runtime(){return runtime;},
    restart:async()=>{await close();open();},
    read:async()=>(await invoke('operations:device')).compaction,
    save:async compaction=>(await invoke('operations:configure',{compaction})).compaction,
    execute:(name,args={},context={})=>createSetupTools(runtime).execute(name,args,{...scope,...context})};
}

test('U-136 · 界面保存全部压缩设置，重启后管家读回，拒绝越界比例、禁用模型和私带凭据',async t=>{
  const f=fixture(t);
  assert.deepEqual(await f.read(),defaults);
  const values={enabled:false,model:f.model,lightPercent:73,aiPercent:86,targetMinPercent:22,targetMaxPercent:38};
  assert.deepEqual(await f.save(values),values);
  await f.restart();
  assert.deepEqual(f.execute(setup).compaction,values);
  for (const bad of [{lightPercent:80.1},{targetMinPercent:0},{aiPercent:100},{enabled:'yes'},{timeout:5000},
    {model:{...f.model,apiKey:'forbidden'}},{model:{modelId:'editor'}}]) {
    await assert.rejects(f.save(bad),{code:'ipc/invalid-payload'});
  }
  for (const bad of [{lightPercent:86},{targetMinPercent:60},{targetMaxPercent:74},{}])
    await assert.rejects(f.save(bad),{code:'setup/invalid-arguments'});
  const store = f.runtime.workspaceStore;
  store.saveProviderAccount({...store.getProviderAccount(f.model.providerAccountId),enabled:false},owner);
  await assert.rejects(f.save({model:f.model}),{code:'provider/default-model-required'});
  assert.deepEqual(await f.read(),values);
  assert.deepEqual(await f.save({model:null}),{...values,model:null});
});

test('U-136 · 仅授权管家可写压缩设置，拒绝、审批期间配置变化、只读与外部身份都不能写入',async t=>{
  const f=fixture(t), store=f.runtime.workspaceStore;
  const denied={code:'auth/setup-denied'};
  for (const patch of [{employeeId:'other'},{projectId:'group'},{external:true},{readPublicMaterial:true}])
    assert.throws(()=>f.execute(update,{enabled:false},patch),denied);
  assert.throws(()=>f.execute(update,{model:f.model,followEmployee:true}),{code:'setup/invalid-arguments'});
  assert.throws(()=>f.execute(update,{model:{...f.model,baseUrl:'forbidden'}}),{code:'setup/invalid-arguments'});
  assert.throws(()=>f.execute(update,{lightPercent:86}),{code:'setup/invalid-arguments'});
  store.updateEmployee('steward',{sandbox:'read_only'},owner);
  assert.deepEqual(f.execute(setup).compaction,defaults);
  assert.throws(()=>f.execute(update,{enabled:false}),denied);
  store.updateEmployee('steward',{sandbox:'workspace_write'},owner);
  const answer=selected=>({selectedIds:[selected]});
  assert.equal((await f.execute(update,{enabled:false},{confirmSetup:()=>answer('decline')})).status,'declined');
  assert.deepEqual(await f.read(),defaults);
  await assert.rejects(f.execute(update,{model:f.model},{confirmSetup:async prompt=>{
    assert.match(prompt.question,/editor/);
    await f.save({aiPercent:88});
    return answer('confirm');
  }}),{code:'setup/plan-changed'});
  assert.deepEqual(await f.read(),{...defaults,aiPercent:88});
  await f.execute(update,{model:f.model},{confirmSetup:()=>answer('confirm')});
  assert.deepEqual((await f.read()).model,f.model);
  await f.execute(update,{followEmployee:true},{confirmSetup:()=>answer('confirm')});
  assert.equal((await f.read()).model,null);
});

test('U-136 · 管家真实工具回合写入后界面可读，下一任务按新比例走指定压缩模型并自动交回执行模型',async t=>{
  const calls=[],steps=[];
  const summary=handoffSections.map((title,i)=>(i+1)+'. '+title+'：'+(i===4?'已核验价款 328 元':'无')).join('\n');
  const f=fixture(t,(model,request)=>{
    calls.push({model:model.id,request:structuredClone(request)});
    const step=steps.shift();
    const message={role:'assistant',model:model.id,api:model.api,provider:model.provider,timestamp:Date.now(),
      usage:{input:100,output:50,cacheRead:0,cacheWrite:0,totalTokens:150,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
      stopReason:step?'toolUse':'stop',content:[step?{type:'toolCall',name:step.name,id:'call'+calls.length,arguments:step.args}
        :{type:'text',text:model.id==='editor'?summary:'设置已核对'}]};
    const output=new AssistantMessageEventStream();
    queueMicrotask(()=>{output.push({type:'start',partial:message});output.push({type:'done',reason:message.stopReason,message});});
    return output;
  });
  const custom={enabled:true,model:f.model,lightPercent:39,aiPercent:46,targetMinPercent:18,targetMaxPercent:26};
  await f.save({enabled:false});
  f.runtime.workspaceStore.updateEmployee('steward',{sandbox:'danger_full_access'},owner);
  steps.push({name:setup,args:{}},{name:update,args:custom});
  const run=async text=>assert.equal((await f.runtime.engine.startRun({text},owner).completion).status,'committed');
  await run('查看会话压缩设置，再按要求修改比例并更换压缩模型。');
  const result = (i,name) => JSON.parse(calls[i].request.messages.find(m=>m.role==='toolResult'&&m.toolName===name).content[0].text);
  assert.equal(result(1,setup).compaction.enabled,false);
  assert.deepEqual(result(2,update).compaction,custom);
  assert.doesNotMatch(JSON.stringify(result(2,update)),/apiKey|baseUrl|secretName|reviewerPrompt/);
  await f.restart();
  assert.deepEqual(await f.read(),custom);
  for(let i=0;i<18;i++) f.runtime.workspaceStore.appendMessage({roomId:scope.roomId,text:'核对记录'+i+'合'.repeat(1720),
    audience:['local-owner:owner','local:steward'],visibilityScope:'room_public'},owner);
  await run('给我整理本周结算单。');
  const editorial=calls.find(call=>call.model==='editor');
  assert.ok(editorial && !editorial.request.tools?.length);
  assert.match(JSON.stringify(editorial.request.messages),/核对记录0/);
  assert.equal(calls.at(-1).model,'worker');
  assert.match(JSON.stringify(calls.at(-1).request.messages),/已核验价款 328 元.*给我整理本周结算单/s);
});

test('U-136 · 设置组件展示当前账户、比例及跟随状态，多员工实时浮卡只替换正在整理者的进度',async()=>{
  const result=await build({stdin:{contents:`
    import React from 'react';
    import {renderToStaticMarkup} from 'react-dom/server';
    import LiveActivity from './apps/desktop/components/LiveActivityPopover.jsx';
    import {CompactionSettings} from './apps/desktop/OperationsPanel.jsx';
    export const settings=(config,accounts)=>renderToStaticMarkup(<CompactionSettings config={config} accounts={accounts}/>);
    export const activity=runs=>renderToStaticMarkup(<LiveActivity runs={runs} group employees={[{id:'a',name:'甲'},{id:'b',name:'乙'}]}/>);
  `,loader:'jsx',resolveDir:process.cwd()},bundle:true,format:'cjs',write:false,platform:'node',packages:'external',jsx:'automatic'});
  const module={exports:{}};
  runInNewContext(result.outputFiles[0].text,{module,exports:module.exports,require:createRequire(import.meta.url)});
  const {settings,activity}=module.exports;
  assert.match(settings(defaults,[]),/跟随员工执行模型/);
  const changed=settings({...defaults,model:{providerAccountId:'demo',modelId:'editor'},targetMinPercent:26},
    [{id:'demo',enabled:true,manualModels:['editor']}]);
  assert.match(changed,/压缩模型[^]*editor/);
  assert.match(changed,/目标占用下限" value="26"/);
  let runs={};
  for(const id of ['a','b']){
    runs=reduceRunEvent(runs,{type:'activity',runId:id,employeeId:id,phase:'thinking'});
    runs=reduceRunEvent(runs,{type:'text_delta',runId:id,delta:id==='a'?'待核实旧进度':'乙的进度'});
  }
  const phase=phase=>{runs=reduceRunEvent(runs,{type:'activity',runId:'a',employeeId:'a',phase});return activity(Object.values(runs));};
  const during=phase('compacting');
  assert.match(during,/甲[\s\S]*正在整理上下文…/);
  assert.match(during,/乙的进度/);
  assert.doesNotMatch(during,/待核实旧进度/);
  const after=phase('thinking');
  assert.match(after,/待核实旧进度/);
  assert.doesNotMatch(after,/正在整理上下文…/);
});

test('U-169 C03 · 轻量模式由同一运行配置驱动，管家与设置双向回读并跨重启保留',async t=>{
  const f=fixture(t), name='crewlink_update_light_mode';
  const configure = lightMode => f.execute(name,{lightMode},{confirmSetup:()=>({selectedIds:['confirm']})});
  assert.equal(f.execute(setup).lightMode,false);
  assert.deepEqual(await configure(true),{lightMode:true});
  await f.restart();
  assert.equal((await f.invoke('operations:device')).lightMode,true);
  assert.equal(f.execute(setup).lightMode,true);
  await f.invoke('operations:configure',{lightMode:false});
  assert.equal(f.execute(setup).lightMode,false);
  assert.throws(()=>f.execute(name,{lightMode:'true'}),{code:'setup/invalid-arguments'});
  assert.throws(()=>f.execute(name,{lightMode:true},{external:true}),{code:'auth/setup-denied'});
  f.runtime.workspaceStore.updateEmployee('steward',{sandbox:'read_only'},owner);
  assert.throws(()=>configure(true),{code:'auth/setup-denied'});
  assert.equal(f.runtime.audit.config.lightMode,false);
});
