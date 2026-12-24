const stopTracks = stream => stream?.getTracks().forEach(track => track.stop());
const sessions = new Map();

export async function audioCapabilities(info, devices = navigator.mediaDevices) {
  let mic = '待授权检测';
  try {
    const list = await devices.enumerateDevices();
    if (list.some(d => d.kind === 'audioinput')) mic = '已检测到设备';
  } catch { /* Device enumeration can require prior consent. */ }
  return {...info, microphone:devices?.getUserMedia ? mic : '不可用',
    systemAudio:info.loopback && devices?.getDisplayMedia ? '支持回环采集' : '不可用'};
}

async function displayAudio(devices) {
  const stream = await devices.getDisplayMedia({audio:true,video:true});
  // Chromium requires a video request. Discard video even if the decoder is still loading.
  stream.getVideoTracks().forEach(track => track.stop());
  return stream;
}

export function webCapture(key, state, invoke, devices = navigator.mediaDevices, display) {
  const lanes = [];
  let closed = false;
  async function stop(flush) {
    if (closed) return;
    closed = true;
    await Promise.all(lanes.map(async lane => {
      if (flush && lane.port) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 250);
          lane.drained = () => { clearTimeout(timer); resolve(); };
          lane.port.postMessage('flush');
        });
      }
      lane.release();
    }));
    if (sessions.get(key.id) === stop) sessions.delete(key.id);
  }
  sessions.set(key.id,stop);
  async function open(source) {
    let stream, context, node, ended = false, offset, count = 0;
    const lane = { release() {
      ended = true;
      if (node) node.port.onmessage = null;
      stopTracks(stream);
      if (context && context.state !== 'closed') void context.close().catch(() => {});
    }};
    lanes.push(lane);
    function send(state, frame) {
      void invoke('meeting:audio',{...key,source,state,...frame}).then(ok => {
        if (!ok) void stop(false);
      }).catch(() => {
        void stop(false);
        void invoke(key.roomId ? 'meeting:stop' : 'dictation:cancel',key).catch(() => {});
      });
    }
    function fail(error) {
      if (ended || closed) return;
      lane.release();
      send(error?.name === 'NotAllowedError' ? 'denied' : 'unavailable');
    }
    try {
      stream = source === 'local' ? await devices.getUserMedia({audio:true}) :
        await (display ?? displayAudio(devices));
      if (closed) return stopTracks(stream);
      const [track] = stream.getAudioTracks();
      if (!track || track.readyState === 'ended') return fail();
      track.onended = fail;
      context = new AudioContext({sampleRate:16000});
      await Promise.all([context.resume(),context.audioWorklet.addModule(new URL('./crewlink-pcm.js', document.baseURI).href)]);
      if (closed || ended) return;
      node = new AudioWorkletNode(context,'crewlink-pcm',{channelCount:1,channelCountMode:'explicit',numberOfOutputs:0});
      node.onprocessorerror = fail;
      lane.port = node.port;
      offset = Math.max(0, Date.now() - state.startedAt);
      node.port.onmessage = ({data}) => {
        if (!data) return lane.drained?.();
        const {samples,level} = data;
        const text = btoa(String.fromCharCode(...new Uint8Array(samples.buffer)));
        send('pcm',{text,level,at:offset + Math.round(count / 16)});
        count += samples.length;
      };
      context.createMediaStreamSource(stream).connect(node);
      send('listening');
    } catch (error) { fail(error); }
  }
  for (const source of Object.keys(state.status)) void open(source);
  return stop;
}

export async function captureRequest(channel, payload, invoke, devices = navigator.mediaDevices) {
  const {id,roomId} = payload;
  const key = roomId ? {id,roomId} : {id};
  if (channel.endsWith(':stop') || channel.endsWith(':cancel')) {
    await sessions.get(id)?.(channel !== 'dictation:cancel');
  }
  const request = invoke(channel,payload);
  let display;
  if (channel === 'meeting:live' && payload.remote) {
    // The live request validates the room and selected tracks before granting capture.
    // Poll once while ASR warms up so Chromium still sees the original click.
    const pending = await Promise.race([request,invoke('meeting:poll',key)]);
    if (pending.displayPending) {
      display = displayAudio(devices);
      display.catch(() => {}); // open() reports the track-specific failure once ASR is ready.
    }
  }
  let result;
  try { result = await request; }
  finally {
    if (!result?.running && display) void display.then(stopTracks,()=>{});
  }
  if (!result.web) return result;
  if (!id) return audioCapabilities(result,devices);
  if (!result.running) await sessions.get(id)?.(false);
  else if (channel === 'meeting:live' || channel === 'dictation:start') webCapture(key,result,invoke,devices,display);
  return result;
}
