#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { createHost, joinPeer, generateNodeIdentity } from '../packages/p2p/spike-transport.mjs';

const log = entry => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));
const hex = () => randomBytes(32).toString('hex');
const endpoints = new Set();
const timeoutMs = Number(process.env.P2P_TIMEOUT_MS || 45000);
let stopping = false;
function track(endpoint) { endpoints.add(endpoint); if (stopping) throw new Error('p2p/stopped'); return endpoint; }
async function close(endpoint) { await endpoint.close(); endpoints.delete(endpoint); }
async function shutdown() { await Promise.all([...endpoints].map(close)); }
// Deadline includes cleanup. Forced process exit is only the last-resort failed cleanup path.
function watchdog(ms) {
  return setTimeout(() => {
    stopping = true;
    log({ event: 'acceptance/failed', code: 'p2p/deadline', timeoutMs: ms });
    process.exitCode = 1;
    const hard = setTimeout(() => { log({ event: 'p2p/cleanup-timeout' }); process.exit(1); }, 5000);
    shutdown().then(() => clearTimeout(hard), () => {});
  }, ms);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  stopping = true;
  const hard = setTimeout(() => process.exit(1), 5000);
  shutdown().then(() => { clearTimeout(hard); log({ event: 'p2p/closed', signal }); }, err => log({ event: 'p2p/cleanup-failed', code: err.code || err.message }));
});
const args = process.argv.slice(2);
const forceRelay = args.includes('--force-relay');
const positional = args.filter(a => a !== '--force-relay');
const [command, topicHex, expectedHostNodeId, inviteSecret] = positional;
const options = { forceRelay, relayPublicKey: process.env.P2P_RELAY_PUBLIC_KEY, onLog: log };
async function pings(session, phase) {
  const results = [];
  for (let i = 1; i <= 3; i++) { const result = await session.ping(); results.push(result); log({ event: 'p2p/ping', phase, sequence: i, ...result }); }
  return results;
}
async function main() {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('P2P_TIMEOUT_MS must be positive');
  if (command === 'host' && positional.length === 1) {
    const host = track(createHost({ ...options, topicHex: hex(), inviteSecret: hex(), nodeIdentity: generateNodeIdentity() }));
    // This is the only log containing the invitation; structured events never contain secrets.
    const prefix = forceRelay ? `P2P_RELAY_PUBLIC_KEY=${options.relayPublicKey} ` : '';
    console.log(`${prefix}node tools/p2p-spike.mjs join ${host.topicHex} ${host.identity.nodeId} ${host.secret.toString('hex')}${forceRelay ? ' --force-relay' : ''}`);
    host.on('connection', session => {
      const beat = () => session.ping().then(result => log({ event: 'p2p/heartbeat', ...result })).catch(err => log({ event: 'p2p/heartbeat-failed', code: err.code || err.message }));
      void beat();
      const timer = setInterval(beat, 10000);
      session.once('close', () => { clearInterval(timer); log({ event: 'p2p/disconnected', listening: !host.closed }); });
    });
    const timer = watchdog(timeoutMs);
    try { await host.ready; if (!host.closed) log({ event: 'p2p/listening', nodeId: host.identity.nodeId }); }
    finally { clearTimeout(timer); }
    return;
  }
  if (command === 'join' && positional.length === 4) {
    const timer = watchdog(timeoutMs * 2 + 20000);
    try {
      const nodeIdentity = generateNodeIdentity();
      let peer = track(joinPeer({ ...options, topicHex, expectedHostNodeId, inviteSecret, nodeIdentity }));
      await pings(await peer.waitForConnection({ timeoutMs }), 'initial');
      await close(peer);
      if (stopping) return;
      log({ event: 'p2p/reconnecting', nodeId: nodeIdentity.nodeId });
      peer = track(joinPeer({ ...options, topicHex, expectedHostNodeId, inviteSecret, nodeIdentity }));
      await pings(await peer.waitForConnection({ timeoutMs }), 'reconnected');
      log({ event: 'acceptance/passed', mode: 'join', initialPings: 3, reconnectedPings: 3, reconnects: 1 });
    } finally { await shutdown(); clearTimeout(timer); }
    return;
  }
  if (command === 'self-test' && positional.length === 1) {
    const timer = watchdog(timeoutMs + 20000);
    try {
      const nodeIdentity = generateNodeIdentity();
      const shared = { ...options, topicHex: hex(), inviteSecret: hex() };
      const host = track(createHost({ ...shared, nodeIdentity }));
      // Wait for the public DHT announcement before the client's first lookup.
      await host.ready;
      if (stopping) return;
      const peer = track(joinPeer({ ...shared, nodeIdentity: generateNodeIdentity(), expectedHostNodeId: nodeIdentity.nodeId }));
      const session = await peer.waitForConnection({ timeoutMs });
      const results = await pings(session, 'public-dht-self-test');
      log({ event: 'acceptance/passed', mode: 'self-test', discovery: 'public-hyperswarm-dht', devices: 1,
        meanRttMs: results.reduce((sum, r) => sum + r.rttMs, 0) / results.length, connectionInfo: session.connectionInfo });
    } finally { await shutdown(); clearTimeout(timer); }
    return;
  }
  throw new Error('Usage: p2p-spike.mjs host [--force-relay] | join <topicHex> <hostNodeId> <inviteSecret> [--force-relay] | self-test [--force-relay]');
}
main().catch(async err => {
  if (!stopping) { log({ event: 'acceptance/failed', code: err.code || err.message }); process.exitCode = 1; }
  const hard = setTimeout(() => { log({ event: 'p2p/cleanup-timeout' }); process.exit(1); }, 5000);
  try { await shutdown(); clearTimeout(hard); }
  catch (cleanupError) { log({ event: 'p2p/cleanup-failed', code: cleanupError.code || cleanupError.message }); }
});
