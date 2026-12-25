import test from 'node:test';
import assert from 'node:assert/strict';
import { adjacentRoom, commandList, searchCommands, shortcut } from '../apps/desktop/components/commands.js';
import { BUILTIN_TEMPLATES } from '../packages/company-core/builtin-templates.js';
import { searchSettings } from '../apps/desktop/settings-search.js';

const rooms = [
  { key: 'project:p', selection: { projectId: 'p' }, entity: { name: '秋季发布会' } },
  { key: 'employee:e', selection: { employeeId: 'e' }, entity: { name: '林知夏' }, subtitle: '编辑' },
  { key: 'peer:d', selection: { kind: 'peer_dm', roomId: 'd' }, entity: { name: '小明' } },
];

test('palette executes room, employee, settings and quick actions, ranking recent matches only', () => {
  const calls = [], record = value => calls.push(value);
  const commands = commandList(rooms, { openRoom: record, openModal: record, navigate: record });
  const recent = ['deleted', 'employee:e', 'settings:用量统计'];
  assert.equal(searchCommands(commands, '', recent)[0].label, '林知夏');
  for (const term of ['员工 编辑', '发布会', '小明', '主题', '用量', '新建员工', '切换公司空间', '联结', '个人资料', 'MCP', '模型'])
    searchCommands(commands, term, recent)[0].run();
  assert.deepEqual(calls, [rooms[1].selection, rooms[0].selection, rooms[2].selection,
    { type: 'settings', initialSection: '通用与更新' }, { type: 'settings', initialSection: '模型与用量' },
    { type: 'employee' }, { type: 'settings', initialSection: '公司与迁移' }, '外部协作',
    {type:'settings',initialSection:'个人资料'}, {type:'settings',initialSection:'MCP 与工具权限'},
    {type:'settings',initialSection:'模型与用量'}]);
  assert.deepEqual(searchCommands(commands,'工作总览',recent),[]);
  assert.deepEqual(searchCommands(commands, '不存在的会话', recent), []);
});

test('palette and settings share word matching and relevance outranks recency', () => {
  const query = '  向量   模型 ';
  assert.equal(searchSettings(query)[0].label, '运行与操作记录');
  assert.equal(searchCommands(commandList([], {}), query, [])[0].id, 'settings:运行与操作记录');
  const commands = ['查找模型', '更换模型', '模型助手', '模型'].map(label => ({id:label, label}));
  assert.deepEqual(searchCommands(commands, '模型', ['更换模型','查找模型']).map(row => row.label),
    ['模型','模型助手','更换模型','查找模型']);
});

test('global keyboard shortcuts respect editing, IME and consumed events', () => {
  for (const [key, action] of Object.entries({ k:'palette', f:'search', ',':'settings', '\\':'panel',
    1:'消息', 2:'工作台', 3:'团队', 4:'外部协作', ArrowUp:'previous', ArrowDown:'next' })) {
    for (const mod of ['metaKey', 'ctrlKey']) {
      const event = { key, [mod]:true };
      assert.equal(shortcut(event), action);
      for (const target of [{ isContentEditable:true }, { closest: () => true }])
        assert.equal(shortcut({ ...event, target }), key === 'k' ? action : undefined);
      assert.equal(shortcut({ ...event, isComposing:true }), undefined);
      assert.equal(shortcut({ ...event, defaultPrevented:true }), undefined);
    }
  }
  assert.equal(shortcut({ key:'k' }), undefined);
});

test('next and previous follow pinned room order and skip stale pins', () => {
  const pins = ['deleted', 'peer:d'];
  assert.deepEqual(adjacentRoom(rooms, pins, 'peer:d', 1), rooms[0].selection);
  assert.deepEqual(adjacentRoom(rooms, pins, 'peer:d', -1), rooms[1].selection);
  assert.equal(adjacentRoom([], pins, 'peer:d', 1), undefined);
});

test('U-146 · job searches explain matches and jump to the employee, template or applicable help',()=>{
  const records=[];
  const template={name:'招聘经理',role:'招聘与甄选',key:'hiring'};
  const commands=commandList([{key:'employee:h',entity:{name:'员工甲',role:'招聘经理'},subtitle:'招聘经理',selection:{employeeId:'h'}}],{
    templates:[template],openRoom:room=>records.push(room),openTemplate:item=>records.push(item.key),
  });
  const matches=searchCommands(commands,'招聘周报');
  assert.deepEqual(matches.map(item=>item.reason),['招聘与甄选','招聘经理']);
  for (const result of matches) result.run();
  assert.deepEqual(records,['hiring',{employeeId:'h'}]);
  for (const term of ['群权限','插话','排队']) assert.equal(searchSettings(term)[0].label,'通用与更新');
});

test('U-222 · 命令面板按岗位 ID、名称或示例打开对应模板', () => {
  const templates = BUILTIN_TEMPLATES.filter(row => row.kind === 'agent');
  let opened;
  const commands = commandList([], {templates, openTemplate:row => { opened = row; }});
  for (const template of templates) {
    for (const query of [template.key, template.name, template.starterPrompt]) {
      const [command] = searchCommands(commands, query, ['template:office-assistant', 'template:contract-reviewer']);
      assert.equal(command?.id, 'template:' + template.key, query);
      command.run();
      assert.equal(opened, template);
    }
  }
});
