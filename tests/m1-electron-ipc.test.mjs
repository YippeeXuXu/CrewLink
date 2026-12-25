import { systemPublicGet } from '../packages/runtime/capability-web.mjs';
import { protectWindow } from '../electron/release-window.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { basename, resolve } from 'node:path';
import { installMeetingPermissions } from '../electron/meeting-permissions.mjs';
import { meetingCapture } from '../electron/meeting-capture.mjs';
import { resolveActiveDirectory } from '../electron/profile-routes.mjs';
import { build } from 'esbuild';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { DocWorkerHost } from '../electron/doc-worker-host.mjs';
import { SecretService } from '../electron/secret-service.mjs';
import { IpcRouter, DESKTOP_SCHEMAS, registerDesktopRoutes, assertHttpsUrl, validateDevOrigin, assertTrustedSender } from '../electron/ipc-router.mjs';
import { createDesktopService, DESKTOP_ACTOR } from '../electron/desktop-service.mjs';
import { employeeRole, shouldSendOnEnter, usageLabel } from '../apps/desktop/presentation.js';

const trust = { fileUrl: 'file:///controlled/renderer/index.html', webContentsId: 99 };
const event = () => { const frame = { url: trust.fileUrl, parent: null }; return { senderFrame: frame, sender: { id: 99, mainFrame: frame } }; };
const usage = { input: 11, output: 7, cacheRead: 3, cacheWrite: 0, totalTokens: 21, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const providerInput = { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', models: { default: 'deepseek-chat', reasoning: 'deepseek-reasoner', fast: 'deepseek-chat' } };
function encryptedBackend() {
  const key = randomBytes(32);
  return { isEncryptionAvailable: () => true,
    encryptString(value) { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); const data = Buffer.concat([cipher.update(value), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), data]); },
    decryptString(data) { const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); cipher.setAuthTag(data.subarray(12, 28)); return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString(); },
  };
}
function scriptedStream(steps, observed) {
  return (model, context, options) => {
    const step = steps.shift() ?? { text: '已完成' }, stream = new AssistantMessageEventStream();
    observed.push({ model, context, key: options.apiKey });
    const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage, timestamp: Date.now(), stopReason: step.tool ? 'toolUse' : 'stop' };
    queueMicrotask(async () => {
      step.started?.();
      if (step.gate) await step.gate;
      if (step.wait && !options.signal.aborted) await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      if (options.signal.aborted) { message.stopReason = 'aborted'; stream.push({ type: 'error', reason: 'aborted', error: message }); return; }
      stream.push({ type: 'start', partial: message });
      for (const [type, value] of [['thinking', '核对本机资料'], ['text', step.text ?? '正在处理']]) {
        const index = message.content.length;
        message.content.push({ type, [type]: '' });
        stream.push({ type: `${type}_start`, contentIndex: index, partial: message });
        const chunks = type === 'text' ? step.chunks ?? [value] : step.thinkingChunks ?? [value];
        for (const delta of chunks) {
          message.content[index][type] += delta;
          stream.push({ type: `${type}_delta`, contentIndex: index, delta, partial: message });
        }
        stream.push({ type: `${type}_end`, contentIndex: index, content: value, partial: message });
      }
      if (step.tool) {
        const toolCall = { type: 'toolCall', id: `call-${observed.length}`, name: step.tool, arguments: step.args ?? {} };
        const index = message.content.length; message.content.push(toolCall);
        stream.push({ type: 'toolcall_start', contentIndex: index, partial: message });
        stream.push({ type: 'toolcall_end', contentIndex: index, toolCall, partial: message });
      }
      stream.push({ type: 'done', reason: message.stopReason, message });
    });
    return stream;
  };
}
async function configureModel(invoke, apiKey) {
  const id = (await invoke('runtime:bootstrap')).defaultModelConfig.providerAccountId;
  const account = await invoke('provider:saveAccount', { ...(id && {id}), vendor:providerInput.provider, baseUrl:providerInput.baseUrl,
    manualModels:Object.values(providerInput.models), ...(apiKey && {apiKey}) });
  await invoke('defaultModel:save', {providerAccountId:account.id,modelId:providerInput.models.default,reasoningEffort:'off'});
  return account;
}
async function setup(t) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-m1-ipc-'))), backend = encryptedBackend();
  const secretService = new SecretService({ filePath: join(dataDir, 'secrets.json'), backend });
  // RSS enforcement is covered by M0; inject its OS sampler here so IPC tests also run in sandboxes denying ps.
  const worker = new DocWorkerHost({ sampleRss: async () => 1024 }), parses = [], parse = worker.parse.bind(worker);
  worker.parse = input => { parses.push(input.kind); return parse(input); };
  const steps = [], observed = [], streamFn = scriptedStream(steps, observed);
  const runtime = createCrewLinkRuntime({ dataDir, secretService, docWorkerHost: worker, streamFn, fetchFn: async () => { throw new Error('Discovery offline in test'); } });
  const copied = [], opened = [], service = createDesktopService({ runtime, secretService, dataDir, partnerLoopback: true, docWorkerHost: worker, writeClipboard: text => copied.push(text), openPath: async path => { opened.push(path); return ''; } });
  const router = registerDesktopRoutes(new IpcRouter(trust), service), events = [];
  const unsubscribe = service.subscribe(e => events.push(e));
  const invoke = (channel, payload = {}, sender = event()) => router.dispatch(`crewlink:${channel}`, sender, payload);
  let shutdown;
  const close = () => shutdown ??= (async () => { unsubscribe(); await service.close(); await runtime.close(); })();
  t.after(async () => { await close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { close, dataDir, backend, secretService, worker, runtime, service, router, invoke, events, steps, observed, parses, opened, copied };
}
async function finished(runtime, runId) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const run = runtime.runLedger.getRun(runId);
    if (!['accepted', 'running'].includes(run.status)) return run;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Run did not finish');
}

async function pendingApproval(runtime) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const pending = runtime.approvalGateway.listApprovals().find(item => item.status === 'pending');
    if (pending) return pending;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('No pending approval');
}

test('U-135 · workbench and device edits share a grant without changing other guests or local previews', async t => {
  const host = await setup(t), guest = await setup(t), other = await setup(t);
  const { id: projectId } = await host.invoke('project:create', { name: '发起方', includeSteward: true });
  const invite = await host.invoke('partner:invite', { projectId, employeeIds: [], allowEmployees: true,
    expiresAt: Date.now() + 60000, maxUses: 2, access: 'participate' });
  for (const side of [guest, other]) {
    const project = await side.invoke('project:create', { name: '加入方', includeSteward: true });
    await side.invoke('partner:join', { projectId: project.id, employeeIds: ['steward'], code: invite.code, allowEmployees: true });
  }
  const state = await guest.invoke('partner:state'), id = state.links[0].id;
  const human = 'human:' + state.nodeId, employee = 'peer:' + state.nodeId + ':steward';
  const hostLink = (await host.invoke('partner:state')).links.find(link => link.nodeId === state.nodeId);
  const check = async access => {
    const project = await host.invoke('project:read', { projectId });
    for (const principal of [human, employee]) {
      assert.equal(project.grants[principal].accessLevel, access);
      assert.equal(host.runtime.workspaceStore.capabilities(projectId, principal).canInvokeEmployees, access === 'coordinate');
    }
    const current = await host.invoke('partner:state');
    assert.equal(current.links.find(link => link.id === hostLink.id).access, access);
    assert.equal(current.links.find(link => link.id !== hostLink.id).access, 'coordinate');
    assert.equal(current.invites[0].access, 'coordinate');
    await guest.invoke('partner:sync', { id });
    const [remote] = (await guest.invoke('partner:state')).links;
    assert.equal(remote.access, access);
    assert.equal(remote.canAssign, access === 'coordinate');
    assert.deepEqual(remote.assigners.map(item => item.id), access === 'coordinate' ? ['steward'] : []);
  };
  const workbench = (principalId, accessLevel) => host.invoke('project:setExternalPolicy', { projectId, principalId, accessLevel });
  const device = access => host.invoke('partner:updateAccess', { linkId: hostLink.id, access });
  assert.equal((await workbench(human, 'coordinate')).grants[employee].accessLevel, 'coordinate');
  await check('coordinate');
  await device('read_only');
  await check('read_only');
  await assert.rejects(guest.invoke('partner:assign', { id, text: '降档后不能安排', employeeIds: ['steward'] }), { code: 'partner/denied' });
  await device('coordinate');
  await check('coordinate');
  await workbench(employee, 'participate');
  await check('coordinate');

  const local = await host.invoke('link:createInvite', { kind: 'project_group', projectId, accessLevel: 'read_only' });
  const preview = await host.invoke('link:joinByCode', { inviteCode: local.inviteCode, broughtEmployeeIds: ['steward'] });
  const updated = await workbench('human:' + preview.peerNodeId, 'coordinate');
  assert.equal(updated.grants['peer:' + preview.peerNodeId + ':steward'].accessLevel, 'coordinate');
  const joined = (await host.invoke('runtime:bootstrap')).joinedLinks.find(link => link.id === preview.id);
  assert.equal(joined.connectionStatus, 'local_preview');
  assert.equal(joined.accessLevel, 'coordinate');
  await check('coordinate');
  const group = await host.invoke('partner:updateAccess', { inviteId: invite.id, access: 'read_only' });
  assert.deepEqual(group.links.map(link => link.access), ['read_only', 'read_only']);
  assert.equal(group.invites[0].access, 'read_only');
});

test('U-135 · only enrolled, permitted and active project employees can send an assignment', async t => {
  const host = await setup(t), guest = await setup(t);
  const project = await host.invoke('project:create', { name: '发起方', includeSteward: true });
  const { id: projectId } = await guest.invoke('project:create', { name: '加入方', includeSteward: true });
  const { id: employeeId } = await guest.invoke('employee:create', { name: '联络员' });
  await guest.invoke('project:addMember', { projectId, employeeId });
  const link = async allowEmployees => {
    const { code } = await host.invoke('partner:invite', { projectId: project.id, employeeIds: [], allowEmployees,
      expiresAt: Date.now() + 60000, maxUses: 1, access: 'coordinate' });
    return (await guest.invoke('partner:join', { projectId, code, employeeIds: [employeeId], allowEmployees: true })).id;
  };
  const assigners = async () => (await guest.invoke('partner:state')).links[0].assigners.map(item => item.id);
  const denied = (id, sender) => assert.rejects(guest.invoke('partner:assign', {
    id, employeeId: sender, text: '不应执行', employeeIds: ['steward'],
  }), { code: 'partner/denied' });
  const blocked = await link(false);
  assert.deepEqual(await assigners(), []);
  await denied(blocked, employeeId);
  await guest.invoke('partner:remove', { id: blocked });
  const id = await link(true);
  assert.deepEqual(await assigners(), [employeeId]);
  await denied(id, 'steward');
  guest.runtime.workspaceStore.updateEmployee(employeeId, { status: 'disabled' }, DESKTOP_ACTOR);
  assert.deepEqual(await assigners(), []);
  await denied(id, employeeId);
  guest.runtime.workspaceStore.updateEmployee(employeeId, { status: 'active' }, DESKTOP_ACTOR);
  await guest.invoke('project:removeMember', { projectId, employeeId });
  assert.deepEqual(await assigners(), []);
  await denied(id, employeeId);
  assert.equal(host.observed.length, 0);
});

test('model rule settings accept only bounded prompts and a boolean switch, with independent reset', async t => {
  const { invoke } = await setup(t);
  const save = patch => invoke('operations:configure', patch);
  const read = () => invoke('operations:device');
  assert.equal((await read()).helpersEnabled, false);
  for (const patch of [{helpersEnabled:'true'}, {helperPrompt:'字'.repeat(4001)}, {reviewerPrompt:'字'.repeat(4001)}, {fixedRules:{}}])
    await assert.rejects(save(patch), {code:'ipc/invalid-payload'});
  await save({helpersEnabled:true, helperPrompt:'只写初稿。', reviewerPrompt:'逐项核对。'});
  await save({reviewerPrompt:''});
  const current = await read();
  assert.equal(current.helpersEnabled, true);
  assert.equal(current.helperPrompt, '只写初稿。');
  assert.equal(current.reviewerPrompt, '');
  assert.ok(current.defaultRules.reviewerPrompt.includes('独立审批员'));
  assert.ok(current.fixedRules.helperPrompt.includes('不可执行操作'));
});

test('revokeAllGrants orders all projects, preserves one-shot permissions and records only the count', async t => {
  const {runtime,invoke} = await setup(t);
  const gateway = runtime.approvalGateway;
  const decide = (projectId,decision) => {
    const request = gateway.requestApproval({projectId,operation:'file_delivery',resource:'private-report.txt'},DESKTOP_ACTOR);
    return invoke('approval:decide',{approvalId:request.id,decision});
  };
  const once = await decide('once','approve_once');
  await decide('p1','approve_project');
  assert.throws(()=>gateway.revokeAllGrants({kind:'local-employee',employeeId:'worker',callerId:'run'}),{code:'auth/local-owner-required'});
  await assert.rejects(invoke('approval:revokeAllGrants',{projectId:'p1'}),{code:'ipc/invalid-payload'});
  const queued = decide('p2','approve_project');
  const revoke = invoke('approval:revokeAllGrants');
  await queued;
  assert.deepEqual(await revoke,{revokedCount:2});
  assert.deepEqual((await invoke('approval:listGrants')).map(item=>item.id),[once.grant.id]);
  const [receipt] = runtime.audit.query({},DESKTOP_ACTOR);
  assert.equal(receipt.action,'revoke_all_grants');
  assert.equal(receipt.revokedCount,2);
  assert.doesNotMatch(JSON.stringify(receipt),/private-report|p1|p2/);
  assert.deepEqual(await invoke('approval:revokeAllGrants'),{revokedCount:0});
});

test('native clipboard route validates UTF-8 size and only writes from the trusted frame', async t => {
  const { invoke, copied } = await setup(t);
  await invoke('clipboard:writeText', { text: '消息内容' });
  await invoke('clipboard:writeText', { text: '' });
  await invoke('clipboard:writeText', { text: 'x'.repeat(1024 * 1024) });
  assert.deepEqual(copied.slice(0, 2), ['消息内容', '']);
  for (const text of [false, null, 'x'.repeat(1024 * 1024 + 1), '中'.repeat(350000)]) await assert.rejects(invoke('clipboard:writeText', { text }), { code: 'ipc/invalid-payload' });
  const foreign = event(); foreign.sender.id = 1;
  await assert.rejects(invoke('clipboard:writeText', { text: 'forged' }, foreign), { code: 'ipc/untrusted-sender' });
  assert.equal(copied.length, 3);
});

test('desktop IPC end-to-end: encrypted key, Office deliverables, Pi stream, approvals, usage and archive', async t => {
  const { invoke, runtime, dataDir, events, steps, observed, parses, opened } = await setup(t);
  const secret = 'm1-test-key-never-return-plaintext';
  const bootstrap = await invoke('runtime:bootstrap');
  assert.deepEqual(bootstrap.providerAccounts, []);
  assert.equal('provider' in bootstrap, false);
  assert.equal(bootstrap.employees.find(e => e.id === 'steward').role, '公司总管');
  assert.equal(Object.hasOwn(bootstrap.employees.find(e => e.id === 'steward'), 'department'), false);
  assert.equal(bootstrap.nodeIdentity.algorithm, 'Ed25519'); assert.match(bootstrap.nodeIdentity.nodeId, /^[a-f0-9]{64}$/);
  assert.ok(bootstrap.mcpCatalog.length > 5); assert.ok(bootstrap.templates.length > 3);
  const saved = await configureModel(invoke,secret);
  assert.equal(saved.hasApiKey, true); assert.equal(JSON.stringify(saved).includes(secret), false);
  assert.equal(readFileSync(join(dataDir, 'secrets.json'), 'utf8').includes(secret), false);
  const employee = await invoke('employee:create', { name: '写作同事', role: '编辑', modelTier: 'reasoning', persona: '技能 missing-guide' });
  assert.equal(employee.skillWarnings[0].reason, 'missing');
  assert.deepEqual((await invoke('runtime:bootstrap')).employees.find(row => row.id === employee.id).skillWarnings, employee.skillWarnings);
  assert.equal(employee.modelId, 'deepseek-reasoner');
  await invoke('employee:update', { employeeId: employee.id, patch: { avatarPreset: 'designer', avatarTone: 'rose' } });
  const project = await invoke('project:create', { name: '桌面集成实测' });
  assert.equal(project.ownerPrincipalId, 'local-owner:owner');
  await invoke('project:addMember', { projectId: project.id, employeeId: employee.id });
  await invoke('project:updateMemberRole', { projectId: project.id, employeeId: employee.id, role: 'coordinator' });
  for (const [ext, text] of [['docx', '交付正文\n第二段'], ['xlsx', '项目\t金额\n收入\t100'], ['txt', '只读文本预览']]) {
    const before = parses.length;
    const generation = ext === 'txt' ? [] : ['write-office-text', 'parse-' + ext];
    const file = await invoke('project:createDeliverable', { projectId: project.id, relPath: `中文交付.${ext}`, text, uploadId: `upload-${ext}` });
    assert.deepEqual(parses.slice(before), generation, 'Office generation and validation precede the commit receipt');
    assert.equal(file.status, 'committed'); assert.equal(file.relPath, `deliverables/中文交付.${ext}`);
    const read = await invoke('project:readFile', { projectId: project.id, relPath: file.relPath });
    assert.ok(read.text.includes(text.split('\n')[0].split('\t')[0])); assert.equal(read.visibilityScope, 'file_read_required');
    if (ext === 'xlsx') await new Promise(resolve => setTimeout(resolve, 1100));
    const retry = await invoke('project:createDeliverable', { projectId: project.id, relPath: `中文交付.${ext}`, text, uploadId: `upload-${ext}` });
    assert.equal(retry.deduplicated, true);
    assert.deepEqual(parses.slice(before), ext === 'txt' ? [] : [...generation, 'parse-' + ext, ...generation]);
  }
  const files = await invoke('project:listFiles', { projectId: project.id }); assert.equal(files.filter(x => x.type === 'file').length, 3);
  assert.ok(files.filter(x => x.type === 'file').every(file => Number.isFinite(file.mtimeMs) && file.size > 0));
  await invoke('project:openDir', { projectId: project.id }); assert.deepEqual(opened, [project.localDir]);
  steps.push({ text: `私聊回复 ${secret}` });
  const privateRun = await invoke('chat:send', { employeeId: employee.id, text: '开始私聊' });
  assert.deepEqual(Object.keys(privateRun).sort(), ['attemptId', 'runId']);
  assert.equal((await finished(runtime, privateRun.runId)).status, 'committed');
  assert.equal(observed[0].key, secret); assert.equal(observed[0].model.id, 'deepseek-reasoner');
  const privateMessages = await invoke('chat:listMessages', { employeeId: employee.id });
  assert.ok(privateMessages.some(x => x.text.includes('私聊回复'))); assert.ok(!JSON.stringify(privateMessages).includes(secret));
  await invoke('project:update', { projectId: project.id, patch: { sandboxLimit: 'read_only' } });
  steps.push({ tool: 'write_project_file', args: { relPath: '核对.txt', text: '完成核对' } }, { text: '已写入' });
  let run = await invoke('chat:send', { projectId: project.id, employeeId: employee.id, text: '请写入核对结果' });
  await pendingApproval(runtime);
  assert.equal(runtime.runLedger.getRun(run.runId).status, 'running');
  let pending = (await invoke('runtime:bootstrap')).pendingApprovals;
  assert.equal(pending.length, 1); assert.ok(events.some(x => x.type === 'approval_required'));
  const approval = await invoke('approval:decide', { approvalId: pending[0].id, decision: 'approve_project' });
  assert.equal((await finished(runtime, run.runId)).status, 'committed');
  const resumed = (await invoke('chat:listMessages', { projectId: project.id })).find(message => message.runId === run.runId && message.role === 'assistant');
  assert.equal(resumed.authorPrincipalId, `local:${employee.id}`);
  assert.equal(readFileSync(join(project.localDir, '核对.txt'), 'utf8'), '完成核对');
  assert.equal((await invoke('approval:listGrants', { projectId: project.id })).length, 1);
  steps.push({ tool: 'read_project_file', args: { relPath: 'deliverables/中文交付.txt' } }, { text: '已阅读本机交付文件' });
  run = await invoke('chat:send', { projectId: project.id, employeeId:employee.id, text: '继续读取' });
  assert.equal((await finished(runtime, run.runId)).status, 'committed');
  assert.ok(JSON.stringify(observed.at(-1).context).includes('只读文本预览'));
  await invoke('approval:revokeGrant', { grantId: approval.grant.id });
  assert.deepEqual(await invoke('approval:listGrants'), []);
  steps.push({ tool: 'write_project_file', args: { relPath: '复查.txt', text: '重新核对' } }, { text: '重新申请授权' });
  run = await invoke('chat:send', { projectId: project.id, employeeId:employee.id, text: '撤销后再次写入' }); await pendingApproval(runtime);
  pending = (await invoke('runtime:bootstrap')).pendingApprovals; assert.equal(pending.length, 1);
  await invoke('approval:decide', { approvalId: pending[0].id, decision: 'deny' });
  await finished(runtime, run.runId);
  const summary = await invoke('usage:summary');
  assert.equal(summary.totals.calls, 7); assert.equal(summary.totals.inputTokens, 77); assert.equal(summary.totals.outputTokens, 49);
  assert.equal(summary.byEmployee.find(x => x.employeeId === employee.id).sourceStatus, 'provider_reported'); assert.equal(summary.byProject[0].requestCount, 6);
  for (const type of ['thinking_delta', 'text_delta', 'tool_start', 'tool_end', 'run_status']) assert.ok(events.some(x => x.type === type), type);
  assert.ok(!JSON.stringify(events).includes(secret)); assert.ok(events.some(x => x.visibilityScope === 'owner_only' && x.type === 'tool_end'));
  await invoke('project:removeMember', { projectId: project.id, employeeId: employee.id });
  await invoke('project:archive', { projectId: project.id });
  await assert.rejects(invoke('project:createDeliverable', { projectId: project.id, relPath: 'after.txt', text: '禁止新写', uploadId: 'after' }), { code: 'project/archived' });
  await assert.rejects(invoke('chat:send', { projectId: project.id, text: '禁止新消息' }));
  assert.ok((await invoke('chat:listMessages', { projectId: project.id })).length > 0);
  assert.equal(readdirSync(join(project.localDir, 'deliverables')).length, 3);
});

test('every desktop channel rejects forged callers and untrusted frames before mutation', async t => {
  const { invoke, runtime } = await setup(t);
  for (const channel of Object.keys(DESKTOP_SCHEMAS)) {
    for (const payload of [{ caller: DESKTOP_ACTOR }, { actor: DESKTOP_ACTOR }, { role: 'local-owner' }, { callerId: 'owner' }]) {
      await assert.rejects(invoke(channel, payload), { code: 'ipc/invalid-payload' }, channel);
    }
    const foreign = event(); foreign.sender.id = 1;
    await assert.rejects(invoke(channel, {}, foreign), { code: 'ipc/untrusted-sender' });
    const child = event(); child.senderFrame = { ...child.senderFrame, parent: child.sender.mainFrame };
    await assert.rejects(invoke(channel, {}, child), { code: 'ipc/untrusted-sender' });
  }
  for (const payload of [ { name: 'x', tags: [1] }, { name: 'x', modelTier: 'untrusted' }, { name: 'x', providerConfig: { secretName: 'node.key' } } ]) await assert.rejects(invoke('employee:create', payload), { code: 'ipc/invalid-payload' });
  await assert.rejects(invoke('provider:save', providerInput), { code: 'ipc/unknown-channel' });
  await assert.rejects(invoke('provider:discover', {}), {code:'ipc/unknown-channel'});
  await assert.rejects(invoke('project:update', { projectId: 'x', patch: { ownerPrincipalId: 'forged' } }), { code: 'ipc/invalid-payload' });
  assert.equal(runtime.workspaceStore.listProjects().length, 0); assert.equal(runtime.workspaceStore.listEmployees().length, 1);
});

test('desktop cancellation, provider fallback and persistent preferences, identity and model tiers', async t => {
  const { invoke, runtime, dataDir, backend, secretService, steps, observed } = await setup(t);
  await configureModel(invoke,'persistent-test-key');
  await invoke('preferences:save', { theme: 'dark', showThinking: true });
  const employee = await invoke('employee:applyTemplate', { templateKey: 'researcher' });
  assert.equal(employee.role, '资料研究');
  const discovered = await invoke('provider:discoverAccount', { accountId:(await invoke('runtime:bootstrap')).defaultModelConfig.providerAccountId });
  assert.equal(discovered.discovery, 'unavailable'); assert.ok(discovered.account.manualModels.length > 0);
  steps.push({ wait: true }); const run = await invoke('chat:send', { text: '停止测试' });
  while (!observed.length) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal((await invoke('chat:cancelRun', { runId: run.runId })).status, 'cancelled');
  const before = await invoke('runtime:bootstrap');
  await runtime.close();
  const reopenedSecrets = new SecretService({ filePath: join(dataDir, 'secrets.json'), backend });
  assert.equal(reopenedSecrets.get(`provider_${before.defaultModelConfig.providerAccountId}_api_key`), secretService.get(`provider_${before.defaultModelConfig.providerAccountId}_api_key`));
  const reopened = createCrewLinkRuntime({ dataDir, secretService: reopenedSecrets, docWorkerHost: new DocWorkerHost() });
  t.after(() => reopened.close());
  const desktop = createDesktopService({ runtime: reopened, secretService: reopenedSecrets, dataDir });
  const after = desktop.handlers['runtime:bootstrap']();
  assert.equal(after.nodeIdentity.nodeId, before.nodeIdentity.nodeId); assert.equal(after.providerAccounts[0].hasApiKey, true);
  assert.equal(after.preferences.theme, 'dark'); assert.equal(after.preferences.showThinking, true);
  assert.equal(after.employees.length, 2); assert.equal(after.defaultModelConfig.modelId, providerInput.models.default);
});

test('preload exposes only allowlisted invoke and strips Electron event handles from subscriptions', async () => {
  const source = readFileSync(new URL('../electron/preload.mjs', import.meta.url), 'utf8').replace("import { contextBridge, ipcRenderer, webUtils } from 'electron';", '');
  let bridge, listener, removed = false; const calls = [];
  runInNewContext(source, { process:{platform:'darwin'}, webUtils: { getPathForFile: file => file.path }, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } }, ipcRenderer: { invoke: (channel, payload) => { calls.push({ channel, payload }); return Promise.resolve({ ok: true }); }, addListener: (channel, fn) => { assert.equal(channel, 'crewlink:event'); listener = fn; }, removeListener: (channel, fn) => { removed = channel === 'crewlink:event' && fn === listener; } } });
  assert.deepEqual(Object.keys(bridge).sort(), ['getPathForFile', 'invoke', 'onEvent','webAudio']);
  assert.equal(bridge.getPathForFile({ path: '/selected/file.txt' }), '/selected/file.txt');
  for (const channel of Object.keys(DESKTOP_SCHEMAS)) await bridge.invoke(channel, {});
  assert.equal(calls.length, Object.keys(DESKTOP_SCHEMAS).length);
  await assert.rejects(bridge.invoke('secrets:get')); await assert.rejects(bridge.invoke('shell:exec'));
  let received; const unsubscribe = bridge.onEvent((...args) => { received = args; });
  listener({ sender: 'must not escape' }, { type: 'text_delta', delta: 'hi' });
  assert.equal(received.length, 1); assert.equal(received[0].delta, 'hi'); unsubscribe(); assert.equal(removed, true);
});

test('stream redaction spans arbitrary text and thinking chunks, including rotated credentials', async t => {
  const { invoke, steps, events, runtime } = await setup(t);
  const secret = 'split-key-old-synthetic-012345';
  await configureModel(invoke,secret);
  let release, started;
  const ready = new Promise(resolve => { started = resolve; }), gate = new Promise(resolve => { release = resolve; });
  steps.push({ gate, started, chunks: [...secret], thinkingChunks: [secret.slice(0, 5), secret.slice(5)] });
  const run = await invoke('chat:send', { text: '检查跨片段脱敏' }); await ready;
  assert.equal((await invoke('runtime:bootstrap')).activeRuns[0].runId, run.runId);
  await configureModel(invoke,'rotated-test-key'); release();
  await finished(runtime, run.runId);
  for (const type of ['text_delta', 'thinking_delta']) {
    const output = events.filter(e => e.runId === run.runId && e.type === type).map(e => e.delta).join('');
    assert.ok(!output.includes(secret)); assert.match(output, /密钥已隐藏/);
  }
  assert.deepEqual((await invoke('runtime:bootstrap')).activeRuns, []);
  assert.ok(!JSON.stringify(await invoke('chat:listMessages')).includes(secret));
});

test('deleting an employee or dissolving a project still sends owner-only terminal metadata', async t => {
  const { invoke, steps, events, runtime } = await setup(t);
  const employee = await invoke('employee:create', { name: '删除测试' });
  const project = await invoke('project:create', { includeSteward:true, name:'解散测试' });
  for (const [input, revoke] of [
    [{ employeeId: employee.id }, () => invoke('employee:delete', { employeeId: employee.id })],
    [{ projectId: project.id, employeeId:'steward' }, () => invoke('project:dissolve', { projectId: project.id })],
  ]) {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; }), gate = new Promise(resolve => { release = resolve; });
    steps.push({ gate, started, text: '撤权后不得发送的内容' });
    const run = await invoke('chat:send', { ...input, text: '开始处理' }); await ready;
    await revoke(); release(); await finished(runtime, run.runId);
    const terminal = events.filter(e => e.runId === run.runId && e.type === 'run_status').at(-1);
    assert.equal(terminal.status, 'failed'); assert.equal(terminal.visibilityScope, 'owner_only');
    assert.deepEqual(terminal.audience, ['local-owner:owner']);
    assert.ok(!JSON.stringify(events.filter(e => e.runId === run.runId)).includes('撤权后不得发送的内容'));
    assert.deepEqual((await invoke('runtime:bootstrap')).activeRuns, []);
  }
});

test('main wiring loads the packaged renderer, enforces event recipient trust, and drains runtime on quit', async t => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-main-wiring-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const app = new EventEmitter(), handlers = new Map(), sent = [], backend = encryptedBackend();
  let window, loaded, quitResolve, wiredRuntime;
  const networkRequests = [];
  const net = { async fetch(url, options) {
    assert.equal(this, net);
    networkRequests.push({ url, options });
    if (options.method === 'GET') return Response.json({ data: [{ id: 'deepseek/deepseek-v4.1-flash' }] });
    if (!JSON.parse(options.body).stream) return Response.json({ choices: [{ message: { content: 'OK' } }] });
    const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content: '真实运行时接线' }, finish_reason: 'stop' }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  } };
  const directoryCalls = []; let cancelDirectory = false;
  const dialog = { showOpenDialog: async (parent, options) => { directoryCalls.push({ parent, options }); return { canceled: cancelDirectory, filePaths: ['/private/tmp/所选目录'] }; } };
  const ready = new Promise(resolve => { loaded = resolve; }), quit = new Promise(resolve => { quitResolve = resolve; });
  Object.assign(app, { isPackaged: true, whenReady: () => Promise.resolve(), getPath: () => { throw new Error('CREWLINK_DATA_DIR must take precedence'); }, getAppMetrics: () => [], quit: () => quitResolve() });
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super(); window = this; this.options = options;
      const contents = new EventEmitter(), frame = { url: 'about:blank', parent: null };
      Object.assign(contents, { id: 99, mainFrame: frame, session: { protocol: { handle(scheme, handler) { assert.equal(scheme, 'file'); this.handler = handler; } }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }, setWindowOpenHandler() {}, isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) });
      this.webContents = contents;
    }
    async loadURL(url) { this.webContents.mainFrame.url = url; loaded(url); }
  }
  const helper = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stdin: new PassThrough(),
    kill() { this.killed = true; this.emit('close'); },
  });
  helper.stdin.on('finish', () => helper.emit('close'));
  const captureFixture = options => meetingCapture({ ...options, web:false, available:true, asr:null, launch:() => helper });
  let source = readFileSync(new URL('../electron/main.mjs', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
  source = source.replaceAll('import.meta.url', JSON.stringify(new URL('../electron/main.mjs', import.meta.url).href));
  runInNewContext(source, { app, systemPublicGet, session:{defaultSession:{resolveProxy:async ()=>'DIRECT'}}, BrowserWindow, protectWindow, releaseOpen: name => Buffer.from(name), installMeetingPermissions, desktopCapturer:{}, setImmediate, net, clipboard: { writeText() {} }, ipcMain: { handle: (c, h) => handlers.set(c, h), removeHandler: c => handlers.delete(c) }, safeStorage: backend, dialog, shell: { openPath: async () => '', openExternal: async () => {} }, utilityProcess: {}, join, basename, resolve, meetingCapture: captureFixture, resolveActiveDirectory, fileURLToPath, existsSync: () => true, SecretService, IpcRouter, assertHttpsUrl, validateDevOrigin, assertTrustedSender, registerDesktopRoutes, createDesktopService, DocWorkerHost, createCrewLinkRuntime: options => { wiredRuntime = createCrewLinkRuntime(options); return wiredRuntime; }, URL, console, process: Object.assign(new EventEmitter(), { env: { CREWLINK_DATA_DIR: dataDir }, platform: process.platform }) });
  assert.equal(await Promise.race([ready,quit.then(()=>{throw new Error('Startup exited before loading the application');})]), new URL('../dist/renderer/index.html', import.meta.url).href);
  assert.equal(window.options.webPreferences.devTools, false);
  const protocol = window.webContents.session.protocol;
  const resource = path => protocol.handler({ url: new URL(path, window.webContents.mainFrame.url).href });
  assert.equal(await resource('assets/chunk.js').text(), 'dist/renderer/assets/chunk.js.enc');
  assert.equal(resource('../../main.jsc').status, 404);
  for (const input of [{key:'F12'}, {key:'I',control:true,shift:true}, {key:'i',meta:true,alt:true}]) {
    let blocked = false;
    window.webContents.emit('before-input-event', { preventDefault() { blocked = true; } }, input);
    assert.equal(blocked,true);
  }
  assert.equal(window.options.webPreferences.sandbox, true); assert.equal(window.options.webPreferences.contextIsolation, true); assert.equal(window.options.webPreferences.nodeIntegration, false);
  assert.equal(window.options.titleBarStyle, process.platform === 'darwin' ? 'hiddenInset' : undefined);
  if (process.platform === 'darwin') assert.deepEqual(JSON.parse(JSON.stringify(window.options.trafficLightPosition)), { x: 14, y: 15 });
  const frame = window.webContents.mainFrame, event = { sender: window.webContents, senderFrame: frame };
  const call = (name, input = {}) => handlers.get('crewlink:' + name)(event, input);
  const roomId = 'private:local-owner:owner:steward';
  const { id } = await call('meeting:start', { roomId, title: '后台会议' });
  const key = { roomId, id };
  assert.equal((await call('meeting:live', { ...key, local:true, remote:false })).running, true);
  window.emit('hide');
  window.emit('minimize');
  window.webContents.emit('did-start-loading');
  window.webContents.emit('render-process-gone');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await call('meeting:poll', key)).running, true);
  assert.equal((await call('runtime:bootstrap')).recordingRoomId, roomId);
  helper.stdout.write(JSON.stringify({source:'local',state:'caption',at:9000,text:'后台继续记录。'}) + '\n');
  assert.equal((await call('meeting:read', key)).timeline[0].text, '后台继续记录。');
  const picked = await handlers.get('crewlink:dialog:pickDirectory')(event, { defaultPath: '/private/tmp/默认目录' });
  assert.equal(picked.path, '/private/tmp/所选目录');
  assert.equal(directoryCalls[0].parent, window);
  assert.deepEqual(Array.from(directoryCalls[0].options.properties), ['openDirectory', 'createDirectory']);
  assert.equal(directoryCalls[0].options.defaultPath, '/private/tmp/默认目录');
  cancelDirectory = true;
  assert.equal((await handlers.get('crewlink:dialog:pickDirectory')(event, {})).path, null);
  const account = await handlers.get('crewlink:provider:saveAccount')(event, { baseUrl: 'https://api.commandcode.ai/provider/v1/chat/completions', apiKey: 'electron-test-key', manualModels: ['deepseek/deepseek-v4.1-flash'] });
  await handlers.get('crewlink:defaultModel:save')(event, { providerAccountId: account.id, modelId: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'off' });
  const probe = await handlers.get('crewlink:provider:testConnection')(event, { accountId: account.id, modelId: 'deepseek/deepseek-v4.1-flash' });
  assert.equal(probe.ok, true);
  const run = await handlers.get('crewlink:chat:send')(event, { text: '检查打包入口' }); await finished(wiredRuntime, run.runId);
  assert.deepEqual(networkRequests.map(x => [x.options.method, x.url]), [
    ['GET', 'https://api.commandcode.ai/provider/v1/models'],
    ['POST', 'https://api.commandcode.ai/provider/v1/chat/completions'],
    ['POST', 'https://api.commandcode.ai/provider/v1/chat/completions'],
  ]);
  assert.ok(sent.some(x => x.channel === 'crewlink:event' && x.payload.type === 'text_delta'));
  frame.url = 'https://untrusted.invalid';
  const count = sent.length, hidden = wiredRuntime.engine.startRun({ text: '不向已导航窗口发送' }, DESKTOP_ACTOR); await hidden.completion;
  assert.equal(sent.length, count);
  let prevented = 0, nextTurn = false;
  const requestQuit = () => app.emit('before-quit', { preventDefault: () => { prevented++; } });
  setImmediate(() => { nextTurn = true; });
  requestQuit();
  requestQuit();
  assert.equal(prevented, 2, 'a second quit cannot skip pending shutdown');
  await quit;
  assert.equal(helper.killed, true, 'quitting releases the recording helper');
  assert.equal(nextTurn, true, 'the cancelled native event must finish before quitting again');
  requestQuit();
  assert.equal(prevented, 2, 'the final quit should now be allowed');
  assert.equal(handlers.size, 0);
});

test('Batch 1 renderer SSR: folded navigation, compact editor, team tabs and 64px avatars', async () => {
  const output = await build({ stdin: { contents: `
    import React from 'react'; import { renderToStaticMarkup as render } from 'react-dom/server';
    import App, { NewProject } from './apps/desktop/App.jsx';
    import Settings, { ProfileSettings } from './apps/desktop/Settings.jsx';
    import Team from './apps/desktop/Team.jsx'; import Connections, { inspectInvite } from './apps/desktop/Connections.jsx';
    import EmployeeForm from './apps/desktop/EmployeeForm.jsx';
    import PixelAvatar, { AvatarPicker, AVATAR_PRESETS, AVATAR_TONES } from './apps/desktop/components/PixelAvatar.jsx';
    import { CustomSelect, GroupedModelSelect } from './apps/desktop/components/Select.jsx';
    import MeetingSettings from './apps/desktop/MeetingSettings.jsx';
    import { IntegrationsPanel, UsagePanel } from './apps/desktop/SettingsPanels.jsx';
    import { preview } from './apps/desktop/api.js';
    const props = { data: preview, preferences: preview.preferences, refresh: async () => preview, savePreferences: async () => {}, onClose: () => {} };
    export const panels = () => [<App />, <Settings {...props} initialSection="模型与用量" />, <Team {...props} tab="templates" />, <Connections {...props} />, <EmployeeForm {...props} />, <NewProject {...props} />, <ProfileSettings {...props} />, <MeetingSettings {...props} />, <IntegrationsPanel />, <UsagePanel usage={{...preview.usage, byEmployee: ['provider_reported', 'estimated', 'mixed', 'unavailable'].map((sourceStatus, i) => ({ employeeId: String(i), name: '员工', requestCount: 1, totalTokens: i===3 ? null : 0, inputTokens: i===3 ? null : 0, outputTokens: i===3 ? null : 0, sharePct: 0, sourceStatus }))}} />, <CustomSelect label="状态" options={[{value: 'active', label: '在岗'}]} />, <GroupedModelSelect accounts={[]} inherit />, <AvatarPicker value={{ avatarPreset: 'steward', avatarTone: 'indigo' }} />].map(render);
    export const avatars = () => AVATAR_PRESETS.map(([avatarPreset]) => render(<PixelAvatar avatarPreset={avatarPreset} />));
    export const tones = AVATAR_TONES.length; export const inspect = inspectInvite;
  `, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx' }, jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
  const module = { exports: {} };
  runInNewContext(output.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), window: {}, console, atob, TextDecoder, Uint8Array });
  const panels = module.exports.panels();
  const [app, settings, team, connections, employee, project, profile, meetings, integrations, usage, select, models, picker] = panels;
  for (const panel of panels) assert.doesNotMatch(panel, /<select|Bot|\bDS\b|部门|标签|unavailable|provider_reported|estimated|DeepSeek Harness/);
  for (const label of ['消息', '工作台', '团队', '外部协作', '新建项目群', '设置', '配置模型', '群聊', '私聊']) assert.ok(app.includes(label), label);
  assert.match(app, /aria-label="展开对话详情" aria-expanded="false"/);
  for (const label of ['个人资料', '模型与用量', '外部协作', '>高级<', 'MCP 与工具权限', '运行与操作记录', '公司与迁移', '手机伴侣', '网络与更新源', '用量统计', '通用与更新', '全局默认模型', '添加平台']) assert.ok(settings.includes(label), label);
  assert.doesNotMatch(settings, /外部 IM|暂未开放|会议与语音|记忆知识库|返回设置/);
  assert.match(settings, /modal-body/); assert.match(settings, /关闭设置/);
  assert.doesNotMatch(settings, /provider-protocol|model-count|压缩触发比例|副手模型/);
  assert.match(settings, /aria-haspopup="dialog"/);
  assert.doesNotMatch(settings, /account-config|provider-modal|type="password"/);
  assert.match(team, /岗位模板库/); assert.equal((team.match(/>一键聘用</g) ?? []).length, 16);
  const examples = [...team.matchAll(/这样吩咐它「([^」]+)」/g)].map(match => match[1]);
  assert.equal(examples.length, 16);
  assert.equal(new Set(examples).size, 16);
  for (const name of ['文案与公文策划', '数据与表格分析', '项目统筹']) assert.ok(project.includes(name + ' · 聘用并加入'), name);
  for (const picker of [team, employee]) {
    assert.match(picker, /type="search" aria-label="搜索岗位模板"/);
    assert.match(picker, /aria-pressed="true">全部 <small>\(16\)<\/small>/);
    assert.match(picker, /职能与商务 <small>\(4\)<\/small>/);
  }
  assert.match(connections,/接受邀请/);
  assert.doesNotMatch(connections,/已加入的协作|已发出的邀请|搜索协作|连接状态/);
  assert.doesNotMatch(connections, /Ed25519/);
  for (const label of ['选择起点', '从岗位模板快速创建', '自定义新岗位']) assert.ok(employee.includes(label), label);
  assert.doesNotMatch(connections, /发起联结/);
  assert.doesNotMatch(employee, /在岗|停用/);
  assert.doesNotMatch(employee, /avatar-presets|导入自定义头像/);
  assert.doesNotMatch(app, /room-category|local-status|我的员工/);
  assert.match(employee, /modal-body/);
  assert.match(project, /添加员工（可选）/);
  assert.doesNotMatch(project, /<input[^>]*name="includeSteward"[^>]*checked/);
  assert.match(project, /项目文件夹/); assert.match(project, /name="workspaceDir"/); assert.match(project, /选择文件夹/); assert.doesNotMatch(project, /自定义目录|自动创建目录/);
  assert.match(profile, /个人资料/); assert.match(profile, /称呼/);
  assert.match(meetings, /会议纪要格式.*一、会议摘要[\s\S]*二、重点内容[\s\S]*恢复默认/); assert.equal((integrations.match(/暂未开放/g) ?? []).length, 3);
  assert.doesNotMatch(integrations, /<button|<input/);
  for (const label of ['总字数额度', '输入', '输出', '缓存', '请求数', '每日活跃', '用量分布', '按员工', '按模型', '供应商实报', '本地估算', '混合计量', '暂无计量']) assert.ok(usage.includes(label), label);
  assert.equal((usage.match(/class="heat-cell /g) ?? []).length, 51 * 7 + (new Date().getDay() + 6) % 7 + 1); assert.match(usage, /暂无用量/);
  assert.match(select, /role="combobox"/); assert.match(models, /跟随全局默认/);
  assert.equal((picker.match(/class="pixel-avatar/g) ?? []).length, 11);
  const invitePayload = { id: 'invite-1', kind: 'peer_dm', label: '伙伴私聊', hostLabel: '伙伴', nodeId: 'a'.repeat(64), secret: 'b'.repeat(64), fileGrant: 'chat_only', allowExternalDownload: false };
  const codeFor = value => 'crewlink://v1/' + Buffer.from(JSON.stringify(value)).toString('base64url');
  assert.equal(module.exports.inspect(codeFor(invitePayload)).kind, 'peer_dm');
  assert.equal(module.exports.inspect(codeFor({ ...invitePayload, kind: 'project_group' })).kind, 'project_group');
  assert.equal(module.exports.inspect(codeFor({ kind: 'peer_dm', label: '伪码' })), null);
  for (const key of Object.keys(invitePayload)) { const broken = { ...invitePayload }; delete broken[key]; assert.equal(module.exports.inspect(codeFor(broken)), null, key); }
  assert.equal(module.exports.inspect('crewlink://v1/invalid'), null);
  const avatars = module.exports.avatars(); assert.equal(new Set(avatars).size, 10); assert.equal(module.exports.tones, 8);
  for (const avatar of avatars) { assert.match(avatar, /viewBox="0 0 64 64"/); assert.match(avatar, /shape-rendering="crispEdges"/); }
  const enter = { key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false, keyCode: 13 } };
  assert.equal(shouldSendOnEnter(enter), true);
  assert.equal(shouldSendOnEnter({ ...enter, shiftKey: true }), false);
  assert.equal(shouldSendOnEnter({ ...enter, nativeEvent: { isComposing: true, keyCode: 13 } }), false);
  assert.equal(shouldSendOnEnter({ ...enter, nativeEvent: { isComposing: false, keyCode: 229 } }), false);
  assert.equal(employeeRole({ id: 'steward', role: '' }), '公司总管');
  assert.deepEqual(['provider_reported', 'estimated', 'mixed', 'unavailable'].map(usageLabel), ['供应商实报', '本地估算', '混合计量', '暂无计量']);
});

test('avatarImage validates raster data URLs at IPC and store boundaries, round-trips and clears', async t => {
  const { invoke, runtime } = await setup(t);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1WQAAAAASUVORK5CYII=';
  const jpeg = 'data:image/jpeg;base64,' + Buffer.from([255, 216, 255, 224]).toString('base64');
  const webp = 'data:image/webp;base64,' + Buffer.from('RIFF1234WEBP').toString('base64');
  for (const avatarImage of [png, jpeg, webp, '']) {
    const created = await invoke('employee:create', { name: '头像测试', avatarImage });
    assert.equal(created.avatarImage, avatarImage);
    assert.equal((await invoke('employee:update', { employeeId: 'steward', patch: { avatarImage } })).avatarImage, avatarImage);
    assert.equal((await invoke('userProfile:save', { avatarImage })).avatarImage, avatarImage);
    const state = await invoke('runtime:bootstrap');
    assert.equal(state.userProfile.avatarImage, avatarImage); assert.equal(state.employees.find(e => e.id === 'steward').avatarImage, avatarImage);
  }
  for (const avatarImage of [null, 1, {}, 'https://example.com/a.png', 'javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,PHNjcmlwdD4=', 'data:image/jpeg;base64,iVBORw0KGgo=', 'data:image/png;base64,', png + '\n', png.replace('base64,', 'base64, '), png + 'A'.repeat(350000), 'data:image/png;base64,!!!!']) {
    for (const [channel, payload] of [['employee:create', { name: '拒绝', avatarImage }], ['employee:update', { employeeId: 'steward', patch: { avatarImage } }], ['userProfile:save', { avatarImage }]]) await assert.rejects(invoke(channel, payload), { code: 'ipc/invalid-payload' });
    assert.throws(() => runtime.workspaceStore.updateEmployee('steward', { avatarImage }, DESKTOP_ACTOR));
    assert.throws(() => runtime.workspaceStore.updateUserProfile({ avatarImage }, DESKTOP_ACTOR));
  }
  const boundary = 'data:image/png;base64,' + Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.alloc(262474)]).toString('base64');
  assert.ok(boundary.length <= 350000);
  assert.equal((await invoke('userProfile:save', { avatarImage: boundary })).avatarImage.length, boundary.length);
  await assert.rejects(invoke('userProfile:save', { avatarImage: boundary + 'AAAA' }), { code: 'ipc/invalid-payload' });
  await invoke('userProfile:save', { avatarImage: '' });
  const discovered = await invoke('provider:discoverAccount', { accountId: (await configureModel(invoke)).id });
  assert.equal(discovered.discovery, 'unavailable');
});

test('Batch 1 pins: all conversation kinds persist across restart; partial preferences retain pins', async t => {
  const f = await setup(t);
  assert.deepEqual((await f.invoke('runtime:bootstrap')).preferences.pinnedRoomKeys, []);
  const project = await f.invoke('project:create', { name: '置顶项目' });
  const invite = await f.invoke('link:createInvite', { kind: 'peer_dm', label: '置顶伙伴' });
  const keys = ['employee:steward', `project:${project.id}`, `peer:${invite.dmRoomId}`];
  const saved = await f.invoke('preferences:save', { pinnedRoomKeys: [...keys, keys[0]] });
  assert.deepEqual(saved.pinnedRoomKeys, keys);
  await f.invoke('preferences:save', { theme: 'dark' });
  const restarted = createDesktopService({ runtime: f.runtime, secretService: f.secretService, dataDir: f.dataDir });
  t.after(() => restarted.close());
  assert.deepEqual(restarted.handlers['runtime:bootstrap']().preferences.pinnedRoomKeys, keys);
  await f.invoke('preferences:save', { pinnedRoomKeys: keys.slice(1) });
  assert.deepEqual((await f.invoke('runtime:bootstrap')).preferences.pinnedRoomKeys, keys.slice(1));
  for (const pinnedRoomKeys of [null, {}, ['invalid'], ['employee:'], ['peer:../../bad'], ['employee:a\0b'], [5], ['employee:' + 'x'.repeat(257)]]) {
    await assert.rejects(f.invoke('preferences:save', { pinnedRoomKeys }), { code: 'ipc/invalid-payload' });
  }
  const many = {
    pinnedRoomKeys:Array.from({length:1001},(_,i)=>'employee:e'+i),
    quickCommands:Array.from({length:21},(_,i)=>({name:'指令'+i,text:'正文'})),
    pinnedMessages:Array.from({length:501},(_,i)=>({roomId:'r'+i,messageIds:Array.from({length:21},(_,j)=>'m'+j)})),
  };
  await f.invoke('preferences:save', many);
  const prefs = (await f.invoke('runtime:bootstrap')).preferences;
  for (const key of Object.keys(many)) assert.deepEqual(prefs[key],many[key]);
  await f.invoke('preferences:save', { pinnedRoomKeys: [] });
  assert.deepEqual((await f.invoke('runtime:bootstrap')).preferences.pinnedRoomKeys, []);
});

test('Batch 1 directory picker validates payload and sender before opening; cancellation is non-mutating', async t => {
  const f = await setup(t), calls = [];
  const service = createDesktopService({ runtime: f.runtime, secretService: f.secretService, dataDir: f.dataDir,
    pickDirectory: async input => { calls.push(input); return { path: input.defaultPath ?? null }; } });
  t.after(() => service.close());
  const router = registerDesktopRoutes(new IpcRouter(trust), service);
  const invoke = (payload, sender = event()) => router.dispatch('crewlink:dialog:pickDirectory', sender, payload);
  const before = f.runtime.workspaceStore.listProjects();
  assert.deepEqual(await invoke({}), { path: null });
  assert.deepEqual(await invoke({ defaultPath: '/private/tmp/新项目' }), { path: '/private/tmp/新项目' });
  for (const payload of [{ properties: ['openFile'] }, { actor: DESKTOP_ACTOR }, { defaultPath: 10 }, { defaultPath: '/tmp/a\0b' }, { defaultPath: 'x'.repeat(4097) }]) await assert.rejects(invoke(payload), { code: 'ipc/invalid-payload' });
  await assert.rejects(invoke({ defaultPath: 'relative/path' }), { code: 'file/absolute-path-required' });
  const evil = event(); evil.senderFrame.url = 'https://evil.invalid';
  await assert.rejects(invoke({}, evil), { code: 'ipc/untrusted-sender' });
  assert.equal(calls.length, 2);
  assert.deepEqual(f.runtime.workspaceStore.listProjects(), before);
});

test('approval:decide approve_once attaches roomId/runId, resumes original employee without duplicate user messages, and clears pendingApprovals', async t => {
  const f = await setup(t), { invoke, runtime, steps, observed, events } = f;
  await configureModel(invoke);
  const employee = await invoke('employee:create', { name: '项目专员', role: '执行' });
  const project = await invoke('project:create', { name: '续跑项目' });
  await invoke('project:addMember', { projectId: project.id, employeeId: employee.id, role: 'member' });
  await invoke('project:update', { projectId: project.id, patch: { sandboxLimit: 'read_only' } });
  await invoke('project:createDeliverable', { projectId: project.id, relPath: 'plan.txt', text: '项目计划正文', uploadId: 'u-plan' });
  steps.push({ tool: 'write_project_file', args: { relPath: '计划摘要.txt', text: '项目计划正文' } }, { text: '已按计划继续完成' });
  const run = await invoke('chat:send', { projectId: project.id, employeeId: employee.id, text: '请写入计划摘要' });
  await pendingApproval(runtime);
  const bootstrap = await invoke('runtime:bootstrap');
  assert.equal(bootstrap.pendingApprovals.length, 1);
  assert.equal(bootstrap.pendingApprovals[0].roomId, project.id);
  assert.equal(bootstrap.pendingApprovals[0].runId, run.runId);
  assert.equal(bootstrap.pendingApprovals[0].employeeId, employee.id);
  await invoke('approval:decide', { approvalId: bootstrap.pendingApprovals[0].id, decision: 'approve_once' });
  assert.equal((await finished(runtime, run.runId)).status, 'committed');
  const messages = await invoke('chat:listMessages', { projectId: project.id });
  assert.equal(messages.filter(m => m.role === 'user').length, 1);
  const reply = messages.find(m => m.runId === run.runId && m.role === 'assistant');
  assert.equal(reply.authorPrincipalId, `local:${employee.id}`);
  assert.equal(reply.text, '已按计划继续完成');
  assert.equal(readFileSync(join(project.localDir, '计划摘要.txt'), 'utf8'), '项目计划正文');
  assert.equal((await invoke('runtime:bootstrap')).pendingApprovals.length, 0);
  assert.ok(events.some(e => e.type === 'activity' && e.phase === 'using_tool' && e.runId === run.runId));
});

test('Phase 1 · 普通发言、纯图、引用、全群通知和转发都无需模型，显式点名只启动对应员工', async t => {
  const {invoke,runtime,observed} = await setup(t);
  const writer = await invoke('employee:create',{name:'文案',role:'编辑'});
  const {id:projectId} = await invoke('project:create',{name:'讨论',memberIds:['steward',writer.id]});
  const send = input => invoke('chat:send',{projectId,...input});
  const {message:first} = await send({text:'普通聊天'});
  assert.equal(first.visibilityScope,'room_public');
  const image = await invoke('chat:stageImageBytes',{projectId,name:'图片.png',mime:'image/png',
    dataBase64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII='});
  const photo = {text:'',triggerMessageId:'plain-photo',attachments:[{id:image.id}]};
  const {message:sent} = await send(photo);
  assert.equal(sent.visibilityScope,'room_public');
  assert.equal(sent.attachments[0].id,image.id);
  assert.equal((await send(photo)).message.messageId,sent.messageId);
  await assert.rejects(send({...photo,text:'换个标题'}),{code:'message/trigger-conflict'});
  const reply = await send({text:'收到',replyTo:{messageId:first.messageId,excerpt:'伪造内容'}});
  assert.equal(reply.message.replyTo.excerpt,'普通聊天');
  const broadcast = await send({text:'@所有人 请留意',employeeIds:['steward',writer.id]});
  assert.equal(broadcast.runId,undefined);
  const empty = await invoke('project:create',{name:'暂未加员工'});
  const forwarded = await invoke('chat:forward',{sourceConversationId:projectId,targetConversationId:empty.id,
    messageIds:[first.messageId],note:'@文案 仅转发'});
  assert.equal(forwarded.message.forwarded,true);
  assert.equal(runtime.workspaceStore.listMessages(projectId).length,4);
  assert.equal(observed.length,0);
  await configureModel(invoke,'test-example-key');
  const run = await send({text:'@所有人 @文案 请校对',employeeIds:['steward',writer.id],replyTo:{messageId:first.messageId}});
  assert.equal((await finished(runtime,run.runId)).employeePrincipalId,'local:'+writer.id);
  assert.equal(observed.length,1);
});

test('Phase 1 · 本机项目码双向附件、引用派单、禁下载和只读撤权使用真实 IPC 与独立缓存身份',async t=>{
  const {invoke,runtime,dataDir,observed} = await setup(t);
  const store = runtime.workspaceStore;
  const {id:projectId} = await invoke('project:create',{name:'联结预览',includeSteward:true});
  const invite = store.createInvite({kind:'project_group',projectId},DESKTOP_ACTOR);
  const {roomId} = await invoke('link:joinByCode',{inviteCode:invite.inviteCode});
  const send = (projectId,fields) => invoke('chat:send',{projectId,text:'',...fields});
  const image = await invoke('chat:stageImageBytes',{projectId,name:'现场.png',mime:'image/png',
    dataBase64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII='});
  await send(projectId,{attachments:[{id:image.id}]});
  const copy = store.listMessages(roomId).at(-1);
  const attachmentId = copy.attachments[0].id;
  assert.notEqual(attachmentId,image.id);
  assert.match((await invoke('attachment:readPreview',{roomId,attachmentId})).dataUrl,/^data:image[/]png/);
  await invoke('project:setExternalDownload',{projectId,allowExternalDownload:false});
  await assert.rejects(invoke('attachment:readPreview',{roomId,attachmentId}),{code:'auth/file-access-denied'});
  const restricted = (await invoke('chat:listMessages',{projectId:roomId,messageId:copy.messageId}))[0];
  assert.equal(restricted.attachments[0].transferStatus,'restricted');
  assert.equal(restricted.attachments[0].name,'现场.png');
  const search = await invoke('chat:search',{roomId,query:'现场',filter:'file',paged:true});
  assert.equal(search.results[0].attachments[0].transferStatus,'restricted');
  await assert.rejects(send(roomId,{attachments:[{id:attachmentId}]}),{code:'auth/file-access-denied'});
  await send(projectId,{text:'禁用期间收到',attachments:[{id:image.id}]});
  const pending = store.listMessages(roomId).at(-1);
  assert.equal(pending.attachments[0].transferStatus,'restricted');
  assert.equal(pending.localMirrorSource,undefined);
  await invoke('project:setExternalDownload',{projectId,allowExternalDownload:true});
  const restored = store.getMessage(pending.messageId).attachments[0];
  assert.equal(restored.kind,'image');
  assert.match((await invoke('attachment:readPreview',{roomId,attachmentId:restored.id})).dataUrl,/^data:image[/]png/);
  await invoke('project:setExternalDownload',{projectId,allowExternalDownload:false});
  const path = join(dataDir,'报价.txt');
  writeFileSync(path,'报价 100');
  const attachment = await invoke('chat:stageAttachment',{projectId:roomId,path});
  await send(roomId,{attachments:[{id:attachment.id}]});
  const incoming = store.listMessages(projectId).at(-1);
  assert.equal(incoming.visibilityScope,'room_public');
  assert.equal(incoming.attachments[0].name,'报价.txt');
  assert.notEqual(incoming.attachments[0].id,attachment.id);
  assert.equal(runtime.attachments.readBytes(projectId,incoming.attachments[0].id,DESKTOP_ACTOR).data.toString(),'报价 100');
  assert.equal(observed.length,0);
  await configureModel(invoke,'test-example-key');
  const target = store.getProject(roomId).members.find(m=>m.assignable).principalId;
  const all = await send(roomId,{text:'@所有人 请留意',remoteEmployeeIds:[target]});
  assert.equal(all.assigned,undefined);
  assert.equal(observed.length,0);
  const request = {text:'@默认管家 查报价',remoteEmployeeIds:[target],replyTo:{messageId:copy.messageId},
    attachments:[{id:attachment.id}],triggerMessageId:'0235f365-1199-4651-a713-a9f561fdd8c1'};
  const assigned = await send(roomId,request);
  assert.equal((await finished(runtime,assigned.assigned.runIds[0])).status,'committed');
  assert.equal(assigned.message.replyTo.messageId,copy.messageId);
  assert.equal(assigned.message.replyTo.excerpt,'现场.png');
  assert.match(JSON.stringify(observed[0].context),/报价.txt/);
  await send(roomId,request);
  assert.equal(observed.length,1);
  await invoke('link:updateInviteGrant',{linkId:invite.id,accessLevel:'read_only'});
  await assert.rejects(invoke('chat:stageAttachment',{projectId:roomId,path}),{code:'auth/chat-denied'});
  await assert.rejects(send(roomId,{attachments:[{id:attachment.id}]}),{code:'auth/chat-denied'});
  await assert.rejects(send(roomId,request),{code:'auth/chat-denied'});
});

test('forward resolves visible originals in room order and blocks restricted, unverified and indirect external shares', async t => {
  const { invoke, runtime } = await setup(t);
  const store = runtime.workspaceStore, owner = DESKTOP_ACTOR;
  const source = await invoke('project:create', { name: '内部资料' });
  const target = await invoke('project:create', { name: '合作项目' });
  for (const project of [source, target]) {
    await invoke('project:addMember', { projectId: project.id, employeeId: 'steward', role: 'coordinator' });
  }
  await store.setMember(target.id, 'human:partner', 'member', owner);
  const { dmRoomId } = await invoke('link:createInvite', { kind: 'peer_dm', label: '外部伙伴' });
  const audience = ['local-owner:owner', 'local:steward'];
  const add = (text, fields = {}) => store.appendMessage({ roomId: source.id, text, audience, visibilityScope: 'room_public', ...fields }, owner).messageId;
  const first = add('会议时间'), second = add('周一');
  const restricted = [
    add('内部文件', { visibilityScope: 'file_read_required', fileIds: [source.id] }),
    add('内部记录', { visibilityScope: 'owner_only' }),
    add('受限受众', { audience: [audience[0]] }),
    add('附件', { attachments: [{ id: 'file', name: '内部资料' }] }),
    add('未知来源', { authorPrincipalId: 'human:unknown' }),
    add('员工原文', { authorPrincipalId: 'local:steward', role: 'assistant' }),
    add('不可见', { audience: [audience[1]] }),
  ];
  const payload = { sourceConversationId: source.id, targetConversationId: target.id, messageIds: [first] };
  const forward = fields => invoke('chat:forward', { ...payload, ...fields });
  await assert.rejects(forward({note:'字'.repeat(64001),messageIds:[restricted[0]]}), {code:'chat/forward-denied'});
  await assert.rejects(forward({note:'附言', messageIds:[restricted[0]]}), {code:'chat/forward-denied'});
  for (const bad of [{ text: '伪造' }, { messageIds: [] }, { messageIds: [first, first] }, { targetConversationId: source.id }])
    await assert.rejects(forward(bad), { code: 'ipc/invalid-payload' });
  for (const targetConversationId of [target.id, dmRoomId]) {
    for (const id of [...restricted, 'absent']) await assert.rejects(forward({ targetConversationId, messageIds: [first, id] }), { code: 'chat/forward-denied' });
    assert.deepEqual(store.listMessages(targetConversationId), []);
  }
  const internal = 'private:local-owner:owner:steward';
  await assert.rejects(forward({ sourceConversationId: internal }), { code: 'chat/forward-denied' });
  await assert.rejects(forward({ targetConversationId: 'private:another:steward' }), { code: 'chat/forward-denied' });
  const run = await forward({ targetConversationId: internal, messageIds: [second, first] });
  await finished(runtime, run.runId);
  const [copy] = store.listMessages(internal);
  assert.equal(copy.text, '我：\n会议时间\n\n我：\n周一');
  await assert.rejects(forward({ sourceConversationId: internal, messageIds: [copy.messageId] }), { code: 'chat/forward-denied' });
  await forward({ targetConversationId: dmRoomId, note:' 请确认时间 ' });
  assert.equal(store.listMessages(dmRoomId)[0].text, '附言：请确认时间\n\n我：\n会议时间');
  const forwarded = await forward({});
  assert.equal(forwarded.runId,undefined);
  assert.equal(forwarded.message.forwarded,true);
  assert.equal(store.listMessages(target.id)[0].text, '我：\n会议时间');
  await invoke('project:archive', { projectId: target.id });
  await assert.rejects(forward({}), { code: 'chat/forward-denied' });
});

test('bulk revocation survives audit failure and replays the committed count exactly once', async t => {
  const { runtime, invoke } = await setup(t);
  const audit = runtime.audit, record = audit.record.bind(audit);
  const warning = t.mock.method(console, 'warn', () => {});
  for (const afterWrite of [false, true]) {
    const approval = runtime.approvalGateway.requestApproval({
      projectId: 'p', operation: 'file_delivery', resource: 'private-report.txt',
    }, DESKTOP_ACTOR);
    await invoke('approval:decide', { approvalId: approval.id, decision: 'approve_project' });
    audit.record = event => {
      if (afterWrite) record(event);
      throw new Error('private audit error');
    };
    assert.deepEqual(await invoke('approval:revokeAllGrants'), { revokedCount: 1 });
    assert.deepEqual(await invoke('approval:listGrants'), []);
    audit.record = record;
    const rows = (await invoke('operations:query')).filter(row => row.action === 'revoke_all_grants');
    assert.deepEqual(rows.map(row => row.revokedCount), afterWrite ? [1, 1] : [1]);
    assert.doesNotMatch(JSON.stringify(rows), /private|revokeId/);
  }
  assert.equal(warning.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(warning.mock.calls.map(call => call.arguments)), /private/);
});

test('desktop file IPC resolves only a visible message and a verified committed version', async t => {
  const { invoke, runtime } = await setup(t);
  const { id:roomId } = await invoke('project:create', { name:'审阅意见' });
  const { relPath } = await invoke('project:createDeliverable', { projectId:roomId, relPath:'审阅.txt', text:'数据待核对', uploadId:'feedback' });
  const messageId='delivery-feedback';
  runtime.workspaceStore.appendMessage({ roomId, messageId, text:'交付：`'+relPath+'`', role:'assistant',
    visibilityScope:'file_read_required', audience:['local-owner:owner'], fileIds:[roomId] },
    { kind:'local-employee', employeeId:'steward', callerId:'runtime' });
  const target={ roomId, messageId, kind:'project-file', relPath };
  const version=await invoke('delivery:resolve',target);
  assert.equal(version.name,'审阅.txt');
  assert.equal(version.versionNumber,1);
  await assert.rejects(invoke('delivery:resolve',{...target,versionId:'missing'}),{code:'delivery/not-found'});
  await assert.rejects(invoke('delivery:resolve',{...target,messageId:'missing'}),{code:'delivery/not-found'});
  await assert.rejects(invoke('delivery:resolve',{...target,path:'/untrusted'}),{code:'ipc/invalid-payload'});
});

test('scheduled project chat waits for approval at the ordinary gate and only dispatches once', async t => {
  const { invoke, runtime, steps } = await setup(t);
  await configureModel(invoke);
  const employee = await invoke('employee:create', { name:'Alex', role:'执行' });
  const {id:projectId} = await invoke('project:create', {name:'定时核对'});
  await invoke('project:addMember', {projectId,employeeId:employee.id,role:'coordinator'});
  await invoke('project:update', {projectId,patch:{sandboxLimit:'read_only'}});
  await invoke('project:createDeliverable', {projectId,relPath:'plan.txt',text:'本周进度',uploadId:'plan-task'});
  steps.push({tool:'write_project_file',args:{relPath:'核对.txt',text:'已核对'}},{text:'已核对'});
  const {id} = await invoke('schedules:create', {title:'核对计划',targetType:'project',roomId:projectId,
    prompt:'请写入核对结果',cronExpr:'0 17 * * 5',enabled:false});
  await invoke('schedules:runNow',{id});
  const approval = await pendingApproval(runtime);
  assert.equal(approval.employeeId,employee.id);
  assert.equal((await invoke('schedules:list'))[0].lastStatus,'waiting_approval');
  await assert.rejects(invoke('schedules:runNow',{id}),/schedule\/busy/);
  await invoke('approval:decide',{approvalId:approval.id,decision:'approve_once'});
  assert.equal((await finished(runtime,approval.runId)).status,'committed');
  assert.equal((await invoke('schedules:history',{id}))[0].status,'succeeded');
  assert.equal((await invoke('chat:listMessages',{projectId})).filter(m=>m.role==='user').length,1);
});

test('streaming sends every chunk in order, emits each phase once and reuses unchanged redaction keys',async t => {
  const {invoke,steps,events,backend,runtime,service} = await setup(t);
  const decrypt = backend.decryptString;
  let count = 0;
  backend.decryptString = data => { count++; return decrypt(data); };
  await configureModel(invoke,'synthetic-first-credential');
  const chunks = Array.from({length:128},(_,i) => '段' + i);
  steps.push({chunks,thinkingChunks:['梳理','资料']});
  const start = count;
  const run = await invoke('chat:send',{text:'测试流式回复'});
  assert.equal((await finished(runtime,run.runId)).status,'committed');
  const seen = events.filter(e => e.runId === run.runId);
  assert.equal(seen.filter(e => e.type === 'text_delta').map(e => e.delta).join(''),chunks.join(''));
  assert.equal(seen.filter(e => e.type === 'activity' && e.phase === 'typing').length,1);
  assert.ok(count - start < 10,'stream performed ' + (count - start) + ' decryptions');
  await configureModel(invoke,'synthetic-second-credential');
  assert.equal(service.publicValue('synthetic-first-credential synthetic-second-credential'),'[密钥已隐藏] [密钥已隐藏]');
});

test('desktop subscribers share a single bridge and detach independently',async t => {
  const previous = globalThis.window;
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const {subscribe} = await import('../apps/desktop/api.js');
  let send, attached = 0, detached = 0;
  globalThis.window = {crewlink:{onEvent(callback) { attached++; send = callback; return () => detached++; }}};
  const calls = [];
  const offA = subscribe(e => calls.push('A' + e.delta)), offB = subscribe(e => calls.push('B' + e.delta));
  assert.equal(attached,1);
  send({type:'text_delta',delta:'一'});
  offA(); offA();
  assert.equal(detached,0);
  send({type:'text_delta',delta:'二'});
  offB();
  assert.deepEqual(calls,['A一','B一','B二']);
  assert.equal(detached,1);
});

test('U-142 file search opens the exact attachment, employee delivery and import with separate sources',async t=>{
  const {invoke,runtime,dataDir,opened}=await setup(t);
  const {id:roomId,localDir}=await invoke('project:create',{name:'核文件'});
  const source=join(dataDir,'材料附件.txt');
  writeFileSync(source,'附件');
  const attachment=await runtime.attachments.stage(roomId,{path:source},DESKTOP_ACTOR);
  const base={roomId,visibilityScope:'file_read_required',audience:['local-owner:owner'],fileIds:[roomId]};
  runtime.workspaceStore.appendMessage({...base,messageId:'attachment',role:'user',text:'请核对',attachments:[attachment]},DESKTOP_ACTOR);
  const {relPath}=await invoke('project:createDeliverable',{projectId:roomId,relPath:'材料交付.txt',text:'交付',uploadId:'created'});
  runtime.workspaceStore.appendMessage({...base,messageId:'output',role:'assistant',text:'交付：`'+relPath+'`'},
    {kind:'local-employee',employeeId:'steward',callerId:'runtime'});
  await runtime.fileGateway.importProjectFile({projectId:roomId,actor:DESKTOP_ACTOR,relPath:'材料导入.txt',data:Buffer.from('导入')});
  const {results}=await invoke('chat:search',{roomId,filter:'file',query:'材料',paged:true});
  assert.equal(results.length,3);
  const contents=[];
  for (const result of results) {
    const [file]=result.attachments;
    if (file.relPath) assert.equal(file.versionNumber,1);
    const target={roomId,...(file.versionId && {versionId:file.versionId}),...(result.messageId && {messageId:result.messageId}),
      ...(file.relPath?{kind:'project-file',relPath:file.relPath}:{kind:'attachment',attachmentId:file.id})};
    await invoke('deliverables:openWith',target);
    contents.push(readFileSync(opened.at(-1),'utf8'));
    if (target.kind==='attachment') {
      assert.notEqual(opened.at(-1),source);
      writeFileSync(opened.at(-1),'副本改动');
      await invoke('deliverables:openWith',target);
      assert.equal(readFileSync(opened.at(-1),'utf8'),'附件');
    } else assert.equal(opened.at(-1),join(localDir,file.relPath));
  }
  assert.deepEqual(contents.sort(),['交付','导入','附件'].sort());
});

test('U-168 · 转写密钥按实际地址加密隔离，重启、快照、模型请求与管家回读均不暴露凭据', async t => {
  const { createSetupTools } = await import('../packages/runtime/setup-tools.mjs');
  const { snapshot } = await import('../packages/runtime/profile-snapshot.mjs');
  const { close, invoke, runtime, service, dataDir, backend, steps, observed, events } = await setup(t);
  const read = () => invoke('meeting:transcription');
  const save = patch => invoke('meeting:saveTranscription', patch);
  const apiKey = randomBytes(32).toString('hex'), replacement = randomBytes(24).toString('hex');
  const cloud = {engine:'cloud',baseUrl:'https://voice.example.test/v1',model:'whisper-large-v3-turbo',language:'zh'};
  const ctx = { actor:DESKTOP_ACTOR, roomId:'private:local-owner:owner:steward', employeeId:'steward',
    confirmSetup:prompt => { assert.ok(!JSON.stringify(prompt).includes(apiKey)); return {selectedIds:['confirm']}; } };
  const update = 'crewlink_update_meeting_transcription', status = 'crewlink_get_setup_status';
  const tools = createSetupTools(runtime);
  assert.equal((await read()).engine,'local');
  for (const baseUrl of ['http://voice.example.test','https://user:pass@example.test','https://example.test/?key=test','file:///tmp/a'])
    await assert.rejects(save({baseUrl,apiKey}),{code:'meeting/invalid-settings'});
  await assert.rejects(save({hasApiKey:true}),{code:'ipc/invalid-payload'});
  await assert.rejects(save({model:apiKey,apiKey}),{code:'meeting/invalid-key'});
  assert.deepEqual(await save({...cloud,baseUrl:cloud.baseUrl+'///',apiKey}),{...cloud,hasApiKey:true});
  assert.deepEqual(tools.execute(status,{includeMeetingTranscription:true},ctx).meetingTranscription,{...cloud,hasApiKey:true});
  for (const args of [{apiKey},{apiKey:''},{hasApiKey:false},{}])
    assert.throws(()=>tools.execute(update,args,ctx),{code:'setup/invalid-arguments'});
  for (const scope of [{external:true},{foreignSource:true},{projectId:'group'},{employeeId:'other'}])
    assert.throws(()=>tools.execute(update,{engine:'local'},{...ctx,...scope}),{code:'auth/setup-denied'});
  const switched = await tools.execute(update,{baseUrl:'https://other.example.test/v1'},ctx);
  assert.equal(switched.meetingTranscription.hasApiKey,false);
  assert.equal(runtime.workspaceStore.getMeetingApiKey(),null);
  const endpoint = cloud.baseUrl+'/audio/transcriptions';
  await tools.execute(update,{baseUrl:endpoint+'/',language:'',model:'custom/asr'},ctx);
  const expected = {...cloud,baseUrl:endpoint,model:'custom/asr',language:'',hasApiKey:true};
  assert.deepEqual(await read(),expected);
  assert.equal(runtime.workspaceStore.getMeetingApiKey(),apiKey);
  await configureModel(invoke,'private-provider-fixture');
  steps.push({tool:status,args:{includeMeetingTranscription:true}},{text:'已核对'});
  const run = await invoke('chat:send',{employeeId:'steward',text:'读取转写设置'});
  assert.equal((await finished(runtime,run.runId)).status,'committed');
  assert.match(JSON.stringify(observed.at(-1).context),/custom\/asr/);
  const output = [events,observed,await invoke('runtime:bootstrap'),await invoke('operations:query'),
    snapshot(dataDir,DESKTOP_ACTOR,service.publicValue,runtime),service.publicValue(apiKey)];
  assert.ok(!JSON.stringify(output).includes(apiKey));
  for (const file of readdirSync(dataDir,{recursive:true,withFileTypes:true}).filter(entry=>entry.isFile()))
    assert.ok(!readFileSync(join(file.parentPath,file.name)).includes(apiKey),file.name);
  await close();
  const secretService = new SecretService({filePath:join(dataDir,'secrets.json'),backend});
  const reopened = createCrewLinkRuntime({dataDir,secretService,localSkillDirs:[]});
  const desktop = createDesktopService({runtime:reopened,dataDir,secretService,partnerLoopback:true});
  try {
    const router = registerDesktopRoutes(new IpcRouter(trust),desktop);
    const dispatch = patch => router.dispatch('crewlink:meeting:saveTranscription',event(),patch);
    assert.deepEqual(createSetupTools(reopened).execute(status,{includeMeetingTranscription:true},ctx).meetingTranscription,expected);
    assert.equal(reopened.workspaceStore.getMeetingApiKey(),apiKey);
    assert.deepEqual(await dispatch({apiKey:replacement}),expected);
    assert.equal(reopened.workspaceStore.getMeetingApiKey(),replacement);
    assert.equal((await dispatch({apiKey:''})).hasApiKey,false);
    assert.equal(reopened.workspaceStore.getMeetingApiKey(),null);
    assert.equal((await dispatch({engine:'local'})).engine,'local');
  } finally { await desktop.close(); await reopened.close(); }
});

test('U-168 · 安全存储不可用时拒绝落盘，管家确认期间变更目标则拒绝过期方案', async t => {
  const { createSetupTools } = await import('../packages/runtime/setup-tools.mjs');
  const { invoke,runtime,backend } = await setup(t);
  backend.isEncryptionAvailable=()=>false;
  await assert.rejects(invoke('meeting:saveTranscription',{engine:'cloud',apiKey:'fixture-only'}),{code:'meeting/key-storage'});
  assert.equal((await invoke('meeting:transcription')).engine,'local');
  const ctx={actor:DESKTOP_ACTOR,roomId:'private:local-owner:owner:steward',employeeId:'steward',
    confirmSetup:async prompt=>{
      assert.match(prompt.question,/音频分段将发送至所选云端语音服务/);
      await invoke('meeting:saveTranscription',{baseUrl:'https://new.example.test/v1'});
      return {selectedIds:['confirm']};
    }};
  await assert.rejects(createSetupTools(runtime).execute('crewlink_update_meeting_transcription',{engine:'cloud'},ctx),
    {code:'setup/plan-changed'});
  assert.equal((await invoke('meeting:transcription')).engine,'local');
});

test('U-168 · 配置写入失败不替换或清空旧密钥，不能跨地址清空',async t=>{
  const { DatabaseSync } = await import('node:sqlite');
  const { invoke, runtime, dataDir } = await setup(t);
  const save = patch => invoke('meeting:saveTranscription',patch);
  const apiKey = randomBytes(32).toString('hex');
  const previous = await save({engine:'cloud',apiKey});
  const db = new DatabaseSync(join(dataDir,'workspace.sqlite'));
  try {
    db.exec(`CREATE TRIGGER reject_settings BEFORE UPDATE ON settings WHEN NEW.id='meetingTranscription'
      BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
    for (const replacement of [randomBytes(32).toString('hex'),'']) {
      await assert.rejects(save({model:'new-model',apiKey:replacement}));
      assert.ok(runtime.workspaceStore.getMeetingApiKey()===apiKey,'original credential should survive');
      assert.deepEqual(await invoke('meeting:transcription'),previous);
    }
    db.exec('DROP TRIGGER reject_settings');
    await assert.rejects(save({baseUrl:'https://other.example.test/v1',apiKey:''}),{code:'meeting/invalid-settings'});
    assert.deepEqual(await invoke('meeting:transcription'),previous);
  } finally { db.close(); }
});

test('U-182 · 后台进程在回复已提交后仍可从原会话查看、单独停止，拒绝串会话与注入参数',async t=>{
  const {runtime,invoke,steps,dataDir}=await setup(t);
  await configureModel(invoke,'test-key');
  const employeeId='steward',roomId='private:local-owner:owner:steward';
  runtime.workspaceStore.updateEmployee(employeeId,{sandbox:'danger_full_access',approval:'never'},DESKTOP_ACTOR);
  steps.push({tool:'run_shell',args:{command:process.execPath,args:['-e',
    'console.log("ready token=sample-sensitive"); setTimeout(()=>{},30000)'],cwd:dataDir,timeoutMs:10}},
    {text:'进程已转到后台。'});
  const {runId}=await invoke('chat:send',{employeeId,text:'启动本机任务'});
  assert.equal((await finished(runtime,runId)).status,'committed');
  const message=(await invoke('chat:listMessages',{employeeId})).find(m=>m.role==='assistant' && m.runId===runId);
  const trace=await invoke('chat:trace',{roomId,messageId:message.messageId,section:'process'});
  const step=trace.process.find(s=>s.toolName==='run_shell');
  assert.equal(step.outcome,'running');
  const query={roomId,runId,callId:step.callId,jobId:step.result.details.jobId,action:'status'};
  const call=patch=>invoke('chat:commandJob',{...query,...patch});
  await assert.rejects(call({command:'unexpected'}),{code:'ipc/invalid-payload'});
  await assert.rejects(call({roomId:'private:local-owner:owner:other'}));
  await assert.rejects(call({callId:'another-call'}));
  let state;
  for (let i=0;i<100;i++) {
    state=await call();
    if (state.stdout) break;
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.equal(state.state,'running');
  assert.match(state.stdout,/ready/);
  assert.doesNotMatch(JSON.stringify(state),/sample-sensitive/);
  assert.equal((await call({action:'stop'})).state,'stopped');
  assert.equal(runtime.runLedger.getRun(runId).status,'committed');
  assert.equal(runtime.runLedger.getToolCalls(runId)[0].outcome,'stopped');
  const saved=await invoke('chat:trace',{roomId,messageId:message.messageId,section:'process'});
  assert.equal(saved.process.find(row=>row.callId===step.callId).outcome,'stopped');
});
