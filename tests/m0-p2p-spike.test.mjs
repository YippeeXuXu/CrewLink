import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createHost, joinPeer, generateNodeIdentity, createLoopbackNetwork } from '../packages/p2p/spike-transport.mjs';

const hex = () => randomBytes(32).toString('hex');
function setup(t, change = {}) {
  const loopback = createLoopbackNetwork(), logs = [];
  const identity = generateNodeIdentity(), peerIdentity = generateNodeIdentity();
  const shared = { topicHex: hex(), inviteSecret: hex(), loopback, handshakeTimeoutMs: 300, onLog: row => logs.push(row) };
  const host = createHost({ ...shared, nodeIdentity: identity });
  const peerOptions = { ...shared, nodeIdentity: peerIdentity, expectedHostNodeId: identity.nodeId, ...change };
  const peer = joinPeer(peerOptions);
  t.after(async () => { await Promise.all([host.close(), peer.close()]); assert.equal(loopback.size, 0); });
  return { host, peer, logs, loopback, peerOptions };
}

test('Ed25519 mutual authentication, bidirectional messages and RTT', { timeout: 3000 }, async t => {
  const { host, peer, logs } = setup(t);
  const [a, b] = await Promise.all([host.waitForConnection(), peer.waitForConnection()]);
  assert.equal(a.remoteIdentity.nodeId, peer.identity.nodeId);
  assert.equal(b.remoteIdentity.nodeId, host.identity.nodeId);
  const received = once(a, 'message'); b.send({ text: '你好 CrewLink' });
  assert.deepEqual((await received)[0], { text: '你好 CrewLink' });
  const reply = once(b, 'message'); a.send('reply'); assert.equal((await reply)[0], 'reply');
  const result = await peer.ping(); assert.ok(result.rttMs >= 0);
  assert.equal(result.connectionInfo.path, 'loopback'); assert.equal(result.connectionInfo.encrypted, false);
  assert.equal(logs.filter(l => l.event === 'auth/handshake-ok').length, 2);
});

for (const [name, change] of [['wrong inviteSecret', { inviteSecret: hex() }], ['forged hostNodeId', { expectedHostNodeId: hex() }]]) {
  test(`${name} is rejected and logged`, { timeout: 3000 }, async t => {
    const { host, peer, logs } = setup(t, change);
    await Promise.all([host, peer].map(endpoint => assert.rejects(endpoint.waitForConnection(), { code: 'auth/handshake-failed' })));
    assert.equal(logs.filter(l => l.event === 'auth/handshake-ok').length, 0);
    assert.ok(logs.some(l => l.event === 'auth/handshake-failed'));
  });
}

test('disconnect and reconnect preserve application identity and restore messaging', { timeout: 3000 }, async t => {
  const { host, peer, peerOptions } = setup(t);
  const [a, b] = await Promise.all([host.waitForConnection(), peer.waitForConnection()]);
  const oldHash = b.socket.handshakeHash.toString('hex');
  const lost = once(a, 'close'); await peer.close(); await lost;
  const rejoined = joinPeer(peerOptions); t.after(() => rejoined.close());
  const [nextHost, nextPeer] = await Promise.all([host.waitForConnection(), rejoined.waitForConnection()]);
  assert.equal(nextHost.remoteIdentity.nodeId, peer.identity.nodeId);
  assert.notEqual(nextPeer.socket.handshakeHash.toString('hex'), oldHash);
  const received = once(nextHost, 'message'); nextPeer.send('restored'); assert.equal((await received)[0], 'restored');
  await nextPeer.ping(); await rejoined.close();
});

for (const attack of ['signature', 'session-binding', 'early-message', 'oversized-frame']) {
  test(`rejects ${attack}`, { timeout: 3000 }, async t => {
    const { host, peer } = setup(t);
    const attach = peer.attach.bind(peer);
    peer.attach = (socket, info) => {
      if (attack === 'session-binding') socket.handshakeHash = randomBytes(32);
      const write = socket.write.bind(socket);
      socket.write = data => {
        const frame = JSON.parse(data.toString());
        if (attack === 'signature' && frame.type === 'proof') frame.signature = '00'.repeat(64);
        if (attack === 'early-message' && frame.type === 'hello') frame.type = 'message';
        return write(attack === 'oversized-frame' ? Buffer.alloc(65537, 65) : Buffer.from(JSON.stringify(frame) + '\n'));
      };
      attach(socket, info);
    };
    await Promise.all([host, peer].map(endpoint => assert.rejects(endpoint.waitForConnection(), { code: 'auth/handshake-failed' })));
  });
}

test('private key must match actor contract fingerprint', () => {
  const a = generateNodeIdentity(), b = generateNodeIdentity();
  assert.throws(() => createHost({ topicHex: hex(), inviteSecret: hex(), nodeIdentity: { ...a, privateKey: b.privateKey } }), { code: 'auth/invalid-node-key' });
});

test('force relay never silently claims a simulated or unconfigured relay', () => {
  assert.throws(() => createHost({ topicHex: hex(), inviteSecret: hex(), nodeIdentity: generateNodeIdentity(), forceRelay: true }), { code: 'p2p/relay-required' });
});

test('close rejects connection waiters and is idempotent', async () => {
  const loopback = createLoopbackNetwork();
  const host = createHost({ topicHex: hex(), inviteSecret: hex(), nodeIdentity: generateNodeIdentity(), loopback });
  const rejected = assert.rejects(host.waitForConnection(), { code: 'p2p/closed' });
  await Promise.all([host.close(), host.close(), rejected]); assert.equal(loopback.size, 0);
});

test('offline connected endpoints close without keeping a child process alive', { timeout: 5000 }, async () => {
  const source = `import { createHost, joinPeer, generateNodeIdentity, createLoopbackNetwork } from './packages/p2p/spike-transport.mjs';
    const shared = { topicHex: 'ab'.repeat(32), inviteSecret: 'cd'.repeat(32), loopback: createLoopbackNetwork() };
    const identity = generateNodeIdentity();
    const host = createHost({ ...shared, nodeIdentity: identity });
    const peer = joinPeer({ ...shared, nodeIdentity: generateNodeIdentity(), expectedHostNodeId: identity.nodeId });
    await peer.waitForConnection(); await peer.ping();
    await Promise.all([host.close(), peer.close()]); await host.close();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 3500);
  try { const [code, signal] = await once(child, 'exit'); assert.equal(signal, null, stderr); assert.equal(code, 0, stderr); }
  finally { clearTimeout(timer); }
});

test('relay evidence is observed even when this endpoint did not request forceRelay', async t => {
  const { host } = setup(t);
  const saved = host.loopback; host.loopback = undefined;
  const rawStream = { remoteHost: '192.0.2.10', remotePort: 5000 };
  host.relaySockets.add({ rawStream });
  assert.equal(host.inspectConnection({ rawStream: { ...rawStream } }).path, 'relay');
  assert.equal(host.inspectConnection({ rawStream: { remoteHost: '192.0.2.11', remotePort: 5000 } }).path, 'direct');
  assert.equal(host.inspectConnection({}).path, 'unknown');
  host.loopback = saved;
});

test('forced relay rejects a path downgrade after authentication', { timeout: 3000 }, async t => {
  const { host, peer } = setup(t);
  const [a, b] = await Promise.all([host.waitForConnection(), peer.waitForConnection()]);
  peer.forceRelay = true;
  peer.inspectConnection = () => ({ path: 'relay', transport: 'test-fixture' });
  await b.ping();
  peer.inspectConnection = () => ({ path: 'direct', transport: 'test-fixture' });
  const closed = once(a, 'close');
  await assert.rejects(b.ping(), { code: 'p2p/relay-path-lost' });
  await closed;
});

test('a captured proof cannot be replayed on a fresh connection', { timeout: 3000 }, async t => {
  const { host, peer, peerOptions } = setup(t);
  let captured;
  const attach = peer.attach.bind(peer);
  peer.attach = (socket, info) => {
    const write = socket.write.bind(socket);
    socket.write = data => { if (JSON.parse(data).type === 'proof') captured = Buffer.from(data); return write(data); };
    attach(socket, info);
  };
  await Promise.all([host.waitForConnection(), peer.waitForConnection()]);
  assert.ok(captured);
  await peer.close();
  const replay = joinPeer(peerOptions); t.after(() => replay.close());
  const attachReplay = replay.attach.bind(replay);
  replay.attach = (socket, info) => {
    const write = socket.write.bind(socket);
    socket.write = data => write(JSON.parse(data).type === 'proof' ? captured : data);
    attachReplay(socket, info);
  };
  await Promise.all([host, replay].map(endpoint => assert.rejects(endpoint.waitForConnection(), { code: 'auth/handshake-failed' })));
  await replay.close();
});
