import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { actorHandlers } from '../packages/company-core/actors.js'
import { createCompanyStore, emptyCompanyState } from '../packages/company-core/store.js'
import { aggregateUsage } from '../packages/company-core/usage-pure.js'
import { tokensOf, pickRecall, cosine, decayFactor, filterRecallScope } from '../packages/memory/recall-pure.js'
import { createSliceStore } from '../packages/memory/memory-slices-store.js'
import { truncateForLocalModel, embedWith, LOCAL_MAX_TOKENS } from '../packages/memory/embedding-local.js'
import { parseAsk, parseReview, writtenIn, numberedText } from '../packages/memory/memory-model-pure.js'
import { blank, readOrder, ORDER_VERSION } from '../packages/memory/memory-order-pure.js'
import { MCP_CATALOG, parseMcpImport, buildCatalogInstall } from '../packages/integrations/mcp-catalog-pure.js'
import { encodeFrame, decodeFrame, headerOf } from '../packages/integrations/im-feishu-pb.js'
import { normalizeName } from '../packages/shared/secret-name.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const inventory = {
  office: ['xml', 'zip', 'package', 'check', 'docx', 'pptx', 'xlsx', 'png', 'cli', 'index'],
  shared: ['mentions', 'message-quote', 'group-replies', 'secret-name', 'index'],
  memory: ['memory-format', 'memory-keys', 'memory-expand', 'embedding-local', 'memory-local-net', 'recall-pure', 'memory-model-pure', 'memory-order-pure', 'memory-slices-store', 'index'],
  integrations: ['im-feishu-pb', 'mcp-catalog-pure', 'index'],
  'company-core': ['helpers', 'store', 'migrate', 'validate', 'org', 'projects', 'actors', 'access', 'invites', 'builtin-templates', 'permissions', 'usage-pure', 'index'],
}

test('every required module and standalone dependency dynamically imports without host globals', async () => {
  const previousExitCode = process.exitCode
  for (const [directory, names] of Object.entries(inventory)) {
    const dir = join(root, 'packages', directory)
    for (const name of names) assert.ok(existsSync(join(dir, `${name}.js`)), `${directory}/${name}.js is required`)
    const modules = new Map()
    for (const name of readdirSync(dir).filter(name => name.endsWith('.js'))) {
      const module = await import(pathToFileURL(join(dir, name)))
      assert.ok(Object.keys(module).length > 0, `${directory}/${name} exports an API`)
      assert.equal('install' in module, false, `${directory}/${name} must not install a host`)
      modules.set(name, module)
    }
    // Barrels must not silently drop ambiguous star exports.
    for (const [name, module] of modules) {
      if (['index.js', 'cli.js', 'home-lock.js', 'files.js'].includes(name)) continue
      for (const key of Object.keys(module)) assert.ok(key in modules.get('index.js'), `${directory}/index.js must export ${key}`)
    }
  }
  assert.equal(process.exitCode, previousExitCode, 'importing the CLI must not run a command')
})

test('migrated memory and company modules have no runtime bindings or excluded imports', () => {
  for (const directory of ['memory', 'company-core', 'integrations']) {
    for (const name of readdirSync(join(root, 'packages', directory)).filter(name => name.endsWith('.js'))) {
      const text = readFileSync(join(root, 'packages', directory, name), 'utf8')
      assert.doesNotMatch(text, /\b(?:rt|ctx)\b|\binstall\s*\(/, `${directory}/${name}`)
      assert.doesNotMatch(text, /@deepseek-ai\/|['"][^'"\n]*(?:tasks|todos|runs|acceptances)\.js['"]|['"]\.\.\/host\//, `${directory}/${name}`)
    }
  }
  for (const name of ['tasks', 'todos', 'runs', 'acceptances']) assert.equal(existsSync(join(root, 'packages/company-core', `${name}.js`)), false)
})

test('actors invite/update/project grants work without a task module', () => {
  const state = emptyCompanyState()
  state.companies.c1 = { id: 'c1', status: 'active' }
  state.projects.p1 = { id: 'p1', company_id: 'c1', name: '迁移', status: 'active' }
  const handlers = actorHandlers()
  const now = () => 1000
  const actor = handlers['actor.invite']({ state, payload: { name: '测试成员' }, now }).body.actor
  assert.equal(actor.kind, 'human')
  const grant = handlers['grant.create']({ state, payload: { actor_id: actor.id, scope_type: 'project', scope_id: 'p1', permissions: ['view'] }, now }).body.grant
  assert.equal(grant.scope_id, 'p1')
  assert.deepEqual(grant.permissions, ['view'])
  const updated = handlers['actor.update']({ state, payload: { actor_id: actor.id, expected_revision: 1, name: '新名称' }, now }).body.actor
  assert.equal(updated.revision, 2)
  assert.equal(handlers['actor.list']({ state, payload: {} }).body.actors[0].name, '新名称')
  state.projects.p1.status = 'archived'
  assert.throws(() => handlers['grant.create']({ state, payload: { actor_id: actor.id, scope_type: 'project', scope_id: 'p1', permissions: ['view'] }, now }), { code: 'project/state-conflict' })
})

test('company storage persists independently and refuses a competing writer', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crewlink-m0b-company-'))
  const first = createCompanyStore({ dir, now: () => 100 })
  const second = createCompanyStore({ dir, now: () => 100 })
  t.after(() => { first.close(); second.close(); rmSync(dir, { recursive: true, force: true }) })
  const next = structuredClone(first.state)
  assert.equal(next.actors.user.kind, 'owner')
  assert.ok(second.readOnly())
  assert.throws(() => second.assertWritable(), { code: 'company/read-only' })
  next.companies.c1 = { id: 'c1', name: 'CrewLink', status: 'active' }
  next.revision = 1
  await first.commit(next)
  assert.equal(JSON.parse(readFileSync(first.statePath)).revision, 1)
})

const now = Date.UTC(2026, 11, 8)
const recallRow = (id, scope, extra = {}) => ({ id, text: '团队预算审核流程', visibilityScope: scope, bot_id: 'bot1', kind: 'group', project_id: 'p1', created_at: now, ...extra })

test('Chinese bigrams recall matching slices and stop particles', () => {
  assert.deepEqual([...tokensOf('预算审核')], ['预算', '算审', '审核'])
  assert.equal(tokensOf('我的这个呢').size, 0)
  const row = Object.freeze(recallRow('public', 'room_public'))
  assert.deepEqual(pickRecall({ query: '预算审核', rows: [row], now }), [row])
  assert.equal(Reflect.ownKeys(row).some(key => typeof key === 'symbol'), false, 'ranking must not mutate frozen input')
})

test('allowedScopes excludes file-read and owner slices before keyword or vector ranking', () => {
  const rows = [recallRow('public', 'room_public'), recallRow('file', 'file_read_required'), recallRow('owner', 'owner_only')]
    .map(row => ({ ...row, embedding: [1, 0], embedding_model: 'local' }))
  const options = { rows, now, allowedScopes: ['room_public'] }
  assert.deepEqual(pickRecall({ ...options, query: '预算审核' }).map(row => row.id), ['public'])
  assert.deepEqual(pickRecall({ ...options, query: '', queryVector: [1, 0], queryModel: 'local' }).map(row => row.id), ['public'])
  assert.deepEqual(pickRecall({ ...options, query: '预算审核', visibilityScope: 'owner_only' }), [])
  assert.deepEqual(filterRecallScope(rows, { allowedScopes: ['owner_only'], visibilityScope: 'owner_only' }).map(row => row.id), ['owner'])
})

test('scope filtering fails closed on missing/unknown/conflicting labels and wrong project', () => {
  const rows = [recallRow('public', 'room_public'), recallRow('missing', undefined), recallRow('unknown', 'unknown'), recallRow('conflict', 'room_public', { visibility_scope: 'owner_only' })]
  assert.deepEqual(filterRecallScope(rows).map(row => row.id), ['public'])
  assert.deepEqual(filterRecallScope(rows, { allowedScopes: [] }), [])
  assert.deepEqual(filterRecallScope(rows, { projectId: 'p2' }), [])
  assert.deepEqual(filterRecallScope(rows, { botId: 'bot2' }), [])
  assert.deepEqual(filterRecallScope(rows, { kind: 'chat' }), [])
})

test('vector similarity and half-life scoring are host-free', () => {
  assert.equal(cosine([1, 0], new Float32Array([1, 0])), 1)
  assert.equal(cosine([1, 0], [0, 1]), 0)
  assert.equal(cosine([NaN], [1]), 0)
  assert.equal(decayFactor({ importance: 1, created_at: now - 30 * 86400000 }, now), 0.5)
  assert.equal(decayFactor({ pinned: true, created_at: 0 }, now), 1)
})

test('slice storage preserves scope through restart, patch, merge, archive and restore', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crewlink-m0b-slices-'))
  const store = createSliceStore({ dir, now: () => now, flushIntervalMs: 0 })
  const reopened = createSliceStore({ dir, now: () => now, flushIntervalMs: 0 })
  t.after(() => { store.dispose(); reopened.dispose(); rmSync(dir, { recursive: true, force: true }) })
  await store.append([recallRow('a', 'room_public'), recallRow('b', 'owner_only')])
  assert.deepEqual(reopened.read().map(row => row.visibilityScope), ['room_public', 'owner_only'])
  assert.deepEqual(pickRecall({ query: '预算审核', rows: reopened.read(), allowedScopes: ['room_public'] }).map(row => row.id), ['a'])
  await store.patch([{ id: 'a', visibilityScope: 'file_read_required' }])
  const merged = await store.merge([{ sources: ['a', 'b'], summary: { id: 'summary', text: '预算审核流程', visibilityScope: 'room_public' } }])
  assert.equal(merged.summaries[0].visibilityScope, 'owner_only')
  assert.equal(store.readArchive().length, 2)
  assert.equal((await store.restore('summary')).restored, 2)
  assert.deepEqual(store.read().map(row => row.visibilityScope), ['file_read_required', 'owner_only'])
})

test('local embedding explicitly truncates text and requests a 512-token tokenizer limit', async () => {
  assert.equal(truncateForLocalModel('短文本'), '短文本')
  assert.equal(truncateForLocalModel('x'.repeat(1000)).length, 510)
  assert.equal(truncateForLocalModel('中文'.repeat(1000)).length, 170)
  assert.equal(truncateForLocalModel('abc', 0), '')
  assert.throws(() => truncateForLocalModel('abc', Infinity), TypeError)
  const unicode = truncateForLocalModel('😀'.repeat(1000))
  assert.ok(Buffer.byteLength(unicode) <= 510)
  assert.equal(unicode.includes('\ufffd'), false)
  assert.ok(Buffer.byteLength(truncateForLocalModel('ﷺ'.repeat(1000)).normalize('NFKC')) <= 510)
  let called = false
  const vectors = await embedWith(async (input, options) => {
    called = true
    assert.equal(input.length, 2)
    for (const text of input) assert.ok(Buffer.byteLength(text) <= 510)
    assert.equal(options.truncation, true)
    assert.equal(options.max_length, LOCAL_MAX_TOKENS)
    return { dims: [2, 2], data: Float32Array.from([1, 0, 0, 1]) }
  }, ['x'.repeat(5000), '中'.repeat(5000)])
  assert.equal(called, true)
  assert.deepEqual(vectors, [[1, 0], [0, 1]])
})

test('memory model parsing and order parsing operate on values without file or model access', () => {
  assert.deepEqual(parseAsk('```json\n{"reply":"好的","changes":[]}\n```'), { reply: '好的', changes: [] })
  const result = parseReview('{"changes":[{"op":"add","text":"记忆"},{"op":"edit","entry":0,"text":"坏条目"}]}')
  assert.equal(result.changes.length, 1)
  assert.equal(result.leftOut.length, 1)
  assert.equal(writtenIn(['中文内容测试'], 'English'), 'Chinese (简体中文)')
  assert.equal(numberedText([{ scope: 'own', file: {}, text: '记忆' }]), '[1] (own) 记忆')
  assert.deepEqual(readOrder('invalid json'), blank())
  const order = readOrder('{"bots":{"a":{"mode":"manual","ids":["x",null,"y"]}}}')
  assert.equal(order.version, ORDER_VERSION)
  assert.deepEqual(order.bots.a.ids, ['x', 'y'])
})

test('MCP catalog has six usable endpoints and no unpinned launch specs', () => {
  assert.equal(MCP_CATALOG.length, 6)
  assert.equal(new Set(MCP_CATALOG.map(entry => entry.id)).size, 6)
  assert.doesNotMatch(JSON.stringify(MCP_CATALOG), /@latest|DSH_SECRET_|capabilityEndpoint|secretEndpoint/)
  for (const entry of MCP_CATALOG) {
    assert.equal(entry.transport, 'streamable-http')
    assert.equal(entry.tier, 'tier1_zero_env')
    assert.deepEqual(entry.requiresRuntime, [])
    assert.ok(!entry.versionStatus)
    const fields = Object.fromEntries(entry.fields.map(field => [field.key,field.key === 'URL' ? 'https://example.test/mcp' : 'fixture-only']))
    assert.ok(buildCatalogInstall(entry,fields).capability.url.startsWith('https://'))
  }
})

test('MCP secret extraction produces CrewLink references and sanitized public plans', () => {
  const [plan] = parseMcpImport({ mcpServers: { Example: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer fake-token-123', 'X-API-Key': 'fake-key-456' } } } })
  assert.equal(plan.secrets.length, 2)
  assert.equal(plan.capability.headers.Authorization, 'Bearer $CREWLINK_SECRET_MCP_EXAMPLE_AUTHORIZATION')
  assert.doesNotMatch(JSON.stringify(plan.capability), /fake-token|fake-key/)
  assert.equal(plan.capability.approved, false)
  const entry = MCP_CATALOG.find(item => item.id === 'github')
  const install = buildCatalogInstall(entry, { GITHUB_TOKEN: 'fake-github-token' })
  assert.equal(install.capability.headers.Authorization, 'Bearer $CREWLINK_SECRET_GITHUB_TOKEN')
  assert.equal(install.secrets[0].value, 'fake-github-token')
  assert.equal(normalizeName('$CREWLINK_SECRET_GITHUB_TOKEN'), 'GITHUB_TOKEN')
})

test('Feishu protobuf round trips uint64, signed fields, Unicode headers and bytes', () => {
  const frame = {
    SeqID: (1n << 64n) - 1n, LogID: 9007199254740993n, service: -1, method: 42,
    headers: [{ key: '消息', value: '测试' }, { key: 'type', value: 'event' }],
    payload_encoding: 'json', payload_type: 'event', payload: Uint8Array.from([0, 1, 128, 255]), LogIDNew: 'trace-001',
  }
  assert.deepEqual(decodeFrame(encodeFrame(frame)), frame)
  assert.equal(headerOf(decodeFrame(encodeFrame(frame)), '消息'), '测试')
  assert.throws(() => decodeFrame(Uint8Array.from([8, 128])), /Truncated/)
})

test('usage independently aggregates all groups and does not expose ledger secrets', () => {
  const state = emptyCompanyState()
  state.employees.e1 = { id: 'e1', bot_id: 'b1', name: '成员', status: 'active' }
  state.projects.p1 = { id: 'p1', group_chat_ref: 'r1', name: '项目', status: 'active' }
  const rows = [
    { time: now, owner: 'b1', roomId: 'r1', provider: 'p', model: 'm', calls: 1, input: 10, cacheRead: 5, output: 2, secret: 'raw-private-secret', prompt: 'raw-private-prompt' },
    { time: now, owner: 'b1', provider: 'p', model: 'm', calls: 1, input: 3, output: 4 },
    { time: now, owner: 'room:r1', provider: 'p', model: 'm', calls: 1 },
    { time: now, owner: 'unknown', calls: 99, input: 999 },
  ]
  const before = structuredClone({ state, rows })
  const query = by => aggregateUsage({ state, rows, payload: { by, from: now - 1, to: now + 1, time_zone: 'UTC' }, now: () => now }).body
  const people = query('person')
  assert.equal(people.totals.calls, 2)
  assert.equal(people.totals.tokens, 24)
  assert.equal(people.unattributed.calls, 1)
  assert.equal(people.unattributed.counted_only, true)
  const project = query('project')
  assert.equal(project.totals.tokens, 17)
  assert.equal(project.unattributed.tokens, 7)
  assert.equal(project.all_totals.calls, 3)
  assert.equal(query('time').rows.length, 1)
  assert.equal(query('model').totals.tokens, 24)
  for (const by of ['person', 'project', 'time', 'model']) assert.doesNotMatch(JSON.stringify(query(by)), /raw-private|prompt|secret/)
  assert.deepEqual({ state, rows }, before)
  assert.throws(() => aggregateUsage({ state, rows, payload: { by: 'invalid' } }), { code: 'company/invalid' })
})
