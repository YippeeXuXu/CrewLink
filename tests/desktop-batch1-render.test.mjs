import test from 'node:test';
import { messageRhythm } from '../apps/desktop/chat-state.js';
import { formatShortTime } from '../apps/desktop/presentation.js';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

async function renderer(extra = {}) {
  const result = await build({ stdin: { contents: `
    import React from 'react'; import { renderToStaticMarkup as render } from 'react-dom/server';
    import SidebarRooms from './apps/desktop/SidebarRooms.jsx';
    import { AccountCard } from './apps/desktop/ModelSettings.jsx';
    import PixelAvatar, { AVATAR_PRESETS, prepareAvatar } from './apps/desktop/components/PixelAvatar.jsx';
    import ChatPane, { usePendingConfirmations } from './apps/desktop/ChatPane.jsx';
    import MessageSelection, { selectionText, forwardDestinations } from './apps/desktop/MessageSelection.jsx';
    import DiscussionPanel from './apps/desktop/DiscussionPanel.jsx';
    import { copyPlainMessage, messageActions } from './apps/desktop/DeliveryMessage.jsx';
    import { Message, TraceContent } from './apps/desktop/ChatParts.jsx';
    import { preview } from './apps/desktop/api.js';
    export const sidebar = (pins = []) => render(<SidebarRooms data={{ ...preview, employees: [...preview.employees, ...Array.from({ length: 500 }, (_, i) => ({ id: 'employee-' + i, name: '员工' + i, status: 'active' }))], projects: [{ id: 'project', name: '项目', members: [] }], peerDms: [{ id: 'peer', name: '伙伴', status: 'active' }] }} selection={{ employeeId: 'steward' }} active preferences={{ pinnedRoomKeys: pins }} />);
    export const activity = props => render(<SidebarRooms data={preview} selection={{}} preferences={{}} {...props} />);
    export { Message, preview };
    export const account = () => render(<AccountCard account={{ id: 'a', vendor: 'openai', label: '供应商', enabled: true, hasApiKey: true, manualModels: ['m'], discoveredModels: [] }} presets={preview.presets} />);
    export const avatars = size => AVATAR_PRESETS.map(([avatarPreset]) => render(<PixelAvatar size={size} avatarPreset={avatarPreset} name={avatarPreset} />));
    export const custom = avatarImage => render(<PixelAvatar avatarImage={avatarImage} />);
    const employee = preview.employees[0];
    const Chat = ({ data = preview, savePreferences }) => <ChatPane data={data} selection={{ employeeId: employee.id }} employee={employee} confirmations={usePendingConfirmations(data)} savePreferences={savePreferences} />;
    export const chat = props => render(<Chat {...props} />);
    export const multi = messages => render(<MessageSelection messages={messages} data={preview} onDiscuss={()=>{}} />);
    export const discussion = messages => render(<DiscussionPanel sources={messages} messages={messages} employees={[employee]} data={preview} />);
    export { prepareAvatar, selectionText, forwardDestinations };
    export { copyPlainMessage, messageActions };
    export const message = row => render(<Message message={row} data={preview} onAction={()=>{}} onDeliveryOpen={()=>{}} />);
    export const trace = contextTrace => render(<TraceContent message={{contextTrace}} />);
    export const processView = message => render(<TraceContent message={message} />);
  `, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx' }, jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
  const module = { exports: {} };
  runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), window: {}, console, atob, btoa, ...extra });
  return module.exports;
}

test('U-162 · 聊天气泡只留交接话，点过程才看到完整送审口径', async () => {
  const r = await renderer();
  const row = {role:'assistant',authorPrincipalId:'local:steward',roomId:'g',text:'@小林 请复核通知书。',
    process:[{callId:'review-1',toolName:'delegate_work',result:{details:{employeeName:'小林'}}}],
    toolCalls:[{id:'review-1',name:'delegate_work',arguments:{kind:'review',task:'核对签字栏',materials:'原始清单',
      version:'第二稿',criteria:'落款须同页'}}]};
  const html = r.message(row);
  assert.equal(html.match(/@小林/g)?.length,1);
  assert.match(html,/过程/);
  assert.doesNotMatch(html,/委派给|原始清单|落款须同页/);
  assert.match(r.processView(row),/请同事复核 · 小林.*核对签字栏.*原始清单.*第二稿.*落款须同页/s);
});

test('U-132 · process labels distinguish previously saved resident guides from this turn’s matches', async () => {
  const r = await renderer();
  const manifest = r.trace({ items:[], entries:[
    {key:'persona',label:'工作说明',status:'skipped',reason:'本轮上下文窗口不足',text:'不应显示的工作说明'},
    {key:'attachment.a',label:'附件 1',status:'truncated',input:'ocr',tokens:32},
    {key:'project.goal',label:'项目长期目标',status:'empty'}, {key:'systemRules',label:'系统规则',status:'injected'},
  ],window:{estimatedTokens:450,contextWindow:1024,check:768,hard:900,reduced:true} });
  assert.match(manifest,/本次参考的资料.*已自动整理前文.*工作说明.*本次未使用.*图片识别.*已参考部分内容.*项目长期目标.*未设置.*系统规则.*已参考/s);
  assert.doesNotMatch(manifest,/不应显示的工作说明|窗口不足|已注入|截断|缩减阈值|硬上限|Token|450|768/);
});

test('plain copy uses native text IPC without a room ID, markup or delivery export', async () => {
  const calls = [];
  const r = await renderer({TextEncoder, window:{crewlink:{invoke:(channel, payload) => calls.push([channel,payload.text])}}});
  await r.copyPlainMessage({role:'assistant',text:'员工答复'}, null, {innerText:'错误的旧节点'});
  await r.copyPlainMessage({role:'user',text:'我的消息'});
  await r.copyPlainMessage({}, {querySelector:selector => selector === '.bubble' && {innerText:'只有气泡'}});
  await r.copyPlainMessage({text:'',attachments:[{name:'一.pdf'},{name:'二.txt'}]}, {querySelector:()=>({innerText:'附件大小'})});
  assert.deepEqual(calls, ['员工答复','我的消息','只有气泡','一.pdf、二.txt'].map(text => ['clipboard:writeText',text]));
});

test('U-166 · only business actions get cards, unmentioned local and project files stay out of chat', async () => {
  const r = await renderer();
  const draft = {toolName:'business_draft',result:{details:{draftId:'draft',name:'采购'}}};
  const row = {role:'assistant',messageId:'reply',authorPrincipalId:'local:steward',roomId:'g',text:'准备好了：`报告.md`、`附录.pdf`',process:[
    draft, draft, {toolName:'crewlink_plan_team',result:{details:{projectId:'g',projectName:'一组',status:'created_not_started'}}},
    {toolName:'crewlink_create_project',result:{details:{id:'h',name:'二组'}}},
    {toolName:'write_project_file',fileReceipt:{id:'p',name:'报告.md'},result:{details:{relPath:'报告.md'}}},
    {toolName:'create_deliverable',fileReceipt:{id:'d',name:'预算.csv'},result:{details:{relPath:'deliverables/预算.csv'}}},
    {toolName:'write_local_file',fileReceipt:{id:'f',name:'说明.txt'}},
    {toolName:'business_draft',isError:true,result:{details:{draftId:'bad',name:'失败'}}},
  ]};
  const html = r.message(row);
  assert.match(html,/业务应用草案 · 采购/);
  assert.equal(html.match(/预览并发布/g).length,1);
  assert.doesNotMatch(html,/进入项目群|项目文件|>预览<|查看附录/);
  assert.equal(html.match(/chat-action-card/g).length,1);
  assert.match(html,/aria-label="消息操作"/);
  assert.doesNotMatch(html,/说明.txt|本机文件|在访达中显示|预算.csv|message-files/);
  assert.match(html,/class="message-reference">报告.md<\/button>/);
  assert.match(r.message({...row,text:'',process:[draft]}),/预览并发布/);
  const suffix='\n\n交付文件：`deliverables/预算.csv`';
  assert.doesNotMatch(r.message({...row,text:'已确认。'+suffix}),/交付文件|预算.csv/);
  assert.equal(r.message({...row,text:'见 预算.csv。'+suffix}).match(/预算.csv/g)?.length,1);
  assert.match(r.message({...row,text:'交付文件：`deliverables/预算.csv`'}),/预算.csv/);
  assert.doesNotMatch(html,/失败/);
  assert.equal(r.messageActions({...row,authorPrincipalId:'peer:other'}).cards.length,0);
  const form = r.message({role:'user',text:'请填报\n[crewlink-form:app-1|本月任务]'});
  assert.match(form,/本月任务.*去填报/);
  assert.doesNotMatch(form,/crewlink-form/);
});

test('Batch 1 navigation opens private rooms by default; all kinds of pinned rooms stay above groups', async () => {
  const r = await renderer(), plain = r.sidebar(), pinned = r.sidebar(['employee:employee-499', 'project:project', 'peer:peer']);
  assert.doesNotMatch(plain + pinned, /room-inbox|待我处理|暂无待处理事项/);
  assert.equal((plain.match(/class="room-button"/g) ?? []).length, 502);
  assert.equal((plain.match(/class="room-group-heading" aria-expanded="false"/g) ?? []).length, 1);
  assert.equal((plain.match(/class="icon-button new-project"/g) ?? []).length, 1);
  assert.match(plain, /默认管家/); assert.match(plain, /员工499/);
  assert.equal((pinned.match(/class="room-button"/g) ?? []).length, 503);
  for (const name of ['员工499', '项目', '伙伴']) assert.ok(pinned.indexOf(`title="${name}"`) < pinned.indexOf('class="room-group-heading"'));
  assert.match(pinned, /取消置顶员工499/);
  assert.match(plain, /<span>群聊<\/span><small>1<\/small>/);
  assert.match(pinned, /<span>群聊<\/span><small>0<\/small>/);
  assert.match(plain, /<span>私聊<\/span><small>502<\/small>/);
  assert.match(pinned, /<span>私聊<\/span><small>500<\/small>/);
  for (const name of ['员工499', '项目', '伙伴']) assert.equal(pinned.split(`title="${name}"`).length - 1, 1);
  const summary = r.account();
  assert.match(summary, /class="account-summary setting-row".*供应商.*role="switch".*编辑/s);
  assert.match(summary, /aria-haspopup="dialog"/); assert.match(summary, />编辑<\/button>/); assert.doesNotMatch(summary, /个模型|OpenAI 兼容|Anthropic/); assert.match(summary, /role="switch"/);
  assert.doesNotMatch(summary, /type="password"|Base URL|account-config"|aria-expanded/);
});

test('Batch 1 avatars render ten detailed native 64 grids at 32/64/80 px and accept validated custom images', async () => {
  const r = await renderer();
  for (const size of [32,64,80]) {
    const avatars = r.avatars(size);
    assert.equal(new Set(avatars).size, 10);
    for (const markup of avatars) {
      assert.match(markup, /viewBox="0 0 64 64"/); assert.match(markup, /shape-rendering="crispEdges"/);
      assert.ok(markup.includes(`width:${size}px;height:${size}px`));
      assert.ok((markup.match(/<rect /g) ?? []).length >= 30);
      assert.doesNotMatch(markup, /transform="scale/);
      for (const match of markup.matchAll(/<rect[^>]*x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)"/g)) {
        const [x,y,w,h] = match.slice(1).map(Number); assert.ok(x + w <= 64 && y + h <= 64 && w > 0 && h > 0);
      }
    }
  }
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.match(r.custom(png), /<img/); assert.doesNotMatch(r.custom(png), /<svg/);
  assert.match(r.custom('javascript:bad'), /<svg/);
});

test('Batch 1 imported avatars are centered, cropped to 128 square, and release the bitmap on every path', async () => {
  const drawn = [], png = 'data:image/png;base64,iVBORw0KGgo=';
  let closed = 0, output = png, canvas;
  const bitmap = { width: 400, height: 200, close: () => closed++ };
  const r = await renderer({ createImageBitmap: async () => bitmap, document: { createElement: tag => { assert.equal(tag, 'canvas'); canvas = { getContext: () => ({ drawImage: (...args) => drawn.push(args) }), toDataURL: () => output }; return canvas; } } });
  assert.equal(await r.prepareAvatar({ type: 'image/png', size: 1000 }), png);
  assert.equal(canvas.width, 128); assert.equal(canvas.height, 128);
  assert.deepEqual(drawn[0].slice(1), [100,0,200,200,0,0,128,128]); assert.equal(closed, 1);
  output = 'invalid'; await assert.rejects(r.prepareAvatar({ type: 'image/png', size: 1000 })); assert.equal(closed, 2);
  await assert.rejects(r.prepareAvatar({ type: 'image/svg+xml', size: 1000 }));
  await assert.rejects(r.prepareAvatar({ type: 'image/png', size: 21 * 1024 * 1024 }));
  assert.equal(closed, 2);
});

test('composer icons keep accessible names and use one custom tooltip each', async () => {
  const r = await renderer({ window: { crewlink: { invoke() {} } } });
  const data = { ...r.preview, providerAccounts: [{ id: 'account', enabled: true, hasApiKey: true }],
    defaultModelConfig: { providerAccountId: 'account', modelId: 'model' } };
  const footer = r.chat({ data, savePreferences() {} }).split('class="composer-footer"')[1];
  const icons = footer.match(/<button\b[^>]*class="icon-button\b[^>]*>/g);
  const labels = ['更多工具', '添加附件', '添加图片', '语音输入'];
  assert.doesNotMatch(footer, /命令面板|润色提问|图片创作|会议录音与纪要|定时任务/);
  assert.match(footer, /type="file"[^>]+accept="image\/png,image\/jpeg,image\/webp,image\/gif"/);
  assert.equal(icons.length, labels.length);
  for (const label of labels) {
    const button = icons.find(tag => tag.includes(`aria-label="${label}"`));
    assert.ok(button, label);
    assert.ok(button.includes(`data-tooltip="${label}"`), label);
    assert.doesNotMatch(button, /\stitle=/);
  }
  assert.match(icons.find(tag => tag.includes('更多工具')), /aria-expanded="false"/);
  assert.match(icons.find(tag => tag.includes('语音输入')), /aria-pressed="false"/);
});

test('composer stays compact and the multi-select bar carries ordered sources to discussion, copy and forwarding', async () => {
  const r = await renderer();
  const chat = r.chat();
  assert.match(chat, /添加附件/);
  assert.doesNotMatch(chat, /单独讨论|独立讨论|另开讨论/);
  const messages = [
    { messageId: 'a', role: 'user', text: '第一条', attachments: [{ name: '报告.pdf', id: 'private-file' }] },
    { messageId: 'b', authorPrincipalId: 'local:b', text: '第二条', thinking: '内部过程' },
  ];
  const multi = r.multi(messages);
  assert.match(multi, /已选 2 条.*单独讨论.*转发.*复制.*aria-label="取消"/);
  assert.match(r.multi([]), /<button disabled=""[^>]*>.*单独讨论/);
  const discussion = r.discussion(messages);
  assert.match(discussion, /带入原消息 · 2 条/);
  assert.match(discussion, /附件 1 份/);
  const source = Object.freeze({ messageId: 'md', text: '## **发布**\n`排期`' });
  const preview = r.discussion([source]);
  assert.match(preview, /title="发布 排期"/);
  assert.match(preview, /<\/strong>发布 排期/);
  assert.doesNotMatch(preview, /##|\*\*|`排期`/);
  const employees = ['a', 'b'].map(id => ({ id, name: id, status: 'active' }));
  const data = { employees, projects: [{ id: 'p', name: '团队', status: 'active', members: [{ principalId: 'local:b' }] },
    { id: 'old', status: 'archived' }], peerDms: [{ id: 'closed', status: 'closed' }] };
  assert.equal(r.selectionText(messages, data), '我：\n第一条\n[附件] 报告.pdf\n\nb：\n第二条');
  const rooms = r.forwardDestinations(data, 'private:local-owner:owner:a');
  assert.deepEqual(Array.from(rooms, room => room.name), ['b', '团队']);
  assert.equal(rooms[1].targets.length, 0);
  assert.doesNotMatch(rooms[1].kind, /@/);
  data.peerDms.push({id:'peer1',name:'客户',status:'active'});
  assert.deepEqual(Array.from(r.forwardDestinations(data, 'private:local-owner:owner:a'), row=>row.group), ['AI 员工','群聊','真人伙伴']);
});

test('conversation times follow local calendar days across midnight and New Year', () => {
  const now = new Date(2026, 0, 1, 0, 5);
  assert.equal(formatShortTime(now.getTime(), now), '今天 00:05');
  assert.equal(formatShortTime(new Date(2025, 11, 31, 23, 58), now), '昨天 23:58');
  assert.equal(formatShortTime(new Date(2025, 11, 30, 23, 59), now), '12月30日');
});

test('compact message spacing includes exactly three minutes and never crosses sender, date or unread boundaries', () => {
  const start = new Date(2026, 11, 14, 15, 48).getTime();
  const message = { messageId: 'b', createdAt: start, authorPrincipalId: 'local:a' };
  const rhythm = (gap, patch, marker) => messageRhythm({ ...message, messageId: 'a', createdAt: start - gap, ...patch }, message, marker, start);
  assert.equal(rhythm(180000).grouped, true);
  assert.equal(rhythm(180001).grouped, false);
  assert.equal(rhythm(1, { authorPrincipalId: 'local:b' }).grouped, false);
  assert.equal(rhythm(1, {}, 'b').grouped, false);
  assert.equal(rhythm(600000).time, '');
  assert.equal(rhythm(600001).time, '今天 15:48');
  const midnight = new Date(2026, 11, 13).getTime();
  const across = now => messageRhythm({ ...message, createdAt: midnight - 1 }, { ...message, createdAt: midnight }, null, now);
  assert.equal(across(start).grouped, false);
  assert.equal(across(start).time, '昨天 00:00');
  assert.equal(across(start + 86400000).time, '12月13日 00:00');
});

test('session preview, separate mention and unread badges, section count and ordinary summary during activity', async () => {
  const r = await renderer(), id = 'private:local-owner:owner:steward';
  const props = { unread: new Map([[id, [{}, {}]]]), mentions: new Map([[id, [{}]]]),
    summaries: new Map([[id, { text: '排期已更新', createdAt: Date.now() }]]) };
  const html = r.activity(props);
  assert.match(html, /title="公司总管"/);
  assert.match(html, /排期已更新/);
  assert.match(html, /<time>\d\d:\d\d<\/time>/);
  assert.match(html, /title="@我">@/);
  assert.equal(html.match(/ui-count ui-count--accent">2</g)?.length, 2);
  const live = r.activity({ ...props, running: new Set([id]) });
  assert.match(live, /排期已更新/);
  assert.doesNotMatch(live,/正在处理…|待确认|room-pulse/);
  assert.match(r.activity({}), />公司总管</);
});

test('message menu stays in the viewport, dismisses and reports only confirmed clipboard writes', async () => {
  const require = createRequire(import.meta.url), state = [], notifications = [], writes = [];
  let cursor, mount, failed = false, focused = false;
  const react = { ...require('react'),
    useRef(value) { const i = cursor++; return state[i] ??= { current:value }; },
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = initial;
      return [state[i], value => { state[i] = value; }];
    },
    useLayoutEffect(callback) { mount = callback; },
  };
  const document = new EventTarget(), window = Object.assign(new EventTarget(), {
    getSelection: () => null, innerWidth:340, innerHeight:280,
    crewlink: { invoke: async (channel, payload) => {
      if (failed) throw Error('clipboard unavailable');
      writes.push([channel, payload.text]);
    } },
  });
  const r = await renderer({ TextEncoder, document, window, require: name => name === 'react' ? react : require(name) });
  function draw() {
    cursor = 0;
    return r.Message({ message: { role:'user', text:'原文' }, data:r.preview, notify:text=>notifications.push(text) });
  }
  const find = (node, compare) => !node?.props ? undefined : compare(node.props) ? node :
    [node.props.children].flat(Infinity).map(child => find(child, compare)).find(Boolean);
  const popup = () => find(draw(), props => props.groups);
  function open() {
    const row = draw();
    row.props.ref.current = { querySelector:()=>null, focus:()=>{ focused = true; } };
    row.props.onContextMenu({ target:{closest:()=>null}, preventDefault(){}, clientX:338, clientY:276 });
    const component = popup(), menu = component.type(component.props);
    const node = menu.props.ref.current = { style:{}, showPopover(){}, querySelector:()=>null,
      contains:()=>false, getBoundingClientRect:()=>({width:196,height:212}) };
    const cleanup = mount();
    assert.deepEqual(node.style, {left:'136px',top:'60px'});
    return { menu, cleanup };
  }
  for (const type of ['pointerdown','scroll','focusin','Escape']) {
    const {menu,cleanup} = open();
    if (type === 'Escape') {
      menu.props.onKeyDown({key:'Escape', preventDefault(){}, stopPropagation(){}});
      assert.equal(focused,true);
    } else document.dispatchEvent(new Event(type));
    assert.equal(popup(), undefined);
    cleanup();
  }
  for (failed of [false,true]) {
    const {menu,cleanup} = open();
    const copy = find(menu, props => props.role === 'menuitem' && props.children === '复制');
    const pending = copy.props.onClick();
    assert.equal(popup(), undefined);
    assert.equal(notifications.length, Number(failed));
    await pending;
    cleanup();
  }
  assert.deepEqual(writes, [['clipboard:writeText','原文']]);
  assert.deepEqual(notifications, ['已复制','复制未完成，请重试']);
});
