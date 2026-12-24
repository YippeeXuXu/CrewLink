import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { SecretService } from '../electron/secret-service.mjs';
import { createMcpSettings } from '../electron/mcp-settings.mjs';
import { DESKTOP_SCHEMAS, validateSchema } from '../electron/ipc-router.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'crewlink-mcp-')), key = randomBytes(32), filePath = join(directory, 'secrets.json');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const backend = {
    isEncryptionAvailable: () => true,
    encryptString(text) { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([cipher.update(text), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]); },
    decryptString(bytes) { const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); cipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString(); },
  };
  let metadata = [], fail = false;
  const connect = () => createMcpSettings({ secretService: new SecretService({ filePath, backend }), read: () => metadata, write: rows => { if (fail) throw new Error('disk unavailable'); metadata = rows; }, employees: () => [{ id: 'steward' }] });
  return { connect, filePath, stored: id => JSON.parse(new SecretService({ filePath, backend }).get(`mcp.${createHash('sha256').update(id).digest('hex').slice(0, 40)}`)), rows: () => metadata, fail: value => { fail = value; } };
}

test('MCP settings encrypt credentials, survive reopening, preserve blank fields and never return secrets', t => {
  const f = fixture(t), secret = 'test-only-github-credential', input = { id: 'github', values: { GITHUB_TOKEN: secret }, enabled: true };
  validateSchema(input, DESKTOP_SCHEMAS['mcp:save']);
  const result = f.connect().save(input);
  assert.equal(result.enabled, true); assert.ok(!Object.hasOwn(result,'employeeIds'));
  assert.deepEqual(result.configuredFields, ['GITHUB_TOKEN']);
  assert.ok(!JSON.stringify(f.rows()).includes(secret)); assert.ok(!readFileSync(f.filePath, 'utf8').includes(secret));
  assert.equal(f.connect().save({ ...input, values: { GITHUB_TOKEN: '' }, enabled: false }).enabled, false);
});

test('MCP settings reject employee assignment inputs, missing required fields and unexpected IPC keys', t => {
  const f = fixture(t), service = f.connect(), input = { id: 'github', values: {}, enabled: true };
  assert.throws(() => service.save(input), /mcp\/missing-field/);
  assert.throws(() => validateSchema({ ...input, employeeIds: ['other'] }, DESKTOP_SCHEMAS['mcp:save']));
  assert.throws(() => service.save({ ...input, values: { UNKNOWN: 'value' } }), /mcp\/invalid/);
  assert.throws(() => validateSchema({ ...input, values: { GITHUB_TOKEN: 42 } }, DESKTOP_SCHEMAS['mcp:save']));
  assert.throws(() => validateSchema({ ...input, values: { bad: 'x' } }, DESKTOP_SCHEMAS['mcp:save']));
  assert.throws(() => validateSchema({ ...input, actor: 'owner' }, DESKTOP_SCHEMAS['mcp:save']));
  assert.deepEqual(f.rows(), []);
});

test('MCP imports encrypt URL queries, headers and process arguments, stay disabled and do not overwrite', t => {
  const f = fixture(t), service = f.connect();
  const raw = JSON.stringify({ mcpServers: { github: { url: 'https://example.test/mcp?key=query-credential', headers: { Authorization: 'Bearer imported-credential' } }, local: { command: 'tool', args: ['--password', 'argument-credential'] } } });
  const rows = service.importConfig({ raw });
  assert.equal(rows.length, 2); assert.ok(rows.every(row => !row.enabled && !Object.hasOwn(row,'employeeIds')));
  const again = service.importConfig({ raw });
  assert.notEqual(rows[0].id, again[0].id); assert.equal(f.rows().length, 4);
  for (const secret of ['query-credential', 'imported-credential', 'argument-credential']) { assert.ok(!JSON.stringify(f.rows()).includes(secret)); assert.ok(!readFileSync(f.filePath, 'utf8').includes(secret)); }
  assert.throws(() => service.importConfig({ raw: 'not JSON' }), /mcp\/invalid/);
  assert.throws(() => service.importConfig({ raw: '{"name":"invalid","url":"file:///etc/passwd"}' }));
  assert.equal(f.rows().length, 4);
});

test('MCP metadata persistence failure rolls back credential changes and newly imported records', t => {
  const f = fixture(t), input = { id: 'github', values: { GITHUB_TOKEN: 'old-test-credential' }, enabled: true };
  f.connect().save(input); const before = f.rows();
  f.fail(true);
  assert.throws(() => f.connect().save({ ...input, values: { GITHUB_TOKEN: 'new-test-credential' }, enabled: false }), /disk unavailable/);
  assert.deepEqual(f.rows(), before);
  assert.equal(f.stored('github').values.GITHUB_TOKEN, 'old-test-credential');
  assert.throws(() => f.connect().importConfig({ raw: 'https://example.test/mcp' }), /disk unavailable/);
  const records = JSON.parse(readFileSync(f.filePath, 'utf8')).secrets;
  assert.equal(Object.keys(records).length, 1);
  f.fail(false); assert.equal(f.connect().save({ ...input, values: {} }).enabled, true);
});


test('catalog display names are concise and shared by pure and renderer data exports', async () => {
  const { MCP_CATALOG: pure } = await import('../packages/integrations/mcp-catalog-pure.js');
  const { MCP_CATALOG: data } = await import('../packages/integrations/mcp-catalog-data.js');
  assert.equal(pure, data);
  assert.deepEqual(data.map(item => item.title), ['GitHub', '高德地图', 'Context7', '钉钉', '博查搜索', '百度地图']);
});
