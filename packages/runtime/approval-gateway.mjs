import { actingEmployeeId, fileDecision } from './permission-policy.mjs';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ProjectFileAuthSerializer } from '../core/contracts/file-gateway.mjs';
import { assertExplicitCaller, requireOwner, principalOf, openDatabase, transaction, id, CrewLinkError } from './shared.mjs';

const SINGLE_OPERATIONS = Object.freeze({local_read:'确认查阅本机资料',local_task:'确认执行项目任务',
  local_manage:'确认整理文件或文件夹',local_delete:'确认删除文件或文件夹',
  local_write:'确认创建或写入本机文件',local_list:'确认查看本机目录',local_command:'确认执行本机命令',
  web_read:'确认查阅公开资料',mcp_read:'确认读取外部服务',mcp_write:'确认写入外部服务'});
export const APPROVAL_OPERATIONS = Object.freeze([...Object.keys(SINGLE_OPERATIONS),'file_delivery', 'sensitive_read', 'external_tool', 'cross_endpoint_elevation']);
const sameCall = (a, b) => a.runId === b.runId && a.callId === b.callId;
function withinDirectory(root, path) {
  const delta = relative(root, path);
  return !isAbsolute(delta) && delta !== '..' && !delta.startsWith('..' + sep);
}
function realTarget(path) {
  const missing = [];
  // A dangling link exists according to lstat. Its realpath must fail closed.
  while (!lstatSync(path, {throwIfNoEntry:false})) {
    const parent = dirname(path);
    if (parent === path) return;
    missing.unshift(basename(path));
    path = parent;
  }
  const resolved = realpathSync.native(path);
  if (missing.length && !lstatSync(resolved).isDirectory()) return;
  return join(resolved, ...missing);
}
function callBinding({ runId, callId }) {
  // Trusted direct operations have neither ID. A partial binding must never match them.
  if (runId === undefined && callId === undefined) return {};
  if (![runId, callId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 1024)) throw new TypeError('Invalid approval call');
  return { runId, callId };
}
export class ApprovalGateway {
  #db; #store; #audit; #live = new Map(); #closing = false; serializer;
  #directories = new Map();
  constructor(filename = ':memory:', { serializer = new ProjectFileAuthSerializer(), workspaceStore, audit } = {}) {
    this.#store = workspaceStore; this.#audit = audit; this.serializer = serializer; this.#db = openDatabase(filename);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approval_grants (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_revocations (id TEXT PRIMARY KEY, revokedAt INTEGER NOT NULL, revokedCount INTEGER NOT NULL);`);
    // Neither waiters nor unused single-call permissions survive a process restart, including old unbound rows.
    transaction(this.#db, () => this.#db.exec(`
      UPDATE approvals SET data=json_set(data, '$.status', 'expired') WHERE json_extract(data, '$.status')='pending';
      UPDATE approval_grants SET data=json_set(data, '$.status', 'expired', '$.remaining', 0)
        WHERE json_extract(data, '$.status')='active' AND json_extract(data, '$.scope')='approve_once';`));
  }
  #get(table, key) { const row = this.#db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(key); return row ? JSON.parse(row.data) : null; }
  #put(table, row, actor) { assertExplicitCaller(actor); this.#db.prepare(`INSERT INTO ${table}(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(row.id, JSON.stringify(row)); return row; }
  #record(request, status) {
    const { projectId, runId, employeeId, operation, resource } = request;
    const isFile = ['sensitive_read', 'file_delivery'].includes(operation);
    try {
      this.#audit?.record({ roomId: projectId, projectId: projectId.startsWith('private:') ? undefined : projectId,
        runId, callId: request.callId, employeeId, kind: 'approval', action: operation, status, risk: request.risk ?? (operation === 'sensitive_read' ? 'low' : 'medium'),
        target: isFile && !/^[\\/]|^[a-z]:/i.test(resource) ? resource : undefined });
    } catch { /* An audit failure must not orphan an already settled waiter. */ }
  }
  #settle(entry, decision, error) {
    if (decision !== 'approve_once') {
      this.#live.delete(entry.request.id);
      entry.signal?.removeEventListener('abort', entry.abort);
    }
    for (const waiter of entry.waiters.splice(0)) {
      if (error) waiter.reject(error); else waiter.resolve(decision);
    }
  }
  #expire(entry, error = new CrewLinkError('run/cancelled')) {
    if (entry.grantId) {
      this.#db.prepare("UPDATE approval_grants SET data=json_set(data, '$.status', 'expired', '$.remaining', 0) WHERE id=? AND json_extract(data, '$.status')='active'").run(entry.grantId);
    } else {
      this.#db.prepare("UPDATE approvals SET data=json_set(data, '$.status', 'expired') WHERE id=? AND json_extract(data, '$.status')='pending'").run(entry.request.id);
    }
    this.#settle(entry, null, error);
  }
  #watch(entry, signal) {
    if (!signal || entry.signal) return;
    entry.signal = signal;
    entry.abort = () => this.#expire(entry);
    signal.addEventListener('abort', entry.abort, { once: true });
  }
  #valid(entry) {
    try { entry.authorize?.(); return true; }
    catch (error) { this.#expire(entry, error); return false; }
  }
  finishCall(runId, callId) {
    if (!runId || !callId) return;
    for (const entry of this.#live.values()) if (sameCall(entry.request, { runId, callId })) this.#expire(entry);
  }
  allowsDirectory({binding, path}) {
    if (typeof path !== 'string' || !isAbsolute(path) || path.split(/[\\/]/).includes('..')) return false;
    for (const grant of this.#directories.values()) {
      if (grant.binding !== binding || !withinDirectory(grant.path, path)) continue;
      try {
        const root = realpathSync.native(grant.path);
        if (root !== grant.path) continue;
        const stat = lstatSync(root);
        if (!stat.isDirectory() || stat.dev !== grant.dev || stat.ino !== grant.ino) continue;
        const target = realTarget(path);
        if (target && withinDirectory(root, target)) return true;
      } catch { /* Missing grant, inaccessible path or unresolved link. */ }
    }
    return false;
  }
  requestApproval(input, actor, { signal, authorize, display, directory } = {}) {
    assertExplicitCaller(actor); id(input.projectId); signal?.throwIfAborted();
    if (this.#closing) throw new CrewLinkError('runtime/closed');
    if (!APPROVAL_OPERATIONS.includes(input.operation) || typeof input.resource !== 'string' || !input.resource) throw new TypeError('Invalid approval request');
    const binding = callBinding(input);
    const requesterPrincipalId = principalOf(actor);
    const employeeId = actingEmployeeId(actor, input.employeeId) ?? null;
    const onceOnly = input.onceOnly === true || Object.hasOwn(SINGLE_OPERATIONS,input.operation);
    const employeeName = this.#store?.getEmployee(employeeId ?? 'missing')?.name ?? (actor.kind.startsWith('peer-') ? '外部伙伴' : '本机员工');
    const title = SINGLE_OPERATIONS[input.operation] ?? (onceOnly && input.operation === 'external_tool' ? '确认查阅公开资料'
      : { sensitive_read: '确认读取项目文件', file_delivery: '确认写入项目文件', external_tool: '确认使用外部工具', cross_endpoint_elevation: '确认外部权限变更' }[input.operation]);
    const targetLabel = input.resource === '.' ? '项目文件目录' : input.resource === '*' ? '项目范围' : input.resource;
    const projectScopeLabel = actor.kind === 'local-owner' ? '本项目所有员工' : actor.kind === 'local-employee' ? '仅此员工' : '仅此申请人';
    const presentation = { title, ...(!onceOnly && { projectScopeLabel }), summary: `${employeeName} 想${title.replace('确认', '')}，可以吗？\n${targetLabel}`, targetLabel, employeeName, employeeId, actionKind: input.operation, ...(onceOnly ? { onceOnly } : {}) };
    if (['low','medium','high'].includes(input.risk)) presentation.risk = input.risk;
    for (const { request, grantId } of this.#live.values()) {
      if (!grantId && sameCall(request, binding) && request.projectId === input.projectId && request.requesterPrincipalId === requesterPrincipalId
        && Boolean(request.onceOnly) === onceOnly && request.operation === input.operation && request.resource === input.resource && request.employeeId === employeeId) return { ...request };
    }
    const request = this.#put('approvals', { id: randomUUID(), ...presentation, ...binding, projectId: input.projectId, requesterPrincipalId, operation: input.operation, resource: input.resource, status: 'pending', createdAt: Date.now() }, actor);
    // Absolute paths and command lines only live in the pending owner UI.
    // A directory grant is independent of project-wide persistent grants.
    if (display) Object.assign(request,display);
    if (directory) request.directoryAccess = directory.access;
    const entry = { request, authorize, waiters: [], directory };
    this.#live.set(request.id, entry);
    this.#watch(entry, signal);
    this.#record(request, 'pending');
    return { ...request };
  }
  listApprovals() { return this.#db.prepare('SELECT data FROM approvals ORDER BY rowid').all().map(x => JSON.parse(x.data)); }
  // A status query must not reauthorize or expire another run's waiter.
  pendingRunTitles() {
    return [...this.#live.values()].filter(entry => entry.request.runId && !entry.grantId && (entry.signal || entry.waiters.length))
      .map(({ request: { runId, projectId, employeeId, title } }) => ({ runId, roomId: projectId, employeeId, title }));
  }
  listPendingApprovals() {
    return [...this.#live.values()].filter(entry => !entry.grantId && (!entry.request.runId || entry.signal || entry.waiters.length) && this.#valid(entry))
      .map(({ request }) => ({ ...request, roomId: request.projectId }));
  }
  waitForDecision(approvalId, signal) {
    const current = this.#get('approvals', id(approvalId));
    if (!current) throw new CrewLinkError('approval/not-found');
    const entry = this.#live.get(approvalId);
    if (signal?.aborted && entry) this.#expire(entry);
    signal?.throwIfAborted();
    if (current.status === 'expired' || (current.status === 'pending' && !entry)) throw new CrewLinkError('approval/already-decided');
    if (current.status !== 'pending') return Promise.resolve(current.status === 'approve_directory' ? 'approve_once' : current.status);
    this.#watch(entry, signal);
    return new Promise((resolve, reject) => entry.waiters.push({ resolve, reject }));
  }
  decideApproval(approvalId, actor, decision) {
    requireOwner(actor);
    if (!['approve_once', 'approve_directory', 'approve_project', 'deny'].includes(decision)) throw new TypeError('Invalid decision');
    if (this.#closing) return Promise.reject(new CrewLinkError('approval/already-decided'));
    const request = this.#get('approvals', id(approvalId)); if (!request) throw new CrewLinkError('approval/not-found');
    return this.serializer.run(request.projectId, () => {
      const entry = this.#live.get(approvalId);
      if (!entry || entry.grantId || !this.#valid(entry)) throw new CrewLinkError('approval/already-decided');
      if (request.onceOnly && decision === 'approve_project') throw new CrewLinkError('approval/once-only');
      if (decision === 'approve_directory' && !entry.directory) throw new CrewLinkError('approval/once-only');
      const single = decision === 'approve_once' || decision === 'approve_directory';
      const result = transaction(this.#db, () => {
        const current = this.#get('approvals', approvalId);
        if (current.status !== 'pending') throw new CrewLinkError('approval/already-decided');
        this.#put('approvals', { ...current, status: decision, decidedBy: principalOf(actor) }, actor);
        if (decision === 'deny') return { approvalId, decision, grant: null };
        const grant = this.#put('approval_grants', { ...current, id: randomUUID(), approvalId, resource: decision === 'approve_project' ? '*' : current.resource,
          scope: single ? 'approve_once' : decision, scopeLabel: decision === 'approve_project' ? current.projectScopeLabel : '仅限本次操作', status: 'active', remaining: single ? 1 : null, approvedBy: principalOf(actor) }, actor);
        return { approvalId, decision, grant };
      });
      // Keep the abort hook until the original call has actually consumed its one-shot grant.
      if (single) entry.grantId = result.grant.id;
      entry.keepDirectory = decision === 'approve_directory';
      this.#settle(entry, single ? 'approve_once' : decision);
      this.#record(request, decision);
      return result;
    });
  }
  listActiveGrants({ projectId, requesterPrincipalId } = {}) {
    return this.#db.prepare('SELECT data FROM approval_grants ORDER BY rowid').all().map(x => JSON.parse(x.data))
      .concat([...this.#directories.values()].map(row=>({...row.grant})))
      .filter(x => x.status === 'active' && (!projectId || projectId === x.projectId) && (!requesterPrincipalId || requesterPrincipalId === x.requesterPrincipalId));
  }
  revokeGrant(grantId, actor) {
    requireOwner(actor);
    const session = this.#directories.get(id(grantId));
    if (session) {
      this.#directories.delete(grantId);
      this.#record(session.grant,'revoked');
      return Promise.resolve({...session.grant,status:'revoked'});
    }
    const grant = this.#get('approval_grants', grantId);
    if (!grant) throw new CrewLinkError('approval/grant-not-found');
    return this.serializer.run(grant.projectId, () => {
      const result = this.#put('approval_grants', { ...this.#get('approval_grants', grantId), status: 'revoked', revokedBy: principalOf(actor) }, actor);
      const entry = this.#live.get(grant.approvalId);
      if (entry) this.#settle(entry);
      this.#record(grant, 'revoked');
      return result;
    });
  }
  revokeAllGrants(actor) {
    requireOwner(actor);
    return this.serializer.runAll(async () => {
      if (this.#closing) throw new CrewLinkError('runtime/closed');
      const revokedCount = transaction(this.#db, () => {
        const { changes } = this.#db.prepare(`
          UPDATE approval_grants SET data=json_set(data, '$.status','revoked', '$.revokedBy',?)
          WHERE json_extract(data,'$.status')='active' AND json_extract(data,'$.scope')='approve_project'
        `).run(principalOf(actor));
        const count = changes + this.#directories.size;
        this.#db.prepare('INSERT INTO pending_revocations VALUES(?,?,?)').run(randomUUID(), Date.now(), count);
        return count;
      });
      this.#directories.clear();
      await this.flushRevocationAudit();
      return { revokedCount };
    });
  }
  // The operations ledger is a separate database. Keep the receipt until it acknowledges the write.
  async flushRevocationAudit() {
    if (!this.#audit) return;
    try {
      const pending = this.#db.prepare('SELECT id AS revokeId, revokedAt, revokedCount FROM pending_revocations ORDER BY rowid').all();
      for (const receipt of pending) {
        await this.#audit.record({ kind: 'approval', action: 'revoke_all_grants', status: 'revoked', risk: 'medium', ...receipt });
        this.#db.prepare('DELETE FROM pending_revocations WHERE id=?').run(receipt.revokeId);
      }
    } catch {
      try { console.warn('CrewLink: bulk revocation audit pending retry'); }
      catch { /* The committed receipt remains available even if logging is unavailable. */ }
    }
  }
  // Called synchronously INSIDE the shared project queue; consuming a once grant is atomic with the check.
  consume(input, actor, context) {
    assertExplicitCaller(actor);
    if (this.#closing) throw new CrewLinkError('runtime/closed');
    if (Object.hasOwn(SINGLE_OPERATIONS,input.operation) && !input.onceOnly) throw new CrewLinkError('approval/once-only');
    const binding = callBinding(input);
    context?.signal?.throwIfAborted();
    const employeeId = actingEmployeeId(actor, input.employeeId) ?? null;
    if (this.#store && employeeId && ['sensitive_read', 'file_delivery'].includes(input.operation)) {
      const policy = this.#store.effectiveEmployeePolicy(employeeId, input.projectId);
      const requester = actor.kind.startsWith('peer-') && input.operation === 'file_delivery'
        ? this.#store.capabilities(input.projectId, actor) : undefined;
      const decision = fileDecision(policy, input.operation, actor, requester);
      if (decision === 'allow' && !input.onceOnly) return { automatic: true };
    }
    const grant = this.listActiveGrants({ projectId: input.projectId, requesterPrincipalId: principalOf(actor) }).find(candidate => {
      if (candidate.operation !== input.operation || Boolean(candidate.onceOnly) !== (input.onceOnly === true)) return false;
      if (candidate.scope === 'approve_project') return candidate.resource === '*' || candidate.resource === input.resource;
      return candidate.scope === 'approve_once' && candidate.resource === input.resource && (candidate.employeeId ?? null) === employeeId
        && sameCall(candidate, binding) && this.#live.get(candidate.approvalId)?.grantId === candidate.id;
    });
    if (!grant) { const approval = this.requestApproval(input, actor, context); const error = new CrewLinkError('approval/required'); error.approval = approval; throw error; }
    if (grant.scope === 'approve_once') {
      this.#put('approval_grants', { ...grant, status: 'consumed', remaining: 0 }, actor);
      const entry = this.#live.get(grant.approvalId);
      if (entry.keepDirectory) {
        const {path,access} = entry.directory;
        const session = {...grant,scope:'approve_directory',remaining:null,
          resource:path,scopeLabel:grant.employeeName+' · 本会话'+access};
        this.#directories.set(session.id,{...entry.directory,grant:session});
      }
      this.#settle(entry);
    }
    return grant;
  }
  shutdown() {
    this.#closing = true;
    this.#directories.clear();
    for (const entry of this.#live.values()) this.#expire(entry, new CrewLinkError('runtime/closed'));
  }
  close() { this.shutdown(); this.#db.close(); }
}
