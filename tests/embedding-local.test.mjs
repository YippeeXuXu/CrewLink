import test from 'node:test';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { LOCAL_MODEL, embedLocalTexts, localSegments, localVectors, missingModelFiles, resetLocalCache } from '../packages/memory/embedding-local.js';
import { pickRecall } from '../packages/memory/recall-pure.js';

const files = ['config.json','tokenizer_config.json','special_tokens_map.json','tokenizer.json','onnx/model_quantized.onnx'];
function model(t) {
  const dir = mkdtempSync(join(tmpdir(), 'crewlink-model-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  mkdirSync(join(dir, LOCAL_MODEL, 'onnx'), {recursive:true});
  for (const file of files) writeFileSync(join(dir, LOCAL_MODEL, file), 'x');
  return dir;
}

test('bundled model validation rejects every missing or empty asset', t => {
  const dir = model(t);
  assert.deepEqual(missingModelFiles(dir), []);
  for (const file of files) {
    const path = join(dir, LOCAL_MODEL, file);
    rmSync(path);
    assert.deepEqual(missingModelFiles(dir), [file]);
    writeFileSync(path, '');
    assert.deepEqual(missingModelFiles(dir), [file]);
    assert.equal(localVectors(dir), undefined);
    writeFileSync(path, 'x');
  }
});

test('a rejected extractor is retried with the same settings', async t => {
  const modelDir = model(t), runtimeDir = join(modelDir, 'runtime');
  const pkg = join(runtimeDir, '@huggingface/transformers');
  mkdirSync(join(pkg,'dist'), {recursive:true});
  writeFileSync(join(pkg,'package.json'), '{}');
  writeFileSync(join(pkg,'dist/transformers.node.mjs'), `
    export const env = {};
    let attempts = 0;
    export function pipeline() {
      if (!attempts++) throw Error('temporary failure');
      return () => ({data:[1,0],dims:[1,2]});
    }`);
  const embed = () => embedLocalTexts({modelDir,runtimeDir}, ['查询']);
  await assert.rejects(embed(), /temporary failure/);
  assert.deepEqual(await embed(), [[1,0]]);
});

test('idle disposal waits for all in-flight embeddings, reuses warm sessions and reloads on demand', async t => {
  const modelDir = model(t), runtimeDir = join(modelDir,'runtime');
  const pkg = join(runtimeDir,'@huggingface/transformers'), entry = join(pkg,'dist/transformers.node.mjs');
  mkdirSync(join(pkg,'dist'),{recursive:true});
  writeFileSync(join(pkg,'package.json'),'{}');
  writeFileSync(entry,`
    export const env = {}, gate = Promise.withResolvers();
    export let loads = 0, disposals = 0;
    export function pipeline() {
      loads++;
      const infer = async input => {
        if (input === '慢') await gate.promise;
        return {data:[1,0],dims:[1,2]};
      };
      infer.dispose = () => disposals++;
      return infer;
    }`);
  const adapter = await import(entry);
  t.after(resetLocalCache);
  t.mock.timers.enable({apis:['setTimeout']});
  const embed = text => embedLocalTexts({modelDir,runtimeDir,idleMs:100},[text]);
  const slow = embed('慢');
  await embed('快');
  t.mock.timers.tick(150);
  await Promise.resolve();
  assert.equal(adapter.disposals,0);
  adapter.gate.resolve();
  await slow;
  t.mock.timers.tick(90);
  await embed('复用');
  t.mock.timers.tick(90);
  assert.equal(adapter.loads,1);
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(adapter.disposals,1);
  assert.deepEqual(await embed('重载'),[[1,0]]);
  assert.equal(adapter.loads,2);
});

// Observe actual forks without adding a test hook to the session API.
function watchWorkers(t) {
  const workers = [], created = channel('child_process');
  const capture = ({ process: child }) => workers.push(child);
  created.subscribe(capture);
  t.after(async () => {
    created.unsubscribe(capture);
    await resetLocalCache();
    for (const child of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
  return workers;
}

async function workerExit(child) {
  child.ref(); // The production worker and its idle timer deliberately don't keep the parent alive.
  const [code, signal] = await once(child, 'exit', { signal: AbortSignal.timeout(5000) });
  assert.notEqual(signal, 'SIGABRT');
  if (process.platform !== 'win32') assert.deepEqual([code, signal], [null, 'SIGKILL']);
}

test('bundled worker is killed on idle and cold starts with identical 384-dimensional vectors', async t => {
  // Running this test under CrewLink with ELECTRON_RUN_AS_NODE=1 also checks macOS crash reports.
  const macApp = process.platform === 'darwin' && process.execPath.endsWith('/CrewLink.app/Contents/MacOS/CrewLink');
  const modelDir = macApp ? join(dirname(process.execPath), '../Resources/models/embedding')
    : fileURLToPath(new URL('../.cache/bundled-embedding/', import.meta.url));
  if (!macApp && missingModelFiles(modelDir).length) return t.skip('Run node scripts/fetch-bundled-embedding.mjs for the offline model');
  const reports = () => readdirSync(join(homedir(), 'Library/Logs/DiagnosticReports')).filter(name => /^CrewLink-.*\.ips$/.test(name));
  const before = macApp && new Set(reports());
  const workers = watchWorkers(t);
  let first;
  for (let round = 0; round < 3; round++) {
    const [vector] = await embedLocalTexts({ modelDir, idleMs: 50 }, ['离线检索']);
    assert.equal(workers.length, round + 1);
    assert.equal(vector.length, 384);
    assert.ok(vector.every(Number.isFinite) && vector.some(Boolean));
    first ??= vector;
    assert.deepEqual(vector, first);
    await workerExit(workers[round]);
    assert.equal(workers[round].killed, true);
  }
  if (macApp) {
    await wait(5000); // CrashReporter writes asynchronously.
    assert.deepEqual(reports().filter(name => !before.has(name)), []);
  }
});

test('disconnect rejects pending embeddings, stops the worker and permits a new fork', async t => {
  const workers = watchWorkers(t);
  const settings = { modelDir: '' };
  const embed = () => assert.rejects(embedLocalTexts(settings, ['查询']), /worker unavailable/);
  const jobs = [embed(), embed()];
  const [child] = workers;
  const exited = workerExit(child);
  await once(child, 'spawn');
  child.disconnect();
  await Promise.all([...jobs, exited]);
  assert.equal(child.killed, false);
  const retry = embed();
  assert.equal(workers.length, 2);
  await Promise.all([retry, workerExit(workers[1])]);
  assert.equal(workers[1].killed, true);
});

test('three concurrent searches share query and segment jobs, ranking the best matching window', async t => {
  const inputs = [];
  const infer = async (_, batch) => {
    inputs.push(...batch);
    return batch.map(text => /菜谱|排骨/.test(text) ? [1,0] : [0,1]);
  };
  const embed = localVectors(model(t), {infer});
  const rows = ['公司成本报表','红烧排骨'].map((tail,id) => ({id, text:'甲'.repeat(170) + tail, visibilityScope:'room_public'}));
  const results = await Promise.all([1,2,3].map(() => embed('菜谱',rows)));
  assert.equal(inputs.length,4);
  assert.equal(new Set(inputs).size,4);
  for (const result of results) assert.deepEqual(pickRecall({query:'菜谱',...result}).map(row => row.id),[1]);
  assert.ok(rows.every(row => embed.has(row.text)));
  const long = localSegments('😀'.repeat(10_000)+'末尾');
  assert.equal(long.length,64);
  assert.ok(long.at(-1).endsWith('末尾') && long.every(part => part.isWellFormed()));
});

test('indexing bounds each turn, evicts least recently used vectors and keeps warm hits on timeout', async t => {
  const dir = model(t), infer = async (_, keys) => keys.map(() => [1,0]);
  const rows = Array.from({length:80},(_, i) => ({text:'资料'+i}));
  const index = localVectors(dir,{infer});
  await index('查询',rows);
  assert.equal(rows.filter(row => index.has(row.text)).length,64);
  const wait = Promise.withResolvers();
  const small = localVectors(dir,{capacity:3,budgetMs:10,infer:(_,keys) => keys.includes('慢') ? wait.promise : infer(_,keys)});
  await small('查询',rows.slice(0,2));
  await small('查询',[rows[0]]);
  await small('查询',[rows[2]]);
  assert.ok(small.has('资料0') && !small.has('资料1'));
  const result = await small('查询',[rows[0],{text:'慢'}]);
  assert.deepEqual(result.rows[0].embedding,[1,0]);
  assert.equal(result.rows[1].embedding,undefined);
  assert.ok(small.indexing());
  wait.resolve([[0,1]]);
  await small('查询',[{text:'慢'}]);
  assert.ok(small.has('慢') && !small.indexing());
});
