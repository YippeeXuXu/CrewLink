import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { TeamStore } from './store.mjs';
import { TeamClient } from './client.mjs';
import { check, plain } from './validation.mjs';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));
const assets = new Map([
  ['/', ['./web/index.html', 'text/html']],
  ['/app.js', ['./web/app.js', 'application/javascript']],
  ['/client.mjs', ['./client.mjs', 'application/javascript']],
  ['/styles.css', ['./web/styles.css', 'text/css']],
]);
const status = { denied: 403, session: 401, input: 400, limit: 429, conflict: 409, version: 409 };
const headers = {
  'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

async function payload(request, limit) {
  check(request.headers['content-type']?.split(';')[0] === 'application/json');
  check(Number(request.headers['content-length'] || 0) <= limit, 'limit');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    check((size += chunk.length) <= limit, 'limit');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { check(false); }
  check(plain(body));
  return body;
}

export async function startTeamServer({ directory, host = '127.0.0.1', port = 0, publicUrl, tls, admin } = {}) {
  const expected = publicUrl && new TeamClient({ url: publicUrl }).url;
  check(['127.0.0.1','::1'].includes(host) || expected?.startsWith('https://'));
  const store = new TeamStore(directory);
  let origin, pendingLogins = 0, active = 0;
  const limits = new Map();
  function throttle(key, max) {
    const now = Date.now();
    if (limits.size > 5000) for (const [id, item] of limits) if (item.end <= now) limits.delete(id);
    const previous = limits.get(key);
    if (!previous || previous.end <= now) {
      check(limits.size < 10000, 'limit');
      limits.set(key, { end: now + 60000, count: 1 });
    } else check(++previous.count <= max, 'limit');
  }
  async function handle(request, response) {
    const send = (code, value, type = 'application/json') => {
      response.writeHead(code, { ...headers, 'content-type': type + '; charset=utf-8' });
      response.end(type === 'application/json' ? JSON.stringify(value) : value);
    };
    let login = false;
    active++;
    try {
      check(origin && request.headers.host === new URL(origin).host, 'denied');
      check(!request.headers.origin || request.headers.origin === origin, 'denied');
      const health = { version, protocol: 1, siteId: store.siteId };
      if (request.method === 'GET') {
        if (request.url === '/health') return send(200, health);
        const file = assets.get(request.url);
        if (!file) return send(404, { error: 'input' });
        return send(200, readFileSync(new URL(file[0], import.meta.url)), file[1]);
      }
      const action = request.url.match(/^\/api\/([a-zA-Z]+)$/)?.[1];
      check(action && request.method === 'POST');
      const limit = action === 'upload' ? 5700000 : ['publish','refresh','stageView','send','submit'].includes(action) ? 4000000 : 100000;
      const body = await payload(request, limit);
      if (action === 'health') return send(200, health);
      if (action === 'login') {
        check(pendingLogins < 4, 'limit');
        throttle('login:' + String(body.name).trim().slice(0, 60), 20);
        throttle('logins', 180);
        pendingLogins++; login = true;
      }
      if (action === 'submit') {
        throttle('submissions', 1200);
        throttle('submit:' + String(body.token).slice(0, 64), 120);
      }
      const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
      const result = await store.dispatch(action, body, token, origin);
      if (action === 'admin') {
        result.transport = tls ? 'tls' : origin.startsWith('https://') ? 'proxy' : 'loopback';
        result.validTo = tls ? request.socket.getCertificate().valid_to : null;
        result.version = version;
      }
      send(200, result);
    } catch (e) {
      if (!response.destroyed) send(status[e.reason] || 500, { error: status[e.reason] ? e.reason : 'internal' });
    } finally { if (login) pendingLogins--; active--; }
  }
  let server;
  try {
    if (admin) await store.init(admin.name, admin.password);
    check(store.db.prepare('SELECT 1 FROM users WHERE admin=1 AND active=1').get(), 'uninitialized');
    const config = { requestTimeout: 30000, headersTimeout: 8000, keepAliveTimeout: 2500 };
    server = tls ? https({ ...config, ...tls }, handle) : http(config, handle);
    server.maxConnections = 128;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    origin = expected || (tls ? 'https://' : 'http://') + (host === '::1' ? '[::1]' : host) + ':' + server.address().port;
  } catch (e) { store.close(); throw e; }
  return { url: origin, async close() {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    while (active) await new Promise(resolve => setTimeout(resolve, 10));
    store.close();
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  try {
    const tls = env.TEAM_CERT || env.TEAM_KEY ? { cert: readFileSync(env.TEAM_CERT), key: readFileSync(env.TEAM_KEY) } : undefined;
    const server = await startTeamServer({ directory: env.CREWLINK_DATA_DIR, host: env.TEAM_HOST, port: Number(env.TEAM_PORT || 8787),
      publicUrl: env.TEAM_URL, tls });
    console.log('CrewLink Server ' + version + ' · ' + server.url);
    let closing = false;
    for (const signal of ['SIGINT','SIGTERM']) process.on(signal, async () => {
      if (closing) return;
      closing = true;
      await server.close();
    });
  } catch (e) {
    console.error(e.reason === 'uninitialized' ? '请先运行 node admin.mjs init 初始化管理员。' :
      '启动失败，请检查数据目录、版本、证书和监听地址。' + (e.reason || e.code || ''));
    process.exitCode = 1;
  }
}
