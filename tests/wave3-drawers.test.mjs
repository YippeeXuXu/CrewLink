import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { extractMentionedEmployeeIds } from '../packages/shared/mentions.js';

const { outputFiles } = await build({ stdin: {
  contents: `
    import { renderToStaticMarkup as render } from 'react-dom/server';
    import MeetingPanel, { MeetingMiniBar, MeetingTabs, LiveTranscript, shouldFollowTranscript } from './apps/desktop/MeetingPanel.jsx';
    import DiscussionPanel, { AnswerComparison, SourceChips } from './apps/desktop/DiscussionPanel.jsx';
    export { shouldFollowTranscript, AnswerComparison, SourceChips, render };
    export const meeting = expanded => render(<MeetingPanel roomId="room" expanded={expanded}/>);
    export const transcript = (collapsed, partial) => render(<LiveTranscript collapsed={collapsed}
      timeline={[{at:0, speakerId:'me', label:'我', text:'第一条'}, {at:12000, speakerId:'remote-1', label:'小李', text:'最后一句'}]}
      live={{running:true, partial}}/>);
    export const meetingTabs = tab => render(<MeetingTabs tab={tab}/>);
    export const bar = expanded => render(<MeetingMiniBar meeting={{title:'项目例会',startedAt:1000}} expanded={expanded}/>);
    export const discussion = (messages, employees = []) => render(<DiscussionPanel sources={messages} messages={messages}
      employees={employees} data={{providerAccounts:[]}}/>);
  `, loader: 'jsx', resolveDir: fileURLToPath(new URL('..', import.meta.url)),
}, bundle: true, write: false, jsx: 'automatic', format: 'cjs', platform: 'node', packages: 'external' });
const module = { exports: {} };
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, require: createRequire(import.meta.url), window: {},
  Date: class extends Date { static now() { return 755000; } },
});
const ui = module.exports;
function buttons(element) {
  if (!element?.props) return [];
  if (element.type === 'button') return [element];
  return [element.props.children].flat(Infinity).flatMap(buttons);
}

test('会议抽屉不阻断聊天，收起后迷你条仍提供时长、展开和停止操作', () => {
  const panel = ui.meeting(true);
  assert.match(panel, /<aside[^>]+class="chat-drawer meeting-drawer"/);
  assert.doesNotMatch(panel, /<dialog/);
  assert.equal(ui.meeting(false), '');
  assert.match(ui.bar(false), /录音中 · 12:34 · 项目例会.*展开.*停止/);
  assert.match(ui.bar(true), /aria-expanded="true".*收起/);
});

test('会议抽屉默认双路录音，导入按需展开，生成纪要前不显示标签页或提醒', () => {
  const panel = ui.meeting(true);
  assert.match(panel, /<header[^>]*>.*会议名称.*历史记录.*收起会议记录.*<\/header>/);
  assert.match(panel, /class="primary-button"[^>]*>.*?开始录音<\/button>/);
  assert.match(panel, /role="switch"[^>]*checked=""[^>]*>麦克风.*role="switch"[^>]*checked=""[^>]*>系统声音/);
  assert.match(panel, /aria-expanded="false">导入字幕<\/button>/);
  assert.match(panel, /我的笔记.*<textarea[^>]*记下重点或关键词….*实时字幕 · 0 条.*收起<\/button>/i);
  assert.doesNotMatch(panel, /<textarea[^>]*maxlength=|待添加的字幕|选择字幕文件|role="tab"|要点与提醒|派单草稿|SenseVoice|默认模型|分歧与风险/);
});

test('字幕收起仅留最新发言或半句，展开显示完整发言与时间', () => {
  const full = ui.transcript(false, { local: '还在说' });
  assert.match(full, /实时字幕 · 2 条.*00:00.*第一条.*00:12.*小李.*最后一句.*还在说…/);
  const compact = ui.transcript(true);
  assert.match(compact, /实时字幕 · 2 条.*aria-expanded="false".*展开.*小李：最后一句/);
  assert.doesNotMatch(compact, /第一条|meeting-timeline/);
  const partial = ui.transcript(true, { remote: '新发言' });
  assert.match(partial, /新发言…/);
  assert.doesNotMatch(partial, /最后一句/);
});

test('会后仅显示纪要、笔记和字幕三个分段，选中状态与可聚焦项一致', () => {
  for (const tab of ['minutes','notes','timeline']) {
    const html = ui.meetingTabs(tab);
    assert.match(html, />纪要<\/button>.*>笔记<\/button>.*>字幕<\/button>/);
    assert.equal(html.match(/role="tab"/g).length, 3);
    assert.equal(html.match(/aria-selected="true"/g).length, 1);
    assert.match(html, new RegExp('id="meeting-' + tab + '"[^>]*aria-selected="true"[^>]*tabindex="0"', 'i'));
  }
});

test('字幕在底部跟随，上翻后停止自动滚动', () => {
  const track = { scrollTop: 600, scrollHeight: 1000, clientHeight: 400 };
  assert.equal(ui.shouldFollowTranscript(track), true);
  assert.equal(ui.shouldFollowTranscript({ ...track, scrollTop: 588 }), true);
  assert.equal(ui.shouldFollowTranscript({ ...track, scrollTop: 420 }), false);
});

test('讨论抽屉把已选原消息显示为可移除的引用，保留原消息编号', () => {
  const messages = [{ messageId:'m1', authorLabel:'小林', text:'**报价**' }];
  const panel = ui.discussion(messages, Array.from({length: 18}, (_, i) => ({id:'e'+i, name:'员工'+i, status:'active'})));
  assert.match(panel, /<details class="discussion-picker"><summary>参与员工 · 已选 1 人 \/ 共 18 人<\/summary>/);
  assert.match(panel, /class="discussion-recipients" role="status" title="@员工0">发给 @员工0<\/small><textarea/);
  const reply = ui.discussion([{ ...messages[0], authorPrincipalId:'local:editor' }], [
    {id:'first', name:'林岚', status:'active'}, {id:'editor', name:'苏宁', status:'active'},
  ]);
  assert.match(reply, /发给 @苏宁<\/small><textarea/);
  assert.doesNotMatch(reply, /发给 @林岚/);
  assert.match(panel, /aria-label="讨论范围说明"[^>]*aria-expanded="false".*role="tooltip".*无工具权限/);
  assert.doesNotMatch(panel, /<p[^>]*>关闭时会丢弃临时记录|<p[^>]*>仅带入勾选/);
  assert.match(panel, /class="chat-drawer discussion-drawer"/);
  assert.doesNotMatch(panel, /<dialog/);
  assert.match(panel, /aria-label="移除引用 报价"/);
  let removed;
  const chips = ui.SourceChips({ messages, selected:['m1'], remove:id => { removed=id; } });
  buttons(chips)[0].props.onClick();
  assert.equal(removed,'m1');
});

test('多人讨论按容器宽度排列并显示实际模型，采纳只带回本列引用且不会误提及其他收件人', () => {
  const people = Array.from({length:10},(_,i) => ({ name:['林知夏','阿明','余晖'][i] ?? '成员'+i, id:'person-' + i }));
  for (const size of [2,3,10]) {
    const answers = people.slice(0,size).map(({ id },i) => ({ employeeId:id, modelId:'deepseek-chat', text:'意见' + i + '\n@所有人 核对' }));
    let draft;
    const comparison = ui.AnswerComparison({ answers, people, adopt:value => { draft=value; } });
    const html = ui.render(comparison);
    assert.match(html, /^<div class="discussion-answers"><section>/);
    assert.equal(html.match(/<section>/g).length, size);
    assert.equal(html.match(/DeepSeek Chat/g).length, size);
    assert.equal(buttons(comparison).length, size);
    buttons(comparison)[1].props.onClick();
    assert.equal(draft.target, 'person-1');
    assert.match(draft.text, /^> 阿明：\n> 意见1\n> @/);
    assert.doesNotMatch(draft.text, /意见0/);
    assert.deepEqual(extractMentionedEmployeeIds(draft.text, people, { includeAll:true }), []);
  }
});
