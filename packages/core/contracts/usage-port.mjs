export const USAGE_STATUSES = Object.freeze(['provider_reported', 'estimated', 'unavailable']);
/** One record per independent HTTP attempt, including retries.
 * { attemptId, runId, status, inputTokens, outputTokens, cacheReadTokens,
 * cacheWriteTokens, outcome: 'succeeded'|'failed'|'cancelled', attribution: string|null }
 * Unknown token counts are null, never invented zeroes. No credentials or request bodies. */
export function validateUsageAttempt(record) {
  if (!record || !['attemptId', 'runId'].every(key => typeof record[key] === 'string' && record[key].length > 0)
    || !USAGE_STATUSES.includes(record.status) || !['succeeded', 'failed', 'cancelled'].includes(record.outcome)) throw new TypeError('Invalid usage attempt');
  for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    if (record[field] !== null && (!Number.isSafeInteger(record[field]) || record[field] < 0)) throw new TypeError(`Invalid ${field}`);
    if (record.status === 'unavailable' && record[field] !== null) throw new TypeError('Unavailable usage must be null');
  }
  if (record.outcome !== 'succeeded' && (typeof record.attribution !== 'string' || !record.attribution)) throw new TypeError('Failure/cancellation attribution is required');
  return record;
}
export class UsageLedgerPort {
  async recordAttempt(record) { validateUsageAttempt(record); throw new Error('UsageLedgerPort.recordAttempt must be implemented'); }
}
