import Hyperswarm from 'hyperswarm';
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import { createHmac, createPublicKey, generateKeyPairSync, randomBytes, sign, timingSafeEqual, verify } from 'node:crypto';
import { createNodeIdentity, CrewLinkError } from '../core/contracts/actor.mjs';

const HEX32 = /^[a-f0-9]{64}$/;
const MAX_FRAME = 64 * 1024;
const PROTOCOL = 'crewlink-p2p-spike/1';
const error = (code, message = code) => new CrewLinkError(code, message);
export function generateNodeIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { ...createNodeIdentity(publicKey.export({ type: 'spki', format: 'pem' })), privateKey };
}

// Explicit, isolated test network: never selected as a fallback for a real DHT failure.
export function createLoopbackNetwork() {
  const endpoints = new Set();
  function connect(host, peer) {
    if (host.closed || peer.closed || host.topicHex !== peer.topicHex) return;
    let a, b;
    const make = (other) => new Duplex({
      read() {},
      write(chunk, encoding, callback) { const data = Buffer.from(chunk); queueMicrotask(() => { const target = other(); if (!target.destroyed) target.push(data); callback(); }); },
      destroy(err, callback) { const target = other(); if (!target.destroyed) target.destroy(); callback(err); }
    });
    a = make(() => b); b = make(() => a);
    a.handshakeHash = b.handshakeHash = randomBytes(32);
    host.attach(a); peer.attach(b);
  }
  return {
    add(endpoint) {
      queueMicrotask(() => {
        if (endpoint.closed) return;
        endpoints.add(endpoint);
        for (const other of endpoints) {
          if (other.role !== endpoint.role) connect(endpoint.role === 'host' ? endpoint : other, endpoint.role === 'peer' ? endpoint : other);
        }
      });
    },
    remove(endpoint) { endpoints.delete(endpoint); },
    get size() { return endpoints.size; }
  };
}

class Session extends EventEmitter {
  constructor(owner, socket, peerInfo) {
    super();
    this.owner = owner; this.socket = socket; this.peerInfo = peerInfo;
    this.authenticated = false; this.closed = false; this.pending = new Map();
    this.phase = 'hello'; this.buffer = Buffer.alloc(0);
    this.hello = { type: 'hello', protocol: PROTOCOL, role: owner.role, topicHex: owner.topicHex,
      nodeId: owner.identity.nodeId, publicKey: owner.identity.publicKey, nonce: randomBytes(32).toString('hex') };
    this.timer = setTimeout(() => this.fail('handshake timeout'), owner.handshakeTimeoutMs);
    socket.on('data', chunk => this.receive(chunk));
    socket.on('error', () => { if (!this.authenticated) this.fail('transport error during handshake'); });
    socket.once('close', () => {
      if (!this.authenticated && !owner.closed) this.fail('connection closed during handshake');
      this.closed = true; clearTimeout(this.timer);
      for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(error('p2p/disconnected')); }
      this.pending.clear(); owner.sessions.delete(this); this.emit('close');
    });
    queueMicrotask(() => { if (!this.closed && !this.failed && !socket.destroyed) this.write(this.hello); });
  }
  write(frame) {
    const data = Buffer.from(JSON.stringify(frame) + '\n');
    if (data.length > MAX_FRAME) throw error('p2p/frame-too-large');
    if (this.closed || this.socket.destroyed) throw error('p2p/disconnected');
    return this.socket.write(data);
  }
  fail(reason) {
    if (this.failed || this.closed) return;
    this.failed = true; clearTimeout(this.timer);
    const failure = error('auth/handshake-failed', reason);
    this.owner.record({ event: failure.code, reason });
    this.owner.emit('auth/handshake-failed', failure);
    this.socket.destroy();
  }
  receive(chunk) {
    try {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      let end;
      while (!this.failed && (end = this.buffer.indexOf(10)) !== -1) {
        if (end + 1 > MAX_FRAME) throw error('p2p/frame-too-large');
        const frame = JSON.parse(this.buffer.subarray(0, end).toString('utf8'));
        this.buffer = this.buffer.subarray(end + 1);
        this.handle(frame);
      }
      if (this.buffer.length >= MAX_FRAME) throw error('p2p/frame-too-large');
    } catch {
      if (!this.authenticated) this.fail('invalid handshake or proof');
      else { this.owner.record({ event: 'p2p/protocol-error' }); this.socket.destroy(); }
    }
  }
  handle(frame) {
    if (this.phase === 'hello') {
      if (frame?.type !== 'hello' || frame.protocol !== PROTOCOL || frame.role === this.owner.role
        || !['host', 'peer'].includes(frame.role) || frame.topicHex !== this.owner.topicHex || !HEX32.test(frame.nonce)) throw error('auth/handshake-failed');
      const remote = createNodeIdentity(frame.publicKey);
      if (remote.nodeId !== frame.nodeId || (this.owner.role === 'peer' && remote.nodeId !== this.owner.expectedHostNodeId)) throw error('auth/handshake-failed');
      this.remoteIdentity = remote;
      // Rebuild canonical fields; unknown JSON fields cannot alter the signed transcript.
      const remoteHello = { type: 'hello', protocol: PROTOCOL, role: frame.role, topicHex: frame.topicHex,
        nodeId: remote.nodeId, publicKey: remote.publicKey, nonce: frame.nonce };
      const hash = this.socket.handshakeHash;
      if (!Buffer.isBuffer(hash) || hash.length !== 32) throw error('auth/handshake-failed');
      const host = this.owner.role === 'host' ? this.hello : remoteHello;
      const peer = this.owner.role === 'peer' ? this.hello : remoteHello;
      this.transcript = JSON.stringify([PROTOCOL, hash.toString('hex'), host, peer]);
      this.phase = 'proof';
      this.write(this.proof(this.owner.role));
    } else if (this.phase === 'proof') {
      const role = this.owner.role === 'host' ? 'peer' : 'host';
      const payload = Buffer.from(this.transcript + '\n' + role);
      const mac = createHmac('sha256', this.owner.secret).update(payload).digest();
      if (frame?.type !== 'proof' || !HEX32.test(frame.mac) || typeof frame.signature !== 'string'
        || !/^[a-f0-9]{128}$/.test(frame.signature) || !timingSafeEqual(mac, Buffer.from(frame.mac, 'hex'))
        || !verify(null, Buffer.concat([payload, mac]), this.remoteIdentity.publicKey, Buffer.from(frame.signature, 'hex'))) throw error('auth/handshake-failed');
      this.phase = 'ready'; this.write({ type: 'ready' });
    } else if (this.phase === 'ready') {
      if (frame?.type !== 'ready') throw error('auth/handshake-failed');
      if (this.owner.forceRelay && this.connectionInfo.path !== 'relay') throw error('auth/handshake-failed');
      clearTimeout(this.timer); this.phase = 'open'; this.authenticated = true;
      this.owner.record({ event: 'auth/handshake-ok', remoteNodeId: this.remoteIdentity.nodeId, connectionInfo: this.connectionInfo });
      this.owner.emit('connection', this);
    } else if (this.owner.forceRelay && this.connectionInfo.path !== 'relay') {
      this.owner.record({ event: 'p2p/relay-path-lost', connectionInfo: this.connectionInfo }); this.socket.destroy();
    } else if (frame?.type === 'ping' && HEX32.test(frame.id)) this.write({ type: 'pong', id: frame.id });
    else if (frame?.type === 'pong') {
      const pending = this.pending.get(frame.id);
      if (pending) { clearTimeout(pending.timer); this.pending.delete(frame.id); pending.resolve({ rttMs: performance.now() - pending.start, connectionInfo: this.connectionInfo }); }
    } else if (frame?.type === 'message') this.emit('message', frame.data);
    else throw error('p2p/invalid-message');
  }
  proof(role) {
    const payload = Buffer.from(this.transcript + '\n' + role);
    const mac = createHmac('sha256', this.owner.secret).update(payload).digest();
    return { type: 'proof', mac: mac.toString('hex'), signature: sign(null, Buffer.concat([payload, mac]), this.owner.identity.privateKey).toString('hex') };
  }
  get connectionInfo() { return this.owner.inspectConnection(this.socket); }
  assertOpen() {
    if (!this.authenticated) throw error('auth/not-authenticated');
    if (this.closed || this.socket.destroyed) throw error('p2p/disconnected');
    if (this.owner.forceRelay && this.connectionInfo.path !== 'relay') {
      this.socket.destroy(); throw error('p2p/relay-path-lost');
    }
  }
  send(data) { this.assertOpen(); return this.write({ type: 'message', data }); }
  ping({ timeoutMs = 5000 } = {}) {
    try { this.assertOpen(); } catch (err) { return Promise.reject(err); }
    const id = randomBytes(32).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(error('p2p/ping-timeout')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, start: performance.now() });
      try { this.write({ type: 'ping', id }); } catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err); }
    });
  }
  close() {
    if (this.closed) return Promise.resolve();
    return new Promise(resolve => { this.once('close', resolve); this.socket.destroy(); });
  }
}

class Endpoint extends EventEmitter {
  constructor(role, { topicHex, nodeIdentity, inviteSecret, expectedHostNodeId, forceRelay = false,
    relayPublicKey, bootstrap, loopback, handshakeTimeoutMs = 10000, onLog = () => {} }) {
    super();
    if (!HEX32.test(topicHex) || !HEX32.test(inviteSecret) || (role === 'peer' && !HEX32.test(expectedHostNodeId))) throw error('p2p/invalid-options');
    const identity = createNodeIdentity(nodeIdentity?.publicKey);
    const privatePublic = createPublicKey(nodeIdentity?.privateKey).export({ type: 'spki', format: 'pem' });
    if (nodeIdentity.algorithm !== 'Ed25519' || identity.nodeId !== nodeIdentity.nodeId || privatePublic !== identity.publicKey) throw error('auth/invalid-node-key');
    if (forceRelay && (loopback || !HEX32.test(relayPublicKey))) throw error('p2p/relay-required', 'forceRelay requires a blind-relay public key (relayPublicKey / P2P_RELAY_PUBLIC_KEY) and a real DHT');
    this.role = role; this.topicHex = topicHex; this.identity = { ...identity, privateKey: nodeIdentity.privateKey };
    this.secret = Buffer.from(inviteSecret, 'hex'); this.expectedHostNodeId = expectedHostNodeId;
    this.forceRelay = forceRelay; this.loopback = loopback; this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.onLog = onLog; this.sessions = new Set(); this.closed = false; this.relaySockets = new Set();
    if (loopback) { loopback.add(this); this.ready = Promise.resolve(); return; }
    this.swarm = new Hyperswarm({ bootstrap, ...(forceRelay ? { relayThrough: () => Buffer.from(relayPublicKey, 'hex') } : {}) });
    // The locked dht-rpc cleanup awaits bind() even after it failed. Track native
    // sockets so an initial bind rejection cannot strand its interface watcher.
    this.nativeSockets = new Set();
    const createSocket = this.swarm.dht.udx.createSocket.bind(this.swarm.dht.udx);
    this.swarm.dht.udx.createSocket = (...args) => {
      const socket = createSocket(...args);
      this.nativeSockets.add(socket);
      socket.once('close', () => this.nativeSockets.delete(socket));
      return socket;
    };
    // Track actual data-relay endpoints. DHT announcement relays are not data-relay evidence.
    const connect = this.swarm.dht.connect.bind(this.swarm.dht);
    this.swarm.dht.connect = (key, opts) => {
      const socket = connect(key, opts);
      // In the locked HyperDHT implementation, relayConnection (client and server)
      // calls dht.connect(relayKey) without options. Hyperswarm peer calls have options.
      // Observe remote-requested relays too, even if this endpoint did not request one.
      if (opts === undefined) {
        this.relaySockets.add(socket); socket.once('close', () => this.relaySockets.delete(socket));
      }
      return socket;
    };
    this.swarm.on('connection', (socket, info) => this.attach(socket, info));
    this.swarm.on('error', err => this.record({ event: 'p2p/transport-error', code: err.code || err.message }));
    this.ready = (async () => {
      // Bind/listen explicitly so startup failures become observable promise rejections,
      // before PeerDiscovery starts its background refresh task.
      await this.swarm.dht.bind();
      if (this.closed) return;
      if (role === 'host') await this.swarm.listen();
      if (this.closed) return;
      const discovery = this.swarm.join(Buffer.from(topicHex, 'hex'), { server: role === 'host', client: role === 'peer' });
      if (role === 'host') await discovery.flushed();
    })();
    this.ready.catch(err => {
      this.startupError = err;
      this.record({ event: 'p2p/discovery-failed', code: err.code || err.message });
      this.emit('startup-failed', err);
    });
  }
  record(entry) { this.onLog({ ...entry, role: this.role }); }
  attach(socket, info) {
    if (this.closed) { socket.destroy(); return; }
    const session = new Session(this, socket, info); this.sessions.add(session);
  }
  inspectConnection(socket) {
    const raw = socket.rawStream;
    const address = raw ? { host: raw.remoteHost ?? null, port: raw.remotePort ?? null } : null;
    const relay = [...this.relaySockets].some(s => s.rawStream && address?.host === s.rawStream.remoteHost && address?.port === s.rawStream.remotePort);
    return { transport: this.loopback ? 'memory-simulation' : 'hyperswarm-noise', encrypted: !this.loopback,
      path: this.loopback ? 'loopback' : relay ? 'relay' : this.forceRelay ? 'unknown' : raw?.remoteHost ? 'direct' : 'unknown',
      forceRelayRequested: this.forceRelay, remoteAddress: address,
      evidence: this.loopback ? 'simulation-only' : relay ? 'rawStream matches configured relay connection' : this.forceRelay ? 'configured relay path not observed' : raw?.remoteHost ? 'UDX endpoint does not match any observed data relay' : 'no path evidence' };
  }
  waitForConnection({ timeoutMs = 30000 } = {}) {
    if (this.closed) return Promise.reject(error('p2p/closed'));
    if (this.startupError) return Promise.reject(this.startupError);
    const existing = [...this.sessions].find(s => s.authenticated && !s.closed);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.off('connection', success); this.off('auth/handshake-failed', failure); this.off('close', closed); this.off('startup-failed', failure); };
      const success = session => { cleanup(); resolve(session); };
      const failure = err => { cleanup(); reject(err); };
      const closed = () => failure(error('p2p/closed'));
      const timer = setTimeout(() => failure(error('p2p/connect-timeout')), timeoutMs);
      this.on('connection', success); this.on('auth/handshake-failed', failure); this.on('close', closed); this.on('startup-failed', failure);
    });
  }
  async ping(options) { return (await this.waitForConnection(options)).ping(options); }
  close() {
    if (this.closing) return this.closing;
    this.closed = true; this.loopback?.remove(this); this.emit('close');
    this.closing = (async () => {
      const sessions = [...this.sessions].map(s => s.close());
      try {
        if (this.swarm) {
          try { await this.swarm.destroy({ force: true }); }
          catch (err) {
            const io = this.swarm.dht.io;
            if (!this.startupError || io.serverSocket || io.clientSocket) throw err;
            await Promise.all([...this.nativeSockets].map(socket => socket.close()));
            io.networkInterfaces.destroy();
            this.record({ event: 'p2p/startup-cleanup-recovered', code: err.code || err.message });
          }
        }
        await Promise.all(sessions);
      } finally { this.secret.fill(0); }
    })();
    return this.closing;
  }
}
export function createHost(options) { return new Endpoint('host', options); }
export function joinPeer(options) { return new Endpoint('peer', options); }
