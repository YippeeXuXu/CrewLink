import { join } from 'node:path';
import { CrewLinkError, id, openDatabase } from './shared.mjs';
import { createMeetingStore } from './meeting-store.mjs';
import { localSpeaker } from '../shared/meeting-speakers.js';

const invalid = () => { throw new CrewLinkError('profile/invalid'); };
function text(value, limit, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > limit || (!allowEmpty && !value.trim()) || value.includes('\0')) invalid();
  return value;
}
function integer(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value;
}
function uuid(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)) invalid();
  return value;
}
function list(value, max, min = 0) {
  if (!Array.isArray(value) || value.length < min || value.length > max) invalid();
  return value;
}
function ids(value, max, min) {
  const keys = list(value,max,min).map(id);
  if (new Set(keys).size !== keys.length) invalid();
  return keys;
}
function topicRow(row, rooms, messages) {
  const { body } = row, room = id(row.room);
  if (!rooms.has(room)) return [];
  if (body.roomId !== room || body.topicId !== uuid(row.id)) invalid();
  const employeeIds = ids(body.employeeIds,Number.MAX_SAFE_INTEGER,1), messageIds = ids(body.messageIds,Number.MAX_SAFE_INTEGER,0);
  if (employeeIds.some(key => !rooms.get(room).has(key)) || messageIds.some(key => {
    const message = messages.get(key);
    return message?.roomId !== room || employeeIds.some(employee => !message.audience.includes('local:' + employee));
  })) return [];
  if (!Array.isArray(body.turns) || !body.turns.length) invalid();
  const turns = body.turns.map(turn => {
    const answers = list(turn.answers,employeeIds.length,employeeIds.length).map((answer,index) => {
      const employeeId = employeeIds[index];
      if (answer.employeeId !== employeeId) invalid();
      if (answer.failed === true) return { employeeId, failed:true };
      return { employeeId, text:text(answer.text,Number.MAX_SAFE_INTEGER) };
    });
    if (answers.every(answer => answer.failed)) invalid();
    return { text:text(turn.text,Number.MAX_SAFE_INTEGER), answers };
  });
  return [{ id:row.id, room, updated:integer(row.updated), body:{ roomId:room, topicId:row.id, title:text(body.title,80), employeeIds, messageIds, turns } }];
}

function meetingRow(row) {
  const names = row.speaker_names ?? {};
  const notes = row.notes === undefined ? '' : text(row.notes,Number.MAX_SAFE_INTEGER,true);
  const minutes = text(row.minutes,Number.MAX_SAFE_INTEGER,true);
  const generatedBy = row.generated_by ?? null;
  if (generatedBy !== null && !['model','local'].includes(generatedBy)) invalid();
  if (typeof names !== 'object' || Array.isArray(names)) invalid();
  const speakerName = value => {
    if (/[\x00-\x1f\x7f@＠\u2028\u2029]/u.test(text(value,32))) invalid();
    return value;
  };
  const ids = new Set();
  const cues = list(row.cues, Number.MAX_SAFE_INTEGER).map(cue => {
    if (!['local','remote','unknown'].includes(cue.source) || typeof cue.timed !== 'boolean') invalid();
    const speakerId = cue.speakerId ?? (cue.source === 'local' ? 'me' : cue.source);
    if (typeof speakerId !== 'string' || (cue.source === 'remote' ? !/^remote(?:-[1-9]\d{0,3})?$/u.test(speakerId)
        : cue.source === 'local' ? !localSpeaker(speakerId) : speakerId !== 'unknown')) invalid();
    ids.add(speakerId);
    return { speakerId, ...(cue.speakerName !== undefined && { speakerName:speakerName(cue.speakerName) }),
      ...(cue.part !== undefined && { part:integer(cue.part,0) }),
      source:cue.source, text:text(cue.text,2000), at:integer(cue.at,0,cue.timed ? 359999999 : Number.MAX_SAFE_INTEGER), timed:cue.timed };
  });
  for (const [key, value] of Object.entries(names)) {
    if (!ids.has(key)) invalid();
    speakerName(value);
  }
  if (cues.length !== row.cue_count ||
      (row.ended_at !== null && !cues.length && !notes.trim() && !minutes.trim()) || /[\r\n]/.test(row.title)) invalid();
  return { id:uuid(row.id), owner:row.owner, room_id:id(row.room_id), title:text(row.title,120), revision:integer(row.revision,1),
    started_at:integer(row.started_at), ended_at:row.ended_at === null ? null : integer(row.ended_at),
    cue_count:cues.length, cues, speaker_names:names, notes, minutes, generated_by:generatedBy };
}

export function portableConversations(rows, owner, employeeIds, messages) {
  const rooms = new Map([...employeeIds].map(key => ['private:' + owner + ':' + key,new Set([key])]));
  // Check external membership before the project index drops grants and peers.
  for (const project of rows.projects) {
    if (project.joinedLinkId || project.ownerPrincipalId !== owner ||
        project.members.some(member => /^(?:peer|human):/.test(member.principalId))) continue;
    const members = new Set(project.members.filter(member => member.principalId.startsWith('local:')).map(member => member.principalId.slice(6))
      .filter(key => employeeIds.has(key)));
    rooms.set(project.id,members);
  }
  const byMessage = new Map(messages.map(item => [item.messageId,item]));
  return {
    topics:rows.topics.flatMap(row => topicRow(row,rooms,byMessage)),
    meetings:rows.meetings.filter(row => row.owner === owner && rooms.has(row.room_id)).map(meetingRow),
  };
}

export function initializeConversations(dir, rows, actor) {
  if (rows.topics.length) {
    const db = openDatabase(join(dir,'topics.sqlite'));
    try { db.exec('CREATE TABLE topics(id TEXT PRIMARY KEY,room TEXT NOT NULL,updated INTEGER NOT NULL,body TEXT NOT NULL)'); }
    finally { db.close(); }
  }
  if (rows.meetings.length) {
    const roomId = rows.meetings[0].room_id;
    const meetings = createMeetingStore({dataDir:dir,actor,requireRoomId:key => { if (key !== roomId) invalid(); }});
    try { meetings.list({roomId}); }
    finally { meetings.close(); }
  }
}
export function insertConversations(db, rows) {
  if (rows.topics.length) {
    const insert = db.prepare('INSERT INTO topics.topics(id,room,updated,body) VALUES(?,?,?,?)');
    for (const row of rows.topics) insert.run(row.id,row.room,row.updated,JSON.stringify(row.body));
  }
  if (rows.meetings.length) {
    const insert = db.prepare('INSERT INTO meetings.meetings(id,owner,room_id,title,revision,started_at,ended_at,cue_count,cues,minutes,speaker_names,notes,generated_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const row of rows.meetings) insert.run(row.id,row.owner,row.room_id,row.title,row.revision,row.started_at,row.ended_at,row.cue_count,JSON.stringify(row.cues),row.minutes,JSON.stringify(row.speaker_names),row.notes,row.generated_by);
  }
}
