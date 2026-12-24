// Run with the packaged executable in Node mode, outside the distributed application.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { realpathSync, statSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import childProcess, { execFileSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { embedLocalTexts, resetLocalCache } from '../packages/memory/embedding-local.js';

const resources = resolve(process.argv[2]);
const dir = join(resources,'app.asar.unpacked');
const root = realpathSync.native(mkdtempSync(join(tmpdir(),'crewlink-worker-')));
const {dev,ino} = statSync(root);
const run = (operation,text='') => execFileSync(process.execPath,[join(dir,'io.cjs')],{
  input:JSON.stringify({root,rootIdentity:{dev,ino},operation,relPath:'check.txt'})+'\n'+text,
  env:{ELECTRON_RUN_AS_NODE:'1'},timeout:30000,
});
const original = childProcess.fork;
const timeout = setTimeout(()=>{ console.error('Worker timeout'); process.exit(1); },process.argv.includes('--idle')?380000:90000);
try {
  run('local-write','离线测试');
  assert.ok(run('read').toString().endsWith('离线测试'));
  assert.match(execFileSync(process.execPath,[join(dir,'compiler.cjs')],{input:'let n:number=1;',encoding:'utf8'}),/let n = 1/);
  const requireApp = createRequire(join(dir,'entry.cjs'));
  assert.ok(requireApp('sherpa-onnx-node').OfflineRecognizer);
  console.log('I/O, TypeScript, Sherpa OK');
  if (process.platform==='darwin' && statSync(join(resources,'models/asr'),{throwIfNoEntry:false})) {
    const speech=original(join(dir,'speech.cjs'),[join(resources,'models/asr'),'{}','silero'],{execArgv:[]});
    try {
      assert.ok((await once(speech,'message'))[0].ready);
      speech.send({source:'local',at:0,text:Buffer.alloc(32000).toString('base64')});
      assert.ok((await once(speech,'message'))[0].ack);
      speech.send({end:true});
      assert.ok((await once(speech,'message'))[0].done);
      console.log('Meeting decoder OK');
    } finally { speech.kill(); }
  }
  // Keep the production parent lifecycle intact. Redirect only the child entry to this artifact.
  let exited;
  childProcess.fork = (file,args,options) => {
    assert.ok(file.href.endsWith('/embedding-worker.mjs'));
    const child = original(join(dir,'embed.cjs'),args,options);
    exited=once(child,'exit');
    return child;
  };
  syncBuiltinESMExports();
  const [vector] = await embedLocalTexts({modelDir:join(resources,'models/embedding')},['离线检索']);
  assert.ok(vector.length===384 && vector.every(Number.isFinite) && vector.some(Boolean));
  const start=performance.now();
  console.log('Embedding OK',vector.length);
  if (!process.argv.includes('--idle')) await resetLocalCache();
  const [code,signal] = await exited;
  console.log('Reclaimed',performance.now()-start,code,signal);
  if (process.platform!=='win32') assert.equal(signal,'SIGKILL');
  if (process.argv.includes('--idle')) assert.ok(performance.now()-start>=299950);
} finally {
  clearTimeout(timeout);
  await resetLocalCache();
  childProcess.fork=original;
  syncBuiltinESMExports();
  rmSync(root,{recursive:true,force:true});
}
