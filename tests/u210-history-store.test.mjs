import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WorkspaceStore } from '../packages/runtime/workspace-store.mjs';

const actor = {kind:'local-owner',callerId:'host'};
function fixture(t) {
  const dir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'history-store-'));
  const file = join(dir,'workspace.sqlite');
  let store;
  t.after(() => { store?.close(); rmSync(dir,{recursive:true,force:true}); });
  const open = () => {
    store = new WorkspaceStore(file);
    store.initialize(actor);
    store.configureNodeIdentity({nodeId:'a'.repeat(64)},actor);
    return store;
  };
  const reopen = change => {
    store.close();
    store = null;
    if (change) {
      const db = new DatabaseSync(file);
      try { change(db); } finally { db.close(); }
    }
    return open();
  };
  const project = open().createProject({name:'历史测试',includeSteward:true},actor);
  const invite = patch => store.createInvite({kind:'project_group',projectId:project.id,...patch},actor);
  const post = (text,extra) => store.appendMessage({roomId:project.id,visibilityScope:'room_public',text,
    audience:store.getProject(project.id).members.map(m => m.principalId),...extra},actor);
  return {store,project,invite,post,reopen};
}

test('U-210 · 本机联结按入群时点取最后 30 条可见历史，改档只替换历史并保留新消息',async t => {
  const {store,project,invite,post,reopen} = fixture(t);
  const notes = Array.from({length:75},(_,i) => '讲义 ' + i);
  for (const note of notes) {
    post(note,{thinking:'保密推理',process:[{text:'保密工具'}]});
    post('保密私聊',{visibilityScope:'owner_only'});
    post('保密小圈子',{audience:[project.ownerPrincipalId]});
    post('<think>保密</think><tool_call>保密</tool_call>',{role:'assistant'});
  }
  post('',{attachments:[{id:'doc',name:'讲义.pdf'}]});
  const {id,inviteCode} = invite({historyScope:'recent_30'});
  const preview = () => store.previewInvite(inviteCode,actor);
  assert.equal(preview().historyScope,'recent_30');
  const joined = await store.joinByCode({inviteCode},actor);
  assert.equal(joined.historyScope,'recent_30');
  const messages = () => store.listMessages(joined.roomId);
  const history = () => messages().filter(m => m.messageId.startsWith('partner:history:')).map(m => m.text);
  assert.deepEqual(history(),notes.slice(-30));
  assert.doesNotMatch(JSON.stringify(messages()),/保密|讲义\.pdf/);
  post('新增消息');
  await store.updateProject(project.id,{allowExternalDownload:true},actor);
  assert.deepEqual(history(),[...notes.slice(-29),'附件 · 讲义.pdf']);
  await store.updateProject(project.id,{allowExternalDownload:false},actor);
  assert.deepEqual(history(),notes.slice(-30));
  const change = patch => store.updateInviteGrant({linkId:id,...patch},actor);
  for (const [patch,expected,scope] of [
    [{historyScope:'all'},notes,'all'],
    [{historyScope:'recent_30'},notes.slice(-30),'recent_30'],
    [{accessLevel:'participate'},notes.slice(-30),'recent_30'],
    [{historyScope:'none',shareHistory:true},[],'none'],
    [{shareHistory:true},notes,'all'],
    [{shareHistory:false},[],'none'],
    [{historyScope:'recent_30'},notes.slice(-30),'recent_30'],
  ]) {
    await change(patch);
    assert.deepEqual(history(),expected);
    assert.equal(preview().historyScope,scope);
    assert.equal(messages().filter(m => m.text === '新增消息').length,1);
    assert.equal(messages().filter(m => m.systemEvent).length,1);
  }
  const restored = reopen();
  assert.equal(restored.listJoinedLinks(actor)[0].historyScope,'recent_30');
  assert.equal(restored.previewInvite(inviteCode,actor).historyScope,'recent_30');
});

test('U-210 · 旧布尔 SQLite 联结与旧码迁移，未指定时不共享，拒绝非法历史范围',async t => {
  const {store,invite,post,reopen} = fixture(t);
  post('旧历史');
  for (const patch of [{},{shareHistory:true}]) {
    const {inviteCode} = invite(patch);
    await store.joinByCode({inviteCode},actor);
  }
  const old = reopen(db => {
    db.exec('ALTER TABLE outgoing_links DROP COLUMN historyScope; ALTER TABLE joined_links DROP COLUMN historyScope');
    for (const {id,inviteCode} of db.prepare('SELECT id, inviteCode FROM outgoing_links').all()) {
      const payload = JSON.parse(Buffer.from(inviteCode.slice('crewlink://v1/'.length),'base64url'));
      delete payload.historyScope;
      const code = 'crewlink://v1/' + Buffer.from(JSON.stringify(payload)).toString('base64url');
      db.prepare('UPDATE outgoing_links SET inviteCode=? WHERE id=?').run(code,id);
    }
  });
  const links = old.listOutgoingLinks(actor);
  assert.deepEqual(links.map(l => l.historyScope),['none','all']);
  assert.deepEqual(old.listJoinedLinks(actor).map(l => l.historyScope),['none','all']);
  assert.deepEqual(links.map(l => old.previewInvite(l.inviteCode,actor).historyScope),['none','all']);
  const payload = old.invitePayload(links[1].inviteCode,actor);
  const forged = 'crewlink://v1/' + Buffer.from(JSON.stringify({...payload,historyScope:'recent_999'})).toString('base64url');
  assert.throws(() => old.invitePayload(forged,actor),{code:'link/invalid-code'});
  assert.equal((await old.updateInviteGrant({linkId:links[1].id,historyScope:'recent_30'},actor)).historyScope,'recent_30');
});
