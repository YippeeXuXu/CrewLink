import { randomUUID } from 'node:crypto';
import { scheduleInFlight, failedMember } from '../shared/schedule.js';
import { Cron } from 'croner';
import { CrewLinkError, transaction, id } from './shared.mjs';

const invalid = () => { throw new CrewLinkError('schedule/invalid'); };
export const checkAt = row => row.lastStatus === 'queued' && row.pending
  ? Math.min(row.nextRunAt, row.updatedAt + 60000) : row.nextRunAt;
const fields = ['title','targetType','roomId','employeeId','prompt','cronExpr','timezone','enabled','missedPolicy'];
export function nextRun(cronExpr, timezone, now) {
  try {
    if (typeof cronExpr !== 'string' || cronExpr.length > 120 || cronExpr.trim().split(/\s+/).length !== 5 ||
        !/^[0-9*,/ -]+$/.test(cronExpr) || typeof timezone !== 'string' || !timezone || timezone.length > 80) invalid();
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    const next = new Cron(cronExpr.trim(), { timezone, mode:'5-part', paused:true, domAndDow:false }).nextRun(new Date(now));
    if (!next) invalid();
    return next.getTime();
  } catch { invalid(); }
}

export function scheduleFields(input) {
  const row = Object.fromEntries(fields.map(k => [k, input[k]]));
  if (typeof row.enabled !== 'boolean' || !['skip','run_once'].includes(row.missedPolicy) ||
      !['dm','project'].includes(row.targetType) || (row.targetType === 'dm' && !row.employeeId)) invalid();
  id(row.roomId);
  if (row.employeeId !== null) id(row.employeeId);
  for (const [key, max] of [['title',120],['prompt',Number.MAX_SAFE_INTEGER]]) {
    if (typeof row[key] !== 'string' || !row[key].trim() || row[key].length > max) invalid();
    row[key] = row[key].trim();
  }
  return row;
}

// Keep the journal and its task in one atomic workspace row.
export class SchedulerStore {
  #db;
  constructor(db) {
    this.#db = db;
    db.exec('CREATE TABLE IF NOT EXISTS scheduled_tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  }
  list(withHistory = true) {
    const fields = withHistory ? 'data' : "json_remove(data,'$.history','$.current')";
    return this.#db.prepare('SELECT '+fields+' AS data FROM scheduled_tasks ORDER BY rowid DESC').all().map(r => JSON.parse(r.data));
  }
  get(key) {
    const row = this.#db.prepare('SELECT data FROM scheduled_tasks WHERE id=?').get(key);
    if (!row) throw new CrewLinkError('schedule/not-found');
    return JSON.parse(row.data);
  }
  save(row) {
    this.#db.prepare('INSERT INTO scheduled_tasks VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(row.id, JSON.stringify(row));
    return row;
  }
  plan(input, previous, now) {
    if (!Object.keys(input).length || Object.keys(input).some(k => !fields.includes(k))) invalid();
    const config = scheduleFields({ enabled:true, missedPolicy:'skip', timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,
      employeeId:null, ...previous, ...input });
    const next = nextRun(config.cronExpr, config.timezone, now);
    const keep = previous?.enabled && previous.cronExpr === config.cronExpr && previous.timezone === config.timezone;
    return { ...config, nextRunAt:config.enabled ? (keep ? previous.nextRunAt : next) : null };
  }
  create(plan, now) {
    return this.save({ id:randomUUID(), ...plan, lastRunAt:null, lastStatus:'idle', lastError:null,
      createdAt:now, updatedAt:now, history:[] });
  }
  delete(key) {
    if (scheduleInFlight(this.get(key).lastStatus)) throw new CrewLinkError('schedule/busy');
    this.#db.prepare('DELETE FROM scheduled_tasks WHERE id=?').run(key);
    return { deleted:true };
  }
  claim(key, now, automatic, retryOf) {
    return transaction(this.#db, () => {
      const row = this.get(key);
      const due = row.enabled && row.nextRunAt <= now;
      if (automatic && (!row.enabled || checkAt(row) > now)) return null;
      const skip = automatic && now - row.nextRunAt >= 60000 && row.missedPolicy === 'skip';
      const timestamp = row.nextRunAt;
      if (due) row.nextRunAt = nextRun(row.cronExpr, row.timezone, now);
      if (skip || scheduleInFlight(row.lastStatus)) {
        if (!automatic) throw new CrewLinkError('schedule/busy');
        const pending = row.missedPolicy === 'run_once';
        const status = pending ? 'queued' : 'skipped';
        const error = skip ? '已错过运行时间' : pending ? '前次未完成，合并补跑一次' : '前次未完成';
        const entry = { timestamp, status, durationMs:0, error };
        this.save({ ...row, pending, updatedAt:now, history:[entry,...row.history] });
        return null;
      }
      delete row.pending;
      if (retryOf && row.retryChainRootId !== retryOf) throw new CrewLinkError('schedule/retry-unavailable');
      const current = { roomId:row.roomId, ...(retryOf && {retryOf}) };
      return this.save({ ...row, current, chainRootId:null, lastStatus:'dispatched', lastRunAt:now, lastError:null, updatedAt:now });
    });
  }
  progress(key, now, {chainRootId, members, status}) {
    const row = this.get(key);
    row.current = { ...row.current, members, chainRootId };
    this.save({ ...row, chainRootId, lastStatus:status, updatedAt:now });
  }
  finish(key, now, error, busy = false, result) {
    const row = this.get(key);
    const queue = busy && row.enabled && row.missedPolicy === 'run_once';
    let status = busy ? (queue ? 'queued' : 'skipped') : error ? 'failed' : 'succeeded';
    const run = { ...row.current, timestamp:row.lastRunAt, durationMs:Math.max(0, now-row.lastRunAt) };
    delete row.current;
    if (result) {
      const { chainRootId, members } = result;
      run.chainRootId = row.chainRootId = chainRootId;
      run.members = members;
      // Dispatch and wrap-up alone cannot turn a complete execution failure into a partial delivery.
      const workers = members.filter(m => m.role === 'member');
      const delivered = (workers.length ? workers : members).some(m => m.status === 'succeeded');
      status = !delivered ? 'failed' : members.every(m => m.status === 'succeeded') ? 'succeeded' : 'partial_failed';
      if (!delivered && members.some(m=>m.files?.length && ['interrupted','outcome_unknown'].includes(m.status)))
        status='partial_failed';
      else if (!delivered && !error) error = workers.length && workers.every(m => m.status === 'cancelled') ? '运行已取消' : '执行失败，请查看会话';
      row.retryChainRootId = run.roomId === row.roomId && members.some(failedMember) ? chainRootId : null;
    } else if (!run.retryOf && !busy) row.retryChainRootId = null;
    run.status = status;
    run.error = error;
    if (queue) row.pending = true;
    else {
      if (row.pending && row.enabled && row.missedPolicy === 'run_once') row.nextRunAt = now;
      delete row.pending;
    }
    if (!queue || row.history[0]?.status !== 'queued') row.history.unshift(run);
    return this.save({ ...row, lastStatus:status, lastError:error, updatedAt:now, history:row.history });
  }
}
