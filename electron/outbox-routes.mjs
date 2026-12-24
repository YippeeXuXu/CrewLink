import { CHAT_LIMITS } from '../packages/shared/collaboration-limits.js';
import { revisionSchema } from './delivery-routes.mjs';
import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';
import { requireOwner } from '../packages/runtime/shared.mjs';

const object = properties => ({ type: 'object', properties });
const string = (maxLength, minLength = 1) => ({ type: 'string', maxLength, minLength });
const optional = schema => ({ ...schema, optional: true });
const identifier = { ...string(256), pattern: /^[A-Za-z0-9_.:-]+$/ };
const ids = (maxItems, items = identifier) => ({ type: 'array', maxItems, items });
const attachment = object({ id: identifier, name: string(255), kind: { type: 'string', enum: ['file', 'image'] }, size: optional({ type: 'number', integer: true, minimum: 0, maximum: 50 * 1024 * 1024 }) });
const vision = object({ employeeId: identifier, accountId: { ...string(47), pattern: /^[A-Za-z0-9_-]+$/ }, modelId: string(256), baseUrl: string(2048) });
const draftFields = { text: string(CHAT_LIMITS.text, 0), attachments: ids(CHAT_LIMITS.attachments, attachment),
  replyTo: optional(identifier), delivery: optional(revisionSchema), target: optional(identifier),
  vision: optional(vision), sendOriginal: optional({ type: 'boolean' }) };
const itemSchema = {
  ...object({ projectId: optional(identifier), targets: ids(CHAT_LIMITS.targets), ...draftFields }),
  validate: item => (item.delivery?.kind !== 'attachment' || item.replyTo) && item.targets.length > 0 && new Set(item.targets).size === item.targets.length && (item.projectId || item.targets.length === 1) && (item.text.trim() || item.attachments.length),
};
export const OUTBOX_SCHEMAS = Object.freeze({
  'outbox:list': object({}),
  'draft:save': object({ roomId: identifier, draft: optional(object({...draftFields, recipients:optional(ids(CHAT_LIMITS.targets)), triggerMessageId:optional(identifier)})) }),
  'draft:read': object({ roomId: identifier }),
  'outbox:pause': object({ roomId: identifier, paused: { type: 'boolean' }, targets:optional(ids(CHAT_LIMITS.targets)) }),
  'outbox:change': object({ id: identifier, text: optional(string(CHAT_LIMITS.text, 0)), swap: optional(identifier) }),
  'outbox:steer': object({ id: identifier, runId: identifier }),
  'outbox:save': object({ id: identifier, item: itemSchema }),
  'outbox:remove': object({ id: identifier }),
  'outbox:send': object({ id: identifier, retry: optional({ type: 'boolean' }) }),
});

const dispatching = new Set();
const roomOf = item => item.projectId ?? `private:local-owner:owner:${item.targets[0]}`;

function processAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function sendPayload(id, { projectId, targets, text, attachments, replyTo, delivery, vision }) {
  return { ...(projectId ? { projectId } : {}), ...(targets.length === 1 ? { employeeId: targets[0] } : { employeeIds: targets }), text,
    triggerMessageId: id, ...(vision && { vision }), attachments: attachments.map(({ id }) => ({ id })), ...(replyTo && { replyTo: { messageId: replyTo } }), ...(delivery && { delivery }), waitForAll: true };
}

export function outboxHandlers({ dataDir, actor, sendChat, inspectSubmission, steerChat, restoreDraft, requireRoomId }) {
  const filename = join(dataDir, 'outbox.sqlite');
  function access(work) {
    requireOwner(actor);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const fd = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try { if (!fstatSync(fd).isFile()) throw new CrewLinkError('outbox/unavailable'); }
    finally { closeSync(fd); }
    const db = new DatabaseSync(filename);
    try {
      db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS drafts (room TEXT PRIMARY KEY, item TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS paused_rooms (room TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS paused_targets (room TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY(room,target));
        CREATE TABLE IF NOT EXISTS steering (id TEXT PRIMARY KEY REFERENCES outbox(id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS outbox (id TEXT NOT NULL UNIQUE, room TEXT NOT NULL, item TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','sending','failed','checking')), pid INTEGER);`);
      return work(db);
    } finally { db.close(); }
  }
  function transact(db, work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function inspect(id, roomId, targets, steering = false) {
    try {
      const status = inspectSubmission({ roomId, triggerMessageId: id, targets, steering })?.status;
      return ['accepted', 'absent'].includes(status) ? status : 'uncertain';
    } catch { return 'uncertain'; }
  }
  const active = row => dispatching.has(`${filename}:${row.id}`) || processAlive(row.pid);
  const saveStatus = (db, id, status) => db.prepare('UPDATE outbox SET status = ?, pid = NULL WHERE id = ?').run(status, id);
  const remove = (db, id) => db.prepare('DELETE FROM outbox WHERE id = ?').run(id);
  const publicItem = (row, item = JSON.parse(row.item)) => ({ id: row.id, roomId: row.room, status: row.status, item });

  function pauseState(db,room) {
    if (db.prepare('SELECT 1 FROM paused_rooms WHERE room=?').get(room)) return {paused:true};
    const targets = db.prepare('SELECT target FROM paused_targets WHERE room=?').all(room).map(row=>row.target);
    return targets.length ? {paused:true,pausedTargets:targets} : {paused:false};
  }
  function blockedByPause(db,room,targets) {
    const state=pauseState(db,room);
    return state.paused && (!state.pausedTargets || state.pausedTargets.some(id=>targets.includes(id))) ? state : null;
  }
  const steering = (db, id) => Boolean(db.prepare('SELECT 1 FROM steering WHERE id=?').get(id));
  const routes = {
    'draft:read': ({roomId}) => access(db => {
      requireRoomId?.(roomId);
      const row = db.prepare('SELECT item FROM drafts WHERE room=?').get(roomId);
      const draft = row && JSON.parse(row.item);
      if (draft?.triggerMessageId && (db.prepare('SELECT 1 FROM outbox WHERE room=? AND id=?').get(roomId,draft.triggerMessageId) ||
          inspect(draft.triggerMessageId, roomId, draft.recipients ?? [], true) === 'accepted')) {
        db.prepare('DELETE FROM drafts WHERE room=?').run(roomId);
        return pauseState(db,roomId);
      }
      return {...pauseState(db,roomId), draft: draft && restoreDraft ? restoreDraft(roomId,draft) : draft};
    }),
    'draft:save': ({roomId,draft}) => access(db => {
      requireRoomId?.(roomId);
      if (draft) db.prepare('INSERT OR REPLACE INTO drafts VALUES (?,?)').run(roomId,JSON.stringify(draft));
      else db.prepare('DELETE FROM drafts WHERE room=?').run(roomId);
      return {saved:true};
    }),
    'outbox:pause': ({roomId,paused,targets}) => access(db => transact(db, () => {
      requireRoomId?.(roomId);
      if (!paused) {
        db.prepare('DELETE FROM paused_rooms WHERE room=?').run(roomId);
        db.prepare('DELETE FROM paused_targets WHERE room=?').run(roomId);
      } else if (targets?.length) {
        const hold=db.prepare('INSERT OR IGNORE INTO paused_targets VALUES (?,?)');
        for (const target of targets) hold.run(roomId,target);
      } else db.prepare('INSERT OR IGNORE INTO paused_rooms VALUES (?)').run(roomId);
      return pauseState(db,roomId);
    })),
    'outbox:change': ({id,text,swap}) => access(db => transact(db, () => {
      const editable = key => {
        const row = db.prepare('SELECT rowid,* FROM outbox WHERE id=?').get(key);
        if (!row || !['pending','failed'].includes(row.status)) throw new CrewLinkError('outbox/conflict');
        return row;
      };
      const row = editable(id);
      if (swap && text === undefined) {
        const other = editable(swap);
        if (row.room !== other.room || swap === id) throw new CrewLinkError('outbox/conflict');
        const ordered = db.prepare('SELECT id,rowid,status FROM outbox WHERE room=? AND rowid BETWEEN ? AND ? ORDER BY rowid')
          .all(row.room,Math.min(row.rowid,other.rowid),Math.max(row.rowid,other.rowid));
        if (ordered.some(entry=>!['pending','failed'].includes(entry.status))) throw new CrewLinkError('outbox/conflict');
        const move = db.prepare('UPDATE outbox SET rowid=? WHERE id=?');
        if (row.rowid > other.rowid) ordered.reverse();
        move.run(-row.rowid,id);
        for (let i=1;i<ordered.length;i++) move.run(ordered[i-1].rowid,ordered[i].id);
        move.run(other.rowid,id);
      } else {
        const item = JSON.parse(row.item);
        if (swap || text === undefined || (!text.trim() && !item.attachments.length)) throw new CrewLinkError('outbox/conflict');
        db.prepare('UPDATE outbox SET item=? WHERE id=?').run(JSON.stringify({...item,text}),id);
      }
      return {changed:true};
    })),
    'outbox:list': () => access(db => transact(db, () => db.prepare('SELECT * FROM outbox ORDER BY rowid').all().flatMap(row => {
      const item = JSON.parse(row.item);
      if ((row.status === 'sending' && active(row)) || !['sending', 'checking'].includes(row.status)) return [publicItem(row, item)];
      const status = inspect(row.id, row.room, item.targets, steering(db,row.id));
      if (status === 'accepted') { remove(db, row.id); return []; }
      row.status = status === 'absent' ? 'failed' : 'checking';
      saveStatus(db, row.id, row.status);
      return [publicItem(row, item)];
    }))),
    'outbox:save': ({ id, item }) => access(db => transact(db, () => {
      const roomId = roomOf(item), serialized = JSON.stringify(item);
      const existing = db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
      if (existing) {
        if (existing.item !== serialized) throw new CrewLinkError('outbox/conflict');
        return { status: 'saved', row: publicItem(existing) };
      }
      const status = inspect(id, roomId, item.targets);
      if (status === 'accepted') return { status: 'sent' };
      const queueStatus = status === 'absent' ? 'pending' : 'checking';
      db.prepare('INSERT INTO outbox (id,room,item,status) VALUES (?,?,?,?)').run(id, roomId, serialized, queueStatus);
      return { status: 'saved', row: { id, roomId, status: queueStatus, item } };
    })),
    'outbox:remove': ({ id }) => access(db => transact(db, () => {
      const row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
      if (row?.status === 'sending' && active(row)) throw new CrewLinkError('outbox/in-progress');
      remove(db, id);
      return { removed: true };
    })),
    'outbox:send': input => dispatch(input),
    'outbox:steer': ({id,runId}) => dispatch({id,retry:true},runId),
  };
  return routes;
  async function dispatch({ id, retry = false },runId) {
      const key = `${filename}:${id}`;
      const claim = access(db => transact(db, () => {
        const row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
        if (!row) return { status: 'removed' };
        const item = JSON.parse(row.item);
        const hold=blockedByPause(db,row.room,item.targets);
        if (hold) return {status:'paused',...hold};
        if (runId && (item.targets.length !== 1 || item.delivery)) return {status:'unsupported'};
        const earlier = db.prepare('SELECT item FROM outbox WHERE room=? AND rowid < (SELECT rowid FROM outbox WHERE id=?)').all(row.room,id);
        if (!runId && earlier.some(previous=>JSON.parse(previous.item).targets.some(target=>item.targets.includes(target)))) return { status:'blocked' };
        if (row.status === 'sending') return { status: 'sending' };
        if (row.status === 'checking' || (row.status === 'failed' && !retry)) return { status: row.status };
        const status = inspect(id, row.room, item.targets, steering(db,id));
        if (status === 'accepted') { remove(db, id); return { status: 'sent' }; }
        if (status === 'uncertain') { saveStatus(db, id, 'checking'); return { status: 'checking' }; }
        db.prepare(runId ? 'INSERT OR IGNORE INTO steering VALUES (?)' : 'DELETE FROM steering WHERE id=?').run(id);
        db.prepare("UPDATE outbox SET status='sending', pid=? WHERE id=?").run(process.pid, id);
        return { status: 'claimed', item, room: row.room };
      }));
      if (claim.status !== 'claimed') return claim;
      dispatching.add(key);
      try {
        const payload = sendPayload(id, claim.item);
        const checkPaused = () => {
          if (access(db=>blockedByPause(db,claim.room,claim.item.targets))) throw new CrewLinkError('outbox/paused');
        };
        const response = runId ? await steerChat({...payload,roomId:claim.room,runId},checkPaused) : await sendChat(payload,checkPaused);
        if (runId && response?.messageId !== id) throw new CrewLinkError('outbox/conflict');
        access(db => remove(db, id));
        return { status: 'sent', ...(response?.skippedEmployeeIds?.length ? { partial: true } : {}) };
      } catch (error) {
        return access(db => transact(db, () => {
          const status = inspect(id, claim.room, claim.item.targets, Boolean(runId));
          if (status === 'accepted') { remove(db, id); return { status: 'sent' }; }
          if (status==='absent' && error?.code==='outbox/paused') {
            saveStatus(db,id,'pending');
            return {status:'paused',...pauseState(db,claim.room)};
          }
          const busy = !runId && status === 'absent' && String(error?.code ?? error?.message ?? error).includes('run/employee-busy');
          const queueStatus = busy ? 'pending' : status === 'absent' ? 'failed' : 'checking';
          saveStatus(db, id, queueStatus);
          return { status: busy ? 'busy' : queueStatus };
        }));
      } finally { dispatching.delete(key); }
  }
}
