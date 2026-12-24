import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { digest } from '../packages/runtime/retrospective.mjs';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { retrospectiveHandlers, RETROSPECTIVE_SCHEMAS } from '../electron/retrospective-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';

const actor = { kind:'local-owner', callerId:'owner' };
const owner = 'local-owner:owner';
const day = 86400000;

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(),'crewlink-retro-'));
  const old = {};
  for (const name of ['CREWLINK_DATA_DIR','HOME','USERPROFILE','CREWLINK_EXTRA_SKILL_DIRS']) {
    old[name] = process.env[name];
    process.env[name] = name === 'CREWLINK_EXTRA_SKILL_DIRS' ? '' : dataDir;
  }
  const runtime = createCrewLinkRuntime({dataDir});
  t.after(async () => {
    await runtime.close();
    for (const [key,value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dataDir,{recursive:true,force:true});
  });
  const store = runtime.workspaceStore;
  store.initialize(actor);
  store.createEmployee({id:'a',name:'甲员工',role:'分析'},actor);
  store.createEmployee({id:'b',name:'乙员工',role:'运营'},actor);
  for (const id of ['p1','p2','p3']) {
    store.createProject({ id, name:'项目' + id },actor);
    await store.setMember(id,'local:a','executor',actor);
  }
  await store.setMember('p1','local:b','executor',actor);
  const clock = { now:new Date(2026,11,12,12).getTime() };
  t.mock.method(Date,'now',() => clock.now);
  const options = { runtime,actor,dataDir };
  const routes = retrospectiveHandlers(options);
  const call = (key,input = {}) => routes['retrospective:' + key](validateSchema(input,RETROSPECTIVE_SCHEMAS['retrospective:' + key]));
  function attempt({ employeeId = 'a', projectId = 'p1', runId = randomUUID(), model = '测试模型', missing = false } = {}) {
    runtime.usageLedger.recordAttempt({ employeeId, projectId, runId, model, provider:'测试服务', attemptId:randomUUID(),
      status:missing ? 'unavailable' : 'provider_reported', outcome:'succeeded',
      inputTokens:missing ? null : 10,outputTokens:missing ? null : 4,cacheReadTokens:missing ? null : 3,cacheWriteTokens:missing ? null : 1 },actor);
  }
  function start({title = '核对月度报表', employeeId = 'a', projectId = 'p1', revisionOf} = {}) {
    const roomId = projectId ?? 'private:' + owner + ':' + employeeId;
    const origin = store.appendMessage({roomId,role:'user',text:title,audience:[owner,'local:'+employeeId],visibilityScope:'room_public',
      replyTo:revisionOf?{messageId:revisionOf}:undefined},actor);
    const run=runtime.runLedger.recordAccepted({roomId,triggerMessageId:origin.messageId,employeePrincipalId:'local:'+employeeId});
    runtime.runLedger.markRunning(run.runId);
    return {roomId,projectId,employeeId,actor,origin:origin.messageId,runId:run.runId,revisionOf};
  }
  function deliver(ctx,{model,duration=1000,hidden=false,receipt=true,detail='提交已核对的报表'}={}) {
    const {employeeId,projectId,runId,roomId}=ctx;
    const employee={kind:'local-employee',callerId:'runtime',employeeId};
    const step={toolName:'create_deliverable',outcome:'succeeded',result:{details:{relPath:'deliverables/报表.xlsx',sha256:randomUUID()}}};
    const message=store.appendMessage({roomId,role:'assistant',text:detail,runId,originMessageId:ctx.origin,
      revisionOf:ctx.revisionOf,process:receipt?[step,step]:[],
      audience:hidden?['local:'+employeeId]:[owner,'local:'+employeeId],visibilityScope:'room_public'},employee);
    runtime.runLedger.markCommitted(runId);
    if (model) {
      attempt({employeeId,projectId,runId,model});
      runtime.audit.record({employeeId,runId,roomId,kind:'run',action:'chat',status:'committed',durationMs:duration});
    }
    return message;
  }
  function resume(message) {
    return start({revisionOf:message.messageId,projectId:message.roomId,employeeId:message.authorPrincipalId.slice(6)});
  }
  return { call, runtime, store, clock, start, deliver, resume, attempt, options };
}

test('seven local days count visible file receipts once, distinguish revisions and omit unverifiable outcomes', async t => {
  const {call,start,deliver,resume,attempt,clock}=await fixture(t);
  const now=clock.now;
  clock.now-=7*day;
  deliver(start({title:'范围外工作'})); attempt();
  clock.now=now;
  const first=deliver(start());
  deliver(resume(first));
  const other=deliver(start({employeeId:'b'}));
  deliver(start({projectId:'p2',title:'另一项目的成果'}));
  deliver(start({title:'只有文字'}),{receipt:false});
  start({title:'尚未完成'});
  attempt(); attempt({projectId:'p2'}); attempt({missing:true}); attempt({employeeId:'b',missing:true});
  clock.now+=day;
  deliver(start({title:'未来记录'})); attempt();
  clock.now=now;
  const report=call('read',{projectId:'p1'});
  assert.deepEqual(report.totals,{delivered:3,revised:1});
  const a=report.employees.find(row=>row.id==='a'), b=report.employees.find(row=>row.id==='b');
  assert.equal(a.projects,3);
  assert.equal(a.requests,2);
  assert.equal(a.tokens,18);
  assert.equal(a.unknown,1);
  assert.equal(b.tokens,null);
  assert.equal(report.deliveries.find(row=>row.messageId===other.messageId).employeeId,'b');
  assert.match(report.weekly,/其中 1 份通过引用原稿修订/);
  assert.doesNotMatch(report.weekly,/范围外工作|另一项目的成果|未来记录|只有文字|尚未完成|已验收/);
  const filtered=call('read',{projectId:'p1',jobRole:'运营'});
  assert.deepEqual(filtered.employees.map(row=>row.id),['b']);
  assert.equal(filtered.deliveries.length,1);
  assert.equal(call('read',{projectId:'p2',jobRole:'运营'}).employees.length,0);
});

test('two independent, verified deliveries create a reviewable internal draft, durable undo protects subsequent edits', async t => {
  const { call, start, deliver, runtime, options } = await fixture(t);
  deliver(start());
  assert.equal(call('read').drafts.length,0);
  deliver(start());
  const initial = call('read').drafts[0];
  assert.equal(initial.sources.length,2);
  assert.match(initial.body,/核对月度报表/);
  const payload = ({ key,revision }) => ({ key,revision,name:'报表复核流程',body:'按本期数据复核金额。' });
  deliver(start());
  assert.throws(() => call('adopt',payload(initial)),{code:'retrospective/changed'});
  const draft = call('read').drafts[0];
  const {skillId} = call('adopt',payload(draft));
  const skill = runtime.skillRegistry.get(skillId,actor);
  assert.equal(skill.enabled,true);
  assert.ok(!('employeeIds' in skill));
  assert.ok(runtime.skillRegistry.catalog().some(row => row.id === skillId));
  assert.equal(call('read').drafts.length,0);
  assert.throws(() => call('adopt',payload(draft)),{code:'retrospective/changed'});
  const reopened = retrospectiveHandlers(options);
  const saved = reopened['retrospective:read']({}).saved[0];
  assert.equal(saved.canUndo,true);
  assert.equal(saved.sources.length,3);
  const db = new DatabaseSync(join(options.dataDir,'retrospective.sqlite'));
  try {
    const legacy = digest([skill.id, skill.source, skill.content, skill.enabled, 'selected', ['a'], false]);
    db.prepare('UPDATE adopted SET fingerprint=? WHERE skill_id=?').run(legacy,skillId);
  } finally { db.close(); }
  assert.equal(call('read').saved[0].canUndo,true);
  assert.throws(() => call('undo',{key:saved.key,skillId:randomUUID()}),{code:'retrospective/changed'});
  call('undo',{key:saved.key,skillId});
  assert.equal(runtime.skillRegistry.get(skillId,actor),null);
  const replacement = call('adopt',payload(draft));
  runtime.skillRegistry.save({id:replacement.skillId,content:skill.content + '\n后续手动调整'},actor);
  assert.equal(call('read').saved[0].canUndo,false);
  assert.throws(() => call('undo',{key:draft.key,skillId:replacement.skillId}),{code:'retrospective/changed'});
  assert.match(runtime.skillRegistry.get(replacement.skillId,actor).content,/手动调整/);
});

test('invisible, external, unverified or archived work cannot authorize skills or expose hidden deliveries', async t => {
  const { call, start, deliver, store, options } = await fixture(t);
  deliver(start(),{hidden:true,detail:'隐藏版本'});
  deliver(start(),{receipt:false});
  deliver(start());
  assert.equal(call('read').drafts.length,0);
  assert.doesNotMatch(JSON.stringify(call('read')),/隐藏版本/);
  deliver(start());
  const draft = call('read').drafts[0];
  await store.setMember('p1','human:'+'a'.repeat(64),'member',actor);
  assert.equal(call('read').drafts.length,0);
  assert.throws(() => call('adopt',{key:draft.key,revision:draft.revision,name:draft.name,body:draft.body}),{code:'retrospective/changed'});
  await store.dissolveProject('p1',actor);
  assert.equal(call('read').deliveries.length,0);
  assert.ok(!('openWork' in call('read')));
  assert.throws(() => call('read',{actor}),{code:'ipc/invalid-payload'});
  assert.throws(() => call('adopt',{key:draft.key,revision:draft.revision,name:'技能',body:'正文',shareableExternal:true}),{code:'ipc/invalid-payload'});
  assert.throws(() => retrospectiveHandlers({...options,actor:{kind:'local-employee',callerId:'runtime',employeeId:'a'}}),{code:'auth/local-owner-required'});
});

test('recommendations require multi-project sustained returns or comparable independent model samples', async t => {
  const { call, start, deliver, clock, attempt, resume } = await fixture(t);
  const now = clock.now;
  clock.now -= 15*day;
  deliver(resume(deliver(start({title:'采购核对',projectId:'p2'}))));
  clock.now = now;
  deliver(resume(deliver(start({title:'数据检查'}))));
  assert.deepEqual(call('read').tips,[]);
  deliver(resume(deliver(start({title:'预算检查'}))));
  assert.match(call('read').tips[0].text,/3 项工作曾引用修订/);
  for (let n = 0; n < 3; n++) deliver(start(),{model:'甲',duration:5000});
  for (let n = 0; n < 2; n++) deliver(start(),{model:'乙',duration:1000});
  assert.equal(call('read',{projectId:'p1'}).tips.length,0);
  const extra = start();
  deliver(extra,{model:'乙',duration:900});
  const model = call('read',{projectId:'p1'}).tips[0];
  assert.match(model.text,/1.0 秒/);
  assert.match(model.text,/5.0 秒/);
  assert.equal(model.sources.length,4);
  attempt({model:'其他',runId:extra.runId});
  assert.equal(call('read',{projectId:'p1'}).tips.length,0);
});
