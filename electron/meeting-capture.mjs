import { meetingAsr } from '../packages/runtime/meeting-asr.mjs';
import { meetingTranscriber } from '../packages/runtime/meeting-cloud.mjs';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { CrewLinkError } from '../packages/runtime/shared.mjs';
import { meetingTimeline } from '../packages/runtime/meeting-notes.mjs';

// Only accept the helper's classified diagnostics. macOS and SDK stderr may
// contain process names, local paths, or data supplied by another application.
function captureReason(detail) {
  if (typeof detail !== 'string') return;
  const match = /^(screen|display|audio|timeout|capture):(-?\d{1,10}):([0-3])$/.exec(detail);
  if (!match) return;
  const [,category,code,attempts] = match;
  if (category==='screen' && code==='-3801')
    return '系统声音未授权。请在 macOS 系统设置 → 隐私与安全 →「录屏与系统录音」（旧版为「屏幕录制」）中允许 CrewLink。';
  const screen = {
    '-3802':'系统采集流启动失败', '-3803':'应用缺少系统采集权限',
    '-3804':'系统采集连接已失效', '-3805':'系统采集连接中断', '-3806':'系统采集会话已失效',
    '-3811':'系统音视频采集失败', '-3812':'系统采集参数无效', '-3813':'无法获取可采集的窗口',
    '-3814':'无法获取显示器列表', '-3815':'找不到可用采集源', '-3817':'系统已停止共享',
    '-3818':'系统声音采集启动失败', '-3819':'系统声音采集停止失败',
  };
  const message = {screen:screen[code] ?? '系统采集流异常',display:'未找到可用显示器',
    audio:'音频采集异常',timeout:'采集连接超时',capture:'系统采集异常'}[category];
  return '系统声音不可用。'+message+'（错误码 '+code+'）'+(attempts==='0'?'。':'，已尝试重连 '+attempts+' 次。');
}

function visiblePartials(session) {
  const partials = Object.values(session?.partial ?? {});
  if (!partials.length) return {};
  if (session.dictation) return { local:session.partial.local.text };
  const timeline = meetingTimeline([...session.recent, ...partials]);
  return Object.fromEntries(timeline.filter(row => row.partial && (!row.echo || row.echo.partial))
    .map(row => [row.source, row.text]));
}

function appendDictation(s, text) {
  const space = /[a-z0-9.!?]$/i.test(s.transcript) && /^[a-z0-9]/i.test(text);
  s.transcript += (space ? ' ' : '') + text;
  delete s.partial.local;
}

// Only the trusted main process selects and manages the native helper.
// Chromium supplies only session-scoped PCM. Decoder and model paths stay here.
export function meetingCapture({path,dataDir,bundledDir,fetchFn,workspaceStore,transcriptionTimeoutMs,asr = dataDir && meetingAsr({ dataDir, bundledDir, fetchFn }),confirm,launch=spawn,platform=process.platform, web=platform!=='darwin' && !path, available=web || Boolean(path && existsSync(path)),watchdog=8000}) {
  let current=null;
  const matches=(s,key)=>s && s.id===key.id && s.roomId===key.roomId;
  const read=(s)=>({available,reason:s?.reason,retrying:Boolean(s?.retry && !s.ended),...(web && {web:true, displayPending:Boolean(s?.displayPending && !s.ended && !s.stopRequested)}),running:Boolean(s && !s.ended),startedAt:s?.startedAt,status:{...s?.status},partial:visiblePartials(s),
    ...(s?.dictation && { transcript:s.transcript, level:s.level ?? 0 }),
    droppedFrames: s?.decoder?.droppedFrames ?? 0,
    engine:s?.engine,revision:s?.revision,failed:Boolean(s?.failed)});
  function end(s,immediate=false){
    if(!s || (s.stopRequested && !immediate)) return;
    s.stopRequested=true;
    clearTimeout(s.watch);
    if (s.webFinish) {
      if (immediate) s.failed = true;
      void s.webFinish();
      return;
    }
    if(!s.child || s.ended) return;
    if(immediate) s.child.kill();
    else s.child.stdin.end('\n');
    if(!s.force) s.force=setTimeout(()=>{ if(!s.ended) s.child.kill('SIGKILL'); },1200).unref();
  }
  function keepAlive(s) {
    // A meeting outlives its renderer. Only abandoned dictation needs a heartbeat.
    if (!s.dictation) return;
    clearTimeout(s.watch);
    s.watch=setTimeout(()=>end(s),watchdog).unref();
  }
  function resumeSpeakers(meeting) {
    const prior = (meeting?.timeline ?? []).flatMap(row => [row.speakerId, row.echo?.speakerId]);
    // No embeddings are persisted. Reserve existing aliases independently on resume.
    const highest = prefix => Math.max(0, ...prior.filter(id => id?.startsWith(prefix)).map(id => Number(id.split('-')[1])));
    return { remote: highest('remote-') + 1, local: Math.max(1, highest('local-')) };
  }
  function transcriber(s, store, config, speakers, offset) {
    const key = { id: s.id, roomId: s.roomId };
    return meetingTranscriber({
      workspaceStore, config, store, key, speakers, asr, offset, fetchFn, retry:s.retry, timeoutMs:transcriptionTimeoutMs,
      save(cue, segment) {
        if (s !== current || s.ended || s.failed) throw new CrewLinkError('meeting/changed');
        const next = store.append({ ...key, expectedRevision:s.revision, cues:[cue] }, { revisionOnly:true, segment });
        s.revision = next.revision;
      },
      onFailure(reason) {
        s.reason = reason;
        s.failed = true;
        if (!s.retry) end(s);
      },
    });
  }
  function retry(key, store) {
    if (current && !current.ended) throw new CrewLinkError('meeting/in-progress');
    const meeting = store.read(key);
    if (!meeting.pendingAudio) throw new CrewLinkError('meeting/changed');
    const config = workspaceStore.getMeetingTranscription();
    const s = { ...key, retry:true, revision:meeting.revision, startedAt:Date.now(),
      engine: config.engine === 'cloud' ? 'cloud' : 'sensevoice' };
    current = s;
    s.decoder = transcriber(s, store, config, resumeSpeakers(meeting), 0);
    void s.decoder.finish().finally(() => { s.ended = true; });
    return read(s);
  }
  async function start({roomId,id,local,remote},store) {
    if(!available || (!local && !remote) || (current && !current.ended)) throw new CrewLinkError('meeting/unavailable');
    const key={roomId,id};
    const dictation = !store;
    let meeting=store?.read(key);
    if(meeting && meeting.endedAt!==null) throw new CrewLinkError('meeting/ended');
    const sources=[...(local?['local']:[]),...(remote?['remote']:[])];
    const s={...key,dictation,transcript:'',status:Object.fromEntries(sources.map(source=>[source,'starting'])),partial:{},recent:[]};
    current=s;
    try {
      if(!await confirm({local,remote,dictation,title:meeting?.title ?? '语音输入'}) || s.stopRequested || current!==s) {
        s.ended=true; return {...read(s),cancelled:true};
      }
      meeting=store?.read(key);
      if(meeting && meeting.endedAt!==null) throw new CrewLinkError('meeting/ended');
      let offset = 0;
      function save(cue) {
        if (s !== current || s.ended || s.failed) return;
        if (!sources.includes(cue?.source) || typeof cue.text !== 'string' || cue.text.includes('\0') ||
            (!dictation && (!Number.isSafeInteger(cue.at) || cue.at < 0 || cue.at + offset > 359999999))) return;
        if (cue.partial) {
          if (cue.text.trim()) s.partial[cue.source] = { ...cue, timed:true };
          else if (!dictation) delete s.partial[cue.source];
          return;
        }
        if (!cue.text.trim()) return;
        if (dictation) {
          appendDictation(s, cue.text.trim());
          if (s.transcript.length >= 64000) end(s);
          return;
        }
        const next = store.append({ ...key, expectedRevision:s.revision, cues:[{ ...cue, at:cue.at + offset }] }, { revisionOnly:true });
        s.recent.push({ ...cue, timed:true });
        if (s.recent.length > 8) s.recent.shift();
        s.revision = next.revision;
        delete s.partial[cue.source];
      }
      const speakers = resumeSpeakers(meeting);
      const config = dictation ? null : workspaceStore?.getMeetingTranscription();
      const cloud = config?.engine === 'cloud';
      if (cloud && !config.hasApiKey) {
        s.ended = s.failed = true;
        s.reason = '请在设置的「会议与语音」中填写云端 API Key，或切换为本机离线转写。';
        return read(s);
      }
      // Display capture needs transient user activation, which can expire during model verification.
      if (web && remote && platform === 'win32') s.displayPending = true;
      if (!cloud) s.decoder = await asr?.open(speakers, save, () => { s.failed = true; end(s,true); });
      if (s.stopRequested || current !== s) {
        s.decoder?.stop(); s.ended = true; return { ...read(s), cancelled:true };
      }
      if (web && !s.decoder && !cloud) {
        s.ended = true;
        const info = await asr?.status?.();
        s.reason = info?.addon === false ? '缺少离线语音组件，请重新安装适用于本机的 CrewLink。' :
          info?.failed ? '离线识别启动失败，请在设置的「语音识别」中重试。' :
          '请在设置的「语音识别」中下载并启用离线模型。';
        return read(s);
      }
      s.engine = cloud ? 'cloud' : s.decoder ? 'sensevoice' : 'system';
      meeting = store?.read(key);
      if (meeting && meeting.endedAt !== null) throw new CrewLinkError('meeting/ended');
      s.revision=meeting?.revision;
      s.startedAt = Date.now();
      offset=dictation ? 0 : Math.max(0,s.startedAt-meeting.startedAt);
      if (cloud) s.decoder = transcriber(s, store, config, speakers, offset);
      if (dictation) s.finished=Promise.withResolvers();
      let buffer='', skipping=false;
      const finish=async ()=>{
        if(s.ended || s.finishing) return;
        s.finishing = true;
        clearTimeout(s.watch); clearTimeout(s.force);
        try {
          if (s.decoder && !s.failed) await s.decoder.finish();
          else s.decoder?.stop();
        } catch { s.failed=true; s.decoder?.stop(); }
        if (dictation && s.partial.local) appendDictation(s, s.partial.local.text.trim());
        s.ended=true;
        if(!s.stopRequested) s.failed=true;
        s.partial={};s.recent=[];clearTimeout(s.watch);clearTimeout(s.force);
        s.finished?.resolve();
      };
      if (web) {
        s.displayPending = false;
        s.webFinish = finish;
        keepAlive(s);
        return read(s);
      }
      const child=launch(path,s.decoder ? [...sources,"--pcm"] : sources,{stdio:['pipe','pipe','pipe'],windowsHide:true,env:{LANG:'zh_CN.UTF-8',...(dictation && {CREWLINK_DICTATION:'1'})}});
      s.child=child;
      let diagnostic='', fallback;
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('error',()=>{});
      child.stderr?.on('data',chunk=>{
        if (!remote || current!==s || s.ended) return;
        const lines = (diagnostic + chunk).split('\n');
        diagnostic = lines.pop().slice(-128);
        for (const line of lines) if (line.startsWith('crewlink-capture '))
          fallback = captureReason(line.slice('crewlink-capture '.length)) ?? fallback;
      });
      child.once('error',()=>{ s.reason ??= '录音组件启动失败。'; void finish(); });
      child.once('close',(code,signal)=>{
        if (!s.stopRequested && !s.reason && (fallback || signal || code || !Object.values(s.status).some(state =>
          ['denied','speech-denied','unavailable'].includes(state))))
          s.reason = fallback ?? (signal==='SIGSEGV' ? '录音组件异常退出，已保存的字幕仍可查看。' :
            Number.isInteger(code) && code!==0 ? '录音组件已退出（错误码 '+code+'）。' : '录音组件意外停止。');
        void finish();
      });
      child.stdin.on('error',()=>{});child.stdout.on('error',()=>end(s,true));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',chunk=>{
        if(s!==current || s.ended || s.failed) return;
        try {
          buffer+=chunk;
          let i;
          while((i=buffer.indexOf('\n'))>=0) {
            const line=buffer.slice(0,i);
            buffer=buffer.slice(i+1);
            if (skipping || line.length > 2_100_000) { skipping=false; continue; }
            let record;
            try { record=JSON.parse(line); } catch { continue; }
            const {source,state,text,at}=record ?? {};
            if (dictation && source === 'local' && state === 'level') {
              s.level = Math.min(1, Math.max(0, Number(text) || 0));
              continue;
            }
            if(!sources.includes(source) || !['pcm','listening','reconnecting','caption','partial','denied','speech-denied','unavailable'].includes(state)) continue;
            if (state === 'pcm') {
              if (!s.decoder || !Number.isSafeInteger(at) || at < 0 || at + offset > 359999999 ||
                  typeof text !== 'string' || text.length > 9000 || !/^[A-Za-z0-9+/]+=*$/u.test(text)) continue;
              s.decoder.push({ source, text, at });
            } else if(state==='partial' || state==='caption') {
              if (!Number.isSafeInteger(at) || at<0 || at+offset>359999999) continue;
              save({source,text,at,partial:state==='partial'});
            } else {
              s.status[source]=state;
              if (source==='remote' && (state==='denied' || state==='unavailable'))
                s.reason ??= captureReason(text);
              if(state!=='listening' && !dictation) delete s.partial[source];
            }
          }
          if (buffer.length > 2_100_000) { buffer=''; skipping=true; }
        } catch { s.failed=true;end(s,true); }
      });
      keepAlive(s);
      return read(s);
    } catch {
      s.decoder?.stop();s.failed=true;end(s,true);if(!s.child)s.ended=true;
      throw new CrewLinkError('meeting/unavailable');
    }
  }
  return {
    start, retry, asr, available, web, platform,
    allows(source) {
      return Boolean((current?.webFinish || (source === 'remote' && current?.displayPending)) && !current.stopRequested && !current.ended &&
        current.status[source] === 'starting');
    },
    audio({id,roomId,source,state,text,at,level}) {
      const s = current;
      if (!matches(s,{id,roomId}) || !s.webFinish || s.stopRequested || s.ended ||
          !['starting','listening'].includes(s.status[source])) return false;
      if (state === 'pcm') {
        if (s.status[source] !== 'listening') return false;
        s.decoder.push({source,text,at});
        if (s.dictation) s.level = level;
      } else {
        s.status[source] = state;
        if (state !== 'listening') delete s.partial[source];
        if (!Object.values(s.status).some(v => ['starting','listening'].includes(v))) end(s);
      }
      return true;
    },
    dictate(id) { return start({id,local:true,remote:false}); },
    cancelDictation(id) {
      if (current?.dictation && current.id === id) {
        current.failed = true;
        current.transcript = '';
        current.partial = {};
        current.decoder?.stop();
        end(current,true);
      }
      return { cancelled:true };
    },
    syncRevision(key, revision) {
      if (matches(current, key) && !current.ended) current.revision = revision;
    },
    poll(key){
      if(!matches(current,key)) return read(null);
      if((current.child || current.webFinish) && !current.ended && !current.stopRequested) keepAlive(current);
      return read(current);
    },
    cancel(key) {
      if (!matches(current, key) || current.ended) return read(null);
      const s = current;
      s.reason = '转写已取消。';
      s.decoder?.stop();
      end(s, true);
      if (s.retry) s.ended = true;
      return read(s);
    },
    stop(key){
      const s = matches(current,key) ? current : null;
      end(s);
      // A departing chat no longer polls. Return its final transcript after decoder drain.
      return s?.finished && !s.ended ? s.finished.promise.then(()=>read(s)) : read(s);
    },
    get busy(){return Boolean(current && !current.ended);},
    get recordingRoomId(){return current && !current.ended && !current.dictation ? current.roomId : null;},
    close(){current?.decoder?.stop();end(current,true);if(current) { current.ended=true; current.finished?.resolve(); }current=null;},
  };
}
