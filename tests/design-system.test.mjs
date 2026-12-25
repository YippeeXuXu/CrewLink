import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPriority } from '../packages/company-core/builtin-templates.js';
import { visiblePersona, friendlyModelName } from '../apps/desktop/presentation.js';
import { businessTemplate } from '../packages/shared/business-board.js';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

test('只读模型名称转换保留版本号，未知或自定义 ID 原样显示', () => {
  for (const [id, label] of [
    ['auto/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'], ['auto/gpt-5', 'GPT-5'], ['deepseek-chat', 'DeepSeek Chat'], ['deepseek-reasoner', 'DeepSeek Reasoner'],
    ['claude-sonnet-4-5', 'Claude Sonnet 4.5'], ['gpt-5', 'GPT-5'],
    ['gpt-5.4', 'GPT-5.4'], ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
    ['custom/gpt-5', 'custom/gpt-5'], ['gpt-5-private', 'gpt-5-private'],
  ]) assert.equal(friendlyModelName(id), label);
});

test('role descriptions hide only the built-in formatting header', () => {
  const role = '【岗位】设计师\n【职责】核对界面';
  const persona = formatPriority + '\n\n' + role;
  assert.equal(visiblePersona(persona), role);
  assert.equal(visiblePersona(formatPriority), '');
  assert.equal(visiblePersona('个人说明\n' + persona), '个人说明\n' + persona);
});

const stubs = {
  react: `let cells=[], cursor=0; export const begin=()=>cursor=0;
    export function useState(initial){const i=cursor++; if(!(i in cells))cells[i]=typeof initial==="function"?initial():initial;return [cells[i],next=>cells[i]=typeof next==='function'?next(cells[i]):next];}
    export function useRef(value){const i=cursor++; if(!(i in cells))cells[i]={current:value};return cells[i];}
    export const useId=()=>'tip-id',useEffect=fn=>globalThis.effects?.push(fn),useLayoutEffect=()=>{},useCallback=fn=>fn;`,
  'react-dom': 'export const createPortal=node=>node;',
  'react/jsx-runtime': `export const Fragment='fragment'; export const jsx=(type,props)=>({type,props});export const jsxs=jsx;`,
  './api.js': `export const isDesktop=true;export const subscribe=()=>()=>{};export const invoke=(channel,payload)=>globalThis.probeInvoke(channel,payload);`,
  './ui.jsx': `export const toolLabel=name=>name; export const Icon='icon',PageHeader='header',Modal='modal',Form='form',Field='field',Avatar='avatar';export const errorText=e=>e.message;`,
  './CompanionPanel.jsx': `export const CompanionPanel='companion';`,
  './ExchangePanel.jsx': `export default 'exchange';`, './ProfileSpaces.jsx': `export default 'profiles';`,
  './KnowledgePanel.jsx': `export default 'knowledge'; export const SearchDiagnostics='search-diagnostics';`,
  './SettingsPanels.jsx': `export const IntegrationsPanel='integrations',UsagePanel='usage',NetworkPanel='network';`,
  './ModelSettings.jsx': `export default 'models'; export const PlatformDetails='platform-details';`, './McpPanel.jsx': `export default 'mcp';`,
  './components/PixelAvatar.jsx': `export const AvatarPicker='avatar-picker',PixelDice='pixel-dice';`,
  './components/Select.jsx': `export const GroupedModelSelect='models-select',CustomSelect='select',MultiSelect='multi-select',ActionMenu='action-menu';`,
  './components/Markdown.jsx': `export default 'markdown';`,
};
stubs['../ui.jsx'] = stubs['./ui.jsx'];
const bundle = await build({ stdin: { contents: `export { UsageHeatmap } from './apps/desktop/UsagePanel.jsx';
export { TemplateDefaultsForm } from './apps/desktop/EmployeeForm.jsx';

export { InfoTip } from './apps/desktop/components/InfoTip.jsx';export { EntryForm } from './apps/desktop/BusinessApps.jsx';export { ActiveGrants,OperationsPanel } from './apps/desktop/OperationsPanel.jsx';export { Message, LiveActivity } from './apps/desktop/ChatParts.jsx';export { ProfileSettings,DirectorySettings,NotificationSettings,default as Settings } from './apps/desktop/Settings.jsx';export { SkillCard, default as SkillsPanel } from './apps/desktop/SkillsPanel.jsx';export {begin} from 'react';`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle:true,write:false,format:'cjs',jsx:'automatic',plugins:[{name:'design-fixture',setup(builder){
  builder.onResolve({filter:/.*/},args=>Object.hasOwn(stubs,args.path)?{path:args.path,namespace:'fixture'}:undefined);
  builder.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:stubs[args.path]}));
}}] });
function fixture(name, props, invoke=async()=>({}), effects) {
  const module={exports:{}}; runInNewContext(bundle.outputFiles[0].text,{module,exports:module.exports,probeInvoke:invoke,effects,TextEncoder,clearTimeout,window:{getSelection:()=>null}});
  return ()=>{module.exports.begin();return module.exports[name](props);};
}
const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree,...[tree.props?.children].flat(Infinity).flatMap(nodes)];
const find = (tree, predicate) => nodes(tree).find(predicate);
const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(textOf).join('') : value?.props ? textOf(value.props.children) : '';
const button = (tree, label) => find(tree,node=>node.type==='button' && (textOf(node)===label || node.props['aria-label']===label));
const plain = value => JSON.parse(JSON.stringify(value));

test('profile commits on blur and avatar change, with no save button; failed saves remain retryable', async () => {
  const calls=[]; let fail=true, refreshed=0;
  const draw=fixture('ProfileSettings',{data:{userProfile:{displayName:'我',avatarPreset:'steward'}},refresh:async()=>refreshed++},async(channel,payload)=>{
    calls.push({channel,payload:plain(payload)});if(fail)throw Error('保存失败');return payload;
  });
  assert.equal(button(draw(),'保存'),undefined);
  const name=()=>find(draw(),node=>node.type==='field');
  name().props.onChange({target:{value:'新称呼'}});await name().props.onBlur();
  assert.equal(refreshed,0);assert.equal(find(draw(),node=>node.props?.role==='status').props.children,'保存失败');
  fail=false;await name().props.onBlur();
  assert.equal(calls[1].channel,'userProfile:save');assert.equal(calls[1].payload.displayName,'新称呼');assert.equal(refreshed,1);
  assert.equal(find(draw(),node=>node.props?.role==='status').props.children,'✓ 已保存');
  assert.equal(find(draw(),node=>node.props?.role==='status').props['data-saved'],true);
  button(draw(),'更换我的头像').props.onClick();
  await find(draw(),node=>node.type==='avatar-picker').props.onChange({avatarPreset:'designer'});
  assert.equal(calls[2].payload.avatarPreset,'designer');assert.equal(calls[2].payload.displayName,'新称呼');
});

test('profile never shows a previous save as success for a newer unsaved nickname', async () => {
  let finish;
  const draw=fixture('ProfileSettings',{data:{userProfile:{displayName:'我'}},refresh:async()=>{}},()=>new Promise(resolve=>{finish=resolve;}));
  const name=()=>find(draw(),node=>node.type==='field');
  const status=()=>find(draw(),node=>node.props?.role==='status').props.children;
  name().props.onChange({target:{value:'第一次'}});
  const pending=name().props.onBlur();
  assert.equal(status(),'正在保存…');
  await new Promise(resolve=>setImmediate(resolve));
  name().props.onChange({target:{value:'第二次'}});
  finish();await pending;
  assert.equal(status(),'');
  const next=name().props.onBlur();
  await new Promise(resolve=>setImmediate(resolve));
  finish();await next;
  assert.equal(status(),'✓ 已保存');
  name().props.onChange({target:{value:'第三次'}});
  assert.equal(status(),'');
});

test('directory picker saves immediately, cancellation does not save, and reset restores application default', async () => {
  const writes=[];let selected='/new/path';
  const draw=fixture('DirectorySettings',{preferences:{defaultWorkDir:'/old/path'},savePreferences:async patch=>writes.push(plain(patch)),refresh:async()=>{}},async()=>({path:selected}));
  assert.equal(find(draw(),node=>node.type==='input'),undefined);
  await button(draw(),'更改…').props.onClick();assert.deepEqual(writes,[{defaultWorkDir:'/new/path'}]);
  selected=null;await button(draw(),'更改…').props.onClick();assert.equal(writes.length,1);
  await button(draw(),'恢复默认').props.onClick();assert.deepEqual(writes[1],{defaultWorkDir:''});
});

test('profile opens over the selected section and closing restores general settings', () => {
  const data={userProfile:{displayName:'我'},usage:{}};
  const draw=fixture('Settings',{data,preferences:{theme:'light'}});
  button(draw(),'通用与更新').props.onClick();
  assert.equal(nodes(draw()).filter(node=>node.type?.name==='ProfileSettings').length,0);
  const license = find(draw(), node => node.type === 'a' && node.props.href === 'https://opensource.org/license/mit');
  assert.match(license.props.children, /MIT/);
  button(draw(),'个人资料').props.onClick();
  assert.equal(nodes(draw()).filter(node=>node.type?.name==='ProfileSettings').length,1);
  const profile = find(draw(), n => n.type === 'modal' && n.props.title === '个人资料');
  assert.equal(find(draw(), n => n.type === 'h3').props.children, '通用与更新');
  profile.props.onClose();
  assert.equal(nodes(draw()).filter(node=>node.type?.name==='ProfileSettings').length,0);
  assert.equal(find(draw(), n => n.type === 'h3').props.children, '通用与更新');
});

test('U-218 · 两区八个入口一级直达，账号卡独立，选择后不替换导航', () => {
  const draw = fixture('Settings', { data: { userProfile: {displayName:'我'}, usage: {} }, preferences: {} });
  const nav = () => find(draw(), n => n.type === 'nav');
  const routes = () => nodes(nav()).filter(n => n.type === 'button' && n.props.className !== 'profile-card');
  const labels = ['模型与用量','通用与更新','外部协作','MCP 与工具权限','运行与操作记录','公司与迁移','手机伴侣','网络与更新源'];
  assert.equal(button(nav(), '个人资料').props['aria-haspopup'], 'dialog');
  assert.match(textOf(nav()), /外部协作高级MCP 与工具权限/);
  assert.equal(new Set(nodes(nav()).filter(n=>n.type==='icon').map(n=>n.props.name)).size, 9);
  for (const label of labels) {
    assert.deepEqual(routes().map(textOf), labels);
    button(nav(), label).props.onClick();
    const panes = nodes(draw()).filter(n => n.props?.className?.split(' ').includes('settings-pane'));
    assert.equal(panes.length, 1);
    assert.equal('data-form' in panes[0].props, false);
    const parts = nodes(panes[0]).map(n => n.type?.name || n.type);
    for (const part of ['HelperModels','search-diagnostics','platform-details']) assert.equal(parts.includes(part), label === '运行与操作记录');
    assert.equal(parts.includes('DeviceDiagnostics'), label === '网络与更新源');
    assert.equal(nodes(panes[0]).some(n=>n.props?.recovery), label === '运行与操作记录');
    assert.equal(textOf(find(panes[0], n => n.type === 'h3')), label);
    assert.ok(nodes(panes[0]).some(n => typeof n.type === 'function' || ['models','mcp','profiles','companion','network'].includes(n.type)), label);
    assert.deepEqual(routes().filter(n=>n.props['aria-current']==='page').map(textOf),[label]);
  }
});

test('bulk revocation only invokes after confirmation, while single revocation stays independent', async () => {
  const calls = [];
  const props = { grants: [], project: () => '春季招聘', perform: fn => fn() };
  const draw = fixture('ActiveGrants', props, async (channel, payload) => calls.push([channel, plain(payload)]));
  assert.equal(button(draw(), '一键撤销全部'), undefined);
  props.grants = [{ id: 'g', projectId: 'p', operation: 'file_delivery' }];
  button(draw(), '一键撤销全部').props.onClick();
  assert.ok(button(draw(), '撤销').props.disabled);
  button(draw(), '取消').props.onClick();
  assert.deepEqual(calls, []);
  await button(draw(), '撤销').props.onClick();
  button(draw(), '一键撤销全部').props.onClick();
  await button(draw(), '确认撤销').props.onClick();
  assert.deepEqual(calls, [['approval:revokeGrant', { grantId: 'g' }], ['approval:revokeAllGrants', {}]]);
  assert.equal(button(draw(), '确认撤销'), undefined);
});

test('U-198 · 技能筛选计数、导入归类与来源角标在紧凑网格中保持可见', () => {
  const data = { skills:[
    { id:'a', name:'计划', source:'synced', enabled:false },
    { id:'b', name:'计划模板', source:'builtin', enabled:true },
    { id:'c', name:'清单', source:'imported', enabled:true },
    { id:'d', name:'计划参考', source:'custom', enabled:false },
  ] };
  const draw = fixture('SkillsPanel',{data});
  const cards = () => nodes(draw()).filter(n=>n.type?.name==='SkillCard').map(n=>n.props);
  const filter = label => button(draw(),label).props.onClick();
  assert.deepEqual(cards().map(row=>row.skill.id),['b','c','a','d']);
  filter('已启用');
  assert.deepEqual(cards().map(row=>row.skill.id),['b','c']);
  filter('自定义');
  assert.deepEqual(cards().map(row=>row.skill.id),['c','d']);
  find(draw(),n=>n.props?.type==='search').props.onChange({target:{value:'计划'}});
  assert.equal(cards().length,1);
  assert.equal(button(draw(),'自定义').props.children[1].props.children,1);
  filter('本机同步');
  const grid = find(draw(), node => node.props?.className?.split(' ').includes('catalog-grid'));
  assert.equal(find(grid, node => node.type?.name === 'SkillCard').props.skill.id,'a');
  const filtered = fixture('SkillCard',cards()[0])();
  assert.match(textOf(filtered),/计划.*本机同步.*这样吩咐它.*计划/);
  assert.equal(find(filtered, node => node.props?.role === 'switch').props.checked,false);
});

test('template sync previews the current draft and requires confirmation again after editing', async () => {
  const calls = [], mutations = [];
  const template = { key:'writer', prompt:'原稿' };
  const data = { employees:[{id:'a',name:'小李',templateKey:'writer'}] };
  const draw = fixture('TemplateDefaultsForm', {template, data, mutate:(...args)=>mutations.push(args), onClose() {}}, async (channel,payload) => {
    calls.push([channel,payload]);
    return {matched:[{id:'a',name:'小李',persona:{before:'原稿',changed:true,beforeLength:2,afterLength:payload.patch.prompt.length}}]};
  });
  const form = () => find(draw(),node=>node.type==='form').props;
  await find(draw(),node=>node.props?.role==='switch').props.onChange({target:{checked:true}});
  assert.equal(calls[0][0], 'template:previewSync');
  assert.equal(form().label, '保存默认配置');
  find(draw(),node=>node.props?.modelField === undefined && node.props?.data===data && node.props?.fields).props.change({persona:'更新工作说明'});
  assert.equal(form().label, '预览同步');
  await form().submit();
  assert.equal(mutations.length,0);
  const preview = find(draw(),node=>node.props?.matched);
  assert.match(textOf(preview.type(preview.props)),/小李.*工作说明 2 → 6 字/);
  find(preview.type(preview.props),node=>node.props?.type==='checkbox').props.onChange();
  assert.equal(form().label, '确认同步并保存');
  await form().submit();
  assert.equal(mutations[0][0], 'template:update');
  assert.deepEqual(plain(mutations[0][1]), {...plain(calls[1][1]), syncEmployees:[{id:'a',before:'原稿',persona:'更新工作说明'}]});
});

test('synced skills have read-only content while custom skill drafts stay isolated from setting changes', async () => {
  const calls=[];
  const skill={id:'s',syncedAt:Date.UTC(2026,11,22),name:'写作',description:'整理文案',content:'---\nname: 写作\ndescription: 整理文案\n---\n\n正文',source:'synced',enabled:true};
  const draw=fixture('SkillCard',{skill,refresh:async()=>{}},async(channel,payload)=>{calls.push({channel,payload:plain(payload)});return {...skill,...payload};});
  assert.equal(find(draw(),node=>node.type==='textarea'),undefined);
  const summary = find(draw(),node=>node.props?.className==='skill-summary');
  const heading = find(summary,node=>node.props?.className==='skill-heading');
  assert.ok(button(heading,'配置写作'));
  assert.ok(find(heading,node=>node.props?.role==='switch'));
  assert.doesNotMatch(textOf(summary),/未挂载|位员工/);
  assert.match(textOf(summary),/整理文案/);
  button(draw(),'配置写作').props.onClick();
  assert.match(textOf(find(draw(),node=>node.props?.className==='skill-metadata')),/写作.*本机同步.*整理文案/);
  assert.equal(find(draw(),node=>node.type==='time').props.dateTime,'2026-12-22T00:00:00.000Z');
  assert.equal(button(draw(),'保存技能'),undefined);
  assert.equal(find(draw(),node=>node.type==='textarea'),undefined);
  assert.doesNotMatch(textOf(draw()), /正文由本机技能目录管理/);
  assert.match(find(draw(),node=>node.props?.label==='本机同步技能说明').props.text,/正文由本机技能目录管理.*修改源文件后重新同步/);
  assert.equal(button(draw(),'编辑正文'),undefined);
  assert.doesNotMatch(textOf(draw()), /生效员工|调用方式|允许在跨公司群中使用/);
  await find(draw(),node=>node.props?.role==='switch').props.onChange();
  assert.deepEqual(calls[0],{channel:'skill:save',payload:{id:'s',enabled:false}});
  button(draw(),'查看正文').props.onClick();
  assert.equal(find(draw(),node=>node.type==='markdown').props.text,'\n正文');
  const custom=fixture('SkillCard',{skill:{...skill,source:'custom'},refresh:async()=>{},isOpen:true},async(channel,payload)=>{calls.push({channel,payload:plain(payload)});return payload;});
  button(custom(),'编辑正文').props.onClick();
  find(custom(),node=>node.type==='textarea').props.onChange({target:{value:'未保存的修改'}});
  await find(custom(),node=>node.props?.['aria-label']==='启用写作').props.onChange();
  assert.deepEqual(calls[1].payload,{id:'s',enabled:false});
  assert.equal(find(custom(),node=>node.type==='textarea').props.value,'未保存的修改');
  button(custom(),'取消').props.onClick();
  button(custom(),'编辑正文').props.onClick();
  assert.equal(find(custom(),node=>node.type==='textarea').props.value,skill.content);
  assert.ok(button(custom(),'删除技能'));
  const exact = '中'.repeat(87381)+'a';
  find(custom(),node=>node.type==='textarea').props.onChange({target:{value:exact}});
  assert.equal(button(custom(),'保存正文').props.disabled,false);
  find(custom(),node=>node.type==='textarea').props.onChange({target:{value:exact+'b'}});
  assert.equal(button(custom(),'保存正文').props.disabled,true);
  assert.equal(find(custom(),node=>node.type==='textarea').props.value,exact+'b');
  assert.match(textOf(custom()),/请精简后再保存/);
});

test('message menu quotes the right-clicked row and keeps process, export and forwarding available', () => {
  for (const mine of [true, false]) {
    const message = { messageId: 'source', text: '正文', role: mine ? 'user' : 'assistant', thinking: mine ? '' : '过程记录' };
    let selected, sources, quoted, forwarded, prevented = false;
    const props = { message, data: { employees: [] }, onSelect: id => { selected = id; },
      onQuote: source => { quoted = source; }, onForward: id => { forwarded = id; },
      onDiscuss: items => { sources = items; }, onEdit: mine ? () => {} : undefined,
      onRetry: mine ? undefined : () => {}, onPin() {}, pinned: mine };
    const draw = fixture('Message', props);
    const row = draw();
    const actions = find(row, node => node.props.className === 'message-actions');
    assert.deepEqual(nodes(actions).filter(n => n.type === 'button').map(textOf), mine ? [] : ['过程']);
    assert.equal(button(row, '复制'), undefined);
    assert.equal(button(row, '引用'), undefined);
    assert.equal(find(find(row, node => node.props.className === 'bubble'), n => n === actions), undefined);
    row.props.ref.current = { contains: () => false, focus() {}, getBoundingClientRect: () => ({}) };
    function open() {
      row.props.onContextMenu({ target: { closest: () => null }, preventDefault() { prevented = true; }, clientX: 84, clientY: 125 });
      const popup = find(draw(), node => node.props.groups);
      return popup.type(popup.props);
    }
    const menu = open();
    assert.ok(prevented);
    assert.deepEqual(nodes(menu).filter(n => n.props.role === 'menuitem').map(textOf), [
      '复制', '引用', '转发', '复制富文本', '导出为 Word', '导出为 PDF', '单独讨论', '多选消息',
      ...(mine ? ['编辑重发', '取消置顶'] : ['重试', '换模型重试', '置顶消息']),
    ]);
    button(menu, '引用').props.onClick();
    assert.equal(quoted, message);
    assert.equal(find(draw(), node => node.props.groups), undefined);
    button(open(), '转发').props.onClick();
    assert.equal(forwarded, 'source');
    button(open(), '单独讨论').props.onClick();
    assert.equal(sources[0], message);
    button(open(), '多选消息').props.onClick();
    assert.equal(selected, 'source');
    props.selected = true;
    assert.equal(find(draw(), node => node.props.role === 'checkbox').props['aria-checked'], true);
    assert.equal(find(draw(), node => node.props.className === 'message-actions'), undefined);
    selected = null;
    draw().props.onClick();
    assert.equal(selected, 'source');
  }
});

test('Excel task preview blocks ambiguous 1/0, reflects the selected unit, and resets on sheet change', () => {
  const saved = [];
  const sheet = { headers: ['编号', '工作事项', '进度'], count: 2, preview: [['A', '对账', '1'], ['B', '复盘', '0']] };
  const table = { file: '进度.xlsx', token: 'integer', fractionToken: 'fraction', sheets: [
    { ...sheet, name: '普通', progressUnits: ['', '', ''], previewPercentColumns: [[], []] },
    { ...sheet, name: '百分比', progressUnits: ['', '', 'formatted'], previewPercentColumns: [[2], [2]] },
  ] };
  const draw = fixture('EntryForm', { app: { config: { ...businessTemplate('monthly_plan'), showProgress:true } }, table,
    save: (method, payload) => saved.push(payload.token) });
  const select = label => find(draw(), node => node.type === 'select' && node.props.label === label);
  const submit = () => draw().props.onSubmit({ preventDefault() {} });
  assert.equal(button(draw(), '确认导入').props.disabled, true);
  submit();
  assert.deepEqual(saved, []);
  for (const [unit, expected] of [['fraction', '1 → 100%'], ['integer', '1 → 1%']]) {
    select('进度单位').props.onChange(unit);
    assert.equal(button(draw(), '确认导入').props.disabled, false);
    assert.ok(textOf(draw()).includes(expected));
    submit();
  }
  assert.deepEqual(saved, ['fraction', 'integer']);
  select('工作表').props.onChange(1);
  assert.equal(select('进度单位'), undefined);
  assert.match(textOf(draw()), /1 → 100%.*0 → 0%/);
  select('工作表').props.onChange(0);
  assert.equal(button(draw(), '确认导入').props.disabled, true);
});

test('switch saves have no success banner and failures remain visible', async () => {
  const effects = [], config = {lightMode:false, notifications:false};
  const draw = fixture('OperationsPanel', { data:{employees:[],projects:[]} }, async (channel,patch) => {
    if (channel==='operations:device') return {...config};
    if (channel==='operations:configure') {
      Object.assign(config,patch);
    }
    return [];
  },effects);
  draw();
  effects.forEach(effect=>effect());
  await new Promise(resolve=>setImmediate(resolve));
  const control = name => find(draw(),n=>n.props?.id==='operation-'+name);
  await control('lightMode').props.onChange({target:{checked:true}});
  assert.equal(control('lightMode').props.checked,true);
  assert.equal(find(draw(),n=>n.props?.role==='status'),undefined);
  const notifications = [];
  const general = fixture('NotificationSettings', {}, async (channel, patch) => {
    if (channel === 'operations:device') return config;
    if (patch.notifications) throw Error('提醒未保存');
  }, notifications);
  general();
  notifications.forEach(effect=>effect());
  await new Promise(resolve=>setImmediate(resolve));
  const toggle = () => find(general(), n=>n.props?.id==='operation-notifications');
  await toggle().props.onChange({target:{checked:true}});
  assert.equal(toggle().props.checked,false);
  assert.match(textOf(find(general(),n=>n.props?.role==='alert')),/提醒未保存/);
});

test('operations refreshes grants even when revoke and audit query report errors', async () => {
  const effects = [];
  let active = [{ id: 'g', scope: 'approve_project' }];
  const draw = fixture('OperationsPanel', { data: { employees: [], projects: [] } }, async channel => {
    if (channel === 'approval:listGrants') return active;
    if (channel === 'operations:query') throw Error('记录暂不可用');
    return {};
  }, effects);
  draw();
  effects.forEach(effect=>effect());
  await new Promise(resolve => setImmediate(resolve));
  const grants = () => find(draw(), node => node.type?.name === 'ActiveGrants').props;
  assert.equal(grants().grants.length, 1);
  await grants().perform(async () => { active = []; throw Error('操作回执异常'); }, '已撤销');
  assert.equal(grants().grants.length, 0);
  assert.equal(grants().busy, false);
  assert.match(textOf(draw()), /操作回执异常.*运行记录刷新失败/);
  await grants().perform(async () => {}, '已撤销全部持续授权');
  assert.match(textOf(draw()), /已撤销全部持续授权.*运行记录刷新失败/);
  assert.doesNotMatch(textOf(draw()), /操作未完成|操作回执异常/);
});

test('manual task form requires an explicit status only when configured', () => {
  for (const required of [[], ['status']]) {
    const config = { ...businessTemplate('monthly_plan'), required };
    const draw = fixture('EntryForm', { app: { config, entries: [] } });
    const status = find(draw(), node => node.type === 'select' && node.props.name === 'status');
    assert.equal(status.props.value, required.length ? '' : '进行中');
    assert.equal(button(draw(), '提交填报').props.disabled, Boolean(required.length));
    status.props.onChange('已完成');
    assert.equal(button(draw(), '提交填报').props.disabled, false);
  }
});

test('info tip exposes its description, pins a hover preview and toggles without submitting', () => {
  const draw = fixture('InfoTip', { text: '示例说明' });
  const trigger = () => button(draw(), '查看说明');
  const tip = find(draw(), node => node.props?.role === 'tooltip');
  assert.equal(trigger().props.type, 'button');
  assert.equal(trigger().props['aria-describedby'], tip.props.id);
  assert.equal(textOf(tip), '示例说明');
  assert.equal(trigger().props['aria-expanded'], false);
  draw().props.onPointerEnter({ pointerType: 'mouse' });
  assert.equal(trigger().props['aria-expanded'], true);
  trigger().props.onClick();
  assert.equal(trigger().props['aria-expanded'], true);
  trigger().props.onClick();
  assert.equal(trigger().props['aria-expanded'], false);
});

test('任务导入兼容旧表头，单独的分类列不会被同时映射到部门', () => {
  for (const [columns, expected] of [
    [['部门 / 分类'], { group: 2 }],
    [['项目阶段'], { group: 2 }],
    [['分类'], { category: 2 }],
    [['分类', '部门'], { category: 2, group: 3 }],
  ]) {
    const table = { file: '测试.csv', token: 'token', sheets: [
      { name: '表一', headers: ['编号', '工作事项', ...columns], preview: [], count: 1 },
    ] };
    let mapping;
    const draw = fixture('EntryForm', { app: { config: businessTemplate('monthly_plan') }, table,
      save: (method, payload) => { mapping = plain(payload.mapping); } });
    draw().props.onSubmit({ preventDefault() {} });
    assert.deepEqual(mapping, { code: 0, name: 1, ...expected });
  }
});

test('实时浮卡按员工聚焦、展开最新回复、直达确认，不展示命令和内部思考', () => {
  const stops = [], handled = [], now = Date.now();
  const props = { employees:[], group:true,
    runs:[
      {runId:'a',employeeId:'a',employeeName:'小林',startedAt:now-8100,thinking:'内部分析',detail:'npm test',tools:{x:{name:'run_shell',status:'正在执行'}}},
      {runId:'b',employeeId:'b',employeeName:'小张',text:'已整理清单。正在核对合同。\n```sh\ngit status\n```\npwd\ntouch /tmp/output'},
      {runId:'c',employeeId:'c',employeeName:'小吴',phase:'awaiting_confirmation'}],
    cards:[{runId:'c',key:'choice',kind:'choice',question:'选择哪个版本？'}],
    onHandle:card=>handled.push(card.key),onChain:(id,action)=>stops.push([id,action]),onStop:runs=>stops.push(Array.from(runs,r=>r.runId))};
  const draw = fixture('LiveActivity',props);
  const byClass = name => nodes(draw()).filter(n=>n.props?.className===name);
  const trigger = () => byClass('activity-trigger')[0];
  assert.deepEqual(nodes(trigger()).filter(n=>n.type==='avatar').map(n=>n.props.name), ['小林','小张']);
  assert.match(textOf(trigger()), /小林等 2 位 正在处理本机任务…00:08/);
  byClass('quiet-button activity-stop')[0].props.onClick();
  assert.deepEqual(stops.pop(), ['a','stop']);
  assert.equal(trigger().props['aria-expanded'],false);
  trigger().props.onClick();
  assert.match(textOf(draw()),/小林正在处理本机任务/);
  assert.doesNotMatch(textOf(draw()), /内部分析|npm test|run_shell|git status|pwd|touch/);
  assert.match(textOf(byClass('activity-person')[1]),/小张正在核对合同。/);
  byClass('activity-person')[1].props.onClick();
  assert.deepEqual(byClass('activity-slot').map(n=>n.props['aria-hidden']),[true,false,true]);
  assert.equal(byClass('activity-detail')[1].props['aria-hidden'],false);
  props.runs[1].text += '\n核对完成。';
  assert.match(textOf(byClass('activity-output')[1]),/已整理清单。正在核对合同。\n核对完成。/);
  button(draw(),'停止小张的工作').props.onClick();
  assert.deepEqual(stops,[['b']]);
  byClass('activity-person')[1].props.onClick();
  assert.ok(byClass('activity-slot').every(n=>!n.props.inert));
  button(draw(),'去处理').props.onClick();
  assert.deepEqual(handled,['choice']);
  assert.equal(trigger().props['aria-expanded'],false);
  const working = props.runs[0];
  props.runs = [props.runs[2]];
  assert.match(textOf(trigger()), /小吴 等你处理/);
  assert.equal(byClass('quiet-button activity-stop').length,0);
  props.group=false; props.runs=[working];
  trigger().props.onClick();
  byClass('activity-person')[0].props.onClick();
  assert.equal(byClass('activity-detail')[0].props['aria-hidden'],false);
  button(byClass('activity-row')[0],'停止').props.onClick();
  assert.deepEqual(stops.at(-1),['a','stop']);
  props.runs.push({runId:'queued',employeeId:'a',employeeName:'小林',phase:'queued'});
  assert.match(textOf(trigger()),/正在处理本机任务… · 1 项排队中/);
  assert.match(textOf(byClass('activity-person')[0]),/小林正在处理本机任务/);
});

test('heatmap has one tab stop, navigates weeks and consumes only the tooltip Escape',()=>{
  const dailySeries=Array.from({length:9},(_,i)=>({date:'2025-01-0'+(i+1),totalTokens:i}));
  const draw=fixture('UsageHeatmap',{dailySeries});
  const cells=()=>nodes(draw()).filter(n=>n.type==='button').map(n=>n.props);
  const rect={getBoundingClientRect:()=>({top:0,left:0,width:400,bottom:400})};
  const children=dailySeries.map((_,i)=>({...rect,closest:()=>rect,focus(){cells()[i].onFocus({currentTarget:this});}}));
  children[8].focus();
  let prevented=0,stopped=0;
  const press=key=>cells().find(c=>c.tabIndex===0).onKeyDown({key,currentTarget:{parentElement:{children}},preventDefault(){prevented++;},stopPropagation(){stopped++;}});
  press('ArrowLeft'); press('ArrowUp');
  assert.equal(cells().filter(c=>c.tabIndex===0).length,1);
  assert.equal(cells()[0].tabIndex,0);
  press('Escape'); press('Escape');
  assert.deepEqual([prevented,stopped],[3,1]);
});

test('template preview applies one chosen section to one employee and preserves other custom text byte-for-byte',async()=>{
  const calls=[];
  const template={key:'writer',prompt:'【岗位】\n通用岗位\n\n【群聊协作】\n改用正式委派'};
  const before='【岗位】\n保留我的定制要求。\n\n【群聊协作】\n旧交接规则';
  const data={employees:['a','b'].map(id=>({id,name:id,templateKey:'writer'}))};
  const draw=fixture('TemplateDefaultsForm',{template,data,mutate:(_channel,payload)=>calls.push(plain(payload)),onClose(){}},
    async()=>({matched:data.employees.map(row=>({...row,persona:{before,changed:true,beforeLength:before.length,afterLength:template.prompt.length}}))}));
  await find(draw(),node=>node.props?.role==='switch').props.onChange({target:{checked:true}});
  const preview=find(draw(),node=>node.props?.matched);
  const boxes=nodes(preview.type(preview.props)).filter(node=>node.props?.type==='checkbox');
  assert.equal(boxes.length,4);
  boxes[1].props.onChange();
  await find(draw(),node=>node.type==='form').props.submit();
  assert.deepEqual(calls[0].syncEmployees,[{id:'a',before,persona:before.replace('旧交接规则','改用正式委派')}]);
});

test('U-142 · chat file actions require the originating message and do not turn other plain filenames into links',()=>{
  const target={kind:'project-file',relPath:'deliverables/报告.md',name:'报告.md'};
  const opened=[];
  const references={match:()=>({target,label:target.name}),open:value=>opened.push(plain(value))};
  for (const [role,text,deliveryPaths,linked] of [
    ['user','请检查 报告.md',[],false],['assistant','早期 报告.md',[],false],
    ['assistant','已交付 报告.md',[target.relPath],true],
    // A checked empty list means the file was missing or denied. Only older messages lack the check.
    ['assistant','请查看 `deliverables/报告.md`',[],false],
    ['assistant','请查看 `deliverables/报告.md`',undefined,true],
  ]) {
    const message={messageId:'original',roomId:'room',authorPrincipalId:role==='assistant'?'local:author':'local-owner:owner',role,text,deliveryPaths};
    const tree=fixture('Message',{message,data:{employees:[]},references})();
    const actions=find(tree,node=>node.props?.actions?.match)?.props.actions;
    assert.equal(Boolean(actions.match(target.name,0)),linked);
    if (linked) actions.open(target);
  }
  assert.deepEqual(opened,[{...target,messageId:'original'},{...target,messageId:'original'}]);
});
