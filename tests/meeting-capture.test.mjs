import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { meetingCapture } from '../electron/meeting-capture.mjs';
import { meetingRoutes } from '../electron/meeting-routes.mjs';

function harness(t,{allow=true,watchdog=8000,asr}={}){
  const launches=[];
  const dataDir=mkdtempSync(join(tmpdir(),'crewlink-audio-'));
  const capture=meetingCapture({asr,path:'fixture',available:true,confirm:async()=>allow,watchdog,
    launch:(_path,args)=>{
      const child=Object.assign(new EventEmitter(),{args,stdout:new PassThrough(),stdin:new PassThrough(),kill(){this.emit('close');}});
      child.stdin.on('finish',()=>child.emit('close'));
      launches.push(child);
      return child;
    }});
  const meeting=meetingRoutes({dataDir,actor:{kind:'local-owner',callerId:'owner'},capture,requireRoomId:room=>assert.equal(room,'room')});
  t.after(()=>{meeting.close();rmSync(dataDir,{recursive:true,force:true});});
  const call=(name,payload)=>meeting.handlers['meeting:'+name](payload);
  const roomId='room';
  const {id}=call('start',{title:'合成字幕',roomId:'room'});
  return {call,key:{id,roomId},launches,capture};
}
test('no capture before confirmation, and cancellation launches no helper',async t=>{
  const {call,key,launches}=harness(t,{allow:false});
  assert.equal(call('poll',key).running,false);
  assert.equal((await call('live',{...key,local:true,remote:true})).cancelled,true);
  assert.equal(launches.length,0);
});
test('only completed cues are saved in the designated room; mixed permissions and shutdown keep state accurate',async t=>{
  const {call,key,launches,capture}=harness(t);
  const start={...key,local:true,remote:true};
  assert.equal((await call('live',start)).running,true);
  await assert.rejects(call('live',start),{code:'meeting/unavailable'});
  const [child]=launches;assert.deepEqual(child.args,['local','remote']);
  const put=(state,source,text='')=>child.stdout.write(JSON.stringify({state,source,text,at:2200})+'\n');
  put('denied','remote');put('listening','local');put('partial','local','今天');
  assert.equal(call('poll',key).status.remote,'denied');
  assert.equal(call('poll',{...key,roomId:'other'}).running,false);
  assert.equal(call('read',key).cueCount,0);
  put('caption','local','今天提交清单。');
  assert.equal(call('read',key).timeline[0].text,'今天提交清单。');
  capture.close();await new Promise(r=>setImmediate(r));
  assert.equal(capture.busy,false);
  put('caption','local','不会写入');
  assert.equal(call('read',key).cueCount,1);
});
test('invalid native lines are skipped and oversized captions do not stop subsequent audio', async t=>{
  const {call,key,launches}=harness(t);
  await call('live',{...key,local:true,remote:false});
  const line=(text,at=100)=>JSON.stringify({source:'local',state:'caption',text,at})+'\n';
  const long='长'.repeat(4100);
  launches[0].stdout.write('bad json\n'+line(null)+line('坏时间',-1)+line(' ')+line(long)+line('下一句话',200));
  const row=call('read',key);
  assert.equal(row.cueCount,4);
  assert.equal(row.timeline.map(cue=>cue.text).join(''),long+'下一句话');
  assert.equal(call('poll',key).running,true);
  assert.equal(call('poll',key).failed,false);
});

test('dictation keeps the latest partial on unexpected exit and waits for a final decoded tail on stop',async t=>{
  const {capture,launches}=harness(t);
  const key={id:crypto.randomUUID()};
  await capture.dictate(key.id);
  const line=(state,text)=>JSON.stringify({source:'local',state,text,at:100})+'\n';
  launches[0].stdout.write(line('caption','定稿')+line('partial','尚未说完'));
  launches[0].emit('close');
  assert.equal(capture.poll(key).failed,true);
  assert.equal(capture.poll(key).transcript,'定稿尚未说完');
  key.id=crypto.randomUUID();
  await capture.dictate(key.id);
  launches[1].stdout.write(line('partial','临时'));
  const stopped=capture.stop(key);
  launches[1].stdout.write(line('caption','正式收尾'));
  assert.equal((await stopped).transcript,'正式收尾');
});

test('meeting audio outlives missing renderer polls, but abandoned dictation stops', async t => {
  const { call, key, capture, launches } = harness(t, { watchdog: 20 });
  const started = await call('live', { ...key, local:false, remote:true });
  assert.equal(capture.recordingRoomId, key.roomId);
  assert.equal(call('poll', key).startedAt, started.startedAt);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(capture.busy, true);
  launches[0].stdout.write(JSON.stringify({state:'caption',source:'remote',at:100,text:'后台发言'}) + '\n');
  assert.equal(call('read', key).timeline[0].text, '后台发言');
  call('stop', key);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(capture.busy, false);
  assert.equal(capture.recordingRoomId, null);

  const id = crypto.randomUUID();
  assert.equal((await capture.dictate(id)).running, true);
  assert.equal(capture.recordingRoomId, null);
  assert.equal(capture.poll({ id }).running, true);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(capture.busy, false);
  assert.equal(call('read', key).cueCount, 1);
});

test('offline previews are transient and resumed captures reserve local and remote aliases independently', async t => {
  const starts = [];
  let cue;
  const asr = { open: async (speakers, save) => {
    starts.push(speakers);
    cue = save;
    return { stop() {}, finish() {} };
  } };
  const { call, key } = harness(t, { asr });
  const start = { ...key, local:true, remote:true };
  await call('live', start);
  cue({ source:'local', at:100, partial:true, text:'正在讨论' });
  assert.deepEqual(call('poll', key).partial, {local:'正在讨论'});
  assert.equal(call('read', key).cueCount, 0);
  cue({ source:'local', at:100, speakerId:'local-3', text:'正在讨论会议议程。' });
  assert.deepEqual(call('poll', key).partial, {});
  call('renameSpeaker', {roomId:key.roomId, meetingId:key.id, speakerId:'local-3', name:'主持人'});
  cue({ source:'remote', at:200, speakerId:'remote-5', text:'正在讨论会议议程。' });
  cue({ source:'local', at:500, speakerId:'local-3', text:'继续。' });
  assert.deepEqual(call('read', key).timeline.map(x => x.label), ['主持人','主持人']);
  call('stop', key);
  await new Promise(resolve => setImmediate(resolve));
  await call('live', start);
  assert.deepEqual(starts, [{local:1,remote:1}, {local:3,remote:6}]);
});

test('live echoes collapse across partial and final updates in either callback order', async t => {
  const { call, key, launches } = harness(t);
  await call('live', { ...key, local: true, remote: true });
  const emit = (source, state, text, at) => launches[0].stdout.write(JSON.stringify({ source, state, text, at }) + '\n');
  const mic = '嗯，我们决定采用新版的交付方案。', system = '我们决定采用新版交付方案';
  emit('local', 'partial', mic, 2000);
  emit('remote', 'partial', system, 1000);
  assert.deepEqual(call('poll', key).partial, { remote: system });
  emit('local', 'caption', mic, 2000);
  assert.deepEqual(call('poll', key).partial, {});
  emit('remote', 'caption', system, 1000);
  const next = call('read', key);
  assert.equal(next.cueCount, 2);
  assert.equal(next.timeline.length, 1);
  assert.equal(next.timeline[0].source, 'remote');
  assert.equal(next.timeline[0].echo.text, mic);
  assert.equal(next.insights.groups[0].count, 1);
});

test('a denied microphone does not interrupt system captions and speech denial survives helper exit', async t => {
  const { call, key, launches } = harness(t);
  const start = { ...key, local: true, remote: true };
  await call('live', start);
  const line = (source, state, text = '') => JSON.stringify({ source, state, at: 1500, text }) + '\n';
  launches[0].stdout.write(line('local', 'denied') + line('remote', 'listening') + line('remote', 'caption', '对方继续发言'));
  assert.deepEqual(call('poll', key).status, { local: 'denied', remote: 'listening' });
  assert.equal(call('read', key).timeline[0].source, 'remote');
  call('stop', key);
  await new Promise(resolve => setImmediate(resolve));
  await call('live', start);
  launches[1].stdout.write(line('local', 'speech-denied') + line('remote', 'speech-denied'));
  launches[1].emit('close');
  const state = call('poll', key);
  assert.equal(state.running, false);
  assert.equal(state.status.remote, 'speech-denied');
  assert.equal(call('read', key).timeline.length, 1);
});

test('saving notes and renaming during native capture do not invalidate later on-device turns', async t => {
  const { call, key, launches } = harness(t);
  await call('live', { ...key, local:true, remote:true });
  const emit = text => launches[0].stdout.write(JSON.stringify({ source:'remote', state:'caption', text, at:100 })+'\n');
  emit('[Speaker 2] 我来跟进。');
  const saved = call('update',{...key, expectedRevision:call('read',key).revision, notes:'确认交付时间'});
  assert.equal(call('poll',key).revision,saved.revision);
  emit('[Speaker 2] 初稿已完成。');
  call('renameSpeaker',{roomId:key.roomId,meetingId:key.id,speakerId:'remote-2',name:'李经理'});
  emit('[Speaker 2] 决定周五交付。');
  assert.equal(call('poll',key).failed,false);
  assert.equal(call('read',key).notes,'确认交付时间');
  assert.deepEqual(call('read',key).timeline.map(x => x.label), ['李经理','李经理','李经理']);
});

test('optional decoder receives only selected PCM and drains final captions before stop completes', async t => {
  const frames = [];
  const asr = { async open(first, save) {
    assert.deepEqual(first, {local:1,remote:1});
    return {
      droppedFrames: 10,
      push(frame) { frames.push(frame); },
      async finish() {
        await new Promise(resolve => setImmediate(resolve));
        save({source:'remote',speakerId:'remote-1',at:100,text:'我来负责。'});
      },
      stop() {},
    };
  } };
  const {call,key,launches} = harness(t,{asr});
  const state = await call('live',{...key,local:false,remote:true});
  assert.equal(state.engine,'sensevoice');
  assert.deepEqual(launches[0].args,['remote','--pcm']);
  launches[0].stdout.write(JSON.stringify({source:'remote',state:'pcm',text:'AAAAAA==',at:100})+'\n');
  assert.equal(frames.length,1);
  assert.equal(call('poll',key).droppedFrames,10);
  assert.equal(call('read',key).cueCount,0);
  call('stop',key);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(call('poll',key).running,true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(call('poll',key).running,false);
  assert.equal(call('read',key).timeline[0].label,'参会人 1');
});

test('dictation uses microphone only, drains offline cues, cancels native partials and creates no meeting', async t => {
  const dataDir = mkdtempSync(join(tmpdir(),'crewlink-dictation-'));
  let cue, child, offline = true;
  const capture = meetingCapture({ path:'fixture', available:true,
    confirm:async input => input.dictation && input.local && !input.remote,
    asr:{ open:async (_,save) => {
      cue = save;
      return offline ? { stop(){}, finish(){ save({source:'local',text:'好了。'}); } } : null;
    }},
    launch(_,args,options) {
      assert.equal(options.env.CREWLINK_DICTATION,'1');
      assert.deepEqual(args,offline ? ['local','--pcm'] : ['local']);
      child = Object.assign(new EventEmitter(),{ stdout:new PassThrough(),stdin:new PassThrough(),kill(){this.emit('close');} });
      child.stdin.on('finish',()=>child.emit('close'));
      return child;
    } });
  const routes = meetingRoutes({ dataDir, actor:{kind:'local-owner',callerId:'owner'},capture,requireRoomId:()=>{} });
  t.after(()=>{routes.close();rmSync(dataDir,{recursive:true,force:true});});
  const list = ()=>routes.handlers['meeting:list']({roomId:'room'});
  const before = list();
  const key = {id:crypto.randomUUID()};
  const call = action=>routes.handlers['dictation:'+action](key);
  assert.equal((await call('start')).engine,'sensevoice');
  cue({source:'local',text:'准备'});
  assert.equal(call('poll').transcript,'准备');
  call('stop');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(call('poll').transcript,'准备好了。');
  assert.equal(call('poll').running,false);
  offline = false;
  key.id = crypto.randomUUID();
  assert.equal((await call('start')).engine,'system');
  child.stdout.write(JSON.stringify({source:'local',state:'partial',text:'未完成',at:120000})+'\n');
  assert.equal(call('poll').partial.local,'未完成');
  call('cancel');
  assert.equal(call('poll').transcript,'');
  assert.deepEqual(call('poll').partial,{});
  assert.deepEqual(list(),before);
});

test('desktop schemas only allow web URLs and reject source selection in dictation', async () => {
  const { DESKTOP_SCHEMAS,validateSchema } = await import('../electron/ipc-router.mjs');
  const open = url=>validateSchema({url},DESKTOP_SCHEMAS['system:openExternal']);
  for (const url of ['http://example.org','https://platform.deepseek.com/api_keys']) assert.doesNotThrow(()=>open(url));
  for (const url of ['file:///x','javascript:alert(1)','data:text/plain,1','https://user:pass@example.com','//example.com','https://']) assert.throws(()=>open(url));
  assert.throws(()=>validateSchema({id:crypto.randomUUID(),remote:true},DESKTOP_SCHEMAS['dictation:start']));
});
