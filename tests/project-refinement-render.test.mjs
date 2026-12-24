import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const project = { id: 'p', name: '设计项目', status: 'active', localDir: '/private/tmp/crewlink-test', members: [], grants: {} };
async function fixture() {
  const result = await build({ stdin: { contents: `
    import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server';
    import Workbench, { ProjectSettings, ProjectInvitation, updateCoordinator } from './apps/desktop/Workbench.jsx';
    export { Modal } from './apps/desktop/ui.jsx';
    import Connections from './apps/desktop/Connections.jsx';
    import { preview } from './apps/desktop/api.js';
    export { Workbench, ProjectSettings, ProjectInvitation, Connections, preview, updateCoordinator };
    export const render = (Component, props) => renderToStaticMarkup(<Component {...props} />);
  `, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx' }, jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
  const module = { exports: {} }, calls = [], copied = [], require = createRequire(import.meta.url);
  let hooks;
  const react = require('react');
  const invoke = async (channel, payload) => { calls.push([channel, payload]); if (channel === 'link:previewInvite') return { kind:'project_group', label:'Design', hostLabel:'Partner', accessLevel:'read_only', members:[] }; if (channel === 'clipboard:writeText') { copied.push(payload.text); return { written:true }; } if (channel === 'dialog:pickDirectory') return { path: '/private/tmp/picked' }; if (channel === 'project:importFiles') return { cancelled: false, files: [{ relPath: 'notes.md' }] }; if (channel === 'project:listFiles') return [{ type:'file', path:'deliverables/图.md', size:4 }, { type: 'file', path: 'notes.md', size: 4, imported:true }]; return {}; };
  runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: id => id === 'react' ? { ...react, useState: initial => hooks ? hooks.useState(initial) : react.useState(initial), useEffect: (...args) => hooks ? undefined : react.useEffect(...args), useLayoutEffect: (...args) => hooks ? undefined : react.useLayoutEffect(...args), useRef: initial => hooks ? hooks.useState({ current: initial })[0] : react.useRef(initial) } : require(id), window: { crewlink: { invoke } }, navigator: { clipboard: { writeText: async text => copied.push(text) } }, console, atob, btoa, TextDecoder, TextEncoder });
  const mount = (Component, props) => {
    const states = []; let index;
    const componentHooks = { useState: initial => { const slot = index++; if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial; return [states[slot], value => { states[slot] = typeof value === 'function' ? value(states[slot]) : value; }]; } };
    return () => { index = 0; hooks = componentHooks; try { return Component(props); } finally { hooks = null; } };
  };
  return { ...module.exports, mount, calls, copied };
}
function descendants(tree) { if (!tree || typeof tree !== 'object') return []; return [tree, ...[tree.props?.children].flat(Infinity).flatMap(descendants)]; }
function find(tree, predicate) { return descendants(tree).find(predicate); }
const button = (tree, label) => find(tree, node => node.type === 'button' && node.props.children === label);

test('嵌套弹窗只关闭最上层，子层忙碌时 Escape 不绕过关闭检查', async () => {
  const f = await fixture(), closed = [];
  let busy = true;
  const child = f.mount(f.Modal, { title: '编辑任务', onClose: () => { if (!busy) closed.push('编辑任务'); } })();
  const parent = f.mount(f.Modal, { title: '设置', children: child, onClose: () => closed.push('设置') })();
  function cancel() {
    const event = new Event('cancel', { cancelable: true });
    child.props.onCancel(event);
    if (!event.cancelBubble) parent.props.onCancel(event);
    assert.equal(event.defaultPrevented, true);
  }
  cancel();
  assert.deepEqual(closed, []);
  busy = false;
  cancel();
  assert.deepEqual(closed, ['编辑任务']);
});

test('U-187 · 项目设置显示已生效员工或未生效原因，员工档位不能突破项目上限',async()=>{
  const f=await fixture();
  const employees=[{id:'checker',name:'核对专员',status:'active',reviewer:'auto_review'}];
  const show=(patch,reviewerModelId='reviewer')=>f.render(f.ProjectSettings,{employees,reviewerModelId,
    project:{...project,members:[{principalId:'local:checker'}],...patch}});
  assert.match(show({}),/已生效 · 核对专员/);
  assert.match(show({allowAutoReview:false}),/未生效 · 本项目已禁用/);
  assert.match(show({sandboxLimit:'read_only'}),/未生效 · 项目仅允许只读/);
  assert.match(show({},null),/模型代审未生效 · 未配置可用模型/);
  assert.match(show({members:[]}),/暂无员工启用/);
  assert.match(show({joinedLinkId:'partner'}),/未生效 · 包含外部伙伴/);
});

test('Project file panel offers native import and folder opening, and refreshes only project history after importing', async () => {
  const mutations = [];
  const f = await fixture(), props = { project, employees: [], mutate: async (...args) => { mutations.push(args); } };
  const html = f.render(f.Workbench, props);
  assert.match(html, /已交付文件历史/); assert.match(html, /在访达中打开/); assert.match(html, /导入资料/); assert.match(html, /打开本机目录/);
  assert.doesNotMatch(html, /新建交付文档|创建文档|<select/);
  const draw = f.mount(f.Workbench, props);
  const folder = tree => find(tree, node => node.props?.['aria-label'] === '打开本机目录');
  assert.match(html, /本机文件夹 · crewlink-test/);
  assert.equal(folder(draw()).props.title, project.localDir);
  await folder(draw()).props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(mutations)), [['project:openDir', { projectId: project.id }]]);
  const archived = f.mount(f.Workbench, { ...props, project: { ...project, status: 'archived' } });
  assert.equal(folder(archived()).props.disabled, true);
  await button(draw(), '导入资料').props.onClick();
  assert.deepEqual(f.calls.map(([channel]) => channel), ['project:importFiles', 'project:listFiles']);
  assert.equal(f.calls[0][1].projectId, project.id);
  assert.equal(f.calls[1][1].historyOnly, true);
  assert.ok(find(draw(), node => node.props?.title === 'notes.md'));
  assert.ok(find(draw(), node => node.props?.title === 'deliverables/图.md'));
  assert.equal(find(draw(), node => node.props?.className === 'file-chevron'), undefined);
});

test('U-176 · 项目规则两栏没有空位，长目标与背景保留换行和末行，保存操作在滚动区外', async () => {
  const f = await fixture();
  const text = '第一行\n第二行\n第三行\n第四行\n最后一行';
  const props = {project:{ ...project, goal:text, description:text + '背景' }};
  const tree = f.mount(f.ProjectSettings, props)();
  const fields = find(tree, node => node.props?.className === 'form-grid').props.children;
  assert.deepEqual(Array.from(fields, field => field.props.label), ['收口模式','本方员工权限上限']);
  const html = f.render(f.ProjectSettings, props);
  assert.match(html, /<div class="modal-body"><fieldset[^>]*class="modal-fieldset">/);
  assert.match(html, /<\/fieldset><\/div><div class="form-footer modal-foot/);
  const inputs = [...html.matchAll(/<textarea[^>]*rows="(\d+)"[^>]*>([^<]*)<\/textarea>/g)];
  assert.deepEqual(inputs.map(match=>match[2]), [text, text + '背景']);
  assert.ok(inputs.every(match=>Number(match[1]) >= 4));
});

test('Project settings choose a local directory and require a second action before dissolving', async () => {
  const f = await fixture(), mutations = []; let closed = 0;
  const props = { project, mutate: async (...args) => mutations.push(args), onClose: () => closed++ };
  const html = f.render(f.ProjectSettings, props);
  assert.match(html, /项目设置/);
  assert.match(html, /class="project-settings-identity"/);
  assert.match(html, /class="project-settings-group"/);
  for (const label of ['本机项目目录','收口模式','本方员工权限上限','下载授权','解散群聊']) {
    assert.match(html, new RegExp('aria-label="' + label + '说明"[^>]*aria-expanded="false".*?role="tooltip" popover="manual"'));
  }
  assert.doesNotMatch(html, /class="info-tooltip"|<p>退出群聊列表/);
  assert.match(html, /class="project-danger-card".*ui-btn--danger/); assert.match(html, /本机文件完整保留/);
  assert.doesNotMatch(html, /归档|class="modal[^\"]*drawer/);
  const draw = f.mount(f.ProjectSettings, props);
  await button(draw(), '选择').props.onClick();
  const directory = find(draw(), node => node.props?.name === 'localDir');
  assert.equal(directory.props.value, '/private/tmp/picked');
  button(draw(), '解散群聊').props.onClick();
  assert.equal(mutations.length, 0);
  assert.ok(find(draw(), node => node.props?.['aria-label'] === '确认解散群聊'));
  await button(draw(), '确认解散').props.onClick();
  assert.equal(mutations[0][0], 'project:dissolve'); assert.equal(mutations[0][1].projectId, 'p'); assert.equal(closed, 1);
});

test('Project invitation uses the current project and copies the generated code', async () => {
  const f = await fixture(), mutations = [], inviteCode = 'crewlink://v1/test';
  const props = { project, mutate: async (...args) => { mutations.push(args); return { inviteCode }; } };
  const html = f.render(f.ProjectInvitation, props);
  assert.match(html, /<details/); assert.match(html, /邀请伙伴加入/); assert.match(html, /生成并复制联结码/);
  const draw = f.mount(f.ProjectInvitation, props);
  await find(draw(), node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  assert.equal(mutations[0][0], 'link:createInvite');
  assert.equal(mutations[0][1].projectId, 'p'); assert.equal(mutations[0][1].kind, 'project_group');
  assert.equal('fileGrant' in mutations[0][1], false); assert.equal('allowExternalDownload' in mutations[0][1], false);
  assert.deepEqual(f.copied, [inviteCode]);
  assert.ok(find(draw(), node => node.props?.role === 'status' && node.props.children === '已生成并复制'));
  assert.equal(find(draw(), node => node.type === 'textarea'), undefined);
  button(draw(), '查看联结码').props.onClick();
  assert.equal(find(draw(), node => node.type === 'textarea').props.value, inviteCode);
  assert.equal(mutations[0][1].accessLevel, 'read_only');
  assert.equal(mutations[0][1].historyScope, 'none');
  const history = find(draw(), node => node.type?.name === 'HistoryScopeSelect');
  const control = history.type(history.props).props.children;
  assert.deepEqual(structuredClone(control.props.options), [
    {value:'none',label:'不共享'}, {value:'recent_30',label:'最近 30 条'}, {value:'all',label:'全部'},
  ]);
  control.props.onChange('recent_30');
  assert.equal(find(draw(), node => node.type === 'textarea'), undefined);
  await find(draw(), node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  assert.equal(mutations[1][1].historyScope, 'recent_30');
  assert.equal('shareHistory' in mutations[1][1], false);
});

test('Connections only joins and manages links; outgoing permission, copy and revoke controls remain', async () => {
  const f = await fixture(), data = { ...f.preview, outgoingLinks: [{ id: 'link', kind: 'project_group', label: '设计项目', status: 'active', fileGrant: 'read_only', allowExternalDownload: false, joinedPeersJson: [] }] };
  const html = f.render(f.Connections, { data, mutate: async () => {}, openRoom: () => {} });
  for (const label of ['加入联结', '已加入的联结', '已邀请加入的联结', '搜索联结', '复制联结码']) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /文件权限|撤销邀请/);
  const draw = f.mount(f.Connections, { data, mutate: async () => {}, openRoom() {} });
  find(draw(), node => node.props?.className === 'connection-row-main').props.onClick();
  assert.ok(find(draw(), node => node.props?.label === '协作权限'));
  assert.ok(find(draw(), node => node.type?.name === 'HistoryScopeSelect'));
  assert.equal(find(draw(), node => node.props?.['aria-label'] === '允许外部伙伴下载文件副本'), undefined);
  assert.ok(button(draw(), '撤销邀请'));
  find(draw(), node => node.props?.['aria-label'] === '搜索联结').props.onChange({ target: { value:'不匹配' } });
  assert.equal(find(draw(), node => node.props?.className === 'connection-row-main'), undefined);
  assert.doesNotMatch(html, /发起联结|联结类型|目标项目|让伙伴和资料|<select/);
});


test('Joining a project invitation retains selected employees and opens the joined project', async () => {
  const f = await fixture(), mutations = [], rooms = [];
  const code = 'crewlink://v1/' + Buffer.from(JSON.stringify({ id: 'invite', kind: 'project_group', nodeId: 'a'.repeat(64), secret: 'b'.repeat(64), label: 'Design', hostLabel: 'Partner', fileGrant: 'read_only', allowExternalDownload: false })).toString('base64url');
  const draw = f.mount(f.Connections, { data: f.preview, mutate: async (...args) => { mutations.push(args); return { kind: 'project_group', roomId: 'joined' }; }, openRoom: room => rooms.push(room) });
  find(draw(), node => node.props?.['aria-label'] === '联结码').props.onChange({ target: { value: code } });
  const joinForm = find(draw(), node => node.type === 'form');
  assert.equal(joinForm.props.noValidate, true); await joinForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(structuredClone(f.calls), [['link:previewInvite', { inviteCode:code }]]);
  assert.equal(mutations.length, 0);
  const preview = () => find(draw(), node => node.props?.invite?.kind === 'project_group');
  const modal = () => preview().type(preview().props);
  const employee = find(modal(), node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(employee.props.checked, false);
  employee.props.onChange({ target: { checked: true } });
  await find(modal(), node => node.props?.label === '确认加入').props.submit();
  assert.equal(mutations[0][0], 'link:joinByCode'); assert.equal(mutations[0][1].inviteCode, code);
  assert.equal(mutations[0][1].broughtEmployeeIds.join(','), 'steward'); assert.equal(rooms[0].projectId, 'joined');
});


test('Coordinator replacement preserves the initiator and immediately demotes the other employee', async () => {
  const f = await fixture();
  const p = { ...project, ownerPrincipalId: 'local-owner:owner', members: [
    { principalId: 'local-owner:owner', role: 'coordinator' },
    { principalId: 'local:a', role: 'coordinator' },
    { principalId: 'local:b', role: 'executor' },
  ] };
  const updated = f.updateCoordinator(p, 'b', 'coordinator');
  assert.deepEqual(Array.from(updated.members, member => member.role), ['coordinator', 'executor', 'coordinator']);
  assert.equal(p.members[1].role, 'coordinator');
});

test('Download switch responds before persistence and rolls back when saving fails', async () => {
  const f = await fixture(), mutations = []; let rejectSave;
  const members = f.render(f.Workbench, { project: { ...project, members:[{principalId:'local:steward', role:'member'}] }, employees:f.preview.employees, initialTab:'成员与联结' });
  assert.match(members, /默认管家.*公司总管.*执行人.*外部下载已关闭/);
  assert.doesNotMatch(members, /管家成员|project-limit|可在项目设置中调整/);
  assert.doesNotMatch(members, /允许外部伙伴下载文件副本/);
  const draw = f.mount(f.ProjectSettings, { project: { ...project, allowExternalDownload: false }, employees: [], mutate: (...args) => { mutations.push(args); return new Promise((_, reject) => { rejectSave = reject; }); } });
  const control = () => find(draw(), node => node.props?.['aria-label'] === '允许外部伙伴下载文件副本');
  control().props.onChange({ target: { checked: true } });
  assert.equal(control().props.checked, false); assert.equal(mutations.length, 0);
  button(draw(), '取消').props.onClick(); assert.equal(mutations.length, 0);
  control().props.onChange({ target: { checked: true } });
  const pending = button(draw(), '允许下载').props.onClick();
  assert.equal(control().props.checked, true); assert.equal(control().props.disabled, true);
  assert.equal(mutations[0][0], 'project:setExternalDownload'); assert.equal(mutations[0][1].allowExternalDownload, true);
  rejectSave(new Error('failed')); await pending;
  assert.equal(control().props.checked, false); assert.equal(control().props.disabled, false);
  assert.ok(find(draw(), node => node.props?.role === 'alert' && node.props.children));
});

test('External permission selectors submit one role and show legacy restrictions', async () => {
  const f = await fixture(), mutations = [], principalId = 'human:external';
  const p = { ...project, members: [{ principalId, role: 'member' }], grants: { [principalId]: { accessLevel: 'chat_only', fileGrant: 'read_only' } } };
  const draw = f.mount(f.Workbench, { project: p, employees: [], mutate: async (...args) => mutations.push(args) });
  button(draw(), '成员与伙伴联结').props.onClick();
  const selector = find(draw(), node => node.props?.label === '外部伙伴的协作权限');
  assert.deepEqual(Array.from(selector.props.options, option => option.label), ['只读', '可读可发言', '可读可发言、可安排']);
  assert.match(selector.props.placeholder, /旧授权.*文件只读/);
  assert.equal(mutations.length, 0);
  await selector.props.onChange('coordinate');
  assert.equal(mutations[0][0], 'project:setExternalPolicy'); assert.equal(mutations[0][1].principalId, principalId);
  assert.equal(mutations[0][1].accessLevel, 'coordinate'); assert.equal('fileGrant' in mutations[0][1], false);
  const invite = f.mount(f.ProjectInvitation, { project });
  find(invite(), n => n.props?.options?.some(o => o.value === 'coordinate')).props.onChange('coordinate');
  assert.equal(find(invite(), n => n.props?.options?.some(o => o.value === 'read_only')).props.value, 'coordinate');
});

test('Project settings offers only employee ceilings and can disable automatic review', async () => {
  const f = await fixture(), mutations = [];
  const draw = f.mount(f.ProjectSettings, { project, mutate: async (...args) => mutations.push(args), onClose() {} });
  const select = find(draw(), node => node.props?.options?.some(option => option.value === 'inherit'));
  assert.deepEqual(Array.from(select.props.options, option => option.value), ['inherit', 'read_only', 'workspace_write']);
  const coordination = find(draw(), node => node.props?.options?.some(option => option.value === 'direct'));
  assert.deepEqual(Array.from(coordination.props.options, option => option.label), ['仅交付人直交', '协调员自动汇总', '关闭']);
  coordination.props.onChange('direct');
  select.props.onChange('workspace_write');
  find(draw(), node => node.props?.role === 'switch').props.onChange({ target: { checked: false } });
  await find(draw(), node => typeof node.props?.submit === 'function').props.submit(new Map([['name', project.name], ['goal', '长期目标'], ['description', '']]));
  assert.equal('maxHops' in mutations[0][1].patch, false);
  assert.equal(mutations[0][1].patch.coordinationMode, 'direct');
  assert.equal(mutations[0][1].patch.goal, '长期目标');
  assert.equal(mutations[0][1].patch.description, '');
  assert.equal(mutations[0][1].patch.sandboxLimit, 'workspace_write');
  assert.equal(mutations[0][1].patch.allowAutoReview, false);
});

test('Group rows expose actual jobs, open profiles and reassign the coordinator while joined projects stay read-only', async () => {
  const f = await fixture(), mutations = [], opened = [];
  const p = { ...project, sandboxLimit:'read_only', ownerPrincipalId:'local-owner:owner', members:[
    { principalId:'local-owner:owner', role:'owner' },
    { principalId:'local:a', role:'coordinator' }, { principalId:'local:b', role:'executor' },
  ] };
  const props = { project:p, initialTab:'成员与联结', userProfile:{displayName:'方华'},
    employees:[{id:'a',name:'小杨',role:'采购主管'}, {id:'b',name:'可欣',role:'供应链专员'}],
    openPerson:id=>opened.push(id), mutate:async (...args)=>{ mutations.push(args); } };
  const html = f.render(f.Workbench, props);
  assert.match(html, /方华.*项目发起人.*小杨.*采购主管.*协调员.*可欣.*供应链专员.*执行人/);
  assert.doesNotMatch(html.split('class="project-member-list"')[1].split('</section>')[0], /项目限制|只读|本人确认|移出项目|移除可欣/);
  const draw = f.mount(f.Workbench, props);
  const control = (label, render=draw) => find(render(), n => n.props?.['aria-label'] === label);
  control('查看可欣的资料').props.onClick();
  assert.deepEqual(opened, ['b']);
  control('可欣的项目角色，执行人').props.onClick({currentTarget:{focus(){}}});
  const next = find(draw(), n => n.props?.role === 'menuitemradio' && !n.props['aria-checked']);
  assert.equal(next.props.children[0], '协调员');
  await next.props.onClick();
  assert.deepEqual(structuredClone(mutations), [['project:updateMemberRole', {projectId:'p',employeeId:'b',role:'coordinator'}]]);
  assert.ok(control('小杨的项目角色，执行人'));
  assert.ok(control('可欣的项目角色，协调员'));
  const joined = f.mount(f.Workbench, { ...props, project:{...p, joinedLinkId:'partner'} });
  assert.equal(control('可欣的项目角色，执行人', joined), undefined);
  assert.equal(control('项目设置', joined), undefined);
  assert.ok(control('移出可欣', joined));
});

test('member removal restores the original employee role through undo and provides a context action', async () => {
  const f = await fixture(), mutations = [];
  let notice;
  let current = { ...project, ownerPrincipalId: 'local-owner:owner', members: [{ principalId: 'local:a', role: 'coordinator' }] };
  const draw = f.mount(f.Workbench, { project: current, notify: value => { notice = value; }, employees: [{ id: 'a', name: 'Claire' }], mutate: async (channel, payload) => {
    mutations.push([channel, payload]);
    current = { ...current, members: channel === 'project:removeMember' ? [] : [{ principalId: `local:${payload.employeeId}`, role: payload.role }] };
    return current;
  } });
  button(draw(), '成员与伙伴联结').props.onClick();
  const row = find(draw(), node => node.props?.className === 'member-row project-member-row');
  assert.equal(find(row, node => node.props?.className === 'project-role').props['aria-label'], 'Claire的项目角色，协调员');
  row.props.onContextMenu({ preventDefault() {}, currentTarget: { querySelector: () => null } });
  assert.ok(button(draw(), '移出项目'));
  await button(draw(), '移出项目').props.onClick();
  assert.equal(current.members.length, 0);
  assert.equal(notice.text, '已移除Claire');
  await notice.undo();
  assert.equal(current.members[0].role, 'coordinator');
  assert.equal(mutations[1][0], 'project:addMember');
  assert.equal(mutations[1][1].employeeId, 'a');
  assert.equal(mutations[1][1].projectId, current.id);
});

test('outgoing invitation edits one role and keeps download under project settings', async () => {
  const f = await fixture(), mutations = [];
  const data = { ...f.preview, outgoingLinks: [{ id: 'link', kind: 'project_group', label: '项目', status: 'active', accessLevel: 'read_only', allowExternalDownload: false, joinedPeersJson: [] }] };
  const draw = f.mount(f.Connections, { data, mutate: async (...args) => mutations.push(args) });
  find(draw(), node => node.props?.className === 'connection-row-main').props.onClick();
  assert.ok(find(draw(), node => node.type?.name === 'HistoryScopeSelect'));
  assert.equal(find(draw(), node => node.props?.['aria-label'] === '允许外部伙伴下载文件副本'), undefined);
  const access = find(draw(), node => node.props?.options?.some(option => option.value === 'coordinate'));
  await access.props.onChange('participate');
  assert.deepEqual(structuredClone(mutations), [['link:updateInviteGrant', { linkId: 'link', accessLevel: 'participate' }]]);
  const history = find(draw(), node => node.type?.name === 'HistoryScopeSelect');
  assert.equal(history.props.value, 'none');
  await history.props.onChange('recent_30');
  assert.deepEqual(structuredClone(mutations[1]), ['link:updateInviteGrant', { linkId:'link', historyScope:'recent_30' }]);
});

test('U-210 · guest workbench only changes the carried employees and confirms leaving the external group', async () => {
  const f = await fixture(), changes = [];
  const local = [{id:'a',name:'安',status:'active'}, {id:'b',name:'博',status:'active'}, {id:'c',name:'陈',status:'disabled'}];
  const group = { ...project, ownerPrincipalId:'local-owner:owner', joinedLinkId:'invitation', members:[
    {principalId:'local-owner:owner'}, {principalId:'human:host',name:'发起人',role:'owner'},
    {principalId:'peer:host:a',name:'远端',role:'executor'}, {principalId:'local:a',role:'executor'},
  ] };
  const draw = f.mount(f.Workbench, { project:group, employees:local, mutate:async (channel,payload) => {
    changes.push([channel,structuredClone(payload)]);
    if (channel === 'link:setBroughtEmployees') return {...group, members:[...group.members.slice(0,3),
      ...payload.employeeIds.map(id => ({principalId:'local:'+id, role:'executor'}))]};
  } });
  const control = label => find(draw(),node=>node.props?.['aria-label']===label);
  assert.equal(control('移出远端'),undefined);
  control('添加本方员工').props.onClick();
  const select = find(draw(), node => node.props?.label === '选择本方员工');
  assert.deepEqual(Array.from(select.props.options,option=>option.value), ['b']);
  await select.props.onChange('b');
  control('移出安').props.onClick();
  assert.equal(changes.length,1);
  await button(draw(),'确认').props.onClick();
  button(draw(),'退出群聊').props.onClick();
  assert.equal(changes.length,2);
  await button(draw(),'确认').props.onClick();
  assert.deepEqual(changes, [
    ['link:setBroughtEmployees',{linkId:'invitation',employeeIds:['a','b']}],
    ['link:setBroughtEmployees',{linkId:'invitation',employeeIds:['b']}],
    ['link:leaveJoined',{linkId:'invitation'}],
  ]);
});
