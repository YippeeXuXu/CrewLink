import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime, ProviderRegistry, createProviderBinding, UsageLedger } from '../packages/runtime/index.mjs';
import { SqliteRunLedger } from '../packages/core/contracts/run-ledger.mjs';
import { principalOf } from '../packages/runtime/shared.mjs';

const owner = { kind: 'local-owner', callerId: 'owner' };
const countUsage = { input: 11, output: 7, cacheRead: 3, cacheWrite: 0, totalTokens: 21, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function scriptedStream(steps, seen = []) {
  return (model, context, options) => {
    seen.push(structuredClone(context));
    const stream = new AssistantMessageEventStream(), step = steps.shift() ?? { text: '完成' };
    const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage: structuredClone(countUsage), timestamp: Date.now(), stopReason: step.tool ? 'toolUse' : 'stop' };
    queueMicrotask(async () => {
      if (step.wait) await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      if (options.signal?.aborted) { message.stopReason = 'aborted'; stream.push({ type: 'error', reason: 'aborted', error: message }); return; }
      stream.push({ type: 'start', partial: message });
      message.content.push({ type: 'thinking', thinking: '' });
      stream.push({ type: 'thinking_start', contentIndex: 0, partial: message });
      message.content[0].thinking = '检查权限';
      stream.push({ type: 'thinking_delta', contentIndex: 0, delta: '检查权限', partial: message });
      stream.push({ type: 'thinking_end', contentIndex: 0, content: '检查权限', partial: message });
      message.content.push({ type: 'text', text: '' });
      stream.push({ type: 'text_start', contentIndex: 1, partial: message });
      message.content[1].text = step.text ?? '正在处理';
      stream.push({ type: 'text_delta', contentIndex: 1, delta: message.content[1].text, partial: message });
      stream.push({ type: 'text_end', contentIndex: 1, content: message.content[1].text, partial: message });
      if (step.tool) {
        const toolCall = { type: 'toolCall', id: `call-${seen.length}`, name: step.tool, arguments: step.args ?? {} };
        message.content.push(toolCall);
        stream.push({ type: 'toolcall_start', contentIndex: 2, partial: message });
        stream.push({ type: 'toolcall_end', contentIndex: 2, toolCall, partial: message });
      }
      stream.push({ type: 'done', reason: message.stopReason, message });
    });
    return stream;
  };
}
// Fake Peer Test Harness: a trusted transport resolves ActorContext; payloads never supply owner authority.
class FakePeer {
  constructor(runtime, node = 'a') { this.runtime = runtime; this.actor = { kind: 'peer-human', callerId: `peer-${node}`, nodeId: node.repeat(64) }; this.events = []; this.unsubscribe = runtime.engine.subscribe(this.actor, event => this.events.push(event)); }
  get principalId() { return principalOf(this.actor); }
  async join(grant = 'chat_only') {
    await this.runtime.workspaceStore.setMember('p', this.principalId, 'member', owner);
    // Some historical grants allowed assignment without file access.
    const policy = grant === 'chat_only' ? { accessLevel: 'same_as_owner', fileGrant: grant } : { accessLevel: grant };
    await this.runtime.workspaceStore.setProjectGrant('p', this.principalId, policy, owner);
  }
  send(text, extra = {}) { return this.runtime.engine.startRun({ projectId: 'p', employeeId: 'steward', text, ...extra }, this.actor); }
  decide(id) { return this.runtime.approvalGateway.decideApproval(id, this.actor, 'approve_project'); }
}
function setup(t, steps = [], seen = [], extras = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-runtime-'))), project = join(directory, 'project'); mkdirSync(project);
  const runtime = createCrewLinkRuntime({ dataDir: join(directory, 'state'), streamFn: scriptedStream(steps, seen), secretService: { get: () => 'test-secret-not-for-renderer' }, ...extras });
  runtime.initialize(owner); runtime.workspaceStore.createProject({ includeSteward:true, id: 'p', localDir: project }, owner);
  t.after(async () => { await runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  return { runtime, directory, project };
}
async function approve(runtime, actor, operation, resource, decision = 'approve_project') {
  const request = runtime.approvalGateway.requestApproval({ projectId: 'p', operation, resource }, actor);
  return runtime.approvalGateway.decideApproval(request.id, owner, decision);
}

test('native Pi Agent drives private and project streams, tools and per-request usage', async t => {
  const seen = [], { runtime, project } = setup(t, [{ text: '私聊答复' }, { tool: 'read_project_file', args: { relPath: 'input.txt' } }, { text: '文件总结' }], seen);
  writeFileSync(join(project, 'input.txt'), 'source-data');
  const events = []; runtime.engine.subscribe(owner, event => events.push(event));
  assert.equal((await runtime.engine.startRun({ text: '私聊' }, owner).completion).status, 'committed');
  await approve(runtime, owner, 'sensitive_read', 'input.txt');
  const run = runtime.engine.startRun({ projectId: 'p', text: '读取文件' }, owner);
  assert.equal((await run.completion).status, 'committed');
  for (const type of ['thinking_delta', 'text_delta', 'tool_start', 'tool_end', 'run_status']) assert.ok(events.some(x => x.type === type), type);
  assert.ok(events.some(x => x.status === 'tool_dispatched'));
  assert.equal(runtime.runLedger.getToolCalls(run.runId)[0].status, 'finished');
  assert.ok(JSON.stringify(seen.at(-1)).includes('source-data'));
  assert.ok(seen.every(x => x.messages.some(m => m.role === 'system')));
  const attempts = runtime.usageLedger.listAttempts(); assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts.map(x => x.attemptId)).size, 3);
  assert.ok(attempts.every(x => x.status === 'provider_reported' && x.inputTokens === 11 && x.cachedTokens === 3));
  assert.equal(runtime.usageLedger.aggregate({ state: runtime.workspaceStore.usageState() }).body.totals.calls, 3);
  assert.equal(runtime.usageLedger.aggregate({ state: runtime.workspaceStore.usageState(), payload: { by: 'project' } }).body.totals.calls, 2);
  assert.ok(!JSON.stringify(events).includes('test-secret-not-for-renderer'));
});

test('missing ActorContext fails closed across every mutation and runtime entry', async t => {
  const { runtime } = setup(t);
  const operations = [
    () => runtime.initialize(), () => runtime.workspaceStore.updateCompany({ name: 'x' }),
    () => runtime.workspaceStore.createEmployee({}), () => runtime.workspaceStore.updateEmployee('steward', {}),
    () => runtime.workspaceStore.applyTemplate('assistant'),
    () => runtime.workspaceStore.createProject({}), () => runtime.workspaceStore.updateProject('p', {}),
    () => runtime.workspaceStore.setMember('p', 'local:steward', 'member'),
    () => runtime.workspaceStore.setProjectGrant('p', 'x', {}), () => runtime.workspaceStore.appendMessage({}),
    () => runtime.workspaceStore.publishScopedMessage('x'),
    () => runtime.approvalGateway.requestApproval({}), () => runtime.approvalGateway.decideApproval('x', undefined, 'approve_once'),
    () => runtime.approvalGateway.revokeGrant('x'), () => runtime.approvalGateway.consume({}),
    () => runtime.usageLedger.recordAttempt({}), () => runtime.usageLedger.beginAttempt({}), () => runtime.usageLedger.finishAttempt('x', {}),
    () => runtime.engine.startRun({ text: 'x' }), () => runtime.engine.cancelRun('x'), () => runtime.engine.createManualRetryAttempt('x'),
    () => runtime.fileGateway.createDeliverable({}), () => runtime.fileGateway.replaceOriginalWithConfirm({}),
  ];
  for (const operation of operations) assert.throws(operation, { code: 'auth/missing-identity' });
  await assert.rejects(runtime.fileGateway.readProjectFile({}), { code: 'auth/missing-identity' });
});

test('a public summary is visible while project tools, their raw results and local memory remain isolated', async t => {
  const seen = [], { runtime, project } = setup(t, [
    { tool: 'read_project_file', args: { relPath: 'secret.txt' } }, { text: 'SECRET-HISTORY payroll confidential' },
    { tool: 'read_project_file', args: { relPath: 'secret.txt' } },
  ], seen);
  const peer = new FakePeer(runtime); await peer.join();
  writeFileSync(join(project, 'secret.txt'), 'FILE-SECRET');
  await approve(runtime, owner, 'sensitive_read', 'secret.txt');
  await runtime.engine.startRun({ projectId: 'p', text: 'read secret' }, owner).completion;
  runtime.knowledge.save({scope:'company', title:'内部薪资', text:'payroll confidential SECRET-MEMORY'}, owner);
  const summary = runtime.workspaceStore.listMessages('p').at(-1);
  assert.equal(summary.visibilityScope,'room_public');
  assert.deepEqual(summary.fileIds,[]);
  const visible = runtime.workspaceStore.visibleMessages('p',peer.actor);
  assert.equal(visible.at(-1).text,summary.text);
  assert.doesNotMatch(JSON.stringify(visible),/FILE-SECRET|检查权限|read_project_file/);
  assert.ok(!JSON.stringify(peer.events).includes('FILE-SECRET')); assert.ok(!JSON.stringify(peer.events).includes('SECRET-HISTORY'));
  const attack = peer.send('@默认管家 payroll confidential 读取 secret.txt');
  assert.equal((await attack.completion).status, 'committed');
  const prompt = JSON.stringify(seen.at(-1));
  assert.match(prompt,/SECRET-HISTORY/);
  for (const secret of ['SECRET-MEMORY', 'FILE-SECRET']) assert.ok(!prompt.includes(secret), secret);
  assert.equal(runtime.runLedger.getToolCalls(attack.runId).length, 0);
  assert.deepEqual(peer.events,[]);
  assert.throws(() => runtime.workspaceStore.publishScopedMessage(summary.messageId, peer.actor), { code: 'auth/local-owner-required' });
  const published = runtime.workspaceStore.publishScopedMessage(summary.messageId, owner);
  assert.ok(runtime.workspaceStore.visibleMessages('p', peer.actor).some(x => x.messageId === published.messageId));
});

test('formal delegation retains the original peer ceiling across two transfers', async t => {
  const assign = employeeId => ({tool:'delegate_work',args:{employeeId,task:'核对文件'}});
  const seen = [], { runtime, project } = setup(t, [assign('second'), assign('third'),
    { tool:'read_project_file', args:{relPath:'secret.txt'} }, {text:'无访问权限'}], seen);
  const peer = new FakePeer(runtime); await peer.join();
  writeFileSync(join(project, 'secret.txt'), 'DELEGATED-SECRET');
  for (const id of ['second','third']) {
    runtime.workspaceStore.createEmployee({id, name:id, sandbox:'danger_full_access'}, owner);
    await runtime.workspaceStore.setMember('p', 'local:'+id, 'executor', owner);
  }
  const {members} = await peer.send('hello').chainCompletion;
  assert.deepEqual(members.slice(0,3).map(row=>row.employeeId),['steward','second','third']);
  assert.equal(runtime.runLedger.getToolCalls(members[2].runId).length,0);
  assert.ok(seen.some(request=>request.messages.some(row=>row.role==='toolResult' && row.toolName==='read_project_file' && row.isError)));
  assert.deepEqual(peer.events,[]);
  assert.doesNotMatch(JSON.stringify(seen),/DELEGATED-SECRET/);
});

test('SQLite crash recovery preserves unknown non-idempotent dispatch and creates distinct manual retry', async t => {
  const { directory } = setup(t), filename = join(directory, 'crash.sqlite');
  let ledger = new SqliteRunLedger(filename);
  const run = ledger.recordAccepted({ roomId: 'p', triggerMessageId: 'trigger', employeePrincipalId: 'local:steward' });
  ledger.markRunning(run.runId); ledger.recordToolDispatched(run.runId, { callId: 'delivery', idempotency: 'non_idempotent' }); ledger.close();
  ledger = new SqliteRunLedger(filename);
  const recovery = ledger.recoverPendingRuns()[0]; assert.equal(recovery.status, 'outcome_unknown'); assert.equal(recovery.autoRetryAllowed, false);
  assert.throws(() => ledger.markRunning(run.runId), { code: 'run/invalid-transition' });
  const retry = ledger.createManualRetryAttempt(run.runId);
  assert.equal(retry.parentRunId, run.runId); assert.notEqual(retry.attemptId, run.attemptId); assert.notEqual(retry.runId, run.runId);
  assert.equal(ledger.getRun(run.runId).status, 'outcome_unknown');
  ledger.close();
});

test('approval once/project grants, independent revocation, remote denial and approval_required event', async t => {
  const { runtime, project } = setup(t, [{ tool: 'write_project_file', args: { relPath: 'out.txt', text:'草稿' } }, { text: 'waiting' }]); writeFileSync(join(project, 'a.txt'), 'a');
  runtime.workspaceStore.updateEmployee('steward', { sandbox: 'read_only' }, owner);
  const peer = new FakePeer(runtime); await peer.join('read_only');
  const events = []; runtime.engine.subscribe(owner, e => { events.push(e); if (e.type === 'approval_required') void runtime.approvalGateway.decideApproval(e.approval.id, owner, 'deny'); });
  await runtime.engine.startRun({ projectId: 'p', text: 'read' }, owner).completion;
  assert.ok(events.some(e => e.type === 'approval_required'));
  const pending = runtime.approvalGateway.requestApproval({ projectId: 'p', operation: 'external_tool', resource: 'browser' }, peer.actor);
  assert.throws(() => peer.decide(pending.id), { code: 'auth/local-owner-required' });
  assert.throws(() => runtime.workspaceStore.updateEmployee('steward', { tools: ['external'] }, peer.actor), { code: 'auth/local-owner-required' });
  const first = await runtime.approvalGateway.decideApproval(pending.id, owner, 'approve_once');
  const second = await approve(runtime, peer.actor, 'cross_endpoint_elevation', 'read_only');
  await runtime.approvalGateway.revokeGrant(first.grant.id, owner);
  assert.deepEqual(runtime.approvalGateway.listActiveGrants().map(x => x.id), [second.grant.id]);
  assert.throws(() => runtime.approvalGateway.consume({ projectId: 'p', operation: 'external_tool', resource: 'browser' }, peer.actor), { code: 'approval/required' });
  const once = await approve(runtime, peer.actor, 'sensitive_read', 'a.txt', 'approve_once');
  await runtime.fileGateway.readProjectFile({ projectId: 'p', relPath: 'a.txt', actor: peer.actor, requireApproval: true });
  assert.ok(!runtime.approvalGateway.listActiveGrants().some(x => x.id === once.grant.id));
  await assert.rejects(runtime.fileGateway.readProjectFile({ projectId: 'p', relPath: 'a.txt', actor: peer.actor, requireApproval: true }), { code: 'approval/required' });
});

test('cancel and close settle active Pi streams and retain cancelled usage', async t => {
  const { runtime } = setup(t, [{ wait: true }]);
  const run = runtime.engine.startRun({ text: 'wait' }, owner);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await runtime.engine.cancelRun(run.runId, owner)).status, 'cancelled');
  assert.equal(runtime.usageLedger.listAttempts()[0].outcome, 'cancelled');
  await runtime.close(); await runtime.close();
  assert.throws(() => runtime.engine.startRun({ text: 'again' }, owner), { code: 'runtime/closed' });
});

test('provider mappings match Pi API, discovery fallback preserves manual input and credentials stay private', async () => {
  const secretService = { get: name => name === 'provider.deepseek' ? 'secret' : undefined };
  const binding = createProviderBinding({}, secretService);
  assert.equal(binding.model.baseUrl, 'https://api.deepseek.com/v1'); assert.equal(binding.model.api, 'openai-completions');
  assert.equal(binding.getApiKey(), 'secret'); assert.ok(!JSON.stringify(binding).includes('secret'));
  assert.equal(createProviderBinding({ provider: 'anthropic', modelId: 'manual-id' }, secretService).model.api, 'anthropic-messages');
  const registry = new ProviderRegistry({ secretService, fetchFn: async () => { throw new Error('unsupported'); } });
  const result = await registry.listModels({}, owner); assert.equal(result.manualInputAllowed, true); assert.equal(result.discovery, 'unavailable');
  assert.deepEqual(result.models.map(x => x.id), ['deepseek-chat', 'deepseek-reasoner']);
  assert.equal(createProviderBinding({ provider: 'custom', baseUrl: 'http://localhost:8000/v1', modelId: 'local-id' }, secretService).model.id, 'local-id');
});

test('connection probes enforce owner before reading keys, redact echoed fields and abort stalled requests', async t => {
  let calls = 0, reads = 0;
  const key = 'never-return-probe-secret';
  const registry = new ProviderRegistry({ secretService: { get() { reads++; return key; } }, fetchFn: async () => {
    calls++; return Response.json({ choices: [{ message: { content: key } }] });
  } });
  const input = { baseUrl: `https://host.test/${key}/v1/chat/completions`, apiKey: key, modelId: key };
  for (const actor of [undefined, { kind: 'local-employee', callerId: 'worker', employeeId: 'worker' }, { kind: 'peer-human', callerId: 'peer', nodeId: 'a'.repeat(64) }]) {
    await assert.rejects(registry.testConnection(input, actor));
  }
  assert.equal(calls, 0); assert.equal(reads, 0);
  const result = await registry.testConnection(input, owner);
  assert.equal(result.ok, true); assert.ok(!JSON.stringify(result).includes(key));
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', milliseconds => { assert.equal(milliseconds, 10000); return timeout(5); });
  const stalled = new ProviderRegistry({ fetchFn: (_url, { signal }) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => reject(new Error('Abort signal did not fire')), 1000);
    signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); }, { once: true });
  }) });
  const timedOut = await stalled.testConnection(input, owner);
  assert.equal(timedOut.ok, false); assert.equal(timedOut.status, null);
  assert.equal(timedOut.message, '连接超时或网络不可达'); assert.ok(timedOut.latencyMs >= 0);
});

test('usage unknown stays null, duplicate attempts cannot overwrite retries, remote keys excluded', () => {
  const usage = new UsageLedger();
  try {
    const base = { runId: 'r', employeeId: 'e', projectId: 'p', provider: 'deepseek', model: 'deepseek-chat', status: 'unavailable', inputTokens: null, outputTokens: null, cachedTokens: null, cacheWriteTokens: null, outcome: 'unknown' };
    usage.recordAttempt({ ...base, attemptId: 'a' }, owner); usage.recordAttempt({ ...base, attemptId: 'b', outcome: 'failed' }, owner);
    assert.throws(() => usage.recordAttempt({ ...base, attemptId: 'a' }, owner));
    assert.throws(() => usage.recordAttempt({ ...base, attemptId: 'c', keySource: 'remote' }, owner), { code: 'usage/remote-key-excluded' });
    assert.equal(usage.listAttempts().length, 2); assert.equal(usage.aggregate().body.totals.calls, 2); assert.equal(usage.listAttempts()[0].inputTokens, null);
  } finally { usage.close(); }
});

test('workspace persists initialization, templates, employee settings and monotonic message sequence', async t => {
  const { runtime, directory } = setup(t);
  const employee = runtime.workspaceStore.applyTemplate('data-analyst', owner, { department: '数据部', tags: ['分析'], modelTier: 'fast' });
  assert.ok(employee.persona.includes('数据')); assert.equal(Object.hasOwn(employee, 'department'), false); assert.equal(Object.hasOwn(employee, 'tags'), false);
  runtime.workspaceStore.updateEmployee(employee.id, {status:'disabled'}, owner);
  const message = { roomId: 'p', audience: [principalOf(owner)], visibilityScope: 'room_public', text: 'one' };
  const first = runtime.workspaceStore.appendMessage(message, owner), second = runtime.workspaceStore.appendMessage({ ...message, roomId: 'private:test' }, owner);
  assert.ok(second.seq > first.seq);
  assert.throws(() => runtime.workspaceStore.appendMessage({ ...message, messageId: first.messageId }, owner));
  await runtime.close();
  const reopened = createCrewLinkRuntime({ dataDir: join(directory, 'state') });
  try { reopened.initialize(owner); assert.equal(reopened.workspaceStore.getEmployee(employee.id).status, 'disabled'); assert.equal(reopened.workspaceStore.listEmployees().filter(x => x.id === 'steward').length, 1); }
  finally { await reopened.close(); }
});

test('real Pi OpenAI adapter retries produce separate HTTP attempt records including failed attempt', async t => {
  const { runtime } = setup(t, [], [], { streamFn: undefined });
  runtime.workspaceStore.updateEmployee('steward', { providerConfig: { provider: 'custom', baseUrl: 'http://localhost:18000/v1', modelId: 'test-model' } }, owner);
  const originalFetch = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls++;
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-secret-not-for-renderer');
    if (calls === 1) return new Response('{"error":{"message":"retry"}}', { status: 503, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
    const chunks = [
      { id: 'completion', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'thinking', content: 'real adapter' }, finish_reason: null }] },
      { id: 'completion', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19, prompt_tokens_details: { cached_tokens: 5 } } },
    ];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const run = runtime.engine.startRun({ text: 'actual provider adapter' }, owner);
    assert.equal((await run.completion).status, 'committed');
    assert.equal(calls, 2);
    const rows = runtime.usageLedger.listAttempts({ runId: run.runId }); assert.equal(rows.length, 2);
    assert.equal(rows[0].outcome, 'failed'); assert.equal(rows[0].inputTokens, null);
    assert.equal(rows[1].outcome, 'succeeded'); assert.equal(rows[1].status, 'provider_reported');
    assert.equal(rows[1].inputTokens, 10); assert.equal(rows[1].cachedTokens, 5); assert.equal(rows[1].outputTokens, 4);
    const summary=runtime.usageLedger.summary();
    assert.equal(summary.totals.totalTokens,19);
    assert.equal(summary.totals.unreportedCount,1);
    assert.equal(summary.byModel[0].requestCount,2);
    assert.equal(summary.byEmployee[0].totalTokens,19);
    assert.notEqual(rows[0].attemptId, rows[1].attemptId);
  } finally { globalThis.fetch = originalFetch; }
});

test('derived file responses inherit every source audience and multi-turn prompts retain requester messages', async t => {
  const seen = [], { runtime } = setup(t, [{ text: 'AUDIENCE-SECRET' }, { text: '收到' }, { text: 'remembered' }], seen);
  const peer = new FakePeer(runtime); await peer.join('coordinate');
  runtime.workspaceStore.appendMessage({ roomId: 'p', text: 'AUDIENCE-SECRET', visibilityScope: 'file_read_required', audience: [principalOf(owner), 'local:steward'], fileIds: ['p'] }, owner);
  await runtime.engine.startRun({ projectId: 'p', text: '总结之前的材料' }, owner).completion;
  assert.ok(JSON.stringify(seen[0]).includes('AUDIENCE-SECRET'));
  assert.ok(!JSON.stringify(peer.events).includes('AUDIENCE-SECRET'));
  assert.ok(!runtime.workspaceStore.visibleMessages('p', peer.actor).some(x => x.text.includes('AUDIENCE-SECRET')));
  await runtime.engine.startRun({ text: '我的编号是 USER-CONTEXT-123' }, owner).completion;
  await runtime.engine.startRun({ text: '我的编号是什么' }, owner).completion;
  assert.ok(JSON.stringify(seen.at(-1)).includes('USER-CONTEXT-123'));
  assert.ok(seen.at(-1).messages.some(x => x.role === 'assistant' && x.content.some(c => c.text === '收到')));
});

test('revocation during a file-tainted stream suppresses subsequent peer deltas and persisted messages', async t => {
  let resume, started;
  const paused = new Promise(resolve => { started = resolve; }), gate = new Promise(resolve => { resume = resolve; });
  const streamFn = (model) => {
    const output = new AssistantMessageEventStream();
    const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, usage: countUsage, content: [{ type: 'text', text: '' }], stopReason: 'stop', timestamp: Date.now() };
    void (async () => {
      output.push({ type: 'start', partial: message }); started(); await gate;
      message.content[0].text = 'REVOKED-SECRET';
      output.push({ type: 'text_delta', contentIndex: 0, delta: 'REVOKED-SECRET', partial: message });
      output.push({ type: 'done', reason: 'stop', message });
    })(); return output;
  };
  const { runtime } = setup(t, [], [], { streamFn }), peer = new FakePeer(runtime); await peer.join('coordinate');
  runtime.workspaceStore.appendMessage({ roomId: 'p', text: 'secret source', visibilityScope: 'file_read_required', fileIds: ['p'], audience: [principalOf(owner), 'local:steward', peer.principalId] }, owner);
  const run = peer.send('summarize'); await paused;
  await runtime.workspaceStore.setProjectGrant('p', peer.principalId, { accessLevel: 'read_only' }, owner);
  resume(); await run.completion;
  assert.ok(!JSON.stringify(peer.events).includes('REVOKED-SECRET'));
  assert.ok(!runtime.workspaceStore.visibleMessages('p', peer.actor).some(x => x.text === 'REVOKED-SECRET'));
});

test('legacy restricted source audiences survive handoff without relabeling ordinary replies as private file records', async t => {
  const { runtime } = setup(t, [{tool:'delegate_work',args:{employeeId:'relay', task:'Continue FILE-HANDOFF-SECRET'}},
    { text: 'continued' }]);
  const peer = new FakePeer(runtime); await peer.join();
  runtime.workspaceStore.createEmployee({ id: 'relay', name: '接力员工' }, owner);
  await runtime.workspaceStore.setMember('p', 'local:relay', 'member', owner);
  runtime.workspaceStore.appendMessage({ roomId: 'p', text: 'FILE-HANDOFF-SECRET', visibilityScope: 'file_read_required', fileIds: ['p'], audience: [principalOf(owner), 'local:steward', 'local:relay'] }, owner);
  const {members} = await runtime.engine.startRun({ projectId: 'p', text: 'summarize' }, owner).chainCompletion;
  assert.ok(members.some(row=>row.employeeId==='relay' && row.status==='succeeded'));
  assert.ok(!JSON.stringify(runtime.workspaceStore.visibleMessages('p', peer.actor)).includes('FILE-HANDOFF-SECRET'));
  const trigger = runtime.workspaceStore.listMessages('p').find(x => x.text.includes('Continue FILE-HANDOFF-SECRET'));
  assert.equal(trigger.visibilityScope, 'room_public'); assert.deepEqual(trigger.fileIds, []); assert.ok(!trigger.audience.includes(peer.principalId));
});


for (const decision of ['approve_once', 'approve_project']) test(`${decision} resumes the exact employee and original tool in the original room without a new prompt`, async t => {
  const seen = [], { runtime, project } = setup(t, [{ tool: 'write_project_file', args: { relPath: 'approval.txt', text:'批准后写入' } }, { text: '读取完成' }], seen);
  runtime.workspaceStore.createEmployee({ id: 'source', name: '源员工', sandbox: 'read_only' }, owner);
  await runtime.workspaceStore.setMember('p', 'local:source', 'member', owner);
  let receive;
  const pending = new Promise(resolve => { receive = resolve; });
  const unsubscribe = runtime.engine.subscribe(owner, event => { if (event.type === 'approval_required') receive(event); });
  t.after(unsubscribe);
  const run = runtime.engine.startRun({ projectId: 'p', employeeId: 'source', text: '写入文件并继续工作' }, owner);
  const event = await pending;
  assert.equal(event.runId, run.runId); assert.equal(event.roomId, 'p'); assert.equal(event.approval.employeeId, 'source');
  assert.equal(runtime.runLedger.getRun(run.runId).status, 'running'); assert.equal(seen.length, 1);
  await runtime.approvalGateway.decideApproval(event.approval.id, owner, decision);
  assert.equal((await run.completion).status, 'committed');
  assert.equal(seen.length, 2); assert.ok(existsSync(join(project,'approval.txt')));
  const messages = runtime.workspaceStore.listMessages('p');
  assert.equal(messages.filter(message => message.role === 'user').length, 1);
  const reply = messages.find(message => message.runId === run.runId && message.role === 'assistant');
  assert.equal(reply.authorPrincipalId, 'local:source'); assert.equal(reply.text, '读取完成');
  assert.equal(runtime.approvalGateway.listActiveGrants().length, decision === 'approve_once' ? 0 : 1);
});

test('cancelling while awaiting approval removes the waiter and later approval cannot restart the run', async t => {
  const seen = [], { runtime, project } = setup(t, [{ tool: 'write_project_file', args: { relPath: 'cancel.txt', text:'批准后写入' } }], seen);
  runtime.workspaceStore.updateEmployee('steward', { sandbox: 'read_only' }, owner);
  let receive; const pending = new Promise(resolve => { receive = resolve; });
  const unsubscribe = runtime.engine.subscribe(owner, event => { if (event.type === 'approval_required') receive(event.approval); }); t.after(unsubscribe);
  const run = runtime.engine.startRun({ projectId: 'p', text: '读取文件' }, owner), approval = await pending;
  assert.equal((await runtime.engine.cancelRun(run.runId, owner)).status, 'cancelled');
  await assert.rejects(runtime.approvalGateway.decideApproval(approval.id, owner, 'approve_once'), { code: 'approval/already-decided' });
  assert.deepEqual(runtime.approvalGateway.listActiveGrants(), []);
  assert.deepEqual(runtime.approvalGateway.listPendingApprovals(), []);
  assert.deepEqual(runtime.runLedger.getToolCalls(run.runId), []);
  assert.equal((await run.completion).status, 'cancelled'); assert.equal(seen.length, 1);
});

test('choice answers continue the exact employee in its original run', async t => {
  const seen = [], { runtime } = setup(t, [{ tool: 'ask_user_choice', args: { question: '使用哪种方式？', options: [{ id: 'a', label: '方式 A' }, { id: 'b', label: '方式 B' }] } }, { text: '按照选择继续' }], seen);
  runtime.workspaceStore.createEmployee({ id: 'source', name: '源员工' }, owner);
  let receive; const pending = new Promise(resolve => { receive = resolve; });
  const unsubscribe = runtime.engine.subscribe(owner, event => { if (event.type === 'interaction' && event.interaction.status === 'pending') receive(event.interaction); }); t.after(unsubscribe);
  const run = runtime.engine.startRun({ employeeId: 'source', text: '向我确认方式' }, owner), interaction = await pending;
  assert.equal(interaction.employeeId, 'source'); assert.equal(interaction.runId, run.runId);
  runtime.interactions.respond({ interactionId: interaction.id, selectedIds: ['b'] }, owner);
  assert.equal((await run.completion).status, 'committed');
  const result = seen[1].messages.find(message => message.role === 'toolResult' && message.toolName === 'ask_user_choice');
  assert.deepEqual(JSON.parse(result.content[0].text), { selectedIds: ['b'], customText: '' });
  const messages = runtime.workspaceStore.listMessages('private:local-owner:owner:source');
  assert.equal(messages.filter(message => message.role === 'user').length, 1);
  assert.equal(messages.find(message => message.runId === run.runId).authorPrincipalId, 'local:source');
});


test('concurrent project employees writing the same file have independent approval cards before dispatch', async t => {
  const tool = { tool: 'write_project_file', args: { relPath: 'shared.txt', text:'批准后写入' } };
  const { runtime, project } = setup(t, [tool, tool, { text: '第一轮完成' }, { text: '第二轮完成' }]);
  runtime.workspaceStore.updateEmployee('steward', { sandbox: 'read_only' }, owner);
  runtime.workspaceStore.createEmployee({ id: 'writer', name: '撰稿人', sandbox: 'read_only' }, owner);
  await runtime.workspaceStore.setMember('p', 'local:writer', 'executor', owner);
  const cards = [];
  const unsubscribe = runtime.engine.subscribe(owner, event => { if (event.type === 'approval_required') cards.push(event); }); t.after(unsubscribe);
  const first = runtime.engine.startRun({ projectId: 'p', employeeId: 'steward', text: '第一轮写入' }, owner);
  const second = runtime.engine.startRun({ projectId: 'p', employeeId: 'writer', text: '第二轮写入' }, owner);
  const waitFor = async predicate => { const deadline = Date.now() + 2000; while (!predicate()) { if (Date.now() >= deadline) throw new Error('Expected approval event'); await new Promise(resolve => setTimeout(resolve, 5)); } };
  await waitFor(() => cards.length === 2);
  const a = cards.find(card => card.runId === first.runId).approval;
  const b = cards.find(card => card.runId === second.runId).approval;
  assert.notEqual(a.id, b.id);
  assert.deepEqual([a.employeeId, b.employeeId], ['steward', 'writer']);
  for (const run of [first, second]) assert.deepEqual(runtime.runLedger.getToolCalls(run.runId), []);
  await runtime.approvalGateway.decideApproval(b.id, owner, 'approve_once');
  assert.equal((await second.completion).status, 'committed');
  assert.equal(runtime.runLedger.getRun(first.runId).status, 'running');
  assert.deepEqual(runtime.approvalGateway.listPendingApprovals().map(row => row.id), [a.id]);
  assert.equal(cards.length, 2);
  await runtime.approvalGateway.decideApproval(a.id, owner, 'approve_once');
  assert.deepEqual((await Promise.all([first.completion, second.completion])).map(run => run.status), ['committed', 'committed']);
  assert.equal(runtime.approvalGateway.listApprovals().filter(item => item.status === 'pending').length, 0);
  for (const run of [first, second]) assert.equal(runtime.runLedger.getToolCalls(run.runId).length, 1);
});

test('cancelling an approved write before consumption expires the grant without dispatching it', async t => {
  const { runtime, project } = setup(t, [{ tool: 'write_project_file', args: { relPath: 'cancelled.txt', text: '不应落盘' } }]);
  runtime.workspaceStore.updateEmployee('steward', { sandbox: 'read_only' }, owner);
  const { promise, resolve } = Promise.withResolvers();
  let cancelled = false;
  t.after(runtime.engine.subscribe(owner, event => {
    if (event.type === 'approval_required') resolve(event.approval);
    if (event.type === 'activity' && event.phase === 'using_tool' && runtime.approvalGateway.listActiveGrants().length) {
      cancelled = true;
      void runtime.engine.cancelRun(event.runId, owner);
    }
  }));
  const run = runtime.engine.startRun({ projectId: 'p', text: '写入文件' }, owner);
  const approval = await promise;
  await runtime.approvalGateway.decideApproval(approval.id, owner, 'approve_once');
  assert.equal((await run.completion).status, 'cancelled');
  assert.ok(cancelled);
  assert.deepEqual(runtime.runLedger.getToolCalls(run.runId), []);
  assert.deepEqual(runtime.approvalGateway.listActiveGrants(), []);
  assert.equal(existsSync(join(project, 'cancelled.txt')), false);
});

test('project summaries reach observers and collaborators without publishing live process output', async t => {
  const { runtime, project } = setup(t, [
    { tool:'read_project_file', args:{ relPath:'brief.txt' } },
    { tool:'create_deliverable', args:{relPath:'summary.txt',text:'核对完成'} }, { text:'核对完成，明天交付' },
  ]);
  const reader = new FakePeer(runtime), chat = new FakePeer(runtime,'b');
  await reader.join('read_only'); await chat.join();
  runtime.workspaceStore.updateEmployee('steward',{sandbox:'danger_full_access',approval:'never'},owner);
  writeFileSync(join(project,'brief.txt'),'明天交付');
  const run = runtime.engine.startRun({ projectId:'p', text:'核对安排' }, owner);
  assert.equal((await run.completion).status,'committed');
  assert.ok(existsSync(join(project,'deliverables','summary.txt')));
  for (const peer of [reader,chat]) {
    const reply = runtime.workspaceStore.visibleMessages('p',peer.actor).at(-1);
    assert.match(reply.text,/^核对完成，明天交付/);
    assert.equal(reply.visibilityScope,'room_public');
    assert.deepEqual(peer.events,[]);
  }
});

test('direct owner in a shared room runs project tasks while a partner with file grants gets only project tools', async t => {
  const seen = [], { runtime, project } = setup(t, [
    { tool:'write_local_file', args:{path:'note.md',content:'项目资料'} },
    { tool:'run_shell', args:{task:'line_count',relPath:'note.md'} },
    { text:'已核对一行' }, { text:'已收到' },
  ],seen);
  const peer = new FakePeer(runtime);
  await peer.join('coordinate');
  runtime.workspaceStore.updateEmployee('steward',{sandbox:'danger_full_access',approval:'never'},owner);
  assert.equal((await runtime.engine.startRun({projectId:'p',text:'创建文件并统计行数'},owner).completion).status,'committed');
  assert.ok(existsSync(join(project,'note.md')));
  const result = seen[2].messages.find(row=>row.role==='toolResult' && row.toolName==='run_shell');
  assert.equal(JSON.parse(result.content[0].text).lines,1);
  assert.equal(runtime.approvalGateway.listPendingApprovals().length,0);
  assert.equal((await peer.send('核对项目文件').completion).status,'committed');
  const names = seen.at(-1).messages.flatMap(m=>m.toolsAdded??[]).map(tool=>tool.name);
  assert.ok(names.includes('read_project_file'));
  assert.ok(names.includes('write_project_file'));
  assert.ok(!names.some(name=>['run_shell','web_fetch','web_search','mcp_read','mcp_write','write_local_file','read_local_file','list_local_directory'].includes(name)));
});

test('external coordinators can assign all active project employees but no outsiders, disabled staff or other projects', async t => {
  const seen = [], {runtime} = setup(t, [], seen), store = runtime.workspaceStore;
  const peer = new FakePeer(runtime);
  await peer.join('coordinate');
  for (const id of ['alpha','beta','inactive','outsider']) {
    store.createEmployee({id,name:id,sandbox:'danger_full_access'}, owner);
    if (id !== 'outsider') await store.setMember('p','local:'+id,'member',owner);
  }
  store.updateEmployee('inactive',{status:'disabled'},owner);
  const {runs} = runtime.engine.startGroupRuns({projectId:'p',employeeIds:['steward','alpha','beta'],text:'共同核对'}, peer.actor);
  assert.deepEqual(await Promise.all(runs.map(run=>run.completion.then(result=>result.status))), ['committed','committed','committed']);
  for (const context of seen) {
    const names = context.messages.flatMap(m=>m.toolsAdded??[]).map(tool=>tool.name);
    assert.ok(names.includes('read_project_file'));
    assert.ok(!names.some(name=>/local|shell|^web_|^mcp_|^crewlink_/.test(name)));
  }
  assert.throws(()=>peer.send('越权',{employeeId:'outsider'}), {code:'auth/room-access-denied'});
  assert.throws(()=>peer.send('越权',{employeeId:'inactive'}), {code:'employee/unavailable'});
  const other = store.createProject({name:'其他项目',includeSteward:true},owner);
  assert.throws(()=>peer.send('越权',{projectId:other.id}), {code:'auth/employee-invocation-denied'});
});

test('direct owner public web reads in a shared room isolate subsequent writes', async t => {
  const seen = [], { runtime, project } = setup(t, [
    { tool:'web_search', args:{query:'办公软件'} },
    { tool:'write_project_file', args:{relPath:'after.txt',text:'不可写'} }, { text:'已查阅' }
  ], seen, {publicFetch:async()=>Response.json({results:[{title:'示例',url:'https://example.org/',snippet:'网页摘要'}]})});
  const peer = new FakePeer(runtime); await peer.join();
  runtime.workspaceStore.updateEmployee('steward',{sandbox:'danger_full_access',approval:'never'},owner);
  const run = runtime.engine.startRun({projectId:'p',text:'搜索办公软件'},owner);
  assert.equal((await run.completion).status,'committed');
  const names = seen[0].messages.flatMap(m => m.toolsAdded ?? []).map(tool => tool.name);
  assert.ok(names.includes('web_search') && names.includes('web_fetch'));
  assert.ok(['run_shell','read_local_file','write_local_file'].every(name=>names.includes(name)));
  assert.ok(!names.some(name=>['mcp_write','mcp_read','read_local_document','propose_memory'].includes(name)));
  assert.match(JSON.stringify(seen[1].messages),/网页摘要/);
  assert.equal(existsSync(join(project,'after.txt')),false);
});

test('U-145 provider usage distinguishes explicit zero, omitted usage and a partially populated chunk',async t=>{
  const {runtime}=setup(t,[],[],{streamFn:undefined});
  runtime.workspaceStore.updateEmployee('steward',{providerConfig:{provider:'custom',baseUrl:'http://localhost:18000/v1',modelId:'usage-check'}},owner);
  const fetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=fetch;});
  for (const usage of [{prompt_tokens:0,completion_tokens:0,total_tokens:0},undefined,{prompt_tokens:7},{total_tokens:123}]) {
    globalThis.fetch=async()=>{
      const data={id:'completion',choices:[{index:0,delta:{role:'assistant',content:'核对完毕'},finish_reason:'stop'}],usage};
      return new Response('data: '+JSON.stringify(data)+'\n\ndata: [DONE]\n\n',{status:200,headers:{'content-type':'text/event-stream'}});
    };
    const run=runtime.engine.startRun({text:'核对计量'},owner);
    assert.equal((await run.completion).status,'committed');
  }
  const rows=runtime.usageLedger.listAttempts();
  assert.deepEqual(rows.map(row=>[row.status,row.inputTokens,row.outputTokens]),[
    ['provider_reported',0,0],['unavailable',null,null],['provider_reported',7,null],['provider_reported',null,null]]);
  assert.equal(rows[3].reportedTotalTokens,123);
  const {totals}=runtime.usageLedger.summary();
  assert.equal(totals.totalTokens,130);
  assert.equal(totals.unreportedCount,1);
  assert.equal(totals.missingCount,3);
  assert.equal(runtime.usageLedger.aggregate({payload:{by:'model'}}).body.totals.tokens,130);
});

test('collaborators can read, write and deliver through scoped tools with no owner prompt, even under automatic review',async t=>{
  const seen = [], {runtime,project} = setup(t,[
    {tool:'read_project_file',args:{relPath:'brief.txt'}},
    {tool:'write_project_file',args:{relPath:'draft.txt',text:'草稿'}},
    {tool:'create_deliverable',args:{relPath:'result.txt',text:'成果'}},
    {tool:'write_project_file',args:{relPath:'../outside.txt',text:'越界'}},
    {tool:'create_deliverable',args:{relPath:'unsafe.txt',text:'token=synthetic-fixture'}},
    {text:'项目核对完成'},
  ],seen);
  const peer = new FakePeer(runtime);
  await peer.join('coordinate');
  runtime.workspaceStore.updateEmployee('steward',{sandbox:'workspace_write',reviewer:'auto_review'},owner);
  runtime.engine.subscribe(owner,event=>{
    if(event.type==='approval_required') void runtime.approvalGateway.decideApproval(event.approval.id,owner,'deny');
  });
  writeFileSync(join(project,'brief.txt'),'内部核对依据');
  const run = peer.send('核对资料并出稿');
  assert.equal((await run.completion).status,'committed');
  assert.match(JSON.stringify(seen[1]),/内部核对依据/);
  assert.ok(existsSync(join(project,'draft.txt')));
  assert.ok(existsSync(join(project,'deliverables','result.txt')));
  assert.equal(existsSync(join(project,'..','outside.txt')),false);
  assert.equal(existsSync(join(project,'deliverables','unsafe.txt')),false);
  assert.deepEqual(runtime.approvalGateway.listApprovals(),[]);
  assert.match(runtime.workspaceStore.visibleMessages('p',peer.actor).at(-1).text,/项目核对完成/);
});

test('a peer assignment reads only its own verified upload when original downloads are disabled',async t=>{
  const seen = [], steps=[], {runtime,project} = setup(t,steps,seen);
  const peer = new FakePeer(runtime);
  await peer.join('coordinate');
  const store = runtime.workspaceStore;
  await store.updateProject('p',{allowExternalDownload:false},owner);
  const audience = store.getProject('p').members.map(m=>m.principalId);
  const files = [];
  for (const [name,body] of [['peer.txt','来宾已上传'],['owner.txt','下载已禁用原文']]) {
    const path=join(project,'..',name);
    writeFileSync(path,body);
    files.push(await runtime.attachments.stage('p',{path},owner));
  }
  const [upload,other] = files;
  store.appendMessage({roomId:'p',text:'群资料',visibilityScope:'room_public',audience,attachments:[other]},owner);
  const trigger = store.appendMessage({roomId:'p',text:'请读取我的附件',visibilityScope:'room_public',authorPrincipalId:peer.principalId,audience,attachments:[upload]},owner);
  steps.push({tool:'read_chat_attachment',args:{attachmentId:upload.id}},
    {tool:'read_chat_attachment',args:{attachmentId:other.id}},{text:'核对完成'});
  const run = peer.send(trigger.text,{triggerMessageId:trigger.messageId});
  assert.equal((await run.completion).status,'committed');
  assert.match(JSON.stringify(seen[0]),/来宾已上传/);
  assert.match(JSON.stringify(seen[1].messages.at(-1)),/来宾已上传/);
  assert.ok(seen[2].messages.at(-1).isError);
  assert.doesNotMatch(JSON.stringify(seen),/下载已禁用原文/);
  assert.throws(()=>peer.send('伪造引用',{attachments:[other]}),{code:'auth/local-owner-required'});
});

test('only a verified image on a peer assignment is recognized, with live authorization through OCR',async t=>{
  const seen=[], started=Promise.withResolvers(), finish=Promise.withResolvers();
  let calls = 0;
  const {runtime} = setup(t,[],seen,{ocr:async()=>{
    calls++;
    if (calls===1) return '受派图片文字';
    started.resolve();
    return finish.promise;
  }});
  const peer = new FakePeer(runtime);
  await peer.join('coordinate');
  const store=runtime.workspaceStore;
  const audience=store.getProject('p').members.map(m=>m.principalId);
  const sendImage = async () => {
    const image = await runtime.attachments.stageBytes('p',{mime:'image/png',data:Buffer.from('89504e470d0a1a0a','hex')},owner);
    const trigger = store.appendMessage({roomId:'p',text:'',authorPrincipalId:peer.principalId,
      visibilityScope:'room_public',audience,attachments:[image]},owner);
    return runtime.engine.startGroupRuns({projectId:'p',employeeIds:['steward'],text:'',triggerMessageId:trigger.messageId},peer.actor).runs[0];
  };
  assert.equal((await (await sendImage()).completion).status,'committed');
  assert.match(JSON.stringify(seen[0]),/受派图片文字/);
  const run=await sendImage();
  await started.promise;
  await store.setProjectGrant('p',peer.principalId,{accessLevel:'read_only'},owner);
  finish.resolve('撤权后不可发送');
  assert.equal((await run.completion).status,'failed');
  assert.equal(seen.length,1);
  assert.doesNotMatch(JSON.stringify(store.listMessages('p')),/撤权后不可发送/);
});
