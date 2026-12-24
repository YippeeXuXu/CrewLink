export const ALL_MENTION_ID = '__all__';

const escapeRegex = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MENTION_PREFIX = '(?:^|[^A-Za-z0-9._+-])';
const MENTION_BOUNDARY = '(?=$|[\\s,，.。!！?？:：;；、(（)）【\\[「」『』《》“‘\\]】"\'”’@＠])';

/** Find an active `@query` or `＠query` token immediately before the caret. */
export function findActiveMention(text = '', cursorPos = text.length) {
  const pos = Math.max(0, Math.min(text.length, Number.isFinite(cursorPos) ? cursorPos : text.length));
  const before = text.slice(0, pos);
  const match = before.match(/(?:^|[^A-Za-z0-9._+-])([@＠][^\s@＠]*)$/);
  if (!match) return null;
  const token = match[1];
  return { start: pos - token.length, end: pos, query: token.slice(1) };
}

const allMention = new RegExp(`${MENTION_PREFIX}[@＠](?:所有人|all)${MENTION_BOUNDARY}`, 'i');
export const mentionsAll = text => allMention.test(text);

/** Extract deduplicated employee IDs mentioned via `@姓名` (and optionally `@所有人` / `@all`) in text order. */
export function extractMentionedEmployeeIds(text = '', employees = [], { excludeIds = [], includeAll = false } = {}) {
  if (typeof text !== 'string' || !text) return [];
  const excluded = new Set(excludeIds);
  const candidates = employees.filter(employee => employee?.id && employee?.name && !excluded.has(employee.id));
  if (!candidates.length) return [];
  if (includeAll && mentionsAll(text)) {
    return candidates.map(employee => employee.id);
  }
  const ordered = [...candidates].sort((a, b) => b.name.length - a.name.length);
  const hits = [];
  for (const employee of ordered) {
    const pattern = new RegExp(`${MENTION_PREFIX}[@＠](${escapeRegex(employee.name)})${MENTION_BOUNDARY}`, 'g');
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const tokenStart = match.index + match[0].length - match[1].length - 1;
      const tokenEnd = tokenStart + 1 + match[1].length;
      const overlaps = hits.some(hit => tokenStart < hit.end && tokenEnd > hit.start);
      if (!overlaps) hits.push({ id: employee.id, start: tokenStart, end: tokenEnd });
    }
  }
  hits.sort((a, b) => a.start - b.start);
  return [...new Set(hits.map(hit => hit.id))];
}
