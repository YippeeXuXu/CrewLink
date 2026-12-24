import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderRegistry, normalizeProviderAccount, providerSecretName } from '../packages/runtime/provider-registry.mjs';

const owner = { kind: 'local-owner', callerId: 'owner' };
function fixture() {
  const accounts = new Map(), secrets = new Map(), requests = [];
  const registry = new ProviderRegistry({
    workspaceStore: {
      getProviderAccount: id => accounts.get(id),
      listProviderAccounts: () => [...accounts.values()],
      saveProviderAccount: account => accounts.set(account.id, structuredClone(account)),
    },
    secretService: { has: name => secrets.has(name), get: name => secrets.get(name), set: (name, value) => secrets.set(name, value), delete: name => secrets.delete(name) },
    fetchFn: async (url, options) => { requests.push({ url, headers: new Headers(options.headers) }); return Response.json({ data: [{ id: 'model' }] }); },
  });
  accounts.set('existing', normalizeProviderAccount({ id: 'existing', vendor: 'openai', baseUrl: 'https://old.example/v1', manualModels: ['model'] }));
  secrets.set(providerSecretName('existing'), 'SYNTHETIC_OLD_KEY');
  return { registry, accounts, secrets, requests };
}

test('connection tests only reuse saved credentials for the same normalized endpoint and protocol', async () => {
  const { registry, requests } = fixture();
  for (const baseUrl of ['https://old.example/v1/', 'https://OLD.example:443/v1/chat/completions']) {
    assert.equal((await registry.testConnection({ accountId: 'existing', baseUrl, apiKey: '' }, owner)).ok, true);
    assert.equal(requests.at(-1).headers.get('authorization'), 'Bearer SYNTHETIC_OLD_KEY');
  }
  assert.equal((await registry.testConnection({ accountId: 'existing', baseUrl: 'http://localhost:9999/v1', apiKey: '' }, owner)).ok, true);
  assert.equal(requests.at(-1).headers.has('authorization'), false);
  const count = requests.length;
  for (const patch of [{ baseUrl: 'https://new.example/v1' }, { apiKind: 'anthropic' }]) {
    assert.equal((await registry.testConnection({ accountId: 'existing', ...patch }, owner)).ok, false);
    assert.equal(requests.length, count);
  }
  await registry.testConnection({ accountId: 'existing', baseUrl: 'https://new.example/v1', apiKey: 'SYNTHETIC_NEW_KEY' }, owner);
  assert.equal(requests.at(-1).headers.get('authorization'), 'Bearer SYNTHETIC_NEW_KEY');
});

test('saving a changed destination unbinds the old key before discovery and preserves only explicitly supplied new credentials', async () => {
  for (const patch of [{ baseUrl: 'http://localhost:9999/v1', vendor: 'magpie' }, { baseUrl: 'https://new.example/v1' }, { apiKind: 'anthropic' }]) {
    const { registry, secrets, requests } = fixture();
    const account = registry.saveAccount({ id: 'existing', ...patch }, owner);
    assert.equal(account.hasApiKey, false);
    assert.equal(secrets.has(providerSecretName('existing')), false);
    await registry.discoverAccountModels('existing', owner);
    assert.ok(requests.every(request => !request.headers.has('authorization') && !request.headers.has('x-api-key')));
  }
  const { registry, requests } = fixture();
  registry.saveAccount({ id: 'existing', baseUrl: 'https://OLD.example:443/v1/chat/completions', label: 'Renamed' }, owner);
  await registry.discoverAccountModels('existing', owner);
  assert.equal(requests.at(-1).headers.get('authorization'), 'Bearer SYNTHETIC_OLD_KEY');
  registry.saveAccount({ id: 'existing', baseUrl: 'https://new.example/v1', apiKey: 'SYNTHETIC_NEW_KEY' }, owner);
  await registry.discoverAccountModels('existing', owner);
  assert.equal(requests.at(-1).headers.get('authorization'), 'Bearer SYNTHETIC_NEW_KEY');
});
