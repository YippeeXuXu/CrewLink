import { createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { createNodeIdentity, CrewLinkError } from '../core/contracts/actor.mjs';

const protocol = 'crewlink/partners/1';
const alpn = [...Buffer.from(protocol)];
const nonce = () => randomBytes(32).toString('hex');
const hex = /^[a-f0-9]{64}$/;
const denied = () => { throw new CrewLinkError('partner/unavailable'); };
const limit = 512 * 1024;
// Keep the unauthenticated handshake small. Authorized exchanges are streamed in
// bounded writes, with only one large message in flight per active connection.
export const exchangeBytes = 8 * 1024 * 1024;
const chunkBytes = 460000;
const disconnectSignals = new WeakMap();
export function deadline(promise, ms = 15000, signal) {
  let timer, cancel;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CrewLinkError('partner/timeout')), ms);
    if (signal) {
      cancel = () => reject(new CrewLinkError('partner/paused'));
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once:true });
    }
  });
  return Promise.race([promise, expired]).finally(() => {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
  });
}

export function disconnect(connection) {
  disconnectSignals.get(connection)?.abort();
  try { connection.close(0n, []); } catch { /* Already closed. */ }
}
export function selectedPath(connection) {
  const path = connection?.paths().find(p => p.isSelected);
  return path?.isRelay ? 'relay' : path?.isIp ? 'direct' : 'unknown';
}

// The transport identity is the same Ed25519 key as the desktop's SPKI fingerprint.
// Never accept a public key or an author principal asserted by the remote payload.
function remote(connection) {
  const x = Buffer.from(connection.remoteId().toBytes()).toString('base64url');
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
  return createNodeIdentity(key.export({ format: 'pem', type: 'spki' }));
}
function proof(role, transcript, key) {
  return sign(null, Buffer.from(JSON.stringify([protocol, role, ...transcript])), key).toString('hex');
}
function check(role, transcript, identity, signature) {
  if (typeof signature !== 'string' || !/^[a-f0-9]{128}$/.test(signature) ||
      !verify(null, Buffer.from(JSON.stringify([protocol, role, ...transcript])), identity.publicKey, Buffer.from(signature, 'hex'))) denied();
}
async function write(stream, value, budget = limit) {
  const body = Buffer.from(JSON.stringify(value));
  if (body.length > budget) denied();
  for (let i=0; i<body.length; i+=chunkBytes) await stream.writeAll([...body.subarray(i,i+chunkBytes)]);
  await stream.finish();
}
async function read(stream, budget = limit) {
  const parts=[];
  let size=0;
  for (;;) {
    const chunk=await stream.read(Math.min(chunkBytes,budget-size+1));
    if (!chunk.length) break;
    size+=chunk.length;
    if (size>budget) denied();
    parts.push(Buffer.from(chunk));
  }
  const msg = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (!msg || Array.isArray(msg) || typeof msg !== 'object') denied();
  return msg;
}
export function request(connection, body, budget = limit, timeout) {
  const signal = disconnectSignals.get(connection)?.signal;
  if (signal?.aborted) return Promise.reject(new CrewLinkError('partner/paused'));
  return deadline(sendRequest(connection, body, budget), timeout, signal);
}
async function sendRequest(connection, body, budget) {
  const stream = await connection.openBi();
  await write(stream.send, body, budget);
  return read(stream.recv,budget);
}
async function respond(connection, handle, budget = limit) {
  const stream = await connection.acceptBi();
  const value = await read(stream.recv,budget);
  await write(stream.send, await handle(value),budget);
}

export async function openTransport({ identity, privateKey, loopback, relay, accept, exchange }) {
  // Loading the native library and binding network sockets are both opt-in.
  const { default: iroh } = await import('@number0/iroh');
  const builder = iroh.Endpoint.builder();
  builder.applyMinimal();
  const mode = loopback ? iroh.RelayMode.disabled()
    : relay ? iroh.RelayMode.customFromUrls([relay]) : iroh.RelayMode.defaultMode();
  builder.relayMode(mode);
  if (loopback) { builder.bindAddr('127.0.0.1:0'); builder.bindAddr('[::1]:0'); }
  builder.alpns([alpn]);
  builder.secretKey([...Buffer.from(privateKey.export({ format:'jwk' }).d, 'base64url')]);
  const binding = Promise.resolve(builder.bind());
  let endpoint;
  try { endpoint = await deadline(binding); }
  catch (error) {
    // bind() has no cancellation API either. A late endpoint must never start listening.
    void binding.then(late => late.close()).catch(() => {});
    throw error;
  }
  const live = new Set(), tasks = new Set();
  const stop = new AbortController();
  let stopped = false, closing;
  function trackTask(task) {
    tasks.add(task);
    const done = () => tasks.delete(task);
    task.then(done, done);
    return task;
  }
  const track = connection => {
    if (stopped) { disconnect(connection); denied(); }
    live.add(connection);
    const controller = new AbortController();
    disconnectSignals.set(connection, controller);
    trackTask(connection.closed().catch(() => {}).finally(() => {
      controller.abort();
      live.delete(connection);
    }));
    return connection;
  };
  // Keep ordered control/message exchanges, but let a slow cache read or
  // file stream finish independently. No unbounded stream fan-out per peer.
  async function serveRequests(connection, handle, budget, reverse = false) {
    const signal = disconnectSignals.get(connection).signal;
    let sendingFile = false;
    while (!stopped && !connection.closeReason()) {
      const next = connection.acceptBi();
      const stream = await (reverse ? next : deadline(next,45000,signal));
      const body = await deadline(read(stream.recv,budget),15000,signal);
      if (body.file && sendingFile) {
        await deadline(write(stream.send,{retry:true}),15000,signal);
        continue;
      }
      const reply = async () => write(stream.send,await handle(body),budget);
      if (!body.file) {
        await deadline(reply(),45000,signal);
        continue;
      }
      sendingFile = true;
      trackTask(deadline(reply(),45000,signal).catch(() => disconnect(connection))
        .finally(() => { sendingFile = false; }));
    }
  }
  async function serve(connection) {
    const peer = remote(connection);
    const signal = disconnectSignals.get(connection).signal;
    let transcript, link;
    const handshake = async () => {
      await respond(connection, hello => {
        if (typeof hello.inviteId !== 'string' || !/^[a-f0-9-]{36}$/.test(hello.inviteId) ||
            typeof hello.nonce !== 'string' || !hex.test(hello.nonce) || peer.nodeId === identity.nodeId) denied();
        const challenge = nonce();
        transcript = [identity.nodeId, peer.nodeId, hello.inviteId, hello.nonce, challenge];
        return { challenge, signature: proof('host', transcript, privateKey) };
      });
      await respond(connection, async message => {
        check('guest', transcript, peer, message.signature);
        if (stopped) denied();
        link = await accept(connection, peer.nodeId, transcript[2], message);
        return link.welcome;
      });
    };
    await deadline(handshake(), 15000, signal);
    await serveRequests(connection,body => exchange(connection, link.id, body),exchangeBytes);
  }
  async function listen() {
    while (!stopped) {
      const incoming = await endpoint.acceptNext();
      if (!incoming) return;
      if (stopped || live.size >= 40) { await incoming.refuse(); continue; }
      trackTask(incoming.accept().then(pending => pending.connect()).then(track)
        .then(connection => serve(connection).finally(() => disconnect(connection))));
    }
  }
  const listening = listen();
  void listening.catch(() => close()).catch(() => {});
  async function ticket() {
    if (stopped) denied();
    let address = endpoint.addr();
    if (!loopback && !address.relayUrl()) {
      // The declared callback takes urls. Also accept the error-first NAPI form.
      // The event and addr() snapshots can become current in either order.
      const ready = Promise.withResolvers();
      let watcher, poll, relayUrl;
      const refresh = () => {
        try {
          const url = endpoint.addr().relayUrl();
          if (url) ready.resolve(url);
        } catch (error) { ready.reject(error); }
      };
      try {
        watcher = endpoint.watchHomeRelay((first, second) => {
          const urls = first == null ? second : first;
          const url = Array.isArray(urls) && urls.find(value => typeof value === 'string' && value.trim());
          if (url) ready.resolve(url);
        });
        refresh();
        poll = setInterval(refresh, 100);
        relayUrl = await deadline(ready.promise, 10000, stop.signal);
      }
      catch (error) { if (error.code !== 'partner/timeout') throw error; }
      finally {
        clearInterval(poll);
        if (watcher) trackTask(deadline(Promise.resolve().then(() => watcher.stop()), 500).catch(() => {}));
      }
      if (stopped) denied();
      address = endpoint.addr();
      if (!address.relayUrl() && relayUrl)
        address = new iroh.EndpointAddr(endpoint.id(), relayUrl, address.directAddresses());
      if (!address.relayUrl() && address.directAddresses().length)
        console.warn('partner/relay-unavailable: issuing a direct-only ticket');
    }
    if (stopped) denied();
    if (loopback) {
      const addresses = endpoint.boundSockets().filter(a => a.startsWith('127.0.0.1:'));
      if (!addresses.length) denied();
      address = new iroh.EndpointAddr(endpoint.id(), null, addresses);
    }
    if (!address.relayUrl() && !address.directAddresses().length) denied();
    return iroh.EndpointTicket.fromAddr(address).toString();
  }
  async function connect({ ticket, nodeId, inviteId, details, onRemoved, onFile }) {
    if (stopped) denied();
    const address = iroh.EndpointTicket.fromString(ticket).endpointAddr();
    if (loopback && (!address.directAddresses().length || address.directAddresses().some(a => !a.startsWith('127.0.0.1:')))) denied();
    if (address.relayUrl() && !mode.relayMap().contains(address.relayUrl())) denied();
    const pending = trackTask(endpoint.connect(address, alpn));
    let connection;
    try {
      connection = track(await deadline(pending, 15000, stop.signal));
      const host = remote(connection);
      if (host.nodeId !== nodeId || host.nodeId === identity.nodeId) denied();
      const challenge = nonce();
      const reply = await request(connection, { inviteId, nonce: challenge });
      if (typeof reply.challenge !== 'string' || !hex.test(reply.challenge)) denied();
      const transcript = [host.nodeId, identity.nodeId, inviteId, challenge, reply.challenge];
      check('host', transcript, host, reply.signature);
      const welcome = await request(connection, { ...details, removalNotice:Boolean(onRemoved), signature: proof('guest', transcript, privateKey) });
      // An authenticated host may shut down immediately after revocation.
      // Receive its notice on the reverse stream before the next guest poll.
      if (onRemoved && !welcome.removed) trackTask(serveRequests(connection,async body => {
        if (body.file && onFile && welcome.fileTransfer === 1) return onFile(connection,body.file);
        if (stopped || body.removed !== true) denied();
        await onRemoved(connection);
        return { received:true };
      },limit,true).catch(() => disconnect(connection)));
      return { connection, welcome };
    } catch (error) {
      if (connection) disconnect(connection);
      else void pending.then(disconnect, () => {});
      throw error;
    }
  }
  function close() {
    if (closing) return closing;
    stopped = true;
    stop.abort();
    for (const connection of live) disconnect(connection);
    // Connecting has no cancel/drop in iroh 1.2.0. Bound the entire drain with
    // one budget, including close() itself. Late connections are discarded above.
    closing = deadline(Promise.allSettled([
      Promise.resolve().then(() => endpoint.close()), listening, ...tasks,
    ]), 2000).then(() => {}, () => {});
    return closing;
  }
  return { ticket:() => trackTask(ticket()), connect:input => trackTask(connect(input).catch(error => {
    if (error instanceof CrewLinkError) throw error;
    denied();
  })), close };
}
