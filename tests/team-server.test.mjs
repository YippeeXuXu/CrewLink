import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamClient } from '../server/client.mjs';
import { startTeamServer } from '../server/main.mjs';

const admin = { name: '测试负责人', password: 'a-local-test-password', device: '测试电脑' };
const expiresAt = () => Date.now() + 600000;
const denied = { code: 'team/denied' };
const base = {
  title: '招聘填报', version: 1, access: 'base', reporter: '招聘专员', appId: 'jobs', code: 'P01',
  fields: [{ key: 'code', label: '岗位编号' }, { key: 'actual', label: '到岗数', required: true }],
};
const values = { code: 'P01', actual: '0' };
const tokenOf = link => new URL(link.url).hash.slice(1);

async function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'crewlink-team-'));
  process.env.CREWLINK_DATA_DIR = directory;
  let service;
  t.after(async () => {
    await service?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const restart = async () => {
    await service?.close();
    service = await startTeamServer({ directory, admin });
    return service.url;
  };
  const url = await restart();
  const owner = new TeamClient({ url }), peer = new TeamClient({ url }), guest = new TeamClient({ url });
  await owner.login(admin);
  const { invite } = await owner.invite({ expiresAt: expiresAt() });
  const login = { ...admin, name: '测试成员', device: '测试手机', invite };
  const member = await peer.login(login);
  return { owner, peer, guest, member, login, restart };
}

test('站点管理员与成员同名项目默认隔离，按项目授权，消息重试去重，设备移除立即生效', async t => {
  const { owner, peer, guest, member, login } = await setup(t);
  assert.equal((await owner.health()).protocol, 1);
  assert.throws(() => new TeamClient({ url: 'http://demo.invalid' }), { code: 'team/input' });
  await assert.rejects(guest.login({ ...login, name: '第三人' }), denied);
  const old = await owner.invite({ expiresAt: expiresAt() });
  await owner.call('revokeInvite', { id: old.id });
  await assert.rejects(guest.login({ ...login, name: '第三人', invite: old.invite }), denied);
  await assert.rejects(peer.call('admin'), denied);
  const a = await owner.createProject({ name: '招聘' }), b = await peer.createProject({ name: '招聘' });
  assert.deepEqual((await owner.state()).projects.map(x => x.id), [a.id]);
  assert.deepEqual((await peer.state()).projects.map(x => x.id), [b.id]);
  await assert.rejects(owner.messages({ projectId: b.id }), denied);
  const grant = rights => owner.grant({ projectId: a.id, userId: member.user.id, rights });
  await grant(['view']);
  const message = { projectId: a.id, text: '已核对', deliveryId: 'one' };
  await assert.rejects(peer.send(message), denied);
  await assert.rejects(peer.publish({ ...base, projectId: a.id, expiresAt: expiresAt() }), denied);
  const file = { projectId: a.id, name: '说明.txt', data: Buffer.from('测试').toString('base64') };
  const { id } = await owner.call('upload', file);
  await assert.rejects(peer.call('download', { projectId: a.id, id }), denied);
  await grant(['collaborate', 'download']);
  assert.equal((await peer.call('download', { projectId: a.id, id })).data, file.data);
  await assert.rejects(peer.call('download', { projectId: b.id, id }), denied);
  const sent = await peer.send(message);
  assert.deepEqual(await peer.send(message), sent);
  await assert.rejects(peer.send({ ...message, text: '变更' }), { code: 'team/conflict' });
  await owner.send(message);
  assert.equal((await peer.messages({ projectId: a.id, after: sent.seq })).messages.length, 1);
  assert.equal((await owner.messages({ projectId: a.id })).messages.length, 2);
  await grant([]);
  await assert.rejects(peer.messages({ projectId: a.id }), denied);
  assert.equal((await owner.call('admin')).devices.length, 2);
  await owner.call('removeDevice', { id: member.deviceId });
  await assert.rejects(peer.state(), { code: 'team/session' });
  await peer.login({ ...login, invite: '' });
  await owner.call('removeMember', { id: member.user.id });
  await assert.rejects(peer.login({ ...login, invite: '' }), denied);
  await assert.rejects(peer.inbox(), { code: 'team/session' });
});

test('离线主机跨项目收件，两个同编号回执独立，重启可重试，确认仅限发布者', async t => {
  const { owner, peer, guest, restart } = await setup(t);
  const projects = await Promise.all(['招聘','采购'].map(name => owner.createProject({ name })));
  const links = await Promise.all(projects.map(({ id }, i) => owner.publish({ ...base, projectId: id,
    appId: 'app' + i, expiresAt: expiresAt(), access: i ? 'event' : 'base',
    fields: i ? [...base.fields, { key: 'receipt', label: '收货单号' }] : base.fields })));
  const request = { token: tokenOf(links[0]), deliveryId: 'same', values };
  const other = { token: tokenOf(links[1]), deliveryId: 'same', values: { ...values, receipt: 'R1' } };
  await assert.rejects(guest.call('submit', { ...request, values: { ...values, reporter: '其他人' } }), { code: 'team/input' });
  await assert.rejects(guest.call('submit', { ...request, values: { ...values, code: '其他编号' } }), denied);
  await assert.rejects(guest.call('submit', { ...request, values: { ...values, actual: '-1' } }), { code: 'team/input' });
  const receipt = await guest.call('submit', request);
  assert.equal(receipt.status, 'received');
  assert.deepEqual(await guest.call('submit', request), receipt);
  await assert.rejects(guest.call('submit', { ...request, values: { ...values, actual: '1' } }), { code: 'team/conflict' });
  await guest.call('submit', other);
  const url = await restart();
  const desktop = new TeamClient({ url, token: owner.token });
  const { items } = await desktop.inbox();
  assert.deepEqual(items.map(x => x.projectId), projects.map(p => p.id));
  assert.equal(items[1].input.kind, 'event');
  assert.notEqual(items[0].grant.sourceId, items[1].grant.sourceId);
  assert.deepEqual((await desktop.inbox({ after: items[0].seq })).items, [items[1]]);
  const second = new TeamClient({ url, token: peer.token }), visitor = new TeamClient({ url });
  assert.equal((await second.inbox()).items.length, 0);
  await assert.rejects(second.ack({ seq: items[0].seq }), denied);
  await desktop.revoke({ id: links[1].id });
  await assert.rejects(visitor.call('open', other), denied);
  await assert.rejects(visitor.call('submit', other), denied);
  assert.equal((await desktop.state()).pending, 2);
  for (const { seq } of items) assert.deepEqual(await desktop.ack({ seq }), await desktop.ack({ seq }));
  assert.equal((await visitor.call('receipt', request)).status, 'processed');
  assert.equal((await desktop.inbox()).items.length, 0);
});

test('看板只读，成员专属文档批注不外泄，撤权后成员旧链接失效', async t => {
  const { owner, peer, guest, member } = await setup(t);
  const { id: projectId } = await owner.createProject({ name: '共享' });
  const options = { ...base, projectId, expiresAt: expiresAt() };
  const board = await owner.publish({ ...options, access: 'view', headers: ['数量'], rows: [[0], [null]] });
  const body = { token: tokenOf(board) };
  const snapshot = await guest.call('open', body);
  assert.deepEqual(snapshot.rows, [[0], [null]]);
  assert.equal(snapshot.fields, undefined);
  await assert.rejects(guest.call('submit', body), denied);
  await owner.call('refresh', { id: board.id, headers: ['数量'], rows: [[5]] });
  assert.deepEqual((await guest.call('open', body)).rows, [[5]]);
  const doc = await owner.publish({ ...options, access: 'comment', userId: member.user.id, description: '本期费用已核对' });
  const token = tokenOf(doc);
  await assert.rejects(guest.call('open', { token }), { code: 'team/session' });
  await assert.rejects(owner.call('open', { token }), denied);
  await peer.call('submit', { token, deliveryId: 'memo', values: { anchor: '费用', text: '附上原表' } });
  await assert.rejects(peer.call('comments', { id: doc.id }), denied);
  assert.equal((await owner.call('comments', { id: doc.id })).comments[0].text, '附上原表');
  assert.equal((await owner.inbox()).items.length, 0);
  await owner.grant({ projectId, userId: member.user.id, rights: [] });
  await assert.rejects(peer.call('open', { token }), denied);
});

test('large site files are invisible until complete and each part rechecks project download rights',async t=>{
  const {owner,peer,member}=await setup(t);
  const {id:projectId}=await owner.createProject({name:'分片附件'});
  const grant=rights=>owner.grant({projectId,userId:member.user.id,rights});
  const first=Buffer.alloc(4194304,42),last=Buffer.from('末尾');
  const file={projectId,name:'完整材料.bin',size:first.length+last.length,upload:'upload-1'};
  await owner.call('upload',{...file,part:0,final:false,data:first.toString('base64')});
  assert.equal((await owner.call('files',{projectId})).files.length,0);
  await assert.rejects(owner.call('upload',{...file,upload:'gap',part:1,final:true,data:last.toString('base64')}),{code:'team/conflict'});
  const {id}=await owner.call('upload',{...file,part:1,final:true,data:last.toString('base64')});
  await grant(['download']);
  assert.equal((await peer.call('files',{projectId})).files[0].size,file.size);
  await assert.rejects(peer.call('download',{projectId,id}),{code:'team/version'});
  const head=await peer.call('download',{projectId,id,part:0});
  assert.equal(head.more,true);
  assert.ok(Buffer.from(head.data,'base64').equals(first));
  await grant(['view']);
  await assert.rejects(peer.call('download',{projectId,id,part:1}),denied);
  await grant(['download']);
  const tail=await peer.call('download',{projectId,id,part:1});
  assert.equal(tail.more,false);
  assert.ok(Buffer.from(tail.data,'base64').equals(last));
});
