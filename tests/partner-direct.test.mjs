import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createNodeIdentity } from '../packages/core/contracts/actor.mjs';
import { computeRunId } from '../packages/core/contracts/run-ledger.mjs';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';
import { partnerRoutes, PARTNER_SCHEMAS } from '../electron/partner-routes.mjs';

const actor = { kind:'local-owner', callerId:'owner' };
const owner = 'local-owner:owner';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await wait(20); }
  throw new Error('Timed out waiting for condition');
}
function streamed(seen, gate = {}) {
  return (model, context) => {
    const system = context.messages.find(row => row.role === 'system')?.content ?? '';
    const name = /你是「([^」]+)」/.exec(system)?.[1] ?? '员工';
    const content = context.messages.filter(row => row.role === 'user').at(-1)?.content;
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part.text ?? '').join('') : '';
    seen.push({ name, text, tools: (context.tools ?? []).map(row => row.name), system });
    const stream = new AssistantMessageEventStream();
    const message = { role:'assistant', content:[{ type:'text', text:`${name}已完成` }], api:model.api, provider:model.provider, model:model.id,
      usage:{ input:5, output:3, cacheRead:0, cacheWrite:0, totalTokens:8, cost:{ input:0, output:0, cacheRead:0, cacheWrite:0, total:0 } },
      stopReason:'stop', timestamp:Date.now() };
    queueMicrotask(async () => {
      if (gate.wait) await gate.wait;
      stream.push({ type:'done', reason:'stop', message });
    });
    return stream;
  };
}
function fixture(t, runtimeOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'crewlink-partners-'));
  let clock = Date.now();
  const sides = [];
  t.after(async () => {
    for (const side of sides) {
      if (side.routes) await side.routes.close();
      if (side.runtime) await side.runtime.close();
    }
    rmSync(dir, { recursive:true, force:true });
  });
  function openSide(side) {
    const runtime = createCrewLinkRuntime({
      dataDir:side.dataDir, secretService:{ get: () => 'test-secret-not-for-renderer' }, ...runtimeOptions });
    runtime.initialize(actor);
    const store = runtime.workspaceStore;
    store.setDefaultProjectsRoot(join(side.dataDir, 'projects'), actor);
    if (!side.projectId) {
      side.projectId = store.createProject({ includeSteward:true, name:side.label }, actor).id;
      store.updateUserProfile({ displayName:side.label }, actor);
    }
    side.runtime = runtime;
    side.store = store;
    side.routes = partnerRoutes({ dataDir:side.dataDir, runtime, actor, identity:side.identity, loopback:true, now:() => clock,
      replaceIdentity:next => { side.identity = next; }, onMessage:m => side.events.push(m),
      redactText:text => text.replaceAll('test-only-secret', '[隐藏]') });
  }
  function profile(label) {
    const dataDir = join(dir, label), runtime = createCrewLinkRuntime({
      dataDir, secretService:{ get:() => 'test-secret-not-for-renderer' }, ...runtimeOptions });
    runtime.initialize(actor);
    const store = runtime.workspaceStore;
    store.setDefaultProjectsRoot(join(dataDir,'projects'), actor);
    const projectId = store.createProject({ includeSteward:true, name:label }, actor).id;
    store.updateUserProfile({ displayName:label }, actor);
    const key = generateKeyPairSync('ed25519').privateKey;
    writeFileSync(join(dataDir,'node-identity.pem'), key.export({ format:'pem', type:'pkcs8' }), { mode:0o600 });
    const side = { dataDir, runtime, store, projectId, events:[],
      identity:createNodeIdentity(createPublicKey(key).export({ format:'pem', type:'spki' })),
      open() {
        this.routes = partnerRoutes({ dataDir, runtime, actor, identity:this.identity, loopback:true, now:() => clock,
          replaceIdentity:next => { this.identity = next; }, onMessage:m => this.events.push(m),
          redactText:text => text.replaceAll('test-only-secret', '[隐藏]') });
      },
      async restart() {
        await this.routes.close();
        await this.runtime.close();
        openSide(this);
      },
      call(method, input = {}) {
        const channel = 'partner:' + method;
        return this.routes.handlers[channel](validateSchema(input, PARTNER_SCHEMAS[channel]));
      },
      invite(patch = {}) { return this.call('invite', { projectId, employeeIds:['steward'], allowEmployees:true, expiresAt:clock + 60000, maxUses:1, access:'participate', ...patch }); },
      join(code, patch = {}) { return this.call('join', { projectId, employeeIds:['steward'], allowEmployees:true, code, ...patch }); },
      send(text, patch = {}) {
        return store.appendMessage({ roomId:projectId, text, visibilityScope:'room_public',
          audience:store.getProject(projectId).members.map(m => m.principalId), authorPrincipalId:owner, ...patch }, actor);
      }
    };
    side.open();
    sides.push(side);
    return side;
  }
  return { a:profile('甲方'), b:profile('乙方'), profile, advance:ms => { clock += ms; } };
}

test('iroh QUIC on 127.0.0.1 binds desktop identities, synchronizes scoped text and recovers after restart', { timeout:40000 }, async t => {
  const { a, b, advance } = fixture(t);
  assert.equal((await a.call('state')).running, false);
  a.send('加入前的对话');
  const invite = await a.invite();
  const { id } = await b.join(invite.code);
  const info = await a.call('state');
  assert.equal(info.invites[0].uses, 1);
  assert.equal(info.links[0].nodeId, b.identity.nodeId);
  assert.equal(info.links[0].path, 'direct');
  assert.equal((await b.call('state')).links[0].nodeId, a.identity.nodeId);
  const secret = JSON.parse(Buffer.from(invite.code.split('/').at(-1),'base64url')).token;
  for (const side of [a,b]) {
    assert.equal(JSON.stringify(await side.call('state')).includes(secret),false);
    for (const file of readdirSync(side.dataDir).filter(file => file.startsWith('partner-links'))) {
      assert.equal(readFileSync(join(side.dataDir,file)).includes(secret), false);
    }
  }
  const partner = 'human:' + b.identity.nodeId;
  assert.equal(a.store.capabilities(a.projectId,partner).fileGrant, 'read_and_deliver');
  assert.equal(a.store.capabilities(a.projectId,partner).canInvokeEmployees, true);
  a.send('甲方发言 test-only-secret',{ thinking:'私密思考', process:[{ value:'处理过程' }] });
  a.send('不面向伙伴',{ audience:[owner] });
  a.send('仅本人',{ visibilityScope:'owner_only' });
  a.send('受限文件',{ visibilityScope:'file_read_required', fileIds:[a.projectId] });
  a.send('附件',{ attachments:[{id:'file',name:'报价'}] });
  b.send('乙方发言');
  b.send('员工反馈',{ authorPrincipalId:'local:steward', role:'assistant' });
  await b.call('sync',{ id });
  await b.call('sync',{ id });
  assert.deepEqual(a.events.map(m => m.text), ['乙方发言','员工反馈']);
  assert.deepEqual(b.events.map(m => m.text), ['甲方发言 [隐藏]', '受限文件', '附件']);
  assert.equal(a.events[1].authorPrincipalId,'peer:' + b.identity.nodeId + ':steward');
  assert.equal(b.events[0].thinking,'');
  assert.deepEqual(b.events[0].process,[]);
  await b.routes.close();
  advance(70000);
  a.send('已联结的伙伴可以补收');
  b.open();
  await b.call('resume');
  await b.call('sync',{ id });
  assert.equal(b.events.at(-1).text,'已联结的伙伴可以补收');
  assert.equal((await a.call('state')).invites[0].uses,1);
  const beforeRemoval = b.events.length;
  await a.call('remove',{ id:info.links[0].id });
  assert.equal(a.store.capabilities(a.projectId,partner).canChat,false);
  a.send('移除后的对话');
  await assert.rejects(b.call('sync',{ id }));
  assert.equal(b.events.length,beforeRemoval);
  await a.call('revoke',{ id:invite.id });
  assert.equal((await a.call('state')).invites.length,0);
});

function fileReplyStream(steps, seen = []) {
  return (model, context) => {
    seen.push(context.messages.at(-1));
    const step = steps.shift();
    const stream = new AssistantMessageEventStream();
    const content = step.name ? [{ type:'toolCall', id:'call-' + steps.length, name:step.name, arguments:step.args }]
      : [{ type:'thinking', thinking:'内部核对思路' }, { type:'text', text:step.text }];
    const message = { role:'assistant', content, api:model.api, provider:model.provider, model:model.id,
      usage:{ input:5, output:3, cacheRead:0, cacheWrite:0, totalTokens:8, cost:{ input:0, output:0, cacheRead:0, cacheWrite:0, total:0 } },
      stopReason:step.name ? 'toolUse' : 'stop', timestamp:Date.now() };
    queueMicrotask(async () => {
      if (step.wait) await step.wait;
      stream.push({ type:'done', reason:message.stopReason, message });
    });
    return stream;
  };
}

test('U-213 · 双方依次点名各自管家，接收方只看到已授权的公开正文', {timeout:40000}, async t => {
  const {a,b} = fixture(t,{streamFn:fileReplyStream(['甲','乙'].map(label => ({
    text:label+'已确认 <analysis>内部方案</analysis><tool_result>工具内容</tool_result>\n/Users/private/example.txt\ntoken=secretValue test-only-secret',
  })))});
  a.send('未共享的旧话题');
  const {id} = await b.join((await a.invite()).code);
  for (const [sender,receiver,expected] of [[a,b,'甲已确认'],[b,a,'乙已确认']]) {
    const run = sender.runtime.engine.startRun({projectId:sender.projectId,employeeId:'steward',text:'@默认管家 请确认'},actor);
    await run.completion;
    assert.equal(sender.runtime.runLedger.getRun(run.runId).status,'committed');
    await b.call('sync',{id});
    await b.call('sync',{id});
    const replies = receiver.events.filter(m=>m.role==='assistant');
    assert.equal(replies.length,1);
    assert.equal(replies[0].authorPrincipalId,'peer:'+sender.identity.nodeId+':steward');
    assert.ok(replies[0].text.startsWith(expected));
    assert.doesNotMatch(JSON.stringify(receiver.events),/未共享|内部核对思路|内部方案|工具内容|private|secretValue|test-only-secret/);
    assert.deepEqual(replies[0].process,[]);
    assert.deepEqual(replies[0].attachments,[]);
  }
});

test('project file replies and verified edits are public, private receipts stay local', { timeout:40000 }, async t => {
  const relPath = '报价.txt', hold = Promise.withResolvers();
  const { a, b } = fixture(t, { streamFn:fileReplyStream([
    { name:'read_project_file', args:{ relPath } },
    { name:'edit_project_file', args:{ relPath, oldText:'原件内容', newText:'修订内容' } },
    { text:'核对完成 test-only-secret' },
    { name:'read_project_file', args:{ relPath } },
    { text:'降档前生成的结果', wait:hold.promise },
  ]) });
  const file = join(a.store.getProject(a.projectId).localDir, relPath);
  writeFileSync(file, '原件内容');
  const invite = await a.invite({ access:'coordinate', employeeIds:['steward'] });
  const { id } = await b.join(invite.code);
  const partner = 'human:' + b.identity.nodeId;
  const replies = () => b.events.filter(row => row.authorPrincipalId === 'peer:' + a.identity.nodeId + ':steward');
  async function report(runId) {
    await until(() => a.runtime.runLedger.getRun(runId)?.status === 'committed');
    const reply = a.store.listMessages(a.projectId).find(row => row.runId === runId);
    assert.equal(reply.visibilityScope, 'room_public');
    assert.deepEqual(reply.fileIds, []);
    assert.ok(reply.audience.includes(partner));
    return reply;
  }
  const first = await b.call('assign', { id, text:'请读取并修订报价', employeeIds:['steward'] });
  const reply = await report(first.assigned.runIds[0]);
  assert.deepEqual(a.runtime.approvalGateway.listPendingApprovals(),[]);
  assert.equal(readFileSync(file, 'utf8'), '修订内容');
  assert.deepEqual(reply.toolCalls.map(call => call.name), ['read_project_file','edit_project_file']);
  assert.match(reply.thinking, /内部核对思路/);
  const scoped = { authorPrincipalId:'local:steward', role:'assistant', visibilityScope:'file_read_required', fileIds:[a.projectId] };
  a.send('未列入受众', { ...scoped, audience:[owner] });
  a.send('其他项目内容', { ...scoped, fileIds:[a.projectId, 'other-project'] });
  const source = a.send('带附件的原文', { ...scoped, attachments:[{id:'file',name:relPath}] });
  a.send('仅同步这段文字', { ...scoped, replyTo:{ messageId:source.messageId }, process:[{ value:'内部步骤' }] });
  await b.call('sync', { id });
  assert.deepEqual(replies().map(row => row.text), ['核对完成 [隐藏]', '仅同步这段文字']);
  assert.deepEqual(replies()[0].attachments,[]); // An unmentioned edit is not a group delivery.
  for (const row of replies()) {
    assert.deepEqual(row.fileIds, []);
    assert.equal(row.replyTo, null);
    assert.deepEqual(row.toolCalls, []);
    assert.deepEqual(row.process, []);
    assert.equal(row.thinking, '');
  }

  // Pause the receiver before the model finishes to prevent a background sync racing the downgrade.
  const second = await b.call('assign', { id, text:'再次读取报价', employeeIds:['steward'] });
  await b.call('pause');
  hold.resolve();
  const pending = await report(second.assigned.runIds[0]);
  assert.equal(pending.text, '降档前生成的结果');
  await a.call('updateAccess', { inviteId:invite.id, access:'read_only' });
  assert.equal(a.store.capabilities(a.projectId,partner).canInvokeEmployees, false);
  a.send('普通公开回复', { authorPrincipalId:'local:steward', role:'assistant' });
  await b.call('resume');
  await b.call('sync', { id });
  assert.deepEqual(replies().map(row => row.text), ['核对完成 [隐藏]', '仅同步这段文字', '降档前生成的结果', '普通公开回复']);

  // Legacy chat_only is a collaborating member. A private receipt is never public.
  await a.store.setProjectGrant(a.projectId, partner, { accessLevel:'chat_only', fileGrant:'chat_only' }, actor);
  a.send('无读取授权的文件回复', { ...scoped, visibilityScope:'owner_only' });
  a.send('普通项目消息');
  await b.call('sync', { id });
  assert.equal(b.events.at(-1).text, '普通项目消息');
  assert.equal(b.events.some(row => row.text === '无读取授权的文件回复'), false);
});

test('project file replies from a handoff and coordinator summary remain visible to observers', { timeout:40000 }, async t => {
  const relPath = '核对.txt', hold = Promise.withResolvers(), seen = [];
  const { a, b } = fixture(t, { streamFn:fileReplyStream([
    { name:'delegate_work', args:{employeeId:'checker',task:'请核对文件。'}, wait:hold.promise },
    { name:'read_project_file', args:{ relPath } },
    { text:'接力核对结果' },
    { text:'协调员汇总结果' },
  ], seen) });
  a.store.createEmployee({ id:'checker', name:'复核员' }, actor);
  await a.store.setMember(a.projectId, 'local:checker', 'executor', actor);
  await a.store.setMember(a.projectId, 'local:steward', 'coordinator', actor);
  await a.store.updateProject(a.projectId, { coordinationMode:'coordinator_summary' }, actor);
  writeFileSync(join(a.store.getProject(a.projectId).localDir, relPath), '仅供复核的原文');
  const invite = await a.invite({ access:'coordinate', employeeIds:['steward','checker'] });
  const { id } = await b.join(invite.code);
  await b.call('assign', { id, text:'安排复核并汇总', employeeIds:['steward'] });
  await b.call('pause');
  hold.resolve();
  const reports = () => a.store.listMessages(a.projectId).filter(row => ['接力核对结果','协调员汇总结果'].includes(row.text) && row.visibilityScope === 'room_public');
  await until(() => reports().length === 2);
  assert.match(JSON.stringify(seen[2]), /仅供复核的原文/);
  assert.match(JSON.stringify(seen[3]), /接力核对结果/);
  assert.deepEqual(reports().map(row => [row.authorPrincipalId, row.text]),
    [['local:checker','接力核对结果'], ['local:steward','协调员汇总结果']]);
  for (const row of reports()) {
    assert.deepEqual(row.fileIds, []);
    assert.ok(row.audience.includes('human:' + b.identity.nodeId));
  }
  await a.call('updateAccess', { inviteId:invite.id, access:'read_only' });
  a.send('普通公开进度', { authorPrincipalId:'local:checker', role:'assistant' });
  await b.call('resume');
  await b.call('sync', { id });
  const replies = b.events.filter(row => row.authorPrincipalId.startsWith('peer:'));
  assert.deepEqual(replies.map(row => row.text), ['@复核员 请核对文件。','接力核对结果','协调员汇总结果','普通公开进度']);
});

test('expiry, read-only grants, employee opt-out and rotation are enforced in both profiles', { timeout:40000 }, async t => {
  const { a,b,advance } = fixture(t);
  const elapsed = await a.invite();
  advance(90000);
  await assert.rejects(b.join(elapsed.code));
  assert.equal((await a.call('state')).invites[0].uses,0);
  const invite = await a.invite({ access:'read_only', maxUses:2 });
  const { id } = await b.join(invite.code,{ allowEmployees:false });
  const state = await a.call('state');
  assert.deepEqual(state.links[0].employees,[]);
  assert.equal(a.store.capabilities(a.projectId,'human:' + b.identity.nodeId).canChat,false);
  a.send('对方可查看');
  a.send('员工公开消息',{ authorPrincipalId:'local:steward', role:'assistant' });
  b.send('本地笔记');
  await b.call('sync',{ id });
  assert.deepEqual(a.events,[]);
  assert.deepEqual(b.events.map(m => m.text),['对方可查看','员工公开消息']);
  assert.equal((await b.call('state')).links[0].canAssign,false);
  await assert.rejects(b.call('assign',{ id, text:'只读不能安排', employeeIds:['steward'] }), { code:'partner/denied' });
  const before = a.identity.nodeId;
  await a.call('rotate',{nodeId:before});
  const rotated = await a.call('state');
  assert.notEqual(rotated.nodeId,before);
  assert.deepEqual(rotated.links,[]);
  assert.deepEqual(rotated.invites,[]);
  assert.equal(rotated.running,false);
  assert.equal(a.store.getProject(a.projectId).members.some(m => m.principalId.startsWith('human:')),false);
  await b.call('pause');
  await assert.rejects(b.call('sync',{ id }), { code:'partner/paused' });
  await a.call('resume');
});

test('leaving clears both active grants, spent slots stay spent and revocation disconnects the current partner', { timeout:40000 }, async t => {
  const { a,b } = fixture(t);
  const once = await a.invite();
  const joined = await b.join(once.code);
  await b.call('remove', { id:joined.id });
  assert.deepEqual((await a.call('state')).links,[]);
  assert.deepEqual((await b.call('state')).links,[]);
  assert.equal(a.store.capabilities(a.projectId,'human:' + b.identity.nodeId).canChat,false);
  await b.call('rotate',{nodeId:b.identity.nodeId});
  await assert.rejects(b.join(once.code));
  assert.equal((await a.call('state')).invites[0].uses,1);
  const limited = await a.invite({ maxUses:2 });
  await b.join(limited.code);
  await b.call('rotate',{nodeId:b.identity.nodeId});
  const { id } = await b.join(limited.code);
  assert.equal((await a.call('state')).invites.find(i => i.id === limited.id).uses,2);
  await a.call('revoke',{id:limited.id});
  await assert.rejects(b.call('sync',{id}));
  await assert.rejects(b.call('sync',{id}));
  assert.deepEqual((await b.call('state')).links,[]);
  assert.deepEqual((await a.call('state')).links,[]);
});

test('different invitations in the same project share human and employee messages without duplicate relays', { timeout:40000 }, async t => {
  const { a, b, profile } = fixture(t);
  const c = profile('丙方'), d = profile('丁方'), other = profile('独立联结');
  const same = await a.invite({ maxUses:3 });
  const from = await b.join(same.code);
  const careful = await c.join(same.code, {allowEmployees:false});
  const open = await d.join(same.code);
  const separate = await other.join((await a.invite()).code);
  b.send('乙方汇总');
  b.send('员工汇总',{authorPrincipalId:'local:steward',role:'assistant'});
  b.send('仅自己可见',{visibilityScope:'owner_only'});
  await b.call('sync',{id:from.id});
  for (let i=0;i<2;i++) {
    for (const [side,link] of [[c,careful],[d,open],[other,separate]]) await side.call('sync',{id:link.id});
  }
  assert.deepEqual(a.events.map(e=>e.text),['乙方汇总','员工汇总']);
  assert.deepEqual(other.events.map(m=>m.text),d.events.map(m=>m.text));
  assert.equal(d.events.length,2);
  assert.match(d.events[0].text,/乙方.*乙方汇总/);
  assert.match(d.events[1].text,/乙方.*默认管家.*员工汇总/);
  assert.deepEqual(c.events.map(m=>m.text),d.events.map(m=>m.text));
  assert.match(c.events[0].text,/乙方.*乙方汇总/);
  await a.call('revoke',{id:same.id});
  await assert.rejects(b.call('sync',{id:from.id}));
  a.send('保留另一份联结');
  await other.call('sync',{id:separate.id});
  assert.deepEqual(other.events.slice(2).map(m=>m.text),['保留另一份联结']);
});

test('a coordinate partner arranges every active host employee over real P2P and receives their replies', { timeout:40000 }, async t => {
  const seen = [], { a, b } = fixture(t, { streamFn:streamed(seen) });
  a.store.createEmployee({ id:'alpha', name:'执行乙', role:'执行人', sandbox:'danger_full_access', approval:'never' }, actor);
  await a.store.setMember(a.projectId, 'local:alpha', 'executor', actor);
  a.store.updateEmployee('steward', { sandbox:'danger_full_access', approval:'never', reviewer:'user' }, actor);
  const invite = await a.invite({ access:'coordinate', employeeIds:['steward'] });
  const joined = await b.join(invite.code, { employeeIds:['steward'], allowEmployees:true });
  const hostLink = (await a.call('state')).links[0];
  assert.equal(hostLink.access, 'coordinate');
  assert.deepEqual((await b.call('state')).links[0].assignable.map(e => e.id).sort(), ['alpha','steward']);
  for (const principal of ['human:' + b.identity.nodeId, 'peer:' + b.identity.nodeId + ':steward'])
    assert.equal(a.store.capabilities(a.projectId, principal).canInvokeEmployees, true);

  const assigned = await b.call('assign', { id:joined.id, text:'请共同核对项目', employeeIds:['steward','alpha'] });
  assert.equal(assigned.pending, false);
  assert.equal(assigned.assigned.ok, true);
  assert.equal(assigned.assigned.runIds.length, 2);
  await until(async () => assigned.assigned.runIds.every(id => ['committed','failed','cancelled'].includes(a.runtime.runLedger.getRun(id)?.status)));
  assert.ok(assigned.assigned.runIds.every(id => a.runtime.runLedger.getRun(id)?.status === 'committed'));
  await until(() => seen.length >= 2);
  assert.deepEqual(seen.map(row => row.name).sort(), ['执行乙','默认管家'].sort());
  for (const context of seen) {
    assert.equal(context.text, '请共同核对项目');
    assert.ok(!context.tools.some(name => /local|shell|^web_|^mcp_|^crewlink_/.test(name)));
  }
  for (let i = 0; i < 8 && !b.events.some(row => row.text.includes('执行乙已完成')); i++) {
    await wait(40);
    await b.call('sync', { id:joined.id });
  }
  assert.ok(b.events.some(row => row.text.includes('默认管家已完成')));
  assert.ok(b.events.some(row => row.text.includes('执行乙已完成')));
  assert.equal(a.store.listMessages(a.projectId).some(row => row.authorPrincipalId === 'local:alpha'), true);
  assert.equal(b.store.listMessages(b.projectId).some(row => row.text === '请共同核对项目'), true);
  a.store.createEmployee({ id:'gamma', name:'新增丙', role:'执行人' }, actor);
  await a.store.setMember(a.projectId, 'local:gamma', 'executor', actor);
  await b.call('sync', { id:joined.id });
  assert.ok((await b.call('state')).links[0].assignable.some(row => row.id === 'gamma'));
  const later = await b.call('assign', { id:joined.id, text:'新增员工也收到', employeeIds:['gamma'] });
  assert.equal(later.pending, false);
  await until(() => a.runtime.runLedger.getRun(later.assigned.runIds[0])?.status === 'committed');
  await until(() => seen.some(row => row.name === '新增丙'));
});

test('a brought partner employee with coordinate access can arrange host employees using its enrolled identity', { timeout:40000 }, async t => {
  const seen = [], { a, b } = fixture(t, { streamFn:streamed(seen) });
  const invite = await a.invite({ access:'coordinate' });
  const joined = await b.join(invite.code, { employeeIds:['steward'], allowEmployees:true });
  const assigned = await b.call('assign', { id:joined.id, employeeId:'steward', text:'以伙伴员工身份安排', employeeIds:['steward'] });
  assert.equal(assigned.pending, false);
  assert.equal(assigned.assigned.ok, true);
  await until(() => a.runtime.runLedger.getRun(assigned.assigned.runIds[0])?.status === 'committed');
  await until(() => seen.length >= 1);
  assert.equal(seen[0].text, '以伙伴员工身份安排');
  assert.ok(!seen[0].tools.some(name => /local|shell|^web_|^mcp_|^crewlink_/.test(name)));
});

test('read-only access must be explicitly upgraded and downgrade stops further or waiting assignments', { timeout:40000 }, async t => {
  const gate = {};
  const seen = [], { a, b } = fixture(t, { streamFn:streamed(seen, gate) });
  a.store.createEmployee({ id:'alpha', name:'执行乙', role:'执行人' }, actor);
  await a.store.setMember(a.projectId, 'local:alpha', 'executor', actor);
  const invite = await a.invite({ access:'read_only', employeeIds:['steward'] });
  const joined = await b.join(invite.code);
  assert.equal((await b.call('state')).links[0].canAssign, false);
  await assert.rejects(b.call('assign', { id:joined.id, text:'尚不可安排', employeeIds:['steward'] }), { code:'partner/denied' });
  assert.equal(seen.length, 0);

  await a.call('updateAccess', { inviteId:invite.id, access:'coordinate' });
  await b.call('sync', { id:joined.id });
  assert.equal((await b.call('state')).links[0].canAssign, true);
  assert.ok((await b.call('state')).links[0].assignable.some(e => e.id === 'alpha'));
  let release;
  gate.wait = new Promise(resolve => { release = resolve; });
  const assigned = await b.call('assign', { id:joined.id, text:'原本可以执行', employeeIds:['alpha'] });
  assert.equal(assigned.pending, false);
  await until(() => seen.length >= 1);
  assert.equal(a.runtime.runLedger.getRun(assigned.assigned.runIds[0])?.status, 'running');

  const hostLink = (await a.call('state')).links[0];
  await a.call('updateAccess', { linkId:hostLink.id, access:'read_only' });
  assert.equal(a.store.capabilities(a.projectId, 'human:' + b.identity.nodeId).canInvokeEmployees, false);
  await b.call('sync', { id:joined.id });
  assert.equal((await b.call('state')).links[0].canAssign, false);
  await assert.rejects(b.call('assign', { id:joined.id, text:'降档后不可执行', employeeIds:['steward'] }), { code:'partner/denied' });
  release();
  await until(() => ['failed','cancelled'].includes(a.runtime.runLedger.getRun(assigned.assigned.runIds[0])?.status));
  assert.equal(a.runtime.runLedger.getRun(assigned.assigned.runIds[0])?.status, 'failed');

  // Re-open coordinate for a fresh waiting request, then revoke while its model call is in flight.
  await a.call('updateAccess', { linkId:hostLink.id, access:'coordinate' });
  await b.call('sync', { id:joined.id });
  gate.wait = new Promise(resolve => { release = resolve; });
  const pending = await b.call('assign', { id:joined.id, text:'等待中的任务', employeeIds:['steward'] });
  assert.equal(pending.pending, false);
  await until(() => seen.length >= 2);
  const repliesBefore = a.store.listMessages(a.projectId).filter(row => row.role === 'assistant').length;
  await a.call('remove', { id:hostLink.id });
  release();
  await until(() => ['failed','cancelled'].includes(a.runtime.runLedger.getRun(pending.assigned.runIds[0])?.status));
  assert.equal(a.runtime.runLedger.getRun(pending.assigned.runIds[0])?.status, 'failed');
  assert.equal(a.store.listMessages(a.projectId).filter(row => row.role === 'assistant').length, repliesBefore);
});

test('a coordinate partner cannot assign disabled, outside-project or other-project employees and duplicate sync does not relaunch', { timeout:40000 }, async t => {
  const seen = [], { a, b } = fixture(t, { streamFn:streamed(seen) });
  for (const [id, name] of [['alpha','项目执行'],['disabled','停用执行'],['outsider','项目外执行']]) {
    a.store.createEmployee({ id, name, role:'执行人' }, actor);
    if (id !== 'outsider') await a.store.setMember(a.projectId, 'local:' + id, 'executor', actor);
  }
  a.store.updateEmployee('disabled', { status:'disabled' }, actor);
  const other = a.store.createProject({ name:'其他项目', includeSteward:true }, actor);
  a.store.createEmployee({ id:'other', name:'其他项目执行' }, actor);
  await a.store.setMember(other.id, 'local:other', 'executor', actor);
  const invite = await a.invite({ access:'coordinate' });
  const joined = await b.join(invite.code);

  for (const id of ['disabled','outsider','other']) {
    await assert.rejects(b.call('assign', { id:joined.id, text:'不应执行', employeeIds:[id] }), { code:'employee/unavailable' });
  }
  assert.equal(seen.length, 0);
  const assigned = await b.call('assign', { id:joined.id, requestId:'11111111-1111-4111-8111-111111111111', text:'只执行一次', employeeIds:['alpha'] });
  assert.equal(assigned.pending, false);
  await until(() => seen.length >= 1);
  const duplicate = await b.call('assign', { id:joined.id, requestId:'11111111-1111-4111-8111-111111111111', text:'同一请求重试', employeeIds:['alpha'] });
  assert.equal(duplicate.pending, false);
  for (let i = 0; i < 3; i++) await b.call('sync', { id:joined.id });
  await wait(60);
  assert.equal(seen.length, 1);
  assert.equal(a.store.listMessages(a.projectId).some(row => row.text === '同一请求重试'), false);
});

test('host restart dispatches an accepted partner message once without waiting for a guest retry', { timeout:40000 }, async t => {
  const seen = [], { a, b } = fixture(t, { streamFn:streamed(seen) });
  const { id } = await b.join((await a.invite({ access:'coordinate' })).code);
  const interrupted = t.mock.method(a.runtime.engine, 'startGroupRuns', () => { throw new Error('interrupted before dispatch'); });
  const task = await b.call('assign', { id, text:'恢复这次安排', employeeId:'steward', employeeIds:['steward'] });
  await b.call('pause');
  assert.equal(task.pending, true);
  assert.equal(interrupted.mock.callCount(), 1);
  const [trigger] = a.events;
  assert.equal(trigger.authorPrincipalId, 'peer:' + b.identity.nodeId + ':steward');
  const runId = computeRunId({ roomId:a.projectId, triggerMessageId:trigger.messageId, employeePrincipalId:'local:steward' });
  assert.equal(a.runtime.runLedger.getRun(runId), null);
  await a.restart();
  await a.call('resume');
  await until(() => a.runtime.runLedger.getRun(runId)?.status === 'committed');
  assert.deepEqual(seen.map(item => item.text), ['恢复这次安排']);
  assert.equal(a.store.listMessages(a.projectId).filter(item => item.messageId === trigger.messageId).length, 1);
  await a.call('pause');
  await a.call('resume');
  assert.equal(seen.length, 1);
});

test('retrying the same partner sequence after a lost acknowledgement returns the original run without relaunching', { timeout:40000 }, async t => {
  const seen = [], { a, b } = fixture(t, { streamFn:streamed(seen) });
  const { id } = await b.join((await a.invite({ access:'coordinate' })).code);
  const starts = t.mock.method(a.runtime.engine, 'startGroupRuns');
  // Drop the response on the guest after the host has saved the dispatch and receive cursor.
  a.send('与回执一起返回');
  const append = b.store.appendMessage.bind(b.store);
  let drop = true;
  t.mock.method(b.store, 'appendMessage', (input, actor) => {
    if (drop && input.text === '与回执一起返回') { drop = false; throw new Error('lost reply'); }
    return append(input, actor);
  });
  const task = await b.call('assign', { id, text:'只启动一次', employeeIds:['steward'] });
  assert.equal(task.pending, true);
  assert.equal(drop, false);
  const retry = await b.call('sync', { id });
  const runId = computeRunId({ roomId:a.projectId, triggerMessageId:a.events[0].messageId, employeePrincipalId:'local:steward' });
  assert.equal(retry.assignments?.[0]?.seq, task.message.seq);
  assert.deepEqual(retry.assignments[0].runIds, [runId]);
  assert.equal(retry.assignments[0].ok, true);
  assert.deepEqual((await b.call('state')).links[0].assignments, []);
  await until(() => a.runtime.runLedger.getRun(runId)?.status === 'committed');
  assert.equal(starts.mock.callCount(), 1);
  assert.equal(seen.length, 1);
  assert.equal(a.events.length, 1);
});

test('offline assignments rejected by a downgrade stay rejected after re-grant and never become chat', { timeout:40000 }, async t => {
  const seen = [], { a, b } = fixture(t, { streamFn:streamed(seen) });
  const invite = await a.invite({ access:'coordinate' });
  const { id } = await b.join(invite.code);
  for (const access of ['read_only']) {
    await b.call('pause');
    const { pending, message } = await b.call('assign', { id, text:'离线安排 ' + access, employeeIds:['steward'] });
    assert.equal(pending, true);
    const status = async () => (await b.call('state')).links[0].assignments.find(item => item.seq === message.seq);
    assert.equal((await status()).status, 'pending');
    await a.call('updateAccess', { inviteId:invite.id, access });
    await b.call('resume');
    await b.call('sync', { id });
    assert.equal((await status()).status, 'rejected');
    assert.equal((await status()).code, 'auth/employee-invocation-denied');
    await a.call('updateAccess', { inviteId:invite.id, access:'coordinate' });
    await b.call('sync', { id });
    await b.call('sync', { id });
    assert.equal((await status()).status, 'rejected');
    assert.deepEqual(a.events, []);
    assert.deepEqual(seen, []);
  }
});

test('offline assignments report removed and disabled targets after reconnect and retain the reason across restart', { timeout:40000 }, async t => {
  const seen = [], { a, b } = fixture(t, { streamFn:streamed(seen) });
  const targets = ['removed','disabled'];
  for (const id of targets) {
    a.store.createEmployee({ id, name:id, role:'执行人' }, actor);
    await a.store.setMember(a.projectId, 'local:' + id, 'executor', actor);
  }
  const { id } = await b.join((await a.invite({ access:'coordinate' })).code);
  await b.call('pause');
  for (const target of targets)
    assert.equal((await b.call('assign', { id, text:'请处理 ' + target, employeeIds:[target] })).pending, true);
  await a.store.setMember(a.projectId, 'local:removed', null, actor);
  a.store.updateEmployee('disabled', { status:'disabled' }, actor);
  await b.call('resume');
  await b.call('sync', { id });
  await b.restart();
  const tasks = (await b.call('state')).links[0].assignments;
  assert.equal(tasks.length, 2);
  for (const target of targets) {
    const task = tasks.find(item => item.employeeIds[0] === target);
    assert.equal(task.status, 'rejected');
    assert.equal(task.code, 'employee/unavailable');
    assert.equal(task.preview, '请处理 ' + target);
  }
  assert.deepEqual(seen, []);
  assert.deepEqual(a.events, []);
});

test('an offline employee assignment reports its sender leaving the project instead of asking for a higher grant', { timeout:40000 }, async t => {
  const seen = [], { a, b } = fixture(t, { streamFn:streamed(seen) });
  const { id } = await b.join((await a.invite({ access:'coordinate' })).code);
  await b.call('pause');
  const task = await b.call('assign', { id, employeeId:'steward', text:'请对方核对', employeeIds:['steward'] });
  assert.equal(task.pending, true);
  await b.store.setMember(b.projectId, 'local:steward', null, actor);
  await b.call('resume');
  await b.call('sync', { id });
  const [link] = (await b.call('state')).links;
  assert.equal(link.canAssign, true);
  assert.equal(link.assignments[0].status, 'rejected');
  assert.equal(link.assignments[0].code, 'partner/sender-unavailable');
  assert.deepEqual(a.events, []);
  assert.deepEqual(seen, []);
});

test('large authorized text crosses multiple writes intact, unavailable attachments retain their name and later messages drain', {timeout:40000},async t=>{
  const {a,b}=fixture(t);
  const invite=await a.invite({maxUses:21});
  const {id}=await b.join(invite.code);
  const long='跨端📝'.repeat(58000);
  a.send(long);
  a.send('带附件',{attachments:[{id:'file',name:'报价.pdf'}]});
  for(let n=0;n<35;n++) a.send('后续'+n);
  b.send(long);
  await b.call('sync',{id});
  assert.equal(b.events[0].text,long);
  assert.equal(a.events[0].text,long);
  assert.equal(b.events.length,37);
  assert.equal(b.events[1].attachments[0].name,'报价.pdf');
  assert.equal(b.events[1].attachments[0].transferStatus,'unavailable');
  assert.equal(b.events.at(-1).text,'后续34');
  const {omitted}= (await a.call('state')).links[0];
  assert.deepEqual(omitted,[]);
});

test('U-216 · AI 交付按已提交回执传原件，读盘时新文字独立送达，替换原件不得冒充旧版', {timeout:30000}, async t => {
  const {a,b} = fixture(t,{streamFn:fileReplyStream([
    {name:'create_deliverable',args:{relPath:'成果.txt',text:'可核验的最终版'}},
    {text:'请查收交付文件'},
  ])});
  const {id} = await b.join((await a.invite()).code);
  const read = a.runtime.fileGateway.readSharedDelivery.bind(a.runtime.fileGateway);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(a.runtime.fileGateway,'readSharedDelivery',async input => {
    entered.resolve(true);
    await release.promise;
    return read(input);
  });
  const assignment = await b.call('assign',{id,text:'请制作成果',employeeIds:['steward']});
  await until(()=>a.runtime.runLedger.getRun(assignment.assigned.runIds[0]).status === 'committed');
  await b.call('sync',{id});
  const delivery = () => b.store.listMessages(b.projectId).find(m=>m.text.includes('请查收交付文件'));
  assert.equal(delivery().attachments[0].name,'成果.txt');
  await entered.promise;
  try {
    a.send('读盘期间发言');
    await b.call('sync',{id});
    assert.equal(b.events.at(-1).text,'读盘期间发言');
    assert.equal(delivery().attachments[0].transferStatus,'pending');
  } finally { release.resolve(); }
  await until(()=>!delivery().attachments[0].transferStatus);
  const original = delivery().attachments[0];
  assert.equal(b.runtime.attachments.readBytes(b.projectId,original.id,actor).data.toString(),'可核验的最终版');
  await b.restart();
  await b.call('resume');
  await b.call('sync',{id});
  assert.equal(b.runtime.attachments.readBytes(b.projectId,original.id,actor).data.toString(),'可核验的最终版');
  writeFileSync(join(a.store.getProject(a.projectId).localDir,'deliverables','成果.txt'),'别的版本');
  await a.store.updateProject(a.projectId,{allowExternalDownload:false},actor);
  await b.call('sync',{id});
  assert.throws(()=>b.runtime.attachments.readBytes(b.projectId,original.id,actor),{code:'auth/file-access-denied'});
  await a.store.updateProject(a.projectId,{allowExternalDownload:true},actor);
  await b.call('sync',{id});
  await until(()=>delivery().attachments[0].transferStatus==='unavailable');
});
