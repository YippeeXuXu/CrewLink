import { decodeText } from '../../packages/shared/text-decoding.js';
import { splitSpeaker } from '../../packages/shared/meeting-speakers.js';
import { extractMentionedEmployeeIds } from '../../packages/shared/mentions.js';

const clockPattern = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/;
const plainTime = /^(?:\[|【)?((?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)(?:\]|】|\s+)\s*/;
const side = /^(?:\[(本方|我方\/现场|对方|参会对方)\]|【(本方|我方\/现场|对方|参会对方)】|(本方|我方\/现场|对方|参会对方)\s*[:：])\s*/;
const invalid = () => { throw new Error('meeting/format'); };
function offset(value) {
  const parts = value.match(clockPattern);
  if (!parts || +parts[2] > 59 || +parts[3] > 59) invalid();
  return ((+(parts[1] ?? 0) * 60 + +parts[2]) * 60 + +parts[3]) * 1000 + +(parts[4] ?? '').padEnd(3, '0');
}
function cue(line, source, at) {
  const prefix = line.match(side);
  if (prefix) {
    source = ['本方', '我方/现场'].includes(prefix[1] ?? prefix[2] ?? prefix[3]) ? 'local' : 'remote';
    line = line.slice(prefix[0].length);
  }
  const text = line.trim();
  if (!text) return null;
  const parsed = splitSpeaker(text);
  if (parsed.speakerId === 'me') source = 'local';
  else if (parsed.speakerId || parsed.speakerName) source = 'remote';
  return { source, ...parsed, ...(at !== undefined && { at }) };
}

// Text stays in the sandboxed renderer, including any user-selected file's bytes.
// Only bounded, structured subtitle rows cross the desktop bridge.
export function parseCaptions(raw, source = 'unknown') {
  const text = raw.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').trim();
  if (!text || text.includes('\0')) invalid();
  const subtitles = /^WEBVTT(?:\s|$)/u.test(text) || /^\s*\d[\d:. ,]*-->/mu.test(text);
  const result = [];
  const append = (line, at) => {
    const item = cue(line, source, at);
    if (item) result.push(item);
  };
  if (subtitles) {
    for (const block of text.split(/\n[ \t]*\n+/u)) {
      if (!block.trim()) continue;
      const lines = block.trim().split('\n').map(line => line.trim());
      if (/^(?:WEBVTT|STYLE|REGION|NOTE)(?:\s|$)/u.test(lines[0]) && !lines.some(line => line.includes('-->'))) continue;
      if (!lines[0].includes('-->')) lines.shift(); // optional cue identifier
      const stamp = lines.shift()?.match(/^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/u);
      if (!stamp || lines.some(line => line.includes('-->'))) invalid();
      const start = offset(stamp[1]);
      if (offset(stamp[2]) < start) invalid();
      const line = lines.join(' ').replace(/<v(?:\.[^ >]{1,100})?\s+([^>]{1,120})>/gu, '$1：')
        .replace(/<\/?(?:v|b|i|u|c|ruby|rt)(?:\.[^>]{1,100})?>/gu, '').replace(/<\d[\d:.]{4,16}>/gu, '');
      append(line, start);
    }
  } else {
    for (const line of text.split('\n').map(part => part.trim()).filter(Boolean)) {
      const stamp = line.match(plainTime);
      if (stamp) append(line.slice(stamp[0].length), offset(stamp[1]));
      else append(line);
    }
  }
  if (!result.length) invalid();
  return result;
}

// Keep each original timed cue intact so the store can assign its speaker
// and stable part numbers before deduplicating repeated subtitle files.
export function* captionBatches(cues) {
  let rows=[],chars=0;
  for (const cue of cues) {
    if (rows.length && (rows.length>=5000 || chars+cue.text.length>250000)) {
      yield rows;
      rows=[];
      chars=0;
    }
    rows.push(cue);
    chars+=cue.text.length;
  }
  if (rows.length) yield rows;
}

export async function readCaptionFile(file) {
  if (!/\.(srt|vtt|txt)$/iu.test(file.name)) throw new Error('meeting/file');
  let text;
  try { text = decodeText(await file.arrayBuffer()); }
  catch { throw new Error('meeting/file'); }
  if (!text.trim() || text.includes('\0')) invalid();
  return text;
}

export function meetingDraft(text, target, recipients) {
  if (!text.trim() || !recipients.some(person => person.id === target)) throw new Error('meeting/recipient');
  const mentioned = extractMentionedEmployeeIds(text, recipients, { includeAll: true });
  if (mentioned.some(id => id !== target)) throw new Error('meeting/mentions');
  return { target, text: text.trim(), attachments: [], replyTo: null };
}

export const speakerLabel = source => ({ local: '我方/现场', remote: '参会对方' })[source] ?? '未区分';
export const meetingTime = at => [Math.floor(at / 60000), Math.floor(at / 1000) % 60]
  .map(part => String(part).padStart(2, '0')).join(':');

export function captureGuidance({ running, status = {}, cancelled, web, reason }) {
  if (reason) return [reason + (running && status.local==='listening' && ['denied','unavailable'].includes(status.remote)
    ? '当前仅录制麦克风。' : '')];
  if (cancelled) return [];
  const settings = '请前往 macOS 系统设置 → 隐私与安全 → ';
  if (Object.values(status).includes('speech-denied')) {
    return ['语音识别未授权。' + settings + '「语音识别」允许 CrewLink，然后重新开启转写。'];
  }
  const names = { local: '麦克风', remote: '系统声音' };
  return Object.entries(status).flatMap(([source, state]) => {
    if (running && source==='remote' && state==='reconnecting') return ['系统声音中断，正在自动重连。已录字幕保留。'];
    if (!['denied', 'unavailable'].includes(state)) return [];
    const other = source === 'local' ? 'remote' : 'local';
    const fallback = running && status[other] === 'listening' ? '，当前仅录制' + names[other] : '';
    if (web) return [names[source] + (state === 'denied' ? '未授权' : '不可用') + fallback +
      (source === 'local' ? '。请检查麦克风和系统隐私设置。' : '。请检查系统播放设备和系统音频采集支持。')];
    const pane = source === 'local' ? '「麦克风」' : '「录屏与系统录音」（旧版为「屏幕录制」）';
    return [names[source] + (state === 'denied' ? '未授权' : '不可用') + fallback + '。' +
      (state === 'denied' ? settings + pane + '允许 CrewLink，再重新开启转写。'
        : '请检查音频设备和本机普通话识别支持。')];
  });
}

function destination(roomId) {
  const prefix = 'private:local-owner:owner:';
  if (roomId.startsWith(prefix)) return { employeeId: roomId.slice(prefix.length) };
  if (!roomId || roomId.startsWith('private:')) throw new Error('meeting/recipient');
  return { projectId: roomId };
}

const dispatchId = id => 'meeting:' + id;

export async function meetingSent(invoke, roomId, id) {
  const messages = await invoke('chat:listMessages', destination(roomId));
  return messages.some(message => message.messageId === dispatchId(id));
}

// One user message per meeting, including after a renderer restart or lost reply.
// Only the selected employee is targeted. Never infer recipients from a transcript.
export async function dispatchMeeting(invoke, { roomId, meeting, target, recipients, work = '' }) {
  const person = recipients.find(row => row.id === target && row.status !== 'disabled');
  const room = destination(roomId);
  if (!person || ('employeeId' in room && room.employeeId !== target) || !meeting.id ||
      meeting.endedAt == null || !meeting.minutes.trim()) throw new Error('meeting/recipient');
  const text = '【会议纪要】\n' + meeting.minutes.trim() +
    (work.trim() ? '\n\n【待办】\n@' + person.name + ' ' + work.trim() : '\n\n@' + person.name);
  if (/[@＠]所有人/u.test(text) || recipients.some(row => row.id !== target && row.name === person.name))
    throw new Error('meeting/mentions');
  meetingDraft(text, target, recipients);
  if (await meetingSent(invoke, roomId, meeting.id)) return 'recorded';
  const saved = await invoke('meeting:read', { roomId, id: meeting.id });
  if (saved.revision !== meeting.revision || saved.minutes !== meeting.minutes || saved.endedAt == null)
    throw new Error('meeting/changed');
  try {
    await invoke('chat:send', { ...room, employeeId: target, text, triggerMessageId: dispatchId(meeting.id), waitForAll: true });
    return 'sent';
  } catch (error) {
    if (await meetingSent(invoke, roomId, meeting.id)) return 'recorded';
    throw error;
  }
}

export function engineLabel(engine) {
  if (engine === 'sensevoice') return 'SenseVoice 高精度引擎（支持多人声纹分离）';
  if (engine === 'system') return 'macOS 系统自带识别（双轨：我 / 对方）';
  return '当前设备仅支持导入字幕';
}
