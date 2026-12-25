import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteRunLedger } from '../packages/core/contracts/run-ledger.mjs';
import { Delegations } from '../packages/runtime/delegation.mjs';
import { WorkspaceStore } from '../packages/runtime/workspace-store.mjs';

const owner = {kind:'local-owner', callerId:'owner'};
const local = id => 'local:' + id;

async function fixture(t, {shared = false} = {}) {
  const root = mkdtempSync(join(process.env.CREWLINK_DATA_DIR ?? tmpdir(), 'u206-'));
  const store = new WorkspaceStore(':memory:', {defaultProjectsRoot:root});
  const ledger = new SqliteRunLedger();
  t.after(() => { ledger.close(); store.close(); rmSync(root, {recursive:true, force:true}); });
  store.initialize(owner);
  const [sender, target, other, outside] = ['Alex','Ethan','梁慧','群外员工']
    .map(name => store.createEmployee({name}, owner).id);
  const {id:roomId} = store.createProject({name:'交接', memberIds:[sender,target,other]}, owner);
  store.createProject({name:'其他项目', memberIds:[outside]}, owner);
  await store.setMember(roomId, local(sender), 'coordinator', owner);
  if (shared) {
    store.configureNodeIdentity({nodeId:'a'.repeat(64)}, owner);
    const {inviteCode} = store.createInvite({kind:'project_group', projectId:roomId}, owner);
    await store.joinByCode({inviteCode, broughtEmployeeIds:[outside]}, owner);
  }
  const publicAudience = store.listProjectMembers(roomId).map(m => m.principalId);
  const peer = publicAudience.find(id => id.startsWith('peer:'));
  const origin = store.appendMessage({roomId, text:'请分工核对', audience:publicAudience}, owner).messageId;
  const ctx = {actor:owner, employeeId:sender, roomId, projectId:roomId, chainRootId:'chain',
    runId:'run', origin, publicAudience, allowedAudience:[...publicAudience]};
  const service = new Delegations({store, ledger, authorize() {}});
  const tool = service.tools(ctx).find(tool => tool.name === 'delegate_work');
  const send = async employeeId => (await tool.execute('call', {employeeId, task:'核对账单'})).details;
  return {store, ledger, service, ctx, send, sender, target, other, outside, peer};
}

test('U-206 · 同群唯一全名、local: 和完整 UUID 共用一张委派，入账和后续去重均用真实 ID', async t => {
  const {store, ledger, service, ctx, send, target, other, outside} = await fixture(t);
  store.updateEmployee(outside, {name:'Ethan'}, owner);
  const receipt = await send('Ethan');
  assert.equal(receipt.employeeId, target);
  assert.equal(receipt.employeeName, 'Ethan');
  assert.equal(receipt.status, 'queued');
  assert.deepEqual(await send(local(target)), receipt);
  assert.deepEqual(await send(target), receipt);
  assert.equal(ctx.requests.length, 1);
  service.stage(ctx, {messageId:'handoff'});
  const row = ledger.getDelegation(receipt.delegationId);
  assert.equal(row.args.employeeId, target);
  assert.equal(row.next.employeeId, target);
  ctx.requests = [];
  assert.equal((await send(local(target))).delegationId, receipt.delegationId);
  assert.equal(ctx.requests.length, 0);
  assert.equal((await send('梁慧')).employeeId, other);
});

test('U-206 · 拒绝重名，显式 UUID 和 local: 可指定各自的接手人，撤权后不把重名自动转投另一人', async t => {
  const {store, ctx, send, target, other} = await fixture(t);
  store.updateEmployee(other, {name:'Ethan'}, owner);
  await assert.rejects(send('Ethan'), error => {
    assert.match(error.message, /重名|同名|多位/);
    for (const value of [target, other, 'employeeId']) assert.ok(error.message.includes(value));
    return true;
  });
  assert.equal((await send(target)).employeeId, target);
  assert.equal((await send(local(other))).employeeId, other);
  store.updateEmployee(other, {status:'disabled'}, owner);
  for (const input of ['Ethan', local(other), other]) {
    await assert.rejects(send(input), error => {
      assert.ok(error.message.includes(target));
      assert.ok(!error.message.includes(other));
      return true;
    });
  }
  assert.equal(ctx.requests.length, 2);
});

test('U-206 · 截断、编号、错误前缀、外部及跨群目标均拒绝，只返回当前可选人员供纠错', async t => {
  const {ctx, send, sender, target, other, outside, peer} = await fixture(t, {shared:true});
  for (const input of [target.slice(0,8), '2', 'Eth', '不存在', 'local:Ethan', local(local(target)),
    peer, ctx.publicAudience.find(id => id.startsWith('human:')), outside, local(outside), '群外员工']) {
    await assert.rejects(send(input), error => {
      assert.equal(error.code, 'employee/unavailable');
      for (const value of ['employeeId', 'Ethan', target, '梁慧', other]) assert.ok(error.message.includes(value));
      for (const value of ['Alex', sender, '群外员工', outside, 'peer:', 'human:']) assert.ok(!error.message.includes(value));
      return true;
    }, input);
  }
  assert.equal(ctx.requests?.length ?? 0, 0);
  assert.equal((await send(target)).employeeId, target);
});

test('U-206 · 外部员工与本群员工重名时不得按姓名改派，本地员工仍可指定完整 ID', async t => {
  const {store, send, target, other, outside} = await fixture(t, {shared:true});
  store.updateEmployee(target, {name:'群外员工'}, owner);
  await assert.rejects(send('群外员工'), error => {
    assert.match(error.message, /重名|同名|多位/);
    assert.ok(error.message.includes(target) && !error.message.includes(outside));
    return true;
  });
  assert.equal((await send(local(target))).employeeId, target);
  assert.equal((await send('梁慧')).employeeId, other);
});

test('U-206 · 身份前缀、序号、截断 UUID 和群外 UUID 即使恰好与成员姓名相同也不能回退匹配', async t => {
  const {store, ctx, send, target, other, outside} = await fixture(t);
  for (const name of ['local:Ethan', 'peer:someone:Ethan', '2', target.slice(0,8), outside]) {
    store.updateEmployee(other, {name}, owner);
    await assert.rejects(send(name), {code:'employee/unavailable'});
  }
  assert.equal(ctx.requests?.length ?? 0, 0);
});

test('U-206 · 受众内无接手人时明确告知，不泄露其他成员或暗示盲试', async t => {
  const {ctx, send, sender, target, other} = await fixture(t);
  ctx.publicAudience = [local(sender)];
  await assert.rejects(send('Ethan'), error => {
    assert.match(error.message, /没有可派|暂无可派|无可派/);
    for (const value of ['Ethan', '梁慧', target, other]) assert.ok(!error.message.includes(value));
    return true;
  });
  assert.equal(ctx.requests?.length ?? 0, 0);
});

for (const restriction of ['公开受众', '文件受众', '原消息受众', '文件撤权', '被移出群', '已停用']) {
  test('U-206 · 工具创建后再次检查' + restriction + '，拒绝所有别名并隐藏无权接手人', async t => {
    const {ctx, store, send, target, other} = await fixture(t, {shared:restriction === '文件撤权'});
    const limited = ctx.publicAudience.filter(id => id !== local(other));
    if (restriction === '公开受众') ctx.publicAudience = limited;
    if (restriction === '文件受众') { ctx.usesProjectFiles = true; ctx.allowedAudience = limited; }
    if (restriction === '原消息受众')
      ctx.origin = store.appendMessage({roomId:ctx.roomId, text:'单独核对', audience:limited}, owner).messageId;
    if (restriction === '文件撤权') {
      ctx.usesProjectFiles = true;
      store.updateEmployee(other, {tools:['read_skill']}, owner);
      assert.equal(store.capabilities(ctx.roomId, local(other)).fileGrant, 'chat_only');
    }
    if (restriction === '被移出群') await store.setMember(ctx.roomId, local(other), null, owner);
    if (restriction === '已停用') store.updateEmployee(other, {status:'disabled'}, owner);
    for (const input of [other, local(other), '梁慧']) {
      await assert.rejects(send(input), error => {
        assert.ok(error.message.includes(target));
        assert.ok(!error.message.includes(other) && !error.message.includes('梁慧'));
        return true;
      });
    }
    assert.equal(ctx.requests?.length ?? 0, 0);
  });
}

test('U-206 · 别名不能反向派给自己、上游或正在等待答复的原接手人', async t => {
  const {ctx, send, ledger, target, other, sender} = await fixture(t);
  ctx.ancestors = [other];
  ctx.inbox = {questionId:'question'};
  ledger.saveDelegations([{id:'question', source:ctx, status:'waiting', args:{employeeId:target}}]);
  for (const input of [sender, local(sender), 'Alex', other, local(other), '梁慧'])
    await assert.rejects(send(input), /原委派|回问|派出人|自己/);
  for (const input of [target, local(target), 'Ethan'])
    await assert.rejects(send(input), /answer_work/);
  assert.equal(ctx.requests?.length ?? 0, 0);
});
