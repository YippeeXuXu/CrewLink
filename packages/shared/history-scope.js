export const HISTORY_SCOPES = Object.freeze(['none', 'recent_30', 'all']);

// The legacy bit cannot distinguish full history from the last 30 messages.
// Once an explicit scope exists, never let a stale bit widen that scope.
export function historyScopeOf(link) {
  if (link?.historyScope !== undefined) return HISTORY_SCOPES.includes(link.historyScope) ? link.historyScope : 'none';
  return link?.shareHistory === true || link?.shareHistory === 1 ? 'all' : 'none';
}

export function historyFields(link) {
  const historyScope = historyScopeOf(link);
  return { historyScope, shareHistory: historyScope !== 'none' };
}
