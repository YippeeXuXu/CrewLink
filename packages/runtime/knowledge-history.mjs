import { pickRecall, recallPrefilter, recallScore, visibilityScopeOf } from '../memory/recall-pure.js';
import { searchPreviewText } from '../shared/search-preview.js';
import { submittedChoices } from '../shared/choice.js';
import { estimateTokens, modelWindow } from './model-window.mjs';
export { estimateTokens } from './model-window.mjs';
import { messageContext } from './chat-attachments.mjs';

export const HOT_MESSAGES = 200;

// Input is sorted, room-scoped and already filtered by the caller. Sequence
// numbers are global, so a room's boundary cannot be computed by subtraction.
export function partitionHistory(history) {
  const split = Math.max(0,history.length - HOT_MESSAGES);
  return {hot:history.slice(split), cold:history.slice(0,split)};
}

// Manual organization keeps a working tail. It does not limit ordinary model requests.
const MANUAL_TAIL = 30;
const SUMMARY_SIZE = 8;
const EXCERPT_LENGTH = 320;
const substantive = /决定|确认|通过|改为|采用|截止|预算|金额|标准|约定|交付|口径|批准|定稿|结论|\b(?:decid(?:ed|e)|agreed|approved|budget|deadline|deliverable|target|decision)\b/iu;

const compareSeq = (left, right) => left.seq - right.seq;
const textOf = (message) => String(message.text ?? '').trim();
const peek = (text, size = EXCERPT_LENGTH) => text.length > size ? text.slice(0, size) + '…' : text;
const weight = text => Number(substantive.test(text)) * 4
  + Number(/\d/u.test(text)) * 2 + Number(/https?:\/\//iu.test(text)) * 2;

export function historyText(message) {
  const choices = message.process?.flatMap(step => submittedChoices(message, step));
  if (!choices?.length) return message.text;
  return [message.text, ...choices.map(item => ('【用户决定】' + item.question + ' → ' + item.answer).replace(/\s+/gu, ' '))].join('\n');
}

export function roomHistory(roomId, messages) {
  return messages.filter(message => message.roomId === roomId && Number.isSafeInteger(message.seq)).sort(compareSeq);
}

// Save references from successful tool results, never requested paths. A batch
// may also contain missing files and deferred reads that provided no evidence.
export function compactedFiles(messages, previous = []) {
  const files = new Set(previous);
  for (const row of messages) {
    if (row.role !== 'toolResult' || row.isError ||
      !['read_project_file','read_project_files','read_local_file','read_local_files','read_chat_attachment'].includes(row.toolName)) continue;
    let result;
    try { result = JSON.parse(row.content.map(part => part.text).join('')); }
    catch { continue; }
    if (!result || result.error || ['failed','denied'].includes(result.status)) continue;
    for (const file of Array.isArray(result.files) ? result.files : [result]) {
      if (!file || file.error) continue;
      const name = file.relPath ?? file.path ?? file.name;
      if (typeof name === 'string' && name) files.add(name.split(/[\\/]/u).at(-1));
    }
  }
  return [...files];
}

export function compressionBoundary(history) {
  return history[history.length - MANUAL_TAIL - 1] ?? null;
}

export function messageExcerpt(message, query = '', displayName = '我') {
  const text = textOf(message).replace(/\r/g, '');
  const lines = text.split(/\n+/u).flatMap(line => line.startsWith('【用户决定】') ? [line] : line.split(/(?<=[。！？；])/u))
    .map(line => searchPreviewText(line).replace(/^[-*+]\s+/u, '')).filter(Boolean);
  const normalized = query.trim().toLocaleLowerCase();
  const relevant = (line) => Number(Boolean(normalized && line.toLocaleLowerCase().includes(normalized))) * 8
    + (query ? recallScore(query, line) * 2 : 0) + weight(line);
  const best = lines.reduce((selected, line) => relevant(line) > relevant(selected) ? line : selected, lines[0] ?? '');
  let snippet = peek(best);
  if (best.length > EXCERPT_LENGTH && query) {
    const matchAt = best.toLocaleLowerCase().indexOf(normalized);
    if (matchAt >= EXCERPT_LENGTH) snippet = '…' + peek(best.slice(Math.max(0, matchAt - 64)));
  }
  const authorLabel = (!message.authorPrincipalId && message.authorLabel === 'owner') || message.authorPrincipalId?.startsWith('local-owner:')
    ? displayName || '我' : message.authorLabel;
  return { messageId: message.messageId, createdAt: message.createdAt, authorLabel, text: snippet };
}

export function historySummary(old, displayName) {
  const ranked = old.filter(message => textOf(message))
    .map(message => ({ message, excerpt: messageExcerpt(message, '', displayName) }))
    .sort((left, right) => weight(right.excerpt.text) - weight(left.excerpt.text) || compareSeq(right.message, left.message));
  // Keep the latest source for a repeated excerpt from the same speaker.
  const selected = new Map();
  for (const row of ranked) {
    if (!row.excerpt.text) continue;
    const key = JSON.stringify([row.message.authorPrincipalId ?? row.excerpt.authorLabel, row.excerpt.text]);
    if (!selected.has(key)) selected.set(key, row);
    if (selected.size === SUMMARY_SIZE) break;
  }
  return [...selected.values()].sort((left, right) => compareSeq(left.message, right.message));
}

export function searchHistory(history, query, limit = 4, cold = []) {
  const text = query.trim();
  if (!text) return [];
  const exact = text.toLocaleLowerCase();
  if (cold.length) {
    const relevant = recallPrefilter(text);
    history = cold.filter(message => relevant(textOf(message))).concat(history);
  }
  const rows = history.filter(message => textOf(message)).map(message => ({
    id: message.messageId, text: textOf(message), pinned: true, created_at: message.createdAt,
    visibilityScope: visibilityScopeOf(message), message,
  }));
  const allowedScopes = ['room_public', 'file_read_required', 'owner_only'];
  const seen = new Map();
  // Exact matching also keeps single product codes and dates discoverable.
  for (const row of [...rows].reverse()) {
    if (allowedScopes.includes(row.visibilityScope) && row.text.toLocaleLowerCase().includes(exact)) seen.set(row.id, row);
    if (seen.size >= limit) return [...seen.values()].map(row => row.message);
  }
  for (const row of pickRecall({ query: text, rows, allowedScopes })) {
    if (seen.size >= limit) break;
    if (!seen.has(row.id)) seen.set(row.id, row);
  }
  return [...seen.values()].map(row => row.message);
}

// Preserve the most recent turn even when a single old paste fills the window.
// The copy retains source identity and visibility, never a second, unbudgeted attachment.
export function boundedRecent(history, contextWindow, reserved = 0, limit = history.length, render = messageContext) {
  return fitRecent(history, modelWindow({contextWindow}).hard - reserved, limit, render);
}

export function fitRecent(history, available, limit, render) {
  if (!limit || !history.length || available <= 0) return [];
  const start = Math.max(0, history.length - limit);
  for (let i = history.length - 1; i >= start; i--) {
    const cost = estimateTokens(render(history[i])) + 1;
    if (cost <= available) { available -= cost; continue; }
    if (i < history.length - 1) return history.slice(i + 1);
    const source = history[i], body = messageContext(source);
    const excerpt = { ...source, attachments:[], replyTo:null, text:'【近期消息节选】' };
    let low = 0, high = Math.min(body.length,Math.floor(4 * available));
    const ending = length => '【近期消息节选】' + body.slice(-length).toWellFormed();
    while (low < high) {
      const size = Math.ceil((low + high) / 2);
      if (estimateTokens(render({...excerpt,text:ending(size)})) < available) low = size;
      else high = size - 1;
    }
    return low ? [{...excerpt,text:ending(low)}] : [];
  }
  return history.slice(start);
}
