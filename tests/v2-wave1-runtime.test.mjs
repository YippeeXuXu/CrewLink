import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime, providerSecretName, baseUrlOf, normalizeProviderAccount, normalizeProvider, UsageLedger } from '../packages/runtime/index.mjs';
import { SecretService } from '../electron/secret-service.mjs';
import { createDesktopService, DESKTOP_ACTOR as owner } from '../electron/desktop-service.mjs';
import { IpcRouter, registerDesktopRoutes } from '../electron/ipc-router.mjs';
import { BUILTIN_TEMPLATES } from '../packages/company-core/builtin-templates.js';

const remote = { kind: 'peer-human', callerId: 'peer', nodeId: 'a'.repeat(64) };
function backend() {
  const key = randomBytes(32);
  return { isEncryptionAvailable: () => true,
    encryptString(value) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv), body = Buffer.concat([c.update(value), c.final()]); return Buffer.concat([iv, c.getAuthTag(), body]); },
    decryptString(data) { const c = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); c.setAuthTag(data.subarray(12, 28)); return Buffer.concat([c.update(data.subarray(28)), c.final()]).toString(); } };
}
function stream(observed) {
  return (model, context, options) => {
    observed.push({ model, context, key: options.apiKey, reasoning: options.reasoning, reasoningEffort: options.reasoningEffort });
    const output = new AssistantMessageEventStream();
    const message = { role: 'assistant', content: [{ type: 'text', text: '已完成' }], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 12, output: 5, cacheRead: 3, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };
    queueMicrotask(() => output.push({ type: 'done', reason: 'stop', message })); return output;
  };
}
function fixture(t, fetchFn = async () => { throw new Error('offline'); }, { realStream = false } = {}) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-v2-'))), encryption = backend(), observed = [];
  let runtime, service, secrets, router;
  const trust = { fileUrl: 'file:///crewlink/index.html', webContentsId: 1 };
  function open() {
    secrets = new SecretService({ filePath: join(dataDir, 'secrets.json'), backend: encryption });
    runtime = createCrewLinkRuntime({ dataDir, secretService: secrets, fetchFn, streamFn: realStream ? undefined : stream(observed) });
    service = createDesktopService({ runtime, secretService: secrets, dataDir });
    router = registerDesktopRoutes(new IpcRouter(trust), service);
  }
  open();
  t.after(async () => { service.close(); await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { dataDir, observed, get runtime() { return runtime; }, get secrets() { return secrets; }, get service() { return service; },
    async restart() { service.close(); await runtime.close(); open(); },
    invoke(channel, payload = {}) { const frame = { url: trust.fileUrl, parent: null }; return router.dispatch(`crewlink:${channel}`, { sender: { id: 1, mainFrame: frame }, senderFrame: frame }, payload); } };
}
async function run(f, employeeId = 'steward') {
  const result = f.runtime.engine.startRun({ employeeId, text: '验证模型路由' }, owner);
  assert.equal((await result.completion).status, 'committed'); return f.observed.at(-1);
}

test('provider base URLs strip pasted endpoints and keep protocol-specific roots', () => {
  for (const suffix of ['/chat/completions/', '/RESPONSES///', '/models']) assert.equal(baseUrlOf(`https://api.commandcode.ai/provider/v1${suffix}`), 'https://api.commandcode.ai/provider/v1');
  assert.equal(baseUrlOf('https://api.anthropic.com/v1/messages'), 'https://api.anthropic.com');
  for (const url of ['https://user:key@host.test/v1', 'https://host.test/v1?key=secret', 'https://host.test/v1#secret', 'file:///tmp/models']) assert.throws(() => baseUrlOf(url), { code: 'provider/invalid-url' });
  for (const [url, apiKind, expected] of [
    ['https://api.commandcode.ai/provider/v1/chat/completions', 'openai-compatible', 'https://api.commandcode.ai/provider/v1'],
    ['https://host.test/v1/CHAT/Completions///', 'openai-compatible', 'https://host.test/v1'],
    ['https://host.test/v1/responses/', 'openai-compatible', 'https://host.test/v1'],
    ['https://host.test/v1/MODELS///', 'openai-compatible', 'https://host.test/v1'],
    ['https://api.anthropic.com/v1/messages', 'anthropic', 'https://api.anthropic.com'],
    ['https://host.test/proxy/V1/MESSAGES///', 'anthropic', 'https://host.test/proxy'],
    ['https://host.test/proxy/v1/models', 'anthropic', 'https://host.test/proxy'],
    ['https://api.anthropic.com/v1/', 'anthropic', 'https://api.anthropic.com'],
    ['http://localhost:8787/v1/', 'openai-compatible', 'http://localhost:8787/v1'],
  ]) {
    assert.equal(normalizeProviderAccount({ baseUrl: url, apiKind }).baseUrl, expected);
    assert.equal(normalizeProvider({ baseUrl: url, apiKind, modelId: 'test' }).baseUrl, expected);
  }
});

test('loopback gateways save, test, replace discovery and chat through real Pi without any auth header', async t => {
  const requests = []; let catalog = ['local-model'];
  const f = fixture(t, async (url, options) => {
    requests.push({ url: String(url), options });
    const headers = new Headers(options.headers);
    assert.equal(headers.has('authorization'), false); assert.equal(headers.has('x-api-key'), false);
    if (options.method === 'GET') return Response.json({ data: catalog.map(id => ({ id })) });
    if (!JSON.parse(options.body).stream) return Response.json({ choices: [{ message: { content: 'OK' } }] });
    const chunks = [
      { id: 'local', choices: [{ index: 0, delta: { role: 'assistant', content: '本机已完成' }, finish_reason: null }] },
      { id: 'local', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } },
    ];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  }, { realStream: true });
  for (const baseUrl of ['http://127.0.0.1:8787/v1', 'https://localhost:8787/v1', 'http://[::1]:8787/v1']) {
    const account = await f.invoke('provider:saveAccount', { vendor: 'magpie', baseUrl, apiKey: '', manualModels: ['local-model'] });
    assert.equal(account.hasApiKey, false);
    assert.equal((await f.invoke('provider:testConnection', { accountId: account.id, modelId: 'local-model' })).ok, true);
    await f.invoke('provider:discoverAccount', { accountId: account.id });
    catalog = ['replacement'];
    assert.deepEqual((await f.invoke('provider:discoverAccount', { accountId: account.id })).account.discoveredModels, ['replacement']);
    catalog = [];
    assert.deepEqual((await f.invoke('provider:discoverAccount', { accountId: account.id })).account.discoveredModels, []);
    catalog = ['local-model'];
    await f.invoke('defaultModel:save', { providerAccountId: account.id, modelId: 'local-model', reasoningEffort: 'off' });
    assert.equal(f.runtime.workspaceStore.resolveEmployeeModel({}).apiKeyOptional, true);
    const run = f.runtime.engine.startRun({ employeeId: 'steward', text: '验证本机接口' }, owner);
    assert.equal((await run.completion).status, 'committed');
  }
  const count = requests.length;
  const remote = await f.invoke('provider:testConnection', { baseUrl: 'https://localhost.example/v1' });
  assert.equal(remote.ok, false); assert.match(remote.message, /API Key/); assert.equal(requests.length, count);
});

test('provider testConnection IPC probes unsaved forms, reuses saved keys and returns safe Chinese diagnostics', async t => {
  let status = 200, failure = false, malformed = false;
  const requests = [], f = fixture(t, async (url, options) => {
    requests.push({ url, options });
    if (failure) throw new DOMException('secret-connection-key in upstream error', 'TimeoutError');
    if (status !== 200) return Response.json({ error: { message: 'secret-connection-key' } }, { status });
    if (malformed) return new Response('<html>login</html>');
    return Response.json({ choices: [{ message: { content: 'OK' } }], content: [{ type: 'text', text: 'OK' }], data: [{ id: 'deepseek/deepseek-v4.1-flash' }] });
  });
  const baseUrl = 'https://api.commandcode.ai/provider/v1/chat/completions', modelId = 'deepseek/deepseek-v4.1-flash';
  const probe = { baseUrl, modelId, apiKind: 'openai-compatible', apiKey: 'secret-connection-key' };
  const before = f.runtime.workspaceStore.listProviderAccounts();
  let result = await f.invoke('provider:testConnection', probe);
  assert.equal(result.ok, true); assert.equal(result.status, 200); assert.ok(result.latencyMs >= 0);
  assert.equal(result.normalizedBaseUrl, 'https://api.commandcode.ai/provider/v1'); assert.equal(result.modelId, modelId);
  assert.match(result.message, /^连接成功（\d+ ms）$/);
  assert.deepEqual(Object.keys(result).sort(), ['ok', 'latencyMs', 'normalizedBaseUrl', 'modelId', 'status', 'message'].sort());
  assert.equal(requests.length, 1); assert.equal(requests[0].url, baseUrl); assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.redirect, 'error'); assert.ok(requests[0].options.signal);
  assert.deepEqual(JSON.parse(requests[0].options.body), { model: modelId, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1, stream: false });
  assert.deepEqual(f.runtime.workspaceStore.listProviderAccounts(), before);
  const account = await f.invoke('provider:saveAccount', { baseUrl, apiKey: probe.apiKey, manualModels: [modelId] });
  for (const apiKey of [undefined, '', '   ']) {
    result = await f.invoke('provider:testConnection', { accountId: account.id, modelId, ...(apiKey === undefined ? {} : { apiKey }) });
    assert.equal(result.ok, true); assert.equal(requests.at(-1).options.headers.Authorization, `Bearer ${probe.apiKey}`);
    assert.doesNotMatch(JSON.stringify(result), /secret-connection-key/);
  }
  await f.invoke('provider:testConnection', { accountId: account.id, ...probe, apiKey: 'temporary-key' });
  assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer temporary-key');
  assert.equal(f.secrets.get(providerSecretName(account.id)), probe.apiKey);
  for (const [code, message] of [[401, '认证失败（HTTP 401），请检查 API Key'], [404, '接口地址或模型 ID 不存在（HTTP 404）'], [429, '请求被限流（HTTP 429）']]) {
    status = code; result = await f.invoke('provider:testConnection', probe);
    assert.equal(result.ok, false); assert.equal(result.status, code); assert.equal(result.message, message);
    assert.doesNotMatch(JSON.stringify(result), /secret-connection-key/);
  }
  failure = true; result = await f.invoke('provider:testConnection', probe);
  assert.equal(result.ok, false); assert.equal(result.status, null); assert.equal(result.message, '连接超时或网络不可达');
  failure = false; status = 200; malformed = true;
  result = await f.invoke('provider:testConnection', probe); assert.equal(result.ok, false); assert.match(result.message, /响应格式/);
  malformed = false;
  await f.invoke('provider:testConnection', { ...probe, modelId: '' });
  assert.equal(requests.at(-1).url, 'https://api.commandcode.ai/provider/v1/models'); assert.equal(requests.at(-1).options.method, 'GET');
  await f.invoke('provider:testConnection', { ...probe, apiKind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1/messages' });
  assert.equal(requests.at(-1).url, 'https://api.anthropic.com/v1/messages'); assert.equal(requests.at(-1).options.headers['x-api-key'], probe.apiKey);
  assert.equal(JSON.parse(requests.at(-1).options.body).max_tokens, 1);
  await f.invoke('provider:testConnection', { ...probe, modelId: '', apiKind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1/models' });
  assert.equal(requests.at(-1).url, 'https://api.anthropic.com/v1/models');
  const count = requests.length;
  await assert.rejects(f.runtime.providerRegistry.testConnection(probe, remote), { code: 'auth/local-owner-required' });
  await assert.rejects(f.invoke('provider:testConnection', { ...probe, actor: owner }), { code: 'ipc/invalid-payload' });
  result = await f.invoke('provider:testConnection', { baseUrl, modelId }); assert.equal(result.ok, false); assert.match(result.message, /API Key/);
  result = await f.invoke('provider:testConnection', { ...probe, baseUrl: 'not-a-url' }); assert.equal(result.ok, false); assert.match(result.message, /地址/);
  assert.equal(requests.length, count);
});

test('saved legacy Command Code endpoint routes the global default through real AgentEngine and Pi using injected fetch', async t => {
  const requests = [], modelId = 'deepseek/deepseek-v4.1-flash', endpoint = 'https://api.commandcode.ai/provider/v1/chat/completions';
  const f = fixture(t, async (url, options) => {
    requests.push({ url: String(url), options });
    if (options.method === 'GET') return Response.json({ data: [{ id: modelId }] });
    const chunks = [
      { id: 'completion', choices: [{ index: 0, delta: { role: 'assistant', content: '连接已恢复' }, finish_reason: null }] },
      { id: 'completion', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  }, { realStream: true });
  const account = await f.invoke('provider:saveAccount', { baseUrl: endpoint, manualModels: [modelId], apiKey: 'saved-command-key' });
  await f.invoke('defaultModel:save', { providerAccountId: account.id, modelId, reasoningEffort: 'off' });
  const db = new DatabaseSync(join(f.dataDir, 'workspace.sqlite'));
  try { db.prepare('UPDATE provider_accounts SET data = ? WHERE id = ?').run(JSON.stringify({ ...account, baseUrl: endpoint }), account.id); } finally { db.close(); }
  await f.restart();
  assert.equal((await f.invoke('runtime:bootstrap')).providerAccounts.find(x => x.id === account.id).baseUrl, 'https://api.commandcode.ai/provider/v1');
  await f.invoke('provider:discoverAccount', { accountId: account.id });
  assert.equal(requests.at(-1).url, 'https://api.commandcode.ai/provider/v1/models');
  const run = f.runtime.engine.startRun({ text: '你好' }, owner);
  assert.equal((await run.completion).status, 'committed');
  const posts = requests.filter(x => x.options.method === 'POST'); assert.equal(posts.length, 1);
  assert.equal(posts[0].url, endpoint); assert.equal(JSON.parse(posts[0].options.body).model, modelId);
  assert.equal(new Headers(posts[0].options.headers).get('authorization'), 'Bearer saved-command-key');
  assert.equal(posts[0].options.redirect, 'error');
  assert.ok((await f.invoke('chat:listMessages', { employeeId: 'steward' })).some(x => x.text === '连接已恢复'));
});

test('v2 accounts isolate same-vendor keys, discover both protocols, sort/deduplicate and persist without plaintext', async t => {
  const requests = [], f = fixture(t, async (url, options) => {
    requests.push({ url, options });
    const key = options.headers.Authorization ?? options.headers['x-api-key'];
    return Response.json({ data: key.includes('second-secret') ? [{ id: 'gpt-b' }] : key.includes('claude-secret') ? [{ id: 'claude-b' }, { id: 'claude-a' }, { id: 'claude-b' }] : [{ id: 'gpt-z' }, { id: 'gpt-a' }, { id: 'gpt-z' }] });
  });
  const a = await f.invoke('provider:saveAccount', { vendor: 'openai', label: '账户甲', apiKey: 'first-secret' });
  const b = await f.invoke('provider:saveAccount', { vendor: 'openai', label: '账户乙', apiKey: 'second-secret' });
  const c = await f.invoke('provider:saveAccount', { vendor: 'anthropic', apiKey: 'claude-secret' });
  assert.notEqual(a.id, b.id); assert.deepEqual(a.discoveredModels, ['gpt-a', 'gpt-z']); assert.deepEqual(b.discoveredModels, ['gpt-b']); assert.deepEqual(c.discoveredModels, ['claude-a', 'claude-b']);
  assert.equal(f.secrets.get(providerSecretName(a.id)), 'first-secret'); assert.equal(f.secrets.get(providerSecretName(b.id)), 'second-secret');
  assert.equal(requests[0].url, 'https://api.openai.com/v1/models'); assert.equal(requests[1].options.headers.Authorization, 'Bearer second-secret');
  assert.equal(requests[2].url, 'https://api.anthropic.com/v1/models'); assert.equal(requests[2].options.headers['x-api-key'], 'claude-secret'); assert.equal(requests[2].options.headers['anthropic-version'], '2023-06-01');
  assert.ok(requests.every(x => x.options.method === 'GET' && x.options.redirect === 'error'));
  await f.invoke('provider:saveAccount', { id: c.id, vendor: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' });
  await f.invoke('provider:discoverAccountModels', { accountId: c.id }); assert.equal(requests.at(-1).url, 'https://api.anthropic.com/v1/models');
  const before = await f.invoke('runtime:bootstrap');
  for (const key of ['first-secret', 'second-secret', 'claude-secret']) {
    assert.ok(!JSON.stringify(before).includes(key));
    assert.ok(!readFileSync(join(f.dataDir, 'secrets.json'), 'utf8').includes(key));
    assert.ok(!readFileSync(join(f.dataDir, 'workspace.sqlite')).includes(Buffer.from(key)));
    const wal = join(f.dataDir, 'workspace.sqlite-wal'); if (existsSync(wal)) assert.ok(!readFileSync(wal).includes(Buffer.from(key)));
  }
  await f.restart(); assert.deepEqual((await f.invoke('runtime:bootstrap')).providerAccounts, before.providerAccounts);
  await f.invoke('provider:removeAccount', { accountId: a.id });
  assert.equal(f.secrets.has(providerSecretName(a.id)), false); assert.equal(f.secrets.get(providerSecretName(b.id)), 'second-secret');
  assert.equal((await f.invoke('runtime:bootstrap')).providerAccounts.find(x => x.id === b.id).hasApiKey, true);
});

test('v2 discovery failure is Chinese, never leaks SDK errors, preserves manual/last discovered models and rejects stale results', async t => {
  let mode = 'success', release, started;
  const f = fixture(t, async () => {
    if (mode === 'wait') { started(); await new Promise(resolve => { release = resolve; }); }
    if (mode === 'network') throw new Error('leaked-api-secret response body');
    if (mode === 'unsupported') return new Response('', { status: 404 });
    if (mode === 'unauthorized') return new Response('', { status: 401 });
    return Response.json({ data: [{ id: 'real-model' }] });
  });
  const account = await f.invoke('provider:saveAccount', { vendor: 'custom', baseUrl: 'https://models.example/v1', apiKey: 'leaked-api-secret', manualModels: ['manual-b', 'manual-a', 'manual-b'] });
  for (mode of ['network', 'unsupported', 'unauthorized']) {
    const result = await f.invoke('provider:discoverAccountModels', { accountId: account.id });
    assert.equal(result.discovery, 'unavailable'); assert.equal(result.manualInputAllowed, true); assert.match(result.reason, /[\u4e00-\u9fff]/); assert.doesNotMatch(JSON.stringify(result), /leaked-api-secret/);
    assert.deepEqual(result.account.discoveredModels, ['real-model']); assert.deepEqual(result.account.manualModels, ['manual-a', 'manual-b']);
  }
  mode = 'wait'; const entered = new Promise(resolve => { started = resolve; });
  const pending = f.invoke('provider:discoverAccountModels', { accountId: account.id }); await entered;
  await f.invoke('provider:saveAccount', { id: account.id, vendor: 'custom', baseUrl: 'https://new.example/v1' });
  release(); await assert.rejects(pending, { code: 'provider/account-changed' });
  assert.deepEqual((await f.invoke('runtime:bootstrap')).providerAccounts.find(x => x.id === account.id).discoveredModels, []);
  const noKey = await f.invoke('provider:saveAccount', { vendor: 'siliconflow' });
  assert.equal((await f.invoke('provider:discoverAccountModels', { accountId: noKey.id })).discovery, 'unavailable');
  for (const bad of [{ vendor: 'other' }, { vendor: 'openai', enabled: 'yes' }, { vendor: 'custom', baseUrl: 'https://user:pass@host.test' }]) await assert.rejects(f.invoke('provider:saveAccount', bad));
});

test('Magpie discovery persists per-model efforts and Pi sends the inherited or employee selection unchanged', async t => {
  const flash = 'auto/deepseek-v4.1-flash', astra = 'codex/gpt-6.3-astra';
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  const data = [
    { id: flash, reasoning: true, reasoning_levels: ['low', 'high', 'max'] },
    { id: astra, supported_reasoning_levels: levels.map(effort => ({ effort })) },
    { id: 'alias', supported_reasoning_efforts: ['low', 'xhigh'] },
  ];
  const requests = [];
  const f = fixture(t, async (_, init) => {
    if (init.method === 'GET') return Response.json({ data });
    requests.push(JSON.parse(init.body));
    const chunk = { id: '1', choices: [{ index: 0, delta: { content: '收到' }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  }, { realStream: true });
  const account = await f.invoke('provider:saveAccount', { vendor: 'magpie', apiKey: '' });
  const providerAccountId = account.id;
  assert.deepEqual(account.reasoningLevelsByModel, { [flash]: ['low', 'high', 'max'], [astra]: levels, alias: ['low', 'xhigh'] });
  await f.invoke('defaultModel:save', { providerAccountId, modelId: flash, reasoningEffort: 'max' });
  await f.restart();
  await run(f);
  assert.equal(requests.at(-1).reasoning_effort, 'max');
  const employee = await f.invoke('employee:create', { name: '测试', providerAccountId, modelId: astra, reasoningEffort: 'persistent' });
  assert.equal(employee.reasoningEffort, 'persistent');
  for (const reasoningEffort of [...levels, 'none', 'off']) {
    await f.invoke('employee:update', { employeeId: employee.id, patch: { reasoningEffort } });
    await run(f, employee.id);
    const body = requests.at(-1);
    assert.equal(body.model, astra);
    assert.equal(body.reasoning_effort, reasoningEffort === 'off' ? undefined : reasoningEffort);
  }
});

test('refreshing a legacy account only replaces declared levels, preserving model selections even on failure', async t => {
  let data = [{ id: 'picked', reasoning_levels: ['high', 'max'] }, { id: 'hidden', reasoning_levels: ['low'] }];
  const f = fixture(t, async () => data ? Response.json({ data }) : new Response(null, { status: 503 }));
  const account = f.runtime.workspaceStore.saveProviderAccount({ vendor: 'magpie', discoveredModels: ['picked'], manualModels: ['manual'] }, owner);
  const refresh = async () => (await f.invoke('provider:discoverAccount', { accountId: account.id, metadataOnly: true })).account;
  const updated = await refresh();
  assert.deepEqual(updated.discoveredModels, ['picked']);
  assert.deepEqual(updated.manualModels, ['manual']);
  assert.deepEqual(updated.reasoningLevelsByModel, { picked: ['high', 'max'] });
  data = null;
  assert.deepEqual((await refresh()).reasoningLevelsByModel, updated.reasoningLevelsByModel);
  data = [{ id: 'picked', reasoning: true }];
  assert.deepEqual((await refresh()).reasoningLevelsByModel, {});
  await assert.rejects(f.invoke('provider:saveAccount', { id: account.id, reasoningLevelsByModel: { picked: ['max'] } }), { code: 'ipc/invalid-payload' });
});

test('v2 employee model routing honors account, model and all effort levels, inherits defaults and falls back when unavailable', async t => {
  const f = fixture(t);
  const a = await f.invoke('provider:saveAccount', { vendor: 'openai', apiKey: 'key-openai', manualModels: ['global-model', 'other-model'] });
  const b = await f.invoke('provider:saveAccount', { vendor: 'anthropic', apiKey: 'key-anthropic', manualModels: ['employee-model'] });
  await f.invoke('defaultModel:save', { providerAccountId: a.id, modelId: 'global-model', reasoningEffort: 'low' });
  const e = await f.invoke('employee:create', { name: '独立配置', providerAccountId: b.id, modelId: 'employee-model', reasoningEffort: 'high', avatarPreset: 'reviewer', avatarTone: 'violet' });
  let seen = await run(f, e.id);
  assert.equal(seen.model.provider, 'anthropic'); assert.equal(seen.model.id, 'employee-model'); assert.equal(seen.key, 'key-anthropic'); assert.equal(seen.reasoning, 'high'); assert.equal(seen.reasoningEffort, 'high');
  for (const effort of ['off', 'low', 'medium', 'high', 'inherit']) {
    await f.invoke('employee:update', { employeeId: e.id, patch: { reasoningEffort: effort } }); seen = await run(f, e.id);
    assert.equal(seen.reasoningEffort, effort === 'inherit' ? 'low' : effort); assert.equal(seen.reasoning, effort === 'off' ? undefined : effort === 'inherit' ? 'low' : effort);
  }
  await f.invoke('employee:update', { employeeId: e.id, patch: { providerAccountId: null, modelId: 'other-model', reasoningEffort: 'inherit' } });
  seen = await run(f, e.id); assert.equal(seen.model.id, 'other-model'); assert.equal(seen.key, 'key-openai');
  await f.invoke('employee:update', { employeeId: e.id, patch: { providerAccountId: b.id, modelId: 'missing-model' } });
  seen = await run(f, e.id); assert.equal(seen.model.id, 'global-model'); assert.equal(seen.key, 'key-openai');
  await f.invoke('employee:update', { employeeId: e.id, patch: { providerAccountId: b.id, modelId: 'employee-model' } });
  await f.invoke('provider:saveAccount', { id: b.id, vendor: 'anthropic', enabled: false });
  seen = await run(f, e.id); assert.equal(seen.model.id, 'global-model'); assert.equal(seen.reasoning, 'low');
  const profile = { displayName: '顺桉', avatarPreset: 'partner', avatarTone: 'coral' };
  await f.invoke('userProfile:save', profile); await f.restart();
  const data = await f.invoke('runtime:bootstrap'); assert.deepEqual(data.userProfile, profile); assert.equal(data.employees.find(x => x.id === e.id).avatarTone, 'violet');
  assert.equal((await run(f)).model.id, 'global-model');
  const config = f.runtime.workspaceStore.resolveEmployeeModel(f.runtime.workspaceStore.getEmployee('steward'));
  const binding = f.runtime.providerRegistry.createBinding(config);
  await f.invoke('provider:saveAccount', { id: a.id, vendor: 'openai', baseUrl: 'https://changed.example/v1' });
  assert.throws(() => binding.getApiKey(), { code: 'provider/account-changed' });
});

test('v2 old SQLite and desktop settings migrate once, keep keys independent and never restore removed accounts', async t => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-v2-migrate-'))), encryption = backend();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const secrets = new SecretService({ filePath: join(dataDir, 'secrets.json'), backend: encryption }); secrets.set('provider.deepseek', 'old-deepseek-key');
  const db = new DatabaseSync(join(dataDir, 'workspace.sqlite'));
  db.exec('CREATE TABLE employees (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  db.prepare('INSERT INTO employees VALUES(?,?)').run('steward', JSON.stringify({ id: 'steward', name: '默认管家', persona: '建部门、雇员工', department: '总经办', tags: ['old'], status: 'active', modelTier: 'reasoning', tools: [], providerConfig: { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', modelId: 'deepseek-reasoner', reasoning: true } })); db.close();
  const oldSettings = { provider: { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', models: { default: 'deepseek-chat', reasoning: 'deepseek-reasoner', fast: 'deepseek-chat' } }, preferences: { theme: 'dark', defaultWorkDir: '' } };
  writeFileSync(join(dataDir, 'desktop.json'), JSON.stringify(oldSettings));
  let runtime = createCrewLinkRuntime({ dataDir, secretService: secrets }), service = createDesktopService({ runtime, secretService: secrets, dataDir });
  t.after(async () => { service.close(); await runtime.close(); });
  let data = service.handlers['runtime:bootstrap']();
  assert.equal('provider' in JSON.parse(readFileSync(join(dataDir,'desktop.json'),'utf8')),false);
  assert.equal(data.providerAccounts.length, 1); assert.equal(data.defaultModelConfig.modelId, 'deepseek-chat'); assert.equal(data.providerAccounts[0].id, 'legacy-primary'); assert.equal(secrets.get(providerSecretName('legacy-primary')), 'old-deepseek-key');
  assert.equal(data.employees[0].modelId, 'deepseek-reasoner'); assert.equal(data.employees[0].reasoningEffort, 'medium'); assert.doesNotMatch(JSON.stringify(data.employees), /department|tags|建部门/);
  service.close(); await runtime.close();
  runtime = createCrewLinkRuntime({ dataDir, secretService: secrets }); service = createDesktopService({ runtime, secretService: secrets, dataDir });
  assert.equal(service.handlers['runtime:bootstrap']().providerAccounts.length, 1);
  service.handlers['provider:removeAccount']({ accountId: 'legacy-primary' });
  service.close(); await runtime.close(); runtime = createCrewLinkRuntime({ dataDir, secretService: secrets }); service = createDesktopService({ runtime, secretService: secrets, dataDir });
  data = service.handlers['runtime:bootstrap'](); assert.equal(data.providerAccounts.length, 0); assert.equal(data.defaultModelConfig.providerAccountId, null);
});

test('v2 bootstrap, clean employee schema, avatar templates and real project directory creation survive restart', async t => {
  const f = fixture(t), data = await f.invoke('runtime:bootstrap');
  for (const field of ['company', 'userProfile', 'defaultProjectsRoot', 'providerAccounts', 'defaultModelConfig', 'employees', 'employeeTemplates', 'projects', 'peerDms', 'outgoingLinks', 'joinedLinks', 'pendingApprovals', 'activeGrants', 'usageSummary', 'nodeIdentity', 'preferences']) assert.ok(Object.hasOwn(data, field), field);
  assert.equal(data.defaultProjectsRoot, join(f.dataDir, 'projects'));
  for (const template of data.employeeTemplates) {
    for (const field of ['role', 'category', 'summary', 'persona', 'avatarPreset', 'avatarTone']) assert.ok(template[field], `${template.key}.${field}`);
    assert.equal('skillIds' in template,false);
    const employee = await f.invoke('employee:applyTemplate', { templateKey: template.key }); assert.equal(employee.avatarPreset, template.avatarPreset); assert.equal(employee.avatarTone, template.avatarTone);
    assert.equal('skillIds' in employee,false);
  }
  for (const template of BUILTIN_TEMPLATES) {
    assert.ok(!Object.hasOwn(template,'department') && !Object.hasOwn(template,'tags'));
  }
  for (const patch of [{ department: '旧部门' }, { tags: [] }, { avatarTone: 'blue' }, { reasoningEffort: 'unknown' }]) await assert.rejects(f.invoke('employee:update', { employeeId: 'steward', patch }), { code: 'ipc/invalid-payload' });
  const clean = f.runtime.workspaceStore.createEmployee({ name: '清洁模型', department: '旧', tags: ['旧'] }, owner);
  assert.equal(Object.hasOwn(clean, 'department'), false); assert.equal(Object.hasOwn(clean, 'tags'), false);
  const a = await f.invoke('project:create', { name: '../中文/项目' }), b = await f.invoke('project:create', { name: '../中文/项目' });
  assert.equal(dirname(a.workspaceDir), data.defaultProjectsRoot); assert.equal(a.workspaceDir, a.localDir); assert.notEqual(a.workspaceDir, b.workspaceDir);
  assert.ok(statSync(a.workspaceDir).isDirectory()); assert.ok(statSync(b.workspaceDir).isDirectory()); assert.ok(!relative(data.defaultProjectsRoot, a.workspaceDir).startsWith('..'));
  const custom = join(f.dataDir, '指定工作区'), c = await f.invoke('project:create', { name: '指定', workspaceDir: custom }); assert.equal(c.workspaceDir, custom); assert.ok(statSync(custom).isDirectory());
  const direct = f.runtime.workspaceStore.createProject({ name: '直接运行时' }, owner); assert.ok(statSync(direct.workspaceDir).isDirectory());
  await f.restart(); const after = await f.invoke('runtime:bootstrap'); assert.equal(after.projects.find(x => x.id === a.id).workspaceDir, a.workspaceDir); assert.doesNotMatch(JSON.stringify(after.employees), /"department"|"tags"/);
});

test('external roles restrict project edits, assignment and copies independently, including after restart', async t => {
  const f = fixture(t), store = f.runtime.workspaceStore, files = f.runtime.fileGateway;
  const { id: projectId, localDir } = await f.invoke('project:create', { name: '协作范围', includeSteward: true });
  const employee = await f.invoke('employee:create', { name: '协作员工' });
  const { id: linkId, inviteCode, accessLevel } = await f.invoke('link:createInvite', { kind: 'project_group', projectId });
  assert.equal(accessLevel, 'coordinate');
  assert.equal(store.getProject(projectId).allowExternalDownload,true);
  await f.invoke('link:updateInviteGrant', {linkId,accessLevel:'read_only'});
  const { roomId } = await f.invoke('link:joinByCode', { inviteCode, broughtEmployeeIds: [employee.id] });
  const [human, peer] = Object.keys(store.getProject(projectId).grants).sort();
  const actor = {kind: 'peer-human', callerId: 'guest', nodeId: human.slice(6)};
  const request = { projectId, actor, relPath: 'source.txt' };
  writeFileSync(join(localDir, request.relPath), '原件');
  const source = await files.readProjectFile(request);
  assert.equal(source.text, '原件');
  await assert.rejects(files.writeProjectFile({ ...request, relPath: 'new.txt', text: '新增' }), {code: 'auth/file-access-denied'});
  await assert.rejects(f.invoke('chat:send', { projectId: roomId, text: '发言' }), {code:'auth/chat-denied'});
  await assert.rejects(f.invoke('link:updateInviteGrant', { linkId, fileGrant: 'read_and_deliver' }), {code:'ipc/invalid-payload'});
  await f.invoke('link:updateInviteGrant', {linkId,accessLevel:'participate'});
  assert.equal((await f.invoke('chat:send', { projectId: roomId, text: '发言' })).message.text, '发言');
  assert.equal(f.observed.length, 0);
  for (const principal of [human,peer]) {
    const cap = store.capabilities(projectId, principal);
    assert.equal(cap.canChat, true);
    assert.equal(cap.canInvokeEmployees, true);
    assert.equal(cap.canModifyOriginal, true);
  }
  await files.writeProjectFile({ ...request, relPath:'new.txt', text:'新增' });
  const change = () => files.writeProjectFile({ ...request, expectedSha256: source.sha256, text:'已修改' });
  await change();
  assert.equal((await files.readProjectBytes(request)).data.toString(), '已修改');
  await f.invoke('project:setExternalDownload', {projectId,allowExternalDownload:false});
  const policy = (principalId, accessLevel) => f.invoke('project:setExternalPolicy', { projectId, principalId, accessLevel });
  await policy(human, 'coordinate');
  assert.equal(store.capabilities(roomId, owner).isOwner, false);
  await assert.rejects(f.invoke('project:addMember',{projectId:roomId,employeeId:'steward'}),{code:'auth/project-owner-required'});
  await assert.rejects(f.invoke('project:setExternalDownload',{projectId:roomId,allowExternalDownload:true}),{code:'auth/project-owner-required'});
  assert.equal(readFileSync(join(localDir, request.relPath),'utf8'),'已修改');
  await assert.rejects(files.readProjectFile({...request,relPath:'../other.txt'}),{code:'file/unsafe-path'});
  await assert.rejects(files.readProjectBytes(request), { code: 'auth/file-access-denied' });
  await f.invoke('project:setExternalDownload', { projectId, allowExternalDownload: true });
  assert.equal((await files.readProjectBytes(request)).data.toString(), '已修改');
  await policy(peer, 'read_only');
  await assert.rejects(files.editProjectFile({ ...request, oldText:'已修改', newText:'越权' }), { code:'auth/file-access-denied' });
  await f.restart();
  // U-210: editing a brought employee changes the whole device grant, including after restart.
  assert.equal(f.runtime.workspaceStore.capabilities(projectId, human).canInvokeEmployees,false);
  assert.equal(f.runtime.workspaceStore.capabilities(roomId, owner).canChat,false);
  assert.equal(f.runtime.workspaceStore.capabilities(projectId, peer).canInvokeEmployees,false);
  await f.invoke('link:revokeInvite', { linkId });
  await assert.rejects(policy(human, 'coordinate'), { code: 'auth/not-member' });
});

test('legacy chat_only project and joined grants migrate to collaboration while explicit download restrictions persist', async t => {
  const f = fixture(t);
  const {id:projectId} = await f.invoke('project:create',{name:'旧授权', allowExternalDownload:false});
  const {id:linkId,inviteCode} = await f.invoke('link:createInvite',{kind:'project_group',projectId});
  const {roomId} = await f.invoke('link:joinByCode',{inviteCode});
  const row = f.runtime.workspaceStore.getProject(projectId);
  const [principal] = Object.keys(row.grants);
  row.grants[principal] = {accessLevel:'chat_only',fileGrant:'chat_only',allowExternalDownload:false};
  const db = new DatabaseSync(join(f.dataDir,'workspace.sqlite'));
  try {
    db.prepare('UPDATE projects SET data=? WHERE id=?').run(JSON.stringify(row), projectId);
    db.prepare("UPDATE outgoing_links SET accessLevel='same_as_owner', fileGrant='read_only' WHERE id=?").run(linkId);
    db.prepare("UPDATE joined_links SET accessLevel='chat_only', fileGrant='chat_only' WHERE roomId=?").run(roomId);
  } finally { db.close(); }
  await f.restart();
  const store = f.runtime.workspaceStore;
  for (const cap of [store.capabilities(projectId,principal), store.capabilities(roomId,owner)]) {
    assert.equal(cap.canChat,true);
    assert.equal(cap.canInvokeEmployees,true);
    assert.equal(cap.fileGrant,'read_and_deliver');
    assert.equal(cap.allowExternalDownload,false);
  }
  assert.equal(store.listOutgoingLinks(owner)[0].fileGrant,'read_only');
  await f.invoke('link:updateInviteGrant',{linkId,accessLevel:'participate'});
  assert.equal(store.capabilities(roomId,owner).fileGrant,'read_and_deliver');
  assert.equal(store.capabilities(roomId,owner).canModifyOriginal,true);
});

test('v2 local project invite/join adds peer and brought employees, grant updates reach file gateway, revoke disconnects all', async t => {
  const f = fixture(t), store = f.runtime.workspaceStore;
  const project = await f.invoke('project:create', { name: '联结项目' }); writeFileSync(join(project.workspaceDir, 'readme.txt'), '内部资料');
  const employee = await f.invoke('employee:create', { name: '带来的员工' });
  const link = await f.invoke('link:createInvite', { kind: 'project_group', projectId: project.id, accessLevel: 'read_only' });
  assert.match(link.inviteCode, /^crewlink:\/\/v1\//);
  const joined = await f.invoke('link:joinByCode', { inviteCode: link.inviteCode, broughtEmployeeIds: [employee.id] });
  assert.equal(joined.kind, 'project_group'); assert.notEqual(joined.roomId, project.id); assert.ok(store.getProject(joined.roomId)); assert.equal(joined.connectionStatus, 'local_preview');
  assert.deepEqual((await f.invoke('link:joinByCode', { inviteCode: link.inviteCode })).id, joined.id);
  let data = await f.invoke('runtime:bootstrap'), peer = data.outgoingLinks.find(x => x.id === link.id).joinedPeersJson[0];
  assert.equal(peer.employees[0].employeeId, employee.id);
  const actor = { kind: 'peer-human', callerId: 'local-preview', nodeId: peer.nodeId };
  assert.equal(store.capabilities(project.id, actor).fileGrant, 'read_only'); assert.equal(store.capabilities(project.id, peer.employees[0].principalId).fileGrant, 'read_only');
  assert.equal((await f.runtime.fileGateway.readProjectFile({ projectId: project.id, relPath: 'readme.txt', actor })).text, '内部资料');
  await f.invoke('link:updateInviteGrant', { linkId: link.id, accessLevel: 'coordinate' });
  await f.invoke('project:setExternalDownload', { projectId: project.id, allowExternalDownload: true });
  assert.equal(store.capabilities(project.id, actor).allowExternalDownload, true);
  assert.equal(store.listJoinedLinks(owner)[0].fileGrant, 'read_and_deliver');
  // Revocation and file operations share the same project queue: queued reads cannot use stale grants.
  const revoked = f.invoke('link:revokeInvite', { linkId: link.id });
  const denied = assert.rejects(f.runtime.fileGateway.readProjectFile({ projectId: project.id, relPath: 'readme.txt', actor }));
  await revoked; await denied;
  assert.deepEqual(store.capabilities(project.id, actor).roomIds, []); assert.equal(store.getProject(project.id).grants[peer.principalId], undefined);
  assert.equal(store.getProject(project.id).grants[peer.employees[0].principalId], undefined);
  assert.equal(store.listJoinedLinks(owner)[0].connectionStatus, 'offline'); assert.equal(store.getProject(joined.roomId).status, 'archived');
  await assert.rejects(f.invoke('link:joinByCode', { inviteCode: link.inviteCode }), { code: 'link/invite-unavailable' });
  await f.restart(); data = await f.invoke('runtime:bootstrap'); assert.equal(data.outgoingLinks[0].status, 'revoked'); assert.equal(data.joinedLinks[0].connectionStatus, 'offline');
});

test('v2 remove peer and leave joined preserve unrelated links and enforce local-owner for every link mutation', async t => {
  const f = fixture(t), s = f.runtime.workspaceStore, project = await f.invoke('project:create', { name: '精确撤权' });
  const a = await f.invoke('link:createInvite', { kind: 'project_group', projectId: project.id });
  const b = await f.invoke('link:createInvite', { kind: 'project_group', projectId: project.id, accessLevel: 'read_only' });
  const joinedA = await f.invoke('link:joinByCode', { inviteCode: a.inviteCode }), joinedB = await f.invoke('link:joinByCode', { inviteCode: b.inviteCode });
  let links = s.listOutgoingLinks(owner); const peerA = links[0].joinedPeersJson[0], peerB = links[1].joinedPeersJson[0];
  for (const actor of [undefined, remote, { kind: 'local-employee', callerId: 'employee', employeeId: 'steward' }]) {
    for (const action of [() => s.createInvite({ kind: 'peer_dm' }, actor), () => s.joinByCode({ inviteCode: a.inviteCode }, actor),
      () => s.updateInviteGrant({ linkId: a.id, fileGrant: 'read_only', allowExternalDownload: true }, actor), () => s.revokeInvite({ linkId: a.id }, actor),
      () => s.removePeer({ linkId: a.id, peerId: peerA.id }, actor), () => s.leaveJoined({ linkId: joinedA.id }, actor),
      () => f.runtime.providerRegistry.saveAccount({ vendor: 'openai' }, actor), () => f.runtime.providerRegistry.removeAccount('legacy-primary', actor)]) assert.throws(action, /auth\//);
    await assert.rejects(f.runtime.providerRegistry.discoverAccountModels('legacy-primary', actor), /auth\//);
  }
  await f.invoke('link:removePeer', { linkId: a.id, peerId: peerA.id });
  assert.deepEqual(s.capabilities(project.id, peerA.principalId).roomIds, []); assert.equal(s.capabilities(project.id, peerB.principalId).fileGrant, 'read_only');
  await f.invoke('link:leaveJoined', { linkId: joinedB.id }); assert.deepEqual(s.capabilities(project.id, peerB.principalId).roomIds, []);
  assert.ok(!s.listJoinedLinks(owner).some(x => x.id === joinedB.id)); assert.equal(s.getProject(joinedB.roomId).status, 'archived');
  assert.equal(s.listOutgoingLinks(owner).find(x => x.id === b.id).status, 'active');
  for (const input of [{ kind: 'peer_dm', projectId: project.id }, { kind: 'project_group' }]) await assert.rejects(f.invoke('link:createInvite', input));
  const parsed = JSON.parse(Buffer.from(a.inviteCode.split('/').at(-1), 'base64url').toString()); parsed.secret = 'f'.repeat(64);
  await assert.rejects(f.invoke('link:joinByCode', { inviteCode: `crewlink://v1/${Buffer.from(JSON.stringify(parsed)).toString('base64url')}` }), { code: 'link/invite-unavailable' });
  await assert.rejects(f.invoke('link:joinByCode', { inviteCode: 'https://evil.example' }), { code: 'link/invalid-code' });
});

test('v2 peer DM sends human messages in both directions without AI or usage, persists rooms and closes on leave', async t => {
  const f = fixture(t), before = await f.invoke('usage:summary');
  const link = await f.invoke('link:createInvite', { kind: 'peer_dm', label: '伙伴私聊' });
  assert.ok(link.dmRoomId); assert.equal((await f.invoke('runtime:bootstrap')).peerDms[0].kind, 'peer_dm');
  const joined = await f.invoke('link:joinByCode', { inviteCode: link.inviteCode });
  const a = await f.invoke('chat:send', { kind: 'peer_dm', roomId: link.dmRoomId, text: '你好，伙伴', triggerMessageId: 'human-first' });
  assert.equal(a.message.role, 'user'); assert.equal(a.runId, undefined); assert.equal(a.delivery, 'local_preview');
  const incoming = await f.invoke('chat:listMessages', { roomId: joined.roomId }); assert.equal(incoming[0].text, '你好，伙伴'); assert.match(incoming[0].authorPrincipalId, /^human:/);
  await f.invoke('chat:send', { dmRoomId: joined.roomId, text: '伙伴回复' });
  const host = await f.invoke('chat:listMessages', { roomId: link.dmRoomId }); assert.deepEqual(host.map(x => x.text), ['你好，伙伴', '伙伴回复']); assert.ok(host.every(x => x.role === 'user'));
  await f.invoke('chat:send', { roomId: link.dmRoomId, text: '你好，伙伴', triggerMessageId: 'human-first' }); assert.equal((await f.invoke('chat:listMessages', { roomId: link.dmRoomId })).length, 2);
  assert.throws(() => f.runtime.engine.startRun({ kind: 'peer_dm', roomId: joined.roomId, text: '不能误触发' }, owner), { code: 'chat/peer-dm-not-agent' });
  assert.equal(f.observed.length, 0); assert.deepEqual((await f.invoke('usage:summary')).totals, before.totals);
  await assert.rejects(f.invoke('chat:send', { roomId: joined.roomId, employeeId: 'steward', text: '不能混淆房间' }), { code: 'chat/invalid-room' });
  await assert.rejects(f.invoke('chat:send', { kind: 'peer_dm', text: '不能漏填房间' }), { code: 'chat/invalid-room' });
  await f.restart(); assert.equal((await f.invoke('chat:listMessages', { roomId: link.dmRoomId })).length, 2);
  await f.invoke('link:leaveJoined', { linkId: joined.id });
  await assert.rejects(f.invoke('chat:send', { roomId: joined.roomId, text: '已退出' }), { code: 'chat/room-unavailable' });
  await f.invoke('link:revokeInvite', { linkId: link.id });
  await assert.rejects(f.invoke('chat:send', { roomId: link.dmRoomId, text: '已撤销' }), { code: 'chat/room-unavailable' });
});

test('v2 legacy remote invite without a transport ticket remains local_preview and grants no authenticated access on the originating workspace', async t => {
  const host = fixture(t), guest = fixture(t), project = await host.invoke('project:create', { name: '跨端占位' });
  const link = host.runtime.workspaceStore.createInvite({kind:'project_group',projectId:project.id,accessLevel:'read_only'}, owner);
  const joined = await guest.invoke('link:joinByCode', { inviteCode: link.inviteCode });
  assert.equal(joined.connectionStatus, 'local_preview'); assert.equal(joined.hostNodeId, (await host.invoke('runtime:bootstrap')).nodeIdentity.nodeId);
  assert.ok(guest.runtime.workspaceStore.getProject(joined.roomId)); assert.equal(host.runtime.workspaceStore.listOutgoingLinks(owner)[0].joinedPeersJson.length, 0);
  await guest.invoke('link:leaveJoined', { linkId: joined.id }); assert.equal((await guest.invoke('runtime:bootstrap')).joinedLinks.length, 0);
});

test('v2 usage today/7d/all handles local calendar boundaries, retries, cache tokens, shares and unavailable sources', () => {
  const ledger = new UsageLedger(), now = new Date(2026, 11, 8, 12).getTime(), today = new Date(2026, 11, 8).getTime(), week = new Date(2026, 11, 2).getTime();
  const employees = [{ id: 'a', name: '员工甲', avatarPreset: 'analyst', avatarTone: 'coral' }, { id: 'b', name: '员工乙' }, { id: 'empty', name: '无用量' }], projects = [{ id: 'p', name: '项目' }];
  const add = (attemptId, createdAt, employeeId, tokens, status = 'provider_reported') => ledger.recordAttempt({ attemptId, runId: 'same-run', employeeId, projectId: 'p', createdAt, provider: 'openai', model: 'm', status,
    inputTokens: tokens, outputTokens: tokens, cachedTokens: tokens, cacheWriteTokens: tokens, outcome: attemptId === 'retry' ? 'failed' : 'succeeded' }, owner);
  try {
    add('old', week - 1, 'a', 1); add('week', week, 'a', 2); add('yesterday', today - 1, 'a', 3); add('retry', today, 'a', 5); add('today', now, 'b', 15); add('unknown', now, 'a', null, 'unavailable'); add('future', now + 1, 'a', 100);
    const daily = ledger.summary({ range: 'today', employees, projects, now });
    assert.deepEqual(daily.totals, { inputTokens: 20, outputTokens: 20, cachedTokens: 20, totalTokens: 80, requestCount: 3, missingCount: 1, unreportedCount: 1 });
    assert.equal(daily.byEmployee[0].sharePct, 25); assert.equal(daily.byEmployee[1].sharePct, 75); assert.equal(daily.byEmployee[0].sourceStatus, 'mixed'); assert.equal(daily.byEmployee[0].avatarPreset, 'analyst');
    assert.equal(daily.byEmployee[2].sourceStatus, 'unavailable'); assert.equal(daily.byEmployee[2].sharePct, 0); assert.equal(daily.byProject[0].sharePct, 100);
    const weekly = ledger.summary({ range: '7d', employees, projects, now }), all = ledger.summary({ employees, projects, now });
    assert.equal(weekly.totals.requestCount, 5); assert.equal(weekly.totals.totalTokens, 100); assert.equal(all.totals.requestCount, 6); assert.equal(all.range, 'all'); assert.equal(all.totals.totalTokens, 104);
    assert.throws(() => ledger.summary({ range: '30d' }));
  } finally { ledger.close(); }
});

test('v2 usage IPC validates ranges and filters old attempts, account and profile writes reject forged fields', async t => {
  const f = fixture(t);
  f.runtime.usageLedger.recordAttempt({ attemptId: 'ancient', runId: 'r', employeeId: 'steward', projectId: null, createdAt: 1, provider: 'openai', model: 'm', status: 'provider_reported', inputTokens: 1, outputTokens: 2, cachedTokens: 3, cacheWriteTokens: 0, outcome: 'succeeded' }, owner);
  assert.equal((await f.invoke('usage:summary', { range: 'today' })).totals.requestCount, 0); assert.equal((await f.invoke('usage:summary', { range: '7d' })).range, '7d'); assert.equal((await f.invoke('usage:summary')).totals.requestCount, 1);
  for (const [channel, payload] of [['usage:summary', { range: '30d' }], ['provider:saveAccount', { vendor: 'openai', hasApiKey: true }], ['provider:saveAccount', { vendor: 'openai', discoveredModels: ['forged'] }], ['defaultModel:save', { providerAccountId: 'legacy-primary', modelId: 'm', reasoningEffort: 'unknown' }], ['userProfile:save', { avatarTone: 'blue' }], ['link:createInvite', { kind: 'peer_dm', actor: owner }]]) await assert.rejects(f.invoke(channel, payload), { code: 'ipc/invalid-payload' });
});


test('v2 database-only migration retains all legacy employee models without desktop.json', async t => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-v2-db-migrate-'))), encryption = backend();
  const secrets = new SecretService({ filePath: join(dataDir, 'secrets.json'), backend: encryption }); secrets.set('provider.deepseek', 'database-migration-key');
  const db = new DatabaseSync(join(dataDir, 'workspace.sqlite'));
  db.exec('CREATE TABLE employees (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  for (const [id, modelId] of [['steward', 'deepseek-chat'], ['reasoner', 'deepseek-reasoner']]) db.prepare('INSERT INTO employees VALUES(?,?)').run(id,
    JSON.stringify({ id, name: id, persona: '', status: 'active', modelTier: 'default', tools: [], providerConfig: { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', modelId } }));
  db.close();
  const observed = [], runtime = createCrewLinkRuntime({ dataDir, secretService: secrets, streamFn: stream(observed) });
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  runtime.initialize(owner);
  assert.deepEqual(runtime.workspaceStore.listProviderAccounts()[0].manualModels, ['deepseek-chat', 'deepseek-reasoner']);
  for (const [employeeId, modelId] of [['steward', 'deepseek-chat'], ['reasoner', 'deepseek-reasoner']]) {
    const accepted = runtime.engine.startRun({ employeeId, text: '迁移路由' }, owner); assert.equal((await accepted.completion).status, 'committed');
    assert.equal(observed.at(-1).model.id, modelId); assert.equal(observed.at(-1).key, 'database-migration-key');
  }
});


test('protocol-only accounts round trip, discover both APIs and preserve legacy vendor defaults', async t => {
  const calls = [], f = fixture(t, async (url, init) => { calls.push({ url, headers: init.headers }); return Response.json({ data: [{ id: 'real-model' }] }); });
  for (const apiKind of ['openai-compatible', 'anthropic']) {
    const a = await f.invoke('provider:saveAccount', { label: '公司内网', apiKind, baseUrl: 'https://gateway.example/v1', apiKey: 'protocol-key' });
    assert.equal(a.apiKind, apiKind); assert.equal(a.label, '公司内网');
    assert.deepEqual(a.discoveredModels, ['real-model']);
    const call = calls.at(-1); assert.equal(call.url, 'https://gateway.example/v1/models');
    assert.equal(apiKind === 'anthropic' ? call.headers['x-api-key'] : call.headers.Authorization, apiKind === 'anthropic' ? 'protocol-key' : 'Bearer protocol-key');
    const saved = await f.invoke('provider:saveAccount', { id: a.id, label: '改名', enabled: false });
    assert.equal(saved.apiKind, apiKind); assert.equal(saved.enabled, false);
  }
  const legacy = await f.invoke('provider:saveAccount', { vendor: 'anthropic' });
  assert.equal(legacy.label, 'Anthropic'); assert.equal(legacy.apiKind, 'anthropic');
  await assert.rejects(f.invoke('provider:saveAccount', { apiKind: 'deepseek', baseUrl: 'https://gateway.example/v1' }), { code: 'ipc/invalid-payload' });
  await f.restart(); assert.equal((await f.invoke('runtime:bootstrap')).providerAccounts.filter(a => a.label === '改名').length, 2);
});


test('old SQLite account rows lacking protocol and label normalize on read and allow independent protocol edits', async t => {
  const calls = [], f = fixture(t, async (url, init) => { calls.push({ url, headers: init.headers }); return Response.json({ data: [{ id: 'model' }] }); });
  const account = await f.invoke('provider:saveAccount', { vendor: 'anthropic', apiKey: 'legacy-key' });
  const db = new DatabaseSync(join(f.dataDir, 'workspace.sqlite'));
  try { db.prepare("UPDATE provider_accounts SET data=json_remove(data, '$.apiKind', '$.label') WHERE id=?").run(account.id); } finally { db.close(); }
  const old = f.runtime.workspaceStore.getProviderAccount(account.id);
  assert.equal(old.label, 'Anthropic'); assert.equal(old.apiKind, 'anthropic');
  assert.equal((await f.invoke('runtime:bootstrap')).providerAccounts.find(row => row.id === account.id).apiKind, 'anthropic');
  const requestCount = calls.length;
  const changed = await f.invoke('provider:saveAccount', { id: account.id, apiKind: 'openai-compatible', baseUrl: 'https://relay.example/v1', label: '自定义中转' });
  assert.equal(changed.apiKind, 'openai-compatible'); assert.equal(changed.vendor, 'anthropic');
  // Changing the endpoint or protocol unbinds the old key, including for legacy rows.
  assert.equal(changed.hasApiKey, false); assert.equal(f.secrets.has(providerSecretName(account.id)), false);
  assert.equal((await f.invoke('provider:discoverAccount', { accountId: account.id })).discovery, 'unavailable');
  assert.equal(calls.length, requestCount);
  await f.invoke('provider:saveAccount', { id: account.id, apiKey: 'relay-key' });
  assert.equal((await f.invoke('provider:discoverAccount', { accountId: account.id })).discovery, 'available');
  assert.ok(calls.length > requestCount);
  assert.equal(calls.at(-1).headers.Authorization, 'Bearer relay-key'); assert.equal(calls.at(-1).url, 'https://relay.example/v1/models');
  await f.restart(); assert.equal(f.runtime.workspaceStore.getProviderAccount(account.id).apiKind, 'openai-compatible');
});

test('provider model chip removals persist without accepting forged discovery or changing another account', async t => {
  const f = fixture(t, async () => Response.json({ data: [{ id: 'remote-a' }, { id: 'remote-b' }] }));
  const first = await f.invoke('provider:saveAccount', { vendor: 'openai', label: '甲', apiKey: 'first-key', manualModels: ['manual', 'remote-a'] });
  const second = await f.invoke('provider:saveAccount', { vendor: 'openai', label: '乙', apiKey: 'second-key' });
  const saved = await f.invoke('provider:saveAccount', { id: first.id, removedModels: ['remote-a', 'manual', 'unknown'] });
  assert.deepEqual(saved.discoveredModels, ['remote-b']); assert.deepEqual(saved.manualModels, []);
  assert.equal('removedModels' in saved, false);
  assert.equal(f.secrets.get(providerSecretName(first.id)), 'first-key');
  await f.restart();
  const accounts = (await f.invoke('runtime:bootstrap')).providerAccounts;
  assert.deepEqual(accounts.find(account => account.id === first.id).discoveredModels, ['remote-b']);
  assert.deepEqual(accounts.find(account => account.id === second.id).discoveredModels, ['remote-a', 'remote-b']);
  await assert.rejects(f.invoke('provider:saveAccount', { id: first.id, removedModels: [1] }), { code: 'ipc/invalid-payload' });
  await assert.rejects(f.invoke('provider:saveAccount', { id: first.id, discoveredModels: ['forged'] }), { code: 'ipc/invalid-payload' });
  const rotated = await f.invoke('provider:saveAccount', { id: first.id, apiKey: 'rotated-key', removedModels: ['remote-b'] });
  assert.deepEqual(rotated.discoveredModels, ['remote-a']);
  const rediscovered = await f.invoke('provider:discoverAccount', { accountId: first.id });
  assert.deepEqual(rediscovered.account.discoveredModels, ['remote-a', 'remote-b']);
});

test('旧版只读邀请码修改历史和下载开关时保留单独的无文件权限',async t=>{
  const f = fixture(t);
  const {id:projectId} = await f.invoke('project:create',{name:'旧版观察'});
  const {id:linkId,inviteCode} = f.runtime.workspaceStore.createInvite({kind:'project_group',projectId,accessLevel:'read_only'},owner);
  const db = new DatabaseSync(join(f.dataDir,'workspace.sqlite'));
  const payload = JSON.parse(Buffer.from(inviteCode.split('/').at(-1),'base64url'));
  payload.fileGrant = 'chat_only';
  const oldCode = 'crewlink://v1/' + Buffer.from(JSON.stringify(payload)).toString('base64url');
  try { db.prepare("UPDATE outgoing_links SET fileGrant='chat_only',inviteCode=? WHERE id=?").run(oldCode,linkId); }
  finally { db.close(); }
  const preview = await f.invoke('link:previewInvite',{inviteCode:oldCode});
  assert.equal(preview.fileGrant,'chat_only');
  assert.equal(preview.allowExternalDownload,false);
  const link = await f.invoke('link:joinByCode',{inviteCode:oldCode});
  const principal = 'human:'+link.peerNodeId;
  const verify = () => {
    const store = f.runtime.workspaceStore;
    for (const cap of [store.capabilities(projectId,principal),store.capabilities(link.roomId,owner)]) {
      assert.equal(cap.canChat,false);
      assert.equal(cap.canInvokeEmployees,false);
      assert.equal(cap.allowExternalDownload,false);
      assert.equal(cap.fileGrant,'chat_only');
      assert.deepEqual(cap.fileIds,[]);
    }
  };
  verify();
  await f.invoke('link:updateInviteGrant',{linkId,historyScope:'all'});
  for (const allowExternalDownload of [false,true]) {
    await f.invoke('project:setExternalDownload',{projectId,allowExternalDownload});
    verify();
  }
  await f.restart();
  verify();
});
