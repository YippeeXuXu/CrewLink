import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { meetingCapture } from '../electron/meeting-capture.mjs';
import { validateSchema, DESKTOP_SCHEMAS } from '../electron/ipc-router.mjs';
import { recognizeImage } from '../packages/runtime/vision-ocr.mjs';
import { webCapture, captureRequest, audioCapabilities } from '../apps/desktop/web-capture.js';
import { captureGuidance } from '../apps/desktop/meeting-captions.js';
import { installMeetingPermissions } from '../electron/meeting-permissions.mjs';
import { ChatAttachments } from '../packages/runtime/chat-attachments.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

for (const sampleRate of [16000,44100,48000]) test('PCM mono framing and flush at '+sampleRate, () => {
  const packets = [];
  let processor;
  runInNewContext(readFileSync(new URL('../public/crewlink-pcm.js',import.meta.url),'utf8'), {
    sampleRate, AudioWorkletProcessor:class { port = {postMessage:v=>packets.push(v)}; },
    registerProcessor(name,Type) { processor = new Type(); },
  });
  const input = new Float32Array(sampleRate * 0.25).fill(0.125);
  for (let i=0;i<input.length;i+=128) processor.process([[input.subarray(i,i+128)]]);
  processor.port.onmessage();
  assert.equal(packets.pop(),null);
  assert.deepEqual(packets.map(p=>p.samples.length),[1600,1600,800]);
  for (const p of packets) {
    assert.ok(p.samples.every(v=>v===0.125));
    assert.equal(p.level,0.5);
  }
});

function fixture() {
  const frames = [], cues = [];
  let stopped = false;
  const capture = meetingCapture({platform:'win32',confirm:()=>true,asr:{
    open:async (_,save)=>({
      push(frame) { frames.push(frame); save({...frame,text:'字幕',partial:true}); },
      async finish() { for (const frame of frames) save({...frame,text:'最终'}); },
      stop() { stopped = true; },
    }),
  }});
  const store = {read:()=>({endedAt:null,revision:1,startedAt:Date.now()}),
    append:input=>{ cues.push(...input.cues);return {revision:input.expectedRevision+1}; }};
  return {capture,frames,cues,store,get stopped(){return stopped;}};
}
const pcm = {state:'pcm',level:0.5,at:120,text:Buffer.alloc(6400).toString('base64')};
test('win32 dual track scopes IPC to session, drains captions and rejects stale packets',async()=>{
  const {capture,store,frames,cues} = fixture();
  const key = {roomId:'room',id:randomUUID()};
  const result = await capture.start({...key,local:true,remote:true},store);
  assert.equal(result.web,true);
  for (const source of ['local','remote']) {
    const packet = {...key,source,...pcm};
    validateSchema(packet,DESKTOP_SCHEMAS['meeting:audio']);
    for (const patch of [{text:'abcd'},{text:'a'.repeat(9000)},{source:'screen'},{level:NaN},{path:'bad'}]) {
      assert.throws(()=>validateSchema({...packet,...patch},DESKTOP_SCHEMAS['meeting:audio']));
    }
    assert.equal(capture.allows(source),true);
    assert.equal(capture.audio(packet),false);
    assert.ok(capture.audio({...key,source,state:'listening'}));
    assert.equal(capture.allows(source),false);
    assert.equal(capture.audio({...packet,roomId:'other'}),false);
    assert.ok(capture.audio(packet));
  }
  assert.equal(frames.length,2);
  capture.audio({...key,source:'remote',state:'unavailable'});
  assert.match(captureGuidance(capture.poll(key))[0],/仅录制麦克风/);
  await capture.stop(key);
  assert.equal(capture.busy,false);
  assert.deepEqual(cues.map(c=>c.source),['local','remote']);
  assert.equal(capture.audio({...key,source:'local',...pcm}),false);
});
test('win32 dictation handles partial, final, cancel, denied and missing ASR without launching Swift',async()=>{
  const f=fixture(), {capture}=f;
  const id=randomUUID(), key={id,source:'local'};
  await capture.dictate(id);
  capture.audio({...key,state:'listening'});
  capture.audio({...key,...pcm});
  assert.equal(capture.poll({id}).partial.local,'字幕');
  assert.equal(capture.poll({id}).level,0.5);
  assert.equal((await capture.stop({id})).transcript,'最终');
  await capture.dictate(id);
  capture.cancelDictation(id);
  assert.ok(f.stopped);
  assert.equal(capture.poll({id}).transcript,'');
  await capture.dictate(id);
  capture.audio({...key,state:'denied'});
  assert.equal((await capture.stop({id})).status.local,'denied');
  const missing=meetingCapture({platform:'win32',confirm:()=>true,asr:{open:async()=>null}});
  assert.match((await missing.dictate(id)).reason,/下载并启用/);
  assert.equal(missing.busy,false);
  assert.equal(meetingCapture({platform:'darwin'}).available,false);
});
test('renderer releases late display streams and reports microphone denial', async()=>{
  const messages=[];
  let resolve, stopped=0;
  const stop=webCapture({id:randomUUID()},{status:{local:'starting',remote:'starting'}},
    async (_,p)=>{messages.push(p);return true;},{
      getUserMedia:async()=>{throw Object.assign(new Error(),{name:'NotAllowedError'});},
      getDisplayMedia:()=>new Promise(r=>{resolve=r;}),
    });
  await new Promise(r=>setImmediate(r));
  assert.equal(messages[0].state,'denied');
  await stop(false);
  resolve({getVideoTracks:()=>[],getTracks:()=>[{stop:()=>stopped++}]});
  await new Promise(r=>setImmediate(r));
  assert.equal(stopped,1);
});
test('WinRT OCR selects language, handles mixed output, timeout and missing language, removes private inputs',async()=>{
  for (const [output,expected] of [['{"text":" 中文 English "}','中文 English'],['bad',''],[null,''],['{"missingLanguage":true}',null]]) {
    let file, command;
    const work = recognizeImage(Buffer.from('image'),{platform:'win32',execute:(exe,args,options,cb)=>{
      file=options.env.CREWLINK_OCR_INPUT;
      command={exe,args,options,data:readFileSync(file,'utf8')};
      cb(output ? null : new Error('timeout'),output);
    }});
    if (expected === null) await assert.rejects(work,/ocr\/missing-language/);
    else assert.equal(await work,expected);
    assert.match(command.exe,/powershell\.exe$/);
    assert.deepEqual(command.args.slice(0,3),['-NoProfile','-NonInteractive','-EncodedCommand']);
    assert.match(Buffer.from(command.args[3],'base64').toString('utf16le'),/zh-Hans-CN[\s\S]+zh-CN[\s\S]+TryCreateFromUserProfileLanguages/);
    assert.equal(command.data,'image');
    assert.equal(command.options.timeout,12000);
    assert.equal(existsSync(file),false);
  }
});


test('Windows loopback is restricted to the active trusted frame and selected audio sources',async()=>{
  const {capture,store}=fixture();
  const key={id:randomUUID(),roomId:'room'};
  let permission, display, check;
  const frame={url:'file:///app/index.html'};
  const contents={id:7,mainFrame:frame,isDestroyed:()=>false,on(){},session:{
    setPermissionRequestHandler(fn){permission=fn;},
    setPermissionCheckHandler(fn){check=fn;},
    setDisplayMediaRequestHandler(fn){display=fn;},
  }};
  const trust={fileUrl:frame.url,webContentsId:7};
  const source={id:'screen'};
  installMeetingPermissions(contents,trust,capture,{getSources:async()=>[source]});
  const allowed=(mediaTypes,isMainFrame=true)=>new Promise(cb=>permission(contents,'media',cb,{isMainFrame,mediaTypes}));
  const request=(target=frame)=>new Promise(cb=>display({frame:target,audioRequested:true},cb));
  assert.equal(await allowed(['audio']),false);
  await capture.start({...key,local:true,remote:true},store);
  assert.equal(await allowed(['audio']),true);
  assert.equal(await allowed(['video']),false);
  assert.equal(await allowed(['audio'],false),false);
  assert.equal(check(contents,'media','',{mediaType:'video'}),false);
  assert.deepEqual(await request({...frame}),{});
  assert.deepEqual(await request(),{video:source,audio:'loopback'});
  await capture.stop(key);
  assert.deepEqual(await request(),{});
  display=null;
  installMeetingPermissions(contents,trust,meetingCapture({platform:'darwin'}),{});
  assert.equal(display,null);
  assert.equal(await allowed(['audio']),false);
});
test('cold start requests display before ASR loads and releases both tracks when model is missing', async()=>{
  const gate=Promise.withResolvers();
  const capture=meetingCapture({platform:'win32',confirm:()=>true,asr:{open:()=>gate.promise}});
  const {store}=fixture();
  const key={roomId:'room',id:randomUUID()};
  const stopped=[];
  const video={stop:()=>stopped.push('video')}, audio={stop:()=>stopped.push('audio')};
  const devices={getDisplayMedia:async()=>({getVideoTracks:()=>[video],getTracks:()=>[audio]})};
  const request=captureRequest('meeting:live',{...key,local:false,remote:true},async (name,input)=>{
    if (name==='meeting:live') return capture.start(input,store);
    await Promise.resolve();
    return capture.poll(key);
  },devices);
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(stopped,['video']);
  assert.ok(capture.allows('remote'));
  gate.resolve(null);
  assert.equal((await request).running,false);
  assert.deepEqual(stopped,['video','audio']);
  assert.equal(capture.allows('remote'),false);
  const info=await audioCapabilities({loopback:true},{...devices,getUserMedia(){},enumerateDevices:async()=>[{kind:'audioinput'}]});
  assert.equal(info.microphone,'已检测到设备');
  assert.equal(info.systemAudio,'支持回环采集');
});
test('missing OCR language is visible on the attachment without delaying original or replacing its bytes', async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'crewlink-ocr-test-'));
  const actor={kind:'local-owner',callerId:'owner'};
  let calls=0;
  const files=new ChatAttachments({dataDir,ocr:async()=>{calls++;throw Error('ocr/missing-language');}});
  t.after(()=>{files.close();rmSync(dataDir,{recursive:true,force:true});});
  const data=Buffer.from('image');
  const row=await files.stageBytes('room',{mime:'image/png',data},actor);
  assert.equal(row.extractionStatus,'pending');
  assert.equal(calls,0);
  const result=await files.recognize('room',row.id,actor);
  assert.equal(result.ocrLanguageMissing,true);
  assert.equal(result.ocrText,'');
  assert.deepEqual(files.readBytes('room',row.id,actor).data,data);
});
