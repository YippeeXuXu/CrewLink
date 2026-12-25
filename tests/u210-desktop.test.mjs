import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { joinedMembers } from '../apps/desktop/joined-members.js';
import { defaultProjectRecipient } from '../apps/desktop/presentation.js';
import { extractMentionedEmployeeIds } from '../packages/shared/mentions.js';

const owner = 'local-owner:owner';
const host = [{ principalId:'human:host', name:'朝阳', role:'owner' },
  ...Array.from({length:6}, (_,i) => ({ principalId:'peer:host:' + i, name:'学员' + i, role:'executor', jobTitle:'助教', assignable:i !== 5 }))];
const staff = [{id:'steward', name:'默认管家', status:'active'}, {id:'tutor', name:'学员0', status:'active'},
  {id:'former', name:'前员工', status:'disabled'}];
const project = { id:'guest', name:'学习小组', status:'active', ownerPrincipalId:owner, joinedLinkId:'join',
  members:[{ principalId:owner, role:'member' }, ...host, { principalId:'local:tutor', role:'executor' }] };
const link = { id:'join', accessLevel:'coordinate', broughtEmployeeIdsJson:['tutor'], shareHistory:false, members:host, label:project.name };
const source = await build({ stdin:{contents:`
  import {renderToStaticMarkup} from 'react-dom/server';
  import Workbench, {ProjectInvitation} from './apps/desktop/Workbench.jsx';
  import InvitePreview from './apps/desktop/InvitePreview.jsx';
  import Connections from './apps/desktop/Connections.jsx';
  export const workbench = props => renderToStaticMarkup(<Workbench {...props}/>);
  export const preview = props => renderToStaticMarkup(<InvitePreview {...props}/>);
  export const invitation = props => renderToStaticMarkup(<ProjectInvitation {...props}/>);
  export const connections = data => renderToStaticMarkup(<Connections data={data}/>);
`, loader:'jsx', resolveDir:fileURLToPath(new URL('..',import.meta.url))}, jsx:'automatic', bundle:true, write:false,
  platform:'node', format:'cjs', packages:'external' });
const mod = { exports:{} };
runInNewContext(source.outputFiles[0].text,{ module:mod, exports:mod.exports, require:createRequire(import.meta.url), console });
const ui = mod.exports;

test('U-210 · preview and member management show the complete remote roster, filter inactive staff and hide host controls', () => {
  const preview = ui.preview({invite:link, employees:staff, selected:[]});
  assert.match(preview, /加入项目群.*历史消息 · 不共享.*朝阳.*学员5.*已选 0 位.*默认管家.*确认加入/s);
  assert.doesNotMatch(preview, /前员工|checked=""/);
  assert.match(ui.preview({invite:{...link,shareHistory:true}, employees:staff, selected:['tutor']}), /历史消息 · 全部.*已选 1 位.*checked=""/s);
  const group = ui.workbench({project, employees:staff, userProfile:{displayName:'我'}});
  assert.match(group, /成员 <span class="muted">9<.*朝阳.*发起人.*学员5.*外部伙伴.*移出学员0.*退出群聊/s);
  assert.doesNotMatch(group, /项目设置|打开本机目录|邀请外部同事|对方员工·可安排|协作权限|默认管家|移出学员[1-5]/);
  assert.equal((group.match(/class="member-row project-member-row"/g) ?? []).length, 9);
  assert.match(ui.invitation({project}), /role="combobox"[^>]*aria-label="共享历史消息"[^>]*><span>不共享<\/span>/);
  assert.doesNotMatch(ui.invitation({project}), /<select\b|role="switch"/);
});

test('U-210 · outgoing summary and join preview agree on the explicit scope, even with a stale boolean', () => {
  for (const [historyScope, label] of [['none','不共享'], ['recent_30','最近 30 条'], ['all','全部']]) {
    const invite = {...link, kind:'project_group', status:'active', historyScope, shareHistory:historyScope === 'none'};
    const summary = ui.connections({employees:staff, projects:[], joinedLinks:[], outgoingLinks:[invite]});
    const preview = ui.preview({invite, employees:staff, selected:[]});
    for (const html of [summary, preview]) assert.ok(html.includes('历史消息 · ' + label));
  }
});

test('U-210 · host workbench lists live partners, their employees and grants without local employee actions', () => {
  const members = [{principalId:owner, role:'owner'}, {principalId:'local:tutor', role:'executor'},
    {principalId:'human:one', name:'小熊', online:true}, {principalId:'human:two', name:'小米', online:false},
    {principalId:'peer:two:tutor', name:'编辑甲', partnerName:'小米'},
    {principalId:'peer:one:tutor', name:'编辑乙'}];
  const grants = {'human:one':{accessLevel:'coordinate'}, 'human:two':{accessLevel:'read_only'}};
  const group = ui.workbench({initialTab:'成员与联结', project:{...project, joinedLinkId:null, members, grants},
    employees:staff, outgoingLinks:[{projectId:project.id, status:'active', joinedPeersJson:[
      {principalId:'human:removed',label:'已退出'}, {principalId:'human:one',label:'旧昵称'}]}]});
  assert.match(group, /本方成员 <span class="muted">2<.*外部成员 <span class="muted">4</s);
  assert.match(group, /小熊<.*小米</s);
  assert.match(group, /编辑甲<small>来自 小米<.*编辑乙<small>来自 小熊</s);
  assert.doesNotMatch(group, /已退出|旧昵称|查看编辑[甲乙]的资料|编辑[甲乙]的(项目角色|协作权限)|移出编辑/);
  assert.doesNotMatch(group,/的协作权限|在线 ·|离线 ·|协同成员|只读观察者/);
  const settings = ui.workbench({initialTab:'群设置',project:{...project,joinedLinkId:null,members,grants}, employees:staff});
  assert.equal((settings.match(/的协作权限"/g) ?? []).length, 2);
  assert.match(settings,/禁止外部下载.*小熊.*协同成员.*小米.*只读观察者/s);
  assert.doesNotMatch(settings,/编辑[甲乙]的协作权限/);
  const localPreview = ui.workbench({initialTab:'成员与联结', employees:staff,
    project:{...project, joinedLinkId:null, members:[members[0], {principalId:'human:one'}, {principalId:'peer:one:tutor'}], grants},
    outgoingLinks:[{projectId:project.id, status:'active', joinedPeersJson:[
      {principalId:'human:one', label:'本机伙伴', joinedLinkId:'preview', employees:[{principalId:'peer:one:tutor', name:'编辑丙'}]}]}]});
  assert.match(localPreview, /本机伙伴<.*编辑丙<small>来自 本机伙伴</s);
  assert.doesNotMatch(localPreview, /在线 ·|编辑丙的协作权限/);
});

test('U-210 · mention choices preserve full identities, disambiguate names and restrict callable targets to the live grant', () => {
  for (const [accessLevel, n] of [['coordinate',6],['participate',6],['chat_only',6],['read_only',0]]) {
    const list = joinedMembers(project, {...link, accessLevel}, staff, {displayName:'我'});
    assert.equal(list.length,9);
    assert.equal(list.filter(p => p.callable).length,n);
    assert.deepEqual(extractMentionedEmployeeIds('@学员0 复习', list),[]);
    for (const person of list) assert.deepEqual(extractMentionedEmployeeIds('@'+person.name+' 复习', list), [person.id]);
    assert.ok(!list.some(person => person.id === 'steward'));
    assert.equal(defaultProjectRecipient(project,staff), undefined);
  }
  const removed = joinedMembers(project,{...link,broughtEmployeeIdsJson:[]},staff);
  assert.equal(removed.length, 8);
  assert.ok(!removed.some(p => p.id === 'tutor'));
});
