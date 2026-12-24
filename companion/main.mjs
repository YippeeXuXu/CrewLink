// Optional, single-process, in-memory rendezvous for the phone application.
// Run from a checkout with Node 24. No desktop database or account required.
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { MAX_PACKET, PAIR_MS, SESSION_MS, originFor, packetValid, publicKeyValid } from '../packages/runtime/companion-protocol.mjs';

const assets = new Map([
  ['/', ['web/index.html', 'text/html']],
  ['/app.mjs', ['web/app.mjs', 'application/javascript']],
  ['/styles.css', ['web/styles.css', 'text/css']],
  ['/sw.js', ['web/sw.js', 'application/javascript']],
  ['/manifest.webmanifest', ['web/manifest.webmanifest', 'application/manifest+json']],
  ['/icon.png', ['../build/icon.png', 'image/png']],
  ['/icon.svg', ['../build/icon.svg', 'image/svg+xml']],
  ['/protocol.mjs', ['../packages/runtime/companion-protocol.mjs', 'application/javascript']],
]);
const check = (ok, status = 400) => { if (!ok) throw Object.assign(new Error('Invalid request'), { status }); };
const handle = () => randomBytes(32).toString('base64url');
const allowed = (value, names) => Object.keys(value).every(name => names.includes(name));
const headers = {
  'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; manifest-src 'self'; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'permissions-policy': 'geolocation=(), microphone=()',
};
async function payload(request) {
  check(request.headers['content-type']?.split(';')[0] === 'application/json');
  const limit = MAX_PACKET + 1024;
  check(Number(request.headers['content-length'] ?? 0) <= limit, 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    check((size += chunk.length) <= limit, 413);
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value;
}

export async function startCompanionRelay({ host = '127.0.0.1', port = 0, publicUrl, tls, now = Date.now } = {}) {
  const expected = publicUrl && originFor(publicUrl);
  const loopback = ['127.0.0.1','::1'].includes(host);
  check(loopback || (tls?.key && tls?.cert && expected?.startsWith('https://')));
  check(!expected || expected.startsWith('https://') || (loopback && !tls));
  const rooms = new Map(), handles = new Map();
  const drop = room => {
    rooms.delete(room.code);
    handles.delete(room.desktop.handle);
    if (room.phone) handles.delete(room.phone.handle);
  };
  const clean = () => {
    for (const room of rooms.values()) {
      if (now() >= room.expires || now() - room.desktop.seen > 60000 ||
          (room.phone && now() - room.phone.seen > 900000)) drop(room);
    }
  };
  let joins = 0, creates = 0, reset = now() + 60000;
  function exchange(input) {
    clean();
    if (now() >= reset) { reset = now() + 60000; creates = joins = 0; }
    if (input.action === 'create') {
      check(allowed(input, ['action','key']) && publicKeyValid(input.key));
      check(++creates <= 32 && rooms.size < 16, 429);
      let code;
      do { code = String(randomInt(100000000)).padStart(8, '0'); } while (rooms.has(code));
      const desktop = { handle: handle(), key: input.key, seen: now(), seq: 0 };
      const room = { code, desktop, expires: now() + PAIR_MS };
      rooms.set(code, room); handles.set(desktop.handle, room);
      return { code, handle: desktop.handle };
    }
    if (input.action === 'join') {
      check(++joins <= 60, 429);
      check(allowed(input, ['action','key','code']) && publicKeyValid(input.key));
      const room = rooms.get(input.code);
      check(room && !room.phone && room.desktop.key !== input.key, 410);
      const phone = { handle: handle(), key: input.key, seen: now(), seq: 0 };
      room.phone = phone;
      handles.set(phone.handle, room);
      return { code: room.code, handle: phone.handle, peer: room.desktop.key };
    }
    const room = handles.get(input.handle);
    check(room, 410);
    if (input.action === 'close') { drop(room); return {}; }
    check(input.action === 'sync' && allowed(input, ['action','handle','packet']));
    const desktop = room.desktop.handle === input.handle;
    const self = desktop ? room.desktop : room.phone;
    const peer = desktop ? room.phone : room.desktop;
    self.seen = now();
    if (input.packet) {
      const packet = input.packet;
      check(peer && packetValid(packet) && allowed(packet, ['data','seq']));
      // A response can already have cleared the original ciphertext when a
      // sender retries after a lost HTTP acknowledgement. Keep only a digest.
      const digest = createHash('sha256').update(packet.data).digest('hex');
      if (packet.seq === self.seq) check(digest === self.digest);
      else {
        check(packet.seq === self.seq + 1 && packet.seq === peer.seq + (desktop ? 0 : 1));
        if (desktop && !self.seq) room.expires = now() + SESSION_MS;
        self.seq = packet.seq;
        self.digest = digest;
        self.packet = packet;
        peer.packet = undefined;
      }
    }
    return { peer: peer?.key, packet: peer?.packet };
  }
  let origin, active = 0;
  const serve = async (request, response) => {
    function end(status, body, mime = 'application/json') {
      response.writeHead(status, { ...headers, 'content-type': mime });
      response.end(mime === 'application/json' ? JSON.stringify(body) : body);
    }
    active++;
    try {
      check(origin && request.headers.host === new URL(origin).host, 403);
      check(!request.headers.origin || request.headers.origin === origin, 403);
      if (request.method === 'GET') {
        const file = assets.get(request.url);
        check(file, 404);
        return end(200, readFileSync(new URL(file[0], import.meta.url)), file[1]);
      }
      check(request.method === 'POST' && request.url === '/relay', 404);
      check(active <= 16, 429);
      end(200, { version: 1, ...exchange(await payload(request)) });
    } catch (error) {
      if (!response.destroyed) end(error.status || 400, { error: 'unavailable' });
    } finally { active--; }
  };
  const config = { requestTimeout: 20000, headersTimeout: 8000, keepAliveTimeout: 3000 };
  const server = tls ? https({ ...config, ...tls }, serve) : http(config, serve);
  server.maxConnections = 100;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  origin = expected || (tls ? 'https://' : 'http://') + (host === '::1' ? '[::1]' : host) + ':' + server.address().port;
  const timer = setInterval(clean, 15000);
  timer.unref();
  return { url: origin, async close() {
    clearInterval(timer);
    rooms.clear(); handles.clear();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  try {
    const tls = env.COMPANION_CERT || env.COMPANION_KEY
      ? { cert: readFileSync(env.COMPANION_CERT), key: readFileSync(env.COMPANION_KEY) } : undefined;
    const server = await startCompanionRelay({ publicUrl: env.COMPANION_URL, host: env.COMPANION_HOST,
      port: Number(env.COMPANION_PORT || 8788), tls });
    console.log('CrewLink 手机伴侣 · ' + server.url);
    for (const name of ['SIGINT','SIGTERM']) process.once(name, () => void server.close());
  } catch { console.error('手机伴侣启动失败，请检查监听地址、端口和 HTTPS 配置。'); process.exitCode = 1; }
}
