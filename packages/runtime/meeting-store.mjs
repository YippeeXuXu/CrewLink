import { defaultSpeaker, localSpeaker, splitSpeaker } from '../shared/meeting-speakers.js';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CrewLinkError, principalOf, requireOwner, transaction } from './shared.mjs';
import { draftMeetingMinutes, meetingInsights, meetingTimeline } from './meeting-notes.mjs';

const invalid = code => { throw new CrewLinkError('meeting/' + code); };
const summary = 'id, title, revision, started_at AS startedAt, ended_at AS endedAt, cue_count AS cueCount';

function* splitCue(cue) {
  const limit = 2000;
  if (cue.text.length <= limit) { yield cue; return; }
  let offset = 0, part = 0;
  while (offset < cue.text.length) {
    let end = Math.min(offset + limit, cue.text.length);
    if (end < cue.text.length) {
      const block = cue.text.slice(offset, end);
      const boundary = block.search(/[。！？；.!?;\n][^。！？；.!?;\n]*$/u);
      if (boundary >= 0) end = offset + boundary + 1;
      else if (/[\uD800-\uDBFF]$/u.test(block)) end--;
    }
    yield { ...cue, text:cue.text.slice(offset, end), part:part++ };
    offset = end;
  }
}

export function createMeetingStore({ dataDir, actor, requireRoomId, now = Date.now }) {
  let db;
  function access(roomId) {
    requireOwner(actor);
    requireRoomId(roomId);
    if (!db) {
      const filename = join(dataDir, 'meetings.sqlite');
      const fd = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      try { if (!fstatSync(fd).isFile()) invalid('unavailable'); }
      finally { closeSync(fd); }
      const connection = new DatabaseSync(filename);
      try {
        connection.exec(`PRAGMA busy_timeout=1000; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
          CREATE TABLE IF NOT EXISTS meetings (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, room_id TEXT NOT NULL, title TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1, started_at INTEGER NOT NULL, ended_at INTEGER,
            cue_count INTEGER NOT NULL DEFAULT 0, cues TEXT NOT NULL DEFAULT '[]', minutes TEXT NOT NULL DEFAULT '',
            speaker_names TEXT NOT NULL DEFAULT '{}', notes TEXT NOT NULL DEFAULT '', generated_by TEXT, generation_error TEXT
          );
          CREATE TABLE IF NOT EXISTS meeting_audio (
            segment INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
            source TEXT NOT NULL, at_ms INTEGER NOT NULL, wav BLOB NOT NULL
          );
          CREATE INDEX IF NOT EXISTS audio_by_meeting ON meeting_audio(meeting_id, segment);
          CREATE UNIQUE INDEX IF NOT EXISTS meeting_in_progress ON meetings(owner, room_id) WHERE ended_at IS NULL;
          CREATE INDEX IF NOT EXISTS meeting_history ON meetings(owner, room_id, started_at DESC);`);
        const columns = new Set(connection.prepare('PRAGMA table_info(meetings)').all().map(col => col.name));
        if (!columns.has('speaker_names')) {
          connection.exec("ALTER TABLE meetings ADD COLUMN speaker_names TEXT NOT NULL DEFAULT '{}'");
        }
        if (!columns.has('notes')) connection.exec("ALTER TABLE meetings ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
        if (!columns.has('generated_by')) connection.exec('ALTER TABLE meetings ADD COLUMN generated_by TEXT');
        if (!columns.has('generation_error')) connection.exec('ALTER TABLE meetings ADD COLUMN generation_error TEXT');
        db = connection;
      } catch (error) { connection.close(); throw error; }
    }
    return [principalOf(actor), roomId];
  }
  function read(scope, id) {
    const row = db.prepare(`SELECT ${summary}, cues, notes, minutes, generated_by AS generatedBy, generation_error AS generationError, speaker_names AS speakerNames,
      (SELECT COUNT(*) FROM meeting_audio WHERE meeting_id=meetings.id) AS pendingAudio
      FROM meetings WHERE owner=? AND room_id=? AND id=?`).get(...scope, id);
    if (!row) invalid('unavailable');
    return { ...row, speakerNames: JSON.parse(row.speakerNames), cues: JSON.parse(row.cues) };
  }
  function detail({ cues, ...row }) {
    const timeline = meetingTimeline(cues, row.speakerNames);
    return { ...row, timeline, insights: meetingInsights(timeline) };
  }
  function modify(input, change) {
    const scope = access(input.roomId);
    return transaction(db, () => {
      const row = read(scope, input.id);
      if (row.revision !== input.expectedRevision) invalid('changed');
      return change(row);
    });
  }
  return {
    list({ roomId, offset = 0 }) {
      const scope = access(roomId);
      const rows = db.prepare(`SELECT ${summary} FROM meetings WHERE owner=? AND room_id=?
        ORDER BY ended_at IS NULL DESC, started_at DESC, rowid DESC LIMIT 31 OFFSET ?`).all(...scope, offset);
      return { items: rows.slice(0, 30).map(row => ({ ...row })), more: rows.length > 30 };
    },
    read({ roomId, id }) { return detail(read(access(roomId), id)); },
    start({ roomId, title }) {
      const scope = access(roomId);
      return transaction(db, () => {
        if (db.prepare('SELECT 1 FROM meetings WHERE owner=? AND room_id=? AND ended_at IS NULL').get(...scope)) invalid('in-progress');
        const id = randomUUID();
        db.prepare('INSERT INTO meetings(owner,room_id,id,title,started_at) VALUES(?,?,?,?,?)').run(...scope, id, title.trim(), now());
        return detail(read(scope, id));
      });
    },
    // Only main-process capture can access the audio. Never include bytes in meeting details or backups.
    queueAudio({ roomId, id }, { source, at, wav }) {
      const scope = access(roomId);
      const result = db.prepare(`INSERT INTO meeting_audio(meeting_id, source, at_ms, wav)
        SELECT id, ?, ?, ? FROM meetings WHERE owner=? AND room_id=? AND id=? AND ended_at IS NULL`)
        .run(source, at, wav, ...scope, id);
      if (!result.changes) invalid('unavailable');
      return result.lastInsertRowid;
    },
    nextAudio({ roomId, id }, first) {
      const scope = access(roomId);
      return db.prepare(`SELECT segment, source, at_ms AS at, wav FROM meeting_audio JOIN meetings ON meeting_id=meetings.id
        WHERE owner=? AND room_id=? AND meeting_id=? AND segment>=? ORDER BY segment LIMIT 1`).get(...scope, id, first);
    },
    append(input, { revisionOnly = false, segment } = {}) {
      return modify(input, row => {
        if (segment != null) {
          // The cue and disposal of its audio commit together, including on retry after a restart.
          if (!db.prepare('DELETE FROM meeting_audio WHERE meeting_id=? AND segment=?').run(row.id, segment).changes) invalid('changed');
          row.pendingAudio--;
        } else if (row.endedAt !== null) invalid('ended');
        const fallback = Math.max(0, now() - row.startedAt);
        const aliases = new Map(), used = new Set();
        for (const cue of [...row.cues, ...input.cues]) {
          if (cue.speakerId) used.add(cue.speakerId);
          if (cue.speakerName && cue.speakerId) aliases.set(cue.speakerName, cue.speakerId);
        }
        let serial = 1;
        const key = (cue, part = cue.part) => (cue.speakerId ?? defaultSpeaker(cue.source)) + ':' + cue.at + ':' + (part ?? '') + ':' + cue.text;
        const seen = new Set(row.cues.filter(cue => cue.timed).map(cue => key(cue)));
        for (const item of input.cues) {
          const cue = { source: item.source, text: item.text.trim(), at: item.at ?? fallback, timed: item.at !== undefined };
          const parsed = item.speakerId || item.speakerName ? item : splitSpeaker(cue.text);
          if (cue.source !== 'local' && parsed.speakerName) {
            while (used.has('remote-' + serial)) serial++;
            cue.speakerName = parsed.speakerName;
            cue.speakerId = aliases.get(parsed.speakerName) ?? 'remote-' + serial;
            used.add(cue.speakerId);
            aliases.set(parsed.speakerName, cue.speakerId);
            row.speakerNames[cue.speakerId] ??= parsed.speakerName;
            cue.source = 'remote';
            cue.text = parsed.text.trim();
          } else if (parsed.speakerId && (cue.source === 'unknown' || (cue.source === 'local') === localSpeaker(parsed.speakerId))) {
            cue.speakerId = parsed.speakerId;
            cue.source = localSpeaker(parsed.speakerId) ? 'local' : 'remote';
            cue.text = parsed.text.trim();
          }
          cue.speakerId ??= defaultSpeaker(cue.source);
          for (const chunk of splitCue(cue)) {
            // Older backups retained the text and timestamp but lost the part number.
            if (chunk.timed && (seen.has(key(chunk)) || (chunk.part !== undefined && seen.has(key(chunk, null))))) continue;
            if (chunk.timed) seen.add(key(chunk));
            row.cues.push(chunk);
          }
        }
        const added = row.cues.length - row.cueCount;
        if (added) {
          row.cueCount = row.cues.length;
          row.revision++;
          db.prepare('UPDATE meetings SET cues=?, speaker_names=?, cue_count=?, revision=? WHERE id=?')
            .run(JSON.stringify(row.cues), JSON.stringify(row.speakerNames), row.cueCount, row.revision, row.id);
        }
        return revisionOnly ? { revision:row.revision } : { ...detail(row), added };
      });
    },
    renameSpeaker({ roomId, meetingId, speakerId, name }) {
      const scope = access(roomId);
      return transaction(db, () => {
        const row = read(scope, meetingId);
        if (!row.cues.some(cue => (cue.speakerId ?? defaultSpeaker(cue.source)) === speakerId)) invalid('unavailable');
        const previous = row.endedAt === null ? null : draftMeetingMinutes(detail(row));
        row.speakerNames[speakerId] = name.trim();
        row.revision++;
        const result = detail(row);
        if (previous !== null) {
          // Preserve handwritten notes. Only replace intact generated lines.
          const before = previous.split('\n'), after = draftMeetingMinutes(result).split('\n');
          const replacements = new Map(before.flatMap((line, i) => line !== after[i] ? [[line, after[i]]] : []));
          result.minutes = row.minutes.split('\n').map(line => replacements.get(line) ?? line).join('\n');
        }
        db.prepare('UPDATE meetings SET speaker_names=?, minutes=?, revision=? WHERE id=?')
          .run(JSON.stringify(row.speakerNames), result.minutes, result.revision, meetingId);
        return result;
      });
    },
    finish(input, generated) {
      return modify(input, row => {
        if (!row.cueCount && !row.notes.trim()) invalid('empty');
        const result = detail(row);
        result.generationError = generated?.generationError ?? null;
        if (generated?.minutes) {
          result.minutes = generated.minutes;
          result.generatedBy = generated.generatedBy;
        } else if (!row.minutes.trim()) {
          result.minutes = draftMeetingMinutes(result);
          result.generatedBy = 'local';
        } else {
          result.generationError ??= '未配置纪要生成模型';
        }
        result.endedAt ??= now();
        result.revision++;
        db.prepare('UPDATE meetings SET ended_at=?, minutes=?, generated_by=?, generation_error=?, revision=? WHERE id=?')
          .run(result.endedAt, result.minutes, result.generatedBy, result.generationError, result.revision, result.id);
        return result;
      });
    },
    update(input) {
      return modify(input, row => {
        if (input.minutes === undefined && input.notes === undefined) invalid('empty');
        if (input.minutes !== undefined) {
          if (row.endedAt === null) invalid('in-progress');
          if (input.minutes !== row.minutes) { row.generatedBy = null; row.generationError = null; }
          row.minutes = input.minutes;
        }
        if (input.notes !== undefined) {
          if (typeof input.notes !== 'string' || input.notes.includes('\0')) invalid('limit');
          row.notes = input.notes;
        }
        row.revision++;
        db.prepare('UPDATE meetings SET notes=?, minutes=?, generated_by=?, generation_error=?, revision=? WHERE id=?')
          .run(row.notes, row.minutes, row.generatedBy, row.generationError, row.revision, row.id);
        return detail(row);
      });
    },
    delete(input) {
      return modify(input, row => {
        db.prepare('DELETE FROM meetings WHERE id=?').run(row.id);
        return { removed: true };
      });
    },
    close() { db?.close(); db = undefined; },
  };
}
