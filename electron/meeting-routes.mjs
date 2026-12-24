import { localSpeaker } from '../packages/shared/meeting-speakers.js';
import { modelMeetingMinutes } from '../packages/runtime/meeting-notes.mjs';
import { CrewLinkError, requireOwner } from '../packages/runtime/shared.mjs';
import { createMeetingStore } from '../packages/runtime/meeting-store.mjs';

const object = properties => ({ type: 'object', properties });
const text = maxLength => ({ type: 'string', maxLength, minLength: 1, pattern: /^[^\x00]+$/u, validate: value => Boolean(value.trim()) });
const integer = (minimum, maximum) => ({ type: 'number', integer: true, minimum, maximum });
const room = { roomId: { ...text(256), pattern: /^[A-Za-z0-9_.:-]+$/ } };
const meeting = { ...room, id: { ...text(36), pattern: /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/ } };
const mutate = { ...meeting, expectedRevision: integer(1, Number.MAX_SAFE_INTEGER) };
const speakerId = { ...text(16), pattern: /^(?:me|local-[1-9]\d{0,3}|remote(?:-[1-9]\d{0,3})?|unknown)$/u };
const name = { ...text(32), pattern: /^[^\x00-\x1f\x7f@＠\u2028\u2029]+$/u };
const cues = {
  type: 'array', maxItems: 5000,
  items: object({
    source: { type: 'string', enum: ['local', 'remote', 'unknown'] },
    speakerId: { ...speakerId, optional: true }, speakerName: { ...name, optional: true },
    text: { type: 'string', maxLength: Number.MAX_SAFE_INTEGER, pattern: /^[^\x00]*$/u }, at: { ...integer(0, 359999999), optional: true },
  }),
  validate: values => values.every(cue =>
    (!cue.speakerName || (!cue.speakerId && cue.source === 'remote')) &&
    (!cue.speakerId || (cue.source === 'local' ? localSpeaker(cue.speakerId) :
      cue.source === 'remote' ? cue.speakerId.startsWith('remote') : cue.speakerId === 'unknown'))) && values.some(item => item.text.trim()) && (values.length===1 || values.reduce((n, item) => n + item.text.length, 0) <= 250000),
};
export const MEETING_SCHEMAS = Object.freeze({
  'meeting:audio': {
    ...object({ id:meeting.id, roomId:{...room.roomId,optional:true},
      source:{type:'string',enum:['local','remote']},
      state:{type:'string',enum:['pcm','listening','denied','unavailable']},
      at:{...integer(0,359999999),optional:true},level:{type:'number',minimum:0,maximum:1,optional:true},
      text:{...text(8536),pattern:/^[A-Za-z0-9+/]+={0,2}$/,optional:true} }),
    validate: p => p.state === 'pcm' ? p.at !== undefined && p.level !== undefined &&
      p.text?.length % 4 === 0 && Buffer.from(p.text,'base64').length % 4 === 0 :
      p.text === undefined && p.at === undefined && p.level === undefined,
  },
  'dictation:start': object({ id:meeting.id }),
  'dictation:poll': object({ id:meeting.id }),
  'dictation:stop': object({ id:meeting.id }),
  'dictation:cancel': object({ id:meeting.id }),
  'meeting:renameSpeaker': object({ ...room, meetingId: meeting.id, speakerId, name }),
  'meeting:asrStatus': object({}),
  'meeting:configureAsr': object({ enabled: { type: 'boolean' } }),
  'meeting:downloadAsr': object({}),
  'meeting:live': { ...object({...meeting,local:{type:'boolean'},remote:{type:'boolean'}}),validate:input=>input.local||input.remote },
  'meeting:poll': object(meeting),
  'meeting:stop': object(meeting),
  'meeting:cancel': object(meeting),
  'meeting:retry': object(meeting),
  'meeting:list': object({ ...room, offset: { ...integer(0, Number.MAX_SAFE_INTEGER), optional: true } }),
  'meeting:read': object(meeting),
  'meeting:start': object({ ...room, title: { ...text(120), pattern: /^[^\x00\r\n]+$/u } }),
  'meeting:append': object({ ...mutate, cues }),
  'meeting:finish': object(mutate),
  'meeting:publish': object({ ...mutate, projectId: room.roomId, employeeId: { ...room.roomId, optional: true } }),
  'meeting:update': {
    ...object({ ...mutate, draft: { type: 'boolean', optional: true }, minutes: { type: 'string', maxLength: Number.MAX_SAFE_INTEGER, pattern: /^[^\x00]*$/u, optional: true },
      notes: { type: 'string', maxLength: Number.MAX_SAFE_INTEGER, pattern: /^[^\x00]*$/u, optional: true } }),
    validate: input => input.minutes === undefined ? input.notes !== undefined && input.draft === undefined : input.draft || Boolean(input.minutes.trim()),
  },
  'meeting:delete': object(mutate),
});

export function meetingRoutes(options) {
  const store = createMeetingStore(options);
  const handlers = Object.fromEntries(Object.keys(MEETING_SCHEMAS).map(channel => [channel, store[channel.split(':')[1]]]));
  // Split long cues in the store after speaker assignment, preserving part IDs for deduplication.
  handlers['meeting:append'] = input => store.append({ ...input, cues: input.cues.filter(item => item.text.trim()) });
  if (options.generate) handlers['meeting:finish'] = async input => {
    const snapshot = store.read(input);
    if (snapshot.revision !== input.expectedRevision || (!snapshot.cueCount && !snapshot.notes.trim())) {
      return store.finish(input);
    }
    // Never hold SQLite open in a transaction across inference. Recheck access and revision on commit.
    let generationError;
    const minutes = await modelMeetingMinutes({ ...snapshot, minutesFormat: options.getMinutesFormat?.() }, options.generate, options.timeoutMs, reason => { generationError = reason; });
    return store.finish(input, minutes ? { minutes, generatedBy: 'model' } : { generationError });
  };
  handlers['meeting:publish'] = input => {
    const record = store.read(input);
    if (record.revision !== input.expectedRevision || record.endedAt == null || !record.minutes.trim())
      throw new CrewLinkError('meeting/changed');
    return options.publish(record, input);
  };
  const capture=options.capture;
  const unavailable={available:false,running:false};
  // Autosaves and renames advance the same revision used by the next live caption.
  for (const method of ['renameSpeaker', 'update']) handlers['meeting:' + method] = input => {
    const result = store[method](input);
    capture?.syncRevision?.({ id: result.id, roomId: input.roomId }, result.revision);
    return result;
  };
  handlers['meeting:audio'] = input => {
    requireOwner(options.actor);
    return capture?.audio(input) ?? false;
  };
  for (const [channel, method] of [['asrStatus', 'status'], ['downloadAsr', 'download'], ['configureAsr', 'configure']]) {
    handlers['meeting:' + channel] = input => {
      requireOwner(options.actor);
      if (!capture?.available || !capture.asr) return { engine:'unavailable' };
      const result = capture.asr[method](input);
      if (!capture.web) return result;
      return Promise.resolve(result).then(info => ({...info, web:true, loopback:capture.platform === 'win32',
        engine:info.ready && info.enabled ? 'sensevoice' : 'unavailable'}));
    };
  }
  for (const action of ['start','poll','stop','cancel']) {
    handlers['dictation:' + action] = ({id}) => {
      requireOwner(options.actor);
      if (!capture) return unavailable;
      if (action === 'start') return capture.dictate(id);
      if (action === 'cancel') return capture.cancelDictation(id);
      return capture[action]({id});
    };
  }
  handlers['meeting:live']=input=>capture?.start(input,store) ?? unavailable;
  handlers['meeting:poll']=input=>capture?.poll(input) ?? unavailable;
  handlers['meeting:stop']=input=>capture?.stop(input) ?? unavailable;
  handlers['meeting:cancel']=input=>{
    requireOwner(options.actor);
    return capture?.cancel(input) ?? unavailable;
  };
  handlers['meeting:retry']=input=>capture?.retry(input,store) ?? unavailable;
  return { handlers, close(){capture?.close();store.close();} };
}
