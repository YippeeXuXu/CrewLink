import { HISTORY_SCOPES, historyFields, historyScopeOf } from '../packages/shared/history-scope.js';
import { canonicalExternalAccess, DEFAULT_EXTERNAL_ACCESS, canAssign, canPost, EXTERNAL_ACCESS_VALUES } from '../packages/shared/external-grants.js';
import { constants, closeSync, fstatSync, openSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { createNodeIdentity } from '../packages/core/contracts/actor.mjs';
import { computeRunId } from '../packages/core/contracts/run-ledger.mjs';
import { openDatabase, requireOwner, CrewLinkError, transaction, principalOf } from '../packages/runtime/shared.mjs';
import { publicMember, publicText } from '../packages/runtime/partner-public.mjs';
import { partnerTransfers } from '../packages/p2p/partner-attachments.mjs';
import { projectBridge, digest, name, normalizeAssignable } from '../packages/p2p/partner-project.mjs';
import { openTransport, deadline, disconnect, selectedPath, request, exchangeBytes } from '../packages/p2p/partner-transport.mjs';

const object = properties => ({ type:'object', properties });
const string = maxLength => ({ type:'string', minLength:1, maxLength });
const id = { ...string(256), pattern:/^[A-Za-z0-9_.:-]+$/ };
const historyOptions = {
  shareHistory:{ type:'boolean', optional:true },
  historyScope:{ type:'string', enum:HISTORY_SCOPES, optional:true },
};
const choice = { projectId:id, employeeIds:{ type:'array', items:id, maxItems:Number.MAX_SAFE_INTEGER }, allowEmployees:{ type:'boolean' } };
const integer = maximum => ({ type:'number', integer:true, minimum:1, maximum });
const access = { ...string(16), enum:EXTERNAL_ACCESS_VALUES };
export const PARTNER_SCHEMAS = {
  'partner:state':object({}), 'partner:resume':object({}), 'partner:pause':object({}),
  'partner:preview':object({ code:string(8192) }),
  'partner:setEmployees':object({ id, employeeIds:{ type:'array', items:id, maxItems:100 } }),
  'partner:invite':object({ ...choice, ...historyOptions, expiresAt:integer(Number.MAX_SAFE_INTEGER), maxUses:integer(Number.MAX_SAFE_INTEGER), access:{...access,optional:true} }),
  'partner:join':object({ ...choice, code:string(8192) }),
  'partner:sync':object({ id }), 'partner:revoke':object({ id }), 'partner:remove':object({ id }),
  'partner:assign':object({ id, text:string(exchangeBytes), employeeIds:{ type:'array', items:id, minItems:1, maxItems:Number.MAX_SAFE_INTEGER },
    employeeId:{ ...id, optional:true }, requestId:{ ...id, optional:true, pattern:/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i } }),
  'partner:updateAccess':{ ...object({ linkId:{ ...id, optional:true }, inviteId:{ ...id, optional:true },
    access:{ ...access, optional:true }, ...historyOptions }),
    validate:value => Boolean(value.linkId) !== Boolean(value.inviteId) &&
      (value.access !== undefined || value.historyScope !== undefined || value.shareHistory !== undefined) },
  'partner:rotate':object({ nodeId:{ ...string(64), pattern:/^[a-f0-9]{64}$/ } })
};
const prefix = 'crewlink://partner/';
const fail = (code = 'unavailable') => { throw new CrewLinkError('partner/' + code); };
const identify = key => createNodeIdentity(createPublicKey(key).export({ format:'pem', type:'spki' }));
function readKey(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) fail();
    return createPrivateKey(readFileSync(fd));
  } finally { closeSync(fd); }
}
function decode(code) {
  if (!code.startsWith(prefix) || !/^[A-Za-z0-9_-]+$/.test(code.slice(prefix.length))) fail('invalid');
  let data;
  try { data = JSON.parse(Buffer.from(code.slice(prefix.length), 'base64url')); } catch { fail('invalid'); }
  const { inviteId, token, nodeId, ticket } = data ?? {};
  if (![inviteId, token, nodeId, ticket].every(v => typeof v === 'string') ||
      !/^[a-f0-9-]{36}$/.test(inviteId) || !/^[a-f0-9]{64}$/.test(nodeId) ||
      !/^[a-f0-9]{64}$/.test(token) || !/^endpoint[a-z0-9]+$/.test(ticket)) fail('invalid');
  return { inviteId, token, nodeId, ticket };
}
function remoteMembers(nodeId, grant) {
  if (!Array.isArray(grant.members)) fail();
  const host = 'human:' + nodeId, prefix = 'peer:' + nodeId + ':';
  const seen = new Set();
  const result = grant.members.map(item => {
    const key = item?.principalId;
    if (typeof key !== 'string' || seen.has(key) || key.length > 256 ||
        (key !== host && (!key.startsWith(prefix) || !/^[A-Za-z0-9_.:-]+$/.test(key.slice(prefix.length))))) fail();
    seen.add(key);
    const role = key === host ? 'owner' : item.role === 'owner' ? 'member' : item.role;
    return { principalId:key, ...publicMember(item, role, canAssign(grant.access) && item.assignable === true) };
  });
  if (!seen.has(host)) fail();
  return result;
}
function updateRemoteGrant(link, grant) {
  if (!grant || typeof grant !== 'object' || ![...EXTERNAL_ACCESS_VALUES, 'view_only', 'same_as_owner'].includes(grant.access)) fail();
  if (!Array.isArray(link.remoteSelected)) link.remoteSelected = link.remoteEmployees ?? [];
  link.remoteAccess = canonicalExternalAccess(grant.access);
  link.fileGrant = grant.fileGrant ?? (grant.access === 'view_only' ? 'chat_only' : undefined);
  link.peers = [];
  if (link.managed && Array.isArray(grant.peers)) {
    // Display only. Never merge these IDs into the remote assignment list.
    const seen = new Set();
    for (const peer of grant.peers) {
      const key = peer?.principalId;
      if (typeof key !== 'string' || !/^(?:human|peer):[a-f0-9]{64}$/.test(key) ||
          key === 'human:'+link.nodeId || seen.has(key)) fail();
      seen.add(key);
      link.peers.push({principalId:key,...publicMember(peer,'member',false)});
    }
  }
  link.members = grant.members ? remoteMembers(link.nodeId, grant) : [];
  if (link.managed && !link.members.length) fail();
  if (grant.historyScope !== undefined && !HISTORY_SCOPES.includes(grant.historyScope)) fail();
  Object.assign(link, historyFields(grant));
  link.allowExternalDownload = grant.allowExternalDownload === true;
  if (link.members.length) {
    link.remoteSelected = link.members.filter(m => m.principalId.startsWith('peer:'))
      .map(m => ({ id:m.principalId.slice(('peer:' + link.nodeId + ':').length), name:m.name }));
  }
  link.canSend = canPost(grant.access);
  link.canAssign = canAssign(grant.access);
  if (typeof grant.allowEmployees === 'boolean') {
    link.broughtAllowed = grant.allowEmployees;
    link.shareEmployees = grant.allowEmployees && link.canSend;
  }
  link.remoteAssignable = link.canAssign ? normalizeAssignable(grant.assignable ?? []) : [];
  link.remoteEmployees = [...new Map([...link.remoteSelected, ...link.remoteAssignable].map(item => [item.id, item])).values()];
}
function externalNodeId(principalId) {
  if (/^human:[a-f0-9]{64}$/.test(principalId)) return principalId.slice(6);
  const match = /^peer:([a-f0-9]{64}):/.exec(principalId);
  return match?.[1] ?? null;
}

export function partnerRoutes({ runtime, dataDir, identity, actor, replaceIdentity, onMessage = () => {}, onChanged = () => {},
  redactText = text => text, loopback = false, now = Date.now }) {
  requireOwner(actor);
  const path = join(dataDir, 'node-identity.pem'), store = runtime.workspaceStore;
  const db = openDatabase(join(dataDir, 'partner-links.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, kind TEXT, data TEXT)');
  const put = (kind, record) => db.prepare('INSERT OR REPLACE INTO records VALUES(?,?,?)').run(record.id, kind, JSON.stringify(record));
  const get = (kind, key) => JSON.parse(db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, key)?.data ?? 'null');
  const all = kind => db.prepare('SELECT data FROM records WHERE kind=?').all(kind).map(row => JSON.parse(row.data));
  function stillBound(link) {
    // A different invitation for the same node can reuse its project principal.
    // Never let that resurrect a removed link or its earlier history grant.
    return !link.host || !link.managed || store.listOutgoingLinks(actor).some(invite =>
      invite.id === link.inviteId && invite.status === 'active' && invite.projectId === link.projectId &&
      invite.joinedPeersJson.some(peer => peer.id === link.id && peer.nodeId === link.nodeId));
  }
  const links = () => all('link').map(link => stillBound(link) ? link : {...link,revoked:true});
  const bridge = projectBridge({ store, actor, onMessage, onChanged, redactText, links,
    onFiles:(...args) => transfers.track(...args),
    omitted:(link,seq,reason) => put('omitted',{id:'omitted:'+link.id+':'+seq,linkId:link.id,seq,reason}),
    assignmentFor:(link, seq) => {
      const task = get('assignment', `${link.id}:${seq}`);
      return task?.linkId === link.id && task.seq === seq ? task : null;
    } });
  const transfers = partnerTransfers({runtime,actor,db,active,bridge,hostGrant,onChanged,
    onReady(link,message) {
      if (!link.host || !message.messageId.startsWith('partner:assign:')) return;
      const task = all('dispatch').find(t => t.linkId === link.id && t.messageId === message.messageId && t.status === 'pending');
      if (task) dispatchAssignment(link,{...task,actor:bridge.remoteActor(link,task.senderEmployeeId)});
    }});
  runtime.attachments.setPartnerAccess(transfers.assertAttachmentAccess,actor);
  const dispatchKey = (link, requestId) => `${link.id}:${requestId}`;
  function savePendingDispatch(link, task) {
    const id = dispatchKey(link, task.requestId);
    if (get('dispatch', id)) return;
    put('dispatch', { id, linkId:link.id, requestId:task.requestId, seq:task.seq, messageId:task.messageId,
      text:task.text, employeeIds:[...task.employeeIds], senderEmployeeId:task.senderEmployeeId ?? null,
      status:'pending', createdAt:now() });
  }
  function saveRejectedDispatch(link, requestId, code, details = {}) {
    const id = dispatchKey(link, requestId), current = get('dispatch', id) ?? {};
    put('dispatch', { ...current, id, linkId:link.id, requestId, ...details,
      status:'rejected', code:code ?? 'partner/denied', finishedAt:now() });
  }
  function startedAck(record) {
    return { seq:record.seq, ok:true, messageId:record.messageId, employeeIds:record.employeeIds,
      runIds:record.runIds, recovered:true };
  }
  const sessions = new Map(), syncing = new Map();
  const removalNotices = new WeakSet();
  let transport, timer, generation = 0, closing, queue = Promise.resolve();
  function serial(task) {
    const result = queue.then(() => { if (closing) fail(); return task(); });
    queue = result.catch(() => {});
    return result;
  }
  const label = () => name(publicText(redactText(store.getUserProfile().displayName)));
  // Standard project invitations use the very same authenticated transport.
  // Their source of truth is the workspace, including revocation and edits.
  function invitation(id) {
    const direct = get('invite', id);
    if (direct) return direct;
    const link = store.listOutgoingLinks(actor).find(l => l.id === id && l.kind === 'project_group');
    if (!link) return null;
    const payload = store.invitePayload(link.inviteCode, actor);
    if (!payload.ticket || payload.nodeId !== identity.nodeId) return null;
    return { id, managed:true, identity:identity.nodeId, projectId:link.projectId,
      revoked:link.status !== 'active', hash:digest(payload.secret), access:link.accessLevel,
      allowEmployees:true, employees:[], ...historyFields(link), expiresAt:Infinity, uses:0, maxUses:Infinity };
  }
  function hostGrant(link) {
    if (link.managed) {
      const invite = invitation(link.inviteId);
      if (!invite || invite.revoked || invite.projectId !== link.projectId) fail('removed');
      Object.assign(link, historyFields(invite));
    }
    return bridge.grantContext(link);
  }
  function status(link, connectionStatus) {
    if (!link || link.revoked) return;
    if (link.host) { onChanged(link.projectId); return; }
    if (!link.managed) return;
    store.syncRemoteRoom(link.id, { connectionStatus }, actor);
    onChanged(link.projectId);
  }
  function changed(link) {
    const { members, remoteAccess, historyScope, allowExternalDownload, employees } = link;
    return JSON.stringify([members, link.peers, link.fileGrant, remoteAccess, historyScope, allowExternalDownload, employees, link.remoteAssignable]);
  }
  function bind(link) {
    if (link.managed) return store.bindRemotePeer(link.inviteId,
      { id:link.id, nodeId:link.nodeId, label:link.label, employees:link.remoteEmployees },actor);
  }
  function guard(epoch) { if (closing || !transport || epoch !== generation) fail('paused'); }
  function attach(id, connection) {
    const previous = sessions.get(id);
    if (previous && previous !== connection) disconnect(previous);
    sessions.set(id, connection);
    connection.closed().catch(() => {}).finally(() => {
      if (sessions.get(id) !== connection) return;
      sessions.delete(id);
      if (!closing) status(get('link', id),'offline');
    });
  }
  function stopAfterReply(connection) {
    // Wait for the peer to receive the leave/revocation acknowledgement.
    const epoch = generation;
    void connection.closed().then(() => {
      if (!closing && epoch === generation) return serial(stopIfIdle);
    }).catch(() => {});
  }
  function active(id, connection) {
    if (closing || !transport || sessions.get(id) !== connection) fail();
    const link = get('link', id);
    if (link?.identity !== identity.nodeId || !stillBound(link)) fail();
    bridge.assertLink(link);
    return link;
  }
  async function refreshBroughtEmployees(link,connection) {
    if (link.host || (!link.managed && !link.broughtAllowed)) return false;
    const room = !link.managed && store.getProject(link.projectId);
    const ids = link.employees.filter(e => store.getEmployee(e.id)?.status === 'active' &&
      (link.managed || room.members.some(m => m.principalId === 'local:' + e.id))).map(e => e.id);
    const employees = bridge.localEmployees(null, ids), localLabel = label();
    if (link.localLabel === localLabel && JSON.stringify(employees) === JSON.stringify(link.employees)) return false;
    const result = await request(connection,{employees,label:localLabel});
    if (!result.updated) fail('denied');
    link.employees = employees;
    link.localLabel = localLabel;
    return true;
  }
  async function reconcileRemoteEmployees(link) {
    if (link.host) return;
    if (link.managed) {
      await store.syncRemoteRoom(link.id, { members:link.members, peers:link.peers, accessLevel:link.remoteAccess, fileGrant:link.fileGrant,
        ...historyFields(link), allowExternalDownload:link.allowExternalDownload,
        employeeIds:link.employees.map(e => e.id), connectionStatus:'connected' },actor);
      onChanged(link.projectId);
      return;
    }
    const row = bridge.project(link.projectId), prefix = `peer:${link.nodeId}:`;
    const desired = [...new Map([...(link.remoteSelected ?? []), ...(link.remoteAssignable ?? [])].map(item => [item.id, item])).values()];
    const wanted = new Set(desired.map(item => prefix + item.id));
    for (const member of row.members)
      if (member.principalId.startsWith(prefix) && !wanted.has(member.principalId))
        await store.setMember(link.projectId, member.principalId, null, actor);
    for (const item of desired) {
      const principal = prefix + item.id;
      if (row.members.some(member => member.principalId === principal)) continue;
      await store.setMember(link.projectId, principal, 'member', actor);
      await store.inheritExternalGrant(link.projectId,principal,actor);
    }
    link.remoteEmployees = desired;
  }
  async function accept(connection, nodeId, inviteId, message, epoch) {
    guard(epoch);
    const invite = invitation(inviteId);
    if (!invite || invite.identity !== identity.nodeId) fail();
    let link = links().find(link => link.host && link.nodeId === nodeId && link.inviteId === inviteId);
    if (link?.revoked || invite.revoked || (link && !store.getProject(link.projectId)?.grants['human:' + nodeId])) {
      if (link && !message.token) return { id:null, welcome:{ removed:true } };
      fail();
    }
    if (!link || message.token || message.preview) {
      if (now() >= invite.expiresAt || (!link && invite.uses >= invite.maxUses) || typeof message.token !== 'string' ||
          !timingSafeEqual(Buffer.from(digest(message.token)), Buffer.from(invite.hash))) fail();
      if (message.preview === true) {
        const row = bridge.project(invite.projectId);
        const access = row.grants['human:' + nodeId]?.accessLevel ?? invite.access;
        return { id:null, welcome:{ label:publicText(redactText(row.name)), hostLabel:label(), access,
          members:bridge.members(row.id,identity.nodeId,access), ...historyFields(invite),
          allowExternalDownload:row.allowExternalDownload === true } };
      }
    }
    if (!link) {
      link = { id:randomUUID(), identity:identity.nodeId, inviteId, host:true, nodeId, projectId:invite.projectId,
        access:invite.access, employees:invite.employees, allowEmployees:invite.allowEmployees,
        ...historyFields(invite), managed:invite.managed === true,
        shareEmployees:message.allowEmployees === true, lastSync:null };
      await bridge.enroll(link, message);
      try {
        guard(epoch);
        if (now() >= invite.expiresAt) fail();
        await bind(link);
        transaction(db, () => {
          put('link', link);
          if (!link.managed) put('invite', { ...invite, uses:invite.uses + 1 });
        });
        bridge.announce(link, [link.label,...link.remoteEmployees.map(e => e.name)]);
      } catch (error) { await bridge.remove(link); throw error; }
    }
    guard(epoch);
    link.fileTransfer = message.fileTransfer === 1;
    const grant = hostGrant(link);
    put('link',link);
    if (message.removalNotice === true) removalNotices.add(connection);
    attach(link.id, connection);
    onChanged(link.projectId);
    return { id:link.id, welcome:{ fileTransfer:1, label:label(), title:publicText(redactText(bridge.project(link.projectId).name)), employees:link.shareEmployees ? link.employees : [], ...grant } };
  }
  function dispatchAssignment(link, task) {
    const id = dispatchKey(link, task.requestId), record = get('dispatch', id);
    if (record?.status === 'started') return { result:{ ...startedAck(record), seq:task.seq } };
    if (record?.status === 'rejected') return { rejected:{ seq:task.seq, code:record.code, requestId:task.requestId } };
    const row = store.getProject(link.projectId), caps = store.capabilities(link.projectId, task.actor);
    const allowed = row?.status === 'active' && caps.canChat && caps.canInvokeEmployees;
    if (!allowed || !task.employeeIds.every(id => row.members.some(member => member.principalId === 'local:' + id)
        && store.getEmployee(id)?.status === 'active')) {
      const code = allowed ? 'employee/unavailable' : 'auth/employee-invocation-denied';
      saveRejectedDispatch(link, task.requestId, code, { seq:task.seq, messageId:task.messageId });
      return { rejected:{ seq:task.seq, code, requestId:task.requestId } };
    }
    // A task with files starts exactly once, after its verified local copies
    // are available. Never start an incomplete assignment on restart.
    const trigger = store.getMessage(task.messageId);
    if (trigger?.attachments.some(file => file.transferStatus === 'unavailable')) {
      const code = 'attachment/content-changed';
      saveRejectedDispatch(link,task.requestId,code,{seq:task.seq,messageId:task.messageId});
      return {rejected:{seq:task.seq,code,requestId:task.requestId}};
    }
    if (trigger?.attachments.some(file => file.transferStatus))
      return {result:{seq:task.seq,pending:true}};
    const expected = task.employeeIds.map(employeeId => ({
      employeeId,
      runId:computeRunId({ roomId:link.projectId, triggerMessageId:task.messageId, employeePrincipalId:'local:' + employeeId }),
    }));
    const existing = expected.filter(item => runtime.runLedger.getRun(item.runId));
    const missing = expected.filter(item => !runtime.runLedger.getRun(item.runId));
    let failure = null;
    if (missing.length) {
      try {
        runtime.engine.startGroupRuns({ projectId:link.projectId, employeeIds:missing.map(item => item.employeeId),
          text:task.text, triggerMessageId:task.messageId }, task.actor);
      } catch (error) { failure = error; }
    }
    if (expected.every(item => runtime.runLedger.getRun(item.runId))) {
      const runIds = expected.map(item => item.runId);
      const started = { ...record, id, linkId:link.id, requestId:task.requestId, seq:task.seq, messageId:task.messageId,
        text:task.text, employeeIds:[...task.employeeIds], senderEmployeeId:task.senderEmployeeId ?? null,
        status:'started', runIds, startedAt:now() };
      put('dispatch', started);
      return { result:{ seq:task.seq, ok:true, messageId:task.messageId, employeeIds:[...task.employeeIds],
        runIds, recovered:existing.length > 0 } };
    }
    if (existing.length || !(failure instanceof CrewLinkError) || failure.code === 'runtime/closed') throw failure
      ?? new CrewLinkError('partner/dispatch-failed');
    const code = failure?.code ?? 'partner/dispatch-failed';
    saveRejectedDispatch(link, task.requestId, code, { seq:task.seq, messageId:task.messageId });
    return { rejected:{ seq:task.seq, code, requestId:task.requestId } };
  }
  function recoverDispatches() {
    for (const task of all('dispatch')) {
      if (task.status !== 'pending' || !store.getMessage(task.messageId)) continue;
      const link = get('link', task.linkId);
      if (!link?.host || link.revoked || link.identity !== identity.nodeId || !stillBound(link)) continue;
      try { bridge.assertLink(link); }
      catch { saveRejectedDispatch(link, task.requestId, 'auth/employee-invocation-denied'); continue; }
      dispatchAssignment(link, { ...task, actor:bridge.remoteActor(link, task.senderEmployeeId) });
    }
  }
  function exchange(connection, id, body) {
    const enrolled = get('link',id);
    if (enrolled?.managed && enrolled.host && !stillBound(enrolled) && sessions.get(id) === connection)
      return {removed:true};
    const link = active(id, connection);
    if (body.file && link.fileTransfer) return transfers.serve(id,connection,body.file);
    if (body.leave === true) return serial(async () => {
      await remove(active(id, connection), false);
      stopAfterReply(connection);
      return { left:true };
    });
    if (body.employees !== undefined) return serial(async () => {
      const current = active(id,connection);
      if (body.label !== undefined) current.label = name(publicText(name(body.label)));
      const added = await bridge.changeEmployees(current,body.employees);
      await bind(current);
      put('link', current);
      bridge.announce(current,added.map(e => e.name));
      onChanged(current.projectId);
      return { updated:true };
    });
    const grant = hostGrant(link);
    const previous = link.received;
    const assignments = [], rejected = [];
    const received = bridge.receive(link, body.batch, {
      prepareAssignment:task => savePendingDispatch(link, task),
      // A reply can be lost after the receive cursor was persisted. Replay the outcome only.
      replayAssignment:({ seq, assign:{ requestId } }) => {
        const record = get('dispatch', dispatchKey(link, requestId));
        if (record?.status === 'started') assignments.push({ ...startedAck(record), seq });
        else if (record?.status === 'rejected') rejected.push({ seq, requestId, code:record.code });
        else return false;
        return true;
      },
    }) ?? {};
    for (const item of received.rejected ?? []) {
      if (!item.requestId) { rejected.push({ seq:item.seq, code:item.code ?? 'partner/denied' }); continue; }
      const existing = get('dispatch', dispatchKey(link, item.requestId));
      if (existing?.status === 'started') {
        assignments.push({ ...startedAck(existing), seq:item.seq });
        continue;
      }
      if (existing?.status !== 'rejected')
        saveRejectedDispatch(link, item.requestId, item.code, { seq:item.seq, messageId:item.messageId });
      rejected.push({ seq:item.seq, code:item.code ?? existing?.code ?? 'partner/denied', requestId:item.requestId });
    }
    for (const task of received.assignments ?? []) {
      const outcome = dispatchAssignment(link, task);
      if (outcome.result) assignments.push(outcome.result);
      if (outcome.rejected) rejected.push(outcome.rejected);
    }
    if (Array.isArray(body.pending)) for (const requestId of body.pending.slice(0,32)) {
      if (typeof requestId !== 'string' || requestId.length > 36) continue;
      const record = get('dispatch',dispatchKey(link,requestId));
      if (record?.status === 'started') assignments.push(startedAck(record));
      else if (record?.status === 'rejected') rejected.push({seq:record.seq,requestId,code:record.code});
    }
    const reset = grant.shareHistory && (body.shareHistory !== true ||
      (body.historyScope !== undefined && body.historyScope !== grant.historyScope));
    const batch = bridge.outgoing(link, reset ? 0 : body.after);
    const receivedThrough = received.through ?? body.batch.through;
    link.received = Math.max(link.received, receivedThrough);
    if (link.lastSync === null || link.received !== previous || now() - link.lastSync >= 60000) {
      link.lastSync = now();
      put('link', link);
    }
    transfers.pump(link,connection);
    return { batch, grant, reset,
      ...(assignments.length && { assignments }),
      ...(rejected.length && { rejected }) };
  }
  async function connect(link, token, epoch, payload) {
    guard(epoch);
    const localLabel = label();
    const { connection, welcome } = await (await transport).connect({ ...link, onFile:(connection,file) => transfers.serve(link.id,connection,file), onRemoved:async source => {
      guard(epoch);
      if (sessions.get(link.id) !== source) fail();
      await remove(get('link',link.id), false);
      stopAfterReply(source);
    }, details:{
      label:localLabel, employees:link.employees, allowEmployees:link.allowEmployees, token, fileTransfer:1
    } });
    if (token) link.localLabel = localLabel;
    try {
      guard(epoch);
      if (!token && get('link',link.id)?.revoked) fail('removed');
      if (welcome.removed === true && !token) {
        await remove(get('link', link.id));
        fail('removed');
      }
      link.fileTransfer = welcome.fileTransfer === 1;
      if (token && !link.managed) {
        if (![...EXTERNAL_ACCESS_VALUES, 'view_only'].includes(welcome.access)) fail();
        link.shareEmployees = welcome.allowEmployees === true && canPost(welcome.access);
        await bridge.enroll(link, welcome);
        updateRemoteGrant(link,welcome);
        await reconcileRemoteEmployees(link);
        try { guard(epoch); put('link', link); }
        catch (error) { await bridge.remove(link); throw error; }
      } else {
        link.label = name(welcome.label);
        const historyChanged = historyScopeOf(link) !== historyScopeOf(welcome);
        const downloadChanged = !token && link.allowExternalDownload !== welcome.allowExternalDownload;
        if (!token && link.shareHistory && historyChanged) await store.clearRemoteHistory(link.id,actor,link.projectId);
        if (historyScopeOf(welcome) !== 'none' && historyChanged) link.received = 0;
        updateRemoteGrant(link,welcome);
        if (token) {
          const joined = await store.createRemoteRoom({id:link.id, employeeIds:link.employees.map(e => e.id),
            payload:{...payload, label:name(welcome.title), hostLabel:link.label}},actor);
          link.projectId = joined.roomId;
        }
        await refreshBroughtEmployees(link,connection);
        await reconcileRemoteEmployees(link);
        guard(epoch);
        if (!token && get('link',link.id)?.revoked) fail('removed');
        put('link', link);
        if (downloadChanged) transfers.policyChanged(link);
        bridge.assertLink(get('link', link.id));
      }
      attach(link.id, connection);
      // Legacy project links resolve names from the persisted link in
      // decorateMembers(). Notify only after both profiles and IDs are ready.
      if (!link.managed) onChanged(link.projectId);
      return connection;
    } catch (error) {
      if (token) await request(connection,{leave:true},undefined,2000).catch(() => {});
      disconnect(connection);
      throw error;
    }
  }
  function updateGuestAssignments(current, batch, response) {
    const results = new Map();
    for (const item of response.assignments ?? []) results.set(item.seq, { pending:item.pending, ok:item.ok !== false, code:item.code });
    for (const item of response.rejected ?? []) results.set(item.seq, { ok:false, code:item.code });
    const sent = new Set((batch.items ?? []).filter(item => item.assign).map(item => item.seq));
    for (const task of all('assignment')) {
      if (task.linkId !== current.id || task.status === 'rejected') continue;
      const result = results.get(task.seq);
      if (result?.pending) { put('assignment',{...task,waitingFiles:true}); continue; }
      if (task.waitingFiles && !result && current.canAssign) continue;
      if (result?.ok) {
        db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('assignment', task.id);
        continue;
      }
      if (!result && task.seq > batch.through && current.canAssign) continue;
      let code = 'auth/employee-invocation-denied';
      if (result) code = result.code ?? 'partner/denied';
      else if (sent.has(task.seq)) code = 'partner/acknowledgement-missing';
      else if (task.employeeId && current.canAssign) code = 'partner/sender-unavailable';
      put('assignment', { ...task, status:'rejected', code, rejectedAt:now() });
    }
  }
  async function synchronize(id, epoch) {
    guard(epoch);
    const link = get('link', id);
    if (!link || link.host || link.identity !== identity.nodeId) fail();
    bridge.assertLink(link);
    const connection = sessions.get(id) ?? await connect(link, null, epoch);
    try {
      active(id, connection);
      if (await refreshBroughtEmployees(link,connection)) {
        active(id,connection);
        put('link',link);
        await reconcileRemoteEmployees(link);
      }
      const batch = link.canSend ? bridge.outgoing(link, link.sent) : { items:[], through:store.latestMessageSeq(link.projectId) };
      const pending = all('assignment').filter(t => t.linkId === id && t.waitingFiles && t.status === 'pending')
        .slice(0,32).map(t => t.requestId);
      const response = await request(connection, { batch, ...(pending.length && {pending}), after:link.received, ...historyFields(link), allowExternalDownload:link.allowExternalDownload }, exchangeBytes);
      const current = active(id, connection);
      if (response.removed === true) {
        await remove(current);
        fail('removed');
      }
      const oldSent = current.sent, oldReceived = response.reset ? 0 : current.received;
      const grantBefore = changed(current);
      const downloadChanged = response.grant && current.allowExternalDownload !== response.grant.allowExternalDownload;
      if (current.shareHistory && response.grant && historyScopeOf(current) !== historyScopeOf(response.grant)) {
        await store.clearRemoteHistory(current.id,actor,current.projectId);
        onChanged(current.projectId);
      }
      if (response.reset) current.received = 0;
      if (response.grant) updateRemoteGrant(current, response.grant);
      const grantChanged = grantBefore !== changed(current);
      if (grantChanged) await reconcileRemoteEmployees(current);
      active(id,connection);
      if (downloadChanged) transfers.policyChanged(current);
      bridge.receive(current, response.batch);
      const nextReceived = response.batch.through;
      transaction(db, () => {
        updateGuestAssignments(current, batch, response);
        current.sent = batch.through;
        current.received = Math.max(current.received, nextReceived);
        if (current.lastSync === null || current.sent !== oldSent || current.received !== oldReceived
            || grantChanged || now() - current.lastSync >= 60000) {
          current.lastSync = now();
          put('link', current);
        }
      });
      transfers.pump(current,connection);
      if (grantChanged && !current.managed) onChanged(current.projectId);
      return { sent:batch.items.length, received:response.batch.items.length,
        more:(batch.more && batch.through>oldSent) || (response.batch.more && nextReceived>oldReceived),
        ...(response.assignments?.length && { assignments:response.assignments }),
        ...(response.rejected?.length && { rejected:response.rejected }) };
    } catch (error) {
      if (sessions.get(id) === connection) { sessions.delete(id); status(get('link',id),'offline'); }
      disconnect(connection);
      throw error;
    }
  }
  async function drain(id,epoch) {
    const result={sent:0,received:0};
    for (;;) {
      const part=await synchronize(id,epoch);
      result.sent+=part.sent;
      result.received+=part.received;
      for (const key of ['assignments','rejected']) if (part[key]) (result[key]??=[]).push(...part[key]);
      if (!part.more) return result;
    }
  }
  function sync(id) {
    if (syncing.has(id)) return syncing.get(id);
    const result = drain(id, generation).catch(error => {
      // Older hosts report removal only on the next pull. Never wait for
      // pause() from inside the very sync operation it needs to drain.
      if (!closing && error.code === 'partner/removed') void serial(stopIfIdle).catch(() => {});
      throw error;
    }).finally(() => {
      if (syncing.get(id) === result) syncing.delete(id);
    });
    syncing.set(id, result);
    return result;
  }
  function tick() {
    if (closing || !transport) return;
    for (const link of links()) {
      if (link.revoked || link.identity !== identity.nodeId) continue;
      if (!link.host) void sync(link.id).catch(() => {});
      const connection = sessions.get(link.id);
      if (connection) try { active(link.id, connection); } catch { disconnect(connection); }
    }
  }
  async function start() {
    if (closing) fail('paused');
    if (transport) return transport;
    const key = readKey(path);
    if (identify(key).nodeId !== identity.nodeId) fail();
    const relay = store.getNetworkConfig().customRelayUrl;
    if (relay && !relay.startsWith('https://')) fail('relay');
    recoverDispatches();
    const epoch = ++generation;
    transport = openTransport({ privateKey:key, identity, loopback, relay, exchange,
      accept:(...args) => serial(() => accept(...args, epoch)) });
    try {
      const network = await transport;
      guard(epoch);
      timer = setInterval(tick, 3000);
      timer.unref();
      tick();
      return network;
    } catch (error) {
      if (epoch === generation) await pause();
      throw error;
    }
  }
  async function pause() {
    ++generation;
    clearInterval(timer);
    const network = transport;
    transport = null;
    const ids = [...sessions.keys()];
    sessions.clear();
    const drained = Promise.allSettled([...syncing.values(),transfers.pause()]);
    try {
      for (const id of ids) status(get('link',id),'offline');
    } finally {
      // Invalidate this generation first. Give close and in-flight syncs a
      // shared budget even if a native promise never settles.
      const shutdown = network?.then(opened => opened.close());
      await deadline(Promise.allSettled([shutdown, drained]), 2500).catch(() => {});
    }
  }
  function needsListener() {
    return links().some(l => !l.revoked && l.identity === identity.nodeId) ||
      store.listOutgoingLinks(actor).some(i => i.kind === 'project_group' && !i.localOnly && i.status === 'active'
        && store.invitePayload(i.inviteCode,actor).nodeId === identity.nodeId);
  }
  async function stopIfIdle() {
    if (!transport || closing || needsListener()) return;
    if (all('invite').some(i => !i.revoked && i.identity === identity.nodeId && i.expiresAt > now() && i.uses < i.maxUses)) return;
    await pause();
  }
  async function autoStart(operation) {
    const wasRunning = Boolean(transport);
    try { return await operation(); }
    finally {
      // Previews and failed invitations must not leave an idle listener behind.
      if (!wasRunning) await stopIfIdle().catch(() => console.warn('partner/cleanup-failed'));
    }
  }
  async function reconcileRevocations() {
    for (const invite of all('invite')) {
      if (!invite.revoked && store.getProject(invite.projectId)?.status !== 'active')
        put('invite',{...invite,revoked:true});
    }
    const stale = all('link').filter(link => !link.revoked &&
      (!stillBound(link) || store.getProject(link.projectId)?.status !== 'active'));
    await Promise.all(stale.map(link => remove(link)));
    await stopIfIdle();
    await Promise.allSettled(stale.map(link => syncing.get(link.id)));
  }
  async function leave(link) {
    const connection = link && !link.host && sessions.get(link.id);
    // The local grant always ends, even when the remote host is offline.
    if (!connection) return remove(link);
    try {
      await Promise.all([remove(link, false), request(connection,{leave:true},undefined,2000).catch(() => {})]);
    } finally {
      disconnect(connection);
      await connection.closed().catch(() => {});
    }
  }
  async function remove(link, closeSession = true) {
    if (!link || link.revoked) fail();
    put('link', { ...link, revoked:true });
    transfers.stop(link.id);
    for (const task of all('assignment'))
      if (task.linkId === link.id) db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('assignment', task.id);
    for (const task of all('dispatch'))
      if (task.linkId === link.id) db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('dispatch', task.id);
    const connection = sessions.get(link.id);
    sessions.delete(link.id);
    try {
      if (link.managed && !link.host) await store.leaveJoined({linkId:link.id},actor);
      else if (stillBound(link) && store.getProject(link.projectId)?.status === 'active') {
        if (!link.host) store.clearRemoteHistory(link.id,actor,link.projectId);
        await bridge.remove(link);
        if (link.managed) await store.unbindRemotePeer(link.inviteId,link.nodeId,actor);
      }
      onChanged(link.projectId);
    } finally {
      if (connection && closeSession) {
        if (link.host && removalNotices.has(connection))
          await request(connection,{removed:true},undefined,2000).catch(() => {});
        disconnect(connection);
        await connection.closed().catch(() => {});
      }
    }
  }
  async function revoke(invite) {
    if (!invite) fail();
    put('invite', { ...invite, revoked:true });
    const group = links().filter(link => link.host && !link.revoked && link.inviteId === invite.id);
    await Promise.all(group.map(link => remove(link)));
  }
  async function applyInviteAccess(invite, access, history) {
    if (!invite || invite.revoked || invite.identity !== identity.nodeId) fail('denied');
    const group = links().filter(link => link.host && !link.revoked && link.identity === identity.nodeId
      && link.inviteId === invite.id);
    // History is independent of each device's role. Never reapply the invite
    // default to an individually downgraded device when toggling history.
    for (const link of group) await applyLinkAccess(link, access, history);
    put('invite', { ...invite, access:access ?? invite.access, ...history });
  }
  async function applyLinkAccess(link, access, history) {
    if (!link?.host || link.revoked) fail('denied');
    if (access !== undefined) await bridge.setAccess(link, access);
    else bridge.assertLink(link);
    if (history) Object.assign(link, history);
    put('link', link);
  }
  async function setProjectExternalPolicy({ projectId, principalId, accessLevel }) {
    const nodeId = externalNodeId(principalId), project = store.getProject(projectId);
    if (!nodeId || !project || project.status !== 'active' || project.joinedLinkId
        || project.ownerPrincipalId !== principalOf(actor)
        || !project.members.some(member => member.principalId === principalId)) return null;
    const matched = links().filter(link => link.host && !link.revoked && link.identity === identity.nodeId
      && link.projectId === projectId && link.nodeId === nodeId);
    if (!matched.length) return null;
    for (const link of matched) await applyLinkAccess(link, accessLevel);
    return store.getProject(projectId);
  }
  function state() {
    const assignmentRows = all('assignment'), skipped=all('omitted');
    return { running:Boolean(transport), nodeId:identity.nodeId,
      invites:all('invite').filter(i => i.identity === identity.nodeId && !i.revoked).map(({ id, projectId, access, expiresAt, uses, maxUses, historyScope, shareHistory }) =>
        ({ id, projectId, access:canonicalExternalAccess(access), expiresAt, uses, maxUses, ...historyFields({historyScope,shareHistory}) })),
      links:links().filter(l => l.identity === identity.nodeId && !l.revoked && !l.managed).map(link => {
        const { id, projectId, nodeId, host, label, lastSync, inviteId } = link;
        const connection = sessions.get(id);
        const effective = canonicalExternalAccess(host ? link.access : link.remoteAccess ?? (link.canSend ? 'chat_only' : 'read_only'));
        const assignable = host ? (canAssign(link.access) ? bridge.assignable(link.projectId) : [])
          : (link.canAssign ? normalizeAssignable(link.remoteAssignable ?? []) : []);
        const project = store.getProject(link.projectId);
        const assigners = !host && link.canAssign && link.shareEmployees
          ? (link.employees ?? []).flatMap(item => {
            const employee = store.getEmployee(item.id);
            return employee?.status === 'active' && project?.members.some(member => member.principalId === 'local:' + item.id)
              ? [{ id:item.id, name:employee.name }] : [];
          }) : [];
        const assignments = assignmentRows.filter(task => task.linkId === id).map(task => {
          const text = task.messageId ? store.getMessage(task.messageId)?.text : '';
          return { seq:task.seq, requestId:task.requestId,
            status:task.status === 'rejected' ? 'rejected' : 'pending', code:task.code ?? null,
            employeeIds:task.employeeIds ?? [], senderEmployeeId:task.employeeId ?? null,
            preview:typeof text === 'string' ? text.slice(0, 120) : '' };
        });
        return { id, projectId, nodeId, host, label, lastSync, inviteId,
          canSend:host ? canPost(link.access) : link.canSend ?? canPost(effective),
          canAssign:host ? canAssign(link.access) : Boolean(link.canAssign), access:effective, assignable,
          assigners, assignments, ...historyFields(link), members:link.members ?? [],
          employeeIds:link.employees.map(e => e.id),
          omitted:skipped.filter(row=>row.linkId===id).map(({seq,reason})=>({seq,reason})),
          online:Boolean(connection), path:selectedPath(connection), employees:(host && !canPost(link.access) ? [] : link.remoteEmployees ?? []).map(e => e.name) };
      }) };
  }
  async function preview({ ticket, nodeId, inviteId, token }) {
    const network = await start().catch(error => {
      if (error instanceof CrewLinkError) throw error;
      fail();
    });
    const {connection, welcome} = await network.connect({ticket,nodeId,inviteId,details:{token,preview:true}});
    try {
      if (!canonicalExternalAccess(welcome.access)) fail();
      return {kind:'project_group', label:name(welcome.label), hostLabel:name(welcome.hostLabel),
        accessLevel:canonicalExternalAccess(welcome.access), ...historyFields(welcome),
        allowExternalDownload:welcome.allowExternalDownload === true, members:remoteMembers(nodeId,welcome)};
    } finally { disconnect(connection); }
  }
  function remote(id) {
    const link = get('link',id);
    if (!link?.managed || link.host || link.revoked || link.identity !== identity.nodeId) fail('denied');
    bridge.assertLink(link);
    return link;
  }
  async function ensureRemote(id) {
    remote(id);
    await start();
    await sync(id);
    return remote(id);
  }
  async function joinRemote(payload, employeeIds = []) {
    const {id:inviteId,nodeId,ticket,secret} = payload;
    if (nodeId === identity.nodeId) fail('duplicate');
    const joined = () => store.listJoinedLinks(actor).find(l => l.hostNodeId === nodeId && l.sourceInviteId === inviteId);
    const existing = joined();
    if (existing) {
      // Reopening an invite must not silently discard a newly selected employee,
      // or remove a previous one. Removal is explicit in the room's member list.
      await ensureRemote(existing.id);
      const current = joined(), previous = current.broughtEmployeeIdsJson;
      if (!employeeIds.some(key => !previous.includes(key))) return current;
      bridge.localEmployees(null,employeeIds);
      await preview({ticket,nodeId,inviteId,token:secret});
      return setEmployees(current.id,[...new Set([...previous,...employeeIds])],true);
    }
    const employees = bridge.localEmployees(null, employeeIds);
    await start();
    const id = randomUUID();
    const link = { id, managed:true, employees, access:'chat_only',
      allowEmployees:true, host:false, lastSync:null, identity:identity.nodeId,nodeId,inviteId,ticket,
      start:0, sent:0, received:0 };
    try {
      await connect(link, secret, generation, payload);
    } catch (error) {
      if (link.projectId) await store.leaveJoined({linkId:id},actor);
      throw error;
    }
    // Once enrolled, a transient network failure leaves a recoverable offline room.
    await sync(id).catch(error => { if (!joined()) throw error; });
    return joined();
  }
  async function setEmployees(id, employeeIds, managed) {
    const current = get('link',id);
    if (!current || current.host || current.revoked || Boolean(current.managed) !== managed) fail('denied');
    const employees = bridge.localEmployees(managed ? null : current.projectId, employeeIds);
    await start();
    await sync(id);
    const connection = sessions.get(id);
    if (!connection) fail();
    const result = await request(connection,{employees});
    if (!result.updated) fail();
    const link = active(id,connection);
    link.employees = employees;
    put('link',link);
    if (managed) await reconcileRemoteEmployees(link);
    await sync(id);
    return managed ? store.listJoinedLinks(actor).find(row => row.id === id) : state();
  }
  async function assignRemote(id, targets, text, employeeId, triggerMessageId, attachments = [], replyTo) {
    const link = await ensureRemote(id);
    const prefix = 'peer:' + link.nodeId + ':';
    if (!targets.length || new Set(targets).size !== targets.length ||
        targets.some(key => !key.startsWith(prefix) || !link.members.some(m => m.principalId === key && m.assignable))) fail('denied');
    return operations.assign({ id,text,employeeIds:targets.map(key => key.slice(prefix.length)),employeeId,requestId:triggerMessageId,triggerMessageId,attachments,replyTo });
  }
  const operations = {
    state,
    preview:({ code }) => preview(decode(code)),
    setEmployees:({ id, employeeIds }) => setEmployees(id,employeeIds,false),
    resume:async () => { await start(); return state(); },
    pause:async () => { await pause(); return state(); },
    invite:async ({ projectId, employeeIds, expiresAt, maxUses, allowEmployees, access = DEFAULT_EXTERNAL_ACCESS, historyScope, shareHistory }) => {
      const employees = bridge.localEmployees(projectId, employeeIds);
      if (expiresAt <= now() || expiresAt - now() > 30 * 86400000) fail('expiry');
      const ticket = await (await start()).ticket();
      if (expiresAt <= now() || closing) fail('expiry');
      const id = randomUUID(), token = randomBytes(32).toString('hex');
      const code = prefix + Buffer.from(JSON.stringify({ inviteId:id, nodeId:identity.nodeId, ticket, token })).toString('base64url');
      if (code.length > 8192) fail();
      put('invite', { id, identity:identity.nodeId, projectId, employees, access:canonicalExternalAccess(access), allowEmployees, ...historyFields({historyScope,shareHistory}),
        expiresAt, maxUses, uses:0, hash:digest(token) });
      return { id, code };
    },
    join:async ({ projectId, employeeIds, code, allowEmployees }) => {
      const { token, nodeId, inviteId, ticket } = decode(code);
      const employees = bridge.localEmployees(projectId, employeeIds);
      if (nodeId === identity.nodeId || links().some(l => l.identity === identity.nodeId && !l.host && l.inviteId === inviteId && l.nodeId === nodeId)) fail('duplicate');
      await start();
      const link = { id:randomUUID(), projectId, employees, access:'chat_only', allowEmployees, host:false, lastSync:null,
        identity:identity.nodeId, nodeId, inviteId, ticket };
      await connect(link, token, generation);
      await sync(link.id).catch(error => { if (get('link',link.id)?.revoked) throw error; });
      return { id:link.id, projectId };
    },
    revoke:async ({ id }) => { await revoke(get('invite', id)); await stopIfIdle(); return state(); },
    remove:async ({ id }) => { await leave(get('link', id)); await stopIfIdle(); return state(); },
    assign:async ({ id, text, employeeIds, employeeId, requestId = randomUUID(), triggerMessageId, attachments = [], replyTo }) => {
      const link = get('link', id);
      if (!link || link.host || link.revoked || link.identity !== identity.nodeId) fail('denied');
      const row = bridge.assertLink(link);
      if (!link.canSend || !link.canAssign || !canAssign(link.remoteAccess ?? 'read_only')) fail('denied');
      const principal = employeeId ? 'local:' + employeeId : principalOf(actor);
      let authorLabel = store.getUserProfile().displayName;
      if (employeeId) {
        const employee = store.getEmployee(employeeId);
        if (employee?.status !== 'active' || !row.members.some(member => member.principalId === principal)
            || !link.shareEmployees || !(link.employees ?? []).some(item => item.id === employeeId)) fail('denied');
        authorLabel = employee.name;
      }
      const previous = triggerMessageId && store.getMessage(triggerMessageId);
      if (previous) {
        if (previous.roomId !== link.projectId || previous.authorPrincipalId !== principal || previous.text !== text ||
            previous.replyTo?.messageId !== replyTo?.messageId || previous.attachments.length !== attachments.length ||
            previous.attachments.some((file,index) => file.id !== attachments[index].id))
          throw new CrewLinkError('message/trigger-conflict');
        const task = get('assignment',link.id + ':' + previous.seq);
        if (task?.status === 'rejected') throw new CrewLinkError(task.code);
        return {message:previous,pending:Boolean(task)};
      }
      const message = store.appendMessage({ roomId:link.projectId, messageId:triggerMessageId, text, attachments, replyTo, role:employeeId ? 'assistant' : 'user',
        authorPrincipalId:principal, authorLabel, audience:row.members.map(member => member.principalId),
        visibilityScope:'room_public', fileIds:[] }, actor);
      onMessage(message);
      put('assignment', { id:`${link.id}:${message.seq}`, linkId:link.id, seq:message.seq,
        messageId:message.messageId, requestId, employeeIds:[...employeeIds], employeeId:employeeId ?? null,
        status:'pending', createdAt:now() });
      let result;
      try { result = await sync(id); }
      catch { return { message, pending:true }; }
      const rejected = (result.rejected ?? []).find(item => item.seq === message.seq);
      if (rejected) throw new CrewLinkError(rejected.code ?? 'partner/denied');
      const queued = get('assignment', `${link.id}:${message.seq}`);
      if (queued?.status === 'rejected') throw new CrewLinkError(queued.code);
      const assigned = (result.assignments ?? []).find(item => item.seq === message.seq);
      if (assigned?.pending) return { message,pending:true };
      if (assigned && !assigned.ok) throw new CrewLinkError(assigned.code ?? 'partner/denied');
      return { message, pending:!assigned, ...(assigned?.ok && { assigned }) };
    },
    updateAccess:async ({ linkId, inviteId, access, historyScope, shareHistory }) => {
      const history = historyScope === undefined && shareHistory === undefined ? undefined : historyFields({historyScope,shareHistory});
      if (inviteId) {
        const invite = get('invite', inviteId);
        if (!invite || invite.revoked || invite.identity !== identity.nodeId) fail('denied');
        await applyInviteAccess(invite, access, history);
        return state();
      }
      const link = links().find(row => row.id === linkId && !row.managed && row.identity === identity.nodeId && !row.revoked);
      if (!link?.host) fail('denied');
      await applyLinkAccess(link, access, history);
      return state();
    },
    rotate:async ({ nodeId }) => {
      if (nodeId !== identity.nodeId || !replaceIdentity || identify(readKey(path)).nodeId !== nodeId) fail();
      await Promise.all(links().filter(link => !link.revoked && !link.host).map(leave));
      await pause();
      for (const link of links()) if (!link.revoked) await remove(link);
      for (const invite of all('invite')) if (!invite.revoked) put('invite', { ...invite, revoked:true });
      const key = generateKeyPairSync('ed25519').privateKey, temp = path + '.' + randomUUID();
      writeFileSync(temp, key.export({ format:'pem', type:'pkcs8' }), { flag:'wx', mode:0o600, flush:true });
      try { renameSync(temp, path); } catch (error) { unlinkSync(temp); throw error; }
      identity = identify(key);
      replaceIdentity(identity);
      return state();
    }
  };
  const handlers = Object.fromEntries(Object.entries(operations).map(([method, operation]) =>
    ['partner:' + method, payload => serial(() => ['preview','invite','join'].includes(method)
      ? autoStart(() => operation(payload)) : operation(payload))]));
  handlers['partner:sync'] = ({ id }) => sync(id);
  const unsubscribe = store.onLinkRevoked(() => serial(reconcileRevocations));
  const unregister = runtime.onClose(close);
  // Restore only this identity's remote relationships. Local previews and
  // unused, manually enabled cross-device codes must not opt a desktop in.
  if (needsListener()) void serial(start).catch(() => {
    if (!closing) console.warn('partner/listener-unavailable');
  });
  function close() {
    if (!closing) {
      unsubscribe();
      closing = pause().finally(() => queue).finally(() => { unregister(); runtime.attachments.setPartnerAccess(undefined,actor); db.close(); });
    }
    return closing;
  }
  return { handlers, assertAttachmentAccess:transfers.assertAttachmentAccess,
    // Enrich existing members only. Never synthesize project membership or
    // local execution rights from a profile reported by a partner.
    decorateMembers(projects, outgoing = store.listOutgoingLinks(actor)) {
      const byId = new Map(projects.filter(p => !p.joinedLinkId).map(p => [p.id,p]));
      function decorate(project, peer, profiles, host) {
        const human = 'human:' + peer.nodeId;
        if (!project?.grants[human]) return;
        const partnerName = publicMember({name:peer.label},'member').name;
        const display = new Map(profiles.map(m => [m.principalId,m]));
        if (!display.has(human)) display.set(human,{name:partnerName});
        for (const m of project.members) {
          const profile = display.get(m.principalId), grant = project.grants[m.principalId];
          if (!profile || !grant) continue;
          Object.assign(m,publicMember(profile,m.role,!host && profile.assignable), {
            partnerName, accessLevel:grant.accessLevel,
            ...(peer.joinedLinkId ? {connectionStatus:'local_preview'} : {online:sessions.has(peer.id)}),
          });
        }
      }
      for (const invite of outgoing) {
        if (invite.status !== 'active') continue;
        for (const peer of invite.joinedPeersJson)
          decorate(byId.get(invite.projectId),peer,peer.employees ?? [],true);
      }
      for (const link of all('link')) {
        if (link.managed || link.revoked || link.identity !== identity.nodeId) continue;
        const profiles = (link.remoteEmployees ?? []).map(e => ({...e,principalId:'peer:' + link.nodeId + ':' + e.id}));
        decorate(byId.get(link.projectId),link,[...profiles,...(link.members ?? [])],link.host);
      }
    },
    ticket:() => serial(async () => (await start()).ticket()),
    createInvite:input => serial(() => autoStart(async () => {
      let ticket;
      try { ticket = await (await start()).ticket(); }
      catch (error) {
        // Retain local preview on a machine which disallows socket binding.
        if (!/os error 1\b|EPERM|EACCES/.test(error.message)) throw error;
      }
      if (closing) fail('paused');
      return store.createInvite({...input,ticket},actor);
    })),
    previewRemote:payload => serial(() => autoStart(() => preview({ ...payload, inviteId:payload.id, token:payload.secret }))),
    joinRemote:(payload,employees) => serial(() => autoStart(() => joinRemote(payload,employees))),
    setRemoteEmployees:(id,employees) => serial(() => setEmployees(id,employees,true)),
    leaveRemote:id => serial(async () => {
      const link = remote(id);
      await leave(link);
      await stopIfIdle();
      return {left:true,roomId:link.projectId};
    }),
    ensureRemote:id => serial(async () => { await ensureRemote(id); }),
    assignRemote:(...args) => serial(() => assignRemote(...args)),
    setProjectExternalPolicy:input => serial(() => setProjectExternalPolicy(input)),
    close,
  };
}
