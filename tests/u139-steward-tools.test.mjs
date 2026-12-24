import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime, sha256 } from '../packages/runtime/index.mjs';
import { createSetupTools } from '../packages/runtime/setup-tools.mjs';

test('U-139 steward compares visible request tools and attempts without reading messages or tool arguments',async t=>{
  const dataDir=mkdtempSync(join(process.env.CREWLINK_DATA_DIR ?? tmpdir(),'steward-tools-'));
  const actor={kind:'local-owner',callerId:'owner'}, employeeId='operator';
  const requests=[];
  const runtime=createCrewLinkRuntime({dataDir,localSkillDirs:[],secretService:{get:()=>undefined,has:()=>false},streamFn(model,context) {
    requests.push((context.messages.find(row=>row.role==='system')?.toolsAdded ?? context.tools ?? []).map(tool=>tool.name));
    const stream=new AssistantMessageEventStream();
    const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
      usage:{input:5,output:4,cacheRead:0,cacheWrite:0,totalTokens:9,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',
      content:[{type:'text',text:'私密处理结果'}]};
    queueMicrotask(()=>stream.push({type:'done',reason:'stop',message}));
    return stream;
  }});
  runtime.initialize(actor);
  t.after(async()=>{await runtime.close();rmSync(dataDir,{recursive:true,force:true});});
  const {workspaceStore:store,skillRegistry}=runtime;
  const account=store.saveProviderAccount({vendor:'magpie',manualModels:['fast-mini']},actor);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'fast-mini',reasoningEffort:'off'},actor);
  store.createEmployee({id:employeeId,name:'小许'},actor);
  const {id:projectId}=store.createProject({name:'项目',sandboxLimit:'read_only'},actor);
  await store.setMember(projectId,'local:'+employeeId,'executor',actor);
  const tools=createSetupTools({workspaceStore:store,skillRegistry});
  const read=(args={},extra={})=>tools.execute('crewlink_get_employee_detail',{employeeId,...args},
    {actor,employeeId:'steward',roomId:'private:local-owner:owner:steward',...extra}).toolHistory;
  assert.deepEqual(read({projectId}).recent,[]);
  const run=runtime.engine.startRun({projectId,employeeId,text:'仅回答私密问题'},actor);
  const completed=await run.completion; assert.equal(completed.status,'committed',JSON.stringify([requests.length,completed.reason,runtime.usageLedger.listAttempts().length]));
  const record=(assignment,toolNames,audience=['local-owner:owner'])=>store.appendMessage({
    roomId:projectId,role:'assistant',text:'财务私密正文',visibilityScope:'room_public',audience,
    contextTrace:{assignment,toolNames,private:'内部上下文'},
    process:[{toolName:'run_shell',outcome:'denied',arguments:{command:'内部系统路径'},result:{content:'命令回显'}}]},
    {kind:'local-employee',callerId:'runtime',employeeId});
  record('review',['read_local_file','run_shell']);
  record('review',['forbidden'],['local:operator']);
  const report=read({projectId});
  assert.equal(report.effectivePolicy.sandbox,'read_only');
  assert.deepEqual(report.recent.map(row=>row.assignment),['review','direct']);
  assert.deepEqual(report.recent[1].toolNames,requests[0]);
  assert.deepEqual(report.recent[0].attempts,[{name:'run_shell',outcome:'denied'}]);
  assert.doesNotMatch(JSON.stringify(report),/私密|内部|命令回显|forbidden/);
  assert.deepEqual(read().recent,[]);
  assert.throws(()=>read({projectId},{external:true}),{code:'auth/setup-denied'});
  await store.setMember(projectId,'local:'+employeeId,null,actor);
  assert.throws(()=>read({projectId}),{code:'auth/setup-denied'});
});

test('U-169 · 冷启动后两级内部送审可写报告和工作日记、执行本机命令，项目上限及外部三档仍有效',async t=>{
  const dataDir=mkdtempSync(join(process.env.CREWLINK_DATA_DIR ?? tmpdir(),'delegated-files-'));
  const actor={kind:'local-owner',callerId:'owner'};
  const steps=[],requests=[];
  const start=()=>{
    const runtime=createCrewLinkRuntime({dataDir,localSkillDirs:[],secretService:{get:()=>undefined,has:()=>false},
      streamFn(model,context) {
        const step=steps.shift();
        requests.push(structuredClone(context));
        const stream=new AssistantMessageEventStream();
        const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
          usage:{input:5,output:4,cacheRead:0,cacheWrite:0,totalTokens:9,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
          stopReason:step?.name?'toolUse':'stop',
          content:step?.name?[{type:'toolCall',id:'call-'+requests.length,...step}]:[{type:'text',text:step?.text ?? '已核对'}]};
        queueMicrotask(()=>stream.push({type:'done',reason:message.stopReason,message}));
        return stream;
      }});
    runtime.initialize(actor);
    return runtime;
  };
  let runtime=start();
  t.after(async()=>{await runtime.close();rmSync(dataDir,{recursive:true,force:true});});
  const initial=runtime.workspaceStore;
  const account=initial.saveProviderAccount({vendor:'magpie',manualModels:['fast-mini']},actor);
  initial.setDefaultModelConfig({providerAccountId:account.id,modelId:'fast-mini',reasoningEffort:'off'},actor);
  const {id:projectId}=initial.createProject({name:'移交'},actor);
  for (const id of ['lead','author','checker']) {
    initial.createEmployee({id,name:id,sandbox:'danger_full_access',approval:'never'},actor);
    await initial.setMember(projectId,'local:'+id,'executor',actor);
  }
  const {relPath}=await runtime.fileGateway.createDeliverable({actor,projectId,relPath:'报告.txt',data:'汇总结果 7986',sha256:sha256('汇总结果 7986'),uploadId:'fixture'});
  await runtime.close();
  runtime=start();
  const {workspaceStore:store,skillRegistry}=runtime;
  const tools=createSetupTools({workspaceStore:store,skillRegistry});
  const receipts=()=>tools.execute('crewlink_get_employee_detail',{employeeId:'checker',projectId},
    {actor,employeeId:'steward',roomId:'private:local-owner:owner:steward'}).toolHistory.recent;
  const read={name:'read_local_file',arguments:{path:relPath}};
  const count={name:'run_shell',arguments:{task:'line_count',relPath}};
  const delegate=(employeeId,kind='execute')=>({name:'delegate_work',arguments:{employeeId,kind,task:'检查行数和内容',materials:relPath}});
  async function execute(employeeId,...calls) {
    steps.push(...calls,read,count,{text:'已检查行数和内容'});
    const offset=requests.length;
    const chain=runtime.engine.startRun({employeeId,projectId,text:'核对报告的行数和内容'},actor);
    const {members}=await chain.chainCompletion;
    assert.ok(members.every(row=>row.status==='succeeded'),JSON.stringify(members));
    assert.equal(steps.length,0);
    const results=requests.slice(offset).flatMap(req=>req.messages.filter(row=>row.role==='toolResult'));
    assert.match(JSON.stringify(results),/汇总结果 7986/);
    assert.match(JSON.stringify(results),/lines.*1/);
  }
  await execute('checker');
  const root=store.getProject(projectId).localDir;
  const hostFile=join(dataDir,'host-receipt.txt');
  const hostCommand=path=>({name:'run_shell',arguments:{command:process.execPath,
    args:['-e',`require('node:fs').writeFileSync(process.argv[1],'host')`,path]}});
  await execute('lead',delegate('author'),delegate('checker','review'),
    {name:'write_project_file',arguments:{relPath:'审查报告.md',text:'已核验'}},
    {name:'write_local_file',arguments:{path:'工作日记.md',content:'复核完毕'}},hostCommand(hostFile));
  assert.equal(readFileSync(join(root,'审查报告.md'),'utf8'),'已核验');
  assert.equal(readFileSync(join(root,'工作日记.md'),'utf8'),'复核完毕');
  assert.equal(readFileSync(join(root,relPath),'utf8'),'汇总结果 7986');
  assert.equal(readFileSync(hostFile,'utf8'),'host');
  const direct=receipts().find(entry=>entry.assignment==='direct');
  const review=receipts().find(entry=>entry.assignment==='review');
  for (const entry of [direct,review]) {
    assert.ok(entry.toolNames.includes('read_local_file') && entry.toolNames.includes('run_shell'));
    assert.ok(entry.toolNames.includes('write_local_file') && entry.toolNames.includes('write_project_file'));
    assert.deepEqual(entry.attempts.map(row=>row.outcome),Array(entry===review?5:2).fill('succeeded'));
  }
  await store.updateProject(projectId,{sandboxLimit:'workspace_write'},actor);
  const blocked=join(dataDir,'blocked.txt');
  await execute('lead',delegate('checker','review'),hostCommand(blocked),
    {name:'write_project_file',arguments:{relPath:'二审报告.md',text:'已复审'}});
  assert.equal(readFileSync(join(root,'二审报告.md'),'utf8'),'已复审');
  assert.equal(existsSync(blocked),false);
  assert.notEqual(receipts().find(entry=>entry.assignment==='review').attempts[0].outcome,'succeeded');
  await store.updateProject(projectId,{sandboxLimit:'read_only'},actor);
  const approvals=[];
  t.after(runtime.engine.subscribe(actor,event=>{
    if (event.type!=='approval_required') return;
    approvals.push(event.approval.operation);
    void runtime.approvalGateway.decideApproval(event.approval.id,actor,'deny');
  }));
  await execute('lead',delegate('checker','review'),{name:'write_project_file',arguments:{relPath:'三审报告.md',text:'不应写入'}});
  assert.deepEqual(approvals,['file_delivery']);
  assert.equal(existsSync(join(root,'三审报告.md')),false);
  await execute('lead',delegate('checker'));
  const delegated=receipts().find(entry=>entry.assignment==='delegated');
  assert.ok(delegated.toolNames.includes('web_fetch'));
  assert.equal(store.effectiveEmployeePolicy('checker',projectId).sandbox,'read_only');
  assert.deepEqual(delegated.attempts.map(row=>row.outcome),['succeeded','succeeded']);

  await store.updateProject(projectId,{sandboxLimit:'inherit'},actor);
  const peer={kind:'peer-human',nodeId:'a'.repeat(64),callerId:'partner'};
  const principal='human:'+peer.nodeId;
  await store.setMember(projectId,principal,'member',actor);
  const send=()=>runtime.engine.startRun({employeeId:'lead',projectId,text:'请复核'},peer);
  for (const accessLevel of ['read_only','participate']) {
    await store.setProjectGrant(projectId,principal,{accessLevel},actor);
    assert.throws(send,{code:'auth/employee-invocation-denied'});
  }
  await store.setProjectGrant(projectId,principal,{accessLevel:'coordinate'},actor);
  steps.push(delegate('checker','review'),{text:'审查完毕'},{text:'收到'});
  const {members}=await send().chainCompletion;
  assert.deepEqual(members.map(row=>row.employeeId),['lead','checker','lead']);
  const external=store.getMessage(members[1].messageId).contextTrace;
  assert.equal(external.assignment,'external');
  assert.ok(external.toolNames.includes('read_project_file'));
  assert.ok(!external.toolNames.some(name=>['run_shell','write_local_file','web_fetch'].includes(name)));
});
