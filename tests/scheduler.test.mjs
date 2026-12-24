import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCrewLinkRuntime, WorkspaceStore } from '../packages/runtime/index.mjs';
import { SchedulerEngine } from '../packages/runtime/scheduler-engine.mjs';
import { nextRun } from '../packages/runtime/scheduler-store.mjs';
import { createSetupTools } from '../packages/runtime/setup-tools.mjs';
import { snapshot, restoreSnapshot, portable } from '../packages/runtime/profile-snapshot.mjs';
import { createDesktopService } from '../electron/desktop-service.mjs';
import { DESKTOP_SCHEMAS, validateSchema } from '../electron/ipc-router.mjs';

const owner = { kind:'local-owner', callerId:'owner' };
const sample = { title:'日报', targetType:'dm', employeeId:'steward', prompt:'检查目录', cronExpr:'0 9 * * 1-5', timezone:'Asia/Shanghai' };
const friday = Date.parse('2026-12-11T01:00:00Z');
const settle = () => new Promise(resolve => setImmediate(resolve));
function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(),'crew-schedules-'));
  const secretService = {get:()=>undefined,has:()=>false,set:()=>{}};
  const runtime = createCrewLinkRuntime({dataDir,secretService});
  runtime.initialize(owner);
  t.after(async()=>{await runtime.close();rmSync(dataDir,{recursive:true,force:true});});
  return {runtime, dataDir, secretService};
}

test('cron is five-field, timezone-aware, persisted, editable and rejects untrusted IPC fields', t => {
  const {runtime,dataDir} = fixture(t);
  const scheduler = new SchedulerEngine(runtime.workspaceStore,()=>friday);
  const row = scheduler.create(sample,owner);
  assert.equal(row.nextRunAt,friday+3*86400000);
  for (const expr of ['* * * * * *','60 9 * * *','@daily','0 10 31 2 *']) assert.throws(()=>nextRun(expr,'UTC',friday));
  assert.throws(()=>nextRun(sample.cronExpr,'bad zone',friday));
  assert.throws(()=>validateSchema({...sample,lastStatus:'succeeded'},DESKTOP_SCHEMAS['schedules:create']));
  assert.throws(()=>scheduler.create({...sample,roomId:'private:other'},owner));
  assert.equal(scheduler.update(row.id,{enabled:false},owner).nextRunAt,null);
  const second = new WorkspaceStore(join(dataDir,'workspace.sqlite'));
  try {
    const reopened = new SchedulerEngine(second,()=>friday);
    assert.equal(reopened.list()[0].enabled,false);
    assert.equal(reopened.update(row.id,{enabled:true,cronExpr:'1 9 * * *'},owner).nextRunAt,friday+60000);
    reopened.delete(row.id);
    assert.deepEqual(scheduler.list(),[]);
  } finally {second.close();}
});

test('desktop dispatch waits for chat completion, respects busy checks, emits changes and bounds history', async t => {
  const options = fixture(t);
  const {runtime} = options;
  const desktop = createDesktopService(options);
  const events = [];
  desktop.subscribe(event=>events.push(event.type));
  try {
    let finish;
    const calls = [];
    runtime.engine.startRun = (input,actor) => {
      calls.push({input,actor});
      return {runId:'r', completion:new Promise(resolve=>{finish=resolve;})};
    };
    const call = (action,payload={}) => desktop.handlers['schedules:'+action](validateSchema(payload,DESKTOP_SCHEMAS['schedules:'+action]));
    const {id} = call('create',sample);
    assert.equal(call('runNow',{id}).lastStatus,'dispatched');
    assert.throws(()=>call('runNow',{id}),{code:'schedule/busy'});
    assert.throws(()=>call('delete',{id}),{code:'schedule/busy'});
    assert.equal(calls.length,1);
    const {onChainProgress, ...input} = calls[0].input;
    assert.equal(typeof onChainProgress,'function');
    assert.deepEqual({input,actor:calls[0].actor},{input:{text:sample.prompt,employeeId:'steward',waitForAll:true,attachments:[]},actor:owner});
    finish({status:'committed'});
    await settle();
    assert.equal(call('list')[0].lastStatus,'succeeded');
    assert.equal(call('history',{id})[0].status,'succeeded');
    assert.ok(events.filter(e=>e==='schedules_changed').length>=3);
    runtime.engine.startRun = () => {throw Object.assign(Error('hidden provider info'),{code:'run/employee-busy'});};
    for(let i=0;i<21;i++){call('runNow',{id});await settle();}
    assert.equal(call('history',{id}).length,22);
    assert.match(call('list')[0].lastError,/员工正在/);
    assert.equal(call('update',{id,patch:{enabled:false}}).enabled,false);
    call('delete',{id});
  } finally {await desktop.close();}
});

test('automatic ticks, missed policies, no overlap and dispose stop timers',async t=>{
  const {runtime} = fixture(t);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:friday});
  const scheduler = runtime.scheduler;
  const calls = [];
  const dispatch = async input => {calls.push(input.text);return {status:'committed'};};
  scheduler.start(owner,dispatch);
  scheduler.create({...sample,cronExpr:'* * * * *'});
  scheduler.create({...sample,cronExpr:'* * * * *',missedPolicy:'run_once',prompt:'补跑'});
  scheduler.dispose();
  t.mock.timers.tick(240000);
  assert.deepEqual(calls,[]);
  scheduler.start(owner,dispatch);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(calls,['补跑']);
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(calls.length,3);
  scheduler.dispose();
  t.mock.timers.tick(180000);
  assert.equal(calls.length,3);
});

test('busy employees queue just one automatic catch-up while skip waits for the next cron', async t => {
  const { runtime:{scheduler} } = fixture(t);
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:friday - 60000 });
  let busy = true;
  const completed = [];
  scheduler.start(owner, async input => {
    if (busy) throw Object.assign(new Error(), { code:'run/employee-busy' });
    completed.push(input.text);
    return { status:'committed' };
  });
  const once = scheduler.create({ ...sample, missedPolicy:'run_once' });
  const skip = scheduler.create({ ...sample, prompt:'跳过' });
  for (let i = 0; i < 2; i++) { t.mock.timers.tick(60000); await settle(); }
  assert.equal(scheduler.get(once.id).pending, true);
  assert.deepEqual(scheduler.history(once.id).map(run => run.status), ['queued']);
  assert.equal(scheduler.get(skip.id).lastStatus, 'skipped');
  busy = false;
  for (let i = 0; i < 2; i++) { t.mock.timers.tick(60000); await settle(); }
  assert.deepEqual(completed, [sample.prompt]);
  assert.equal(scheduler.get(once.id).lastStatus, 'succeeded');
  assert.equal(scheduler.get(once.id).nextRunAt, friday + 3 * 86400000);
  scheduler.dispose();
});

test('steward schedule tools confirm writes, resolve project coordinator, and restore paused from backup',async t=>{
  const {runtime,dataDir} = fixture(t);
  const {workspaceStore:store,scheduler} = runtime;
  const project = store.createProject({name:'示例甲方'},owner);
  await store.setMember(project.id,'local:steward','coordinator',owner);
  const tools = createSetupTools(runtime);
  const context = {actor:owner,employeeId:'steward',roomId:'private:local-owner:owner:steward'};
  const execute = (name,args,confirm=true) => tools.execute('crewlink_'+name,args,{...context,confirmSetup:async()=>({selectedIds:[confirm?'confirm':'decline']})});
  const input = {title:'周报',prompt:'总结进展',targetType:'project',roomId:project.id,preset:'weekly',weekday:5,time:'17:00'};
  assert.equal((await execute('create_schedule',input,false)).status,'declined');
  const row = await execute('create_schedule',input);
  assert.equal(row.cronExpr,'0 17 * * 5');
  assert.equal(scheduler.target(row,owner).employeeId,'steward');
  assert.equal(execute('list_schedules',{}).length,1);
  assert.throws(()=>tools.execute('crewlink_list_schedules',{},{...context,projectId:project.id}));
  assert.equal((await execute('update_schedule',{id:row.id,enabled:false})).enabled,false);
  await execute('update_schedule',{id:row.id,enabled:true,title:'本周进展'});
  const backup = snapshot(dataDir,owner,undefined,runtime);
  const restored = join(dataDir,'restored');
  mkdirSync(restored);
  restoreSnapshot(restored,backup,owner);
  const copy = new WorkspaceStore(join(restored,'workspace.sqlite'));
  try {
    assert.equal(copy.schedules.get(row.id).enabled,false);
    assert.equal(copy.schedules.get(row.id).title,'本周进展');
  } finally {copy.close();}
  delete backup.schedules;
  assert.deepEqual(portable(backup,owner).schedules,[]);
  await execute('delete_schedule',{id:row.id});
  assert.deepEqual(execute('list_schedules',{}),[]);
});

test('overlapping ticks journal skipped runs, merge one catch-up and respect pause',async t=>{
  const {runtime,dataDir}=fixture(t);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:friday});
  const scheduler=runtime.scheduler, gate=Promise.withResolvers(), calls=[];
  const dispatch=async ({text})=>{calls.push(text); await gate.promise; return {status:'committed'};};
  scheduler.start(owner,dispatch);
  const tasks=['跳过','合并','暂停'].map((prompt,i)=>scheduler.create({...sample,prompt,
    cronExpr:'* * * * *',missedPolicy:i?'run_once':'skip'},owner));
  for (let i=0;i<3;i++) t.mock.timers.tick(60000);
  assert.equal(calls.length,3);
  for (const [i,task] of tasks.entries()) {
    assert.equal(scheduler.get(task.id).lastStatus,'dispatched');
    assert.deepEqual(scheduler.history(task.id).map(r=>r.status),Array(2).fill(i?'queued':'skipped'));
  }
  assert.equal(snapshot(dataDir,owner,undefined,runtime).schedules.length,3);
  scheduler.update(tasks[2].id,{enabled:false},owner);
  gate.resolve();
  await settle();
  t.mock.timers.tick(1);
  await settle();
  assert.equal(calls.length,4);
  assert.equal(calls.at(-1),'合并');
  assert.equal(scheduler.history(tasks[1].id).filter(r=>r.status==='succeeded').length,2);
  assert.equal(scheduler.get(tasks[1].id).nextRunAt,friday+240000);
  assert.equal(scheduler.get(tasks[2].id).nextRunAt,null);
  scheduler.dispose();
});

test('long schedule prompts survive steward, IPC and persisted task',async t=>{
  const {runtime}=fixture(t);
  const tools=createSetupTools(runtime);
  const create=prompt=>tools.execute('crewlink_create_schedule',{...sample,prompt},{
    actor:owner,employeeId:'steward',roomId:'private:local-owner:owner:steward',confirmSetup:async()=>({selectedIds:['confirm']}),
  });
  const prompt='甲'.repeat(64001)+'乙';
  validateSchema({...sample,prompt},DESKTOP_SCHEMAS['schedules:create']);
  assert.equal(runtime.scheduler.get((await create(prompt)).id).prompt,prompt);
  assert.throws(()=>runtime.scheduler.create({...sample,prompt:' '},owner),{code:'schedule/invalid'});

});

test('schedule journal follows the whole chain, persists member deliveries and retries only failed workers', async t => {
  const {runtime,dataDir} = fixture(t);
  const {scheduler,workspaceStore} = runtime;
  const project = workspaceStore.createProject({name:'周报'},owner);
  await workspaceStore.setMember(project.id,'local:steward','coordinator',owner);
  const dispatches = [];
  scheduler.start(owner, input => {
    const chainRootId = 'root-' + (dispatches.length+1);
    const done = Promise.withResolvers();
    dispatches.push({input,done,chainRootId});
    return {chainRootId, completion:Promise.resolve({status:'committed'}), chainCompletion:done.promise};
  });
  const {id} = scheduler.create({...sample,targetType:'project',roomId:project.id,employeeId:null,enabled:false});
  const lead = {employeeId:'steward',employeeName:'Alex',role:'lead',status:'succeeded',triggerMessageId:'request',messageId:'assign'};
  const members = [lead,...Array.from({length:5},(_,i)=>({
    employeeId:'e'+i, employeeName:'成员'+i, role:'member', triggerMessageId:'assign', status:i===4?'failed':'succeeded',
    summary:i===4?'':'交付完成', files:i===4?[]:['deliverables/'+i+'.md']
  }))];
  assert.equal(scheduler.runNow(id).lastStatus,'dispatched');
  await settle();
  const {input,chainRootId,done} = dispatches[0];
  assert.equal(scheduler.get(id).chainRootId,chainRootId);
  for (const status of ['running','waiting_approval','running']) {
    input.onChainProgress({status,chainRootId,members:[lead]});
    await settle();
    assert.equal(scheduler.get(id).lastStatus,status);
    assert.equal(scheduler.history(id)[0].status,status);
    assert.throws(()=>scheduler.runNow(id),{code:'schedule/busy'});
    assert.throws(()=>scheduler.delete(id),{code:'schedule/busy'});
  }
  input.onChainProgress({status:'running',chainRootId,members});
  await settle();
  assert.equal(scheduler.get(id).lastStatus,'running','summary is still pending');
  const summary = {...lead,role:'summary',messageId:'report'};
  done.resolve({chainRootId,members:[...members,summary]});
  await settle();
  assert.equal(scheduler.get(id).lastStatus,'partial_failed');
  const reopened = new WorkspaceStore(join(dataDir,'workspace.sqlite'));
  try {
    const [record] = new SchedulerEngine(reopened).history(id);
    assert.equal(record.roomId,project.id);
    assert.equal(record.chainRootId,chainRootId);
    assert.deepEqual(record.members,[...members,summary]);
  } finally { reopened.close(); }
  assert.equal(snapshot(dataDir,owner,undefined,runtime).schedules[0].history[0].status,'partial_failed');
  assert.throws(()=>validateSchema({id,chainRootId,retryMembers:[lead]},DESKTOP_SCHEMAS['schedules:retryFailed']),{code:'ipc/invalid-payload'});
  assert.throws(()=>scheduler.retryFailed(id,'other'),{code:'schedule/retry-unavailable'});
  scheduler.retryFailed(id,chainRootId);
  const retry = dispatches[1];
  assert.deepEqual(retry.input.retryMembers,[members[5]]);
  assert.deepEqual(retry.input.previousMembers,[...members,summary]);
  assert.throws(()=>scheduler.retryFailed(id,chainRootId),{code:'schedule/busy'});
  retry.done.resolve({chainRootId:retry.chainRootId,members:[...members.map(m=>({...m,status:'succeeded'})),summary]});
  await settle();
  assert.equal(scheduler.get(id).lastStatus,'succeeded');
  assert.deepEqual(scheduler.history(id).map(r=>r.status),['succeeded','partial_failed']);
  assert.equal(scheduler.history(id)[0].retryOf,chainRootId);
  assert.throws(()=>scheduler.retryFailed(id,chainRootId),{code:'schedule/retry-unavailable'});
});

test('coordinator dispatch and summary cannot mask total failure, and interrupted approval releases the lock', async t => {
  const {runtime:{scheduler}} = fixture(t);
  const done = Promise.withResolvers();
  const chainRootId = 'root';
  scheduler.start(owner, () => ({chainRootId,chainCompletion:done.promise}));
  const {id} = scheduler.create({...sample,enabled:false});
  scheduler.runNow(id);
  done.resolve({chainRootId,members:[
    {role:'lead',status:'succeeded'}, {role:'member',status:'cancelled'}, {role:'member',status:'failed'}, {role:'summary',status:'succeeded'}
  ]});
  await settle();
  assert.equal(scheduler.get(id).lastStatus,'failed');
  scheduler.start(owner, ({onChainProgress}) => {
    onChainProgress({chainRootId:'approval',members:[],status:'waiting_approval'});
    return {chainRootId:'approval',chainCompletion:new Promise(()=>{})};
  });
  scheduler.runNow(id);
  await settle();
  assert.equal(scheduler.get(id).lastStatus,'waiting_approval');
  scheduler.dispose();
  scheduler.start(owner, async () => ({status:'committed'}));
  assert.equal(scheduler.get(id).lastStatus,'failed');
  assert.equal(scheduler.history(id)[0].chainRootId,'approval');
  assert.match(scheduler.history(id)[0].error,/中断/);
  scheduler.delete(id);
});
