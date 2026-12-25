import { deliveredPaths } from '../shared/delivery-reference.js';
import { historyText } from './knowledge-history.mjs';
import { CrewLinkError, principalOf } from './shared.mjs';
import { searchPreviewText } from '../shared/search-preview.js';

export function conversationSenders(messages, roomId, store, actor) {
  const names = new Map();
  for (const message of messages) {
    if (message.roomId === roomId && message.authorPrincipalId) names.set(message.authorPrincipalId, message.authorLabel);
  }
  const project = store.getProject(roomId);
  const members = new Set(project?.members.map(member => member.principalId));
  const owner = principalOf(actor);
  names.set(owner, store.getUserProfile().displayName ?? '我');
  for (const employee of store.listEmployees()) {
    const id = 'local:' + employee.id;
    if (members.has(id) || roomId === 'private:' + owner + ':' + employee.id) names.set(id, employee.name);
  }
  const peer = store.getPeerDm(roomId, actor);
  if (peer?.hostNodeId) names.set('human:' + peer.hostNodeId, peer.name);
  for (const link of store.listOutgoingLinks(actor)) {
    if (link.projectId !== roomId && link.dmRoomId !== roomId) continue;
    for (const partner of link.joinedPeersJson) {
      if (peer || members.has(partner.principalId)) names.set(partner.principalId, partner.label);
      for (const employee of partner.employees ?? []) {
        if (members.has(employee.principalId)) names.set(employee.principalId, employee.name);
      }
    }
  }
  for (const member of members) if (!names.has(member)) names.set(member, '外部伙伴');
  return [...names].map(([senderId, senderName]) => ({ senderId, senderName }));
}

function* newestFirst(messages) {
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) yield messages[i];
  } else yield* messages; // SQLite cursor already orders by descending sequence.
}

export function searchMessages(messages, { roomId, query, filter = 'all', senderId, limit = 50, allRooms = false, cursor, from, until, paged = false }) {
  if (typeof query !== 'string' || query.length > 1000 || !['all', 'text', 'file', 'image'].includes(filter) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new CrewLinkError('chat/invalid-search');
  if ([from, until, cursor].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      || (from !== undefined && until !== undefined && from >= until)) throw new CrewLinkError('chat/invalid-search');
  let lastSeq;
  const needle = query.trim().toLocaleLowerCase(), results = [];
  const cleanNeedle = searchPreviewText(needle);
  for (const message of newestFirst(messages)) {
    if ((!allRooms && message.roomId !== roomId) || (senderId && message.authorPrincipalId !== senderId)) continue;
    if (message.seq >= cursor || message.createdAt < from || message.createdAt >= until) continue;
    const attachments = [...(message.attachments ?? [])];
    if (filter === 'all' || filter === 'file') for (const relPath of deliveredPaths(message)) {
      attachments.push({id:relPath,name:relPath.split('/').at(-1),relPath,kind:'file'});
    }
    const fields = [];
    if (filter === 'text' || (filter === 'all' && needle)) fields.push(['content', historyText(message), 'text']);
    if (filter !== 'text') for (const a of attachments) {
      if (filter !== 'all' && a.kind !== filter) continue;
      fields.push(['name', a.name, a.kind], ['attachment_text', a.text, a.kind], ['ocrText', a.ocrText, a.kind]);
    }
    const match = fields.find(([, text]) => typeof text === 'string' && (needle ? text.toLocaleLowerCase().includes(needle) : Boolean(text)));
    if (!match) continue;
    if (results.length === limit) return { results, nextCursor: lastSeq };
    lastSeq = message.seq;
    const [matchedField, text, kind] = match, preview = searchPreviewText(text);
    const start = Math.max(0, preview.toLocaleLowerCase().indexOf(cleanNeedle) - 60);
    results.push({ messageId: message.messageId, roomId: message.roomId, senderId: message.authorPrincipalId, senderName: message.authorLabel, createdAt: message.createdAt, kind, snippet: preview.slice(start, start + 240), matchedField,
      attachments: paged ? attachments.map(({ id, name, kind, size, extractionStatus, transferStatus, relPath }) => ({ id, name, kind, size, extractionStatus, ...(transferStatus && {transferStatus}), ...(relPath && {relPath}) })) : attachments });
    if (!paged && results.length === limit) break;
  }
  return paged ? { results, nextCursor: null } : results;
}
