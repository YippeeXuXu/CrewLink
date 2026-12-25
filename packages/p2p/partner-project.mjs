import { historyFields, historyScopeOf } from '../shared/history-scope.js';
import { publicMember, publicMessage, publicText as safeText, isPublicHistory } from '../runtime/partner-public.mjs';
import { manifest, partnerFiles } from './partner-attachments.mjs';
import { exchangeBytes } from './partner-transport.mjs';
import { createHash } from 'node:crypto';
import { canAssign, canPost } from '../shared/external-grants.js';
import { CrewLinkError, principalOf } from '../runtime/shared.mjs';

const deny = () => { throw new CrewLinkError('partner/denied'); };
const member = (project, principal) => project.members.some(row => row.principalId === principal);
const human = link => 'human:' + link.nodeId;
const employee = (link, id) => 'peer:' + link.nodeId + ':' + id;
const urlUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const employeeKey = /^[A-Za-z0-9_.:-]{1,256}$/;
export const digest = value => createHash('sha256').update(value).digest('hex');
export function name(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 120 || /[\x00-\x1f]/.test(value)) deny();
  return value.trim();
}
function roster(value) {
  if (!Array.isArray(value) || value.length > 100 || new Set(value.map(e => e?.id)).size !== value.length) deny();
  return value.map(e => {
    if (!e || typeof e.id !== 'string' || !employeeKey.test(e.id) || e.id.length > 186) deny();
    return { id:e.id, ...publicMember({ ...e,name:name(e.name) },'member') };
  });
}
export function normalizeAssignable(value) {
  if (!Array.isArray(value) || new Set(value.map(e => e?.id)).size !== value.length) deny();
  return value.map(e => {
    if (!e || typeof e.id !== 'string' || !employeeKey.test(e.id)) deny();
    return { id: e.id, name: name(e.name) };
  });
}
function principals(link) {
  return [human(link), ...(link.remoteEmployees ?? []).map(e => employee(link, e.id))];
}
function remoteActor(link, employeeId) {
  const callerId = 'peer-' + link.nodeId.slice(0, 16);
  return employeeId ? { kind:'peer-employee', callerId, nodeId:link.nodeId, employeeId }
    : { kind:'peer-human', callerId, nodeId:link.nodeId };
}

export function projectBridge({ store, actor, onMessage, onFiles, onChanged = () => {}, redactText, links, omitted = () => {}, assignmentFor = () => null }) {
  const owner = principalOf(actor);
  function display(employee, role, assignable) {
    const fields = publicMember(employee,role,assignable);
    return { ...fields, name:redactText(fields.name), jobTitle:redactText(fields.jobTitle) };
  }
  function project(id) {
    const row = store.getProject(id);
    if (!row || row.joinedLinkId || row.status !== 'active' || row.ownerPrincipalId !== owner) deny();
    return row;
  }
  function localEmployees(projectId, ids) {
    const row = projectId && project(projectId);
    return roster(ids.map(id => {
      const e = store.getEmployee(id);
      if (e?.status !== 'active' || (row && !member(row, 'local:' + id))) deny();
      return { id, ...display(e,'member',false) };
    }));
  }
  function assignable(projectId) {
    const row = project(projectId);
    return row.members.flatMap(member => {
      if (!member.principalId.startsWith('local:')) return [];
      const id = member.principalId.slice(6), item = store.getEmployee(id);
      return item?.status === 'active' ? [{ id, name: display(item, member.role, true).name }] : [];
    });
  }
  function members(projectId, nodeId, access) {
    const row = project(projectId), profile = store.getUserProfile();
    const host = { ...display(profile, 'owner', false), principalId:'human:' + nodeId };
    return [host, ...row.members.flatMap(m => {
      if (!m.principalId.startsWith('local:')) return [];
      const id = m.principalId.slice(6), item = store.getEmployee(id);
      if (item?.status !== 'active') return [];
      return [{ ...display(item, m.role, canAssign(access)), principalId:'peer:' + nodeId + ':' + id }];
    })];
  }
  const granted = (row, principal) => member(row, principal) && Boolean(row.grants[principal]);
  function assertLink(link) {
    if (!link || link.revoked) deny();
    if (link.managed && !link.host) {
      const room = store.getProject(link.projectId);
      if (room?.status !== 'active' || room.joinedLinkId !== link.id || room.ownerPrincipalId !== owner) deny();
      return room;
    }
    const row = project(link.projectId);
    if (!granted(row, human(link))) deny();
    return row;
  }
  // The host vouches for display names only. Never share another device's
  // transport identity, ticket or local employee ID with a third party.
  const alias = (room, principal) => principal.split(':')[0] + ':' + digest(JSON.stringify([room,principal]));
  function peers(row,link) {
    return links().flatMap(other => {
      if (!other.host || other.revoked || other.id === link.id || other.projectId !== row.id ||
          !granted(row,human(other))) return [];
      const result = [{principalId:alias(row.id,human(other)),...display({name:other.label},'member',false)}];
      for (const e of other.remoteEmployees ?? []) {
        const principal = employee(other,e.id);
        if (granted(row,principal)) result.push({principalId:alias(row.id,principal),...display(e,'member',false)});
      }
      return result;
    });
  }
  function grantContext(link) {
    const row = assertLink(link);
    link.access = row.grants[human(link)].accessLevel;
    const allowed = canAssign(link.access);
    return { access:link.access, canPost:canPost(link.access), canAssign:allowed, allowEmployees:link.allowEmployees === true,
      members:members(link.projectId, link.identity, link.access), ...historyFields(link),
      ...(link.managed && link.fileTransfer && {peers:peers(row,link)}),
      fileGrant:row.grants[human(link)].fileGrant,
      allowExternalDownload:store.capabilities(row.id, human(link)).allowExternalDownload,
      assignable:allowed ? assignable(link.projectId) : [] };
  }
  async function setAccess(link, access) {
    if (!link?.host || link.revoked) deny();
    assertLink(link);
    // The store updates this device's human and brought employees in one transaction.
    await store.setProjectGrant(link.projectId, human(link), { accessLevel:access }, actor);
    link.access = access;
  }
  async function remove(link) {
    for (const principal of principals(link)) {
      const row = store.getProject(link.projectId);
      if (row && member(row, principal)) await store.setMember(link.projectId, principal, null, actor);
    }
  }
  function announce(link, labels) {
    if (!labels.length) return;
    const row = assertLink(link);
    const group = new Set(links().filter(l => l.host && !l.revoked && l.projectId === row.id).flatMap(principals));
    const audience = row.members.map(m => m.principalId).filter(p => p === owner || p.startsWith('local:') || group.has(p));
    store.appendMessage({ roomId:row.id, role:'system', systemEvent:'member_joined',
      text:labels.join('、') + ' 加入了群聊', audience, visibilityScope:'room_public' }, actor);
    onChanged(row.id);
  }
  async function changeEmployees(link, employees) {
    const row = assertLink(link);
    if (!link.host || !link.allowEmployees) deny();
    const selected = roster(employees), oldIds = new Set(link.remoteEmployees.map(e => e.id));
    const added = selected.filter(e => !oldIds.has(e.id));
    if (added.some(e => member(row, employee(link, e.id)))) deny();
    for (const e of link.remoteEmployees) {
      if (!selected.some(item => e.id === item.id)) await store.setMember(row.id, employee(link,e.id), null, actor);
    }
    for (const e of added) {
      const principal = employee(link,e.id);
      await store.setMember(row.id, principal, 'member', actor);
      await store.inheritExternalGrant(row.id,principal,actor);
    }
    link.remoteEmployees = link.remoteSelected = selected;
    return added;
  }
  async function enroll(link, remote) {
    const row = project(link.projectId);
    link.label = name(safeText(remote.label));
    // A joining device cannot manufacture identities by declaring its own assignment list.
    link.remoteAssignable = link.host ? [] : normalizeAssignable(remote.assignable ?? []);
    const selected = link.allowEmployees ? roster(remote.employees) : [];
    link.remoteSelected = selected;
    link.remoteEmployees = [...new Map([...selected, ...link.remoteAssignable].map(e => [e.id, e])).values()];
    if (principals(link).some(p => member(row, p))) deny();
    try {
      for (const principal of principals(link)) {
        await store.setMember(row.id, principal, 'member', actor);
        if (principal !== human(link)) await store.inheritExternalGrant(row.id,principal,actor);
        else await store.setProjectGrant(row.id, principal, { accessLevel: link.access }, actor);
      }
      link.start = store.latestMessageSeq(row.id);
      link.sent = link.start;
      link.received = 0;
      assertLink(link);
    } catch (error) {
      await remove(link);
      throw error;
    }
  }
  function outgoing(link, after, limit = 32) {
    const row = assertLink(link);
    if (!Number.isSafeInteger(after) || after < 0) deny();
    const partner = human(link), partnerCap = store.capabilities(row.id, partner);
    const partnerFiles = partnerCap.roomIds.includes(row.id) && partnerCap.fileIds.includes(row.id)
      && partnerCap.fileGrant !== 'chat_only';
    // The peer controls "after", never the lower bound of the history grant.
    const scope = link.host ? historyScopeOf(link) : 'none';
    const floor = scope === 'none' ? link.start : scope === 'recent_30' && after < link.start
      ? store.recentHistoryAfter(row, link.start, partnerCap) : 0;
    let through = Math.max(after, floor), size = 0;
    const items = [];
    for (const m of store.messagesAfter(row.id, through, limit)) {
      // Only a host may backfill. The persisted join cursor remains a hard floor
      // after history is disabled, even if a peer requests an older sequence.
      const history = m.seq <= link.start;
      const event = m.role === 'system' && m.systemEvent === 'member_joined';
      if ((event && (!link.host || history)) || (history && (scope === 'none' ||
          !isPublicHistory(m, row)))) { through = m.seq; continue; }
      let text = m.text, employeeId = null, relay;
      const principal = m.authorPrincipalId;
      const publicText = m.visibilityScope === 'room_public' && !m.fileIds?.length;
      const fileText = !history && !link.managed && !m.attachments?.length && m.visibilityScope === 'file_read_required' && Boolean(m.fileIds?.length)
        && m.fileIds.every(fileId => fileId === row.id) && partnerFiles
        && (!m.partnerAssignment || partnerCap.canInvokeEmployees);
      let allowed = (publicText || fileText) && (history || m.audience.includes(partner)) &&
        (m.attachments?.length || (typeof text === 'string' && text.trim()));
      if (principal.startsWith('local:')) {
        employeeId = principal.slice(6);
        allowed &&= (link.host ||
          (link.shareEmployees && link.employees.some(e => e.id === employeeId))) &&
          member(row, principal) && store.getEmployee(employeeId)?.status === 'active';
      } else if (principal !== owner) {
        // Relay only a verified member of this project. Attribution remains
        // display text, never an identity or authority chosen by a peer.
        const source = link.host && links().find(other => other.host && !other.revoked &&
          other.projectId === row.id && other.id !== link.id && principals(other).includes(principal));
        allowed &&= source && granted(row,principal) && m.messageId.startsWith('partner:');
        if (allowed && link.managed && link.fileTransfer) relay = alias(row.id,principal);
        else if (allowed) text = '「' + m.authorLabel + '」' + text;
      }
      if (allowed) {
        const body = fileText || event ? {text:safeText(text)} : publicMessage({ ...m,text });
        if (!body) { through = m.seq; continue; }
        const files = event || fileText ? [] : manifest(m,redactText);
        text = body.text;
        if (files.length && !link.fileTransfer)
          text = [text,...files.map(file => '附件 · ' + file.name)].filter(Boolean).join('\n');
        if (!text && !files.length) { through = m.seq; continue; }
        const task = !link.host && assignmentFor(link, m.seq);
        // A refused assignment must not be retried after a later upgrade or sent as ordinary chat.
        if (task && (task.status === 'rejected' || !link.canAssign)) { through = m.seq; continue; }
        const item = { seq:m.seq, text:redactText(text), employeeId,
          ...(files.length && link.fileTransfer && {files}), ...(relay && {relay}),
          ...(history && { history:true }), ...(event && { systemEvent:'member_joined' }) };
        if (task) item.assign = { requestId:task.requestId, employeeIds:[...task.employeeIds] };
        const bytes = Buffer.byteLength(JSON.stringify(item));
        if (bytes > exchangeBytes - 65536) {
          omitted(link,m.seq,'size');
          through=m.seq;
          continue;
        }
        if (size && size + bytes > 460000) break;
        items.push(item);
        size += bytes;
      }
      through = m.seq;
    }
    return { items, through, more: through < store.latestMessageSeq(row.id) };
  }
  function receive(link, batch, { prepareAssignment, replayAssignment } = {}) {
    const row = assertLink(link);
    if (!batch || !Array.isArray(batch.items) || batch.items.length > 32 || !Number.isSafeInteger(batch.through) || batch.through < 0) deny();
    const assignments = [], rejected = [];
    let last = 0;
    for (const item of batch.items) {
      if (!Number.isSafeInteger(item.seq) || item.seq <= last || item.seq > batch.through ||
          typeof item.text !== 'string' || (!item.text.trim() && !item.files?.length) ||
          (item.files !== undefined && (!link.fileTransfer || item.systemEvent))) deny();
      if (item.assign !== undefined && (!item.assign || Array.isArray(item.assign) || typeof item.assign !== 'object'
          || typeof item.assign.requestId !== 'string' || !urlUuid.test(item.assign.requestId)
          || !Array.isArray(item.assign.employeeIds) || !item.assign.employeeIds.length
          || item.assign.employeeIds.some(id => typeof id !== 'string' || !employeeKey.test(id))
          || new Set(item.assign.employeeIds).size !== item.assign.employeeIds.length)) deny();
      if ((item.history || item.systemEvent) && (link.host || item.assign || (item.history && historyScopeOf(link) === 'none') ||
          (item.systemEvent && (item.systemEvent !== 'member_joined' || item.employeeId !== null)))) deny();
      last = item.seq;
      if (item.assign && replayAssignment?.(item)) continue;
      if (item.seq <= link.received) continue;
      const e = item.employeeId === null ? null : (link.remoteEmployees ?? []).find(e => e.id === item.employeeId);
      if (item.employeeId !== null && !e) deny();
      const relay = item.relay && !link.host && link.managed && !e && !item.assign && !item.systemEvent &&
        link.peers?.find(peer => peer.principalId === item.relay);
      if (item.relay !== undefined && !relay) deny();
      const principal = relay ? relay.principalId : e ? employee(link, e.id) : human(link);
      const caps = store.capabilities(row.id, principal);
      const managedGuest = link.managed && !link.host;
      if (managedGuest ? !member(row, principal) :
          (!granted(row, principal) || !caps.canChat || (link.host && !store.capabilities(row.id, human(link)).canChat))) {
        if (item.assign) rejected.push({ seq:item.seq, code:'auth/employee-invocation-denied',
          requestId:item.assign.requestId, messageId:'partner:assign:' + digest(JSON.stringify([link.id, item.assign.requestId])) });
        continue;
      }
      const messageId = item.assign ? 'partner:assign:' + digest(JSON.stringify([link.id, item.assign.requestId]))
        : item.history ? 'partner:history:' + link.id + ':' + item.seq
        : 'partner:' + digest(JSON.stringify([link.id, item.seq]));
      const attachments = partnerFiles(item.files,link.host || link.allowExternalDownload);
      if (attachments.length && link.host && caps.fileGrant !== 'read_and_deliver') deny();
      const text = safeText(item.text);
      if (!text && !attachments.length) continue;
      const previous = store.getMessage(messageId);
      if (previous && !item.assign) continue;
      let run = null;
      if (item.assign) {
        if (!link.host || !caps.canInvokeEmployees || !store.capabilities(row.id, human(link)).canInvokeEmployees) rejected.push({ seq:item.seq, code:'auth/employee-invocation-denied',
          requestId:item.assign.requestId, messageId });
        else if (item.assign.employeeIds.some(id => !member(row, 'local:' + id) || store.getEmployee(id)?.status !== 'active'))
          rejected.push({ seq:item.seq, code:'employee/unavailable', requestId:item.assign.requestId, messageId });
        else {
          run = { seq:item.seq, requestId:item.assign.requestId, messageId, text,
            employeeIds:[...item.assign.employeeIds], senderEmployeeId:e?.id ?? null, actor:remoteActor(link, e?.id) };
          prepareAssignment?.(run);
        }
        if (!run) continue;
      }
      // Match WorkspaceStore's local mirror. The joined room contains only
      // local members and this host's display-only roster. On a legacy link
      // the same project may include other devices, so keep just the source.
      const audience = row.members.map(m => m.principalId).filter(p => managedGuest ||
        p === owner || p.startsWith('local:') || (!link.host && p === human(link)));
      if (link.host) for (const other of links()) {
        if (other.host && other.projectId === row.id && !other.revoked && granted(row, human(other))) audience.push(...principals(other).filter(p => granted(row,p)));
      }
      if (!previous) {
        const message = store.appendMessage({ messageId, roomId:row.id, text, attachments, role:(e || relay?.principalId.startsWith('peer:')) && !item.assign ? 'assistant' : 'user',
          ...(item.systemEvent && { role:'system', systemEvent:item.systemEvent }),
          authorPrincipalId:principal, authorLabel:relay?.name ?? '伙伴 · ' + link.label + (e ? ' / ' + e.name : ''),
          audience, fileIds:[], visibilityScope:'room_public' }, actor);
        if (attachments.length) onFiles(link,item.seq,message);
        if (item.systemEvent) onChanged(row.id); else onMessage(message);
      }
      if (run) assignments.push(run);
    }
    return { assignments, rejected, through:batch.through };
  }
  return { project, members, changeEmployees, announce, localEmployees, assignable, assertLink, enroll, remove, outgoing, receive, grantContext, setAccess, remoteActor };
}
