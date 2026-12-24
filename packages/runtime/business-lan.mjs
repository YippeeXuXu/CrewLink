import { networkInterfaces } from 'node:os';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { CrewLinkError } from './shared.mjs';

function localAddress() {
  return Object.values(networkInterfaces()).flat().find(x => !x.internal && x.family === 'IPv4'
    && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(x.address))?.address;
}
const fingerprint = text => createHash('sha256').update(text).digest('hex');
const page = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>业务填报</title><main><h1>业务填报</h1><p id="summary"></p><form></form><p role="status"></p></main><script src="/form.js"></script></html>';

// Static same-origin client. App names, labels, and record values are always text nodes.
function formPage() {
  const token = location.hash.slice(1);
  history.replaceState(null, '', '/');
  const status = document.querySelector('[role=status]'), form = document.querySelector('form');
  const add = (parent, name, value) => {
    const el = document.createElement(name);
    el.textContent = value; parent.append(el); return el;
  };
  async function request(path, body = {}) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, ...body }) });
    if (!response.ok) throw new Error('unavailable');
    return response.json();
  }
  const unavailable = () => { status.textContent = '链接已失效或主机暂时离线，请联系负责人。'; };
  request('/form').then(data => {
    document.querySelector('h1').textContent = data.name;
    document.querySelector('#summary').textContent = data.description;
    if (data.rows) {
      add(form, 'p', data.formula);
      const table = add(form, 'table', '');
      for (const [index, row] of [data.headers, ...data.rows].entries()) {
        const tr = add(table, 'tr', '');
        for (const value of row) add(tr, index ? 'td' : 'th', value ?? '待填报');
      }
      return;
    }
    for (const field of data.fields) {
      const label = add(add(form, 'p', ''), 'label', field.label + (field.required ? ' *' : '') + ' ');
      const input = add(label, 'input', '');
      input.name = field.key; input.required = field.required; input.maxLength = 4000;
      if (field.number) { input.type = 'number'; input.min = 0; input.max = 999999999999999; input.step = 1; }
      if (field.key === 'code' && data.code) { input.value = data.code; input.readOnly = true; }
    }
    const button = add(form, 'button', '提交填报');
    let lastValues, deliveryId;
    form.onsubmit = async e => {
      e.preventDefault();
      if (button.disabled) return;
      const values = Object.fromEntries(new FormData(form));
      if (lastValues !== JSON.stringify(values)) {
        deliveryId = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
        lastValues = JSON.stringify(values);
      }
      button.disabled = true;
      try {
        const result = await request('/submit', { deliveryId, values });
        status.textContent = result.message;
      } catch { unavailable(); }
      finally { button.disabled = false; }
    };
  }).catch(unavailable);
}

// One short-lived listener per grant, bound to a single private interface. URLs are only returned on creation.
export async function openBusinessLink({ loopbackOnly, describe, submit }) {
  const host = loopbackOnly ? '127.0.0.1' : localAddress();
  if (!host) throw new CrewLinkError('business/no-network');
  const token = randomBytes(32).toString('base64url'), digest = fingerprint(token);
  let stopped = false, origin;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 6000, keepAliveTimeout: 2000 }, async (req, res) => {
    const send = (code, value = '', type = 'text/plain') => {
      res.writeHead(code, {
        'content-type': type + '; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      res.end(value);
    };
    try {
      if (stopped || 'http://' + req.headers.host !== origin) return send(403);
      if (req.method === 'GET' && req.url === '/') return send(200, page, 'text/html');
      if (req.method === 'GET' && req.url === '/form.js') return send(200, '(' + formPage.toString() + ')()', 'application/javascript');
      if (req.method !== 'POST' || !['/form', '/submit'].includes(req.url) || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') return send(403);
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        if ((bytes += chunk.length) > 2 * 1024 * 1024) return send(413);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (stopped || typeof body?.token !== 'string' || fingerprint(body.token) !== digest) return send(403);
      const response = req.url === '/form' ? describe() : submit(body);
      send(200, JSON.stringify(response), 'application/json');
    } catch (error) {
      if (['business/number', 'business/field', 'business/required', 'business/missing-base'].includes(error.code)) {
        return send(200, JSON.stringify({ message: '未提交，请检查关联编号、必填项和非负整数。' }), 'application/json');
      }
      send(403);
    }
  });
  server.maxConnections = 24;
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new CrewLinkError('business/no-network')));
    server.listen(0, host, resolve);
  });
  server.unref();
  origin = 'http://' + host + ':' + server.address().port;
  return { url: origin + '/#' + token, stop() {
    if (stopped) return;
    stopped = true; server.close(); server.closeAllConnections();
  } };
}
