import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { companionAccess } from '../packages/runtime/companion-access.mjs';
import { ephemeral, connectKeys, relay, PAIR_MS } from '../packages/runtime/companion-protocol.mjs';
import { companionRoutes } from '../electron/companion-routes.mjs';
import { createDesktopService, DESKTOP_ACTOR as actor } from '../electron/desktop-service.mjs';
import { validateSchema, DESKTOP_SCHEMAS } from '../electron/ipc-router.mjs';
import { startCompanionRelay } from '../companion/main.mjs';

const roomId = 'private:local-owner:owner:writer';
const employeeId = 'writer';
const owner = 'local-owner:owner';
const until = async fn => {
  const deadline = Date.now() + 9000;
  do { const value = await fn(); if (value) return value; await delay(15); } while (Date.now() < deadline);
  assert.fail('Timed out waiting for companion exchange');
};
async function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-companion-')));
  const secretService = new Map();
  const requests = [];
  function streamFn(model, context) {
    requests.push(structuredClone(context.messages));
    const stream = new AssistantMessageEventStream();
    const message = { role:'assistant', content:[{ type:'text', text:'已经收到，请查看今日进展。' }], model:model.id, api:model.api,
      provider:model.provider, timestamp:Date.now(), usage:{input:10,output:3,cacheRead:0,cacheWrite:0,totalTokens:13}, stopReason:'stop' };
    queueMicrotask(() => { stream.push({ type:'start', partial:message }); stream.push({ type:'done', reason:'stop', message }); });
    return stream;
  }
  const runtime = createCrewLinkRuntime({ dataDir:root, rootDir:root, secretService, streamFn, ocr:async () => '合成图片',
    fetchFn:async () => { throw new Error('external access disabled'); } });
  const desktop = createDesktopService({ runtime, dataDir:root, secretService });
  const store = runtime.workspaceStore;
  store.createEmployee({ id:employeeId, name:'小唐' }, actor);
  const options = { runtime, actor, redact:desktop.publicValue, interval:10,
    sendChat:input => desktop.handlers['chat:send'](input), stageImage:input => desktop.handlers['chat:stageImageBytes'](input) };
  let time = Date.now();
  const routes = companionRoutes({ ...options, now:() => time });
  const invoke = (name, input = {}) => {
    const channel = 'companion:' + name;
    validateSchema(input, DESKTOP_SCHEMAS[channel]);
    return routes.handlers[channel](input);
  };
  t.after(async () => { routes.close(); await desktop.close(); await runtime.close(); rmSync(root, { recursive:true, force:true }); });
  return { runtime, desktop, store, options, invoke, requests, advance:ms => { time += ms; } };
}

async function joinPhone(url, code) {
  const phone = await ephemeral();
  const reply = await relay(url, { action:'join', code, key:phone.key });
  const keys = await connectKeys(phone, reply.peer, code, true);
  const sync = packet => relay(url, { action:'sync', handle:reply.handle, packet });
  async function call(input) {
    const packet = await keys.seal(input);
    const sent = await sync(packet);
    const answer = sent.packet ?? await until(async () => (await sync()).packet);
    return keys.open(answer);
  }
  return { keys, sync, call };
}

test('mobile pairing accepts secure origins only and exposes neither service state nor data before manual confirmation', async t => {
  const { invoke, advance, store, desktop } = await setup(t);
  assert.equal(desktop.handlers['companion:status']().phase, 'off');
  for (const url of ['http://example.com','https://user@invalid.example','https://example.com?token=a','file:///tmp','https://example.com/path']) {
    assert.throws(() => invoke('start', { url, employeeId }), /invalid-payload/);
  }
  assert.throws(() => invoke('start', { url:'https://example.com', employeeId:'peer:partner' }), /invalid-payload/);
  assert.throws(() => invoke('status', { actor }), /invalid-payload/);
  await assert.rejects(startCompanionRelay({ host:'0.0.0.0', publicUrl:'https://example.com' }), /Invalid request/);
  const server = await startCompanionRelay();
  t.after(() => server.close());
  const { url } = server;
  const state = await invoke('start', { url, employeeId });
  assert.equal(state.phase, 'waiting');
  assert.equal(state.handle, undefined);
  const phone = await joinPhone(url, state.code);
  await assert.rejects(joinPhone(url, state.code), /ended/);
  const packet = await phone.keys.seal({ action:'send', text:'不应执行' });
  assert.equal((await phone.sync(packet)).packet, undefined);
  await until(() => invoke('status').phase === 'verify');
  assert.doesNotMatch(JSON.stringify(invoke('status')), /verification|key|handle|code/);
  assert.equal(store.listMessages(roomId).length, 0);
  assert.throws(() => invoke('confirm', { verification:phone.keys.verification === '00000000' ? '11111111' : '00000000' }), /mismatch/);
  assert.equal(invoke('status').phase, 'off');
  assert.equal(store.listMessages(roomId).length, 0);
  await invoke('start', { url, employeeId });
  advance(PAIR_MS + 1);
  assert.equal(invoke('status').reason, 'expired');
});

test('encrypted phone send uses the real private chat, image staging and response, retries do not execute twice, disconnect revokes', async t => {
  const { invoke, store, runtime, requests } = await setup(t);
  const account = runtime.providerRegistry.saveAccount({vendor:'custom',label:'看图测试',baseUrl:'http://127.0.0.1:3456/v1',manualModels:['vision']},actor);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'vision',reasoningEffort:'off'},actor);
  store.updateEmployee(employeeId,{sandbox:'danger_full_access',approval:'never'},actor);
  const server = await startCompanionRelay();
  t.after(() => server.close());
  const { url } = server;
  const start = await invoke('start', { url, employeeId });
  const phone = await joinPhone(url, start.code);
  await until(() => invoke('status').phase === 'verify');
  assert.equal(invoke('confirm', { verification:phone.keys.verification }).phase, 'connected');
  assert.equal((await phone.call({ action:'state' })).value.name, '小唐');
  assert.equal((await phone.call({ action:'send', projectId:'unauthorized', text:'跨项目' })).ok, false);
  const packet = await phone.keys.seal({ action:'send', text:'整理本周工作', photo:'/9j/4AAQ/9k=' });
  assert.ok(!JSON.stringify(packet).includes('整理本周工作'));
  await phone.sync(packet);
  const response = await until(async () => (await phone.sync()).packet);
  assert.deepEqual((await phone.sync(packet)).packet, response);
  assert.equal((await phone.keys.open(response)).value.accepted, true);
  await assert.rejects(phone.keys.open(response), /invalid/);
  await until(() => store.listMessages(roomId).length === 2);
  const {assignment,toolNames}=store.listMessages(roomId).at(-1).contextTrace;
  assert.equal(assignment,'external');
  assert.ok(!toolNames.some(name=>['run_shell','read_local_file','write_local_file'].includes(name)));
  const blocks = requests.flat().filter(m=>m.role==='user').flatMap(m=>m.content);
  assert.deepEqual(blocks.filter(b=>b.type==='image').map(b=>b.data),['/9j/4AAQ/9k=']);
  assert.doesNotMatch(JSON.stringify(blocks),/合成图片/);
  const result = (await phone.call({ action:'state' })).value;
  assert.deepEqual(result.messages.map(m => m.text), ['整理本周工作','已经收到，请查看今日进展。']);
  assert.doesNotMatch(JSON.stringify(result), /合成图片|ocrText|prompt|dataBase64|runId|provider|roomId|triggerMessageId/);
  const long='甲'.repeat(510000)+'末尾';
  store.appendMessage({roomId,text:long,role:'user',audience:[owner]},actor);
  let page=await phone.call({action:'state'});
  assert.ok(page.next);
  let body=page.chunk;
  while (page.next) {
    page=await phone.call({action:'moreState',offset:page.next});
    body+=page.chunk;
  }
  assert.equal(JSON.parse(body).value.messages.at(-1).text,long);
  assert.equal((await phone.call({action:'moreState',offset:0})).ok,false);
  invoke('stop');
  await until(async () => { try { await phone.sync(); return false; } catch { return true; } });
  assert.equal(invoke('status').phase, 'off');
});

test('mobile cards and reports are bound to an active local employee and a live owner-visible private room', async t => {
  const { options, runtime, store } = await setup(t);
  const phone = companionAccess(options, employeeId, () => true);
  const ctx = { actor, employeeId, roomId, origin:'origin' };
  store.appendMessage({ messageId:'origin', roomId, text:'整理 /Users/fake/secret', role:'user', audience:[owner], visibilityScope:'owner_only' }, actor);
  store.appendMessage({ roomId, text:'另一位私有内容', role:'user', audience:['nobody'], visibilityScope:'owner_only' }, actor);
  ctx.runId = runtime.runLedger.recordAccepted({ roomId, employeePrincipalId:'local:writer', triggerMessageId:'origin' }).runId;
  store.appendMessage({roomId,role:'assistant',text:'已交付周报',runId:ctx.runId,audience:[owner,'local:writer'],
    process:[{toolName:'write_local_file',outcome:'succeeded',fileReceipt:{id:'example',name:'周报.xlsx'}}]},
    {kind:'local-employee',callerId:'runtime',employeeId});
  const choices = { question:'要哪种样式？', options:[{ id:'first', label:'简洁' },{ id:'second', label:'详细' }] };
  const pending = runtime.interactions.ask(choices, ctx);
  pending.catch(() => {});
  const remote = runtime.interactions.ask({ ...choices, question:'隐藏问题' }, { ...ctx, roomId:'partner' });
  remote.catch(() => {});
  const remoteId = runtime.interactions.list()[1].id;
  const approval = { employeeId, runId:ctx.runId, projectId:roomId, resource:'示例资料', operation:'web_read', callId:'call' };
  const request = runtime.approvalGateway.requestApproval(approval, actor, { signal:new AbortController().signal });
  const partner = runtime.approvalGateway.requestApproval({ ...approval, callId:'other' },
    { kind:'peer-employee', nodeId:'1'.repeat(64), callerId:'fixture', employeeId }, { signal:new AbortController().signal });
  const data = await phone.dispatch({ action:'state' });
  assert.equal(data.questions.length, 1);
  assert.deepEqual(data.approvals.map(row => row.id), [request.id]);
  assert.deepEqual(data.report,{replies:1,delivered:1});
  assert.ok(!('work' in data));
  assert.doesNotMatch(JSON.stringify(data), /隐藏问题|另一位私有内容|Users|secret/);
  await assert.rejects(phone.dispatch({ action:'answer', id:remoteId, indices:[0], text:'' }));
  await assert.rejects(phone.dispatch({ action:'decide', id:partner.id, accept:true }));
  await assert.rejects(phone.dispatch({ action:'decide', id:request.id, accept:true, decision:'approve_project' }));
  await phone.dispatch({ action:'decide', id:request.id, accept:true });
  assert.equal(runtime.approvalGateway.listActiveGrants()[0].scope, 'approve_once');
  for (const [operation,display] of [['local_read',{directories:['/private/only-here']}],
    ['local_task',{commandInfo:{line:'private-command'}}],['local_command',{commandInfo:{line:'private-command'}}]]) {
    const blocked=runtime.approvalGateway.requestApproval({...approval,operation,callId:operation},actor,
      {signal:new AbortController().signal,display});
    const state=await phone.dispatch({action:'state'});
    const card=state.approvals.find(row=>row.id===blocked.id);
    if (operation==='local_command') assert.equal(card,undefined);
    else assert.equal(card.canApprove,false);
    assert.doesNotMatch(JSON.stringify(state),/only-here|private-command/);
    await assert.rejects(phone.dispatch({action:'decide',id:blocked.id,accept:true}));
    await runtime.approvalGateway.decideApproval(blocked.id,actor,'deny');
  }
  const answer = { action:'answer', id:data.questions[0].id, indices:[1], text:'' };
  await phone.dispatch(answer);
  assert.deepEqual(await pending, { selectedIds:['second'], customText:'' });
  await assert.rejects(phone.dispatch(answer));
  const batch = runtime.interactions.ask({ questions:[choices, { ...choices, recommended:'second' }] }, ctx);
  const [card] = (await phone.dispatch({action:'state'})).questions;
  assert.ok(card.questions[1].options[1].recommended);
  await phone.dispatch({ action:'answer', id:card.id, answers:[{indices:[0],text:''},{indices:[1],text:''}] });
  assert.deepEqual((await batch).answers.map(row=>row.selectedIds), [['first'],['second']]);
  store.updateEmployee(employeeId, { status:'disabled' }, actor);
  await assert.rejects(phone.dispatch({ action:'state' }));
});

test('tampered or reflected packets fail and revoked photo uploads cannot trigger a delayed assignment', async t => {
  const local = await ephemeral(), peer = await ephemeral();
  const desk = await connectKeys(local, peer.key, '91001234', false);
  const phone = await connectKeys(peer, local.key, '91001234', true);
  assert.equal(desk.verification, phone.verification);
  const packet = await phone.seal({ action:'state' });
  await assert.rejects(phone.open(packet));
  await assert.rejects(desk.open({ ...packet, data:(packet.data[0] === 'A' ? 'B' : 'A') + packet.data.slice(1) }));
  assert.deepEqual(await desk.open(packet), { action:'state' });
  const { options } = await setup(t);
  let live = true, count = 0;
  const access = companionAccess({ ...options, sendChat:() => count++, stageImage:async () => {
    live = false; return { roomId, id:'test' };
  } }, employeeId, () => live);
  await assert.rejects(access.dispatch({ action:'send', text:'已撤销', photo:'/9j/4AAQ/9k=' }));
  assert.equal(count, 0);
});

test('mobile history pages keep the oldest message, long answers and every pending question', async t=>{
  const {store,options,runtime}=await setup(t);
  const phone=companionAccess(options,employeeId,()=>true);
  const text='甲'.repeat(64001)+'末尾';
  for(let n=0;n<13;n++) store.appendMessage({messageId:'entry'+n,roomId,text:n?'消息'+n:text,role:'user',audience:[owner]},actor);
  const ctx={actor,employeeId,roomId,runId:runtime.runLedger.recordAccepted({
    roomId,employeePrincipalId:'local:writer',triggerMessageId:'entry0',
  }).runId};
  const question={question:text,options:Array.from({length:13},(_,n)=>({id:'option'+n,label:'选项'+n}))};
  const pending=Array.from({length:9},()=>runtime.interactions.ask({questions:Array(13).fill(question)},ctx));
  for(const waiter of pending) waiter.catch(()=>{});
  const newest=await phone.dispatch({action:'state'});
  assert.equal(newest.messages.length,12);
  assert.equal(newest.before,1);
  assert.equal(newest.questions.length,9);
  assert.equal(newest.questions[8].questions[12].question,text);
  const oldest=await phone.dispatch({action:'state',before:newest.before});
  assert.equal(oldest.messages[0].text,text);
  assert.equal(oldest.before,undefined);
  const id=newest.questions.at(-1).id;
  await assert.rejects(phone.dispatch({action:'answer',id,answers:[{indices:[12],text}]}));
  await phone.dispatch({action:'answer',id,answers:Array.from({length:13},()=>({indices:[12],text}))});
  assert.deepEqual((await pending.at(-1)).answers.at(-1),{selectedIds:['option12'],customText:text});
});
