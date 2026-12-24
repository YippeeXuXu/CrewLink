import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait, setImmediate as nextTick } from 'node:timers/promises';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createDesktopService, DESKTOP_ACTOR as owner } from '../electron/desktop-service.mjs';
import { reduceRunEvent } from '../apps/desktop/chat-state.js';

function fixture(t, options) {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-stream-'));
  const runtime = createCrewLinkRuntime({ dataDir, streamRetryBaseMs:0, ...options });
  runtime.initialize(owner);
  const store = runtime.workspaceStore;
  const account = store.saveProviderAccount({ vendor:'magpie', manualModels:['writer'] }, owner);
  store.setDefaultModelConfig({ providerAccountId:account.id, modelId:'writer', reasoningEffort:'off' }, owner);
  const db = new DatabaseSync(join(dataDir,'usage.sqlite'), {readOnly:true});
  const pending = () => db.prepare('SELECT count(*) AS n FROM usage_attempts WHERE pending=1').get().n;
  const events = [];
  runtime.engine.subscribe(owner, event => events.push(event));
  t.after(async () => { db.close(); await runtime.close(); rmSync(dataDir, {recursive:true, force:true}); });
  return { runtime, store, dataDir, engine:runtime.engine, pending, events };
}

function reply(model, stream, text, call) {
  const message = {role:'assistant', model:model.id, provider:model.provider, api:model.api, timestamp:Date.now(),
    usage:{input:7, output:2, cacheRead:0, cacheWrite:0, totalTokens:9}, stopReason:call ? 'toolUse' : 'stop',
    content:call ? [call] : [{type:'text',text}]};
  if (text) stream.push({type:'text_delta', delta:text, partial:message});
  stream.push({type:'done',reason:message.stopReason,message});
  return stream;
}
const write = (id, relPath) => ({type:'toolCall',id,name:'write_project_file',arguments:{relPath,text:'只写一次'}});

test('U-120 · five idle retries keep a completed non-idempotent write and discard late text and tool calls', {timeout:10000}, async t => {
  const requests = [], signals = [], streams = [];
  const {runtime, store, engine, pending, events, dataDir} = fixture(t, {
    streamIdleTimeoutMs:25,
    streamFn(model, context, options) {
      requests.push(structuredClone(context.messages));
      signals.push(options.signal);
      const stream = new AssistantMessageEventStream();
      streams.push(stream);
      if (requests.length === 1) return reply(model,stream,'',write('once','记录.txt'));
      if (requests.length === 2) return new Promise(() => {}); // Stuck before the stream object exists.
      if (requests.length === 7) return reply(model,stream,'已写好');
      stream.push({type:'start',partial:{}});
      stream.push({type:'text_delta',delta:''});
      if (requests.length === 4) stream.push({type:'thinking_delta',delta:'未完成的思考'});
      if (requests.length === 5) stream.push({type:'text_delta',delta:'已废弃的前缀'});
      if (requests.length === 6) stream.push({type:'toolcall_delta',delta:'{"relPath":"额外.txt"'});
      return stream; // Ignore cancellation deliberately.
    },
  });
  const service = createDesktopService({runtime,dataDir});
  let live = {}, winningText;
  service.subscribe(event => {
    live = reduceRunEvent(live,event);
    if (event.type === 'text_delta' && event.delta === '已写好') winningText = live[event.runId].text;
  });
  const project = store.createProject({includeSteward:true, name:'执行一次'}, owner);
  store.updateEmployee('steward',{sandbox:'danger_full_access',approval:'never'},owner);
  try {
    const task = engine.startRun({projectId:project.id,text:'写入记录'},owner);
    const result = await task.completion;
    assert.equal(result.status,'committed');
    assert.equal(requests.length,7);
    for (const request of requests.slice(1)) {
      assert.equal(request.filter(row => row.role === 'toolResult' && row.toolCallId === 'once').length,1);
      assert.doesNotMatch(JSON.stringify(request),/已废弃的前缀|未完成的思考|额外\.txt/);
    }
    const retryEvents = events.filter(event => event.retry);
    assert.deepEqual(retryEvents.map(e=>e.detail), [1,2,3,4,5].map(n => '连接超时，正在重试 ('+n+'/5)…'));
    assert.equal(winningText,'已写好');
    assert.deepEqual(signals.map(s=>s.aborted),[false,true,true,true,true,true,false]);
    assert.equal(pending(),0);
    assert.deepEqual(runtime.usageLedger.listAttempts({runId:task.runId}).map(a=>a.outcome),
      ['succeeded', ...Array(5).fill('failed'), 'succeeded']);
    const count = events.length;
    reply({id:'writer'},streams[5],'',write('late','额外.txt'));
    await nextTick();
    assert.equal(events.length,count);
    assert.deepEqual(readdirSync(project.localDir).filter(x=>x.endsWith('.txt')),['记录.txt']);
    assert.equal(readFileSync(join(project.localDir,'记录.txt'),'utf8'),'只写一次');
    const calls = runtime.runLedger.getToolCalls(task.runId);
    assert.equal(calls.length,1);
    assert.equal(calls[0].idempotency,'non_idempotent');
    assert.equal(calls[0].outcome,'succeeded');
    const history = store.listMessages(project.id);
    assert.deepEqual(history.map(row=>row.role),['user','assistant']);
    assert.equal(history[1].text,'已写好');
    assert.doesNotMatch(JSON.stringify(history),/已废弃的前缀|未完成的思考|额外\.txt/);
  } finally { await service.close(); }
});

test('U-120 · Pi HTTP timeouts abort all six attempts and settle SQLite before each retry', {timeout:10000}, async t => {
  const signals = [], counts = [];
  const {engine, runtime, pending, events} = fixture(t, {
    streamIdleTimeoutMs:65,
    fetchFn(_url, init) {
      signals.push(init.signal);
      return new Promise(() => {});
    },
  });
  engine.subscribe(owner,event => { if (event.retry) counts.push(pending()); });
  const result = await engine.startRun({text:'上游无响应'},owner).completion;
  assert.equal(result.status,'failed');
  assert.equal(result.reason,'provider/retries-exhausted');
  assert.equal(signals.length,6);
  assert.ok(signals.every(signal => signal.aborted));
  assert.deepEqual(counts,[0,0,0,0,0]);
  assert.equal(pending(),0);
  const attempts = runtime.usageLedger.listAttempts();
  assert.equal(attempts.length,6);
  assert.equal(new Set(attempts.map(a=>a.attemptId)).size,6);
  assert.ok(attempts.every(a => a.outcome === 'failed' && a.inputTokens === null));
  assert.equal(events.at(-1).retries,5);
});

test('U-120 · valid thinking, text and tool deltas keep a long stream alive beyond its idle timeout', {timeout:10000}, async t => {
  let calls = 0;
  const {engine, pending, events} = fixture(t, {
    streamIdleTimeoutMs:450,
    streamFn(model, _request, options) {
      calls++;
      const stream = new AssistantMessageEventStream();
      void (async () => {
        for (const type of ['thinking_delta','text_delta','toolcall_delta']) {
          await wait(250);
          if (options.signal.aborted) return;
          stream.push({type,delta:'进行中'});
        }
        await wait(250);
        if (!options.signal.aborted) reply(model,stream,'已完成');
      })();
      return stream;
    },
  });
  assert.equal((await engine.startRun({text:'持续回答'},owner).completion).status,'committed');
  assert.equal(calls,1);
  assert.equal(pending(),0);
  assert.ok(!events.some(e=>e.retry));
});

test('U-120 · Pi HTTP 408/429/5xx, disconnected socket and truncated SSE retry in place with no extra SDK retries', async t => {
  const calls = [];
  const {engine, runtime, events, pending} = fixture(t, {
    fetchFn(_url, {body}) {
      calls.push(JSON.parse(body));
      if (calls.length <= 3) return new Response('private-provider-details',{status:[408,429,503][calls.length-1]});
      if (calls.length === 4) throw Object.assign(new Error('broken pipe'),{code:'EPIPE'});
      const chunk = {id:'chunk',choices:[{index:0,delta:{content:calls.length===5 ? '废弃' : '成功'},finish_reason:calls.length===5 ? null : 'stop'}]};
      return new Response('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    },
  });
  const result = await engine.startRun({text:'同一个问题'},owner).completion;
  assert.equal(result.status,'committed');
  assert.equal(calls.length,6);
  assert.match(JSON.stringify(calls[0].messages.at(-1)),/同一个问题/);
  for (const call of calls.slice(1)) assert.deepEqual(call.messages.at(-1),calls[0].messages.at(-1));
  assert.equal(events.filter(event=>event.retry).length,5);
  assert.doesNotMatch(JSON.stringify(events),/private-provider-details/);
  assert.equal(pending(),0);
  assert.equal(runtime.usageLedger.listAttempts().length,6);
});

for (const mode of ['stream','backoff']) test('U-120 · manual stop interrupts '+mode+' immediately', {timeout:5000}, async t => {
  const ready = Promise.withResolvers();
  let calls = 0, signal;
  const {engine, runtime, pending} = fixture(t, {
    streamRetryBaseMs:10000,
    streamFn(_model, _request, options) {
      calls++;
      signal = options.signal;
      if (mode === 'backoff') throw new TypeError('fetch failed');
      ready.resolve();
      return new AssistantMessageEventStream();
    },
  });
  engine.subscribe(owner,event => { if (event.retry) ready.resolve(); });
  const task = engine.startRun({text:'立即停止'},owner);
  await ready.promise;
  const started = performance.now();
  const result = await engine.cancelRun(task.runId,owner);
  const elapsed = performance.now()-started;
  t.diagnostic('停止耗时 '+elapsed.toFixed(1)+' ms');
  assert.ok(elapsed < 500);
  assert.equal(result.status,'cancelled');
  assert.equal(calls,1);
  if (mode === 'stream') assert.equal(signal.aborted,true);
  assert.equal(pending(),0);
  assert.equal(runtime.usageLedger.listAttempts().at(-1).outcome,mode === 'backoff' ? 'failed' : 'cancelled');
});

test('U-120 · cancelling a stalled Pi HTTP request closes its usage row before the stop call returns', {timeout:5000}, async t => {
  const started = Promise.withResolvers();
  const {engine, runtime, pending} = fixture(t, {
    fetchFn(_url, init) { started.resolve(init.signal); return new Promise(() => {}); },
  });
  const task = engine.startRun({text:'取消上游请求'},owner);
  const signal = await started.promise;
  assert.equal(pending(),1);
  const time = performance.now();
  const result = await engine.cancelRun(task.runId,owner);
  const elapsed = performance.now() - time;
  t.diagnostic('Pi HTTP 停止耗时 '+elapsed.toFixed(1)+' ms');
  assert.ok(elapsed < 500);
  assert.equal(result.status,'cancelled');
  assert.equal(signal.aborted,true);
  assert.equal(pending(),0);
  assert.deepEqual(runtime.usageLedger.listAttempts().map(row=>row.outcome),['cancelled']);
});

test('U-120 · isolated calls report overflow when the smallest request was rejected, even with a 503 wrapper', async t => {
  const prompts = [];
  const {engine,pending,runtime} = fixture(t, {
    streamFn(model,context) {
      prompts.push(context.messages[0].role);
      const stream = new AssistantMessageEventStream();
      stream.push({type:'error',reason:'error',error:{role:'assistant',model:model.id,content:[],stopReason:'error',
        errorMessage:'503 context_length_exceeded'}});
      return stream;
    },
  });
  await assert.rejects(engine.discuss({roomId:'private:local-owner:owner:steward',employeeId:'steward',
    text:'单独核对',history:[],messageIds:[]},owner),{code:'discussion/limit'});
  assert.deepEqual(prompts,['user']);
  assert.equal(pending(),0);
  assert.deepEqual(runtime.usageLedger.listAttempts().map(row=>row.outcome),['failed']);
});
