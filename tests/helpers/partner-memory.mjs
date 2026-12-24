// Test-only native socket substitute. The production framing, Ed25519 handshake,
// invite checks, sync cursors and both independent workspace databases still run.
import { registerHooks } from 'node:module';
import { createPrivateKey, createPublicKey } from 'node:crypto';

registerHooks({resolve(specifier, context, next) {
  if (specifier === '@number0/iroh' && context.parentURL.endsWith('/packages/p2p/partner-transport.mjs'))
    return {shortCircuit:true,url:import.meta.url};
  return next(specifier, context);
}});

function pipe() {
  const inbox = [], waiting = [];
  return {
    send(value) { if (waiting.length) waiting.shift()(value); else inbox.push(value); },
    read() { return inbox.length ? Promise.resolve(inbox.shift()) : new Promise(resolve => waiting.push(resolve)); },
  };
}
function stream() {
  const bytes = pipe();
  return { send:{writeAll:chunk => bytes.send(chunk), finish:() => bytes.send([])}, recv:bytes };
}
function pair(left, right) {
  const closed = Promise.withResolvers(), inbound = pipe(), outbound = pipe();
  let disconnected = false;
  const side = (peer, incoming, outgoing) => ({
    closed:() => closed.promise, closeReason:() => disconnected, paths:() => [{isSelected:true,isIp:true}],
    close() { disconnected = true; closed.resolve(); },
    remoteId:() => peer.id(),
    openBi() {
      if (disconnected) throw Error('disconnected');
      const request = stream(), reply = stream();
      outgoing.send({recv:request.recv,send:reply.send});
      return {send:request.send,recv:{read:() => Promise.race([reply.recv.read(),closed.promise.then(() => [])])}};
    },
    async acceptBi() {
      const call = await Promise.race([incoming.read(),closed.promise]);
      if (!call) throw Error('closed');
      return call;
    },
  });
  return [side(right,inbound,outbound), side(left,outbound,inbound)];
}
const endpoints = new Map();
const path = '127.0.0.1:1';
class Address {
  constructor(id) { this.key = Buffer.from(id.toBytes()).toString('hex'); }
  directAddresses() { return [path]; }
  relayUrl() { return null; }
}
class Builder {
  applyMinimal() {}
  relayMode() {}
  alpns() {}
  bindAddr() {}
  secretKey(bytes) {
    const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.from(bytes)]);
    const key = createPrivateKey({key:pkcs8,format:'der',type:'pkcs8'});
    this.public = Buffer.from(createPublicKey(key).export({format:'jwk'}).x,'base64url');
  }
  bind() {
    const incoming = pipe(), key = this.public.toString('hex');
    const endpoint = {
      id:() => ({ toBytes:() => this.public }), boundSockets:() => [path],
      addr:() => new Address(endpoint.id()),
      watchHomeRelay(callback) {
        queueMicrotask(() => callback(null,['https://relay.invalid']));
        return {async stop() {}};
      },
      acceptNext:() => incoming.read(),
      async connect(address) {
        const host = endpoints.get(address.key);
        if (!host) throw Error('offline');
        const [client, server] = pair(endpoint,host.endpoint);
        host.incoming.send({accept:async () => ({connect:async () => server})});
        return client;
      },
      close:async () => { endpoints.delete(key); incoming.send(null); },
    };
    endpoints.set(key, {endpoint,incoming});
    return endpoint;
  }
}
export default {
  Endpoint:{ builder:() => new Builder() }, EndpointAddr:Address,
  RelayMode:{ disabled:() => ({}), defaultMode:() => ({}) },
  EndpointTicket:{
    fromAddr:address => 'endpoint' + address.key,
    fromString:ticket => ({endpointAddr:() => new Address({toBytes:() => Buffer.from(ticket.slice(8),'hex')})}),
  },
};
