import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCrewLinkRuntime, createProviderBinding } from '../packages/runtime/index.mjs';

import { independentReview } from '../packages/runtime/operations.mjs';
import { capabilityTools } from '../packages/runtime/capability-tools.mjs';
import { reasoningOptionsForModel, normalizeReasoningEffort } from '../packages/shared/model-reasoning.js';

const owner = { kind: 'local-owner', callerId: 'owner' };
const pass = { allow: true, matchesTask: true, risk: 'low', confidence: 0.98 };
const verdict = JSON.stringify(pass);

function completion(content, finish_reason = 'stop') {
  const chunk = { id: '1', choices: [{ index: 0, delta: { content }, finish_reason }] };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-provider-review-'));
  const requests = [], replies = [];
  const fetchFn = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return replies.shift() ?? completion('已阅');
  };
  const runtime = createCrewLinkRuntime({dataDir,fetchFn});
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  runtime.initialize(owner);
  const store = runtime.workspaceStore;
  const account = store.saveProviderAccount({ vendor: 'magpie', label: 'sk-hidden-label', manualModels: ['writer', 'auto/reviewer-v1'] }, owner);
  store.setDefaultModelConfig({ providerAccountId: account.id, modelId: 'writer', reasoningEffort: 'off' }, owner);
  store.updateEmployee('steward', { persona: '独特的编辑岗位', sandbox:'workspace_write', reviewer:'auto_review' }, owner);
  const reviewer = { providerAccountId: account.id, modelId: 'auto/reviewer-v1' };
  runtime.audit.configure({ reviewer }, owner);
  store.createProject({ includeSteward:true, id: 'p', name: '审批测试' }, owner);
  const workspace = store.getProject('p').localDir;
  const {runId} = runtime.runLedger.recordAccepted({roomId:'p',triggerMessageId:'trigger',employeePrincipalId:'local:steward'});
  runtime.runLedger.markRunning(runId);
  const ctx={employeeId:'steward',actor:owner,roomId:'p',projectId:'p',ownerTask:'内部任务内容',readPublicMaterial:true,runId};
  const services = {
    store, external:false, canChange:true, ledger:runtime.runLedger, audit:runtime.audit, approvals:runtime.approvalGateway,
    reviewOperation:independentReview({audit:runtime.audit,workspaceStore:store,providerRegistry:runtime.providerRegistry,fetchFn}),
    authorize(){},activity(){},event(event){
      if(event.type==='approval_required') void runtime.approvalGateway.decideApproval(event.approval.id,owner,
        event.approval.resource.includes('low_confidence') ? 'approve_once' : 'deny');
    },
  };
  const call = (name,args,id)=>capabilityTools(ctx,services).find(t=>t.name===name).execute(id,args);
  const write = path=>call('write_local_file',{path,content:'仅供写入的内容'},'private-call-'+path);
  return { dataDir, runtime, workspace, requests, replies, reviewer, write, ctx, call };
}

test('Pi HTTP context overflow gets one smaller request with the same current question, tools and rules', async t => {
  const {runtime, requests, replies} = fixture(t);
  const roomId = 'private:local-owner:owner:steward';
  for (let i=0; i<10; i++) runtime.workspaceStore.appendMessage({
    roomId, text:'较早记录'.repeat(200) + i, visibilityScope:'room_public', audience:['local-owner:owner','local:steward'],
  }, owner);
  runtime.knowledge.save({scope:'personal',title:'格式',text:'报价使用人民币。'}, owner);
  replies.push(Response.json({error:{code:'context_length_exceeded', message:"This model's maximum context length is 8192 tokens."}}, {status:400}),
    completion('缩短后已处理'));
  const run = runtime.engine.startRun({text:'最新问题'}, owner);
  assert.equal((await run.completion).status, 'committed');
  assert.equal(requests.length, 2);
  assert.ok(JSON.stringify(requests[1].messages).length < JSON.stringify(requests[0].messages).length);
  assert.deepEqual(requests[1].messages.at(-1), requests[0].messages.at(-1));
  assert.deepEqual(requests[1].tools, requests[0].tools);
  assert.match(requests[1].messages[0].content, /报价使用人民币/);
  assert.deepEqual(runtime.usageLedger.listAttempts({runId:run.runId}).map(row=>row.outcome), ['failed','succeeded']);
});

test('reviewer uses editable rules, retains the verdict contract and restores built-ins', async t => {
  const {runtime, requests, replies, write} = fixture(t);
  const {defaultRules, fixedRules} = runtime.audit.metrics(owner);
  runtime.audit.configure({reviewerPrompt:'仅核准测试周报。'},owner);
  replies.push(completion(verdict), completion(verdict));
  await write('周报甲.md');
  assert.equal(requests[0].messages[0].content, '仅核准测试周报。' + fixedRules.reviewerPrompt);
  runtime.audit.configure({reviewerPrompt:''},owner);
  await write('周报乙.md');
  assert.equal(requests[1].messages[0].content, defaultRules.reviewerPrompt + fixedRules.reviewerPrompt);
  assert.doesNotMatch(runtime.audit.summary(owner),/仅核准/);
});

test('Pi provider serializes exactly one system role for chat, forked discussion, smart review and mixed input', async t => {
  const { runtime, requests, replies, write } = fixture(t);
  const run = runtime.engine.startRun({ text: '请读一下' }, owner);
  assert.equal((await run.completion).status, 'committed');
  const roomId = 'private:local-owner:owner:steward';
  const [original] = runtime.workspaceStore.listMessages(roomId);
  assert.equal(await runtime.engine.discuss({ roomId, employeeId: 'steward', text: '另谈', history: [],
    messageIds: [original.messageId] }, owner), '已阅');
  replies.push(completion(verdict));
  await write('周报.md');
  const binding = createProviderBinding({ vendor: 'magpie', modelId: 'writer' });
  const mixed = binding.streamFn(binding.model, { systemPrompt: '唯一指令', messages: [
    { role: 'system', content: [{ type: 'text', text: '唯一指令' }], timestamp: 0 }, { role: 'user', content: '读稿', timestamp: 1 },
  ], tools: [{ name: 'inspect', description: '查看', parameters: { type: 'object', properties: {} } }] },
  { fetch: async (_, init) => { requests.push(JSON.parse(init.body)); return completion('已阅'); } });
  await mixed.result();
  assert.equal(requests.length, 4);
  for (const body of requests) assert.deepEqual(body.messages.map(m => m.role), ['system', 'user']);
  const [chat, discussion, review, explicit] = requests;
  assert.match(chat.messages[0].content, /独特的编辑岗位/);
  assert.ok(chat.tools.some(tool => tool.function.name === 'read_skill'));
  assert.match(discussion.messages[0].content, /独特的编辑岗位.*先说结论。像跟同事说话一样.*\n这是独立讨论/s);
  for (const request of [chat, discussion]) assert.equal(request.messages[0].content.split('群里交接只发').length, 2);
  assert.doesNotMatch(review.messages[0].content, /群里交接只发/);
  assert.match(review.messages[0].content, /独立审批员.*matchesTask/);
  assert.equal(review.model, 'auto/reviewer-v1');
  for (const field of ['max_tokens', 'max_completion_tokens', 'thinking_token_budget']) assert.ok(!Object.hasOwn(review, field));
  assert.equal(discussion.tools?.length ?? 0, 0);
  assert.equal(review.tools?.length ?? 0, 0);
  assert.equal(explicit.messages[0].content, '唯一指令');
  assert.deepEqual(explicit.tools.map(t => t.function.name), ['inspect']);
});

test('U-169 · 同一模型独立代审，无历史或工具，高置信度低风险操作自动放行', async t => {
  const {runtime,replies,requests,reviewer,write,workspace}=fixture(t);
  runtime.audit.configure({reviewer:{...reviewer,modelId:'writer'}},owner);
  for (const [name,patch] of [['通过',{}],['高风险',{risk:'high'}],['证据不足',{confidence:0.79}]]) {
    replies.push(completion(JSON.stringify({...pass,...patch})));
    const result=await write(name+'.md');
    assert.equal(result.details.status,name==='通过'?'succeeded':'denied');
    assert.equal(existsSync(join(workspace,name+'.md')),name==='通过');
  }
  assert.equal(requests.length,3);
  for (const request of requests) {
    assert.equal(request.model,'writer');
    assert.equal(request.tools?.length ?? 0,0);
    assert.deepEqual(request.messages.map(m=>m.role),['system','user']);
    assert.match(request.messages[0].content,/独立审批员/);
    assert.doesNotMatch(JSON.stringify(request),/独特的编辑岗位/);
    const input=JSON.parse(request.messages[1].content);
    assert.equal(input.tool,'write_local_file');
    assert.equal(input.args.content,'仅供写入的内容');
    assert.equal(input.scoped,true);
  }
  const receipts=runtime.audit.query({employeeId:'steward'},owner).filter(row=>row.kind==='smart_review');
  assert.deepEqual(receipts.map(row=>row.reasonCode).sort(),['allowed','denied','low_confidence']);
});

test('each decision has one sanitized review receipt, including non-calls and human fallback retries', async t => {
  const { runtime, dataDir, replies, reviewer, workspace, write, requests } = fixture(t);
  const cases = [
    ['allowed', completion(verdict)], ['denied', completion(JSON.stringify({ ...pass, allow: false }))],
    ['invalid_format', completion('内部任务内容')], ['truncated', completion(verdict, 'length')],
    ['low_confidence', completion(JSON.stringify({ ...pass, confidence: 0.79 }))],
    ['provider_error', new Response('sk-private-upstream', { status: 400 })],
    ['unconfigured'], ['timeout'],
  ];
  for (const [reasonCode, response] of cases) {
    const relPath = reasonCode + (reasonCode === 'allowed' ? '.js' : '.md');
    runtime.audit.configure({ reviewer: reasonCode === 'unconfigured' ? null : reviewer }, owner);
    if (response) replies.push(response);
    if (reasonCode === 'timeout') t.mock.method(runtime.providerRegistry, 'createBinding', () => {
      throw new DOMException('sk-hidden', 'TimeoutError');
    });
    const result = await write(relPath);
    const success = ['allowed','low_confidence'].includes(reasonCode);
    assert.equal(result.details.status,success?'succeeded':'denied');
    assert.equal(existsSync(join(workspace,relPath)),success);
    const events = runtime.audit.query({projectId:'p',employeeId:'steward'},owner).filter(r=>r.kind==='smart_review' && r.reasonCode===reasonCode);
    assert.equal(events.length,1);
    const [row] = events;
    assert.equal(row.reasonCode, reasonCode);
    assert.equal(row.status, ['allowed', 'denied'].includes(reasonCode) ? reasonCode : 'escalated');
    assert.ok(Number.isSafeInteger(row.durationMs) && row.durationMs >= 0);
    assert.match(row.callId, /^[0-9a-f]{16}$/);
    assert.equal(row.reviewerModel, reasonCode === 'unconfigured' ? '' : reviewer.modelId);
    if (reasonCode !== 'unconfigured') assert.match(row.reviewerProvider, /^[0-9a-f]{16}$/);
  }
  assert.equal(requests.length, 6);
  runtime.audit.record({ kind: 'smart_review', status: 'escalated', reasonCode: 'raw private reason', reviewerModel: 'sk-private-model',
    reviewerProvider: '/Users/private/path', callId: 'private-call', target: '/Users/private/path' });
  const diagnostics = join(dataDir, 'diagnostics');
  const logs = readdirSync(diagnostics).map(name => readFileSync(join(diagnostics, name), 'utf8')).join('');
  const output = logs + JSON.stringify(runtime.audit.query({}, owner));
  assert.doesNotMatch(output, /内部任务内容|仅供写入的内容|private-call|sk-|独立审批员|\/Users\/|raw private reason/);
  assert.equal(output.includes(reviewer.providerAccountId), false);
});

test('reasoning choices follow model families and normalize stale choices after a switch', () => {
  for (const [models, expected] of [
    [['openai/gpt-5.2', 'gpt-6', 'codex-mini', 'o1', 'o3-mini', 'o4', 'claude-opus-4', 'gemini-3-pro', 'gemini-4-ultra'], ['off','none','low','medium','high','xhigh']],
    [['claude-3.7-sonnet', 'claude-3-7-sonnet', 'claude-sonnet-4-5', 'gemini-2.5-flash'], ['off','none','low','medium','high']],
    [['deepseek-reasoner', 'deepseek-ai/DeepSeek-R1-0528', 'deepseek-v3.2'], ['off','on','none']],
    [['gpt-4o', 'gpt-4o-mini', 'gpt-3.5-turbo', 'deepseek-chat', 'qwen-turbo'], ['off']],
  ]) for (const model of models) {
    const { supported, options } = reasoningOptionsForModel(model, 'openai-compatible');
    assert.equal(supported, expected.length > 1, model);
    assert.deepEqual(options.map(option => option.value), expected, model);
    for (const value of ['off','default','on','none','low','medium','high','xhigh','unknown']) {
      assert.equal(normalizeReasoningEffort(value, model), expected.includes(value) ? value : 'off', model + '/' + value);
    }
  }
});

test('V4 defaults to three levels, while each account can declare a different ordered list for the same ID', () => {
  const id = 'auto/deepseek-v4.1-flash';
  for (const model of ['deepseek-v4-flash', id, 'gateway/deepseek/DeepSeek-V4.2']) {
    assert.deepEqual(reasoningOptionsForModel(model).options.map(x => x.value), ['off', 'none', 'low', 'high', 'max']);
    assert.equal(normalizeReasoningEffort('on', model), 'high');
  }
  const account = { reasoningLevelsByModel: { [id]: ['medium', 'high', 'xhigh'] } };
  assert.deepEqual(reasoningOptionsForModel(id, account).options.map(x => x.label), ['默认（由模型决定）', '关闭思考', '均衡', '深度', '极高']);
  assert.equal(normalizeReasoningEffort('max', id, account), 'off');
  assert.equal(normalizeReasoningEffort('max', id), 'max');
});

test('Pi serialization preserves opt-out, extended and binary choices without introducing output caps', async () => {
  for (const [modelId, reasoningEffort, expected, thinking] of [
    ['gpt-5', 'xhigh', 'xhigh'], ['gpt-6', 'none', 'none'], ['o3-mini', 'off'],
    ['gpt-4o', 'high'], ['deepseek-v4', 'on', 'high'], ['auto/deepseek-v4.1-flash', 'max', 'max'],
    ['auto/deepseek-v4.1-flash', 'none', 'none'], ['deepseek-v3.2', 'on', undefined, 'enabled'],
    ['deepseek-reasoner', 'none', undefined, 'disabled'], ['deepseek-r1', 'off'],
  ]) {
    const binding = createProviderBinding({ vendor: 'magpie', modelId, reasoningEffort });
    let body;
    const stream = binding.streamFn(binding.model, { messages: [{ role: 'user', content: '测试', timestamp: 1 }] }, {
      fetch: async (_, init) => { body = JSON.parse(init.body); return completion('收到'); },
    });
    await stream.result();
    assert.ok(body, modelId);
    assert.equal(body.reasoning_effort, expected, modelId);
    assert.equal(body.thinking?.type, thinking, modelId);
    for (const key of ['max_tokens', 'max_completion_tokens', 'thinking_token_budget']) assert.ok(!(key in body), key);
  }
});

test('native and routed reasoning payloads use their protocol fields and retain explicitly configured output limits', async () => {
  for (const [vendor, modelId, reasoningEffort, expected] of [
    ['anthropic', 'claude-opus-4-7', 'xhigh', { output_config: { effort: 'xhigh' } }],
    ['anthropic', 'claude-sonnet-4', 'none', { thinking: { type: 'disabled' } }],
    ['openrouter', 'openai/gpt-5', 'xhigh', { reasoning: { effort: 'xhigh' } }],
    ['openrouter', 'deepseek/deepseek-r1', 'none', { reasoning: { enabled: false } }],
  ]) {
    const binding = createProviderBinding({ vendor, modelId, reasoningEffort, maxTokens: 8192 });
    let payload;
    const stream = binding.streamFn(binding.model, { messages: [{ role: 'user', content: '测试', timestamp: 1 }] }, {
      apiKey: 'local-fixture', maxRetries: 0, fetch: async () => completion('收到'),
      onPayload: params => { payload = params; },
    });
    await stream.result();
    assert.ok(payload, modelId);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(payload[key], value, modelId);
    assert.equal(payload.max_tokens ?? payload.max_completion_tokens, 8192);
    assert.equal(payload.thinking?.budget_tokens, undefined);
  }
});

test('smart review tolerates one JSON fence and explanations, never trusts invalid core fields or overrides',async t=>{
  const {runtime,replies,write}=fixture(t);
  const wrap=data=>'```json\n'+JSON.stringify(data)+'\n```';
  replies.push(completion(wrap({...pass,reason:'补充说明',reviewerId:'ignored',reasonCode:'denied'})));
  assert.equal((await write('通过.md')).details.status,'succeeded');
  for (const [i,patch] of [{allow:'true'},{matchesTask:false},{risk:'high'},{confidence:1.2},{confidence:undefined}].entries()) {
    replies.push(completion(wrap({...pass,...patch,reasonCode:'allowed'})));
    assert.equal((await write('拒绝'+i+'.md')).details.status,'denied');
  }
  assert.doesNotMatch(JSON.stringify(runtime.audit.query({},owner)),/补充说明/);
});

test('review times out after sixty seconds and cancels the provider call without retry',async t=>{
  const {reviewDecision}=await import('../packages/runtime/operation-review.mjs');
  t.mock.timers.enable({apis:['setTimeout']});
  const signals = [];
  const result=reviewDecision(input=>{ signals.push(input.signal); return new Promise(()=>{}); },{employeeId:'a'});
  t.mock.timers.tick(59999);
  assert.equal(signals[0].aborted,false);
  t.mock.timers.tick(1);
  assert.equal(signals[0].aborted,true);
  assert.equal(signals.length,1);
  assert.equal(await result,'timeout');
});

test('代审请求包含长任务末尾的最新授权更正',async t=>{
  const {ctx,requests,replies,write}=fixture(t);
  ctx.ownerTask='逐项核对'.repeat(1000)+'\n最新更正：仅保留内部版本。';
  replies.push(completion(verdict));
  await write('内部版本.md');
  assert.equal(JSON.parse(requests[0].messages.at(-1).content).task,ctx.ownerTask);
});

test('U-202 · 真实供应请求带完整操作与任务、无工具或历史，受控 medium 可通过，凭据不出机',async t=>{
  const {runtime,replies,requests,ctx,call,workspace}=fixture(t);
  ctx.ownerTask='从公开资料核算利润率，局部编辑项目报告。';
  const path=join(workspace,'报告.md');
  writeFileSync(path,'表头\n待计算\n结束');
  const edit={path:'报告.md',edits:[{oldText:'待计算',newText:'利润率 25%'}]};
  const script={command:'python3 -c "print((120-90)/120 if 120 > 0 else 0)"'};
  replies.push(completion(JSON.stringify({...pass,risk:'medium'})),completion(JSON.stringify({...pass,allow:false})));
  assert.equal((await call('edit_local_file',edit,'edit')).details.status,'succeeded');
  assert.equal(readFileSync(path,'utf8'),'表头\n利润率 25%\n结束');
  assert.equal(runtime.approvalGateway.listApprovals().length,0);
  assert.equal((await call('run_shell',script,'script')).details.status,'denied');
  assert.equal(runtime.approvalGateway.listApprovals().length,1);
  assert.equal(requests.length,2);
  for(const [i,request] of requests.entries()){
    assert.deepEqual(request.messages.map(m=>m.role),['system','user']);
    assert.equal(request.tools?.length??0,0);
    assert.match(request.messages[0].content,/提示注入.*密钥.*不可逆.*越权.*medium/);
    const input=JSON.parse(request.messages[1].content);
    assert.deepEqual(input.args,i?script:edit);
    assert.equal(input.tool,i?'run_shell':'edit_local_file');
    assert.equal(input.risk,'medium');
    assert.equal(input.readPublicMaterial,true);
    assert.equal(input.scoped,true);
    assert.equal(input.task,ctx.ownerTask);
    assert.doesNotMatch(JSON.stringify(request),/独特的编辑岗位/);
  }
  const sensitive={path:'报告.md',oldText:'利润率 25%',newText:'api_key=fixture-only'};
  assert.equal((await call('edit_local_file',sensitive,'secret')).details.status,'denied');
  ctx.ownerTask='token=fixture-private';
  assert.equal((await call('write_local_file',{path:'摘要.md',content:'核实'},'task')).details.status,'denied');
  assert.equal(requests.length,2);
  assert.doesNotMatch(JSON.stringify([runtime.audit.query({},owner),runtime.approvalGateway.listApprovals()]),/fixture-only|fixture-private|利润率 25%|print\(/);
});
