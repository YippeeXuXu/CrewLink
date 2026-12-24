// Shared by the main process and the standalone mobile client. Only public
// keys, opaque relay handles and authenticated ciphertext travel on the wire.
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const PAIR_MS = 180000;
export const SESSION_MS = 8 * 3600000;
export const MAX_PACKET = 2100000;
export const MAX_BODY_BYTES = 1500000;
const fail = code => { throw new Error('companion/' + code); };
function encode(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 16384) text += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(text);
}
function decode(text) {
  return Uint8Array.from(atob(text), char => char.charCodeAt(0));
}
export function originFor(value) {
  const url = new URL(value);
  const loopback = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) fail('address');
  return url.origin;
}
export function publicKeyValid(value) {
  return typeof value === 'string' && /^B[A-Za-z0-9+/]{86}=$/.test(value);
}
export function packetValid(packet) {
  return packet && Number.isSafeInteger(packet.seq) && packet.seq > 0 && packet.seq <= 100000 &&
    typeof packet.data === 'string' && packet.data.length <= MAX_PACKET && packet.data.length >= 24 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(packet.data);
}
export async function ephemeral() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const key = encode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  return { key, privateKey: pair.privateKey };
}

export async function connectKeys(local, peer, code, phone) {
  if (!publicKeyValid(peer) || peer === local.key || !/^\d{8}$/.test(code)) fail('invalid');
  const other = await crypto.subtle.importKey('raw', decode(peer), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: other }, local.privateKey, 256);
  const root = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits']);
  new Uint8Array(secret).fill(0);
  const [desktopKey, phoneKey] = phone ? [peer, local.key] : [local.key, peer];
  const context = encoder.encode(JSON.stringify(['CrewLink companion v1', code, desktopKey, phoneKey]));
  const label = purpose => ({ name: 'HKDF', salt: context, hash: 'SHA-256', info: encoder.encode(purpose) });
  const key = (direction, usage) => crypto.subtle.deriveKey(label(direction), root, { name: 'AES-GCM', length: 256 }, false, [usage]);
  const outbound = await key(phone ? 'request' : 'response', 'encrypt');
  const inbound = await key(phone ? 'response' : 'request', 'decrypt');
  const digits = await crypto.subtle.deriveBits(label('verification'), root, 32);
  const verification = String(new DataView(digits).getUint32(0) % 100000000).padStart(8, '0');
  const params = seq => {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setUint32(8, seq);
    return { name: 'AES-GCM', iv, additionalData: context };
  };
  // One monotonically increasing counter per direction. Retries reuse the
  // original packet, never the IV for a different message.
  let sent = 0, received = 0;
  return {
    verification,
    async seal(body) {
      const bytes = encoder.encode(JSON.stringify(body));
      if (bytes.length > MAX_BODY_BYTES || sent >= 100000) fail('limit');
      const seq = ++sent;
      return { seq, data: encode(new Uint8Array(await crypto.subtle.encrypt(params(seq), outbound, bytes))) };
    },
    async open(packet) {
      if (!packetValid(packet) || packet.seq !== received + 1) fail('invalid');
      const plain = await crypto.subtle.decrypt(params(packet.seq), inbound, decode(packet.data));
      if (packet.seq !== received + 1) fail('invalid');
      received++;
      return JSON.parse(decoder.decode(plain));
    },
  };
}

export async function relay(url, input, signal, keepalive = false) {
  const response = await fetch(originFor(url) + '/relay', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', keepalive, signal,
  });
  if (!response.ok) fail(response.status === 410 ? 'ended' : response.status === 429 ? 'limit' : 'invalid');
  if (!response.headers.get('content-type')?.startsWith('application/json')) fail('invalid');
  const chunks = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > MAX_PACKET + 2048) fail('limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const result = JSON.parse(await new Blob(chunks).text());
  if (result?.version !== 1) fail('invalid');
  if (['join','create'].includes(input.action) &&
      (typeof result.handle !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(result.handle) ||
       typeof result.code !== 'string' || !/^\d{8}$/.test(result.code))) fail('invalid');
  return result;
}
