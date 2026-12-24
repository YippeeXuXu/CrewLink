import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceStore, DEFAULT_NETWORK_CONFIG } from '../packages/runtime/workspace-store.mjs';

const owner = { kind: 'local-owner', callerId: 'owner' };
function fixture(t, nodeId = 'a'.repeat(64)) {
  const root = mkdtempSync(join(tmpdir(), 'crewlink-network-'));
  const filename = join(root, 'workspace.sqlite');
  let store = new WorkspaceStore(filename, { defaultProjectsRoot: join(root, 'projects') });
  store.initialize(owner); store.configureNodeIdentity({ nodeId }, owner);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { get store() { return store; }, reopen() { store.close(); store = new WorkspaceStore(filename); store.configureNodeIdentity({ nodeId }, owner); return store; } };
}
const encode = payload => Buffer.from(JSON.stringify(payload)).toString('base64url');
const decode = invite => JSON.parse(Buffer.from(invite.split('/').at(-1), 'base64url').toString());

test('Batch 2 network preferences persist, validate URLs, and require local owner', t => {
  const f = fixture(t);
  assert.deepEqual(f.store.getNetworkConfig(), DEFAULT_NETWORK_CONFIG);
  const saved = f.store.setNetworkConfig({ mode: 'domain_preferred', customDomainUrl: 'https://links.example/crew/', customRelayUrl: 'wss://relay.example/', allowBrowserGuestFallback: true }, owner);
  assert.equal(saved.customDomainUrl, 'https://links.example/crew');
  assert.deepEqual(f.reopen().getNetworkConfig(), saved);
  f.store.setNetworkConfig({ mode: 'p2p_only' }, owner);
  assert.equal(f.store.getNetworkConfig().customDomainUrl, saved.customDomainUrl);
  for (const customDomainUrl of ['http://links.example', 'javascript:alert(1)', 'https://user:pass@links.example', 'https://links.example?q=secret', 'https://links.example#x', ' https://links.example', 'https://links.example\\path']) {
    assert.throws(() => f.store.setNetworkConfig({ customDomainUrl }, owner), /Invalid network/);
  }
  for (const input of [null, [], { mode: 'other' }, { allowBrowserGuestFallback: 1 }, { customRelayUrl: 'file:///etc/passwd' }, { unknown: true }]) assert.throws(() => f.store.setNetworkConfig(input, owner));
  assert.throws(() => f.store.setNetworkConfig({}, { kind: 'local-employee', callerId: 'steward', employeeId: 'steward' }), /auth\//);
});

test('Batch 2 P2P and domain invitations are mutually parseable and preserve capability authorization', async t => {
  const f = fixture(t), s = f.store;
  const p2p = s.createInvite({ kind: 'peer_dm', label: '默认直连' }, owner);
  assert.match(p2p.inviteCode, /^crewlink:\/\/v1\//);
  assert.equal(p2p.transportChannel, 'p2p'); assert.equal(p2p.allowBrowserGuestFallback, false);
  const viaHttps = await s.joinByCode({ inviteCode: `https://links.example/join/${p2p.inviteCode.split('/').at(-1)}` }, owner);
  assert.equal(viaHttps.transportChannel, 'p2p'); assert.equal(viaHttps.connectionStatus, 'local_preview');
  assert.equal((await s.joinByCode({ inviteCode: p2p.inviteCode }, owner)).id, viaHttps.id);

  s.setNetworkConfig({ mode: 'domain_preferred', customDomainUrl: 'https://links.example/crew', allowBrowserGuestFallback: true }, owner);
  const domain = s.createInvite({ kind: 'peer_dm', label: '域名邀请', fileGrant: 'read_only' }, owner);
  assert.match(domain.inviteCode, /^https:\/\/links\.example\/crew\/join\//);
  assert.equal(domain.transportChannel, 'domain_with_p2p_fallback'); assert.equal(domain.allowBrowserGuestFallback, true);
  assert.deepEqual(decode(domain.inviteCode).p2pFallback, { protocol: 'crewlink://v1', nodeId: 'a'.repeat(64) });
  const p2pWrapper = `crewlink://v1/${domain.inviteCode.split('/').at(-1)}`;
  const joined = await s.joinByCode({ inviteCode: p2pWrapper }, owner);
  assert.equal(joined.fileGrant, 'read_only'); assert.equal(joined.allowBrowserGuestFallback, true);
  assert.equal((await s.joinByCode({ inviteCode: domain.inviteCode }, owner)).id, joined.id);
  assert.equal(joined.connectionStatus, 'local_preview');

  for (const patch of [{ secret: 'f'.repeat(64) }, { fileGrant: 'read_and_deliver' }, { allowExternalDownload: true }, { label: '伪造标题' }]) {
    const payload = { ...decode(domain.inviteCode), ...patch };
    await assert.rejects(s.joinByCode({ inviteCode: `https://links.example/join/${encode(payload)}` }, owner), { code: 'link/invite-unavailable' });
  }
  await s.revokeInvite({ linkId: domain.id }, owner);
  await assert.rejects(s.joinByCode({ inviteCode: p2pWrapper }, owner), { code: 'link/invite-unavailable' });
  const persisted = f.reopen().listOutgoingLinks(owner).find(x => x.id === domain.id);
  assert.equal(persisted.transportChannel, 'domain_with_p2p_fallback'); assert.equal(persisted.allowBrowserGuestFallback, true);
});

test('Batch 2 remote HTTPS invitation stays local preview and invalid wrappers are rejected', async t => {
  const host = fixture(t), guest = fixture(t, 'b'.repeat(64));
  host.store.setNetworkConfig({ mode: 'domain_preferred', customDomainUrl: 'https://links.example' }, owner);
  const invitation = host.store.createInvite({ kind: 'peer_dm', fileGrant: 'chat_only' }, owner);
  const joined = await guest.store.joinByCode({ inviteCode: invitation.inviteCode }, owner);
  assert.equal(joined.hostNodeId, 'a'.repeat(64)); assert.equal(joined.connectionStatus, 'local_preview');
  assert.equal(joined.outgoingLinkId, null);
  for (const code of [invitation.inviteCode.replace('https:', 'http:'), `${invitation.inviteCode}?x=1`, `${invitation.inviteCode}#secret`, invitation.inviteCode.replace('https://', 'https://user:pass@'), 'https://links.example/join/not-json']) {
    assert.throws(() => guest.store.joinByCode({ inviteCode: code }, owner), { code: 'link/invalid-code' });
  }
  host.store.setNetworkConfig({ mode: 'p2p_only', allowBrowserGuestFallback: true }, owner);
  const forcedP2p = host.store.createInvite({ kind: 'peer_dm' }, owner);
  assert.match(forcedP2p.inviteCode, /^crewlink:\/\/v1\//); assert.equal(forcedP2p.allowBrowserGuestFallback, false);
  host.store.setNetworkConfig({ mode: 'domain_preferred', customDomainUrl: '' }, owner);
  assert.match(host.store.createInvite({ kind: 'peer_dm' }, owner).inviteCode, /^crewlink:\/\/v1\//);
});
