import test from 'node:test';
import assert from 'node:assert/strict';
import { searchMessages } from '../packages/runtime/chat-search.mjs';

const search = (text, query) => searchMessages([{ messageId: 'm', roomId: 'room', text }], { roomId: 'room', query });

test('search previews remove Markdown and table separators before truncation', () => {
  const text = '### 发布安排\n**重点** __任务__ ~~旧版~~ `代码`\n| 工作 | 状态 |\n| :--- | ---: |\n| 发布 | 已完成 |';
  assert.equal(search(text, '发布')[0].snippet, '发布安排 重点 任务 旧版 代码 工作 状态 发布 已完成');
  assert.equal(search('标题\n:--- | ---:\n内容 | 状态', '内容')[0].snippet, '标题 内容 状态');
});

test('snippet window is based on clean text and keeps a late match visible', () => {
  const text = `${'**开头** '.repeat(100)}目标${' __后续__'.repeat(100)}`;
  const snippet = search(text, '目标')[0].snippet;
  assert.ok(snippet.includes('目标'));
  assert.equal(snippet.length, 240);
  assert.doesNotMatch(snippet, /[*_`~|]/);
  assert.equal(search('keep snake_case and C#', 'snake_case')[0].snippet, 'keep snake_case and C#');
});

test('clean previews preserve source content, attachment metadata and search scope', () => {
  const attachments = [{ id: 'a', name: 'report.md', kind: 'file', text: '| **目标** | 交付 |\n| :--- | ---: |' }];
  const messages = [{ messageId: 'm', roomId: 'room', authorPrincipalId: 'writer', text: '**目标**', attachments }];
  const before = structuredClone(messages);
  const results = searchMessages(messages, { roomId: 'room', query: '目标', filter: 'file', senderId: 'writer' });
  assert.equal(results[0].snippet, '目标 交付');
  assert.equal(results[0].matchedField, 'attachment_text');
  assert.deepEqual(results[0].attachments, attachments);
  assert.deepEqual(messages, before);
  assert.equal(searchMessages(messages, { roomId: 'other', query: '目标' }).length, 0);
  assert.equal(searchMessages(messages, { roomId: 'room', query: '目标', senderId: 'other' }).length, 0);
});


test('empty query browses room media and files while retaining sender and category scope', () => {
  const messages = [
    { messageId: 'plain', roomId: 'room', text: 'plain' },
    { messageId: 'media', roomId: 'room', authorPrincipalId: 'local:a', attachments: [{ id: 'i', name: 'image.png', kind: 'image' }, { id: 'f', name: 'file.pdf', kind: 'file' }] },
    { messageId: 'foreign', roomId: 'other', attachments: [{ id: 'x', name: 'x.png', kind: 'image' }] },
  ];
  assert.deepEqual(searchMessages(messages, { roomId: 'room', query: '' }).map(x => x.messageId), ['media']);
  assert.equal(searchMessages(messages, { roomId: 'room', query: '', senderId: 'local:b' }).length, 0);
  assert.equal(searchMessages(messages, { roomId: 'room', query: '', filter: 'file' })[0].kind, 'file');
  assert.equal(search('- [x] 已完成\n* [ ] 待处理\n- [X] 核对', '完成')[0].snippet, '已完成 待处理 核对');
});
