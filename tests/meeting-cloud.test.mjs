import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { WorkspaceStore } from '../packages/runtime/workspace-store.mjs';
import { meetingCapture } from '../electron/meeting-capture.mjs';
import { meetingRoutes, MEETING_SCHEMAS } from '../electron/meeting-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';

const owner = { kind:'local-owner', callerId:'owner' };
const roomId = 'project', secret = 'isolated-' + crypto.randomUUID();

async function until(predicate) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('meeting progress timed out');
    await wait(10);
  }
}

async function fixture(t) {
  const dataDir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(), 'cloud-meeting-'));
  const requests = [], local = [];
  const workspaceStore = new WorkspaceStore(join(dataDir, 'workspace.sqlite'), { dataDir, secretService: new Map() });
  workspaceStore.initialize(owner);
  const env = { reply:'决定周五交付。', timeoutMs:5000 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), {headers:req.headers}).formData();
    const file = form.get('file'), wav = Buffer.from(await file.arrayBuffer());
    const item = { path:req.url, method:req.method, authorized:req.headers.authorization === 'Bearer ' + secret,
      contentType:req.headers['content-type'], mime:file.type, model:form.get('model'), language:form.get('language'), wav };
    requests.push(item);
    res.on('close', () => { item.closed = true; });
    if (env.reply === 'hang') return;
    const status = typeof env.reply === 'number' ? env.reply : 200;
    res.writeHead(status, { 'Content-Type':'application/json' });
    res.end(JSON.stringify(status === 200 ? {text:env.reply} : {error:secret}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  const configure = patch => workspaceStore.updateMeetingTranscription(patch, owner);
  const asr = { open: async (_, save) => ({
    push(frame) {
      local.push(frame);
      if (frame.segment) save({ source:frame.source, at:frame.at, text:'本机补录成功。' });
    },
    finish() {}, stop() {},
  }) };
  let routes, key;
  function open() {
    routes?.close();
    const capture = meetingCapture({ workspaceStore, asr, platform:'win32', confirm:()=>true, transcriptionTimeoutMs:env.timeoutMs });
    routes = meetingRoutes({ actor:owner, dataDir, capture, requireRoomId:id=>assert.equal(id,roomId),
      generate:async context => { env.minutesInput = context; return '周五交付，李明跟进。'; },
      getMinutesFormat:()=> '总结为一句话' });
    env.capture = capture;
  }
  t.after(async () => {
    routes.close();
    workspaceStore.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dataDir, { recursive:true, force:true });
  });
  open();
  function call(method, input = key) {
    const channel = 'meeting:' + method;
    validateSchema(input, MEETING_SCHEMAS[channel]);
    return routes.handlers[channel](input);
  }
  const { id } = call('start', {roomId,title:'双路会议'});
  key = { roomId, id };
  async function start() {
    const state = await call('live', { ...key, local:true, remote:true });
    if (state.running) for (const source of ['local','remote']) assert.ok(call('audio', { ...key, source, state:'listening' }));
    return state;
  }
  function feed(source, at, silence = true) {
    // Same 100 ms, 16 kHz Float32 packets as the renderer followed by a VAD boundary.
    const voice = Float32Array.from({length:1600}, (_, i)=>Math.sin(2*Math.PI*i/40)*0.12);
    for (let i=0; i<(silence ? 18 : 6); i++) {
      const text = Buffer.from(i < 6 ? voice.buffer : new ArrayBuffer(6400)).toString('base64');
      assert.equal(call('audio',{...key, source, state:'pcm', level:0.4, at:at + i*100, text}), true);
    }
  }
  const idle = () => until(() => !call('poll').running);
  const cloud = () => configure({ engine:'cloud', baseUrl:baseUrl+'///', model:'whisper-large-v3-turbo', language:'zh', apiKey:secret });
  return { env, dataDir, requests, configure, cloud, baseUrl, call, feed, start, idle, open, key, local };
}

test('cloud meeting sends both WAV lanes with Bearer auth, persists time on restart and generates minutes without audio or keys', async t=>{
  const {env, requests, configure, cloud, baseUrl, call, feed, start, idle, open, key, local} = await fixture(t);
  assert.equal((await start()).engine, 'sensevoice');
  call('stop'); await idle();
  assert.equal(requests.length, 0);
  cloud();
  const state = await start();
  assert.equal(state.engine, 'cloud');
  const offset = state.startedAt - call('read').startedAt;
  feed('remote', 3000);
  await until(()=>call('read').cueCount === 1);
  env.reply = '请李明负责交付。';
  feed('local', 400, false);
  call('stop'); await idle();
  assert.equal(requests.length, 2);
  assert.equal(local.length, 0);
  for (const req of requests) {
    assert.equal(req.path,'/v1/audio/transcriptions');
    assert.equal(req.method,'POST');
    assert.equal(req.authorized,true);
    assert.match(req.contentType,/^multipart\/form-data; boundary=/);
    assert.equal(req.mime,'audio/wav');
    assert.equal(req.model,'whisper-large-v3-turbo');
    assert.equal(req.language,'zh');
    assert.equal(req.wav.toString('ascii',0,4),'RIFF');
    assert.equal(req.wav.toString('ascii',8,12),'WAVE');
    assert.equal(req.wav.readUInt16LE(22),1);
    assert.equal(req.wav.readUInt32LE(24),16000);
    assert.equal(req.wav.readUInt16LE(34),16);
    assert.equal(req.wav.readUInt32LE(40),req.wav.length-44);
    assert.ok(req.wav.subarray(44).some(x=>x!==0));
  }
  open();
  const row = call('read');
  assert.equal(row.pendingAudio,0);
  assert.deepEqual(row.timeline.map(x=>[x.source,x.at]),[['local',offset+400],['remote',offset+3000]]);
  configure({ baseUrl:baseUrl+'/audio/transcriptions/', language:'' });
  await start();
  feed('local', 8000);
  call('stop'); await idle();
  assert.equal(requests[2].path,'/v1/audio/transcriptions');
  assert.equal(requests[2].language,null);
  const minutes = await call('finish',{ ...key, expectedRevision:call('read').revision });
  assert.equal(minutes.generatedBy,'model');
  assert.match(minutes.minutes,/周五/);
  assert.match(JSON.stringify(env.minutesInput),/决定周五交付/);
  assert.ok(!JSON.stringify([state,row,minutes,env.minutesInput]).includes(secret));
  assert.ok(!JSON.stringify(env.minutesInput).includes('wav'));
});

for (const [reply, expected] of [[401,/鉴权失败/],[500,/500/],['hang',/超时/],[secret,/有效字幕/]]) {
  test('cloud ' + (reply === secret ? 'credential echo' : reply) + ' keeps existing captions and both unsent lanes for explicit retry', async t=>{
    const {env, requests, call, cloud, start, feed, idle, open, key} = await fixture(t);
    cloud();
    await start();
    feed('remote', 100);
    await until(()=>call('read').cueCount === 1);
    call('stop'); await idle();
    if (reply === 'hang') { env.timeoutMs=500; open(); }
    env.reply = reply;
    await start();
    feed('local', 4500, false);
    feed('remote', 2300);
    await idle();
    const failure = call('poll'), saved = call('read');
    assert.match(failure.reason,expected);
    assert.equal(failure.failed,true);
    assert.equal(saved.cueCount,1);
    assert.equal(saved.pendingAudio,2);
    assert.ok(!JSON.stringify([failure,saved]).includes(secret));
    env.reply = '恢复完成。';
    env.timeoutMs = 5000;
    open();
    assert.equal(call('read').pendingAudio,2);
    assert.throws(()=>call('retry',{ ...key, roomId:'other' }));
    assert.throws(()=>call('retry',{ ...key, apiKey:'not-accepted' }));
    assert.equal(call('retry').retrying,true);
    assert.throws(()=>call('retry'),/meeting\/in-progress/);
    await idle();
    assert.equal(call('read').pendingAudio,0);
    assert.equal(call('read').cueCount,3);
    assert.equal(requests.length,4);
    assert.deepEqual(requests[1].wav,requests[2].wav);
    assert.throws(()=>call('retry'),/meeting\/changed/);
  });
}

test('cancel aborts an in-flight upload while draining, allows cancel on retry, then replays locally with no further uploads', async t=>{
  const {env, requests, call, cloud, start, feed, idle, configure, local} = await fixture(t);
  cloud();
  env.reply = 'hang';
  await start();
  feed('local', 2230, false);
  call('stop');
  await until(()=>requests.length===1);
  call('cancel');
  await idle();
  await until(()=>requests[0].closed);
  assert.equal(call('read').pendingAudio,1);
  call('retry');
  await until(()=>requests.length===2);
  call('cancel'); await idle();
  await until(()=>requests[1].closed);
  assert.equal(call('read').pendingAudio,1);
  configure({ engine:'local' });
  assert.equal(call('retry').engine,'sensevoice');
  await idle();
  assert.equal(local.length,1);
  assert.equal(local[0].source,'local');
  assert.deepEqual(Buffer.from(local[0].text,'base64'),requests[0].wav.subarray(44));
  assert.equal(call('read').pendingAudio,0);
  assert.equal(call('read').timeline[0].text,'本机补录成功。');
  assert.equal(requests.length,2);
  assert.equal((await start()).engine,'sensevoice');
  call('stop'); await idle();
});

test('disabling cloud while speaking prevents upload, keeps the tail until meeting deletion, and dictation stays local', async t=>{
  const {env,requests,call,cloud,start,feed,idle,configure,key,dataDir} = await fixture(t);
  cloud();
  const id = crypto.randomUUID();
  assert.equal((await env.capture.dictate(id)).engine,'sensevoice');
  await env.capture.stop({id});
  await start();
  feed('local',0,false);
  configure({ engine:'local' });
  call('stop'); await idle();
  assert.match(call('poll').reason,/设置已更改/);
  assert.equal(requests.length,0);
  assert.equal(call('read').pendingAudio,1);
  call('delete', { ...key, expectedRevision:call('read').revision });
  const db = new DatabaseSync(join(dataDir,'meetings.sqlite'),{readOnly:true});
  try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM meeting_audio').get().count,0); }
  finally { db.close(); }
});
