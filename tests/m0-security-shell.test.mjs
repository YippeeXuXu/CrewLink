import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { SecretService } from '../electron/secret-service.mjs';
import { IpcRouter, EMPTY_PAYLOAD, SECRET_NAME_SCHEMA, assertTrustedSender, assertHttpsUrl, validateDevOrigin } from '../electron/ipc-router.mjs';
import { DocWorkerHost, sampleProcessRss } from '../electron/doc-worker-host.mjs';
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';

function directory(t) { const dir = mkdtempSync(join(tmpdir(), 'crewlink-m0-security-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }
function backend() {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(text) { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv); const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), data]); },
    decryptString(data) { const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); cipher.setAuthTag(data.subarray(12, 28)); return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8'); },
  };
}
const trust = { fileUrl: 'file:///controlled/renderer/index.html', webContentsId: 42 };
function event(url = trust.fileUrl) { const frame = { url, parent: null }; return { senderFrame: frame, sender: { id: 42, mainFrame: frame } }; }
const code = value => error => error instanceof CrewLinkError && error.code === value;
function workerFixture(t) {
  const dir = directory(t), path = join(dir, 'fixture.mjs');
  writeFileSync(path, `
    process.on('SIGTERM', () => {});
    process.on('message', request => {
      const text = Buffer.from(request.data).toString();
      if (text === 'hang') { while (true) {} }
      if (text === 'exit') process.exit(7);
      if (text === 'malformed') { process.send({id:request.id,version:99,ok:true}); return; }
      const result = {pid:process.pid,env:process.env,text};
      const send = () => process.send({version:1,id:request.id,ok:true,result});
      if (text.startsWith('delay')) setTimeout(send,100); else send();
    });
  `);
  return path;
}
const request = text => ({ kind: 'text', data: Buffer.from(text) });

test('SecretService persists only ciphertext, mode 0600, and decrypts across service instances', t => {
  const dir = directory(t), filePath = join(dir, 'secrets.json'), encryption = backend();
  const service = new SecretService({ filePath, backend: encryption });
  const secret = 'test-only-sensitive-value-中文-123';
  assert.equal(service.has('provider.key'), false); assert.equal(service.get('provider.key'), null);
  assert.deepEqual(service.set('provider.key', secret), { stored: true });
  assert.equal(service.has('provider.key'), true); assert.equal(service.get('provider.key'), secret);
  const bytes = readFileSync(filePath); assert.equal(bytes.includes(Buffer.from(secret)), false);
  const stored = JSON.parse(bytes).secrets['provider.key']; assert.equal(Buffer.from(stored, 'base64').includes(Buffer.from(secret)), false);
  assert.equal(statSync(filePath).mode & 0o777, 0o600); assert.deepEqual(readdirSync(dir), ['secrets.json']);
  const reopened = new SecretService({ filePath, backend: encryption }); assert.equal(reopened.get('provider.key'), secret);
  reopened.set('other.key', 'other-test-value'); assert.deepEqual(reopened.delete('provider.key'), { deleted: true });
  assert.equal(reopened.has('provider.key'), false); assert.equal(reopened.get('other.key'), 'other-test-value');
  assert.deepEqual(reopened.delete('provider.key'), { deleted: false });
});
test('SecretService rejects unavailable or plaintext backend and invalid names without writing', t => {
  const dir = directory(t), filePath = join(dir, 'secrets.json');
  for (const encryption of [{ ...backend(), isEncryptionAvailable: () => false }, { ...backend(), getSelectedStorageBackend: () => 'basic_text' }]) {
    const service = new SecretService({ filePath, backend: encryption });
    assert.throws(() => service.set('provider.key', 'test-value'), /unavailable/);
  }
  const service = new SecretService({ filePath, backend: backend() });
  for (const name of ['../escape', '__proto__', '', 'a'.repeat(65)]) assert.throws(() => service.set(name, 'value'));
  assert.throws(() => service.set('key', '')); assert.throws(() => service.set('key', 5));
  assert.deepEqual(readdirSync(dir), []);
});
test('SecretService rejects corrupted or symlinked secret files instead of resetting them', t => {
  const dir = directory(t), filePath = join(dir, 'secrets.json');
  writeFileSync(filePath, '{broken');
  assert.throws(() => new SecretService({ filePath, backend: backend() }));
  assert.equal(readFileSync(filePath, 'utf8'), '{broken');
  const link = join(dir, 'link.json'); symlinkSync(filePath, link);
  assert.throws(() => new SecretService({ filePath: link, backend: backend() }), /symlink/);
});
test('IPC validates payload field types, bounds, unknown properties and unknown channels at runtime', async () => {
  const router = new IpcRouter(trust); let calls = 0;
  router.register('crewlink:test', { type: 'object', properties: {
    name: SECRET_NAME_SCHEMA, count: { type: 'number', integer: true, minimum: 0, maximum: 3 }, enabled: { type: 'boolean' },
  } }, payload => { calls++; return payload.count; });
  const good = { name: 'key', count: 2, enabled: true };
  assert.equal(await router.dispatch('crewlink:test', event(), good), 2);
  for (const bad of [null, [], {}, { ...good, count: '2' }, { ...good, count: 4 }, { ...good, count: -1 }, { ...good, count: 0.5 }, { ...good, count: Infinity }, { ...good, enabled: 1 }, { ...good, name: '../x' }, { ...good, name: 'x'.repeat(65) }, { ...good, unexpected: true }]) await assert.rejects(router.dispatch('crewlink:test', event(), bad), code('ipc/invalid-payload'));
  assert.equal(calls, 1);
  await assert.rejects(router.dispatch('crewlink:unregistered', event(), {}), code('ipc/unknown-channel'));
  assert.throws(() => router.register('crewlink:test', EMPTY_PAYLOAD, () => {}));
});
test('IPC verifies exact file, webContents and top-level senderFrame', () => {
  assert.doesNotThrow(() => assertTrustedSender(event(), trust));
  assert.doesNotThrow(() => assertTrustedSender(event(`${trust.fileUrl}#settings`), trust));
  for (const url of ['https://example.invalid', 'http://localhost:5173', 'file:///outside/index.html', 'file://remote/controlled/renderer/index.html', 'file:///controlled/renderer/index.html?x=1', 'data:text/html,x', 'not-a-url']) assert.throws(() => assertTrustedSender(event(url), trust), code('ipc/untrusted-sender'));
  assert.throws(() => assertTrustedSender({}, trust), code('ipc/untrusted-sender'));
  const subframe = event(); subframe.senderFrame = { ...subframe.senderFrame, parent: subframe.sender.mainFrame };
  assert.throws(() => assertTrustedSender(subframe, trust), code('ipc/untrusted-sender'));
  const foreignWindow = event(); foreignWindow.sender.id = 43;
  assert.throws(() => assertTrustedSender(foreignWindow, trust), code('ipc/untrusted-sender'));
});
test('IPC only accepts the configured localhost dev origin and external HTTPS links', () => {
  const devTrust = { devOrigin: 'http://127.0.0.1:5173', webContentsId: 42 };
  assert.doesNotThrow(() => assertTrustedSender(event('http://127.0.0.1:5173/'), devTrust));
  for (const url of ['http://127.0.0.1:5174', 'http://localhost:5173', 'http://127.0.0.1.evil:5173', 'https://127.0.0.1:5173', 'file:///controlled/renderer/index.html']) assert.throws(() => assertTrustedSender(event(url), devTrust));
  for (const url of ['https://localhost:5173', 'http://example.invalid:5173', 'http://localhost', 'http://user@localhost:5173', 'http://localhost:5173/path', 'http://localhost:5173?x=1']) assert.throws(() => validateDevOrigin(url));
  assert.equal(assertHttpsUrl('https://example.invalid/path'), 'https://example.invalid/path');
  for (const url of ['file:///tmp/x', 'javascript:alert(1)', 'http://example.invalid', 'https://user:pass@example.invalid']) assert.throws(() => assertHttpsUrl(url));
});
test('IPC attachment installs only registered handlers and cleanly removes them', async () => {
  const handlers = new Map(); const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn), removeHandler: channel => handlers.delete(channel) };
  const router = new IpcRouter(trust); router.register('crewlink:app.info', EMPTY_PAYLOAD, () => ({ name: 'CrewLink' }));
  const detach = router.attach(ipcMain); assert.equal(handlers.size, 1);
  assert.deepEqual(await handlers.get('crewlink:app.info')(event(), {}), { name: 'CrewLink' });
  detach(); assert.equal(handlers.size, 0);
});
test('document worker timeout kills the process and a replacement continues responding', async t => {
  const host = new DocWorkerHost({ entryPath: workerFixture(t), timeoutMs: 500, monitorIntervalMs: 50, sampleRss: async () => 1024 });
  t.after(() => host.close());
  const initial = await host.parse(request('ready'));
  const failed = assert.rejects(host.parse(request('hang')), code('doc/timeout'));
  const unaffected = await host.parse(request('alive'));
  assert.equal(unaffected.text, 'alive'); await failed;
  const results = await Promise.all([host.parse(request('delay-replacement')), host.parse(request('delay-other'))]);
  assert.equal(results.some(result => result.pid === initial.pid), false);
  assert.equal(new Set(results.map(result => result.pid)).size, 2);
  assert.ok(host.workerCount <= 2);
  await host.close(); assert.equal(host.workerCount, 0);
  await assert.rejects(host.parse(request('closed')), code('doc/host-closed'));
});
test('document workers strip parent secrets and Node execution options', async t => {
  const old = process.env.CREWLINK_TEST_SECRET; process.env.CREWLINK_TEST_SECRET = 'must-not-inherit';
  t.after(() => { if (old === undefined) delete process.env.CREWLINK_TEST_SECRET; else process.env.CREWLINK_TEST_SECRET = old; });
  const host = new DocWorkerHost({ entryPath: workerFixture(t), sampleRss: async () => 1024 }); t.after(() => host.close());
  const result = await host.parse(request('env'));
  assert.equal(result.env.CREWLINK_TEST_SECRET, undefined);
  assert.equal(result.env.NODE_OPTIONS, '--max-old-space-size=256');
  // macOS may inject this non-secret CoreFoundation locale value after spawn.
  assert.deepEqual(Object.keys(result.env).filter(key => key !== '__CF_USER_TEXT_ENCODING'), ['NODE_OPTIONS']);
});
test('RSS threshold breach kills a real child and replaces it using an injected sampler', async t => {
  await assert.rejects(sampleProcessRss(0), /Invalid worker pid/);
  let offender;
  const host = new DocWorkerHost({ entryPath: workerFixture(t), monitorIntervalMs: 20, sampleRss: async pid => pid === offender ? 385 * 1024 * 1024 : 1024 });
  t.after(() => host.close());
  offender = (await host.parse(request('ready'))).pid;
  await assert.rejects(host.parse(request('hang')), code('doc/memory-limit'));
  const next = await host.parse(request('working'));
  assert.notEqual(next.pid, offender); assert.equal(next.text, 'working');
});
test('RSS sampling tolerates startup gaps and resets consecutive misses before evicting an unmonitored worker', async t => {
  let deny = true, misses = 0, samples = 0;
  const host = new DocWorkerHost({ entryPath: workerFixture(t), monitorIntervalMs: 20, sampleRss: async () => {
    if (deny || ++samples % 3 !== 0) { misses++; throw new Error('missing'); }
    misses = 0;
    return 1024;
  } });
  t.after(() => host.close());
  const { pid } = await host.parse(request('delay-startup'));
  deny = false;
  await new Promise(resolve => setTimeout(resolve, 850));
  assert.equal((await host.parse(request('delay-transient'))).pid, pid);
  assert.ok(samples >= 3);
  deny = true;
  await assert.rejects(host.parse(request('hang')), code('doc/rss-unavailable'));
  assert.ok(misses >= 3);
  deny = false;
  await assert.rejects(host.parse(request('exit')), code('doc/worker-exited'));
  await assert.rejects(host.parse(request('malformed')), code('doc/protocol-error'));
  assert.equal((await host.parse(request('recovered'))).text, 'recovered');
});
test('worker concurrency stays at two across a larger queue and close rejects pending work', async t => {
  const host = new DocWorkerHost({ entryPath: workerFixture(t), sampleRss: async () => 1024 }); t.after(() => host.close());
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => host.parse(request(`delay-${i}`))));
  assert.equal(new Set(results.map(result => result.pid)).size, 2); assert.equal(host.workerCount, 2);
  const pending = Array.from({ length: 5 }, () => assert.rejects(host.parse(request('hang')), code('doc/host-closed')));
  await host.close(); await Promise.all(pending); assert.equal(host.workerCount, 0);
});
test('production worker parses UTF-8, validates PNG limits and rejects unsupported input', async t => {
  const host = new DocWorkerHost({ sampleRss: async () => 1024 }); t.after(() => host.close());
  assert.deepEqual(await host.parse(request('你好，CrewLink')), { text: '你好，CrewLink' });
  await assert.rejects(host.parse({ kind: 'text', data: Buffer.from([0xff]) }), code('doc/invalid-document'));
  await assert.rejects(host.parse({ kind: 'execute', data: Buffer.from('') }), code('doc/invalid-request'));
  const png = Buffer.alloc(33); Buffer.from([137,80,78,71,13,10,26,10]).copy(png); png.writeUInt32BE(13, 8); png.write('IHDR', 12); png.writeUInt32BE(4096, 16); png.writeUInt32BE(4096, 20);
  assert.deepEqual(await host.parse({ kind: 'png', data: png }), { width: 4096, height: 4096 });
  png.writeUInt32BE(4097, 16);
  await assert.rejects(host.parse({ kind: 'png', data: png }), code('doc/png-limit'));
  await assert.rejects(host.parse({ kind: 'zip-inventory', data: Buffer.from('not a zip') }), code('doc/invalid-zip'));
});
test('ZIP inventory validates entry sizes, total entry count and traversal before any extraction', async t => {
  const host = new DocWorkerHost({ sampleRss: async () => 1024 }); t.after(() => host.close());
  function zip(name, declaredSize = 3) {
    const filename = Buffer.from(name), data = Buffer.from('abc');
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt32LE(3, 18); local.writeUInt32LE(declaredSize, 22); local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt32LE(3, 20); central.writeUInt32LE(declaredSize, 24); central.writeUInt16LE(filename.length, 28);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + filename.length, 12); end.writeUInt32LE(local.length + filename.length + data.length, 16);
    return Buffer.concat([local, filename, data, central, filename, end]);
  }
  assert.deepEqual(await host.parse({ kind: 'zip-inventory', data: zip('report.txt') }), { entries: [{ name: 'report.txt', bytes: 3 }], totalBytes: 3 });
  await assert.rejects(host.parse({ kind: 'zip-inventory', data: zip('../escape') }), code('doc/invalid-document'));
  await assert.rejects(host.parse({ kind: 'zip-inventory', data: zip('large', 20 * 1024 * 1024 + 1) }), code('doc/zip-limit'));
  const empty = Buffer.alloc(22); empty.writeUInt32LE(0x06054b50); empty.writeUInt16LE(2001, 8); empty.writeUInt16LE(2001, 10);
  await assert.rejects(host.parse({ kind: 'zip-inventory', data: empty }), code('doc/zip-limit'));
});
test('preload is a minimal allowlist and window configuration preserves isolation', () => {
  const preload = readFileSync(new URL('../electron/preload.mjs', import.meta.url), 'utf8');
  assert.match(preload, /exposeInMainWorld\('crewlink'/); assert.doesNotMatch(preload, /secrets\.get|ipcRenderer\.on|\.sendSync/);
  const main = readFileSync(new URL('../electron/main.mjs', import.meta.url), 'utf8');
  for (const setting of ['contextIsolation: true', 'nodeIntegration: false', 'sandbox: true', 'webSecurity: true']) assert.ok(main.includes(setting));
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /script-src 'self';/); assert.doesNotMatch(html, /unsafe-eval|script-src[^;]*unsafe-inline/);
});

test('utility adapter is force-killed even when its worker ignores SIGTERM', async t => {
  const children = [];
  let launchedOptions;
  const utilityProcess = { fork(entry, args, options) {
    launchedOptions = options;
    const child = fork(entry, args, { ...options, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [], serialization: 'advanced' });
    const kill = child.kill.bind(child);
    children.push({ child, kill });
    child.postMessage = message => child.send(message);
    child.kill = () => kill('SIGTERM');
    return child;
  } };
  const host = new DocWorkerHost({ utilityProcess, entryPath: workerFixture(t), timeoutMs: 200, sampleRss: async () => 1024 });
  t.after(async () => { for (const { child, kill } of children) if (child.exitCode === null && child.signalCode === null) kill('SIGKILL'); await host.close(); });
  await host.parse(request('ready'));
  assert.deepEqual(launchedOptions.env, { NODE_OPTIONS: '--max-old-space-size=256' });
  const exited = once(children[0].child, 'exit');
  await assert.rejects(host.parse(request('hang')), code('doc/timeout'));
  let timer;
  const result = await Promise.race([exited.then(([, signal]) => signal), new Promise(resolve => { timer = setTimeout(() => resolve('still-running'), 400); })]);
  clearTimeout(timer);
  assert.equal(result, 'SIGKILL');
  assert.equal((await host.parse(request('replacement'))).text, 'replacement');
});
