import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, existsSync, readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';

test('private chat can read one owner-submitted file without exposing its body in process events or traces', async t => {
  const root = realpathSync(mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'crewlink-cap-engine-')));
  const file = join(root,'待核对.md');
  writeFileSync(file,'仅供归纳的测试正文');
  const owner = {kind:'local-owner',callerId:'owner'};
  const contexts = [], events = [];
  const streamFn = (model,context) => {
    const stream = new AssistantMessageEventStream();
    const first = contexts.push(structuredClone(context)) === 1;
    const content = first ? [{type:'toolCall',name:'read_local_document',id:'read',arguments:{index:1}}] : [{type:'text',text:'已核对。'}];
    const message = {role:'assistant',content,model:model.id,api:model.api,provider:model.provider,timestamp:Date.now(),
      usage:{input:10,output:5,cacheRead:0,cacheWrite:0,totalTokens:15},stopReason:first?'toolUse':'stop'};
    queueMicrotask(()=>{
      stream.push({type:'start',partial:message});
      stream.push({type:'done',reason:message.stopReason,message});
    });
    return stream;
  };
  const runtime=createCrewLinkRuntime({dataDir:join(root,'state'),secretService:new Map(),streamFn});
  t.after(async()=>{await runtime.close();rmSync(root,{recursive:true,force:true});});
  runtime.initialize(owner);
  runtime.engine.subscribe(owner,event=>events.push(event));
  const run=runtime.engine.startRun({text:'请核对 '+file},owner);
  assert.equal((await run.completion).status,'committed');
  assert.match(JSON.stringify(contexts.at(-1).messages),/仅供归纳的测试正文/);
  assert.deepEqual(runtime.approvalGateway.listApprovals(),[]);
  const response=runtime.workspaceStore.listMessages('private:local-owner:owner:steward').at(-1);
  assert.equal(response.text,'已核对。');
  assert.doesNotMatch(JSON.stringify([response.process,response.toolCalls,events]),/仅供归纳的测试正文/);
  assert.deepEqual(response.toolCalls[0].arguments,{});
});

test('DM desktop creation resumes the original run after a single capsule and keeps full paths out of process records',async t=>{
  const root=realpathSync(mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'crewlink-cap-home-')));
  const previous=process.env.HOME;
  process.env.HOME=root;
  const desktop=join(root,'Desktop'),path=join(desktop,'123.txt');
  mkdirSync(desktop);
  const owner={kind:'local-owner',callerId:'owner'};
  const events=[],contexts=[];
  const streamFn=(model,context)=>{
    const stream=new AssistantMessageEventStream();
    const first=contexts.push(structuredClone(context))===1;
    const content=first ? [{type:'toolCall',name:'write_local_file',id:'create',arguments:{path:'桌面/123.txt',mode:'create',content:''}}]
      : [{type:'text',text:'已创建 123.txt。'}];
    const message={role:'assistant',content,model:model.id,api:model.api,provider:model.provider,timestamp:Date.now(),
      usage:{input:10,output:5,cacheRead:0,cacheWrite:0,totalTokens:15},stopReason:first?'toolUse':'stop'};
    queueMicrotask(()=>{stream.push({type:'start',partial:message});stream.push({type:'done',reason:message.stopReason,message});});
    return stream;
  };
  const runtime=createCrewLinkRuntime({dataDir:join(root,'state'),secretService:new Map(),streamFn});
  t.after(async()=>{
    if (previous===undefined) delete process.env.HOME;
    else process.env.HOME=previous;
    await runtime.close();
    rmSync(root,{recursive:true,force:true});
  });
  runtime.initialize(owner);
  runtime.workspaceStore.updateEmployee('steward',{sandbox:'read_only'},owner);
  runtime.engine.subscribe(owner,event=>events.push(event));
  const run=runtime.engine.startRun({text:'在桌面建一个空白的txt文件，命名123'},owner);
  for (let i=0;i<500 && !runtime.approvalGateway.listPendingApprovals().length;i++) {
    if (runtime.runLedger.getRun(run.runId).status!=='running') break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const [card]=runtime.approvalGateway.listPendingApprovals();
  assert.equal(card?.operation,'local_write');
  assert.equal(card.targetLabel,'Desktop/123.txt');
  assert.equal(existsSync(path),false);
  // No document was submitted, so the prompt should not advertise a read tool.
  assert.doesNotMatch(JSON.stringify(contexts[0]),/read_local_document/);
  assert.match(JSON.stringify(contexts[0]),/list_local_directory/);
  assert.match(JSON.stringify(contexts[0]),/write_local_file/);
  await runtime.approvalGateway.decideApproval(card.id,owner,'approve_once');
  assert.equal((await run.completion).status,'committed');
  assert.equal(readFileSync(path,'utf8'),'');
  assert.equal(events.filter(event=>event.type==='approval_required').length,1);
  const reply=runtime.workspaceStore.listMessages(card.roomId).at(-1);
  assert.deepEqual(reply.toolCalls[0].arguments,{});
  assert.equal(reply.runId,run.runId);
  assert.equal(JSON.stringify([reply,events,runtime.audit.query({},owner)]).includes(root),false);
});
