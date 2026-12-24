import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { composerCommands, editCommand, isLongText } from '../apps/desktop/composer-tools.js';
import { chatSubmission } from '../apps/desktop/use-chat-outbox.js';
import { extractMentionedEmployeeIds } from '../packages/shared/mentions.js';
import { outboxHandlers, OUTBOX_SCHEMAS } from '../electron/outbox-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';

const employees = [
  { id: 'a', name: '小王', status: 'active', tools: [], sandbox: 'workspace_write' },
  { id: 'b', name: '小徐', status: 'active', tools: ['read_project_file'], sandbox: 'read_only' },
];
const skills = [
  {id:'report-review', name:'附件核对', description:'核验数据和口径',enabled:true},
  {id:'disabled', name:'隐藏技能', description:'不应出现',enabled:false},
];
const project = { id: 'week', status: 'active', members: employees.map(e => ({ principalId: 'local:' + e.id })) };
const requests = patch => composerCommands({ internal:true, skills, ...patch });

test('slash menu groups enabled skills, personal phrases and available actions, isolating external conversations', () => {
  const options = { quickCommands:[{name:'周报',text:'列出本周事项'}], manage() {},
    actions:[{name:'压缩',run(){},description:'已使用 35%'},{name:'定时',run:null}] };
  assert.deepEqual(requests(options).map(c=>[c.group,c.name]),[
    ['调用技能','附件核对'],['常用指令','周报'],['常用指令','管理常用指令'],['会话与系统动作','压缩'],
  ]);
  for (const query of ['附件','附对','RepRev','口径']) assert.equal(requests({query})[0].text, '[skill:report-review]');
  assert.deepEqual(requests({...options,internal:false}).map(c=>c.name),['周报','管理常用指令']);
  const [action] = requests({...options,query:'压缩'});
  assert.deepEqual(editCommand('前文 /压缩 后文',6,'/压缩',action),{text:'前文  后文',caret:3});
  assert.deepEqual(editCommand('前文 /报 后文',5,'/报',options.quickCommands[0]),{text:'前文 列出本周事项 后文',caret:9});
});

test('skill insertions preserve mentions, trailing prose and only one copy of the selected marker', () => {
  const head = '@小王 @小徐', details = '核对进度';
  const [read] = requests({ query:'附件' });
  const result = editCommand(head + details, head.length, null, read);
  assert.deepEqual(extractMentionedEmployeeIds(result.text, employees), ['a','b']);
  assert.equal(result.text.slice(result.caret), details);
  const [selected] = requests({ text:result.text, query:'附件' });
  assert.equal(selected.selected,true);
  assert.equal(editCommand(result.text, result.caret, null, selected).text,result.text);
});

test('long paste threshold counts code points, preserving emoji and exact boundary', () => {
  for (const char of ['文','🧾']) {
    assert.equal(isLongText(char.repeat(3999)),false);
    assert.equal(isLongText(char.repeat(4000)),true);
  }
});

test('multi-recipient skill marker, image and spreadsheet survive failed send and outbox restart as one submission', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-composer-'));
  t.after(() => rmSync(dataDir, { recursive:true, force:true }));
  const text = '@小王 @小徐 核对这两份材料 /附件';
  const targets = extractMentionedEmployeeIds(text, employees);
  const [read] = requests({ targets, text, query:'附件' });
  const draft = { text:editCommand(text, text.length, '/附件', read).text,
    attachments:[{id:'shot',name:'截图.png',kind:'image'}, {id:'sheet',name:'明细.xlsx',kind:'file'}] };
  assert.match(draft.text, /\[skill:report-review\]/);
  const id = 'one-request';
  const expected = chatSubmission({ projectId:project.id }, targets, draft, id);
  const calls = [];
  const open = () => outboxHandlers({ dataDir, actor:{kind:'local-owner',callerId:'owner'},
    inspectSubmission:()=>({status:'absent'}), sendChat:async payload => {
      calls.push(payload);
      if (calls.length === 1) throw new Error('offline');
      return {runId:'accepted'};
    } });
  const first = open();
  const request = {id, item:{ ...draft, targets, projectId:project.id }};
  first['outbox:save'](validateSchema(request, OUTBOX_SCHEMAS['outbox:save']));
  assert.equal(calls.length,0);
  assert.equal((await first['outbox:send']({id})).status,'failed');
  const next = open();
  assert.deepEqual(next['outbox:list']()[0].item, request.item);
  assert.equal((await next['outbox:send']({id,retry:true})).status,'sent');
  assert.equal((await next['outbox:send']({id,retry:true})).status,'removed');
  assert.deepEqual(calls,[expected,expected]);
});
