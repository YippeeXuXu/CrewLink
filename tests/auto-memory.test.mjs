import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createDesktopService, DESKTOP_ACTOR as owner } from '../electron/desktop-service.mjs';

const principal='local-owner:owner', dm='private:'+principal+':steward';
const preference={scope:'personal',title:'结算汇报',text:'汇报结算时金额保留两位小数。'};
const decision={scope:'project',title:'评审分工',text:'年度评审由项目经理负责。'};
const fast='deepseek-v4-flash', helper='gpt-5-mini', opaque='opaque-fixture-only';
function response(entries) {
  const content=typeof entries==='string' ? entries : JSON.stringify({entries});
  const rows=[{choices:[{index:0,delta:{role:'assistant',content}}]},
    {choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:60,completion_tokens:8,total_tokens:68}}];
  return new Response(rows.map(row=>'data: '+JSON.stringify(row)+'\n\n').join('')+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}});
}
function fixture(t, options={}) {
  const dataDir=mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'u205-'));
  const calls=[],replies=[],events=[];
  const secretService={has:name=>name.startsWith('provider_'),get:()=>opaque};
  let runtime,service;
  function open() {
    runtime=createCrewLinkRuntime({dataDir,secretService,embeddingDir:null,localSkillDirs:[],...options,
      fetchFn:async (_url,init)=>{
        calls.push(JSON.parse(init.body));
        const reply=replies.shift() ?? [];
        return response(await (typeof reply==='function' ? reply() : reply));
      }});
    service=createDesktopService({runtime,dataDir,secretService,partnerLoopback:true});
    service.subscribe(event=>events.push(event));
  }
  async function close(){ await service.close(); await runtime.close(); }
  open();
  t.after(async()=>{await close();rmSync(dataDir,{recursive:true,force:true});});
  return {
    calls,replies,events,
    get runtime(){return runtime;},get store(){return runtime.workspaceStore;},
    get knowledge(){return runtime.knowledge;},
    run:(force=true)=>runtime.autoMemory.run(owner,{force}),
    put(text,roomId=dm,extra={}) {
      return runtime.workspaceStore.appendMessage({text,roomId,visibilityScope:'room_public',
        audience:[principal,'local:steward'],...extra},owner);
    },
    configure() {
      const store=runtime.workspaceStore;
      const account=store.saveProviderAccount({vendor:'magpie',manualModels:['writer',fast,helper]},owner);
      store.setDefaultModelConfig({providerAccountId:account.id,modelId:'writer',reasoningEffort:'high'},owner);
      return account.id;
    },
    async restart(changes) {
      await close();
      if (changes) {
        const db=new DatabaseSync(join(dataDir,'workspace.sqlite'));
        try { changes(db); } finally { db.close(); }
      }
      open();
    },
  };
}

test('U-205 · 桌面静置触发，真实 SDK 调副手和快速模型，私聊及本方群按序归并，重启只处理新增',async t=>{
  const f=fixture(t,{autoMemoryIdleMs:85,autoMemoryIntervalMs:20});
  const providerAccountId=f.configure();
  f.store.setHelperModel({employeeId:'steward',model:{providerAccountId,modelId:helper}},owner);
  const employee=f.store.createEmployee({name:'项目经理'},owner);
  const project=f.store.createProject({name:'年度评审',memberIds:[employee.id]},owner);
  f.replies.push([preference],[decision]);
  f.put('汇报结算时金额一律保留两位小数');
  f.put('评审以后都由项目经理负责',project.id,{audience:[principal,'local:'+employee.id]});
  assert.equal(f.calls.length,0);
  assert.equal((await f.run(false)).processed,0);
  for (let i=0;i<200 && f.knowledge.library(owner).indexable<2;i++) await delay(15);
  assert.deepEqual(f.calls.map(c=>c.model),[helper,fast]);
  assert.ok(f.calls.every(c=>!c.tools && c.messages.length===2));
  assert.doesNotMatch(JSON.stringify(f.calls[0]),/年度评审|项目经理负责/);
  const auto=f.knowledge.library(owner).entries.filter(row=>row.source==='auto');
  assert.equal(auto.length,2);
  assert.equal(auto.find(row=>row.scope==='project').projectId,project.id);
  assert.equal(f.runtime.usageLedger.listAttempts().filter(row=>row.purpose==='auto_memory' && row.inputTokens===60).length,2);
  assert.ok(f.events.some(event=>event.type==='knowledge_changed'));
  assert.ok(!f.events.some(event=>event.type==='text_delta'));
  await f.restart();
  assert.deepEqual(await f.run(),{processed:0,changed:0});
  f.replies.push([{...preference,text:'结算汇报改为四位小数。'}]);
  f.put('结算汇报今后改为四位小数。');
  assert.deepEqual(await f.run(),{processed:1,changed:1});
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1)),/两位小数/);
  const rows=f.knowledge.library(owner).entries.filter(row=>row.scope==='personal');
  assert.equal(rows.length,1);
  assert.equal(rows[0].id,auto.find(item=>item.scope==='personal').id);
  assert.equal(rows[0].revision,2);
});

test('U-205 · 无模型、关闭及启用时序号边界，手动只补最近七天，空提取不重放',async t=>{
  const f=fixture(t,{autoMemoryIdleMs:0,autoMemoryIntervalMs:60_000});
  const old=f.put('过往财年数据'), recent=f.put('新财年试行含税口径');
  assert.equal((await f.run()).skipped,'no_model');
  assert.equal(f.knowledge.autoMemoryCursor(dm,owner),0);
  f.configure();
  f.knowledge.configureAutoMemory({enabled:false},owner);
  f.put('关闭时的消息');
  assert.equal((await f.run()).skipped,'disabled');
  await f.restart();
  assert.equal(f.knowledge.autoMemory(owner).enabled,false);
  f.knowledge.configureAutoMemory({enabled:true},owner);
  assert.equal((await f.run(false)).processed,0);
  assert.equal(f.calls.length,0);
  await f.restart(db=>db.prepare("UPDATE messages SET data=json_set(data,'$.createdAt',1) WHERE message_id=?").run(old.messageId));
  assert.deepEqual(await f.run(),{processed:1,changed:0});
  assert.doesNotMatch(JSON.stringify(f.calls[0]),/过往财年/);
  assert.match(JSON.stringify(f.calls[0]),/新财年/);
  assert.ok(f.knowledge.autoMemoryCursor(dm,owner)>=recent.seq);
  assert.equal((await f.run()).processed,0);
  const next=f.put('下一轮只读这条。');
  await f.run(false);
  assert.equal(f.knowledge.autoMemoryCursor(dm,owner),next.seq);
  assert.doesNotMatch(JSON.stringify(f.calls[1]),/过往财年|新财年|关闭时/);
  assert.throws(()=>f.runtime.autoMemory.run({kind:'peer-human',nodeId:'peer',callerId:'peer'}));
});

test('U-205 · 入模前过滤多行密钥、密码、令牌、历史外部受众、转发和隐藏字段，输出和来源再校验',async t=>{
  const f=fixture(t);
  f.configure();
  f.store.updateEmployee('steward',{name:'API KEY=source-sensitive'},owner);
  for (const label of ['export DB_PASS=', 'GITLAB_USER_PASS=', 'mysql -u root -p', 'sshpass -p ',
    'AUTH_HEADER=', 'X-Auth: ', '"key": "', 'redis-cli -a ', 'API_KEY=', 'Bearer ', 'password\n', '密码改成', '密 码：', '密碼：', '访问令牌换成 ',
    'KEY=', 'Token（请保密）：', '请记住这个口令\n', 'API_KEY="part\n','export CUSTOM_SECRET=', 'sk-proj-',
    '-----BEGIN RSA PRIVATE KEY-----\n', 'https://user:', 'Authorization: Basic ']) f.put(label + 'must-remain-private@example.test');
  const hidden=f.put(opaque);
  f.put('私密回显',dm,{role:'assistant',originMessageId:hidden.messageId,authorPrincipalId:'local:steward'});
  f.put('绝不可见',dm,{forwarded:true});
  f.put('先前外部群内容',dm,{audience:[principal,'human:visitor']});
  f.put('仅本人',dm,{visibilityScope:'owner_only'});
  f.put('你好');
  f.put('结算汇报的金额保留两位小数。',dm,{thinking:'隐式思考',toolCalls:[{name:'工具调用'}],
    attachments:[{id:'file',name:'附件原名'}],process:[{text:'处理过程'}]});
  f.replies.push([preference,{...decision,scope:'company',text:'PASSWORD=must-remain-private'},
    {...preference,title:opaque},{...preference,title:'礼貌',text:'收到'}]);
  assert.deepEqual(await f.run(),{processed:1,changed:1});
  assert.deepEqual(JSON.parse(f.calls[0].messages[1].content),[{role:'user',text:'结算汇报的金额保留两位小数。'}]);
  assert.doesNotMatch(JSON.stringify([f.knowledge.library(owner),f.calls,f.runtime.usageLedger.listAttempts()]),
    /must-remain-private|source-sensitive|opaque-fixture-only/);
  f.put('你好！');
  assert.deepEqual(await f.run(),{processed:1,changed:0});
  assert.equal(f.calls.length,1);
});

test('U-205 · external、joinedLinkId、peer_dm 及含伙伴项目全跳过，运行中加人或关开关拒绝落库',async t=>{
  const f=fixture(t);
  f.configure();
  const group=name=>f.store.createProject({name,includeSteward:true},owner);
  const external=group('外部'),joined=group('联结'),shared=group('伙伴'),pending=group('待加人');
  await f.store.setMember(shared.id,'human:'+'a'.repeat(64),'member',owner);
  for (const room of [external.id,joined.id,shared.id,'peer_dm','private:local-owner:someone:steward'])
    f.put('不能外发',room);
  await f.restart(db=>{
    db.prepare("UPDATE projects SET data=json_set(data,'$.joinedLinkId','link') WHERE id=?").run(joined.id);
    db.prepare("UPDATE projects SET data=json_set(data,'$.external',1) WHERE id=?").run(external.id);
  });
  assert.equal((await f.run()).processed,0);
  assert.equal(f.calls.length,0);
  f.put('评审分工',pending.id);
  f.replies.push(async()=>{
    await f.store.setMember(pending.id,'human:'+'b'.repeat(64),'member',owner);
    return [decision];
  });
  await f.run();
  assert.equal(f.knowledge.autoMemoryCursor(pending.id,owner),0);
  assert.equal(f.knowledge.library(owner).indexable,0);
  const start=Promise.withResolvers(), release=Promise.withResolvers();
  f.put('结算汇报的偏好');
  f.replies.push(()=>{start.resolve();return release.promise;});
  const task=f.run();
  await start.promise;
  assert.equal((await f.run()).skipped,'busy');
  f.knowledge.configureAutoMemory({enabled:false},owner);
  release.resolve([preference]);
  assert.equal((await task).skipped,'disabled');
  assert.equal(f.knowledge.library(owner).indexable,0);
  assert.equal(f.knowledge.autoMemoryCursor(dm,owner),0);
  assert.equal(f.runtime.usageLedger.listAttempts().at(-1).outcome,'cancelled');
});

test('U-205 · 非法响应不推进游标，重试后空结果与新增分开，扫描跨页不漏后续消息',async t=>{
  const f=fixture(t);
  f.configure();
  for(let i=0;i<70;i++) f.put('报告第'+i+'项');
  f.replies.push('暂时无法整理',[preference],[]);
  assert.equal((await f.run()).skipped,'failed');
  assert.equal(f.knowledge.autoMemoryCursor(dm,owner),0);
  assert.deepEqual(await f.run(),{processed:1,changed:1});
  const messages=f.calls.slice(1).flatMap(row=>JSON.parse(row.messages[1].content));
  assert.equal(messages.length,70);
  assert.equal(messages.at(-1).text,'报告第69项');
});

test('U-205 · 伙伴移除后仍过滤原会话、引用和员工回显，随后内部讨论可正常整理',async t=>{
  const f=fixture(t);
  f.configure();
  const peer='human:'+'a'.repeat(64);
  const project=f.store.createProject({name:'项目评审',includeSteward:true},owner);
  await f.store.setMember(project.id,peer,'member',owner);
  const external=f.put('曾经有伙伴的会话内容',project.id);
  await f.store.setMember(project.id,peer,null,owner);
  f.put('引用外部原文',project.id,{replyTo:{messageId:external.messageId}});
  const internal=f.put('项目评审每年举行。',project.id);
  const appendReply=(originMessageId,text)=>f.store.appendMessage({text,roomId:project.id,role:'assistant',originMessageId,
    visibilityScope:'room_public',audience:[principal,'local:steward']},{kind:'local-employee',callerId:'runtime',employeeId:'steward'});
  appendReply(external.messageId,'来自外部伙伴的决定');
  appendReply(internal.messageId,'每年举行评审。');
  f.replies.push([decision]);
  assert.deepEqual(await f.run(),{processed:1,changed:1});
  assert.deepEqual(JSON.parse(f.calls[0].messages[1].content).map(item=>item.text),['项目评审每年举行。','每年举行评审。']);
});

test('U-205 · 聊天使用中的条目推迟后台归并，原请求完成后再次整理成功',async t=>{
  const f=fixture(t,{autoMemoryIdleMs:0,autoMemoryIntervalMs:60_000});
  f.configure();
  const saved=f.put(preference.text);
  f.replies.push([preference]);
  await f.run();
  const [entry]=f.knowledge.library(owner).entries.filter(row=>row.source==='auto');
  const employee=f.store.createEmployee({name:'财务员工'},owner);
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  f.replies.push(()=>{started.resolve();return release.promise;});
  const run=f.runtime.engine.startRun({employeeId:employee.id,text:'结算汇报的金额保留几位小数？'},owner);
  await started.promise;
  try {
    assert.ok(f.runtime.engine.usesKnowledge(entry.id));
    f.put('改为保留四位小数。');
    const next=[{...preference,text:'结算汇报金额保留四位小数。'}];
    f.replies.push(next,next);
    assert.equal((await f.run(false)).skipped,'busy');
    assert.equal(f.knowledge.autoMemoryCursor(dm,owner),saved.seq);
    assert.equal(f.knowledge.library(owner).entries.find(row=>row.id===entry.id).revision,1);
  } finally {release.resolve('保留两位小数。');}
  assert.equal((await run.completion).status,'committed');
  assert.equal((await f.run(false)).changed,1);
  assert.equal(f.knowledge.library(owner).entries.find(row=>row.id===entry.id).revision,2);
});

test('U-205 · 整理等待模型期间本人修订，同一批次的旧结论不能回盖编辑', async t=>{
  const f=fixture(t);
  f.configure();
  f.put(preference.text);
  f.replies.push([preference]);
  await f.run();
  const row=f.knowledge.library(owner).entries.find(entry=>entry.source==='auto');
  const last=f.put('结算汇报调整成三位小数。');
  const revision='本人修订为四位小数。';
  f.replies.push(()=>{
    f.knowledge.save({entryId:row.id,expectedRevision:row.revision,title:row.title,text:revision},owner);
    return [{...preference,text:'结算汇报调整成三位小数。'}];
  });
  assert.deepEqual(await f.run(),{processed:1,changed:0});
  assert.equal(f.knowledge.autoMemoryCursor(dm,owner),last.seq);
  assert.equal(f.knowledge.library(owner).entries.find(entry=>entry.id===row.id).text,revision);
});

test('U-205 · 小窗口整条先脱敏再分段，分段失败不推进，后续有效消息不被长正文堵住',async t=>{
  const f=fixture(t);
  const providerAccountId=f.configure();
  f.store.saveProviderAccount({...f.store.getProviderAccount(providerAccountId),contextWindow:2048},owner);
  const long='项目年度评审📝'.repeat(240);
  f.put('这条含有隐私。'.repeat(300)+'password=fixture-only');
  f.put(long);
  const last=f.put('公司决定年度评审交由项目经理负责。');
  f.replies.push([],'invalid');
  assert.equal((await f.run()).skipped,'failed');
  assert.equal(f.knowledge.autoMemoryCursor(dm,owner),0);
  const start=f.calls.length;
  await f.run();
  const submitted=f.calls.slice(start).flatMap(row=>JSON.parse(row.messages[1].content));
  assert.equal(submitted.map(row=>row.text).join(''),long+last.text);
  assert.doesNotMatch(JSON.stringify(f.calls),/隐私|fixture-only/);
  assert.equal(f.knowledge.autoMemoryCursor(dm,owner),last.seq);
});
