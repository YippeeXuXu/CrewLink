import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, project, writer, designer, plain } from './helpers/chat-pane.mjs';

const partner = {principalId:'human:guest',name:'访客',role:'member',online:true,assignable:false};
const helper = {principalId:'peer:guest:writer',name:'小安',partnerName:'访客',role:'member',assignable:false};
async function host(t, members = [...project.members,partner,helper]) {
  const h = harness(t);
  h.switchRoom({projectId:project.id},undefined,{...project,members});
  await h.settle();
  const type = value => h.one('textarea').props.onChange({target:{value}});
  const sent = () => h.calls.filter(c => c.method === 'chat:send').map(c => c.payload);
  const select = () => h.one('select', n => n.props.label === '提及成员').props;
  const menu = () => h.one('mention-menu').props;
  const send = async () => { await h.button('发送').props.onClick(); await h.settle(); return sent().at(-1); };
  return {h,type,select,menu,send,sent};
}
function checkPublic(payload, principalId) {
  assert.deepEqual(payload.externalMentionIds,[principalId]);
  for (const key of ['employeeId','employeeIds','remoteEmployeeIds','waitForAll']) assert.ok(!(key in payload),key);
}

test('U-210 · 发起方两个 @ 入口展示归属，外部真人及同 ID 随行员工不派单，不等待忙碌的协调员', async t => {
  const {h,type,menu,select,send} = await host(t);
  h.emit({type:'run_status',roomId:project.id,employeeId:writer.id,runId:'busy',status:'running'});
  h.props.data.providerAccounts=[];
  const options = plain(select().options);
  assert.match(options.find(o=>o.value===partner.principalId).label,/@访客.*外部伙伴/);
  assert.match(options.find(o=>o.value===helper.principalId).label,/@小安.*外部员工.*访客/);
  assert.match(options.find(o=>o.value===writer.id).label,/本方员工/);
  select().onChange(partner.principalId);
  assert.equal(h.one('textarea').props.value,'@访客 ');
  type('@访客 请查收');
  checkPublic(await send(),partner.principalId);
  type('＠');
  assert.equal(menu().items.find(i=>i.label==='所有人').description,'提及 4 位成员 · 安排 2 位本方员工');
  assert.equal(menu().items.find(i=>i.id===partner.principalId).description,'外部伙伴');
  const pick = menu().items.find(i=>i.id===helper.principalId);
  assert.match(pick.description,/外部员工.*访客/);
  menu().onChoose(pick);
  assert.equal(h.one('textarea').props.value,'@小安 ');
  checkPublic(await send(),helper.principalId);
});

test('U-210 · 混合点名只投本方员工，保留外部提及正文和普通群默认派单', async t => {
  const {type,select,send} = await host(t);
  type('@访客 请核对');
  select().onChange(designer.id);
  const mixed = await send();
  assert.equal(mixed.employeeId,designer.id);
  assert.equal(mixed.text,'@访客 请核对 @设计员工 ');
  assert.equal(mixed.remoteEmployeeIds,undefined);
  type('@小安 @写作员工 @设计员工 一起核对');
  assert.deepEqual((await send()).employeeIds,[writer.id,designer.id]);
  type('普通交办');
  assert.equal((await send()).employeeId,writer.id);
});

test('U-210 · 同名、保留名称与没有本机员工的群都不能误派默认员工', async t => {
  const namesake = {...partner,name:writer.name};
  const reserved = {...helper,name:'所有人'};
  const {h,type,menu,send,sent} = await host(t,[...project.members,namesake,reserved]);
  type('@写作员工 请看');
  await send();
  assert.equal(sent().length,0);
  for (const member of [namesake,reserved]) {
    type('@');
    menu().onChoose(menu().items.find(i=>i.id===member.principalId));
    checkPublic(await send(),member.principalId);
  }
  h.switchRoom({projectId:project.id},undefined,{...project,members:[project.members[0],partner]});
  assert.equal(h.one('textarea').props.disabled,false);
  type('@访客 你好');
  checkPublic(await send(),partner.principalId);
});

test('U-210 · 编辑途中外部伙伴退出，草稿和重启恢复都不能改派协调员', async t => {
  const {h,type,send,sent} = await host(t);
  type('@访客 请查收');
  await h.settle();
  h.switchRoom({projectId:project.id},undefined,project);
  await send();
  assert.deepEqual(sent(),[]);
  const restored = h.reopen({selection:{projectId:project.id},employee:null,project});
  await restored.settle();
  assert.equal(restored.one('textarea').props.value,'@访客 请查收');
  await restored.button('发送').props.onClick();
  assert.equal(restored.calls.some(c=>c.method==='chat:send'),false);
});

test('U-213 · 加入方工具栏与键入 @ 显示同一名单，发言档可提及对方员工但不能派单', async t => {
  const h = harness(t);
  const link = {id:'joined', roomId:project.id, accessLevel:'participate', connectionStatus:'connected', broughtEmployeeIdsJson:[]};
  const teacher = {principalId:'peer:host:writer', name:'主讲老师', role:'executor', assignable:false};
  const room = {...project, joinedLinkId:link.id, members:[project.members[0],
    {principalId:'human:host',name:'发起人',role:'owner'}, teacher]};
  h.props.data.joinedLinks = [link];
  h.switchRoom({projectId:project.id},undefined,room);
  await h.settle();
  const select = () => h.one('select', n => n.props.label === '提及成员').props;
  const type = value => h.one('textarea').props.onChange({target:{value}});
  const send = async () => {
    await h.button('发送').props.onClick();
    await h.settle();
    return h.calls.filter(c=>c.method==='chat:send').at(-1).payload;
  };
  assert.match(select().options.find(o => o.value === teacher.principalId).label, /@主讲老师 · 对方员工$/);
  select().onChange(teacher.principalId);
  const post = await send();
  assert.equal(post.text,'@主讲老师 ');
  assert.equal(post.remoteEmployeeIds,undefined);
  assert.equal(post.employeeId,undefined);
  h.props.data.joinedLinks = [{...link,broughtEmployeeIdsJson:[writer.id]}];
  h.switchRoom({projectId:project.id},undefined,{...room,members:[...room.members,project.members[1]]});
  type('＠');
  const menu = h.one('mention-menu').props.items;
  assert.deepEqual(plain(select().options.filter(o => o.value).map(o => o.value)),plain(menu.map(o => o.id)));
  assert.match(select().options.find(o => o.value === writer.id).label, /@写作员工 · 本方员工/);
  type('');
  select().onChange(writer.id);
  assert.equal((await send()).employeeId,writer.id);
});

test('U-213 · 发起方只带一名员工时也能从两个入口提及所有人，派单限本方员工', async t => {
  const {type,menu,select,send} = await host(t,[...project.members.slice(0,2),partner,helper]);
  type('@');
  const all = menu().items.find(o => o.label === '所有人');
  assert.equal(all.description,'提及 3 位成员 · 安排 1 位本方员工');
  type('');
  select().onChange(select().options.find(o => o.label === '@所有人').value);
  const post = await send();
  assert.equal(post.text,'@所有人 ');
  assert.equal(post.employeeId,writer.id);
  assert.equal(post.remoteEmployeeIds,undefined);
});
