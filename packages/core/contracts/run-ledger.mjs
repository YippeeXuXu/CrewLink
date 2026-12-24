import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { CrewLinkError, parsePrincipalId } from './actor.mjs';

export const RUN_STATUSES = Object.freeze(['accepted', 'running', 'committed', 'cancelled', 'failed', 'interrupted', 'outcome_unknown']);
export const TOOL_IDEMPOTENCY = Object.freeze(['idempotent', 'non_idempotent']);
const requireId = (id) => { if (typeof id !== 'string' || !id || id.length > 1024) throw new TypeError('Invalid identifier'); return id; };
export function computeRunId({ roomId, triggerMessageId, employeePrincipalId }) {
  [roomId, triggerMessageId, employeePrincipalId].forEach(requireId);
  if (parsePrincipalId(employeePrincipalId).kind === 'human') throw new TypeError('Employee principal required');
  return createHash('sha256').update(JSON.stringify([roomId, triggerMessageId, employeePrincipalId])).digest('hex');
}
export class SqliteRunLedger {
  #db;
  constructor(filename = ':memory:') {
    this.#db = new DatabaseSync(filename);
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, trigger_message_id TEXT NOT NULL,
        employee_principal_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('accepted','running','committed','cancelled','failed','interrupted','outcome_unknown')),
        attempt_id TEXT NOT NULL UNIQUE, parent_run_id TEXT REFERENCES runs(run_id), reason TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS recoverable_runs ON runs(status,run_id)
        WHERE status IN ('accepted','running','interrupted','outcome_unknown');
      CREATE INDEX IF NOT EXISTS message_runs ON runs(room_id,trigger_message_id,employee_principal_id);
      CREATE INDEX IF NOT EXISTS retry_parent ON runs(parent_run_id) WHERE parent_run_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS chat_inputs (
        run_id TEXT PRIMARY KEY REFERENCES runs(run_id), source TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_actions (
        run_id TEXT NOT NULL REFERENCES chat_inputs(run_id), call_id TEXT NOT NULL,
        name TEXT NOT NULL, fingerprint TEXT NOT NULL, outcome TEXT, target TEXT,
        PRIMARY KEY(run_id,call_id)
      );
      CREATE TABLE IF NOT EXISTS tool_calls (
        run_id TEXT NOT NULL REFERENCES runs(run_id), call_id TEXT NOT NULL,
        idempotency TEXT NOT NULL CHECK(idempotency IN ('idempotent','non_idempotent')),
        status TEXT NOT NULL CHECK(status IN ('dispatched','finished')), outcome TEXT,
        PRIMARY KEY(run_id, call_id)
      );
      CREATE TABLE IF NOT EXISTS command_jobs (
        job_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, call_id TEXT NOT NULL, owner TEXT NOT NULL,
        UNIQUE(run_id,call_id), FOREIGN KEY(run_id,call_id) REFERENCES tool_calls(run_id,call_id)
      );
      CREATE TABLE IF NOT EXISTS delegations (
        id TEXT PRIMARY KEY, chain_id TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delegation_chain ON delegations(chain_id);
      CREATE INDEX IF NOT EXISTS delegation_run ON delegations(run_id) WHERE status='queued';`);
  }
  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  getRun(runId) {
    const row = this.#db.prepare('SELECT * FROM runs WHERE run_id=?').get(requireId(runId));
    if (!row) return null;
    return { runId: row.run_id, roomId: row.room_id, triggerMessageId: row.trigger_message_id, employeePrincipalId: row.employee_principal_id, status: row.status, attemptId: row.attempt_id, parentRunId: row.parent_run_id, reason: row.reason };
  }
  // Keep only trusted bindings and message references here. The original
  // instruction and attachments stay in their scope-checked stores.
  saveChatInput(runId, source) {
    this.#db.prepare('INSERT INTO chat_inputs VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET source=excluded.source')
      .run(requireId(runId),JSON.stringify(source));
  }
  chatFailures(roomId, messageIds) {
    if (!messageIds.length) return [];
    return this.#db.prepare(`SELECT run_id AS runId, trigger_message_id AS messageId,
      employee_principal_id AS principal, status, reason FROM runs r JOIN chat_inputs USING(run_id)
      WHERE room_id=? AND trigger_message_id IN (SELECT value FROM json_each(?))
        AND status IN ('failed','interrupted','outcome_unknown')
        AND NOT EXISTS(SELECT 1 FROM runs WHERE parent_run_id=r.run_id) ORDER BY r.rowid`)
      .all(requireId(roomId),JSON.stringify(messageIds));
  }
  startChatAction(runId,{id,name,fingerprint}) {
    this.#db.prepare('INSERT INTO chat_actions(run_id,call_id,name,fingerprint) VALUES(?,?,?,?)')
      .run(runId,id,name,fingerprint);
  }
  finishChatAction(runId,id,outcome,target) {
    this.#db.prepare('UPDATE chat_actions SET outcome=?,target=? WHERE run_id=? AND call_id=?')
      .run(outcome,target ?? null,runId,id);
  }
  chatContinuation(runId) {
    const run = this.#require(runId,['failed','interrupted']);
    const saved = this.#db.prepare(`SELECT source FROM chat_inputs WHERE run_id=?
      AND NOT EXISTS(SELECT 1 FROM runs WHERE parent_run_id=?)`).get(runId,runId);
    if (!saved) throw new CrewLinkError('run/replay-blocked');
    // A crash can land between the durable tool receipt and its UI event.
    // Unknown outcomes must never become an instruction to retry a write.
    const actions = this.#db.prepare(`SELECT a.name,a.fingerprint,a.target,j.job_id AS jobId,
        COALESCE(t.outcome,a.outcome,'unknown') AS outcome
      FROM runs r JOIN chat_actions a USING(run_id) LEFT JOIN tool_calls t USING(run_id,call_id)
      LEFT JOIN command_jobs j USING(run_id,call_id)
      WHERE r.room_id=? AND r.trigger_message_id=? AND r.employee_principal_id=?
        AND COALESCE(t.outcome,a.outcome,'unknown') NOT IN ('denied','failed','cancelled')
      ORDER BY r.rowid,a.rowid`).all(run.roomId,run.triggerMessageId,run.employeePrincipalId);
    return {run, source:JSON.parse(saved.source), actions};
  }
  listRecentRuns({ roomIds, employeePrincipalIds }) {
    return this.#db.prepare(`SELECT room_id AS roomId, employee_principal_id AS employeePrincipalId,
        status, reason, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) AS finishedAt
      FROM runs WHERE status NOT IN ('accepted','running')
        AND room_id IN (SELECT value FROM json_each(?))
        AND employee_principal_id IN (SELECT value FROM json_each(?))
      ORDER BY updated_at DESC, rowid DESC LIMIT 10`).all(JSON.stringify(roomIds), JSON.stringify(employeePrincipalIds));
  }
  // Only a queued handoff has a durable, scoped copy of its original request.
  saveDelegations(rows) {
    if (!rows.length) return;
    const save = this.#db.prepare(`INSERT INTO delegations(id,chain_id,status,run_id,data) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,run_id=excluded.run_id,data=excluded.data`);
    this.#transaction(() => {
      for (const row of rows) save.run(row.id,row.source.chainRootId,row.status,row.next?.runId ?? null,JSON.stringify(row));
    });
  }
  delegations(chainId) {
    const rows = chainId ? this.#db.prepare('SELECT data FROM delegations WHERE chain_id=? ORDER BY rowid').all(requireId(chainId))
      : this.#db.prepare("SELECT data FROM delegations WHERE status IN ('queued','pending') ORDER BY rowid").all();
    return rows.map(row=>JSON.parse(row.data));
  }
  getDelegation(id) {
    const row = this.#db.prepare('SELECT data FROM delegations WHERE id=?').get(requireId(id));
    return row && JSON.parse(row.data);
  }
  getToolCalls(runId) { return this.#db.prepare('SELECT call_id AS callId, idempotency, status, outcome FROM tool_calls WHERE run_id=? ORDER BY rowid').all(requireId(runId)).map(row => ({ ...row })); }
  #require(runId, statuses) {
    const run = this.getRun(runId);
    if (!run || !statuses.includes(run.status)) throw new CrewLinkError('run/invalid-transition');
    return run;
  }
  #setStatus(runId, status, reason = null) {
    // Reopening an already interrupted run must not move it to the top of recent results.
    this.#db.prepare(`UPDATE runs SET status=?, reason=?,
      updated_at=CASE WHEN status=? THEN updated_at ELSE strftime('%Y-%m-%d %H:%M:%f','now') END
      WHERE run_id=?`).run(status, reason, status, runId);
    return this.getRun(runId);
  }
  #pending(runId, nonIdempotentOnly = false) {
    return this.#db.prepare(`SELECT COUNT(*) AS n FROM tool_calls WHERE run_id=? AND status='dispatched' AND outcome IS NOT 'running'${nonIdempotentOnly ? " AND idempotency='non_idempotent'" : ''}`).get(runId).n > 0;
  }
  recordAccepted(input) {
    const runId = computeRunId(input);
    this.#db.prepare(`INSERT OR IGNORE INTO runs(run_id, room_id, trigger_message_id, employee_principal_id, status, attempt_id) VALUES(?,?,?,?, 'accepted', ?)`)
      .run(runId, input.roomId, input.triggerMessageId, input.employeePrincipalId, randomUUID());
    return this.getRun(runId);
  }
  markRunning(runId) {
    return this.#transaction(() => { this.#require(runId, ['accepted']); return this.#setStatus(runId, 'running'); });
  }
  // Persist this record BEFORE making any external tool call. Duplicate dispatch is rejected.
  recordToolDispatched(runId, { callId, idempotency }) {
    requireId(callId);
    if (!TOOL_IDEMPOTENCY.includes(idempotency)) throw new TypeError('Invalid idempotency');
    return this.#transaction(() => {
      this.#require(runId, ['running']);
      this.#db.prepare("INSERT INTO tool_calls(run_id,call_id,idempotency,status) VALUES(?,?,?,'dispatched')").run(runId, callId, idempotency);
      return { runId, callId, idempotency, status: 'dispatched' };
    });
  }
  // Only a definitive tool result may finish a dispatch. Transport timeout is not a result.
  recordToolFinished(runId, { callId, outcome = 'succeeded' }) {
    requireId(callId);
    if (!['succeeded', 'failed', 'denied', 'partial'].includes(outcome)) throw new TypeError('Definitive outcome required');
    return this.#transaction(() => {
      this.#require(runId, ['running']);
      const result = this.#db.prepare("UPDATE tool_calls SET status='finished', outcome=? WHERE run_id=? AND call_id=? AND status='dispatched' AND outcome IS NULL").run(outcome, runId, callId);
      if (result.changes !== 1) throw new CrewLinkError('run/invalid-tool-transition');
      return { runId, callId, status: 'finished', outcome };
    });
  }
  // The chat can commit while a detached child is still running. Only that
  // child's close handler may settle its dispatch, even after the turn ends.
  backgroundCommand(runId,callId,jobId,owner) {
    return this.#transaction(()=>{
      this.#require(runId,['running']);
      const changed = this.#db.prepare(`UPDATE tool_calls SET outcome='running'
        WHERE run_id=? AND call_id=? AND status='dispatched' AND outcome IS NULL`).run(runId,requireId(callId));
      if (!changed.changes) throw new CrewLinkError('run/invalid-tool-transition');
      this.#db.prepare('INSERT INTO command_jobs(job_id,run_id,call_id,owner) VALUES(?,?,?,?)')
        .run(requireId(jobId),runId,callId,requireId(owner));
    });
  }
  finishCommand(jobId,outcome) {
    if (!['succeeded','failed','stopped'].includes(outcome)) throw new TypeError('Invalid command outcome');
    const changed = this.#db.prepare(`UPDATE tool_calls SET status='finished',outcome=?
      WHERE status='dispatched' AND outcome='running' AND (run_id,call_id) IN
        (SELECT run_id,call_id FROM command_jobs WHERE job_id=?)`).run(outcome,requireId(jobId));
    if (!changed.changes) throw new CrewLinkError('run/invalid-tool-transition');
  }
  commandOutcome({jobId,roomId,runId,callId},owner) {
    return this.#db.prepare(`SELECT t.outcome FROM command_jobs j JOIN tool_calls t USING(run_id,call_id)
      JOIN runs r USING(run_id) WHERE j.job_id=? AND j.run_id=? AND j.call_id=? AND j.owner=? AND r.room_id=?`)
      .get(jobId,runId,callId,owner,roomId)?.outcome;
  }
  markCommitted(runId, reason = null) {
    if (reason !== null && typeof reason !== 'string') throw new TypeError('Invalid reason');
    return this.#transaction(() => {
      this.#require(runId, ['running']);
      if (this.#pending(runId)) throw new CrewLinkError('run/pending-tool');
      return this.#setStatus(runId, 'committed', reason);
    });
  }
  #terminate(runId, status, reason) {
    if (reason !== null && typeof reason !== 'string') throw new TypeError('Invalid reason');
    return this.#transaction(() => {
      this.#require(runId, ['accepted', 'running', 'interrupted']);
      return this.#setStatus(runId, this.#pending(runId, true) ? 'outcome_unknown' : status, reason);
    });
  }
  markPaused(runId) { return this.#terminate(runId, 'interrupted', 'run/tool-loop-paused'); }
  markCancelled(runId, reason = null) { return this.#terminate(runId, 'cancelled', reason); }
  markFailed(runId, reason = null) { return this.#terminate(runId, 'failed', reason); }
  recoverPendingRuns() {
    return this.#transaction(() => {
      // No process handle survives a crash. Never infer success from a committed chat.
      this.#db.exec("UPDATE tool_calls SET outcome='unknown' WHERE status='dispatched' AND outcome='running'");
      const pending = this.#db.prepare(`SELECT run_id FROM runs WHERE status IN ('accepted','running','interrupted','outcome_unknown')
        AND NOT (status='accepted' AND EXISTS(SELECT 1 FROM delegations d WHERE d.run_id=runs.run_id AND d.status='queued')) ORDER BY rowid`).all();
      return pending.map(({ run_id: id }) => {
        const unknown = this.getRun(id).status === 'outcome_unknown' || this.#pending(id, true);
        if (!unknown && this.getRun(id).reason === 'run/tool-loop-paused') return { ...this.getRun(id), autoRetryAllowed:false };
        const run = this.#setStatus(id, unknown ? 'outcome_unknown' : 'interrupted', unknown ? 'unresolved-non-idempotent-dispatch' : 'process-interrupted');
        // B8: never replay the whole run if even a FINISHED non-idempotent call exists.
        const hasSideEffects = this.getToolCalls(id).some(call => call.idempotency === 'non_idempotent');
        return { ...run, autoRetryAllowed: !unknown && !hasSideEffects };
      });
    });
  }
  // Explicit operator action only. A fresh attempt does not erase the parent's uncertainty.
  createManualRetryAttempt(parentRunId, chatSource) {
    return this.#transaction(() => {
      const parent = this.#require(parentRunId, ['cancelled', 'failed', 'interrupted', 'outcome_unknown']);
      if (chatSource && this.#db.prepare('SELECT 1 FROM runs WHERE parent_run_id=?').get(parentRunId))
        throw new CrewLinkError('run/replay-blocked');
      const attemptId = randomUUID();
      const runId = `${parentRunId.split(':')[0]}:attempt:${attemptId}`;
      this.#db.prepare(`INSERT INTO runs(run_id,room_id,trigger_message_id,employee_principal_id,status,attempt_id,parent_run_id) VALUES(?,?,?,?,'accepted',?,?)`)
        .run(runId, parent.roomId, parent.triggerMessageId, parent.employeePrincipalId, attemptId, parentRunId);
      if (chatSource) this.saveChatInput(runId,chatSource);
      return this.getRun(runId);
    });
  }
  close() { this.#db.close(); }
}
