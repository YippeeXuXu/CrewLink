import { CHAT_LIMITS } from '../../packages/shared/collaboration-limits.js';
import { liveTool, toolTurnTrace, activityUpdate } from '../../packages/shared/tool-status.js';
import { extractMentionedEmployeeIds } from '../../packages/shared/mentions.js';

export const terminalStatuses = new Set(['committed', 'failed', 'cancelled', 'interrupted', 'outcome_unknown']);
export const roomOf = selection => selection.roomId ?? selection.projectId ?? `private:local-owner:owner:${selection.employeeId ?? 'steward'}`;
export const phaseLabels = { queued: '排队中', thinking: '正在思考…', compacting: '正在整理上下文…', reading_files: '正在查看资料…', using_tool: '正在处理操作…', typing: '正在敲字…', awaiting_confirmation: '等待你的确认…', retrying: '连接暂时中断，正在重试…', rate_limit_wait: '服务请求较多，正在等待…' };

const ownerPrincipalId = 'local-owner:owner';
export const emptyConfirmations = { pending: new Map(), resolved: new Set(), endedRuns: new Set(), cancellations: new Set(), feedback: new Map() };
const isExpired = (card, now) => Number.isFinite(card.expiresAt) && card.expiresAt <= now;

export function nextConfirmationDeadline(state) {
  let deadline = Infinity;
  for (const card of state.pending.values()) deadline = Math.min(deadline, card.expiresAt ?? Infinity);
  return deadline;
}

function confirmationCard(kind, value, event) {
  const roomId = event?.roomId ?? value?.roomId ?? (kind === 'approval' ? value?.projectId : undefined);
  if (!roomId || !value?.id) return null;
  return { ...value, kind, roomId, runId: event?.runId ?? value.runId, key: JSON.stringify([roomId, kind, value.id]) };
}

function finishConfirmations(state, cards, status, now, confirmed = false) {
  if (!cards.length) return state;
  const pending = new Map(state.pending), resolved = new Set(state.resolved), feedback = new Map(state.feedback);
  const cancellations = status === 'cancelled' ? new Set(state.cancellations) : state.cancellations;
  for (const card of cards) {
    const { key, roomId, employeeId } = card;
    const items = feedback.get(roomId) ?? [];
    const earlier = items.find(item => item.key === key);
    if (pending.delete(key) || (confirmed && earlier?.status !== status)) {
      if (status === 'cancelled' && card.runId) cancellations.add(card.runId);
      const label = card.kind === 'choice' ? card.question || '选择题' : [card.title || '审批事项', card.targetLabel].filter(Boolean).join(' · ');
      const outcome = { key, roomId, employeeId, label, status, time: now };
      feedback.set(roomId, earlier ? items.map(item => item === earlier ? outcome : item) : [...items, outcome]);
    }
    resolved.add(key);
  }
  return { ...state, pending, resolved, cancellations, feedback };
}

export function reduceConfirmations(state, action) {
  const { now } = action;
  if (action.type === 'expire' || action.type === 'snapshot') {
    state = finishConfirmations(state, [...state.pending.values()].filter(card => isExpired(card, now)), 'expired', now);
    if (action.type === 'expire') return state;
  }
  if (action.type === 'dismiss-feedback') {
    const { item } = action;
    const items = state.feedback.get(item.roomId);
    if (!items?.includes(item)) return state;
    const remaining = items.filter(value => value !== item);
    const feedback = new Map(state.feedback);
    if (remaining.length) feedback.set(item.roomId, remaining);
    else feedback.delete(item.roomId);
    return { ...state, feedback };
  }
  if (action.type === 'finish') {
    return finishConfirmations(state, [action.card], action.status, now, action.confirmed);
  }
  const live = card => card?.status === 'pending' && !state.resolved.has(card.key) && !state.endedRuns.has(card.runId) && !isExpired(card, now);
  if (action.type === 'snapshot') {
    const { data, revision } = action;
    const received = new Map();
    for (const card of [...(data.pendingApprovals ?? []).map(value => confirmationCard('approval', value)), ...(data.pendingInteractions ?? []).map(value => confirmationCard('choice', value))]) {
      if (live(card)) received.set(card.key, { ...card, revision });
    }
    const pending = new Map();
    for (const old of state.pending.values()) {
      if (old.revision > revision && live(old)) pending.set(old.key, old);
      else if (received.has(old.key)) pending.set(old.key, received.get(old.key));
      received.delete(old.key);
    }
    for (const [key, card] of received) pending.set(key, card);
    return { ...state, pending };
  }
  const { event, revision } = action;
  if (Array.isArray(event.audience) && !event.audience.includes(ownerPrincipalId)) return state;
  if (event.type === 'run_status' && event.runId && terminalStatuses.has(event.status)) {
    const endedRuns = new Set(state.endedRuns).add(event.runId);
    const cards = [...state.pending.values()].filter(card => card.runId === event.runId);
    return finishConfirmations({ ...state, endedRuns }, cards, event.status === 'cancelled' ? 'cancelled' : 'unavailable', now);
  }
  const card = event.type === 'approval_required' ? confirmationCard('approval', event.approval, event)
    : event.type === 'interaction' ? confirmationCard('choice', event.interaction, event) : null;
  if (!card) return state;
  if (card.status !== 'pending') return finishConfirmations(state, [card], card.status, now);
  return live(card) ? { ...state, pending: new Map(state.pending).set(card.key, { ...card, revision }) } : state;
}

export function canConfirmInRoom(card, data) {
  if (Array.isArray(card.audience) && !card.audience.includes(ownerPrincipalId)) return false;
  const employee = data.employees.find(item => item.id === card.employeeId);
  if (card.employeeId && (!employee || employee.status === 'disabled')) return false;
  const project = data.projects.find(item => item.id === card.roomId);
  if (project) return project.status === 'active' && project.ownerPrincipalId === ownerPrincipalId
    && project.members.some(member => member.principalId === ownerPrincipalId)
    && (!employee || project.members.some(member => member.principalId === `local:${employee.id}`));
  return Boolean(employee && card.roomId === roomOf({ employeeId: employee.id }));
}

export function confirmationsByRoom(state, data, now = Date.now()) {
  const rooms = new Map();
  for (const card of state.pending.values()) {
    if (isExpired(card, now) || !canConfirmInRoom(card, data)) continue;
    const cards = rooms.get(card.roomId);
    if (cards) cards.push(card);
    else rooms.set(card.roomId, [card]);
  }
  return rooms;
}

export function reduceRunEvent(runs, event) {
  if (!event.runId || !['activity', 'text_delta', 'thinking_delta', 'tool_start', 'tool_end', 'run_status'].includes(event.type)) return runs;
  const previous = runs[event.runId] ?? { runId: event.runId, text: '', thinking: '', tools: {}, status: 'running', roomId: event.roomId };
  if (terminalStatuses.has(previous.status)) return runs;
  if (event.type === 'run_status' && terminalStatuses.has(event.status)) {
    // The final reply is already persisted. Keep only recent IDs to ignore late events.
    const next = { ...runs };
    delete next[event.runId];
    const ended = Object.keys(next).filter(id => terminalStatuses.has(next[id].status));
    if (ended.length >= 32) delete next[ended[0]];
    next[event.runId] = { runId: event.runId, roomId: previous.roomId, status: event.status };
    return next;
  }
  const next = { ...previous, visibilityScope: event.visibilityScope ?? previous.visibilityScope };
  if (Number.isFinite(event.startedAt)) next.startedAt = event.startedAt;
  if (event.chain) next.chain = event.chain;
  if (event.chainRootId) next.chainRootId = event.chainRootId;
  if (event.rootEmployeeIds) next.rootEmployeeIds = event.rootEmployeeIds;
  if (event.contextTrace) next.contextTrace = event.contextTrace;
  if (event.employeeId) next.employeeId = event.employeeId;
  if (event.type === 'activity') Object.assign(next, activityUpdate(previous, event));
  if (event.type === 'text_delta') next.text = (previous.text ?? '') + event.delta;
  if (event.type === 'thinking_delta') next.thinking = (previous.thinking ?? '') + event.delta;
  if (event.type === 'run_status') next.status = event.status;
  if (event.type === 'tool_start' && previous.text) Object.assign(next, toolTurnTrace(previous));
  if (event.type === 'tool_start' || event.type === 'tool_end') next.tools = { ...previous.tools, [event.callId]: liveTool(event) };
  return { ...runs, [event.runId]: next };
}

export function authorOf(message, data) {
  if (message.authorPrincipalId === 'local-owner:owner' || (!message.authorPrincipalId && message.role === 'user')) return { ...data.userProfile, name: data.userProfile?.displayName ?? '我', mine: true };
  if (/^(peer|human):/.test(message.authorPrincipalId)) {
    const project = data.projects?.find(row => row.id === message.roomId);
    const member = project?.members?.find(row => row.principalId === message.authorPrincipalId);
    if (member?.name) return { name:member.name, avatarPreset:member.avatarPreset, avatarTone:member.avatarTone };
  }
  return data.employees.find(employee => `local:${employee.id}` === message.authorPrincipalId) ?? { name: message.authorLabel ?? '伙伴' };
}
export function mentionsOwner(message, displayName) {
  if (!message?.authorPrincipalId || message.authorPrincipalId === ownerPrincipalId) return false;
  const name = displayName?.trim() || '我';
  return extractMentionedEmployeeIds(message.text, [{ id: ownerPrincipalId, name }]).length > 0;
}
export function quoteExcerpt(text = '') {
  return text.replace(/\*\*|__|~~|`+/g, '').replace(/^[ \t]*(?:(?:#{1,6}(?:[ \t]+|$))|(?:>[ \t]*))+/gm, '').replace(/\s+/g, ' ').trim();
}
export function quoteOf(message, data, project) {
  const author = authorOf(message, data);
  const employeeId = message.authorPrincipalId?.startsWith('local:') ? message.authorPrincipalId.slice('local:'.length) : null;
  const target = project?.members?.some(member => member.principalId === `local:${employeeId}`) && data.employees.some(employee => employee.id === employeeId && employee.status !== 'disabled') ? employeeId : undefined;
  return { replyTo: { messageId: message.messageId, senderName: author.name, excerpt: quoteExcerpt(message.text || message.attachments?.map(a => a.name).join('、') || '附件').slice(0, 4000) }, ...(target ? { target } : {}) };
}
export function appendAttachments(existing, incoming) {
  const merged = [...existing];
  for (const item of incoming) if (!merged.some(old => old.id === item.id)) merged.push(item);
  if (merged.length > CHAT_LIMITS.attachments) throw new Error('attachment/too-many');
  return merged;
}
export function highlightedParts(text, query) {
  if (!query) return [{ text, match: false }];
  const lower = text.toLocaleLowerCase(), needle = query.toLocaleLowerCase(), parts = [];
  let from = 0, index;
  while ((index = lower.indexOf(needle, from)) >= 0) { if (index > from) parts.push({ text: text.slice(from, index), match: false }); parts.push({ text: text.slice(index, index + query.length), match: true }); from = index + query.length; }
  if (from < text.length) parts.push({ text: text.slice(from), match: false });
  return parts;
}

export function messageRhythm(previous, message, marker, now = Date.now()) {
  const unread = marker != null && message.messageId === marker;
  const before = previous?.createdAt, current = message.createdAt;
  if (!Number.isFinite(before) || !Number.isFinite(current)) return { unread, grouped: false, time: '' };
  const date = new Date(current), gap = current - before;
  const day = date.toDateString();
  let time = '';
  if (gap > 10 * 60000 || new Date(before).toDateString() !== day) {
    const today = new Date(now), yesterday = new Date(now);
    yesterday.setDate(today.getDate() - 1);
    const label = day === today.toDateString() ? '今天' : day === yesterday.toDateString() ? '昨天' : `${date.getMonth() + 1}月${date.getDate()}日`;
    time = `${label} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
  const sender = item => item.authorPrincipalId ?? (item.role === 'user' ? ownerPrincipalId : null);
  const grouped = !time && !unread && gap >= 0 && gap <= 3 * 60000 && Boolean(sender(message)) && sender(message) === sender(previous);
  return { unread, grouped, time };
}
