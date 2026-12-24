import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { ApprovalGateway } from '../packages/runtime/approval-gateway.mjs';
import { sessionDirectory } from '../packages/runtime/local-path.mjs';

const actor = {kind:'local-owner', callerId:'owner'};
const ctx = {actor, roomId:'private:owner:worker', employeeId:'worker', ownerTask:'查阅目录'};
const directoryFor = path => sessionDirectory({directories:[path], risk:'low'}, ctx, {external:false},
  {sandbox:'workspace_write', approval:'on_request', reviewer:'user'});

function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(), 'u185-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const root = join(base, 'allowed'), outside = join(base, 'allowed-other');
  mkdirSync(root);
  mkdirSync(outside);
  return {root, outside};
}

async function grantDirectory(t, root) {
  const gateway = new ApprovalGateway();
  t.after(() => gateway.close());
  const directory = directoryFor(root);
  assert.equal(directory?.path, root);
  const input = {projectId:ctx.roomId, employeeId:ctx.employeeId, operation:'local_read', resource:'资料', onceOnly:true};
  const request = gateway.requestApproval(input, actor, {directory});
  await gateway.decideApproval(request.id, actor, 'approve_directory');
  gateway.consume(input, actor);
  return path => gateway.allowsDirectory({binding:directory.binding, path});
}

test('U-185 · 会话授权拒绝指向目录外的文件、目录链接及尚未创建的越界目标', async t => {
  const {root, outside} = fixture(t);
  const allows = await grantDirectory(t, root);
  const file = join(outside, 'brief.md');
  writeFileSync(file, '外部资料');
  writeFileSync(join(root, 'brief.md'), '内部资料');
  assert.equal(allows(root), true);
  assert.equal(allows(join(root, 'brief.md')), true);
  assert.equal(allows(join(root, 'new', 'nested', 'draft.md')), true);
  assert.equal(allows(file), false);
  const link = join(root, 'redirect');
  symlinkSync(outside, link, 'junction');
  assert.equal(allows(join(link, 'brief.md')), false);
  assert.equal(allows(join(link, 'new', 'draft.md')), false);
  if (process.platform !== 'win32') {
    const alias = join(root, 'alias.md');
    symlinkSync(file, alias);
    assert.equal(allows(alias), false);
    rmSync(file);
    assert.equal(allows(alias), false);
  }
});

test('U-185 · 根目录被替换或祖先改为链接时，原会话授权失效', async t => {
  const {root} = fixture(t);
  const child = join(root, 'child');
  mkdirSync(child);
  const allows = await grantDirectory(t, child);
  renameSync(root, root + '-moved');
  symlinkSync(root + '-moved', root, 'junction');
  assert.equal(allows(child), false);
  rmSync(root);
  mkdirSync(root);
  mkdirSync(child);
  assert.equal(allows(child), false);
});

test('U-185 · 宽根和符号链接祖先只能单次确认，普通目录可按规范路径授权', t => {
  const {root, outside} = fixture(t);
  for (const broad of ['/', parse(root).root, homedir(), dirname(homedir()), '/Volumes', 'C:\\']) {
    assert.equal(directoryFor(broad), undefined, broad);
  }
  mkdirSync(join(outside, 'child'));
  symlinkSync(outside, join(root, 'alias'), 'junction');
  assert.equal(directoryFor(join(root, 'alias', 'child')), undefined);
  assert.equal(directoryFor(join(outside, 'child'))?.path, join(outside, 'child'));
  if (process.platform === 'darwin') {
    assert.equal(directoryFor(root.replace(/^\/private\/(tmp|var)\//, '/$1/'))?.path, root);
  }
});
