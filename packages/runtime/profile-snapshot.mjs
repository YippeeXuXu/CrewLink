import { migratePermission, migrateProjectPolicy } from '../shared/employee-permissions.js';
import { scheduleFields, nextRun } from './scheduler-store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CrewLinkError, id, principalOf, requireOwner, transaction } from './shared.mjs';
import { WorkspaceStore } from './workspace-store.mjs';
import { FileCommitGateway } from './file-commit-gateway.mjs';
import { validateRelativeReadPath } from '../core/contracts/file-gateway.mjs';
import { SkillRegistry } from './skill-registry.mjs';
import { isRetiredSkill } from '../company-core/builtin-templates.js';
import { KnowledgeStore, isCommunication } from './knowledge-store.mjs';
import { Operations } from './operations.mjs';
import { UsageLedger } from './usage-ledger.mjs';
import { BusinessApps } from './business-apps.mjs';
import { validateConfig } from './business-schema.mjs';
import { initializeConversations, insertConversations, portableConversations } from './profile-conversations.mjs';

const files = ['workspace', 'knowledge', 'skills', 'operations', 'usage', 'business'];
const optionalFiles = ['topics', 'meetings', 'uploads'];
const invalid = () => { throw new CrewLinkError('profile/invalid'); };
const pick = (item, fields) => Object.fromEntries(fields.split(' ').filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]));
const data = row => JSON.parse(row.data);
const sql = {
  schedules: 'SELECT data FROM workspace.scheduled_tasks ORDER BY rowid',
  company: 'SELECT data FROM workspace.company WHERE id=\'company\'',
  user: 'SELECT data FROM workspace.settings WHERE id=\'userProfile\'',
  employees: 'SELECT data FROM workspace.employees ORDER BY rowid',
  importedTemplates: 'SELECT data FROM workspace.imported_templates ORDER BY rowid',
  templates: 'SELECT data FROM workspace.template_overrides',
  projects: 'SELECT data FROM workspace.projects ORDER BY rowid',
  uploads: `SELECT json_extract(data,'$.projectId') AS projectId, json_extract(data,'$.relPath') AS relPath,
    json_extract(data,'$.size') AS size, json_extract(data,'$.recordedAt') AS recordedAt,
    json_extract(data,'$.imported') AS imported, json_extract(data,'$.directoryHash') AS directoryHash
    FROM uploads.uploads WHERE json_extract(data,'$.status')='committed' AND json_extract(data,'$.directoryHash') IS NOT NULL ORDER BY rowid`,
  messages: 'SELECT seq,data FROM workspace.messages ORDER BY seq',
  knowledge: 'SELECT id,owner,scope,project_id,title,text,revision,source_key,permanent,enabled,created_at,updated_at,source,source_room_id,source_room_name,source_seq FROM knowledge.knowledge_entries',
  autoMemory: 'SELECT owner,enabled FROM knowledge.auto_memory_settings',
  autoCursors: 'SELECT owner,room_id,through_seq FROM knowledge.auto_memory_cursors',
  decisions: 'SELECT owner,id,state,evidence_json,entry_id FROM knowledge.knowledge_suggestions',
  compression: 'SELECT * FROM knowledge.knowledge_compression',
  skills: "SELECT data FROM skills.skills WHERE json_extract(data,'$.source') != 'synced'",
  events: 'SELECT seq,time,employee,project,risk,level,data FROM operations.events ORDER BY seq',
  usage: 'SELECT data FROM usage.usage_attempts WHERE pending=0 ORDER BY rowid',
  apps: 'SELECT id,projectId,version,updatedAt FROM business.apps',
  layouts: 'SELECT id,version,config,createdAt,restoredFrom FROM business.layouts',
  entries: 'SELECT id,appId,kind,key,payload,version,status,createdAt,resolvedAt FROM business.entries ORDER BY rowid',
  topics: 'SELECT id,room,updated,body FROM topics.topics',
  meetings: 'SELECT id,owner,room_id,title,revision,started_at,ended_at,cue_count,cues,minutes FROM meetings.meetings',
};

// Only fixed, trusted file and schema names are attached. Read all WAL snapshots in
// one transaction before yielding to any runtime writer. No copied database pages,
// schema, triggers, directory listings, pending approvals or provider bindings.
function connection(dir, readonly) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000');
    const attached = [];
    for (const name of [...files, ...optionalFiles]) {
      const filename = join(dir, name + '.sqlite');
      const stat = lstatSync(filename, { throwIfNoEntry:false });
      if (!stat && optionalFiles.includes(name)) continue;
      if (!stat?.isFile()) invalid();
      db.prepare('ATTACH DATABASE ? AS ' + name).run(pathToFileURL(filename).href + (readonly ? '?mode=ro' : '?mode=rw'));
      attached.push(name);
    }
    if (readonly) {
      db.exec('PRAGMA query_only=ON; BEGIN');
      db.prepare('SELECT ' + attached.map(name => '(SELECT COUNT(*) FROM ' + name + '.sqlite_schema)').join(',')).get();
    }
    return { db, attached };
  } catch (error) { db.close(); throw error; }
}

export function snapshot(dataDir, actor, redact = value => value, runtime, preferences) {
  requireOwner(actor);
  const { db, attached } = connection(dataDir, true);
  const rows = {};
  try {
    const minutes = db.prepare("SELECT data FROM workspace.settings WHERE id='meetingMinutesFormat'").get();
    if (minutes) preferences = { ...preferences, meetingMinutesFormat: data(minutes).value };
    for (const [key, query] of Object.entries(sql)) {
      rows[key] = [];
      if (optionalFiles.includes(key) && !attached.includes(key)) continue;
      let statement = query;
      if (key === 'meetings') {
        const columns = db.prepare('PRAGMA meetings.table_info(meetings)').all().map(column => column.name);
        const fields = ['minutes', 'speaker_names', 'notes', 'generated_by'].filter(field => columns.includes(field));
        statement = query.replace('minutes FROM', fields.join(',') + ' FROM');
      }
      for (const row of db.prepare(statement).iterate()) {
        if (key === 'messages') rows[key].push({ ...data(row), seq: row.seq });
        else if (key === 'topics') rows[key].push({ ...row, body: JSON.parse(row.body) });
        else if (key === 'meetings') rows[key].push({ ...row, cues: JSON.parse(row.cues), speaker_names: JSON.parse(row.speaker_names ?? '{}') });
        else if (key === 'events') rows[key].push({ ...row, data: data(row) });
        else rows[key].push(Object.hasOwn(row, 'data') ? data(row) : row);
      }
    }
  } finally { db.close(); }
  const filtered = portable({ createdAt: Date.now(), ...rows, preferences }, actor);
  filtered.topics = filtered.topics.filter(({ body }) => {
    try {
      for (const employeeId of body.employeeIds) runtime.engine.discussionSources({ ...body, employeeId }, actor);
      return true;
    } catch (error) {
      if (error instanceof CrewLinkError && /^(auth|employee)\//.test(error.code)) return false;
      throw error;
    }
  });
  // Redact in batches as a long-lived space can exceed V8's single-string limit.
  for (const [name,value] of Object.entries(filtered)) {
    if (!Array.isArray(value)) filtered[name]=redact(value);
    else for (let i=0; i<value.length; i+=512) {
      const batch=redact(value.slice(i,i+512));
      for (let j=0; j<batch.length; j++) value[i+j]=batch[j];
    }
  }
  return filtered;
}

const avatar = 'avatarPreset avatarTone avatarImage';
const messageFields = 'seq messageId roomId role text visibilityScope authorLabel createdAt';
const usageFields = 'attemptId runId status inputTokens outputTokens cachedTokens cacheReadTokens cacheWriteTokens outcome attribution createdAt employeeId projectId provider model purpose reportedTotalTokens';
const operationFields = 'time level kind action status risk run room employee durationMs target';

function projectRow(row, owner, employeeIds) {
  let coordinator = false;
  const members = [{ principalId: owner, role: 'coordinator' }], seen = new Set();
  for (const { principalId, role } of row.members) {
    if (!principalId.startsWith('local:') || !employeeIds.has(principalId.slice(6)) || seen.has(principalId)) continue;
    const primary = role === 'coordinator' && !coordinator;
    members.push({ principalId, role: primary ? 'coordinator' : role === 'member' ? 'member' : 'executor' });
    coordinator ||= primary;
    seen.add(principalId);
  }
  // Restore a download ban without carrying over any external identities or grants.
  return { coordinationMode: row.coordinationMode ?? 'coordinator_summary', ...pick(row, 'id name status goal description'),
    ...(row.allowExternalDownload === false && {allowExternalDownload:false}),
    ...migrateProjectPolicy(row), ownerPrincipalId: owner, members };
}

function localMessage(row, local, shared) {
  const authorPrincipalId = local(row.authorPrincipalId) ? row.authorPrincipalId : 'archived';
  const replyTo = row.replyTo ? pick(row.replyTo, 'messageId senderName excerpt') : null;
  const text = row.attachments?.length ? (row.text ? row.text + '\n' : '') + '〔附件未迁移〕' : row.text;
  // Stripping an external audience must not turn its messages into local evidence.
  const external = shared || row.external || row.joinedLinkId || row.kind === 'peer_dm' ||
    authorPrincipalId === 'archived' || row.audience.some(principal => !local(principal));
  return { ...pick(row, messageFields), text, authorPrincipalId, replyTo, audience: row.audience.filter(local),
    ...(external && {external:true}), ...(row.forwarded && {forwarded:true}), ...(row.partnerAssignment && {partnerAssignment:true}),
    fileIds: row.visibilityScope === 'file_read_required' ? [row.roomId] : [] };
}

function portablePreferences(settings, messages, projectIds, employeeIds) {
  const result = {};
  if (!settings) return result;
  const {quickCommands=[],pinnedRoomKeys=[],pinnedMessages=[],meetingMinutesFormat=''}=settings;
  if (typeof meetingMinutesFormat !== 'string' || meetingMinutesFormat.length > 4000 || meetingMinutesFormat.includes('\0')) invalid();
  if (meetingMinutesFormat) result.meetingMinutesFormat = meetingMinutesFormat;
  if (!Array.isArray(quickCommands) || !Array.isArray(pinnedRoomKeys) ||
    !Array.isArray(pinnedMessages)) invalid();
  if (quickCommands.length) result.quickCommands=quickCommands.map(({name,text})=>{
    if(typeof name!=='string' || !name.length || name.length>40 || typeof text!=='string' || !text.length || text.length>4000) invalid();
    return {name,text};
  });
  const rooms=new Set([...projectIds].map(key=>'project:'+key).concat([...employeeIds].map(key=>'employee:'+key)));
  const keys=[...new Set(pinnedRoomKeys.filter(key=>rooms.has(key)))];
  if(keys.length) result.pinnedRoomKeys=keys;
  const retained=new Map(messages.map(m=>[m.messageId,m.roomId]));
  const pins=pinnedMessages.flatMap(({roomId,messageIds})=>{
    if(!Array.isArray(messageIds)) invalid();
    if(!projectIds.has(roomId))return [];
    const ids=[...new Set(messageIds.filter(key=>retained.get(key)===roomId))];
    return ids.length?[{roomId,messageIds:ids}]:[];
  });
  if(pins.length) result.pinnedMessages=pins;
  return result;
}

// Apply the allowlist in both directions. In particular, a portable record
// cannot supply a directory binding, external grant, model URL or secret name.
export function portable(rows, actor) {
  const owner = principalOf(requireOwner(actor));
  const legacyMessages = !Object.hasOwn(rows,'autoMemory');
  rows = { schedules: [], decisions: [], autoMemory: [], autoCursors: [], importedTemplates: [], topics: [], meetings: [], uploads: [], ...rows };
  if (!Number.isSafeInteger(rows?.createdAt) || rows.createdAt < 0 ||
      Object.keys(sql).some(key => !Array.isArray(rows[key])) || rows.company.length !== 1 ||
      rows.user.length > 1 || !rows.employees.some(row => row.id === 'steward')) invalid();
  // Pre-upgrade backups may include dormant conversation memories. They never enter the knowledge base.
  const employees = rows.employees.map(row => ({ ...migratePermission(row, rows.company[0].permissionMode), ...pick(row,
    'id name role persona templateKey templateDetached modelTier reasoningEffort status tools ' + avatar) }));
  const employeeIds = new Set(employees.map(row => id(row.id)));
  const projects = rows.projects.filter(row => !row.joinedLinkId && row.ownerPrincipalId === owner)
    .map(row => projectRow(row, owner, employeeIds));
  const projectIds = new Set(projects.map(row => id(row.id)));
  const ownRoom = room => projectIds.has(room) || room.startsWith('private:' + owner + ':');
  const local = principal => principal === owner || principal?.startsWith('local:');
  const visible = row => ownRoom(row.roomId) && row.audience.includes(owner);
  const shared = new Set(rows.projects.filter(row => row.external || row.members.some(member => !local(member.principalId))).map(row => row.id));
  const messages = rows.messages.filter(visible).map(row => localMessage(row, local, shared.has(row.roomId)));
  if (legacyMessages) {
    // Older backups discarded origin flags. Never send that unverified transcript
    // to an extraction model, even when the owner requests a recent review.
    const cursor = new Map();
    for (const row of messages) cursor.set(row.roomId,Math.max(cursor.get(row.roomId) ?? 0,row.seq));
    rows.autoCursors = [...cursor].map(([room_id,through_seq]) => ({owner,room_id,through_seq}));
  }
  const messageRooms = new Map(messages.map(row => [row.messageId, row.roomId]));
  const personal = new Map(rows.knowledge.filter(row=>row.owner===owner && row.scope==='personal').map(row=>[row.id,row.source_key]));
  const proof = new Map(messages.filter(row=>row.authorPrincipalId===owner && row.role==='user').map(row=>[row.messageId,row.roomId]));
  const decisions = rows.decisions.filter(row=>row.owner===owner).map(row=>{
    if (!['adopted','rolled-back','dismissed'].includes(row.state)) invalid();
    const adopted = row.state==='adopted';
    if (adopted && personal.get(row.entry_id)!==row.id) invalid();
    const refs = adopted ? JSON.parse(row.evidence_json) : [];
    if (!Array.isArray(refs) || refs.length>3) invalid();
    const evidence = refs.filter(ref=>proof.has(ref.messageId) && proof.get(ref.messageId)===ref.roomId)
      .map(({messageId,roomId})=>({messageId,roomId}));
    return {owner,id:id(row.id),state:row.state,entry_id:adopted?id(row.entry_id):null,evidence_json:adopted?JSON.stringify(evidence):null};
  });
  const adopted = new Map(decisions.filter(row=>row.state==='adopted').map(row=>[row.entry_id,row.id]));
  const apps = rows.apps.filter(row => !row.projectId || projectIds.has(row.projectId)).map(row => pick(row, 'id projectId version updatedAt'));
  const appIds = new Set(apps.map(row => row.id));
  return {
    createdAt: rows.createdAt,
    company: [pick(rows.company[0], 'name description')],
    user: rows.user.map(row => pick(row, 'displayName ' + avatar)),
    employees, projects, apps,
    uploads: rows.uploads.filter(row => projectIds.has(row.projectId)).map(row => {
      if (!Number.isSafeInteger(row.size) || row.size < 0 || !Number.isSafeInteger(row.recordedAt) ||
          !/^[a-f0-9]{64}$/.test(row.directoryHash)) invalid();
      return { projectId: row.projectId, relPath: validateRelativeReadPath(row.relPath), size: row.size,
        recordedAt: row.recordedAt, imported: Boolean(row.imported), directoryHash: row.directoryHash };
    }),
    // A restored copy must not dispatch the same recurring work on two machines.
    schedules: rows.schedules.filter(row => row.targetType === 'project' ? projectIds.has(row.roomId)
      : employeeIds.has(row.employeeId) && row.roomId === 'private:' + owner + ':' + row.employeeId).map(row => {
      const config = scheduleFields(row);
      nextRun(config.cronExpr, config.timezone, Date.now());
      const history = row.history.map(run => {
        if (!['failed','partial_failed','succeeded','skipped','queued'].includes(run.status) || !Number.isSafeInteger(run.timestamp) ||
            !Number.isSafeInteger(run.durationMs) || run.durationMs < 0) invalid();
        return { ...pick(run,'timestamp status durationMs'), error:run.error ? String(run.error).slice(0,120) : null };
      });
      const last = history.find(run => ['failed','partial_failed','succeeded'].includes(run.status));
      return { ...config, id:id(row.id), enabled:false, nextRunAt:null, history,
        createdAt:row.createdAt, updatedAt:row.updatedAt, lastRunAt:last?.timestamp ?? null,
        lastStatus:last?.status ?? 'idle', lastError:last?.error ?? null };
    }),
    preferences:portablePreferences(rows.preferences,messages,projectIds,employeeIds),
    importedTemplates: rows.importedTemplates.map(row => pick(row, 'key name role instructions')),
    templates: rows.templates.map(row => pick(row, 'id prompt reasoningEffort ' + avatar)),
    messages, ...portableConversations(rows, owner, employeeIds, messages),
    knowledge: rows.knowledge.filter(row => row.owner === owner && (!row.project_id || projectIds.has(row.project_id)))
      .map(row => {
        const source = isCommunication(row) ? 'builtin' : row.source === 'auto' ? 'auto' : 'manual';
        if (source === 'auto' && (typeof row.source_room_name !== 'string' || typeof row.source_room_id !== 'string' ||
            (row.scope === 'project' ? row.source_room_id !== row.project_id : !row.source_room_id.startsWith('private:' + owner + ':')) ||
            !Number.isSafeInteger(row.source_seq ?? 0) || (row.source_seq ?? 0) < 0 || adopted.has(row.id))) invalid();
        return {...pick(row, 'id owner scope project_id title text revision created_at updated_at'), source,
          ...(source === 'auto' && pick(row, 'source_room_id source_room_name source_seq')),
          permanent: Number(source !== 'auto' && (row.permanent === 1 || row.permanent === true)),
          enabled: isCommunication(row) && row.enabled === 0 ? 0 : 1, source_key:adopted.get(row.id)??null};
      }),
    autoMemory: rows.autoMemory.filter(row => row.owner === owner).map(row => ({owner, enabled:Number(row.enabled === 1)})),
    autoCursors: rows.autoCursors.filter(row => row.owner === owner && ownRoom(row.room_id)).map(row => {
      if (!Number.isSafeInteger(row.through_seq) || row.through_seq < 0) invalid();
      return pick(row, 'owner room_id through_seq');
    }),
    decisions,
    compression: rows.compression.filter(row => row.owner === owner && ownRoom(row.room_id)).map(row => {
      const checkpoint = pick(row, 'owner room_id through_seq created_at');
      if (row.source_ids) {
        const ids = JSON.parse(row.source_ids);
        if (!Array.isArray(ids)) invalid();
        checkpoint.source_ids = JSON.stringify(ids.filter(key => messageRooms.get(key) === row.room_id));
      }
      return checkpoint;
    }),
    skills: rows.skills.filter(row => !isRetiredSkill(row.id) && ['builtin','custom','imported'].includes(row.source)).map(row => ({
      ...pick(row, 'id source enabled'),
      ...(row.source === 'builtin' ? {} : { content: row.content }),
    })),
    events: rows.events.map(row => ({ ...pick(row, 'seq time employee project risk level'), data: pick(row.data, operationFields) })),
    usage: rows.usage.map(row => pick(row, usageFields)),
    layouts: rows.layouts.filter(row => appIds.has(row.id)).map(row => pick(row, 'id version config createdAt restoredFrom')),
    entries: rows.entries.filter(row => appIds.has(row.appId)).map(row => pick(row, 'id appId kind key payload version status createdAt resolvedAt')),
  };
}

export function manifest(rows) {
  return { company: rows.company[0].name, createdAt: rows.createdAt, employees: rows.employees.length,
    projects: rows.projects.length, messages: rows.messages.length, knowledge: rows.knowledge.length,
    topics: rows.topics.length, meetings: rows.meetings.length,
    skills: rows.skills.length, events: rows.events.length, usage: rows.usage.length, apps: rows.apps.length, entries: rows.entries.length };
}

function initialize(dir, rows, actor) {
  const store = new WorkspaceStore(join(dir, 'workspace.sqlite'));
  try {
    store.initialize(actor);
    store.updateCompany(rows.company[0], actor);
    if (rows.user.length) store.updateUserProfile(rows.user[0], actor);
    for (const row of rows.employees) {
      if (row.id === 'steward') store.updateEmployee(row.id, row, actor);
      else store.createEmployee({ templateDetached: false, ...row }, actor);
    }
    for (const row of rows.importedTemplates) store.restoreImportedTemplate(row, actor);
    for (const { id: key, ...patch } of rows.templates) store.updateTemplate(key, patch, actor);
    for (const row of rows.projects) store.createProject(row, actor);
    for (const row of rows.schedules ?? []) store.schedules.save(row);
    const skills = new SkillRegistry(join(dir, 'skills.sqlite'), { localSkillDirs: [] });
    try {
      for (const { id: key, source, enabled, content } of rows.skills) {
        if (source === 'builtin' && skills.get(key, actor)?.source !== 'builtin') invalid();
        if (source==='imported') skills.restoreImported({id:key,content},actor);
        else skills.save({ id: key, content, enabled: source === 'builtin' && enabled }, actor);
      }
    } finally { skills.close(); }
    const usage = new UsageLedger(join(dir, 'usage.sqlite'));
    try { for (const attempt of rows.usage) usage.recordAttempt(attempt, actor); }
    finally { usage.close(); }
    new KnowledgeStore({ dataDir: dir, workspaceStore: store }).close();
    if (rows.uploads?.length) new FileCommitGateway({ dataDir: dir, workspaceStore: store }).close();
    new BusinessApps({ dataDir: dir, workspaceStore: store }).close();
    new Operations(dir).close();
    initializeConversations(dir, rows, actor);
    const { meetingMinutesFormat, ...preferences } = rows.preferences ?? {};
    if (meetingMinutesFormat) store.setMeetingMinutesFormat(meetingMinutesFormat, actor);
    if (Object.keys(preferences).length) {
      writeFileSync(join(dir,'desktop.json'),JSON.stringify({preferences}),{flag:'wx',mode:0o600});
    }
  } finally { store.close(); }
}

export function restoreSnapshot(dir, rows, actor) {
  requireOwner(actor);
  initialize(dir, rows, actor);
  const { db, attached } = connection(dir, false);
  try {
    transaction(db, () => {
      insertConversations(db, rows);
      if (rows.uploads?.length) {
        const insert = db.prepare("INSERT INTO uploads.uploads(upload_id,data) VALUES('history/' || ?,?)");
        rows.uploads.forEach((row, i) => insert.run(i, JSON.stringify({ ...row, status: 'committed' })));
      }
      const members = db.prepare("UPDATE workspace.projects SET data=json_set(data,'$.members',json(?)) WHERE id=?");
      for (const row of rows.projects) members.run(JSON.stringify(row.members), row.id);
      const messages = db.prepare('INSERT INTO workspace.messages(seq,message_id,room_id,data,reply_to_json) VALUES(?,?,?,?,?)');
      for (const { seq, ...row } of rows.messages) {
        if (!Number.isSafeInteger(seq) || seq < 1 || !['owner_only','file_read_required','room_public'].includes(row.visibilityScope) ||
            typeof row.text !== 'string' || !['user','assistant'].includes(row.role)) invalid();
        const data = { ...row, thinking: '', toolCalls: [], process: [], attachments: [], runId: null };
        messages.run(seq, id(row.messageId), id(row.roomId), JSON.stringify(data), JSON.stringify(row.replyTo));
      }
      const knowledge = db.prepare(`INSERT INTO knowledge.knowledge_entries(id,owner,scope,project_id,title,text,revision,source_key,
        permanent,enabled,created_at,updated_at,source,source_room_id,source_room_name,source_seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const row of rows.knowledge) knowledge.run(id(row.id),row.owner,row.scope,row.project_id,row.title,row.text,row.revision,
        row.source_key??null,row.permanent??0,row.enabled??1,row.created_at,row.updated_at,row.source??'manual',row.source_room_id??null,row.source_room_name??null,row.source_seq??0);
      // The restored timeline starts here. Only an explicit review may revisit earlier messages.
      const {last} = db.prepare('SELECT COALESCE(MAX(seq),0) AS last FROM workspace.messages').get();
      for (const row of rows.autoMemory ?? []) db.prepare('INSERT INTO knowledge.auto_memory_settings VALUES(?,?,?)').run(row.owner,row.enabled,last);
      const cursor = db.prepare('INSERT INTO knowledge.auto_memory_cursors VALUES(?,?,?)');
      for (const row of rows.autoCursors ?? []) cursor.run(row.owner,id(row.room_id),Math.min(row.through_seq,last));
      const decisions=db.prepare('INSERT INTO knowledge.knowledge_suggestions(owner,id,state,evidence_json,entry_id) VALUES(?,?,?,?,?)');
      for(const row of rows.decisions??[]) decisions.run(row.owner,id(row.id),row.state,row.evidence_json,row.entry_id);
      const compression = db.prepare('INSERT INTO knowledge.knowledge_compression(owner,room_id,through_seq,created_at,source_ids) VALUES(?,?,?,?,?)');
      for (const row of rows.compression) compression.run(row.owner,id(row.room_id),row.through_seq,row.created_at,row.source_ids ?? null);
      const events = db.prepare('INSERT INTO operations.events VALUES(?,?,?,?,?,?,?)');
      for (const row of rows.events) events.run(row.seq,row.time,row.employee,row.project,row.risk,row.level,JSON.stringify(row.data));
      const apps = db.prepare('INSERT INTO business.apps VALUES(?,?,?,?)');
      for (const row of rows.apps) apps.run(id(row.id),row.projectId,row.version,row.updatedAt);
      const layouts = db.prepare('INSERT INTO business.layouts VALUES(?,?,?,?,?)');
      for (const row of rows.layouts) {
        validateConfig(JSON.parse(row.config));
        layouts.run(id(row.id),row.version,row.config,row.createdAt,row.restoredFrom);
      }
      const entries = db.prepare('INSERT INTO business.entries VALUES(?,?,?,?,?,?,?,?,?,?)');
      for (const row of rows.entries) {
        const payload = JSON.parse(row.payload);
        entries.run(id(row.id),row.appId,row.kind,row.key,JSON.stringify(payload),'{"file":"从备份恢复"}',row.version,row.status,row.createdAt,row.resolvedAt);
      }
    });
    for (const name of attached) if (db.prepare('PRAGMA ' + name + '.quick_check').get()?.quick_check !== 'ok') invalid();
  } finally { db.close(); }
}
