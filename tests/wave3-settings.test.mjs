import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { searchSettings, highlightSetting, rankedMatches, officeSections } from '../apps/desktop/settings-search.js';
import { usageCalendar } from '../packages/shared/usage-calendar.js';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createDesktopService, DESKTOP_ACTOR } from '../electron/desktop-service.mjs';
import { DESKTOP_SCHEMAS, validateSchema } from '../electron/ipc-router.mjs';

const bundle = await build({ stdin: { contents: `
  export { McpCard } from './apps/desktop/McpPanel.jsx';
  export { HelperModels, OperationsPanel } from './apps/desktop/OperationsPanel.jsx';
  export { DeviceDiagnostics } from './apps/desktop/PartnerPanel.jsx';
  export { default as KnowledgePanel, SearchDiagnostics } from './apps/desktop/KnowledgePanel.jsx';
  export { default as MeetingSettings } from './apps/desktop/MeetingSettings.jsx';
  export { default as Settings } from './apps/desktop/Settings.jsx';
  export { default as Connections } from './apps/desktop/Connections.jsx';
  export { usageInsight } from './apps/desktop/UsagePanel.jsx';
  export { preview } from './apps/desktop/api.js';
`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle: true, write: false, platform:'node', format:'cjs', packages:'external', jsx:'automatic' });

function mount(name, invoke, props = {}) {
  const require = createRequire(import.meta.url), hooks = [], effects = [], layouts = [], listeners = {}, module = { exports:{} };
  let index = 0;
  function useState(initial) {
    const i = index++;
    if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial;
    return [hooks[i], next => hooks[i] = typeof next === 'function' ? next(hooks[i]) : next];
  }
  const react = { ...require('react'), useState, useRef:value => useState({current:value})[0], useEffect:fn => effects.push(fn), useLayoutEffect:fn => layouts.push(fn), useId:()=> 'test', useCallback:fn => fn };
  const window = { crewlink:{invoke, onEvent: fn => { listeners.event = fn; }}, addEventListener:(key, fn) => listeners[key] = fn, removeEventListener:key => delete listeners[key] };
  runInNewContext(bundle.outputFiles[0].text, { module, exports:module.exports, require:id => id === 'react' ? react : require(id), window, console, atob, TextDecoder });
  const { preview, usageInsight } = module.exports;
  const draw = () => {
    index = 0;
    return module.exports[name]({ data:preview, preferences:preview.preferences, ...props });
  };
  return { draw, effects, layouts, listeners, usageInsight };
}
const flatten = node => !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(flatten)];
const find = (tree, predicate) => flatten(tree).find(predicate);
const textContent = node => Array.isArray(node) ? node.map(textContent).join('') :
  node?.props ? textContent(node.props.children) : typeof node === 'string' || typeof node === 'number' ? String(node) : '';
const afterLoad = async panel => {
  panel.draw();
  panel.effects.forEach(effect => effect());
  await new Promise(resolve => setImmediate(resolve));
};

test('U-192 · MCP 区分仅保存与启用，切换已有服务不提交未保存的密钥', async () => {
  const entry = { id:'example', title:'示例', summary:'不应常驻的文字', fields:[{ key:'TOKEN', label:'凭据', secret:true, required:true }] };
  const calls = [], props = {entry, refresh:async()=>{}};
  const {draw} = mount('McpCard', async (channel,payload) => calls.push([channel,structuredClone(payload)]), props);
  const form = () => find(draw(), node => node.type?.name === 'Form');
  const toggle = () => find(draw(), node => node.props?.role === 'switch');
  assert.doesNotMatch(textContent(draw()), /不应常驻的文字/);
  find(draw(), node => node.props?.children === '配置').props.onClick();
  assert.equal(toggle(), undefined);
  const field = () => find(form(), node => node.type?.name === 'Field').props;
  assert.equal(field().required, true);
  field().onChange({target:{value:'draft'}});
  const secondary = form().props.footerStart.props;
  assert.equal(secondary.children, '仅保存');
  assert.equal(secondary.type, 'submit');
  await form().props.submit(new Map([[secondary.name,secondary.value]]));
  assert.deepEqual(calls.pop(),['mcp:save',{id:'example',values:{TOKEN:'draft'},enabled:false}]);
  field().onChange({target:{value:'enabled-draft'}});
  assert.equal(form().props.label,'保存并启用');
  await form().props.submit(new Map());
  assert.equal(calls.pop()[1].enabled,true);
  props.connection = { enabled:false, configuredFields:['TOKEN'] };
  assert.equal(field().required,false);
  field().onChange({target:{value:'unsaved'}});
  await toggle().props.onChange();
  assert.deepEqual(calls.pop(),['mcp:save',{id:'example',values:{},enabled:true}]);
  assert.equal(field().value,'unsaved');
  await form().props.submit(new Map());
  assert.equal(calls.pop()[1].enabled,false);
  props.connection = {enabled:true,transport:'stdio'};
  props.entry = { id:'import-example', title:'导入项', fields:[] };
  const imported = mount('McpCard', async()=>{}, props).draw();
  assert.ok(find(imported,n=>n.props?.role==='switch').props.checked);
  assert.ok(find(imported,n=>n.type?.name==='InfoTip' && n.props.text.includes('本机程序')));
  assert.equal(find(imported,n=>n.props?.children==='配置'),undefined);
});

test('U-195 · 按员工配置默认折叠，摘要随个别员工启停更新，停用员工仍可清除旧配置', async () => {
  const model={providerAccountId:'a',modelId:'b'};
  const employees = ['甲','乙','丙'].map((name,i)=>({name,id:name,status:i===2?'inactive':'active'}));
  const rows=employees.map(({id})=>({employeeId:id,model:id==='乙'?null:model}));
  const calls=[];
  const panel=mount('HelperModels',async (channel,payload)=>{
    if (channel==='discussion:helpers') return rows;
    if (channel==='discussion:configure') { calls.push(structuredClone(payload)); return payload; }
    if (channel==='operations:device') return {helpersEnabled:true};
  },{data:{employees,providerAccounts:[]}});
  await afterLoad(panel);
  const disclosure=()=>find(panel.draw(),n=>n.type==='details');
  const summary=()=>textContent(find(disclosure(),n=>n.type==='summary'));
  assert.ok(!disclosure().props.open);
  assert.equal(summary(),'按员工配置 · 已启用 1 位 / 在职 2 位');
  assert.equal(find(disclosure(),n=>n.props?.label==='丙的副手模型'),undefined);
  await find(disclosure(),n=>n.props?.label==='乙的副手模型').props.onChange(model);
  assert.deepEqual(calls,[{employeeId:'乙',model}]);
  assert.equal(summary(),'按员工配置 · 已启用 2 位 / 在职 2 位');
  const stopped=find(disclosure(),n=>n.key==='丙');
  await find(stopped,n=>n.props?.children==='停用').props.onClick();
  assert.deepEqual(calls.at(-1),{employeeId:'丙',model:null});
});

test('U-195 · 副手配置延迟或失败不显示零位，重试后才展示真实空列表', async () => {
  const pending = Promise.withResolvers();
  let requests = 0, enabled = true;
  const panel = mount('HelperModels', async (channel,payload) => {
    if (channel === 'discussion:helpers') return requests++ ? [] : pending.promise;
    if (channel === 'operations:configure') enabled = payload.helpersEnabled;
    if (channel === 'operations:device') return {helpersEnabled:enabled};
  });
  await afterLoad(panel);
  const body = () => textContent(panel.draw());
  const toggle = () => find(panel.draw(),node=>node.props?.role==='switch').props;
  assert.match(body(),/按员工配置 · 读取中/);
  assert.doesNotMatch(body(),/0 位|暂无可分派/);
  await toggle().onChange({target:{checked:false}});
  assert.equal(toggle().checked,false);
  pending.reject(Error('unavailable'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(body(),/按员工配置 · 读取失败/);
  assert.doesNotMatch(body(),/0 位|暂无可分派/);
  await find(panel.draw(),node=>node.props?.children==='重新读取员工配置').props.onClick();
  assert.match(body(),/已配置 0 位 \/ 共 0 位.*暂无可分派的员工/);
});

test('U-199 · 云端音频隐私提示与语音转文字方式同行，切换本机保留可发现的说明', async () => {
  const panel=mount('MeetingSettings',async()=>({engine:'cloud',language:'zh',model:'test',baseUrl:''}));
  const draw=()=>find(panel.draw(),n=>n.type?.name==='TranscriptionSettings').type();
  draw(); panel.effects[0]();
  await new Promise(resolve=>setImmediate(resolve));
  for (const engine of ['cloud','local']) {
    const row=find(draw(),n=>n.props?.className==='setting-row' && find(n,c=>c.props?.id==='asr-engine'));
    const tip=find(row,n=>n.type?.name==='InfoTip');
    assert.match(tip.props.text,/音频分段将发送.*暂存本机.*清除/);
    assert.doesNotMatch(textContent(draw()),/音频分段将发送/);
    assert.equal(Boolean(find(draw(),n=>n.props?.id==='asr-key')),engine==='cloud');
    find(row,n=>n.props?.id==='asr-engine').props.onChange('local');
  }
});

test('U-200 · 运行记录的筛选、诊断和明细同属默认收起区域，搜索后可定位展开', async () => {
  const rows = [{id:'row',time:0,kind:'model',action:'run',status:'failed',level:'error',risk:'high'}];
  const panel = mount('OperationsPanel', async channel => channel==='operations:query'?rows:channel==='operations:device'?{}:[]);
  await afterLoad(panel);
  const tree=panel.draw();
  const details=find(tree,n=>n.type==='details' && find(n,v=>v.props?.['data-setting-id']==='audit'));
  assert.ok(!details.props.open);
  assert.equal(textContent(find(details,n=>n.type==='summary')),'运行记录 · 最近 1 条');
  for (const kind of ['audit-filter','audit-entry']) {
    const rowsOf = item => flatten(item).filter(n=>n.props?.className?.includes(kind));
    assert.equal(rowsOf(tree).length,1);
    assert.equal(rowsOf(details).length,1);
  }
  assert.match(textContent(details),/复制诊断摘要.*高风险.*模型请求/);
  assert.equal(searchSettings('运行记录')[0].label,'运行与操作记录');
  const disclosure={open:false};
  const target = {closest:()=>disclosure,classList:{add(){},remove(){}},scrollIntoView(){}};
  const clear=highlightSetting({querySelector:selector=>selector.startsWith('h3')?{dataset:{settingId:'运行与操作记录'}}:selector==='[data-setting-id="audit"]'?target:null},'运行记录');
  assert.ok(disclosure.open);
  clear();
});

test('U-200 · 日志与授权独立加载，切筛选清除旧结果并忽略晚到的响应', async () => {
  const pending = Promise.withResolvers(), delayed = Promise.withResolvers();
  let grants = [{id:'g',scope:'approve_project',projectId:'p'}];
  const panel = mount('OperationsPanel',async (channel,filters) => {
    if (channel === 'operations:device') return {lightMode:true};
    if (channel === 'approval:listGrants') {
      if (!grants) throw Error('unavailable');
      return grants;
    }
    if (channel === 'operations:query') {
      if (!filters.risk) return pending.promise;
      if (filters.risk==='low') return delayed.promise;
      if (filters.risk==='medium') throw Error('unavailable');
      return [];
    }
  });
  await afterLoad(panel);
  const text = () => textContent(panel.draw());
  const active = () => find(panel.draw(),n=>n.type?.name==='ActiveGrants').props;
  const updateFilter = async value => {
    find(panel.draw(),n=>n.props?.['aria-label']==='风险').props.onChange(value);
    panel.effects.length = 0;
    assert.match(text(),/运行记录 · 读取中/);
    assert.doesNotMatch(text(),/旧记录|最近 0 条|暂无符合条件/);
    panel.effects[1]();
    await new Promise(resolve=>setImmediate(resolve));
  };
  assert.match(text(),/运行记录 · 读取中/);
  assert.equal(active().grants.length,1);
  assert.equal(active().busy,false);
  assert.equal(find(panel.draw(),n=>n.props?.id==='operation-lightMode').props.checked,true);
  const row = {id:'old',time:0,risk:'high',target:'旧记录'};
  pending.resolve([row]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(text(),/最近 1 条.*旧记录/);
  await updateFilter('low');
  await updateFilter('medium');
  delayed.resolve([row]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(text(),/运行记录 · 读取失败/);
  assert.doesNotMatch(text(),/旧记录|最近 0 条|暂无符合条件/);
  assert.equal(active().grants.length,1);
  grants = null;
  await updateFilter('high');
  assert.match(text(),/最近 0 条.*暂无符合条件/);
  assert.match(text(),/授权列表刷新失败/);
  assert.equal(active().grants,null);
  const metrics = find(panel.draw(),n=>n.type?.name==='SettingsMetrics');
  assert.equal(metrics.props.items.at(-1)[1],undefined);
});

test('U-191 · 未开放的 IM 不出现在导航、搜索或旧入口，仍能定位沟通规则', () => {
  for (const term of ['外部 IM', '飞书', '钉钉', 'Telegram']) assert.deepEqual(searchSettings(term), []);
  const { draw } = mount('Settings', undefined, {initialSection:'外部 IM 链接'});
  assert.equal(find(draw(), node => node.type === 'h3').props.children, '模型与用量');
  assert.equal(rankedMatches(officeSections,'沟通与表达')[0].label, '记忆知识库');
});

test('设置关键词筛选后直接切换页面，命令面板可指定初始页', () => {
  const { draw } = mount('Settings', undefined, {initialSection:'用量统计'});
  const heading = () => find(draw(), node => node.type === 'h3').props.children;
  assert.equal(heading(), '模型与用量');
  assert.ok(find(draw(), node => node.props?.['data-setting-id'] === 'usage'));
  for (const [term,label] of [['语音识别','会议与语音'], ['纪要','会议与语音'], ['项目背景','记忆知识库'], ['模板分享','模板分享'], ['技能','技能'], ['计划任务','定时任务']]) {
    assert.deepEqual(searchSettings(term), []);
    assert.equal(rankedMatches(officeSections, term)[0].label, label);
  }
  for (const [term, label] of [['主题','通用与更新'], ['代理','网络与更新源'], ['审批','运行与操作记录'], ['模型','模型与用量'], ['备份','公司与迁移'], ['MCP','MCP 与工具权限'], ['头像','个人资料'], ['个人资料','个人资料'], ['副手模型','运行与操作记录'], ['会话压缩','运行与操作记录'], ['回退','运行与操作记录'], ['向量','运行与操作记录'], ['设备指纹','网络与更新源'], ['回答深度','模型与用量'], ['后台消息提醒','通用与更新'], ['持续授权','运行与操作记录']]) {
    find(draw(), node => node.props?.['aria-label'] === '搜索设置').props.onChange({target:{value:term}});
    if (label === '个人资料') {
      const modal = find(draw(), node => node.props?.title === label);
      assert.ok(find(modal, node => node.type?.name === 'ProfileSettings'));
      modal.props.onClose();
      assert.equal(heading(), 'MCP 与工具权限');
    } else assert.equal(heading(), label);
    assert.equal(searchSettings(term)[0].label, label);
  }
  assert.deepEqual(searchSettings('不存在的关键词'), []);
});

test('通用设置仅在命中问题时展示相应操作路径，清空后恢复', () => {
  const { draw } = mount('Settings', undefined, {initialSection:'通用与关于'});
  const shortcuts = find(draw(), node => node.type === 'details' && find(node, child => child.type === 'summary' && child.props.children === '快捷键'));
  assert.ok(shortcuts && !shortcuts.props.open);
  assert.equal(flatten(shortcuts).filter(node => node.type === 'kbd').length, 5);
  const help = () => flatten(draw()).filter(node => node.props?.className === 'settings-help').map(node => node.props.children);
  const search = value => find(draw(), node => node.props?.['aria-label'] === '搜索设置').props.onChange({target:{value}});
  assert.deepEqual(help(), []);
  search('插话');
  assert.equal(help().length, 1);
  assert.match(help()[0], /立即引导.*继续发送/);
  search('群权限');
  assert.deepEqual(help(), []);
  assert.ok(find(draw(), node => node.props?.children === '暂无项目群'));
  search('');
  assert.deepEqual(help(), []);
  assert.equal(find(draw(), node => node.props?.children === '暂无项目群'), undefined);
});

test('群权限搜索区分本方权限上限与外部授权，按项目编号打开对应入口', () => {
  const project = { status:'active', ownerPrincipalId:'local-owner:owner', name:'交付' };
  const data = { userProfile:{}, projects:[
    { ...project, id:'a', sandboxLimit:'read_only' },
    { ...project, id:'b', sandboxLimit:'workspace_write', allowAutoReview:false },
    { ...project, id:'c' },
    { ...project, id:'d', joinedLinkId:'invitation', sandboxLimit:'read_only' },
    { ...project, id:'e', joinedLinkId:'missing' },
    { ...project, id:'f', status:'archived' },
  ], joinedLinks:[{id:'invitation',accessLevel:'participate'}] };
  const opened = [];
  const {draw} = mount('Settings', undefined, {data, initialSection:'通用与关于',onOpenProject:id=>opened.push(id)});
  const search = value => find(draw(), node => node.props?.['aria-label'] === '搜索设置').props.onChange({target:{value}});
  const rows = () => flatten(draw()).filter(node => node.props?.className === 'setting-row' && find(node, child=>child.type==='p') && node.key);
  assert.equal(rows().length,0);
  search('群权限');
  assert.deepEqual(rows().map(row=>find(row,node=>node.type==='p').props.children), [
    '只读','项目文件夹可写 · 禁用智能把关','按员工权限',
    '外部授权 · 协同成员','外部授权 · 未获取',
  ]);
  const actions = rows().map(row=>find(row,node=>node.type==='button').props);
  assert.deepEqual(actions.map(action=>action.children),['项目设置','项目设置','项目设置','群详情','群详情']);
  actions.forEach(action=>action.onClick());
  assert.deepEqual(opened,['a','b','c','d','e']);
  search('插话');
  assert.equal(rows().length,0);
});

test('定位设置行，高亮在一秒后清除', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const classes = new Set();
  let scrolled = false;
  const row = { textContent:'主题', closest:()=>null, classList:{ add:value => classes.add(value), remove:value => classes.delete(value) }, scrollIntoView:()=>{scrolled = true;} };
  highlightSetting({ querySelectorAll:()=>[row] }, '主题');
  assert.ok(scrolled && classes.has('settings-match'));
  t.mock.timers.tick(1000);
  assert.equal(classes.size, 0);
});

test('用量摘要仅匹配当前范围，按连续自然日计算环比', () => {
  const { usageInsight } = mount('Settings');
  const usage = { range:'7d', totals:{totalTokens:315000}, byEmployee:[{employeeId:'e',name:'林知夏',totalTokens:315000}] };
  assert.equal(usageInsight(usage, 'today'), '');
  assert.equal(usageInsight(usage, '7d'), '近 7 天 · 用量最高 林知夏 100.0%');
  usage.dailySeries = usageCalendar().slice(-14).map((day, i) => ({...day, totalTokens:i < 7 ? 30000 : 45000}));
  assert.match(usageInsight(usage, '7d'), /较前 7 天 \+50%/);
  usage.dailySeries.shift();
  assert.doesNotMatch(usageInsight(usage, '7d'), /较前/);
  usage.totals.totalTokens = 0;
  assert.equal(usageInsight(usage, '7d'), '');
});

test('打开与重新聚焦联结时检查剪贴板，用户点击前不会加入', async () => {
  let result = null;
  const calls = [], rooms = [];
  const { draw, effects, listeners } = mount('Connections', async (channel, payload) => {
    if (channel === 'link:previewInvite') {
      assert.deepEqual(structuredClone(payload),{ digest:result.digest });
      return { kind:'project_group', label:result.label, accessLevel:'read_only', members:[] };
    }
    assert.equal(channel, 'clipboard:inspectInvite');
    if (!result) throw Error('clipboard unavailable');
    return result;
  }, {mutate:async (channel,payload) => { calls.push([channel,structuredClone(payload)]); return {kind:'project_group', roomId:'p'}; }, openRoom:room=>rooms.push(room.projectId)});
  const banner = () => find(draw(), node => node.props?.className === 'invite-detected');
  assert.equal(banner(), undefined);
  const cleanup = effects[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(banner(), undefined);
  result = { label:'设计项目', digest:'a'.repeat(64) };
  await listeners.focus();
  const detected = banner();
  assert.ok(detected);
  assert.equal(calls.length, 0);
  await find(detected, node => node.type === 'button').props.onClick();
  assert.deepEqual(calls, []);
  const preview = () => find(draw(), node => node.props?.invite?.kind === 'project_group');
  assert.equal(preview().props.selected.length,0);
  preview().props.onChange(['steward']);
  await preview().props.onJoin();
  assert.deepEqual(calls, [['link:joinClipboard',{digest:result.digest,broughtEmployeeIds:['steward']}]]);
  assert.deepEqual(rooms,['p']);
  cleanup();
  assert.equal(listeners.focus, undefined);
});

test('邀请预览只返回名称和摘要，拒绝任意剪贴板内容和点击前调换的联结码', async t => {
  let text = 'private text';
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-clipboard-'));
  const runtime = createCrewLinkRuntime({dataDir});
  const service = createDesktopService({runtime, dataDir, readClipboardText:()=>text});
  t.after(async () => { service.close(); await runtime.close(); rmSync(dataDir, {recursive:true, force:true}); });
  const inspect = service.handlers['clipboard:inspectInvite'];
  const joinCode = service.handlers['link:joinClipboard'];
  assert.throws(() => validateSchema({text}, DESKTOP_SCHEMAS['clipboard:inspectInvite']));
  assert.throws(() => validateSchema({digest:'bad'}, DESKTOP_SCHEMAS['link:joinClipboard']));
  assert.equal(inspect(), null);
  const invite = await service.handlers['link:createInvite']({kind:'peer_dm', label:'设计伙伴'});
  text = invite.inviteCode;
  const result = inspect();
  assert.deepEqual(Object.keys(result).sort(), ['digest','label']);
  assert.equal(result.label,'设计伙伴');
  text = 'other';
  assert.throws(() => joinCode(result), {code:'link/clipboard-changed'});
  text = invite.inviteCode;
  assert.equal((await joinCode({digest:result.digest})).kind, 'peer_dm');
});

test('记忆知识库在全部项目内搜索正文，切换分类可继续筛选和确认删除', async () => {
  const calls = [];
  const entries = [
    { id:'personal', scope:'personal', title:'语气', text:'直接说结论' },
    { id:'company', scope:'company', title:'大楼', text:'一楼有前台' },
    { id:'project', scope:'project', projectId:'a', title:'交付地点', text:'一楼大厅', revision:3 },
  ];
  const { draw, effects } = mount('KnowledgePanel', async (channel, payload) => {
    calls.push([channel, payload]);
    if (channel === 'knowledge:library') return { entries, indexed:1, indexable:2, bundled:true };
  }, { data:{ projects:[{ id:'a', name:'新项目' }] } });
  draw();
  effects[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(find(draw(), n=>n.props?.['data-setting-id']==='embedding'),undefined);
  const shown = () => flatten(draw()).filter(node => node.type === 'article').map(node => node.key);
  assert.deepEqual(shown(), ['personal', 'company', 'project']);
  find(draw(), node => node.props?.['aria-label'] === '搜索记忆').props.onChange({ target:{value:'一楼'} });
  assert.deepEqual(shown(), ['company', 'project']);
  find(draw(), node => node.type === 'button' && node.props.children[0] === '项目背景').props.onClick();
  assert.deepEqual(shown(), ['project']);
  const click = text => find(draw(), node => node.type === 'button' && node.props.children === text).props.onClick();
  click('编辑');
  assert.equal(find(draw(), node => node.props?.entry?.id === 'project').props.entry.text, '一楼大厅');
  find(draw(), node => node.props?.entry?.id === 'project').props.onCancel();
  click('删除');
  await click('确认删除');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), ['knowledge:forget', {entryId:'project', expectedRevision:3}]);
});

test('U-117 · 行内编辑可移动或复制，刷新后保留关键词、项目筛选和编辑前滚动位置', async () => {
  for (const action of ['分类', '所属项目', '复制到项目', '保存修改']) {
    const source = { id:'original', revision:3, scope:'project', projectId:'a', title:'验收地点', text:'一楼大厅' };
    const sibling = { ...source, id:'sibling', title:'验收时间' };
    const entries = [sibling, source];
    let sent;
    const { draw, effects, layouts } = mount('KnowledgePanel', async (channel, payload) => {
      if (channel === 'knowledge:library') return { entries:[...entries] };
      assert.equal(channel, 'knowledge:save');
      sent = JSON.parse(JSON.stringify(payload));
      const saved = { ...sent, id:sent.copy ? 'copy' : source.id, revision:sent.copy ? 1 : 4 };
      if (!sent.copy) entries.pop();
      entries.unshift(saved);
      return saved;
    }, { data:{ projects:[{ id:'a', name:'新项目' }, { id:'b', name:'二组' }, { id:'c', name:'伙伴', joinedLinkId:'remote' }] } });
    const pane = { scrollTop:547 };
    draw().props.ref.current = { closest:() => pane, querySelector:() => ({scrollIntoView:() => { pane.scrollTop = 722; }}) };
    const refresh = async () => {
      effects[0]();
      await new Promise(resolve => setImmediate(resolve));
    };
    await refresh();
    const search = () => find(draw(), node => node.props?.['aria-label'] === '搜索记忆').props;
    const filter = () => find(draw(), node => node.props?.label === '筛选项目').props;
    search().onChange({target:{value:'  验收 '}});
    find(draw(), node => node.type === 'button' && node.props.children[0] === '项目背景').props.onClick();
    filter().onChange('a');
    const row = find(draw(), node => node.type === 'article' && node.key === source.id);
    find(row, node => node.type === 'button' && node.props.children === '编辑').props.onClick();
    const form = () => {
      const editor = find(draw(), node => node.props?.entry?.id === source.id);
      return editor.type(editor.props);
    };
    const control = name => find(form(), node => node.props?.label === name).props.children.props;
    form();
    layouts.at(-1)();
    assert.equal(pane.scrollTop, 722);
    assert.deepEqual(Array.from(control('所属项目').options, x => x.value), ['a', 'b']);
    if (action === '复制到项目') {
      find(form(), node => node.type === 'button' && node.props.children === action).props.onClick();
      assert.deepEqual(Array.from(control('目标项目').options, x => x.value), ['b']);
      assert.equal(form().props.label, '保存副本');
    } else if (action === '分类') control(action).onChange('company');
    else if (action === '所属项目') control(action).onChange('b');
    await form().props.submit(new Map([['title','验收地址'], ['text','一楼前台']]));
    draw();
    layouts.at(-1)();
    await refresh();
    assert.equal(pane.scrollTop, 547);
    assert.equal(search().value, '  验收 ');
    assert.equal(filter().value, 'a');
    const unchangedList = action === '复制到项目' || action === '保存修改';
    assert.deepEqual(flatten(draw()).filter(node => node.type === 'article').map(node => node.key),
      unchangedList ? ['sibling', 'original'] : ['sibling']);
    assert.deepEqual(sent, {
      entryId:'original', expectedRevision:3, title:'验收地址', text:'一楼前台', visibility:'internal',
      ...(action === '分类' ? { scope:'company' } : { scope:'project', projectId:action === '保存修改' ? 'a' : 'b' }),
      ...(action === '复制到项目' && { copy:true }),
    });
  }
});

test('U-117 · 编辑中自动刷新移除原条目时仍能取消，保留筛选并解除锁定', async () => {
  const row = { id:'original', revision:1, scope:'company', title:'交付地点', text:'一楼大厅' };
  let entries = [row];
  const { draw, effects } = mount('KnowledgePanel', async () => ({ entries }));
  const refresh = async () => { effects[0](); await new Promise(resolve => setImmediate(resolve)); };
  draw();
  await refresh();
  const search = () => find(draw(), node => node.props?.['aria-label'] === '搜索记忆').props;
  search().onChange({target:{value:'大厅'}});
  find(draw(), node => node.type === 'button' && node.props.children === '编辑').props.onClick();
  for (const updated of [[{ ...row, revision:2, text:'楼上' }], []]) {
    entries = updated;
    await refresh();
    assert.equal(find(draw(), node => node.props?.entry?.id === 'original').props.entry.revision, 1);
  }
  find(draw(), node => node.props?.entry?.id === 'original').props.onCancel();
  assert.equal(search().disabled, false);
  assert.equal(search().value, '大厅');
  assert.ok(find(draw(), node => node.props?.children === '没有匹配的记忆'));
});

test('高级离线搜索随检索刷新体积、索引、推理和关键词降级状态', async () => {
  const library = {entries:[],indexable:2,indexed:0,bundled:true,modelBytes:118279373};
  const {draw,effects,listeners} = mount('SearchDiagnostics', async () => ({...library}));
  draw();
  effects[1]();
  async function metrics() {
    listeners.event({contextTrace:{}});
    draw();
    effects[0]();
    await new Promise(resolve => setImmediate(resolve));
    return textContent(draw());
  }
  assert.match(await metrics(),/112\.8 MB.*已就绪.*0 \/ 2/);
  Object.assign(library,{loaded:true,indexed:1});
  assert.match(await metrics(),/使用中.*1 \/ 2/);
  assert.match(find(draw(),node=>node.type?.name==='InfoTip').props.text,/不含固定规则/);
  Object.assign(library,{loaded:false,failed:true});
  assert.match(await metrics(),/暂不可用.*关键词/);
});

test('设备排查仅在高级页显示完整编号，更换名片须二次确认并传原编号', async () => {
  const nodeId='a'.repeat(64), peer='b'.repeat(64), calls=[];
  const panel=mount('DeviceDiagnostics', async (channel,payload)=>{
    calls.push([channel,payload]);
    return {nodeId,links:[{id:'peer',label:'同事',nodeId:peer}]};
  }, {refresh:async()=>{}});
  await afterLoad(panel);
  assert.ok(textContent(panel.draw()).includes(nodeId) && textContent(panel.draw()).includes(peer));
  const click=label=>find(panel.draw(),n=>n.props?.children===label).props.onClick();
  click('更换我的名片');
  assert.equal(calls.length,1);
  await click('确认更换');
  assert.deepEqual(structuredClone(calls[1]),['partner:rotate',{nodeId}]);
  const normal=mount('Connections',async()=>{}, {data:{nodeIdentity:{nodeId},joinedLinks:[],outgoingLinks:[]}});
  assert.doesNotMatch(textContent(normal.draw()),/[a-f0-9]{64}|名片编号|设备指纹/);
});

test('会议纪要格式编辑区保存自定义内容并恢复默认两段式', async () => {
  const preferences = {}, savePreferences = async patch => Object.assign(preferences, patch);
  const { draw } = mount('MeetingSettings', async () => {}, { preferences, savePreferences });
  const editor = () => find(draw(), n => n.type === 'textarea').props;
  const click = text => find(draw(), n => n.type === 'button' && n.props.children === text).props.onClick();
  assert.match(editor().value, /一、会议摘要[\s\S]*二、重点内容/);
  editor().onChange({target:{value:'  会议成果与后续安排  '}});
  await click('保存纪要格式');
  assert.equal(preferences.meetingMinutesFormat, '会议成果与后续安排');
  await click('恢复默认');
  assert.equal(preferences.meetingMinutesFormat, '');
  assert.match(editor().value, /一、会议摘要[\s\S]*二、重点内容/);
});

test('U-179 · 内置记忆在原列表中编辑、停用、启用或恢复，不提供删除和对外共享', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-communication-ui-'));
  const runtime = createCrewLinkRuntime({dataDir, localSkillDirs:[]});
  const service = createDesktopService({runtime, dataDir});
  t.after(async () => { service.close(); await runtime.close(); rmSync(dataDir, {recursive:true, force:true}); });
  const handlers = service.handlers;
  const {draw, effects} = mount('KnowledgePanel', async (name, payload={}) => handlers[name](validateSchema(structuredClone(payload), DESKTOP_SCHEMAS[name])));
  const refresh = async () => {
    effects.length = 0;
    draw();
    effects[0]();
    await new Promise(resolve => setImmediate(resolve));
  };
  const row = () => find(draw(), node => node.type==='article');
  const action = label => find(row(), node => node.type==='button' && node.props.children===label);
  const current = () => handlers['knowledge:library']().entries[0];
  await refresh();
  const original = current();
  assert.equal(row().key, original.id);
  assert.equal(action('删除'), undefined);
  await action('停用').props.onClick();
  assert.equal(current().enabled,false);
  await refresh();
  await action('启用').props.onClick();
  assert.equal(current().enabled,true);
  await refresh();
  action('编辑').props.onClick();
  const editor = find(draw(), node => node.props?.entry?.id === original.id);
  const form = editor.type(editor.props);
  assert.equal(find(form,node=>node.props?.label==='可见范围'),undefined);
  const fields = new Map([['title','办公沟通习惯'],['text','要点按紧急程度排序。']]);
  await form.props.submit(fields);
  assert.equal(current().text,fields.get('text'));
  await refresh();
  await action('恢复默认').props.onClick();
  assert.equal(current().text,original.text);
  assert.equal(current().title,original.title);
});

test('U-205 · 知识库开关、来源筛选、行内编辑、升格及删除经实际路由回读，整理中可关闭', async t => {
  const dataDir = mkdtempSync(join(tmpdir(),'crewlink-auto-memory-ui-'));
  const runtime = createCrewLinkRuntime({dataDir,localSkillDirs:[]});
  const service = createDesktopService({runtime,dataDir});
  t.after(async () => { service.close(); await runtime.close(); rmSync(dataDir,{recursive:true,force:true}); });
  const handlers = service.handlers, library = handlers['knowledge:library'];
  const run = Promise.withResolvers();
  const {draw, effects, listeners} = mount('KnowledgePanel', async (name, payload={}) => {
    const input = validateSchema(structuredClone(payload), DESKTOP_SCHEMAS[name]);
    if (name === 'knowledge:organize') return run.promise;
    return handlers[name](input);
  }, {data:{projects:[{id:'sales',name:'内部项目'}]}});
  const refresh = async () => {
    effects.length = 0;
    draw();
    effects[0]();
    await new Promise(resolve=>setImmediate(resolve));
  };
  const toggle = () => find(draw(), node=>node.props?.role==='switch').props;
  const action = (label, tree=draw()) => find(tree,node=>node.type==='button' && textContent(node)===label)?.props;
  const rows = () => flatten(draw()).filter(node=>node.type==='article');
  const current = id => library().entries.find(row=>row.id===id);
  await refresh();
  effects[1]();
  assert.equal(toggle().checked,true);
  assert.match(find(draw(),node=>node.props?.label==='自动记忆说明').props.text,/15 分钟.*脱敏.*7 天.*关闭/);
  assert.doesNotMatch(textContent(draw()), /15 分钟|脱敏/);
  const pending = action('立即整理近期会话').onClick();
  assert.equal(toggle().disabled,false);
  await toggle().onChange({target:{checked:false}});
  assert.equal(library().autoMemory.enabled,false);
  assert.equal(toggle().checked,false);
  run.resolve({processed:0,changed:0,skipped:'disabled'});
  await pending;
  assert.equal(action('立即整理近期会话').disabled,true);
  runtime.knowledge.configureAutoMemory({enabled:true}, DESKTOP_ACTOR);
  listeners.event({type:'tool_end',toolName:'crewlink_update_auto_memory'});
  await refresh();
  assert.equal(toggle().checked,true);
  const batch = {roomId:'private:local-owner:owner:steward',roomName:'销售统筹'};
  const [first,second] = runtime.knowledge.mergeAuto({...batch,entries:[
    {scope:'company',title:'退货窗口',text:'每周三受理退货。'},
    {scope:'personal',title:'月报顺序',text:'先列利润。'},
  ]},DESKTOP_ACTOR);
  listeners.event({type:'knowledge_changed'});
  await refresh();
  action('自动记忆2').onClick();
  assert.equal(rows().length,2);
  assert.equal(action('新增记忆'),undefined);
  const search = value => find(draw(), node=>node.props?.['aria-label']==='搜索记忆').props.onChange({target:{value}});
  search('销售统筹');
  assert.equal(rows().length,2);
  search('退货');
  assert.equal(rows().length,1);
  assert.match(textContent(rows()[0]), /自动记事.*来自 销售统筹/);
  action('编辑').onClick();
  const editor = find(draw(), node=>node.props?.entry?.id===first.id);
  const form = editor.type(editor.props);
  assert.doesNotMatch(textContent(form), /复制到项目|可见范围|分类/);
  await form.props.submit(new Map([['title',first.title],['text','每周二受理退货。']]));
  assert.equal(current(first.id).text,'每周二受理退货。');
  assert.equal(current(first.id).source,'auto');
  await action('转为永久规则').onClick();
  await refresh();
  assert.equal(rows().length,0);
  assert.equal(current(first.id).source,'manual');
  assert.equal(current(first.id).permanent,true);
  search('');
  action('删除').onClick();
  assert.ok(current(second.id));
  await action('确认删除').onClick();
  assert.equal(current(second.id),undefined);
  assert.ok(current(first.id));
  assert.ok(library().entries.some(entry=>entry.builtinKey==='communication'));
});
