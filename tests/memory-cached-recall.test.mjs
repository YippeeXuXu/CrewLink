import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../packages/runtime/knowledge-store.mjs';

const actor = {kind:'local-owner',callerId:'owner'};
const ctx = {actor,employeeId:'sales',roomId:'private:local-owner:owner:sales'};
async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(),'crewlink-memory-'));
  const requests = [];
  let now = 0, hold;
  const open = () => new KnowledgeStore({dataDir,workspaceStore:{getUserProfile:()=>({})},now:()=>++now});
  let store = open();
  const db = new DatabaseSync(join(dataDir,'knowledge.sqlite'),{readOnly:true});
  const server = createServer(async(req,res)=>{
    let body = '';
    for await (const chunk of req) body += chunk;
    const {input} = JSON.parse(body);
    requests.push(input);
    const respond = () => res.end(JSON.stringify({data:input.map((value,index)=>({
      index, embedding:/火箭|launch/.test(value) ? [0.1,0.9] : [1,0],
    })).reverse()}));
    if (hold) { hold(respond); hold = null; }
    else respond();
  });
  t.after(()=>{
    store.close(); db.close();
    server.closeAllConnections(); server.close();
    rmSync(dataDir,{recursive:true,force:true});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const configure = model => store.semantic.configure({enabled:true,port:server.address().port,model},actor);
  await configure('example-v1');
  requests.length = 0;
  const context = (text='launch') => store.context(ctx,[],text,false);
  return {
    get store(){return store;},requests,configure,context,
    status:()=>store.semantic.read(actor),
    save:title=>store.save({scope:'company',title,text:title+'资料'},actor),
    run:async ()=>(await context().augment(new AbortController().signal)).references,
    hold:()=>new Promise(resolve=>{hold=resolve;}),
    reopen(){store.close();store=open();},
    count:()=>db.prepare('SELECT count(*) AS n FROM knowledge_embeddings').get().n,
  };
}

test('all scoped candidates are embedded in batches once across restarts, then only new revisions are sent',async t=>{
  const f = await fixture(t);
  f.save('排除在外');
  const target = f.save('火箭');
  for (let i=0;i<255;i++) f.save('样例'+i);
  assert.deepEqual((await f.run()).map(r=>r.id),[target.id]);
  assert.equal(f.requests[0].length,257);
  assert.deepEqual(f.requests[1],['排除在外\n排除在外资料']);
  assert.equal(f.status().cachedEntries,257);
  f.reopen();
  assert.deepEqual((await f.run()).map(r=>r.id),[target.id]);
  assert.deepEqual(f.requests[2],['launch']);
  const updated = f.store.save({entryId:target.id,expectedRevision:1,title:'火箭',text:'新品'},actor);
  assert.equal(f.status().cachedEntries,256);
  assert.deepEqual((await f.run()).map(row=>row.revision),[2]);
  assert.deepEqual(f.requests[3],['launch','火箭\n新品']);
  f.store.forget({entryId:updated.id,expectedRevision:2},actor);
  assert.equal(f.count(),256);
  await f.configure('example-v2');
  assert.equal(f.status().cachedEntries,0);
  await f.run();
  assert.equal(f.requests.at(-1).length,257);
  await f.store.semantic.configure({enabled:false},actor);
  assert.equal(f.count(),0);
  assert.equal(f.context().augment,undefined);
});

test('late embeddings do not recreate forgotten or edited entries, and disabling cancels outstanding reads',async t=>{
  const f = await fixture(t);
  const a = f.save('火箭甲'), b = f.save('火箭乙');
  const pending = f.hold(), call = f.run();
  const respond = await pending;
  assert.deepEqual(await f.run(),[]);
  f.store.forget({entryId:a.id,expectedRevision:1},actor);
  f.store.save({entryId:b.id,expectedRevision:1,title:'已调整',text:'第三版'},actor);
  respond();
  assert.deepEqual(await call,[]);
  assert.equal(f.count(),0);
  const next = f.hold(), retry = f.run();
  await next;
  await f.store.semantic.configure({enabled:false},actor);
  assert.deepEqual(await retry,[]);
  assert.equal(f.count(),0);
});

test('a stalled loopback endpoint falls back after 5 seconds and leaves lexical results available',async t=>{
  const f = await fixture(t);
  f.save('差旅费用'); f.save('火箭');
  const context = f.context('预算');
  assert.match(context.context,/差旅费用/);
  const pending = f.hold();
  const start = performance.now();
  const result = context.augment(new AbortController().signal);
  await pending;
  assert.deepEqual((await result).materials,context.materials);
  const elapsed = performance.now()-start;
  assert.ok(elapsed>=4900 && elapsed<6500,'elapsed '+elapsed);
  assert.equal(f.status().status,'fallback');
  assert.equal(f.count(),0);
  assert.match(context.context,/差旅费用/);
  assert.equal((await f.run()).length,1);
  assert.equal(f.status().status,'ready');
});

test('older knowledge and the tail of a long entry participate in semantic ranking after a restart',async t=>{
  const f=await fixture(t);
  const target=f.store.save({scope:'company',title:'旧计划',text:'甲'.repeat(2200)+'火箭'},actor);
  for(let n=0;n<257;n++) f.save('近期资料'+n);
  assert.deepEqual((await f.run()).map(row=>row.id),[target.id]);
  assert.deepEqual(f.status().coverage,{checked:258,total:258});
  f.reopen();
  assert.deepEqual((await f.run()).map(row=>row.id),[target.id]);
  assert.deepEqual(f.requests.at(-1),['launch']);
});
