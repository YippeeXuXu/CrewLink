import test from 'node:test';
import assert from 'node:assert/strict';
import {modelWindow, trackWindow, transcriptTokens} from '../packages/runtime/model-window.mjs';
import {boundedRecent} from '../packages/runtime/knowledge-history.mjs';
import {messageContext} from '../packages/runtime/chat-attachments.mjs';
import {ToolLoop} from '../packages/runtime/tool-loop.mjs';
import {compactToolHistory,scheduleTools} from '../packages/runtime/agent-context.mjs';

const tool=(toolName,n,extra={})=>({role:'toolResult',toolName,content:[{type:'text',text:JSON.stringify({
  path:'资料.md',sha256:'a'.repeat(64),text:'甲'.repeat(n)+'尾',nextOffset:n+1,
})}],...extra});
const turn={role:'assistant',content:[]};

test('Wave 1 · the same transcript keeps the whole evidence in a roomy model and indexes older reads under pressure',()=>{
  assert.deepEqual(modelWindow({contextWindow:100000,maxTokens:20000}),{usable:80000,check:64000,hard:80000});
  assert.deepEqual(modelWindow({contextWindow:40000,maxTokens:50000}),{usable:20000,check:16000,hard:20000});
  assert.equal(modelWindow().usable,256000);
  const messages=[turn,tool('read_chat_attachment',4000),tool('search_project_files',6000),
    turn,tool('read_local_files',7000),tool('read_project_files',20000),
    turn,tool('read_project_file',3000),tool('search_local_files',4000)];
  const before=structuredClone(messages);
  assert.deepEqual(compactToolHistory(messages),before);
  const result=compactToolHistory(messages,{model:{contextWindow:48000}});
  assert.deepEqual(messages,before);
  assert.deepEqual(result.slice(3),messages.slice(3));
  for (const message of result.slice(1,3)) {
    const summary=JSON.parse(message.content[0].text);
    assert.equal(summary.path,'资料.md');
    assert.equal(summary.sha256,'a'.repeat(64));
    assert.ok(summary.summary && summary.snippets.at(-1).text.endsWith('尾') && !summary.text);
    assert.equal(summary.end,summary.nextOffset);
    assert.doesNotMatch(summary.note,/重读/);
  }
  const important=[tool('read_project_file',20000,{isError:true}),tool('read_local_file',20000,{details:{status:'denied'}}),
    tool('edit_project_file',20000),tool('ask_user_choice',20000),tool('write_local_file',20000)];
  assert.deepEqual(compactToolHistory([...important,...messages],{model:{contextWindow:48000}}).slice(0,important.length),important);
});

test('Wave 1 · pressure retains independent file ranges, matches, continuation offsets and stale versions',()=>{
  const files=Array.from({length:30},(_,i)=>({path:i+'.md',offset:100,sha256:String(i).padStart(64,'0'),
    totalChars:5000,truncated:true,nextOffset:3100,text:'甲'.repeat(1500)+('关键'+i).padEnd(1500,'乙')}));
  const batch={...tool('read_project_files',0),content:[{type:'text',text:JSON.stringify({files,deferred:[{path:'later.md',nextOffset:0}]})}]};
  const fresh=tool('read_project_file',2500);
  const messages=[turn,batch,turn,fresh];
  const budget=modelWindow({contextWindow:60000});
  const result=compactToolHistory(messages,{budget});
  const index=JSON.parse(result[1].content[0].text);
  assert.equal(index.files.length,30);
  assert.equal(index.deferred[0].nextOffset,0);
  assert.ok(transcriptTokens(result)<=budget.hard);
  for (const [i,file] of index.files.entries()) {
    assert.deepEqual([file.path,file.offset,file.end,file.totalChars,file.truncated,file.nextOffset],[i+'.md',100,3100,5000,true,3100]);
    assert.ok(file.snippets.some(s=>s.text.includes('关键'+i)));
  }
  const updated={...fresh,content:[{type:'text',text:JSON.stringify({...files[3],sha256:'b'.repeat(64)})}]};
  const stale=compactToolHistory([turn,batch,turn,updated],{budget})[1];
  assert.deepEqual(JSON.parse(stale.content[0].text).files[3],{path:'3.md',outdated:true,note:'已有更新版本'});
  const compact = modelWindow({contextWindow:10000});
  const small = compactToolHistory([turn,batch],{budget:compact,versionOf:(_,path)=>path==='4.md'?'new-hash':undefined});
  assert.ok(transcriptTokens(small)<=compact.hard);
  const pages = JSON.parse(small[1].content[0].text).files;
  assert.equal(pages.length,30);
  assert.equal(pages[4].outdated,true);
  assert.ok(pages.every((p,i)=>p.outdated || (p.snippets[0].text.includes('关键'+i) && p.nextOffset===3100)));
  const single=[turn,tool('read_project_file',8500)];
  assert.deepEqual(compactToolHistory(single,{model:{contextWindow:10000}}),single);
  assert.ok(transcriptTokens(compactToolHistory(single,{model:{contextWindow:8000}}))<=7600);
});

test('Wave 1 · usage, output reserve, limit=0, large recent messages and historical attachments are budgeted independently',()=>{
  const ctx={},windowFor=trackWindow(ctx),model={contextWindow:120000,maxTokens:20000};
  const first=windowFor(model);
  first.record([turn,tool('read_project_file',10000)],500);
  ctx.observeUsage(model,{input:40000,cacheRead:10000});
  assert.ok(windowFor(model).check < first.check);
  assert.equal(windowFor({...model}).hard,100000);
  assert.equal(ctx.shrinkContext(model),true);
  assert.equal(windowFor(model).retries,1);
  assert.ok(ctx.readBudgetChars()<10000);
  ctx.observeUsage(model,{input:8000});
  assert.ok(ctx.readBudgetChars()>=51200);
  assert.deepEqual(boundedRecent([{text:'正文'}],200,0,0),[]);
  const body='甲'.repeat(5000)+'最后决定';
  const [excerpt]=boundedRecent([{text:body,messageId:'last'}],1000);
  assert.match(excerpt.text,/最后决定$/);
  assert.equal(excerpt.messageId,'last');
  assert.ok(excerpt.text.length<1000);
  assert.match(messageContext({attachments:[{text:'甲'.repeat(31996)+'中部证据'}]}),/中部证据/);
});

test('Wave 1 · unchanged pages get advice, different paths, offsets and changed file versions keep progressing',()=>{
  const step=(loop,args,text)=>loop.step([{name:'read_project_file',id:'a',arguments:args}],
    [{toolCallId:'a',content:[{type:'text',text}]}]);
  for (const make of [i=>[{relPath:i+'.md'},'相同正文'],i=>[{relPath:'a',offset:i},'分页'],i=>[{relPath:'a'},String(i%2)]]) {
    const loop=new ToolLoop();
    for (let i=0;i<30;i++) assert.deepEqual(step(loop,...make(i)),{hint:undefined});
  }
  const loop=new ToolLoop();
  step(loop,{relPath:'a'},'相同正文');
  step(loop,{relPath:'b'},'不同正文');
  assert.match(step(loop,{relPath:'a'},'相同正文').hint,/已有证据/);
  const failed=new ToolLoop();
  for (let i=1;i<=8;i++) {
    const calls=[{id:'a',name:'one',arguments:{i}},{id:'b',name:'two',arguments:{i}}];
    const result=failed.step(calls,calls.map(call=>({toolCallId:call.id,isError:true})));
    assert.equal(result.pause,undefined);
  }
});

test('U-100 / U-112 · project reads and fully authorized local reads parallelize, edits and approvals remain sequential',()=>{
  const tools=['read_project_files','search_project_files','read_local_files','search_local_files','edit_project_file','edit_local_file'].map(name=>({name}));
  const modes=policy=>scheduleTools(tools,policy,4).map(tool=>tool.executionMode);
  const parallel='parallel', sequential='sequential';
  assert.deepEqual(modes({sandbox:'danger_full_access',approval:'never'}),[parallel,parallel,parallel,parallel,sequential,sequential]);
  assert.deepEqual(modes({sandbox:'workspace_write'}),[parallel,parallel,sequential,sequential,sequential,sequential]);
  assert.deepEqual(modes({sandbox:'read_only'}),[parallel,parallel,sequential,sequential,sequential,sequential]);
});
