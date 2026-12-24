import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadModel, meetingAsr, speakerCluster, speakerTracker, startDecoder } from '../packages/runtime/meeting-asr.mjs';
import { createHighPass, energyLane, pcmSamples, prepareSpeech, senseVoiceLanguage, speechText, vadOptions, vadSamples } from '../packages/runtime/meeting-audio.mjs';

const model = { file:'fixture.onnx', size:6, sha:createHash('sha256').update('abcdef').digest('hex'), url:'https://example.invalid/fixture' };
function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(),'crew-asr-'));
  const dir = join(dataDir,'models','asr');
  mkdirSync(dir,{recursive:true});
  t.after(() => rmSync(dataDir,{recursive:true,force:true}));
  return { dataDir, dir, models:[model], detect:() => ({addon:true,binary:false}) };
}

test('decoder tolerates stalls, drops oldest unsent frames and drains in order before ending', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sent=[];
  let failed=false;
  const child=Object.assign(new EventEmitter(),{send:frame=>sent.push(frame),kill(){}});
  const ready=startDecoder('.',{},()=>{},()=>{failed=true;},false,()=>child);
  child.emit('message',{ready:true});
  const decoder=await ready;
  child.emit('message',null);
  for (let at=0; at<6010; at++) decoder.push({at});
  assert.equal(decoder.droppedFrames,10);
  const outstanding=sent.length;
  assert.ok(outstanding>0 && outstanding<6000);
  t.mock.timers.tick(59000);
  assert.equal(failed,false);
  const done=decoder.finish();
  for (let i=0; i<6000; i++) child.emit('message',{ack:true});
  assert.equal(sent.length,6001);
  assert.equal(sent[outstanding].at,outstanding+10);
  assert.equal(sent.at(-2).at,6009);
  assert.deepEqual(sent.at(-1),{end:true});
  child.emit('message',{done:true});
  await done;
  t.mock.timers.tick(60001);
  assert.equal(failed,false);
});

test('missing, corrupt, unavailable or failed local engine uses native capture and never auto-downloads', async t => {
  const args = fixture(t);
  assert.equal(await meetingAsr(args).open(), null);
  writeFileSync(join(args.dir,model.file),'badbad');
  assert.equal((await meetingAsr(args).status()).engine,'system');
  writeFileSync(join(args.dir,model.file),'abcdef');
  assert.equal((await meetingAsr({...args,detect:()=>({addon:false,binary:true})}).status()).engine,'system');
  const engine = meetingAsr({...args,launch:async()=>{throw Error('unsupported')}});
  assert.equal((await engine.status()).engine,'sensevoice');
  assert.equal(await engine.open(),null);
  assert.equal((await engine.status()).engine,'system');
  const provider = meetingAsr({...args,launch:async (dir, first)=>({dir,first})});
  assert.deepEqual(await provider.open(3),{dir:args.dir,first:3});
  assert.equal((await provider.configure({enabled:false})).engine,'system');
  assert.equal(await meetingAsr(args).open(1),null);
  assert.equal((await provider.configure({enabled:true})).engine,'sensevoice');
  writeFileSync(join(args.dir,model.file),'badbad');
  assert.equal(await provider.open(1),null);
});

test('offline download resumes on verified range, ignores unsupported ranges and rejects corrupt bytes', async t => {
  const { dir } = fixture(t);
  const path = join(dir,model.file);
  writeFileSync(path+'.part','abc');
  await assert.rejects(downloadModel(dir,model,async()=>{throw Error('offline')}));
  await downloadModel(dir,model,async (_, options) => {
    assert.equal(options.headers.Range,'bytes=3-');
    assert.equal(options.credentials,'omit');
    return new Response('def',{status:206,headers:{'content-range':'bytes 3-5/6'}});
  });
  assert.equal(readFileSync(path,'utf8'),'abcdef');
  writeFileSync(path,'bad');
  writeFileSync(path+'.part','abc');
  await assert.rejects(downloadModel(dir,model,async()=>new Response('abcdef',{status:206})),/range/);
  await assert.rejects(downloadModel(dir,model,async()=>new Response('badbad')),/checksum/);
  assert.equal(readFileSync(path,'utf8'),'bad');
  await downloadModel(dir,model,async()=>new Response('abcdef'));
  assert.equal(readFileSync(path,'utf8'),'abcdef');
});

test('cosine centroids group repeated turns independently of magnitude, ignore invalid embeddings', () => {
  const identify = speakerCluster();
  assert.deepEqual([[1,0],[0,0],[0,3],[5,0.1],[NaN,1],[0.2,5]].map(identify),
    ['remote-1','remote','remote-2','remote-1','remote','remote-2']);
});

test('3D-Speaker needs 16000 speech samples and short turns follow their own previous speaker', () => {
  let calls = 0;
  const identify = speakerTracker({
    createStream() {
      return { acceptWaveform({samples, sampleRate}) {
        assert.equal(sampleRate, 16000);
        assert.ok(samples.length >= 16000);
        this.vector = samples.slice(0,3);
      }, inputFinished() { this.finished = true; } };
    },
    isReady: voice => voice.finished,
    compute(voice) { calls++; return voice.vector; },
  });
  const turn = (source, person, length = 16000, voiced = length) => {
    const samples = new Float32Array(length);
    samples[person] = 1;
    samples.fill(0.02, 3, voiced);
    return identify(source, samples);
  };
  assert.equal(turn('remote', 0, 15999), 'remote');
  assert.equal(turn('local', 0), 'me');
  assert.equal(turn('remote', 1), 'remote-1');
  assert.equal(turn('local', 1), 'local-2');
  assert.equal(turn('remote', 0), 'remote-2');
  assert.equal(turn('local', 0, 15999), 'local-2');
  assert.equal(turn('remote', 1, 15999), 'remote-2');
  assert.equal(turn('remote', 1, 32000, 8000), 'remote-2');
  assert.equal(turn('local', 2, 17024, 14400), 'local-2');
  assert.equal(identify('remote', new Float32Array(32000).fill(0.002)), 'remote-2');
  assert.equal(turn('local', 2), 'local-3');
  assert.equal(turn('local', 0), 'me');
  assert.equal(turn('remote', 1), 'remote-1');
  assert.equal(calls, 7);
  const resumed = speakerCluster(0.45, 3, 'local');
  assert.equal(resumed([1,0]), 'me');
  assert.equal(resumed([0,1]), 'local-4');
});

test('cosine similarity at 0.45 joins the same speaker and lower scores start a new cluster on either lane', () => {
  for (const [score, expected] of [[0.46, 'remote-1'], [0.45, 'remote-1'], [0.449, 'remote-2']]) {
    const identify = speakerCluster();
    identify([1,0]);
    const vector = [score, Math.sqrt(1 - score ** 2)];
    assert.equal(identify(vector), expected);
    const vectors = [[1,0], vector, [1,0], vector];
    const track = speakerTracker({
      createStream: () => ({ acceptWaveform() {}, inputFinished() {} }),
      isReady: () => true, compute: () => vectors.shift(),
    });
    const samples = new Float32Array(16000).fill(0.1);
    assert.equal(track('local', samples), 'me');
    assert.equal(track('local', samples), score < 0.45 ? 'local-2' : 'me');
    assert.equal(track('remote', samples), 'remote-1');
    assert.equal(track('remote', samples), expected);
  }
});

test('one-click download reports offline safely, retries and activates only verified files', async t => {
  const args = fixture(t);
  let offline = true, attempts = 0;
  const service = meetingAsr({...args,fetchFn: async () => {
    attempts++;
    if (offline) throw Error('offline');
    return new Response('abcdef');
  }});
  async function complete() {
    for (let i=0; i<100; i++) {
      const status = await service.status();
      if (!status.downloading) return status;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.fail('download did not settle');
  }
  await Promise.all([service.download(),service.download()]);
  assert.equal((await complete()).failed,true);
  assert.equal(attempts,1);
  offline=false;
  await service.download();
  assert.equal((await complete()).engine,'sensevoice');
  assert.equal(attempts,2);
});

test('bundled ASR verifies every hash, prefers user models and keeps the bundle read-only', async t => {
  const args = fixture(t);
  const bundledDir = join(args.dataDir,'resources');
  const models = [model,{...model,file:'tokens.txt'}];
  mkdirSync(bundledDir);
  const create = () => meetingAsr({...args,models,bundledDir,launch:async dir=>({dir})});
  writeFileSync(join(bundledDir,model.file),'abcdef');
  assert.equal((await create().status()).ready,false);
  writeFileSync(join(bundledDir,'tokens.txt'),'badbad');
  assert.equal((await create().status()).ready,false);
  writeFileSync(join(bundledDir,'tokens.txt'),'abcdef');
  rmSync(args.dir,{recursive:true});
  const engine = create();
  assert.equal((await engine.status()).engine,'sensevoice');
  assert.equal((await engine.status()).bundled,true);
  assert.equal((await engine.open()).dir,bundledDir);
  await engine.configure({enabled:false});
  assert.equal((await create().status()).engine,'system');
  await engine.configure({enabled:true});
  for (const item of models) writeFileSync(join(args.dir,item.file),'abcdef');
  assert.equal((await engine.open()).dir,args.dir);
  writeFileSync(join(args.dir,model.file),'badbad');
  assert.equal((await engine.open()).dir,bundledDir);
  writeFileSync(join(bundledDir,model.file),'badbad');
  assert.equal(await engine.open(),null);
});

test('a one-second breath and the old 15s limit do not split a turn; a longer pause finalizes it', () => {
  assert.deepEqual(vadOptions, { threshold: 0.42, minSpeechDuration: 0.35, minSilenceDuration: 1.15, maxSpeechDuration: 25, windowSize: 512 });
  const final = [];
  const lane = energyLane((samples, at, partial) => {
    if (!partial) final.push({ at, length: samples.length });
  });
  const speech = new Float32Array(8 * 16000).fill(0.1);
  lane.push(speech, 0);
  lane.push(new Float32Array(16000), 8000);
  lane.push(speech, 9000);
  lane.push(new Float32Array(16000), 17000);
  assert.equal(final.length, 0);
  lane.push(new Float32Array(2560), 18000);
  assert.deepEqual(final, [{ at: 0, length: 18 * 16000 + 2560 }]);
  lane.push(new Float32Array(26 * 16000).fill(0.1), 18160);
  assert.equal(final[1].length, 25 * 16000);
  lane.flush();
  assert.equal(final[2].length, 16000);
});

test('80 Hz high-pass rejects rumble, preserves speech and carries state across packets on one input only', () => {
  const tone = hz => Float32Array.from({ length: 16000 }, (_, i) => Math.sin(2 * Math.PI * hz * i / 16000));
  const rms = samples => Math.sqrt(samples.reduce((sum, x) => sum + x*x, 0) / samples.length);
  const gain = hz => rms(createHighPass()(tone(hz))) / rms(tone(hz));
  assert.ok(gain(30) < 0.4);
  assert.ok(Math.abs(gain(80) - Math.SQRT1_2) < 0.01);
  assert.ok(gain(500) > 0.98);
  const input = tone(200), expected = createHighPass()(input.slice());
  const local = createHighPass(), remote = createHighPass();
  local(input.subarray(0, 777));
  assert.ok(remote(new Float32Array(320)).every(x => !x));
  local(input.subarray(777));
  assert.deepEqual(input, expected);
});

test('VAD gain leaves background noise and loud voices alone and boosts quiet speech at most twice', () => {
  for (const level of [0, 0.002, 0.1]) {
    const samples = new Float32Array(320).fill(level);
    assert.deepEqual(vadSamples(samples), samples);
  }
  const quiet = new Float32Array(320).fill(0.015);
  const boosted = vadSamples(quiet);
  assert.ok(boosted[0] > quiet[0] && boosted[0] <= 2 * quiet[0]);
  assert.equal(quiet[0], Math.fround(0.015));
});

test('Mandarin decoder uses aligned PCM, soft limiting, 240ms padding on each side and conservative filtering', () => {
  assert.equal(senseVoiceLanguage, 'zh');
  const bytes = Buffer.alloc(5).subarray(1);
  bytes.writeFloatLE(0.25);
  const copy = pcmSamples(bytes);
  bytes.fill(0);
  assert.deepEqual([...copy], [0.25]);
  assert.equal(pcmSamples(bytes.subarray(1)).length, 0);
  assert.equal(prepareSpeech(new Float32Array(4799).fill(0.2)), undefined);
  assert.equal(prepareSpeech(new Float32Array(4800).fill(0.002)), undefined);
  const quiet = new Float32Array(4800).fill(-0.02);
  const padded = prepareSpeech(quiet);
  assert.equal(padded.length, quiet.length + 2 * 3840);
  assert.ok(padded.subarray(0, 3840).every(x => !x) && padded.subarray(-3840).every(x => !x));
  assert.ok(padded.subarray(3840, -3840).every(x => Math.abs(x + 0.45) < 1e-6));
  quiet.set([0.5, 0.8, 1, 2, -2]);
  const [normal, knee, high, higher, negative] = prepareSpeech(quiet).subarray(3840);
  assert.equal(normal, 0.5);
  assert.ok(knee < high && high < higher && higher < 0.98);
  assert.equal(negative, -higher);
  for (const raw of ['。！', '<|zh|>う。', 'カ!', '아', '…★']) assert.equal(speechText(raw), '');
  for (const raw of ['好。', 'API 接口。', '是']) assert.equal(speechText('<|zh|>' + raw), raw);
});
