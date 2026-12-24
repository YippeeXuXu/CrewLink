import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { meetingCapture } from '../electron/meeting-capture.mjs';
import { captureGuidance } from '../apps/desktop/meeting-captions.js';

if (process.platform==='darwin') test('U-172 · 编译原生采集器，执行退避恢复、时间轴、拒权、三次失败及停止期间不重启',t=>{
  const root=mkdtempSync(join(process.env.CREWLINK_DATA_DIR??tmpdir(),'native-reconnect-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=fileURLToPath(new URL('../native/MeetingCapture.swift',import.meta.url));
  const target=(process.arch==='arm64'?'arm64':'x86_64')+'-apple-macosx13.0';
  const compiler=['swiftc','-parse-as-library','-target',target];
  execFileSync('xcrun',[...compiler,'-O',source,'-o',join(root,'crewlink-captions')]);
  // Exercise the production lane and recovery loop without requesting screen
  // permission or embedding a test command in the distributed helper.
  const main=join(root,'probe.swift'), probe=join(root,'probe');
  const swift=readFileSync(source,'utf8');
  // Substitute only ScreenCaptureKit's stream and setup. Keep Remote's actual
  // publication, await, cancellation and cleanup code in the executable probe.
  const remote=swift.slice(0,swift.indexOf('@main @MainActor struct Capture'))
    .replace('NSObject, SCStreamOutput, SCStreamDelegate','NSObject')
    .replace(/\bSCStream\b/g,'ProbeStream')
    .replace(/func start\(\) async throws \{[\s\S]*?(?=samples\.sync \{ stream=capture)/,
      'func start() async throws { try await start(ProbeStream()) }\n    @MainActor func start(_ capture: ProbeStream) async throws {\n        ');
  writeFileSync(main,remote+`
@MainActor final class ProbeStream {
    var duringStart: () async throws -> Void = {}
    var stops = 0
    func startCapture() async throws { try await duringStart() }
    func stopCapture() async throws { stops += 1 }
}
@main @MainActor struct Probe {
    static func main() async throws {
        let ended = Remote(Lane("remote")!), late = ProbeStream()
        late.duringStart = { ended.lane.stop() }
        try await ended.start(late)
        precondition(ended.stream == nil && late.stops == 1)

        let cancelled = Remote(Lane("remote")!), pending = ProbeStream()
        pending.duringStart = { withUnsafeCurrentTask { $0?.cancel() } }
        try await Task { @MainActor in try await cancelled.start(pending) }.value
        precondition(cancelled.stream == nil && pending.stops == 1)

        let replaced = Remote(Lane("remote")!), old = ProbeStream(), current = ProbeStream()
        old.duringStart = { try await replaced.start(current) }
        try await replaced.start(old)
        precondition(replaced.stream === current && current.stops == 0 && old.stops == 1)

        let invalid = NSError(domain:SCStreamErrorDomain,code:-3805,
            userInfo:[NSLocalizedDescriptionKey:"/Users/private-person token=private-value"])
        let denied = NSError(domain:SCStreamErrorDomain,code:SCStreamError.Code.userDeclined.rawValue)
        let lane = Lane("remote")!, output = Remote(lane)
        let pcm = AVAudioPCMBuffer(pcmFormat:lane.mono,frameCapacity:160)!
        pcm.frameLength = 160
        for i in 0..<160 { pcm.floatChannelData![0][i] = 0 }
        lane.sendPCM(pcm)
        lane.interrupted()
        var count = 0
        await output.recover(CaptureFailure(invalid)) {
            count += 1
            if count == 1 { throw invalid }
            lane.sendPCM(pcm)
            emit("remote","listening")
        }
        precondition(count == 2 && !lane.stopped)
        let refused = Remote(Lane("remote")!)
        await refused.recover(CaptureFailure(denied)) { fatalError("retried denied stream") }
        precondition(refused.lane.stopped)
        let exhausted = Remote(Lane("remote")!)
        count = 0
        await exhausted.recover(CaptureFailure(invalid)) { count += 1; throw invalid }
        precondition(count == 3 && exhausted.lane.stopped)
        let stopped = Remote(Lane("remote")!)
        Task { try? await Task.sleep(nanoseconds:10_000_000); stopped.lane.stop() }
        await stopped.recover(CaptureFailure(invalid)) { fatalError("restarted after stop") }
        let revoked = Remote(Lane("remote")!)
        count = 0
        await revoked.recover(CaptureFailure(invalid)) { count += 1; throw denied }
        precondition(count == 1 && revoked.lane.stopped)
    }
}
`);
  execFileSync('xcrun',[...compiler,main,'-o',probe]);
  const result=execFileSync(probe,['--pcm'],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
  assert.doesNotMatch(result,/private-person|private-value|token=/);
  const rows=result.trim().split('\n').map(line=>JSON.parse(line));
  const frames=rows.filter(row=>row.state==='pcm');
  assert.equal(frames.length,2);
  assert.ok(frames[1].at-frames[0].at>=700);
  assert.deepEqual(rows.filter(row=>row.state!=='pcm').map(row=>[row.state,row.text]),[
    ['listening',''],
    ['reconnecting','1'],['reconnecting','2'],['listening',''],['denied','screen:-3801:0'],
    ['reconnecting','1'],['reconnecting','2'],['reconnecting','3'],['unavailable','screen:-3805:3'],
    ['reconnecting','1'],['reconnecting','1'],['denied','screen:-3801:1'],
  ]);
});

async function nativeSession(t,{local=false,asr}={}) {
  const child=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){this.emit('close');},
  });
  const key={id:'meeting-172',roomId:'room-172'},cues=[];
  const capture=meetingCapture({path:'fixture',platform:'darwin',available:true,confirm:()=>true,asr,
    launch(_path,_args,options){assert.equal(options.stdio[2],'pipe');return child;}});
  const store={read:()=>({startedAt:Date.now(),endedAt:null,revision:0,timeline:[]}),
    append({expectedRevision,cues:next}){assert.equal(expectedRevision,cues.length);cues.push(...next);return {revision:cues.length};}};
  t.after(()=>capture.close());
  await capture.start({...key,local,remote:true},store);
  const emit=(state,text='',at=0,source='remote')=>child.stdout.write(JSON.stringify({source,state,text,at})+'\n');
  return {child,cues,emit,poll:()=>capture.poll(key),stop:()=>capture.stop(key)};
}

test('U-172 · 单次录音跨流中断保留已录字幕，恢复后按原时间线追加，麦克风继续工作',async t=>{
  const {child,cues,emit,poll,stop}=await nativeSession(t,{local:true});
  emit('listening');emit('listening','',0,'local');
  emit('caption','中断前',28000);
  emit('reconnecting','1',29000);
  assert.match(captureGuidance(poll())[0],/自动重连/);
  assert.equal(poll().failed,false);
  emit('caption','现场发言',29200,'local');
  emit('listening','',30000);
  assert.deepEqual(captureGuidance(poll()),[]);
  emit('caption','中断后',30800);
  assert.deepEqual(cues.map(cue=>cue.text),['中断前','现场发言','中断后']);
  assert.equal(cues[2].at-cues[0].at,2800);
  emit('unavailable','screen:-3805:3');
  assert.match(poll().reason,/系统采集连接中断.*-3805.*3 次/);
  assert.match(captureGuidance(poll())[0],/当前仅录制麦克风/);
  emit('caption','后续现场发言',32000,'local');
  assert.equal(cues.length,4);
  stop();child.emit('close');
  assert.equal(poll().running,false);
});

test('U-172 · 仅透传归类失败，不回显路径或凭据，拒权和异步 stderr 能给出具体原因并保留解码尾段',async t=>{
  const denied=await nativeSession(t);
  denied.emit('denied','screen:-3801:0');
  denied.child.emit('close',0);
  assert.equal(denied.poll().failed,true);
  assert.match(denied.poll().reason,/未授权.*隐私与安全/);
  const fallback=await nativeSession(t,{asr:{open:async (_speakers,save)=>({stop(){},finish(){
    save({source:'remote',at:24000,text:'已采集的最后一句'});
  }})}});
  fallback.child.stderr.write('private-path token=private-value\ncrewlink-cap');
  fallback.child.stderr.write('ture screen:-3818:3\n');
  fallback.child.emit('close',1);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fallback.cues.length,1);
  assert.match(fallback.poll().reason,/系统声音采集启动失败.*-3818.*3 次/);
  const malformed=await nativeSession(t);
  malformed.emit('unavailable','/Users/private-path token=private-value');
  malformed.child.stderr.write('crewlink-capture screen:-3805:3 private-value\n');
  malformed.child.emit('close',null,'SIGSEGV');
  assert.match(malformed.poll().reason,/录音组件异常退出/);
  assert.doesNotMatch(JSON.stringify([fallback.poll(),malformed.poll()]),/private-path|private-value|token=/);
});
