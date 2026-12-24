import test from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalGateway } from '../packages/runtime/approval-gateway.mjs';

const owner = { kind:'local-owner', callerId:'owner' };
const request = employeeId => ({ projectId:'project', employeeId, operation:'sensitive_read', resource:'source.txt' });
test('once grant is consumed by its source employee even when another employee is queued first', async t => {
  const gateway = new ApprovalGateway(); t.after(() => gateway.close());
  const approval = gateway.requestApproval(request('A'), owner);
  const waiting = gateway.waitForDecision(approval.id);
  const approved = gateway.decideApproval(approval.id, owner, 'approve_once');
  const competitor = gateway.serializer.run('project', () => {
    assert.throws(() => gateway.consume(request('B'), owner), {code:'approval/required'});
  });
  await approved; await competitor; assert.equal(await waiting, 'approve_once');
  const grant = await gateway.serializer.run('project', () => gateway.consume(request('A'), owner));
  assert.equal(grant.employeeId, 'A');
  assert.throws(() => gateway.consume(request('A'), owner), {code:'approval/required'});
});
test('project-wide approval retains explicit cross-employee scope', async t => {
  const gateway = new ApprovalGateway(); t.after(() => gateway.close());
  const approval = gateway.requestApproval(request('A'), owner);
  assert.equal(approval.projectScopeLabel,'本项目所有员工');
  const {grant}=await gateway.decideApproval(approval.id, owner, 'approve_project');
  assert.equal(grant.scopeLabel,'本项目所有员工');
  assert.equal(gateway.consume(request('B'), owner).scope, 'approve_project');
});

test('a one-shot grant cannot cross a run, call, target or direct-operation boundary', async t => {
  const gateway = new ApprovalGateway(); t.after(() => gateway.close());
  const source = { ...request('A'), runId: 'run:1', callId: 'provider:call|' + 'x'.repeat(400) };
  const card = gateway.requestApproval(source, owner);
  assert.equal(gateway.requestApproval(source, owner).id, card.id);
  const { grant } = await gateway.decideApproval(card.id, owner, 'approve_once');
  for (const other of [request('A'), { ...source, runId: 'run:2' }, { ...source, callId: 'call:2' }, { ...source, resource: 'other.txt' }, { ...source, employeeId: 'B' }]) {
    assert.throws(() => gateway.consume(other, owner), { code: 'approval/required' });
  }
  assert.throws(() => gateway.consume({ ...source, runId: undefined }, owner), TypeError);
  assert.equal(gateway.consume(source, owner).id, grant.id);
  assert.throws(() => gateway.consume(source, owner), { code: 'approval/required' });
  const direct = gateway.requestApproval(request('A'), owner);
  await gateway.decideApproval(direct.id, owner, 'approve_once');
  assert.throws(() => gateway.consume(source, owner), { code: 'approval/required' });
  assert.equal(gateway.consume(request('A'), owner).approvalId, direct.id);
});

test('an abort defeats a queued decision without affecting another call in the same run', async t => {
  const gateway = new ApprovalGateway(); t.after(() => gateway.close());
  const a = { ...request('A'), runId: 'run', callId: 'first' }, b = { ...a, callId: 'second' };
  const first = gateway.requestApproval(a, owner), second = gateway.requestApproval(b, owner);
  const aborter = new AbortController();
  const cancelled = assert.rejects(gateway.waitForDecision(first.id, aborter.signal), { code: 'run/cancelled' });
  const waiting = gateway.waitForDecision(second.id);
  const decision = gateway.decideApproval(first.id, owner, 'approve_project');
  aborter.abort();
  await assert.rejects(decision, { code: 'approval/already-decided' });
  await cancelled;
  assert.deepEqual(gateway.listPendingApprovals().map(x => x.id), [second.id]);
  await gateway.decideApproval(second.id, owner, 'approve_once');
  assert.equal(await waiting, 'approve_once');
  gateway.finishCall(b.runId, b.callId);
  assert.deepEqual(gateway.listActiveGrants(), []);
  assert.throws(() => gateway.consume(b, owner), { code: 'approval/required' });
});
