import test from 'node:test';
import { createSetupTools } from '../packages/runtime/setup-tools.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { KNOWLEDGE_SCHEMAS } from '../electron/knowledge-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';

const actor={kind:'local-owner',callerId:'owner'};
async function fixture(t) {
  const dataDir=mkdtempSync(join(tmpdir(),'crewlink-embeddings-'));
  const seen=[], queries=[];
  let behavior='ok', pause;
  const server=createServer(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    const {input}=JSON.parse(body);
    queries.push({input,path:req.url});
    if (behavior==='hold') { pause(); return; }
    if (behavior==='redirect') { res.writeHead(302,{location:'/other'});res.end();return; }
    const data=input.map((text,index)=>({index,embedding:/招聘|vacancy/.test(text)?[1,0]:[0,1]}));
    res.end(JSON.stringify({data:behavior==='invalid'?[]:data.reverse()}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const runtime=createCrewLinkRuntime({dataDir,embeddingDir:null,secretService:{get:()=>'test'},
    streamFn(model,context) {
      seen.push(JSON.stringify(context.messages));
      const stream=new AssistantMessageEventStream();
      const message={role:'assistant',content:[{type:'text',text:'收到'}],timestamp:Date.now(),
        api:model.api,provider:model.provider,model:model.id,stopReason:'stop',
        usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
      queueMicrotask(()=>stream.push({type:'done',reason:'stop',message}));
      return stream;
    }});
  t.after(async()=>{
    await runtime.close();
    server.closeAllConnections();server.close();
    rmSync(dataDir,{recursive:true,force:true});
  });
  runtime.initialize(actor);
  const {workspaceStore,knowledge,engine}=runtime;
  for(const id of ['a','b']) workspaceStore.createProject({id,name:id,includeSteward:true},actor);
  knowledge.save({scope:'project',projectId:'a',title:'招聘',text:'人事部暂定增补六人'},actor);
  knowledge.save({scope:'project',projectId:'b',title:'招聘',text:'二组保密计划'},actor);
  knowledge.save({scope:'company',title:'会议室',text:'物业报修资料'},actor);
  const settings={model:'local-embedding',port:server.address().port,enabled:true};
  const run=()=>engine.startRun({projectId:'a',text:'vacancy'},actor);
  return {runtime,queries,seen,settings,run,configure:()=>knowledge.semantic.configure(settings,actor),
    behavior(value){behavior=value;}, hold(){behavior='hold';return new Promise(resolve=>{pause=resolve;});}};
}

test('optional local semantic recall augments only the current internal room and honors disable, external and light mode',async t=>{
  const f=await fixture(t);
  assert.equal((await f.run().completion).status,'committed');
  assert.doesNotMatch(f.seen[0],/暂定增补/);
  assert.equal(f.queries.length,0);
  await f.configure();
  assert.equal((await f.run().completion).status,'committed');
  assert.match(f.seen[1],/暂定增补六人/);
  assert.doesNotMatch(f.seen[1],/物业报修资料|二组保密计划/);
  assert.equal(f.queries.length,2);
  assert.equal(f.queries[1].path,'/v1/embeddings');
  assert.doesNotMatch(JSON.stringify(f.queries),/二组保密计划/);
  assert.doesNotMatch(JSON.stringify(f.runtime.workspaceStore.listMessages('a')),/暂定增补/);
  const setup=createSetupTools(f.runtime);
  await setup.execute('crewlink_update_light_mode',{lightMode:true},{
    actor,employeeId:'steward',roomId:'private:local-owner:owner:steward',confirmSetup:()=>({selectedIds:['confirm']}),
  });
  await f.run().completion;
  f.runtime.audit.configure({lightMode:false},actor);
  const guest='human:'+'1'.repeat(64);
  await f.runtime.workspaceStore.setMember('a',guest,'member',actor);
  await f.run().completion;
  assert.equal(f.queries.length,2);
  assert.doesNotMatch(f.seen.slice(2).join(''),/暂定增补/);
  assert.deepEqual(await f.runtime.knowledge.semantic.configure({enabled:false},actor),{enabled:false});
});

test('invalid and redirected embeddings degrade to words without following redirects, and cancellation skips the chat model',async t=>{
  const f=await fixture(t);
  const schema=KNOWLEDGE_SCHEMAS['knowledge:configureSemantic'];
  assert.throws(()=>validateSchema({...f.settings,url:'https://example.org'},schema));
  assert.throws(()=>validateSchema({...f.settings,port:0},schema));
  f.behavior('invalid');
  await assert.rejects(f.configure(),/knowledge\/model-unavailable/);
  assert.equal(f.runtime.knowledge.semantic.read(actor).enabled,false);
  f.behavior('ok');await f.configure();
  f.behavior('redirect');
  assert.equal((await f.run().completion).status,'committed');
  assert.equal(f.queries.length,3);
  assert.equal(f.runtime.knowledge.semantic.read(actor).status,'fallback');
  assert.doesNotMatch(f.seen[0],/暂定增补/);
  const started=f.hold(),run=f.run();
  await started;
  await f.runtime.engine.cancelRun(run.runId,actor);
  assert.equal((await run.completion).status,'cancelled');
  assert.equal(f.seen.length,1);
});
