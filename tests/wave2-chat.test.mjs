import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { roomOf, reduceRunEvent, authorOf, quoteOf, appendAttachments, highlightedParts, mentionsOwner } from '../apps/desktop/chat-state.js';
import { messageReferences } from '../apps/desktop/message-references.js';
import { groupGrid, groupMembers } from '../apps/desktop/components/group-avatar.js';

const data = { userProfile: { displayName: '我的称呼' }, employees: [{ id: 'writer', name: '写作员工' }] };
const employeeMessage = { messageId: 'reply', roomId: 'project', role: 'assistant', authorPrincipalId: 'local:writer', text: '第一行\n第二行' };

test('run reducer keeps concurrent turns separate and ignores deltas after terminal status', () => {
  let runs = reduceRunEvent({}, { type: 'activity', runId: 'one', roomId: 'project', employeeId: 'writer', employeeName: '写作员工', phase: 'reading_files', detail: '计划书.docx' });
  runs = reduceRunEvent(runs, { type: 'text_delta', runId: 'two', roomId: 'other', delta: '另一轮' });
  const before = runs;
  runs = reduceRunEvent(runs, { type: 'text_delta', runId: 'one', delta: '最终' });
  runs = reduceRunEvent(runs, { type: 'text_delta', runId: 'one', delta: '答复' });
  runs = reduceRunEvent(runs, { type: 'thinking_delta', runId: 'one', delta: '内部分析' });
  runs = reduceRunEvent(runs, { type: 'tool_start', runId: 'one', callId: 'call', toolName: 'read_project_file' });
  runs = reduceRunEvent(runs, { type: 'tool_end', runId: 'one', callId: 'call', toolName: 'read_project_file', isError: true });
  assert.equal(before.one.text, ''); assert.equal(runs.two, before.two);
  assert.equal(runs.one.text, ''); assert.equal(runs.one.progressText, '最终答复'); assert.equal(runs.one.thinking, '内部分析\n最终答复');
  assert.equal(runs.one.employeeId, 'writer'); assert.equal(runs.one.detail, '计划书.docx');
  assert.equal(runs.one.tools.call.status, '未完成');
  for (const status of ['committed', 'failed', 'cancelled', 'outcome_unknown']) {
    const ended = reduceRunEvent(runs, { type: 'run_status', runId: 'one', status });
    assert.deepEqual(ended.one, { runId:'one', roomId:'project', status });
    assert.equal(reduceRunEvent(ended, { type: 'text_delta', runId: 'one', delta: '晚到的重复内容' }), ended);
  }
  assert.equal(reduceRunEvent(runs, { type: 'unrelated', runId: 'one' }), runs);
  for (let i = 0; i < 100; i++) runs = reduceRunEvent(runs, { type:'run_status', runId:'old-' + i, status:'committed' });
  assert.equal(Object.keys(runs).length, 34);
  assert.equal(runs.two.text, '另一轮');
});

test('room and quote helpers preserve source identity without selecting a recipient', () => {
  assert.equal(roomOf({}), 'private:local-owner:owner:steward');
  assert.equal(roomOf({ employeeId: 'writer' }), 'private:local-owner:owner:writer');
  assert.equal(roomOf({ projectId: 'group', employeeId: 'writer' }), 'group');
  assert.equal(roomOf({ roomId: 'peer-room' }), 'peer-room');
  const project = { members: [{ principalId: 'local:writer' }] };
  assert.deepEqual(quoteOf(employeeMessage, data, project), { replyTo: { messageId: 'reply', senderName: '写作员工', excerpt: '第一行 第二行' } });
  assert.equal('target' in quoteOf(employeeMessage, data), false);
  assert.equal('target' in quoteOf(employeeMessage, data, { members: [] }), false);
  const external = { ...employeeMessage, authorPrincipalId: 'human:peer', authorLabel: '外部伙伴' };
  assert.equal('target' in quoteOf(external, data, { members: [{ principalId: 'human:peer' }] }), false);
  assert.equal(authorOf({ role: 'user', authorPrincipalId: 'human:peer', authorLabel: '伙伴' }, data).mine, undefined);
  assert.equal(authorOf({ role: 'user', authorPrincipalId: 'local-owner:owner' }, data).mine, true);
  assert.equal(quoteOf({ ...employeeMessage, text: '', attachments: [{ name: '计划书.docx' }] }, data).replyTo.excerpt, '计划书.docx');
  assert.equal(quoteOf({ ...employeeMessage, text: '长'.repeat(4100) }, data).replyTo.excerpt.length, 4000);
});

test('staging deduplicates by attachment id, preserves existing previews and rejects a thirty-first file', () => {
  const original = [{ id: 'one', name: '原始.pdf' }];
  const merged = appendAttachments(original, [{ id: 'one', name: '重复.pdf' }, { id: 'two', name: '图片.png' }]);
  assert.equal(original.length, 1); assert.equal(merged[0], original[0]); assert.equal(merged.length, 2);
  const full = appendAttachments([], Array.from({ length: 30 }, (_, i) => ({ id: String(i) })));
  assert.equal(full.length, 30);
  assert.throws(() => appendAttachments(full, [{ id: 'extra' }]), /attachment\/too-many/);
  const parts = highlightedParts('Plan [A]. plan [A]', '[a]');
  assert.deepEqual(parts.filter(part => part.match).map(part => part.text), ['[A]', '[A]']);
  assert.equal(parts.map(part => part.text).join(''), 'Plan [A]. plan [A]');
  assert.deepEqual(highlightedParts('原文', ''), [{ text: '原文', match: false }]);
});

test('group avatars include owner, local and external members once and cap the collage at nine', () => {
  const project = { id: 'project', members: [{ principalId: 'local-owner:owner' }, { principalId: 'local:writer' }, { principalId: 'local:writer' }, { principalId: 'human:peer' }, { principalId: 'peer:peer:designer' }] };
  const links = [{ projectId: 'unrelated', joinedPeersJson: [{ id: 'peer', label: '不应使用' }] }, { projectId: 'project', joinedPeersJson: [{ id: 'join-id', nodeId: 'peer', principalId: 'human:peer', label: '伙伴', employees: [{ employeeId: 'designer', principalId: 'peer:peer:designer', name: '设计员工' }] }] }];
  const members = groupMembers(project, data.employees, data.userProfile, links);
  assert.deepEqual(members.map(member => member.name), ['我的称呼', '写作员工', '伙伴', '设计员工']);
  assert.equal(new Set(members.map(member => member.id)).size, 4);
  assert.equal(groupMembers({ ...project, members: Array.from({ length: 15 }, (_, i) => ({ principalId: `human:${i}` })) }).length, 9);
  for (const [count, columns] of [[1, 1], [2, 2], [3, 2], [4, 2], [5, 3], [9, 3]]) {
    const grid = groupGrid(count, 64);
    assert.equal(grid.columns, columns);
    assert.equal(grid.cellSize * columns + (columns - 1) * 1.5 + 4, 64);
  }
});

const root = fileURLToPath(new URL('..', import.meta.url));
const ssr = await build({ stdin: { contents: `import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server'; import { Message, TraceContent } from './apps/desktop/ChatParts.jsx'; export const renderTrace = message => renderToStaticMarkup(<TraceContent message={message} />); import GroupAvatar from './apps/desktop/components/GroupAvatar.jsx'; export const renderMessage = props => renderToStaticMarkup(<Message {...props} />); export const renderGroup = props => renderToStaticMarkup(<GroupAvatar {...props} />);`, resolveDir: root, loader: 'jsx' }, jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
const ssrModule = { exports: {} };
runInNewContext(ssr.outputFiles[0].text, { module: ssrModule, exports: ssrModule.exports, require: createRequire(import.meta.url), window: {}, console, URL });
const { renderMessage, renderGroup } = ssrModule.exports;

test('process details show the exact recent count, source labels and matches even without tool calls', () => {
  const contextTrace = { recentCount:30, fixedCount:1, items:[
    {source:'个人偏好',text:'先说结论'}, {source:'历史消息 · 我',text:'报价 180 元'}, {source:'项目记忆',title:'交付',text:'周二完成'},
  ] };
  const runs = reduceRunEvent({}, {type:'activity',runId:'one',contextTrace});
  const html = ssrModule.exports.renderTrace(runs.one);
  assert.match(html,/近期对话 30 条.*找到相关记忆 2 条.*历史消息 · 我.*报价 180 元.*项目记忆.*周二完成.*固定记忆 1 条.*先说结论/s);
  assert.doesNotMatch(html,/正在准备回复/);
  assert.match(ssrModule.exports.renderTrace({ contextTrace:{...contextTrace, windowLimited:true} }), /已自动整理前文/);
  assert.match(renderMessage({message:{...employeeMessage,contextTrace},data}),/>过程<\/button>/);
});

test('U-125 · answers load only at the source message without duplicate trace receipts', () => {
  const message = { ...employeeMessage, toolCalls:[{ id:'q', arguments:{ questions:[
    { question:'交付范围', options:[{ id:'a', label:'本月' }, { id:'b', label:'全年' }] },
  ] } }], process:[{ callId:'q', toolName:'ask_user_choice', result:{ details:{
    answers:[{ selectedIds:['a'], customText:'只要汇总' }],
  } } }] };
  const single = { ...message, toolCalls:[{ id:'q', arguments:message.toolCalls[0].arguments.questions[0] }],
    process:[{ ...message.process[0], result:{ details:{ selectedIds:[], customText:'我的补充' } } }] };
  assert.doesNotMatch(ssrModule.exports.renderTrace(single), /我的补充/);
  assert.match(renderMessage({message:{ ...employeeMessage, choiceCount:2 }, data}), /<summary>已回答提问<\/summary>/);
  assert.doesNotMatch(ssrModule.exports.renderTrace(message), /只要汇总|已回答提问/);
  assert.doesNotMatch(renderMessage({ message, data }), /只要汇总|交付范围/);
});

test('U-128 / U-134 · each consecutive employee message shows its author, with profiles only for current group members outside selection', () => {
  const props = { message:employeeMessage, data, onAuthor:() => {} };
  const button = /<button[^>]+aria-label="查看写作员工的资料"/;
  for (const grouped of [false, true]) {
    const html = renderMessage({ ...props, grouped });
    assert.match(html, button);
    assert.match(html, /aria-label="写作员工的头像".*<\/button><div class="message-content"><small class="message-sender"[^>]*>写作员工<\/small><div class="bubble"/s);
  }
  for (const patch of [{ selected:false }, { onAuthor:undefined },
    { message:{ ...employeeMessage, authorPrincipalId:'peer:other:writer', authorLabel:'写作员工' } }]) {
    assert.doesNotMatch(renderMessage({ ...props, ...patch }), button);
  }
});

test('U-134 · grouped human and owner messages keep a non-interactive identity on their respective sides', () => {
  const render = authorPrincipalId => renderMessage({ data, grouped:true, onAuthor:() => {},
    message:{ ...employeeMessage, role:'user', authorPrincipalId, authorLabel:'外部伙伴' } });
  const peer = render('human:peer'), mine = render('local-owner:owner');
  assert.doesNotMatch(peer, /class="message [^"]*\bmine\b/);
  assert.match(peer, /<div class="message-author">.*aria-label="外部伙伴的头像".*<\/div><div class="message-content"><small class="message-sender"[^>]*>外部伙伴<\/small><div class="bubble"/s);
  assert.match(mine, /class="message [^"]*\bmine\b.*<div class="message-author">.*aria-label="我的称呼的头像".*<\/div><div class="message-content"><small class="message-sender"[^>]*>我的称呼<\/small><div class="bubble"/s);
});

test('empty trace arrays leave no stray zero and reply previews strip basic Markdown', () => {
  const message = { ...employeeMessage, thinking: '', process: [], toolCalls: [], replyTo: { messageId: 'previous', senderName: '我', excerpt: '# **标题**\n> __重点__ ~~旧内容~~ `代码`' } };
  const html = renderMessage({ message, data });
  assert.match(html, /title="定位引用的消息">我<\/button>/);
  assert.match(html, /<p>标题 重点 旧内容 代码<\/p>/);
  assert.doesNotMatch(html, />过程<\/button>/);
});

test('both message authors render safe Markdown, quotes and files while keeping trace and internal visibility quiet', () => {
  const message = { ...employeeMessage, text: '# 标题\n\n**重点** 与 ~~旧内容~~\n\n<script>alert(1)</script>', thinking: '隐藏的分析正文', process: [{ callId: 'call', toolName: 'read_project_file' }], visibilityScope: 'file_read_required', replyTo: { messageId: 'previous', senderName: '我的称呼', excerpt: '之前的问题' }, attachments: [{ id: 'file', name: '计划书.docx', kind: 'file', size: 2048, extractionStatus: 'unavailable' }] };
  for (const role of ['assistant', 'user']) {
    const html = renderMessage({ message: { ...message, role, authorPrincipalId: role === 'user' ? 'local-owner:owner' : 'local:writer' }, data, external: false });
    assert.match(html, /<h1>标题<\/h1>/); assert.match(html, /<strong>重点<\/strong>/); assert.match(html, /<del>旧内容<\/del>/);
    assert.doesNotMatch(html, /<script>|隐藏的分析正文|trace-content|visibility-hint/);
    assert.match(html, /&lt;script&gt;/); assert.match(html, /之前的问题/); assert.match(html, /计划书.docx/); assert.doesNotMatch(html, /attachment-card|暂不可预览/);
    assert.equal(html.includes('>过程</button>'), role === 'assistant');
    assert.equal((html.match(/class="bubble"/g) ?? []).length, 1);
  }
  assert.doesNotMatch(renderMessage({ message, data, external: true }), /仅有资料权限的成员可见|visibility-hint/);
  assert.doesNotMatch(renderMessage({ message, data, streaming: true }), /message-actions/);
  assert.equal(renderMessage({ message: { ...message, text: '', attachments: [] }, data }), '');
  assert.match(renderMessage({ message: { ...message, text: '' }, data }), /计划书.docx/);
  const avatar = renderGroup({ project: { name: '设计项目', members: [{ principalId: 'local:writer' }] }, employees: data.employees, userProfile: data.userProfile, size: 40 });
  assert.match(avatar, /aria-label="设计项目群头像，我的称呼、写作员工"/); assert.match(avatar, /data-columns="2"/);
});

test('owner, peer and AI messages have one bubble and no permanent copy, quote or empty action bar', () => {
  for (const authorPrincipalId of ['local-owner:owner', 'human:peer', 'local:writer', 'peer:peer:writer']) {
    const html = renderMessage({ message: { ...employeeMessage, authorPrincipalId }, data, onQuote() {} });
    assert.equal((html.match(/class="bubble"/g) ?? []).length, 1);
    assert.match(html, /aria-haspopup="menu"/);
    assert.doesNotMatch(html, /message-actions|>(复制|引用)<\/button>/);
  }
  const trace = renderMessage({ message: { ...employeeMessage, hasProcess:true }, data });
  assert.match(trace, /<\/p><\/div><\/div><\/div><div class="message-actions"[^]*?>过程<\/button>/);
});

test('owner mentions distinguish explicit mentions from self-authored text and email addresses', () => {
  const incoming = { ...employeeMessage, text: '@小徐，请确认预算。' };
  assert.equal(mentionsOwner(incoming, '小徐'), true);
  assert.equal(mentionsOwner({ ...incoming, authorPrincipalId: 'local-owner:owner' }, '小徐'), false);
  assert.equal(mentionsOwner({ ...incoming, text: 'a@小徐.example' }, '小徐'), false);
  assert.equal(mentionsOwner({ ...incoming, text: '@小徐工' }, '小徐'), false);
  assert.equal(mentionsOwner({ ...incoming, text: '@所有人' }, '小徐'), true);
});

const hooks = `let states = [], index = 0, effects = []; export function begin(reset = false) { index = 0; effects = []; if (reset) states = []; } export function useState(initial) { const i = index++; if (!(i in states)) states[i] = initial; return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }]; } export function useRef(initial) { const i = index++; if (!(i in states)) states[i] = { current: initial }; return states[i]; } export const useEffect = fn => effects.push(fn); export const useLayoutEffect = useEffect; export const flush = () => effects.forEach(fn => fn());`;
const stubs = { './components/InfoTip.jsx': `export const InfoTip = 'info-tip';`, './components/Select.jsx': `export const ActionMenu = 'menu', CustomSelect = 'select';`, react: hooks, 'react/jsx-runtime': `export const Fragment = 'fragment'; export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`, './api.js': `export const isDesktop = true, invoke = (...args) => globalThis.searchInvoke?.(...args);`, './ui.jsx': `export const Avatar = 'avatar', Icon = 'icon', Modal = 'modal'; export const toolLabel = () => '修改文件'; export const errorText = () => '操作失败，请重试';`, './components/Markdown.jsx': `export default 'markdown';` };
stubs['../ui.jsx'] = stubs['./ui.jsx'];
const componentBundle = await build({ stdin: { contents: `export { AttachmentCard, Message, InteractionDock, MessageText, LiveActivity, SearchPanel } from './apps/desktop/ChatParts.jsx'; export { begin, flush } from 'react';`, resolveDir: root }, bundle: true, write: false, format: 'cjs', jsx: 'automatic', plugins: [{ name: 'chat-state-fixture', setup(builder) { builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) ? { path: args.path, namespace: 'fixture' } : undefined); builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path] })); } }] });
function fixture(env = {}) { const module = { exports: {} }; runInNewContext(componentBundle.outputFiles[0].text, { module, exports: module.exports, ...env }); return module.exports; }
function find(tree, match) { if (!tree || typeof tree !== 'object') return; if (match(tree)) return tree; for (const child of [tree.props?.children].flat(Infinity)) { const found = find(child, match); if (found) return found; } }
const choice = { key: 'room:choice:question', kind: 'choice', id: 'question', employeeId: 'writer', employeeName: '写作员工', question: '选择交付方式', multiSelect: false, allowCustom: false, options: [{ id: 'doc', label: '文档' }, { id: 'slides', label: '演示' }] };

function choiceFixture(choice, hooks = fixture()) {
  const { InteractionDock, begin } = hooks;
  const responses = [], cancellations = [];
  let answer = { custom: '' };
  const render = (busy = false) => {
    begin();
    const element = find(InteractionDock({ cards: [choice], card: choice, expanded: true, employees: data.employees, answer, setAnswer: change => { answer = change(answer); }, respond: value => responses.push(value), cancel: () => cancellations.push(choice.id), busy }), node => typeof node.type === 'function');
    return element.type(element.props);
  };
  return { render, responses, cancellations };
}

test('choice cards enforce single or multiple selection and submit only the allowed reply fields', () => {
  for (const multiSelect of [false, true]) {
    const { render, responses, cancellations } = choiceFixture({ ...choice, multiSelect });
    const inputs = () => find(render(), node => node.type === 'fieldset').props.children.slice(1).flat().map(label => label.props.children[0]);
    const submit = () => render().props.onSubmit({ preventDefault() {} });
    assert.equal(inputs()[0].props.checked, true);
    submit(); assert.deepEqual([...responses[0].selectedIds], ['doc']);
    if (multiSelect) {
      inputs()[0].props.onChange(); submit(); assert.equal(responses.length, 1);
      inputs()[0].props.onChange();
    }
    inputs()[1].props.onChange(); submit();
    assert.deepEqual(JSON.parse(JSON.stringify(responses[1])), { selectedIds: multiSelect ? ['doc', 'slides'] : ['slides'] });
    render(true).props.onSubmit({ preventDefault() {} }); assert.equal(responses.length, 2);
    find(render(), node => node.type === 'button' && node.props.children === '停止本次回复').props.onClick(); assert.deepEqual(cancellations, ['question']);
  }
});

test('U-124 · 下一题和采纳推荐不提前提交，上一题保留改选，仅末题提交', () => {
  const questions = [
    { ...choice, recommended: 'slides' },
    { ...choice, question: '附件？', multiSelect: true, options: [{ id:'a', label:'附表' }, { id:'b', label:'原件', recommended:true }] },
  ];
  const {render, responses} = choiceFixture({ ...choice, questions });
  const click = name => find(render(), row => row.props['aria-label'] === name || row.props.children === name).props.onClick();
  const radios = () => find(render(), node => node.type === 'fieldset').props.children.slice(1).flat().map(label => label.props.children[0]);
  const submit = () => render().props.onSubmit({preventDefault(){}});
  assert.ok(radios()[0].props.checked);
  radios()[1].props.onChange();
  click('下一题');
  assert.ok(radios()[0].props.checked);
  radios()[1].props.onChange();
  click('上一题');
  assert.ok(radios()[1].props.checked);
  assert.equal(responses.length, 0);
  const primary = () => find(render(), row => row.props.type === 'submit').props;
  assert.equal(primary().children, '下一题');
  submit();
  assert.equal(responses.length, 0);
  assert.equal(primary().children, '提交');
  submit();
  click('上一题');
  assert.equal(find(render(),row=>row.props.children==='采纳全部推荐'),undefined);
  click('下一题');
  assert.equal(responses.length, 1);
  assert.equal(primary().children, '提交');
  submit();
  assert.deepEqual(JSON.parse(JSON.stringify(responses)), [
    { answers: [{ selectedIds:['doc'] }, { selectedIds:['b','a'] }] },
    { answers: [{ selectedIds:['doc'] }, { selectedIds:['b','a'] }] },
  ]);
});

test('长问题按实际溢出折叠，展开后可收起，短问题无需额外操作', () => {
  const hooks = fixture({ ResizeObserver: class { observe() {} disconnect() {} } });
  const {render} = choiceFixture(choice, hooks);
  const copy = find(render(), n => typeof n.type === 'function' && n.props.text === choice.question);
  const draw = scrollHeight => {
    hooks.begin(true);
    const tree = copy.type(copy.props);
    tree.props.children[0].props.ref.current = {scrollHeight, clientHeight:80};
    hooks.flush();
    return redraw();
  };
  const redraw = () => { hooks.begin(); return copy.type(copy.props).props.children; };
  assert.equal(draw(80)[1], false);
  const [text, expand] = draw(180);
  assert.equal(text.props.className, 'dock-copy folded');
  assert.equal(expand.props.children, '展开查看详情');
  expand.props.onClick();
  assert.equal(redraw()[0].props.className, 'dock-copy open');
  redraw()[1].props.onClick();
  assert.equal(redraw()[1].props['aria-expanded'], false);
});

test('the capsule moves focus to the expanded heading and Escape returns it without intercepting IME composition', () => {
  const { InteractionDock, begin, flush } = fixture();
  const props = { cards: [choice], card: choice, active: true, expanded: false, expand: () => { props.expanded = true; }, collapse: () => { props.expanded = false; } };
  const render = () => { begin(); return InteractionDock(props); };
  const focused = [];
  const capsule = () => find(render(), node => node.props.className === 'dock-capsule');
  capsule().props.onClick();
  const panel = render();
  const heading = find(panel, node => node.type === 'h3');
  assert.equal(heading.props.tabIndex, -1);
  heading.props.ref.current = { focus: () => focused.push('heading') };
  flush();
  let submissions = 0;
  const enter = { key: 'Enter', preventDefault() {}, target:{closest:()=>null}, currentTarget:{querySelector:()=>({requestSubmit(){ submissions++; }})} };
  panel.props.onKeyDown({...enter, nativeEvent:{isComposing:true}});
  panel.props.onKeyDown(enter);
  assert.equal(submissions, 0);
  const escape = { key: 'Escape', preventDefault() {}, stopPropagation() {} };
  panel.props.onKeyDown({ ...escape, nativeEvent: { isComposing: true } });
  assert.equal(props.expanded, true);
  panel.props.onKeyDown(escape);
  capsule().props.ref.current = { focus: () => focused.push('capsule') };
  flush();
  assert.deepEqual(focused, ['heading', 'capsule']);
});

test('U-141 · fill only unanswered questions and retain multiline text and selected supplements', () => {
  const questions = Array.from({length:3},()=>({...choice,allowCustom:true}));
  const {render,responses}=choiceFixture({...choice,questions});
  const click=name=>find(render(),node=>node.props.children===name || node.props['aria-label']===name).props.onClick();
  const type=(name,value)=>find(render(),node=>node.props.label===name).props.onChange(value);
  click('另行输入');
  const answer='第一段\n\n第二段'+ '长'.repeat(4010);
  type('自定义回答',answer);
  click('下一题');
  click('补充条件');
  type('补充条件','华东\n按含税');
  click('其余用推荐');
  assert.equal(responses.length,0);
  render().props.onSubmit({preventDefault(){}});
  assert.deepEqual(JSON.parse(JSON.stringify(responses[0].answers)),[
    {selectedIds:[],customText:answer},{selectedIds:['doc'],customText:'华东\n按含税'},{selectedIds:['doc'],customText:''},
  ]);
});

test('approval capsules hide decisions until expanded and offer only the currently displayed approval', () => {
  const { InteractionDock, begin } = fixture();
  let expanded = false;
  const decisions = [];
  const cards = [{ key: 'room:approval:a', kind: 'approval', id: 'a', title: '修改报价表', summary: '请确认写入' }, { key: 'room:approval:b', kind: 'approval', id: 'b', title: '读取资料' }, choice];
  const props = { cards, card: cards[0], expand: () => { props.expanded = true; }, collapse: () => { props.expanded = false; }, selectCard: value => { props.card = value; }, decide: decision => decisions.push([props.card.id, decision]), expanded, employees: [] };
  const render = () => { begin(); return InteractionDock(props); };
  const button = label => find(render(), node => node.type === 'button' && (node.props['aria-label'] === label || node.props.children === label));
  assert.equal(button('仅本次允许'), undefined);
  button('展开待审批：修改报价表，共 3 项').props.onClick();
  assert.equal(button('全部允许'), undefined);
  assert.ok(button('持续允许'));
  assert.match(JSON.stringify(render()),/本项目所有员工/);
  button('下一项待确认').props.onClick();
  button('仅本次允许').props.onClick();
  assert.deepEqual(decisions, [['b', 'approve_once']]);
  props.error = '操作失败，请重试';
  assert.equal(find(render(), node => node.props.role === 'alert').props.children, '操作失败，请重试');
  render().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(button('仅本次允许'), undefined);
  props.card = null;
  assert.equal(render(), null);
});

test('one-time approvals offer no project-wide grant', () => {
  const { InteractionDock, begin } = fixture();
  const card = { key: 'public-web-read', kind: 'approval', onceOnly: true, title: '读取公开资料' };
  begin();
  const panel = InteractionDock({ cards: [card], card, expanded: true });
  assert.ok(find(panel, node => node.type === 'button' && node.props.children === '仅本次允许'));
  assert.ok(find(panel, node => node.type === 'button' && node.props.children === '拒绝'));
  assert.equal(find(panel, node => node.type === 'button' && node.props.children === '持续允许'), undefined);
});

test('U-185/186/187 · 目录授权、原始命令和转人工原因可见且不提供项目级放行',()=>{
  const { InteractionDock, begin } = fixture();
  const decisions=[];
  const card={key:'command',kind:'approval',onceOnly:true,title:'确认执行本机命令',employeeName:'核对专员',
    commandInfo:{line:'ls -l '+ '甲'.repeat(720),cwd:'/工作目录',network:false,impact:'只读检查'},
    directories:['/工作目录'],directoryAccess:'执行只读命令',review:'智能把关未生效 · 未配置可用的代审模型'};
  begin();
  const panel=InteractionDock({cards:[card],card,expanded:true,decide:decision=>decisions.push(decision)});
  assert.equal(find(panel,node=>node.type==='code').props.children,card.commandInfo.line);
  assert.match(find(panel,node=>node.props?.label==='授权范围说明').props.text,/仅限此员工.*退出应用后失效/);
  assert.match(JSON.stringify(panel),/工作目录.*禁止联网.*只读检查.*未配置可用的代审模型/);
  const action=label=>find(panel,node=>node.type==='button' && node.props.children===label);
  assert.equal(action('持续允许'),undefined);
  action('本会话允许该目录').props.onClick();
  assert.deepEqual(decisions,['approve_directory']);
});

test('rendered text folds above 600px, expands on demand and stays expanded after a jump', () => {
  const { begin, flush, MessageText } = fixture();
  const draw = (height, highlighted = false) => {
    begin();
    const tree = MessageText({ text: '正文', highlighted });
    tree.props.children[0].props.ref.current = { scrollHeight: height };
    flush();
    return tree.props.children;
  };
  draw(600); assert.equal(draw(600)[1], false);
  draw(601);
  const [clip, toggle] = draw(601);
  assert.equal(clip.props.className, 'message-text collapsed');
  assert.equal(toggle.props.children, '展开全文');
  toggle.props.onClick();
  assert.equal(draw(601)[1].props.children, '收起');
  draw(601)[1].props.onClick();
  assert.equal(draw(601)[1].props['aria-expanded'], false);
  draw(601, true);
  assert.equal(draw(601)[0].props.className, 'message-text');
});


test('处理过程浮窗允许内部点击、触发按钮切换，点外部或按 Esc 即收起', () => {
  const listeners = new Map();
  const document = { addEventListener: (key, fn) => listeners.set(key, fn), removeEventListener: key => listeners.delete(key) };
  const {LiveActivity, begin, flush} = fixture({document, setInterval:()=>1, clearInterval(){}});
  const draw = () => { begin(); return LiveActivity({runs:[{runId:'one'}], employees:[]}); };
  const trigger = () => find(draw(), n => n.props['aria-controls'] === 'live-activity-panel');
  const panel = () => find(draw(), n => n.props.className === 'activity-peek' && !n.props['aria-hidden']);
  trigger().props.onClick();
  trigger().props.ref.current = {contains:target=>target==='trigger'};
  panel().props.ref.current = {contains:target=>target==='inside'};
  flush();
  for (const target of ['inside','trigger']) {
    listeners.get('pointerdown')({target});
    assert.ok(panel());
  }
  trigger().props.onClick();
  assert.equal(panel(), undefined);
  trigger().props.onClick();
  listeners.get('pointerdown')({target:'outside'});
  assert.equal(panel(), undefined);
  trigger().props.onClick();
  listeners.get('keydown')({key:'Escape', isComposing:true});
  assert.ok(panel());
  listeners.get('keydown')({key:'Escape'});
  assert.equal(panel(), undefined);
});

test('U-115 搜索面板追加下一页，跨群定位后重新打开保留日期、关键词、页和滚动位置', async () => {
  const calls = [], pending = [];
  const env = fixture({
    setTimeout: fn => pending.push(fn),
    clearTimeout() {},
    searchInvoke: async (channel, payload) => {
      if (channel === 'chat:senders') return [];
      calls.push(payload);
      const index = payload.cursor ? 1 : 2;
      return { results:[{ messageId:'msg-' + index, roomId:'other', senderName:'同事', senderId:'local:writer',
        createdAt:Date.now(), matchedField:'content', snippet:'排期' }], nextCursor:index === 2 ? 2 : null };
    },
  });
  const rooms = ['project','other'].map(projectId => ({ selection:{projectId}, entity:{name:projectId} }));
  let jump, initial;
  const list = { scrollTop:0 };
  const render = (reset = false) => {
    env.begin(reset);
    const tree = env.SearchPanel({ roomId:initial ? 'other' : 'project', data, rooms, initial, onJump:(...args) => { jump = args; } });
    find(tree, e => e.props.className === 'search-results').props.ref.current = list;
    find(tree, e => e.props['aria-label'] === '搜索聊天记录').props.ref.current = { focus() {} };
    return tree;
  };
  find(render(true), e => e.props.label === '搜索范围').props.onChange('all');
  for (const [label,value] of [['开始日期','2026-12-15'],['结束日期','2026-12-15'],['搜索聊天记录','排期']])
    find(render(), e => e.props['aria-label'] === label).props.onChange({target:{value}});
  render(); env.flush();
  await pending.shift()();
  assert.equal(calls[0].from, new Date(2026,11,15).getTime());
  assert.equal(calls[0].until, new Date(2026,11,16).getTime());
  assert.equal(calls[0].allRooms, true);
  await find(render(), e => e.props.children === '加载更多').props.onClick();
  assert.equal(calls[1].cursor, 2);
  list.scrollTop = 764;
  find(render(), e => e.props.className === 'search-result').props.children[0].props.onClick();
  assert.equal(jump[0].roomId,'other');
  assert.equal(jump[1],'排期');
  initial = jump[2];
  assert.equal(initial.page.results.length,2);
  list.scrollTop = 0;
  const restored = render(true); env.flush();
  assert.equal(list.scrollTop,764);
  assert.equal(find(restored, e => e.props['aria-label'] === '搜索聊天记录').props.value,'排期');
  assert.equal(find(restored, e => e.props['aria-label'] === '结束日期').props.value,'2026-12-15');
  assert.equal(find(restored, e => e.props.children === '加载更多'),undefined);
  assert.equal(pending.length,0);
});

test('U-120 工作浮窗展示安全的重试进度，重连只撤回当次草稿', () => {
  const { LiveActivity, begin } = fixture();
  let runs = {};
  const push = event => { runs = reduceRunEvent(runs,{runId:'one',roomId:'project',employeeId:'writer',...event}); };
  push({type:'thinking_delta',delta:'前一轮'});
  push({type:'text_delta',delta:'保留前文'});
  push({type:'activity',phase:'typing',draftStart:true});
  push({type:'thinking_delta',delta:'暂时思路'});
  push({type:'text_delta',delta:'失败连接的草稿'});
  push({type:'activity',phase:'retrying',detail:'原始服务报错',retry:{current:1,limit:5,timeout:true},discardDraft:true});
  push({type:'activity',phase:'retrying',contextTrace:{recentCount:2}});
  assert.equal(runs.one.text,'保留前文');
  assert.equal(runs.one.thinking,'前一轮');
  begin();
  const tree = LiveActivity({runs:[runs.one],employees:data.employees});
  const headline = find(tree, node=>node.props?.className === 'activity-label');
  assert.match(headline.props.children.join(''), /连接超时，正在重试 \(1\/5\)…/);
  assert.equal(find(tree,node=>node.props?.className === 'activity-output').props.children,'连接超时，正在重试 (1/5)…');
  push({type:'activity',phase:'typing',draftStart:true});
  push({type:'text_delta',delta:'完整后文'});
  assert.equal(runs.one.retry,undefined);
  assert.equal(runs.one.text,'保留前文完整后文');
});

test('U-142 · ordinary chat attachments render as one filename in prose or on their own, images stay viewable',()=>{
  const file={id:'notice',name:'发货通知.txt',kind:'file',size:40};
  const render=(text,attachments=[file])=>renderMessage({message:{...employeeMessage,text,attachments},data});
  for(const text of ['', '请查收。', '请查收 发货通知.txt。','请读 `发货通知.txt`。','[通知](发货通知.txt)']) {
    const html=render(text);
    assert.equal(html.match(/发货通知\.txt/g)?.length,1);
    assert.match(html,/<button type="button" class="message-reference">发货通知\.txt<\/button>/);
    assert.doesNotMatch(html,/attachment-card|attachment-art/);
    assert.match(html,/40 B.*>下载<\/button>/);
  }
  const mixed=render('请查收 发货通知.txt。',[file,{id:'picture',kind:'image',name:'照片.png',size:99}]);
  assert.match(mixed,/class="sent-image".*查看照片.png/);
  assert.doesNotMatch(mixed,/attachment-art|attachment-card|99 B|正文未能提取/);
  assert.equal(mixed.match(/class="message-file"/g)?.length,1);
  const ambiguous=render('发货通知.txt',[file,{...file,id:'different'}]);
  assert.equal(ambiguous.match(/class="message-file"/g)?.length,2);
  assert.doesNotMatch(ambiguous,/<p><span class="message-file"/);
});

test('Phase 1 · 未收齐或禁止下载的附件保留文件名和状态，没有打开或导出入口',()=>{
  for (const [transferStatus,label] of [['pending','正在接收'],['restricted','禁止外部下载'],['unavailable','附件暂不可用']]) {
    const file={id:'notice',name:'发货通知.txt',kind:'file',size:40,transferStatus};
    const html=renderMessage({message:{...employeeMessage,text:'',attachments:[file]},data});
    assert.match(html,/发货通知[.]txt/);
    assert.ok(html.includes(label));
    assert.doesNotMatch(html,/message-reference|另存|打开文件|>下载</);
    const image=renderMessage({message:{...employeeMessage,text:'',attachments:[{...file,kind:'image'}]},data});
    assert.ok(image.includes(label));
    assert.doesNotMatch(image,/sent-image|message-reference|>下载<|<img/);
  }
});

test('U-217 · 下载先核对原消息版本，禁下载时文件与图片均没有操作', async () => {
  const calls = [];
  const {begin,Message}=fixture({searchInvoke:(channel,payload)=>{
    calls.push([channel,payload]); return {versionId:'verified'};
  }});
  const file={id:'id',kind:'file',name:'同名.pdf',size:80};
  const message={...employeeMessage,text:'',attachments:[file]};
  begin(true);
  const tree=Message({message,data});
  await find(tree,node=>node.type==='button' && node.props.children==='下载').props.onClick();
  const target={roomId:'project',messageId:'reply',kind:'attachment',attachmentId:'id'};
  assert.deepEqual(structuredClone(calls),[['delivery:resolve',target],['delivery:save',{...target,versionId:'verified'}]]);
  const html=renderMessage({message:{...message,attachments:[file,{...file,id:'image',kind:'image'}]},data,downloadBlocked:true});
  assert.equal(html.match(/禁止外部下载/g)?.length,2);
  assert.doesNotMatch(html,/sent-image|message-reference|>下载<|打开方式/);
});

test('U-142 · same-name attachment clicks and quotes keep the original message, attachment and version',()=>{
  const {begin,Message}=fixture();
  const opened=[],quoted=[];
  for (const id of ['older','newer']) {
    begin(true);
    const message={...employeeMessage,roomId:'room',messageId:id,text:'请核对 通知.txt。',attachments:[{id:'a-'+id,name:'通知.txt',kind:'file'}]};
    const tree=Message({message,data,onDeliveryOpen:file=>opened.push(file),onQuote:(source,file)=>quoted.push([source.messageId,file]),
      references:{match:()=>({target:{kind:'project-file',relPath:'通知.txt'}}),open:()=>assert.fail('wrong project file')}});
    const {actions}=find(tree,node=>node.props?.actions?.attachment).props;
    const match=actions.match(message.text,message.text.indexOf('通知'));
    const link=actions.attachment(match.target);
    find(link,node=>node.type==='button').props.onClick();
    find(link,node=>node.props?.onQuote).props.onQuote('v-'+id);
  }
  assert.deepEqual(opened.map(t=>[t.roomId,t.messageId,t.attachmentId]),[['room','older','a-older'],['room','newer','a-newer']]);
  assert.deepEqual(quoted.map(([id,t])=>[id,t.attachmentId,t.versionId]),[['older','a-older','v-older'],['newer','a-newer','v-newer']]);
});

test('U-166 · project actions appear only on names in this reply and never list remaining files', () => {
  const desktop = {exports:{}};
  runInNewContext(ssr.outputFiles[0].text, {module:desktop, exports:desktop.exports, require:createRequire(import.meta.url),
    window:{crewlink:{invoke(){}}}, console, URL});
  const path = 'deliverables/清单.xlsx';
  const references = {match:messageReferences([{path}],data.employees)};
  const render = (text, deliveryPaths=[path]) => desktop.exports.renderMessage({data, references,
    message:{...employeeMessage, text, deliveryPaths}});
  for (const text of ['已整理 清单.xlsx。', '见 `deliverables/清单.xlsx`', '[表格](deliverables/清单.xlsx)', '**清单.xlsx**', '清单.xlsx']) {
    const output = render(text);
    assert.equal(output.match(/清单.xlsx/g)?.length,1);
    assert.equal(output.match(/aria-label="打开方式"/g)?.length,1);
    assert.match(output, /class="message-file">.*<button [^>]*>清单.xlsx<\/button>.*>下载<\/button><span class="delivery-split">/);
  }
  const standalone = render('已整理。\n\n`deliverables/清单.xlsx`');
  assert.match(standalone, /<div class="bubble"><p>已整理。<\/p><\/div><p><span class="message-file">/);
  assert.equal(standalone.match(/清单.xlsx/g)?.length, 1);
  assert.match(render('见 清单.xlsx。'), /<div class="bubble"><p>见 <span class="message-file">/);
  assert.doesNotMatch(render('其他轮次的 清单.xlsx', []), /打开方式|message-file/);
  const selecting = desktop.exports.renderMessage({data, references, selected:false,
    message:{...employeeMessage, text:'已交付 清单.xlsx', deliveryPaths:[path]}});
  assert.equal(selecting.match(/清单.xlsx<\/button>/g)?.length,1);
  assert.doesNotMatch(selecting, /打开方式|message-files/);
  const duplicates = [path,'分组/清单.xlsx'];
  for (const text of ['已交付。','','清单.xlsx','../清单.xlsx','/tmp/清单.xlsx','其他/清单.xlsx']) {
    assert.doesNotMatch(render(text,duplicates),/message-file|打开方式/);
  }
  assert.match(render('见 `md/3号/清单.xlsx`',['deliverables/md/3号/清单.xlsx']),/class="message-file"/);
  const qualified = render('见 `deliverables/清单.xlsx` 和 分组/清单.xlsx。',duplicates);
  assert.match(qualified,/deliverables\/清单.xlsx.*分组\/清单.xlsx/);
  assert.equal(qualified.match(/class="message-file"/g)?.length,2);
});

test('U-166 · local receipts bind prose, code and Markdown links without trusting paths or the room index', async () => {
  const files = ['dump_xlsx.py','filter_rows.py','clock.py','byday.py','q.py','make_xlsx.py','表格.xlsx','通知.docx','说明.md'];
  const process = files.map((name,i)=>({toolName:'write_local_file',outcome:'succeeded',
    fileReceipt:{name,id:'file-'+i,relPath:'md/3号/'+name}}));
  const message = {...employeeMessage,process,text:'请查收 表格.xlsx、**通知.docx** 和 `md/3号/说明.md`。'};
  const render = (text,patch={},external=false)=>renderMessage({message:{...message,text,...patch},external,data});
  const html = render(message.text);
  assert.equal(html.match(/class="message-file"/g)?.length,3);
  assert.doesNotMatch(html,/\.py|chat-action-card|message-files|本机文件/);
  assert.match(render('[说明](md/3%E5%8F%B7/说明.md)'),/class="message-reference">说明.md/);
  for (const text of ['没有附件。','../说明.md','/tmp/说明.md','md/2号/说明.md','xxx/表格.xlsx','..\\通知.docx',
      'https://example.com/说明.md','[无权](../说明.md)','`../说明.md`','```sh\n说明.md\n```']) {
    assert.doesNotMatch(render(text),/message-file|chat-action-card/);
  }
  assert.doesNotMatch(render(message.text,{},true),/message-file/);
  assert.doesNotMatch(render('见 `deliverables/说明.md`',{roomId:'private:local-owner:owner:writer',process:[]}),/message-file/);
  assert.doesNotMatch(render(message.text,{authorPrincipalId:'peer:other'}),/message-file/);
  const duplicate={toolName:'write_local_file',fileReceipt:{id:'other',name:'说明.md',relPath:'md/另一个/说明.md'}};
  assert.doesNotMatch(render('说明.md',{process:[...process,duplicate]}),/message-file/);
  assert.equal(render('md/另一个/说明.md 和 md/3号/说明.md',{process:[...process,duplicate]}).match(/class="message-file"/g)?.length,2);
  const calls=[];
  const {begin,Message}=fixture({searchInvoke:(channel,payload)=>calls.push([channel,payload])});
  begin(true);
  const tree=Message({message,data,references:{match:messageReferences([{path:'其他/说明.md'}],[]),open:()=>assert.fail('wrong file')}});
  const {actions}=find(tree,node=>node.props?.actions?.attachment).props;
  const match=actions.match('md/3号/说明.md',0);
  await find(actions.attachment(match.target),node=>node.type==='button').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[['shell:openCreatedFile',{roomId:'project',messageId:'reply',receiptId:'file-8'}]]);
});

test('U-190 · progress exposes safe file names, real result counts and applied steering without forcing scroll',()=>{
  const document={addEventListener(){},removeEventListener(){}};
  const {LiveActivity,begin,flush}=fixture({document,setInterval:()=>1,clearInterval(){}});
  let runs={};
  const push=event=>{runs=reduceRunEvent(runs,{runId:'one',employeeId:'writer',...event});};
  const draw=()=>{begin();return LiveActivity({runs:[runs.one],employees:data.employees});};
  const view=name=>find(draw(),node=>node.props.className===name);
  push({type:'activity',phase:'reading_files',detail:'秘密路径'});
  push({type:'tool_start',toolName:'read_local_file',callId:'read',fileName:'核对表.xlsx'});
  assert.match(view('activity-label').props.children.join(''),/正在读取 核对表.xlsx/);
  push({type:'tool_end',toolName:'read_local_file',callId:'read'});
  push({type:'tool_start',toolName:'search_local_files',callId:'search'});
  push({type:'tool_end',toolName:'search_local_files',callId:'search',result:{details:{count:0}}});
  assert.match(view('activity-label').props.children.join(''),/检索命中 0 条/);
  push({type:'activity',phase:'thinking',steeringApplied:false});
  assert.doesNotMatch(view('activity-output').props.children,/已带入|秘密路径/);
  push({type:'activity',phase:'thinking',steeringApplied:true});
  assert.match(view('activity-output').props.children,/你的补充已带入本轮/);
  view('activity-trigger').props.onClick();
  view('activity-person').props.onClick();
  const output={scrollHeight:500,clientHeight:100,scrollTop:0};
  const region=view('activity-body').props;
  region.ref.current=output;
  flush();
  assert.equal(output.scrollTop,500);
  output.scrollTop=100;
  region.onScroll({currentTarget:output});
  push({type:'text_delta',delta:'继续整理结果'});
  output.scrollHeight=550;draw();flush();
  assert.equal(output.scrollTop,100);
  output.scrollTop=450;
  region.onScroll({currentTarget:output});
  output.scrollHeight=620;draw();flush();
  assert.equal(output.scrollTop,620);
});

test('U-177 · a newly arrived table opens fully and keeps its own fold state when another reply arrives',()=>{
  const {begin,flush,MessageText}=fixture();
  const draw=initiallyExpanded=>{
    begin();
    const tree=MessageText({initiallyExpanded,text:'| 区域 | 金额 |\n| --- | --- |\n'+
      '| 华东 | 100 |\n'.repeat(24)+'\n末行结论'});
    const [body,button]=tree.props.children;
    body.props.ref.current={scrollHeight:1020};
    flush();
    return {body,button};
  };
  draw(true);
  assert.equal(draw(true).body.props.className,'message-text');
  assert.equal(draw(false).button.props.children,'收起');
  draw(false).button.props.onClick();
  assert.equal(draw(false).body.props.className,'message-text collapsed');
  draw(false).button.props.onClick();
  assert.equal(draw(false).body.props.className,'message-text');
});
