import { usageCalendar, localDateKey } from '../shared/usage-calendar.js';
import { randomUUID } from 'node:crypto';
import { UsageLedgerPort, validateUsageAttempt } from '../core/contracts/usage-port.mjs';
import { aggregateUsage } from '../company-core/usage-pure.js';
import { assertExplicitCaller, openDatabase, CrewLinkError } from './shared.mjs';

// Never infer token counts from outcomes. Cache reads have two historical
// names, while cache writes are a separate component of Pi's token total.
export function sumUsage(rows) {
  const sums = [0,0,0,0], known = [0,0,0,0];
  let missingCount = 0, unreportedCount = 0, total = 0;
  for (const row of rows) {
    const values = [row.inputTokens,row.outputTokens,row.cacheReadTokens ?? row.cachedTokens,row.cacheWriteTokens];
    let reported = 0;
    values.forEach((count,i) => {
      if (count == null) return;
      sums[i] += count;
      known[i]++;
      reported++;
    });
    if (reported < values.length) missingCount++;
    if (!reported && row.reportedTotalTokens == null) unreportedCount++;
    total += reported < values.length && row.reportedTotalTokens != null ? row.reportedTotalTokens
      : values.reduce((sum,value)=>sum+(value ?? 0),0);
  }
  const field = i => known[i] || !rows.length ? sums[i] : null;
  return { inputTokens:field(0), outputTokens:field(1), cachedTokens:field(2),
    totalTokens:rows.length && rows.length === unreportedCount ? null : total,
    requestCount:rows.length, missingCount, unreportedCount };
}

function validated(input) {
  const row = { ...input, employeeId: input.employeeId ?? null, projectId: input.projectId ?? null, cachedTokens: input.cachedTokens ?? input.cacheReadTokens ?? null,
    cacheReadTokens: input.cacheReadTokens ?? input.cachedTokens ?? null, cacheWriteTokens: input.cacheWriteTokens ?? null,
    attribution: input.attribution ?? (input.outcome === 'succeeded' ? null : 'local-key-attempt'), createdAt: input.createdAt ?? Date.now() };
  validateUsageAttempt({ ...row, outcome: row.outcome === 'unknown' ? 'failed' : row.outcome });
  if (!['succeeded', 'failed', 'cancelled', 'unknown'].includes(row.outcome) || typeof row.provider !== 'string' || typeof row.model !== 'string') throw new TypeError('Invalid usage attribution');
  if (!Number.isSafeInteger(row.createdAt) || row.createdAt < 0) throw new TypeError('Invalid usage timestamp');
  if (row.reportedTotalTokens != null && (row.status === 'unavailable' ||
      !Number.isSafeInteger(row.reportedTotalTokens) || row.reportedTotalTokens < 0)) throw new TypeError('Invalid reported token total');
  if (row.cachedTokens !== row.cacheReadTokens) throw new TypeError('Conflicting cache tokens');
  return row;
}
export class UsageLedger extends UsageLedgerPort {
  #db;
  constructor(filename = ':memory:') {
    super(); this.#db = openDatabase(filename);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS usage_attempts (attempt_id TEXT PRIMARY KEY, pending INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_by_run ON usage_attempts(json_extract(data,'$.runId'));`);
  }
  recordAttempt(input, actor) {
    assertExplicitCaller(actor);
    if (input.keySource !== undefined && input.keySource !== 'local') throw new CrewLinkError('usage/remote-key-excluded');
    const row = validated(input);
    this.#db.prepare('INSERT INTO usage_attempts(attempt_id,pending,data) VALUES(?,0,?)').run(row.attemptId, JSON.stringify(row)); return row;
  }
  beginAttempt(input, actor) {
    assertExplicitCaller(actor);
    if (input.keySource !== undefined && input.keySource !== 'local') throw new CrewLinkError('usage/remote-key-excluded');
    const row = validated({ ...input, attemptId: input.attemptId ?? randomUUID(), keySource: 'local', status: 'unavailable', inputTokens: null, outputTokens: null, cachedTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outcome: 'unknown' });
    this.#db.prepare('INSERT INTO usage_attempts(attempt_id,pending,data) VALUES(?,1,?)').run(row.attemptId, JSON.stringify(row)); return row;
  }
  finishAttempt(attemptId, result, actor) {
    assertExplicitCaller(actor);
    const old = this.#db.prepare('SELECT data,pending FROM usage_attempts WHERE attempt_id=?').get(attemptId);
    if (!old?.pending) throw new CrewLinkError('usage/attempt-immutable');
    const updates = Object.fromEntries(['status', 'reportedTotalTokens', 'inputTokens', 'outputTokens', 'cachedTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outcome', 'attribution'].filter(key => Object.hasOwn(result, key)).map(key => [key, result[key]]));
    const row = validated({ ...JSON.parse(old.data), ...updates, attemptId });
    this.#db.prepare('UPDATE usage_attempts SET pending=0,data=? WHERE attempt_id=? AND pending=1').run(JSON.stringify(row), attemptId); return row;
  }
  listAttempts({ runId } = {}) {
    const rows = runId ? this.#db.prepare("SELECT data FROM usage_attempts WHERE json_extract(data,'$.runId')=? ORDER BY rowid").all(runId)
      : this.#db.prepare('SELECT data FROM usage_attempts ORDER BY rowid').all();
    return rows.map(x => JSON.parse(x.data));
  }
  summary({ range = 'all', employees = [], projects = [], now = Date.now(), weeks } = {}) {
    if (!['today', '7d', 'all'].includes(range)) throw new TypeError('Invalid usage range');
    const start = new Date(now); start.setHours(0, 0, 0, 0);
    if (range === '7d') start.setDate(start.getDate() - 6);
    const attempts = this.listAttempts().filter(x => x.createdAt <= now);
    const records = attempts.filter(x => range === 'all' || x.createdAt >= start.getTime());
    const totals = sumUsage(records);
    // Local calendar dates (including DST) match the today / seven-day summary.
    const dayKey = localDateKey;
    const dailyRows = new Map(usageCalendar(now, { weeks }).map(day => [day.date, []]));
    for (const row of attempts) dailyRows.get(dayKey(row.createdAt))?.push(row);
    const dailySeries = [...dailyRows].map(([date, rows]) => ({ date, ...sumUsage(rows) }));
    const groups = (entities, field) => {
      const known = new Map(entities.map(x => [x.id, x]));
      const grouped = new Map();
      for (const record of records) {
        const key = record[field];
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(record);
        if (key && !known.has(key)) known.set(key, { id:key, name: field === 'employeeId' ? '已移除员工' : '已移除项目' });
      }
      if (grouped.has(null)) known.set(null, { id: null, name: field === 'employeeId' ? '未分配员工' : '私聊与未分配项目' });
      return [...known.values()].map(entity => {
        const rows = grouped.get(entity.id) ?? [], counts = sumUsage(rows), statuses = [...new Set(rows.map(x => x.status))];
        return { [field]: entity.id, name: entity.name,
          ...(field === 'employeeId' ? { avatarPreset: entity.avatarPreset ?? 'engineer', avatarTone: entity.avatarTone ?? 'indigo' } : {}), ...counts,
          sharePct: totals.totalTokens ? counts.totalTokens / totals.totalTokens * 100 : 0,
          sourceStatus: statuses.length === 0 ? 'unavailable' : statuses.length === 1 ? statuses[0] : 'mixed' };
      });
    };
    const models = new Map();
    for (const record of records) {
      const key = record.model.trim() || null;
      if (!models.has(key)) models.set(key, []);
      models.get(key).push(record);
    }
    const byModel = [...models].map(([modelId, rows]) => {
      const counts = sumUsage(rows), statuses = new Set(rows.map(row => row.status));
      return { modelId, name: modelId ?? '未知模型', ...counts,
        sharePct: totals.totalTokens ? counts.totalTokens / totals.totalTokens * 100 : 0,
        sourceStatus: statuses.size === 1 ? rows[0].status : 'mixed' };
    });
    return { range, totals, dailySeries, byModel, byEmployee: groups(employees, 'employeeId'), byProject: groups(projects, 'projectId') };
  }
  aggregate({ state, payload = {} } = {}) {
    const records = this.listAttempts();
    const fallback = { employees: {}, projects: {} };
    for (const x of records) {
      if (x.employeeId) fallback.employees[x.employeeId] = { id: x.employeeId, bot_id: x.employeeId, name: x.employeeId };
      if (x.projectId) fallback.projects[x.projectId] = { id: x.projectId, group_chat_ref: x.projectId, name: x.projectId };
    }
    return aggregateUsage({ state: state ?? fallback, payload, rows: records.map(x => ({ owner: x.employeeId, roomId: x.projectId, time: x.createdAt,
      calls: 1, reportedTotalTokens:x.reportedTotalTokens, input: x.inputTokens, output: x.outputTokens, cacheRead: x.cacheReadTokens ?? x.cachedTokens, cacheWrite: x.cacheWriteTokens, provider: x.provider, model: x.model })) });
  }
  close() { this.#db.close(); }
}
