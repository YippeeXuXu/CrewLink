import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime, sha256 } from '../packages/runtime/index.mjs';
import { createDesktopService, DESKTOP_ACTOR as actor } from '../electron/desktop-service.mjs';
import { validateSchema, DESKTOP_SCHEMAS } from '../electron/ipc-router.mjs';

for (const replaced of [true,false]) test('U-142 edited project file reaches chat, search and history '+(replaced?'after same-size replacement':'as the current original'),async t=>{
  const dataDir=realpathSync(mkdtempSync(join(process.env.CREWLINK_DATA_DIR ?? tmpdir(),'edit-file-')));
  const steps=[],opened=[],secretService=new Map();
  const runtime=createCrewLinkRuntime({dataDir,secretService,localSkillDirs:[],streamFn(model,context) {
    const stream=new AssistantMessageEventStream(),step=steps.shift();
    const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
      usage:{input:5,output:4,cacheRead:0,cacheWrite:0,totalTokens:9,cost:{total:0}},
      stopReason:step?'toolUse':'stop',content:step?[{type:'toolCall',id:'edit-'+context.messages.length,...step}]:[{type:'text',text:'已处理。'}]};
    queueMicrotask(()=>stream.push({type:'done',reason:message.stopReason,message}));
    return stream;
  }});
  const service=createDesktopService({runtime,secretService,dataDir,openPath(path){opened.push({path,text:readFileSync(path,'utf8')});return '';}});
  t.after(async()=>{await service.close();await runtime.close();rmSync(dataDir,{recursive:true,force:true});});
  const invoke=(name,payload)=>service.handlers[name](validateSchema(payload,DESKTOP_SCHEMAS[name]));
  const store=runtime.workspaceStore,account=store.saveProviderAccount({vendor:'magpie',manualModels:['writer']},actor);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'writer',reasoningEffort:'off'},actor);
  store.updateEmployee('steward',{sandbox:'danger_full_access'},actor);
  const {id:projectId,localDir}=store.createProject({name:'编辑',includeSteward:true},actor);
  const file='通知.md',relPath='deliverables/'+file,original=join(localDir,relPath);
  const perform=async(name,args)=>{
    steps.push({name,arguments:args});
    const run=runtime.engine.startRun({employeeId:'steward',projectId,text:'请处理通知'},actor);
    assert.equal((await run.completion).status,'committed');
    const response=store.listMessages(projectId).at(-1);
    assert.equal(response.process[0].toolName,name);
    return response;
  };
  const first=await perform('create_deliverable',{relPath:file,text:'原稿'});
  const edit={relPath,oldText:'原稿',newText:'修改后',expectedSha256:sha256('原稿')};
  const next=await perform('edit_project_file',edit);
  assert.equal(next.process[0].outcome,'succeeded');
  assert.equal(readFileSync(original,'utf8'),'修改后');
  if(replaced) writeFileSync(original,'另一本');
  const base={roomId:projectId,kind:'project-file',relPath};
  const [history]=await invoke('project:listFiles',{projectId,historyOnly:true});
  const page=await invoke('chat:search',{roomId:projectId,query:file,filter:'file',paged:true});
  const hit=page.results.find(item=>item.messageId===next.messageId);
  assert.equal(hit.attachments[0].versionNumber,2);
  for(const target of [{messageId:next.messageId},{messageId:hit.messageId,versionId:hit.attachments[0].versionId},{versionId:history.versionId}]) {
    await invoke('deliverables:openWith',{...base,...target});
    assert.equal(opened.at(-1).text,'修改后',JSON.stringify(target));
    assert.equal(opened.at(-1).path===original,!replaced);
  }
  assert.equal(history.versionNumber,2);
  assert.equal(history.size,Buffer.byteLength('修改后'));
  await invoke('deliverables:openWith',{...base,messageId:first.messageId});
  assert.equal(opened.at(-1).text,'原稿');
  const db=new DatabaseSync(join(dataDir,'delivery.sqlite'),{readOnly:true});
  try {
    for (const args of [edit,{relPath,oldText:'不存在',newText:'无效'}]) {
      assert.notEqual((await perform('edit_project_file',args)).process[0].outcome,'succeeded');
      assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_versions').get().n,2);
    }
  } finally {db.close();}
});
