import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OUTBOX_SCHEMAS, outboxHandlers } from '../electron/outbox-routes.mjs';
import { DESKTOP_SCHEMAS, validateSchema } from '../electron/ipc-router.mjs';

const actor = { kind: 'local-owner', callerId: 'owner' };
const draft = { projectId: 'project', targets: ['writer', 'reviewer'], text: '核对预算', attachments: [{ id: 'budget', name: '预算.xlsx', kind: 'file', size: 1024 }], replyTo: 'source' };
function profile(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-outbox-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const args = { dataDir, actor, inspectSubmission: () => ({ status: 'absent' }), sendChat: async () => ({}) };
  return { args, dataDir, open: options => outboxHandlers({ ...args, ...options }) };
}

test('outbox persists one copy per trigger and scopes stored text and attachments to one profile', t => {
  const first = profile(t), second = profile(t);
  const routes = first.open();
  assert.equal(routes['outbox:save']({ id: 'one', item: draft }).status, 'saved');
  assert.equal(routes['outbox:save']({ id: 'one', item: draft }).status, 'saved');
  assert.equal(first.open()['outbox:list']().length, 1);
  assert.deepEqual(first.open()['outbox:list']()[0], { id: 'one', roomId: 'project', status: 'pending', item: draft });
  assert.deepEqual(second.open()['outbox:list'](), []);
  if (process.platform !== 'win32') assert.equal(statSync(join(first.dataDir, 'outbox.sqlite')).mode & 0o777, 0o600);
  assert.throws(() => first.open({ actor: { kind: 'local-employee', callerId: 'runtime', employeeId: 'writer' } })['outbox:list'](), /auth\//);
  for (const attachment of [{ ...draft.attachments[0], path: '/tmp/fixture-path' }, { ...draft.attachments[0], text: 'unexpected body' }]) {
    assert.throws(() => validateSchema({ id: 'one', item: { ...draft, attachments: [attachment] } }, OUTBOX_SCHEMAS['outbox:save']), /ipc\/invalid-payload/);
  }
});

test('outbox claims before dispatch, blocks overlapping send and remove, and preserves room FIFO', async t => {
  const workspace = profile(t), calls = [];
  let finish;
  const routes = workspace.open({ sendChat: async payload => {
    calls.push(payload);
    return new Promise(resolve => { finish = resolve; });
  } });
  routes['outbox:save']({ id: 'one', item: draft });
  routes['outbox:save']({ id: 'two', item: draft });
  assert.equal((await routes['outbox:send']({ id: 'two' })).status, 'blocked');
  const sent = routes['outbox:send']({ id: 'one' });
  assert.equal(workspace.open()['outbox:list']()[0].status, 'sending', 'another renderer sees the active attempt');
  assert.deepEqual(await workspace.open()['outbox:send']({ id: 'one', retry: true }), { status: 'sending' });
  assert.throws(() => routes['outbox:remove']({ id: 'one' }), /outbox\/in-progress/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].waitForAll, true);
  assert.deepEqual(calls[0].attachments, [{ id: 'budget' }]);
  finish({});
  assert.deepEqual(await sent, { status: 'sent' });
  assert.deepEqual(workspace.open()['outbox:list']().map(item => item.id), ['two']);
});

test('Wave 1 · the outbox and send IPC accept the same 101 targets and 30 attachments',async t=>{
  const calls=[];
  const routes=profile(t).open({sendChat:async payload=>calls.push(payload)});
  const item={...draft,text:'甲'.repeat(64000)+'尾',targets:Array.from({length:101},(_,i)=>'employee'+i),
    attachments:Array.from({length:30},(_,i)=>({...draft.attachments[0],id:'file'+i}))};
  const save=item=>validateSchema({id:'large',item},OUTBOX_SCHEMAS['outbox:save']);
  routes['outbox:save'](save(item));
  assert.equal((await routes['outbox:send']({id:'large'})).status,'sent');
  assert.equal(calls.length,1);
  const payload=validateSchema(calls[0],DESKTOP_SCHEMAS['chat:send']);
  assert.deepEqual(payload.employeeIds,item.targets);
  assert.deepEqual(payload.attachments,item.attachments.map(({id})=>({id})));
  assert.equal(payload.text,item.text);
  assert.throws(()=>save({...item,attachments:[...item.attachments,draft.attachments[0]]}),/ipc\/invalid-payload/);
});

test('Wave 1 · outbox persists beyond 100 per room and 1000 total while identical saves remain idempotent', t=>{
  const workspace=profile(t), routes=workspace.open();
  const save=(id,projectId)=>routes['outbox:save']({id,item:{...draft,projectId}});
  save('first','room0');
  // Seed a nearly full durable queue in one transaction to avoid testing disk sync speed.
  const db=new DatabaseSync(join(workspace.dataDir,'outbox.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    const add=db.prepare("INSERT INTO outbox (id,room,item,status) VALUES(?,?,?,'pending')");
    for(let i=1;i<999;i++){
      const room='room'+(i%10);
      add.run('test'+i,room,JSON.stringify({...draft,projectId:room}));
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  assert.equal(save('over-room','room0').status,'saved');
  assert.equal(save('last','room9').status,'saved');
  assert.equal(save('over-total','room10').status,'saved');
  assert.equal(save('last','room9').status,'saved');
  assert.throws(()=>save('last','room10'),{code:'outbox/conflict'});
  assert.equal(routes['outbox:list']().length,1002);
});

test('outbox recovers interrupted saves by receipt and only resends a verified absent attempt explicitly', async t => {
  const workspace = profile(t);
  const routes = workspace.open();
  for (const id of ['accepted', 'uncertain', 'absent']) routes['outbox:save']({ id, item: draft });
  const database = new DatabaseSync(join(workspace.dataDir, 'outbox.sqlite'));
  database.exec("UPDATE outbox SET status='sending'");
  database.close();
  const requests = [];
  const recovered = workspace.open({
    inspectSubmission: ({ triggerMessageId }) => ({ status: triggerMessageId }),
    sendChat: async payload => { requests.push(payload); return {}; },
  });
  assert.deepEqual(recovered['outbox:list']().map(({ id, status }) => ({ id, status })), [{ id: 'uncertain', status: 'checking' }, { id: 'absent', status: 'failed' }]);
  assert.equal((await recovered['outbox:send']({ id: 'uncertain', retry: true })).status, 'checking');
  assert.equal(requests.length, 0);
  recovered['outbox:remove']({ id: 'uncertain' });
  assert.equal((await recovered['outbox:send']({ id: 'absent' })).status, 'failed');
  assert.equal((await recovered['outbox:send']({ id: 'absent', retry: true })).status, 'sent');
  assert.deepEqual(requests.map(({ triggerMessageId }) => triggerMessageId), ['absent']);
  assert.deepEqual(recovered['outbox:list'](), []);
});

test('U-111 an earlier draft only blocks overlapping recipients in the same group', async t=>{
  const calls=[];
  const routes=profile(t).open({sendChat:async item=>calls.push(item.employeeId)});
  for (const [id,targets] of [['first',['writer']],['second',['reviewer']],['third',['writer','reviewer']]]) {
    routes['outbox:save']({id,item:{...draft,targets}});
  }
  assert.equal((await routes['outbox:send']({id:'second'})).status,'sent');
  assert.equal((await routes['outbox:send']({id:'third'})).status,'blocked');
  assert.deepEqual(calls,['reviewer']);
});

test('U-140 · pause survives restart, swaps and edit preserve trigger, targets and attachments',async t=>{
  const workspace=profile(t), routes=workspace.open(), sent=[];
  for (const id of ['a','b']) routes['outbox:save']({id,item:{...draft,text:id}});
  routes['outbox:pause']({roomId:'project',paused:true});
  routes['outbox:change']({id:'b',text:'只看华东'});
  routes['outbox:change']({id:'b',swap:'a'});
  const next=workspace.open({sendChat:payload=>sent.push(payload)});
  assert.deepEqual(next['outbox:list']().map(row=>row.id),['b','a']);
  assert.equal((await next['outbox:send']({id:'b'})).status,'paused');
  assert.equal(next['draft:read']({roomId:'project'}).paused,true);
  next['outbox:pause']({roomId:'project',paused:false});
  assert.equal((await next['outbox:send']({id:'a'})).status,'blocked');
  await next['outbox:send']({id:'b'});
  await next['outbox:send']({id:'a'});
  assert.deepEqual(sent.map(row=>[row.triggerMessageId,row.text]),[['b','只看华东'],['a','a']]);
  assert.deepEqual(sent[0].employeeIds,draft.targets);
  assert.deepEqual(sent[0].attachments,[{id:'budget'}]);
  assert.deepEqual(sent[0].replyTo,{messageId:'source'});
});

test('U-140/143 · steering a selected image obtains a single claim; lost reply is reconciled by trigger',async t=>{
  const workspace=profile(t), seen=[];
  const vision={employeeId:'writer',accountId:'model',modelId:'vision',baseUrl:'https://example.invalid'};
  const item={...draft,targets:['writer'],attachments:[{id:'img',name:'图.png',kind:'image'}],vision};
  const routes=workspace.open({
    inspectSubmission:({steering,triggerMessageId})=>({status:steering && seen.includes(triggerMessageId)?'accepted':'absent'}),
    steerChat:async payload=>{
      seen.push(payload.triggerMessageId);
      assert.deepEqual(payload.vision,vision);
      assert.deepEqual(payload.attachments,[{id:'img'}]);
      assert.equal(payload.runId,'run');
      throw new Error('transport interrupted');
    },
  });
  for (const id of ['first','second']) routes['outbox:save'](validateSchema({id,item},OUTBOX_SCHEMAS['outbox:save']));
  const invoke=()=>routes['outbox:steer']({id:'second',runId:'run'});
  const [a,b]=await Promise.all([invoke(),invoke()]);
  assert.equal(a.status,'sent'); assert.equal(b.status,'sending');
  assert.deepEqual(seen,['second']);
  assert.equal((await invoke()).status,'removed');
  assert.deepEqual(routes['outbox:list']().map(row=>row.id),['first']);
});

test('U-143 · draft storage scopes profiles and rooms and rechecks access before restoration',t=>{
  const workspace=profile(t), other=profile(t), roomId='project';
  const value={text:'草稿',attachments:draft.attachments,target:'writer',replyTo:'source',sendOriginal:false};
  workspace.open()['draft:save'](validateSchema({roomId,draft:value},OUTBOX_SCHEMAS['draft:save']));
  assert.equal(other.open()['draft:read']({roomId}).draft,undefined);
  assert.equal(workspace.open()['draft:read']({roomId:'other'}).draft,undefined);
  assert.deepEqual(workspace.open()['draft:read']({roomId}).draft,value);
  assert.equal(workspace.open({restoreDraft:()=>undefined})['draft:read']({roomId}).draft,undefined);
  workspace.open()['draft:save']({roomId});
  assert.equal(workspace.open()['draft:read']({roomId}).draft,undefined);
});

test('U-140 · stop interrupts asynchronous preparation before publication and dragging preserves untouched order',async t=>{
  let release, delivered=false;
  const ready=new Promise(resolve=>{release=resolve;});
  const routes=profile(t).open({sendChat:async (_payload,checkPaused)=>{
    await ready;
    checkPaused();
    delivered=true;
  }});
  for (const id of ['a','b','c']) routes['outbox:save']({id,item:draft});
  routes['outbox:change']({id:'c',swap:'a'});
  assert.deepEqual(routes['outbox:list']().map(row=>row.id),['c','a','b']);
  const sending=routes['outbox:send']({id:'c'});
  routes['outbox:pause']({roomId:'project',paused:true});
  release();
  assert.equal((await sending).status,'paused');
  assert.equal(delivered,false);
  assert.equal(routes['outbox:list']()[0].status,'pending');
});

test('U-140 · a recipient stop during preparation does not release a mixed-recipient draft or pause independent work',async t=>{
  const f=profile(t), sent=[];
  let proceed;
  const gate=new Promise(resolve=>{proceed=resolve;});
  const routes=f.open({sendChat:async(payload,checkPaused)=>{
    if (payload.triggerMessageId==='mixed') await gate;
    checkPaused();
    sent.push(payload.triggerMessageId);
  }});
  for (const [id,targets] of [['mixed',['writer','reviewer']],['independent',['designer']]])
    routes['outbox:save']({id,item:{...draft,targets}});
  const sending=routes['outbox:send']({id:'mixed'});
  routes['outbox:pause'](validateSchema({roomId:'project',paused:true,targets:['writer']},DESKTOP_SCHEMAS['outbox:pause']));
  assert.equal((await routes['outbox:send']({id:'independent'})).status,'sent');
  proceed();
  assert.equal((await sending).status,'paused');
  assert.equal((await f.open()['outbox:send']({id:'mixed'})).status,'paused');
  assert.deepEqual(sent,['independent']);
  assert.deepEqual(routes['outbox:list']()[0].item.targets,['writer','reviewer']);
  routes['outbox:pause']({roomId:'project',paused:false});
  assert.equal((await routes['outbox:send']({id:'mixed'})).status,'sent');
  assert.deepEqual(sent,['independent','mixed']);
});
