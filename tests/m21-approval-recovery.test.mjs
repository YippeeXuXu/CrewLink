import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopService, DESKTOP_ACTOR as owner } from '../electron/desktop-service.mjs';
import { createCrewLinkRuntime, sha256 } from '../packages/runtime/index.mjs';
import { principalOf } from '../packages/runtime/shared.mjs';

function setup(t) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-approval-')));
  const runtime = createCrewLinkRuntime({ dataDir });
  runtime.initialize(owner);
  const project = runtime.workspaceStore.createProject({ includeSteward:true, id: 'p', name: '审批测试', sandboxLimit: 'read_only' }, owner);
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { runtime, dataDir, project };
}
const operation = { projectId: 'p', employeeId: 'steward', operation: 'file_delivery', resource: 'result.txt' };
async function pending(promise) {
  let card;
  await assert.rejects(promise, error => {
    assert.equal(error.code, 'approval/required');
    card = error.approval;
    return true;
  });
  return card;
}

test('desktop reload restores two independent calls and a direct request, cancellation removes only its own card', async t => {
  const { runtime, dataDir, project } = setup(t);
  const { fileGateway, approvalGateway } = runtime;
  const abort = new AbortController(), callbacks = [];
  const write = (runId, text, signal) => fileGateway.writeProjectFile({
    projectId: 'p', actor: owner, employeeId: 'steward', runId, callId: 'call:1', signal,
    requireApproval: true, relPath: 'result.txt', text, onDispatched: () => callbacks.push(runId),
  });
  const first = await pending(write('first', '已取消', abort.signal));
  const second = await pending(write('second', '可交付'));
  const cancelled = assert.rejects(approvalGateway.waitForDecision(first.id, abort.signal), { code: 'run/cancelled' });
  const waiting = approvalGateway.waitForDecision(second.id);
  const direct = approvalGateway.requestApproval({ ...operation, operation: 'external_tool', resource: 'browser' }, owner);
  // Even a newly attached service without any cached activity events can recover live approvals.
  const service = createDesktopService({ runtime, dataDir });
  t.after(() => service.close());
  const snapshot = () => service.handlers['runtime:bootstrap']().pendingApprovals;
  const decide = (approvalId, decision) => service.handlers['approval:decide']({ approvalId, decision });
  assert.deepEqual(snapshot().map(card => [card.roomId, card.id, card.runId, card.callId]), [
    ['p', first.id, 'first', 'call:1'], ['p', second.id, 'second', 'call:1'], ['p', direct.id, undefined, undefined],
  ]);
  assert.equal(JSON.stringify(approvalGateway.listApprovals()).includes('可交付'), false);
  abort.abort();
  await cancelled;
  await assert.rejects(decide(first.id, 'approve_project'), { code: 'approval/already-decided' });
  assert.deepEqual(snapshot().map(card => card.id), [second.id, direct.id]);
  assert.deepEqual(callbacks, []);
  await decide(second.id, 'approve_once');
  assert.equal(await waiting, 'approve_once');
  await write('second', '可交付');
  assert.deepEqual(callbacks, ['second']);
  assert.equal(readFileSync(join(project.localDir, 'result.txt'), 'utf8'), '可交付');
  await decide(direct.id, 'deny');
  assert.deepEqual(snapshot(), []);
  assert.deepEqual(approvalGateway.listActiveGrants(), []);
});

test('restart expires legacy and run-bound pending cards and unused grants, retaining only explicit project grants', async t => {
  const { runtime, dataDir } = setup(t);
  const { approvalGateway, runLedger } = runtime;
  runtime.workspaceStore.createEmployee({ id: 'other', name: '另一名员工' }, owner);
  await runtime.workspaceStore.setMember('p', 'local:other', 'executor', owner);
  const run = runLedger.recordAccepted({ roomId: 'p', triggerMessageId: 'interrupted', employeePrincipalId: 'local:steward' });
  runLedger.markRunning(run.runId);
  const projectCard = approvalGateway.requestApproval({ ...operation, operation: 'sensitive_read' }, owner);
  const { grant } = await approvalGateway.decideApproval(projectCard.id, owner, 'approve_project');
  await runtime.close();
  // Model a process killed with no close handlers, including rows from the old unbound format.
  const db = new DatabaseSync(join(dataDir, 'approvals.sqlite'));
  try {
    for (const [id, binding] of [['legacy', {}], ['bound', { runId: run.runId, callId: 'write' }]]) {
      const common = { ...operation, ...binding, requesterPrincipalId: principalOf(owner) };
      db.prepare('INSERT INTO approvals VALUES (?,?)').run(id, JSON.stringify({ ...common, id, status: 'pending' }));
      db.prepare('INSERT INTO approval_grants VALUES (?,?)').run(id, JSON.stringify({ ...common, id, approvalId: id, scope: 'approve_once', remaining: 1, status: 'active' }));
    }
  } finally { db.close(); }
  const reopened = createCrewLinkRuntime({ dataDir });
  const service = createDesktopService({ runtime: reopened, dataDir });
  try {
    assert.equal(reopened.recoveredRuns.find(row => row.runId === run.runId).status, 'interrupted');
    const snapshot = service.handlers['runtime:bootstrap']();
    assert.deepEqual(snapshot.pendingApprovals, []);
    assert.deepEqual(snapshot.activeGrants.map(row => row.id), [grant.id]);
    for (const approvalId of ['legacy', 'bound']) {
      await assert.rejects(service.handlers['approval:decide']({ approvalId, decision: 'approve_project' }), { code: 'approval/already-decided' });
      assert.equal(reopened.approvalGateway.listApprovals().find(row => row.id === approvalId).status, 'expired');
    }
    assert.throws(() => reopened.approvalGateway.consume(operation, owner), { code: 'approval/required' });
    assert.equal(reopened.approvalGateway.consume({ ...operation, employeeId: 'other', operation: 'sensitive_read' }, owner).automatic, true);
  } finally { service.close(); await reopened.close(); }
});

test('shutdown rejects a queued approval, clears waiters and expires an unused grant before the project queue drains', async t => {
  const { runtime } = setup(t);
  const gateway = runtime.approvalGateway;
  const approved = gateway.requestApproval(operation, owner);
  await gateway.decideApproval(approved.id, owner, 'approve_once');
  const card = gateway.requestApproval({ ...operation, runId: 'r', callId: 'c' }, owner);
  const waiter = assert.rejects(gateway.waitForDecision(card.id), { code: 'runtime/closed' });
  const decision = assert.rejects(gateway.decideApproval(card.id, owner, 'approve_project'), { code: 'approval/already-decided' });
  const closing = runtime.close();
  assert.deepEqual(gateway.listPendingApprovals(), []);
  assert.deepEqual(gateway.listActiveGrants(), []);
  await Promise.all([waiter, decision, closing]);
});

test('revocation while a request is pending or approved prevents file dispatch, including delivery retries', async t => {
  const { runtime, project } = setup(t);
  const { fileGateway, approvalGateway, workspaceStore } = runtime;
  const actor = { kind: 'peer-human', callerId: 'peer', nodeId: 'a'.repeat(64) };
  await workspaceStore.setMember('p', principalOf(actor), 'member', owner);
  const access = accessLevel => workspaceStore.setProjectGrant('p', principalOf(actor), { accessLevel }, owner);
  await access('coordinate');
  const data = '交付内容', dispatched = [];
  const deliver = callId => fileGateway.createDeliverable({ projectId: 'p', actor, employeeId: 'steward', runId: 'r', callId, requireApproval: true,
    relPath: 'result.txt', uploadId: 'delivery', data, sha256: sha256(data), onDispatched: () => dispatched.push(callId) });
  const first = await pending(deliver('first'));
  await access('read_only');
  await assert.rejects(approvalGateway.decideApproval(first.id, owner, 'approve_project'), { code: 'approval/already-decided' });
  assert.deepEqual(approvalGateway.listActiveGrants(), []);
  await access('coordinate');
  const second = await pending(deliver('second'));
  const { grant } = await approvalGateway.decideApproval(second.id, owner, 'approve_once');
  const revoke = approvalGateway.revokeGrant(grant.id, owner);
  const retry = await pending(deliver('second'));
  await revoke;
  assert.notEqual(retry.id, second.id);
  assert.deepEqual(dispatched, []);
  assert.equal(existsSync(join(project.localDir, 'deliverables', 'result.txt')), false);
  await approvalGateway.decideApproval(retry.id, owner, 'approve_once');
  await deliver('second');
  const duplicate = await pending(deliver('third'));
  await approvalGateway.decideApproval(duplicate.id, owner, 'approve_once');
  assert.equal((await deliver('third')).deduplicated, true);
  assert.deepEqual(dispatched, ['second', 'third']);
  assert.deepEqual(approvalGateway.listActiveGrants(), []);
});
