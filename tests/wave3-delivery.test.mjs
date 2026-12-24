import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCrewLinkRuntime, sha256 } from '../packages/runtime/index.mjs';
import { deliveryApps, macAppIcon } from '../electron/delivery-apps.mjs';
import { deliveryHandlers, DELIVERY_SCHEMAS } from '../electron/delivery-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';

function isolated(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-external-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('native open verifies the original or opens an isolated snapshot while reveal requires the real path', async t => {
  const root = isolated(t), dataDir = join(root, 'data'), localDir = join(root, 'work');
  const actor = { kind: 'local-owner', callerId: 'owner' };
  const runtime = createCrewLinkRuntime({ dataDir });
  runtime.initialize(actor);
  const store = runtime.workspaceStore, paths = [];
  mkdirSync(localDir);
  store.createProject({ id: 'a', localDir }, actor);
  const data = Buffer.from('已审阅');
  const { relPath } = await runtime.fileGateway.createDeliverable({ projectId: 'a', relPath: '交付 报告.txt', data, sha256: sha256(data), actor, uploadId: 'upload' });
  store.appendMessage({ roomId: 'a', messageId: 'm', role: 'assistant', text: '`' + relPath + '`', visibilityScope: 'file_read_required',
    audience: ['local-owner:owner'], fileIds: ['a'] }, { kind: 'local-employee', callerId: 'runtime', employeeId: 'steward' });
  const service = deliveryHandlers({ runtime, actor, dataDir, visibleRoomMessages: id => store.visibleMessages(id, actor),
    openPath: path => { paths.push(path); return ''; }, revealFile: path => paths.push(path) });
  t.after(async () => { service.close(); await runtime.close(); });
  const call = (channel, input) => service.handlers[channel](validateSchema(input, DELIVERY_SCHEMAS[channel]));
  const target = { kind: 'project-file', roomId: 'a', messageId: 'm', relPath };
  const input = target;
  assert.deepEqual(await call('deliverables:openWith', input), {opened:true});
  const file = join(localDir, relPath), outside = join(root, 'outside.txt');
  for (const channel of ['deliverables:openWith', 'deliverables:reveal', 'deliverables:listOpenWithApps']) {
    assert.throws(() => call(channel, { ...input, filePath: outside }), { code: 'ipc/invalid-payload' });
    await assert.rejects(call(channel, { ...input, versionId: 'missing' }), { code: 'delivery/not-found' });
    assert.throws(()=>call(channel,{ ...input, deliverableId:'other' }), {code:'ipc/invalid-payload'});
  }
  assert.throws(() => call('deliverables:openWith', { ...input, appPath: '/bin/echo' }), { code: 'ipc/invalid-payload' });
  await assert.rejects(call('deliverables:openWith', { ...input, appPath: '/tmp/unlisted.app' }), { code: 'delivery/invalid-app' });
  assert.deepEqual(await call('deliverables:reveal', input), { revealed: true });
  writeFileSync(file, '新版');
  await call('deliverables:openWith',input);
  assert.notEqual(paths.at(-1),file);
  assert.deepEqual(readFileSync(paths.at(-1)),data);
  writeFileSync(paths.at(-1),'编辑独立副本');
  writeFileSync(outside, data); unlinkSync(file); symlinkSync(outside, file);
  await assert.rejects(call('deliverables:reveal',input),{code:'delivery/original-changed'});
  await call('deliverables:openWith',input);
  assert.deepEqual(readFileSync(paths.at(-1)),data);
  assert.deepEqual(paths.slice(0,2),[file,file]);
});

test('LaunchServices choices are deduplicated, include icons, and pass only validated applications as separate argv', async t => {
  const root = isolated(t), appPath = join(root, 'Demo (工作).app'), file = join(root, '报告 1.txt');
  mkdirSync(appPath);
  const calls = [];
  const native = deliveryApps({ platform: 'darwin', getFileIcon: async () => ({ toDataURL: () => 'data:image/png;base64,AAA' }),
    execute: async (command, args) => {
      calls.push([command, args]);
      return { stdout: JSON.stringify({ preferred: appPath, paths: [appPath, file, '/missing.app'] }) };
    } });
  const apps = await native.list(file);
  assert.deepEqual(apps, [{ appPath, name: 'Demo (工作)', isDefault: true, icon: 'data:image/png;base64,AAA' }]);
  await native.open(file, appPath, apps);
  assert.deepEqual(calls[1], ['/usr/bin/open', ['-a', appPath, file]]);
  rmSync(appPath, { recursive: true });
  await assert.rejects(native.open(file, appPath, apps), { code: 'delivery/invalid-app' });
  assert.equal(calls.length, 2);
  const fallback = deliveryApps({ platform: 'win32', openPath: () => '' });
  assert.deepEqual(await fallback.list(file), [{ name: '系统默认应用', isDefault: true }]);
  assert.deepEqual(await fallback.open(file), { opened: true });
});

test('macOS bundle icons are distinct cached 64px PNGs', { skip:process.platform !== 'darwin' }, async () => {
  const apps = ['/System/Applications/TextEdit.app','/Applications/Safari.app','/Applications/wpsoffice.app','/Applications/WPS Office.app'].filter(existsSync);
  assert.ok(apps.length >= 2);
  const icons = await Promise.all(apps.map(macAppIcon));
  assert.equal(new Set(icons).size, apps.length);
  for (const [index, icon] of icons.entries()) {
    assert.match(icon, /^data:image\/png;base64,iVBORw0KGgo/);
    const bytes = Buffer.from(icon.split(',')[1], 'base64');
    assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)], [64,64]);
    assert.ok(bytes.length > 1024);
    assert.equal(await macAppIcon(apps[index]),icon);
  }
});
