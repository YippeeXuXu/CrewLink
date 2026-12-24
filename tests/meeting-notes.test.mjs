import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { captionBatches, meetingDraft, parseCaptions, readCaptionFile } from '../apps/desktop/meeting-captions.js';
import { createMeetingAutosave } from '../apps/desktop/meeting-autosave.js';
import { draftMeetingMinutes, meetingTimeline, meetingInsights, modelMeetingMinutes, renderStructuredMinutes } from '../packages/runtime/meeting-notes.mjs';
import { meetingRoutes, MEETING_SCHEMAS } from '../electron/meeting-routes.mjs';
import { DESKTOP_SCHEMAS, validateSchema } from '../electron/ipc-router.mjs';

const owner = { kind: 'local-owner', callerId: 'owner' };
const roomId = 'private:local-owner:owner:writer';
const ref = meeting => ({ id: meeting.id, roomId, expectedRevision: meeting.revision });
function profile(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-meeting-'));
  const stores = [];
  let clock = 100000, revoked = false;
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  function open(actor = owner) {
    const store = meetingRoutes({ actor, dataDir, now: () => clock, requireRoomId(id) {
      if (revoked || ![roomId, 'project'].includes(id)) throw new Error('chat/room-unavailable');
      return id;
    } });
    stores.push(store);
    const invoke = (method, input) => {
      const channel = 'meeting:' + method;
      validateSchema(input, DESKTOP_SCHEMAS[channel]);
      return store.handlers[channel](input);
    };
    return { invoke, close: store.close };
  }
  return { dataDir, open, advance: ms => { clock += ms; }, revoke: () => { revoked = true; } };
}

test('UTF-8 subtitle input retains source labels, multiline speakers and millisecond positions without inferring the speaker', async () => {
  const srt = new File(['\uFEFF1\r\n00:00:03,402 --> 00:00:06,900\r\n本方：第一行\r\n第二行\r\n\r\n2\r\n00:03:24,000 --> 00:03:25,000\r\n这是一条普通字幕'], '字幕.srt');
  assert.deepEqual(parseCaptions(await readCaptionFile(srt), 'remote'), [
    { at: 3402, source: 'local', text: '第一行 第二行' }, { at: 204000, source: 'remote', text: '这是一条普通字幕' },
  ]);
  const vtt = 'WEBVTT\n\nNOTE 注释\n不会出现在字幕里\n\nintro\n00:01.005 --> 00:02.500 align:start\n<v 甲>暂时<b>不同意</b></v>\n\n00:10.210 --> 00:20.900\n<v 对方>是否通过？</v>';
  assert.deepEqual(parseCaptions(vtt), [
    { at: 1005, source: 'unknown', text: '甲：暂时不同意' },
    { at: 10210, source: 'remote', text: '是否通过？' },
  ]);
  assert.deepEqual(parseCaptions('[00:12] [本方] 确认时间\n01:23:05.12 对方：待定\n没有时间点'), [
    { at: 12000, source: 'local', text: '确认时间' }, { at: 4985120, source: 'remote', text: '待定' }, { source: 'unknown', text: '没有时间点' },
  ]);
});

test('invalid captions fail before a partial import and the bridge rejects file paths and extra fields', async () => {
  for (const text of ['00:00:01,200 --> 00:00:01,100\n逆序', '[00:75] 错误', 'WEBVTT\n\n无效', '基本文字\0']) {
    assert.throws(() => parseCaptions(text), /meeting\//);
  }
  for (const file of [new File(['文本'], '音频.wav'), new File([Uint8Array.of(255)], '字幕.txt')]) {
    await assert.rejects(readCaptionFile(file), /meeting\/file/);
  }
  const payload = { roomId, id: '11111111-1111-4111-8111-111111111111', expectedRevision: 1 };
  const cue = { source: 'unknown', text: '待核对', at: 0 };
  for (const cues of [[], [{ ...cue, at: -1 }], [{ ...cue, at: 1.5 }], [{ ...cue, source: 'device' }], [{ ...cue, text: '  ' }],
    [{ ...cue, path: 'private.txt' }], Array(200).fill({ ...cue, text: '字'.repeat(1500) })]) {
    assert.throws(() => validateSchema({ ...payload, cues }, MEETING_SCHEMAS['meeting:append']), /ipc\/invalid-payload/);
  }
  assert.throws(() => validateSchema({ roomId, actor: owner }, MEETING_SCHEMAS['meeting:list']), /ipc\/invalid-payload/);
});

test('long imported captions split after speaker attribution and repeated blocks survive deduplication', t=>{
  const {invoke}=profile(t).open();
  const text='第一句。'+'长'.repeat(4000)+'余'.repeat(1999)+'😀结束';
  const cues=parseCaptions('[00:03] 王经理：'+text);
  const meeting=invoke('start',{roomId,title:'完整字幕'});
  const row=invoke('append',{...ref(meeting),cues});
  assert.equal(row.timeline[0].text,'第一句。');
  assert.ok(row.timeline.every(cue=>cue.at===3000 && cue.label==='王经理' && cue.text.length<=2000 && cue.text.isWellFormed()));
  assert.equal(row.timeline.map(cue=>cue.text).join(''),text);
  assert.equal(invoke('append',{...ref(row),cues}).added,0);
});

test('merging two tracks keeps provenance, distinct amounts, repeated short answers, later repetitions and untimed text', () => {
  const cue = (at, source, text, timed = true) => ({ at, source, text, timed });
  const text = '这一笔合计为 1.5 万元。';
  const entries = meetingTimeline([
    cue(1500, 'remote', '这一笔合计为1.5万元！'), cue(1000, 'local', text),
    cue(1650, 'remote', '这一笔合计为15万元。'), cue(5000, 'remote', text),
    cue(6100, 'local', '同意'), cue(6200, 'remote', '同意'),
    cue(7000, 'local', text, false), cue(7000, 'remote', text, false),
  ]);
  assert.equal(entries.length, 7);
  assert.equal(entries[0].at, 1000);
  assert.equal(entries[0].echo.at, 1500);
  assert.equal(entries[0].echo.source, 'remote');
  assert.equal(entries[1].text, '这一笔合计为15万元。');
  assert.ok(entries.slice(1).every(entry => !entry.echo));
});

test('record, re-import, finish, edit and reopen locally while preventing stale writes and cross-room access', t => {
  const profileA = profile(t), profileB = profile(t);
  const first = profileA.open(), { invoke } = first;
  const active = invoke('start', { roomId, title: '业务例会' });
  if (process.platform !== 'win32') assert.equal(statSync(join(profileA.dataDir, 'meetings.sqlite')).mode & 0o777, 0o600);
  assert.throws(() => invoke('start', { roomId, title: '重复开始' }), /meeting\/in-progress/);
  assert.throws(() => invoke('finish', ref(active)), /meeting\/empty/);
  assert.throws(() => invoke('update', { ...ref(active), minutes: '未结束' }), /meeting\/in-progress/);
  const cues = parseCaptions('00:20 对方：决定采用第二版。\n00:22 本方：由小赵负责周五交付初稿。\n00:35 对方：还有分歧，建议重新核算。');
  const partial = invoke('append', { ...ref(active), cues });
  assert.equal(partial.added, 3);
  assert.equal(invoke('append', { ...ref(partial), cues }).added, 0);
  assert.throws(() => invoke('append', { ...ref(active), cues }), /meeting\/changed/);
  profileA.advance(44000);
  const next = invoke('append', { ...ref(partial), cues: parseCaptions('对方：我还有疑问，如何验收？') });
  assert.equal(next.timeline.at(-1).at, 44000);
  assert.equal(next.timeline.at(-1).timed, false);
  assert.deepEqual(next.insights.groups.map(group => group.count), [1, 1, 1, 2]);
  assert.deepEqual(next.insights.groups[1].items[0].missing, ['如何验收']);
  assert.deepEqual(invoke('list', { roomId: 'project' }).items, []);
  assert.throws(() => invoke('read', { roomId: 'project', id: active.id }), /meeting\/unavailable/);
  assert.throws(() => invoke('delete', { ...ref(next), roomId: 'project' }), /meeting\/unavailable/);
  assert.deepEqual(profileB.open().invoke('list', { roomId }).items, []);
  assert.deepEqual(profileA.open({ ...owner, callerId: 'another' }).invoke('list', { roomId }).items, []);
  assert.throws(() => profileA.open({ kind: 'local-employee', employeeId: 'writer', callerId: 'writer' }).invoke('list', { roomId }), /auth\/local-owner-required/);
  first.close();
  const reopened = profileA.open().invoke;
  assert.deepEqual(reopened('read', { id: active.id, roomId }).timeline, next.timeline);
  const finished = reopened('finish', ref(next));
  assert.equal(finished.generatedBy, 'local');
  assert.equal(reopened('read', { roomId, id: finished.id }).generatedBy, 'local');
  assert.match(finished.minutes, /- \*\*方案讨论\*\*：对方 · 决定采用第二版/);
  assert.match(finished.minutes, /对方 · 我还有疑问，如何验收？/);
  assert.match(finished.minutes, /由小赵负责周五交付初稿/);
  assert.throws(() => reopened('append', { ...ref(finished), cues }), /meeting\/ended/);
  const saved = reopened('update', { ...ref(finished), minutes: '核对后的纪要' });
  assert.equal(saved.generatedBy, null);
  assert.throws(() => reopened('delete', ref(finished)), /meeting\/changed/);
  assert.equal(reopened('read', { roomId, id: saved.id }).minutes, '核对后的纪要');
  assert.deepEqual(reopened('delete', ref(saved)), { removed: true });
  assert.deepEqual(reopened('list', { roomId }).items, []);
  profileA.revoke();
  assert.throws(() => reopened('list', { roomId }), /chat\/room-unavailable/);
});

test('history paginates independently and later subtitles remain writable above two million characters', t => {
  const { invoke } = profile(t).open();
  for (let i = 0; i < 31; i++) {
    const entry = invoke('start', { roomId, title: '测试' + i });
    const updated = invoke('append', { ...ref(entry), cues: [{ text: '原始内容', source: 'unknown' }] });
    invoke('finish', ref(updated));
  }
  const first = invoke('list', { roomId });
  assert.equal(first.items.length, 30);
  assert.equal(first.more, true);
  assert.ok(first.items.every(row => !('timeline' in row || 'minutes' in row || 'notes' in row)));
  assert.equal(invoke('list', { roomId, offset: 30 }).items[0].title, '测试0');
  let row = invoke('start', { roomId, title: '容量校验' });
  const cues = Array(125).fill({ text: '甲'.repeat(2000), source: 'unknown' });
  for (let i=0; i<8; i++) row = invoke('append', { ...ref(row), cues });
  row = invoke('append', { ...ref(row), cues: [{ text: '多出', source: 'local' }] });
  assert.equal(invoke('read', { roomId, id: row.id }).cueCount, 1001);
});

test('tentative and disputed items stay separate from decisions, assignment drafts cannot redirect other recipients', () => {
  const lines = ['建议决定采用第一版', '是否决定采用第一版？', '还没决定采用第一版', '不同意这个决定', '待办：整理发票'];
  const { groups } = meetingInsights(lines.map(text => ({ text })));
  assert.equal(groups[0].count, 0);
  assert.deepEqual(groups[1].items[0].missing, ['谁牵头', '何时交付', '如何验收']);
  const recipients = [{ id: 'author', name: '小白' }, { id: 'reviewer', name: '小蓝' }];
  assert.throws(() => meetingDraft('草稿', 'other', recipients), /meeting\/recipient/);
  assert.throws(() => meetingDraft('请 @小蓝 处理', 'author', recipients), /meeting\/mentions/);
  assert.throws(() => meetingDraft('＠所有人 处理', 'author', recipients), /meeting\/mentions/);
  assert.deepEqual(meetingDraft('  请跟进  ', 'author', recipients), { text: '请跟进', target: 'author', replyTo: null, attachments: [] });
});

test('speaker aliases survive later imports, rename, edited minutes and reopen without changing other speakers', t => {
  const fixture = profile(t);
  const { invoke, close } = fixture.open();
  const meeting = invoke('start', { roomId, title:'排期' });
  const cues = parseCaptions('张总：决定采用方案一。\n[Speaker 2] 我来周五交付。\n张总：这里有风险。\n我：由小王负责交付。');
  const draft = invoke('append', { ...ref(meeting), cues });
  assert.deepEqual(draft.timeline.map(x => x.speakerId), ['remote-1','remote-2','remote-1','me']);
  const rename = { roomId, meetingId: meeting.id, speakerId:'remote-1', name:'王总' };
  assert.throws(() => invoke('renameSpeaker', { ...rename, name:'  ' }), /ipc\/invalid/);
  assert.throws(() => invoke('renameSpeaker', { ...rename, speakerId:'__proto__' }), /ipc\/invalid/);
  assert.throws(() => invoke('renameSpeaker', { ...rename, roomId:'project' }), /meeting\/unavailable/);
  const renamed = invoke('renameSpeaker', rename);
  const more = invoke('append', { ...ref(renamed), cues:parseCaptions('张总：我会跟进。') });
  const finished = invoke('finish', ref(more));
  invoke('update', { ...ref(finished), minutes:finished.minutes + '\n手写备注：参会人 2' });
  const result = invoke('renameSpeaker', { ...rename, speakerId:'remote-2', name:'李经理' });
  assert.deepEqual(result.timeline.map(x => x.label), ['王总','李经理','王总','我','王总']);
  assert.equal(result.insights.groups[2].items[0].label, '王总');
  assert.match(result.minutes, /王总 · 决定/);
  assert.match(result.minutes, /王总 · 这里有风险/);
  assert.match(result.minutes, /- 参会人：王总、李经理、我/);
  assert.match(result.minutes, /李经理 · 我来周五交付。/);
  assert.match(result.minutes, /由小王负责交付/);
  assert.doesNotMatch(result.minutes, /待办负责人|待办事项/);
  assert.match(result.minutes, /手写备注：参会人 2$/);
  close();
  assert.deepEqual(fixture.open().invoke('read', { id:meeting.id, roomId }), result);
});

test('local speaker IDs survive IPC, deduplication, rename, minutes and reopening without crossing sources', t => {
  const fixture = profile(t);
  const { invoke, close } = fixture.open();
  const row = invoke('start', { roomId, title:'现场例会' });
  const append = cues => invoke('append', { ...ref(row), cues });
  const text = '我来周五交付。';
  for (const speakerId of ['local', 'local-0', 'local-01', 'local-10000', 'local-2x', 'remote-2']) {
    assert.throws(() => append([{source:'local', speakerId, text}]), /ipc\/invalid-payload/);
  }
  for (const source of ['remote','unknown']) {
    assert.throws(() => append([{source, speakerId:'local-2', text}]), /ipc\/invalid-payload/);
  }
  const next = append(['me','local-1','local-2','local-2','local-9999'].map(speakerId => ({source:'local', speakerId, text, at:1200})));
  assert.deepEqual(next.timeline.map(row => row.label), ['我','发言人 1','发言人 2','发言人 9999']);
  const renamed = invoke('renameSpeaker', { roomId, meetingId:row.id, speakerId:'local-2', name:'王工' });
  const finished = invoke('finish', ref(renamed));
  assert.match(finished.minutes, /王工 · 我来周五交付/);
  close();
  const saved = fixture.open().invoke('read', {roomId, id:row.id});
  assert.deepEqual(saved.timeline.map(row => [row.source, row.label]), [['local','我'],['local','发言人 1'],['local','王工'],['local','发言人 9999']]);
});

async function meetingFixture() {
  const { build } = await import('esbuild');
  const { createRequire } = await import('node:module');
  const { runInNewContext } = await import('node:vm');
  const require = createRequire(import.meta.url);
  const { outputFiles } = await build({ entryPoints:['apps/desktop/MeetingPanel.jsx'], bundle:true,
    write:false, jsx:'automatic', format:'cjs', platform:'node', packages:'external' });
  let index = 0;
  const cells = [], module = { exports:{} };
  function useState(initial) {
    const i = index++;
    return [cells[i] ?? initial, value => { cells[i] = value; }];
  }
  runInNewContext(outputFiles[0].text, { module, exports:module.exports, window:{},setTimeout,
    require:key => key === 'react' ? { ...require(key), useState } : require(key) });
  return { module, reset:()=>{index=0;} };
}

test('drawer and mini bar share a single stop and tail poll until a new recording', async()=>{
  const {module} = await meetingFixture();
  const calls=[];
  const capture=module.exports.createCaptureStop(async channel=>{
    calls.push(channel);
    return {running:channel==='meeting:stop'};
  });
  const key={roomId,id:'one'};
  const first=capture.stop(key);
  assert.equal(capture.stop({...key}),first);
  assert.equal((await first).running,false);
  await capture.stop(key);
  assert.deepEqual(calls,['meeting:stop','meeting:poll']);
  capture.reset(key.id);
  await capture.stop(key);
  assert.equal(calls.length,4);
});

test('the local draft warning survives reopening and clears when regeneration succeeds', async t => {
  const { module } = await meetingFixture();
  const { renderToStaticMarkup } = await import('react-dom/server');
  const render = ({ generatedBy, generationError }, status) => renderToStaticMarkup(module.exports.MeetingStatus({ generatedBy, generationError, status }));
  const fixture = profile(t);
  const { invoke, close } = fixture.open();
  const row = invoke('start', { roomId, title: '例会' });
  const saved = invoke('update', { ...ref(row), notes: '周五交付' });
  const local = invoke('finish', ref(saved));
  close();
  const routes = meetingRoutes({ actor: owner, dataDir: fixture.dataDir, requireRoomId: id => id,
    generate: async () => JSON.stringify({ summary: '确认交付日期。', points: [{ topic: '排期', detail: '周五交付。' }] }) });
  t.after(() => routes.close());
  const read = () => routes.handlers['meeting:read']({ roomId, id: local.id });
  assert.match(render(local), /role="status".*meeting-warning.*默认模型.*本地简版/);
  assert.doesNotMatch(render(local), /可点击/);
  assert.equal(render(read()), render(local));
  assert.doesNotMatch(render(local, '正在生成纪要…'), /本地简版/);
  const failed = meetingRoutes({ actor: owner, dataDir: fixture.dataDir, requireRoomId: id => id,
    generate: async () => { throw new Error('sk-private /Users/private/file'); } });
  const fallback = await failed.handlers['meeting:finish'](ref(read()));
  const minutes = '人工定稿\n  预算 120 万，周五确认。';
  const edited = routes.handlers['meeting:update']({ ...ref(read()), minutes });
  const preserved = await failed.handlers['meeting:finish'](ref(edited));
  failed.close();
  assert.equal(preserved.minutes, minutes);
  assert.equal(preserved.generatedBy, null);
  assert.match(render(preserved), /模型调用出错.*保留原纪要/);
  assert.deepEqual(read(), preserved);
  assert.match(render(fallback), /模型调用出错.*本地简版/);
  assert.doesNotMatch(JSON.stringify(fallback), /sk-private|Users/);
  const regenerated = await routes.handlers['meeting:finish'](ref(read()));
  assert.equal(regenerated.generationError, null);
  assert.equal(regenerated.generatedBy, 'model');
  assert.equal(regenerated.endedAt, local.endedAt);
  assert.equal(render(read()), '');
  assert.equal(render(row), '');
});

test('local, structured and custom minutes keep addresses while stripping member mentions', async () => {
  const notes = '请@小李联系 team+ops@example.com 和 qa＠mail.example.org';
  const input = { title: '例会', notes, timeline: [] };
  const structured = JSON.stringify({ summary: notes, points: [{ topic: '联系', detail: notes }] });
  for (const minutes of [draftMeetingMinutes(input), await modelMeetingMinutes(input, async () => structured),
    await modelMeetingMinutes({ ...input, minutesFormat: '简要' }, async () => notes)]) {
    assert.match(minutes, /请小李联系 team\+ops@example\.com 和 qa＠mail\.example\.org/);
  }
});

test('inline speaker pill cancels on Escape, waits for IME and persists on Enter', async t => {
  const {module,reset}=await meetingFixture();
  const { invoke } = profile(t).open();
  const meeting = invoke('start',{ roomId, title:'例会' });
  const { timeline } = invoke('append',{ ...ref(meeting), cues:parseCaptions('[Speaker 1] 我来负责。') });
  function render() {
    reset();
    return module.exports.SpeakerPill({ entry:timeline[0], rename:(speakerId,name) =>
      invoke('renameSpeaker',{ roomId, meetingId:meeting.id, speakerId, name }) });
  }
  const press = (key,isComposing=false) => render().props.onKeyDown({ key, nativeEvent:{isComposing}, preventDefault(){}, stopPropagation(){} });
  const read = () => invoke('read',{ roomId,id:meeting.id }).timeline[0].label;
  render().props.onClick();
  assert.equal(render().type,'input');
  render().props.onChange({target:{value:'取消'}});
  press('Escape');
  assert.equal(render().type,'button');
  render().props.onClick();
  render().props.onChange({target:{value:'张总'}});
  press('Enter',true);
  assert.equal(read(),'参会人 1');
  press('Enter');
  assert.equal(read(),'张总');
});

test('meeting minutes can finish after hours without an explicit positive timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = { title: '例会', timeline: [], notes: '原定日期不变' };
  for (const timeoutMs of [undefined, 0, null, -1]) {
    const { promise, resolve } = Promise.withResolvers();
    let signal;
    const slow = modelMeetingMinutes(input, (_, guard) => {
      signal = guard;
      return promise;
    }, timeoutMs);
    t.mock.timers.tick(3 * 60 * 60 * 1000);
    assert.equal(signal.aborted, false);
    resolve('按计划推进。原定日期不变。');
    assert.match(await slow, /按计划推进/);
  }
});

test('an explicit timeout cancels a stalled model and reports the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = { title: '例会', timeline: [], notes: '原定日期不变' };
  let signal, reason;
  const stalled = modelMeetingMinutes(input, (_, guard) => {
    signal = guard;
    return new Promise(() => {});
  }, 5000, message => { reason = message; });
  t.mock.timers.tick(4999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(await stalled, undefined);
  assert.match(reason, /超时.*5 秒/);
});

test('finish aborts a stalled model and rejects stale output when a speaker changes', async t => {
  const { dataDir } = profile(t);
  let signal, release;
  const routes = meetingRoutes({ actor: owner, dataDir, requireRoomId: id => id, timeoutMs: 25,
    generate: (_, guard) => new Promise(resolve => { signal = guard; release = resolve; }) });
  t.after(() => routes.close());
  const call = (method, input) => routes.handlers['meeting:' + method](input);
  function start() {
    const row = call('start', { roomId, title: '测试' });
    return call('append', { ...ref(row), cues: [{ source: 'local', text: '决定明天发布。' }] });
  }
  const local = await call('finish', ref(start()));
  assert.ok(signal.aborted);
  assert.equal(local.generatedBy, 'local');
  assert.equal(local.minutes, draftMeetingMinutes(local));
  assert.match(local.generationError, /超时/);
  const next = start();
  const pending = call('finish', ref(next));
  call('renameSpeaker', { roomId, meetingId: next.id, speakerId: 'me', name: '小陈' });
  release('已过期');
  await assert.rejects(pending, { code: 'meeting/changed' });
  assert.equal(call('read', { roomId, id: next.id }).endedAt, null);
});

test('legacy meetings migrate on reopen and note patches work before and after finish without changing the end time', t => {
  const fixture = profile(t);
  const first = fixture.open();
  const row = first.invoke('start', { roomId, title: '预算评审' });
  assert.equal(row.notes, '');
  first.close();
  const old = new DatabaseSync(join(fixture.dataDir, 'meetings.sqlite'));
  try { old.exec('ALTER TABLE meetings DROP COLUMN notes; ALTER TABLE meetings DROP COLUMN generated_by; ALTER TABLE meetings DROP COLUMN generation_error'); } finally { old.close(); }

  const { invoke, close } = fixture.open();
  const key = { roomId, id: row.id };
  assert.deepEqual(invoke('read', key), row);
  for (const patch of [{}, { notes: 1 }, { notes: null }, { notes: 'x\0' },
    { notes: '新笔记', minutes: '  ' }, { notes: '新笔记', extra: '拒绝' }]) {
    assert.throws(() => invoke('update', { ...ref(row), ...patch }), /ipc\/invalid-payload/);
  }
  assert.throws(() => invoke('update', { ...ref(row), notes: '一同回滚', minutes: '提前写入' }), /meeting\/in-progress/);
  const full = invoke('update', { ...ref(row), notes: '字'.repeat(64001) });
  assert.ok(draftMeetingMinutes(full).length <= 64000);
  assert.equal(full.notes.length, 64001);
  const cleared = invoke('update', { ...ref(full), notes: '' });
  assert.equal(cleared.notes, '');
  assert.throws(() => invoke('finish', ref(cleared)), /meeting\/empty/);
  assert.throws(() => invoke('update', { ...ref(row), notes: '旧版本' }), /meeting\/changed/);
  const notes = '预算：上限 1.5 万元，不同意增加。\n由小李周五复核。\n';
  const saved = invoke('update', { ...ref(cleared), notes });
  assert.equal(saved.endedAt, null);
  assert.equal(saved.minutes, '');
  close();
  const reopened = fixture.open().invoke;
  assert.equal(reopened('read', key).notes, notes);
  const done = reopened('finish', ref(saved));
  assert.match(done.minutes, /- 参会人：未标注\n\n## 一、会议摘要\n预算：上限 1.5 万元，不同意增加。由小李周五复核。\n\n## 二、重点内容\n- \*\*预算\*\*：上限 1.5 万元，不同意增加。/);
  const edit = reopened('update', { ...ref(done), minutes: '已核对' });
  assert.equal(edit.notes, notes);
  const both = reopened('update', { ...ref(edit), notes: '新进度', minutes: '修改版' });
  const latest = reopened('update', { ...ref(both), notes: '交付：延至周一' });
  assert.equal(latest.minutes, '修改版');
  fixture.advance(15000);
  const again = reopened('finish', ref(latest));
  assert.equal(again.endedAt, done.endedAt);
  assert.equal(again.revision, latest.revision + 1);
  assert.equal(again.minutes, latest.minutes);
  assert.match(again.generationError, /未配置/);
  const blank = reopened('update', { ...ref(again), notes: ' \n' });
  assert.throws(() => reopened('finish', ref(blank)), /meeting\/empty/);
  assert.equal(reopened('read', key).minutes, again.minutes);
});

test('prose, fences and extra keys cannot displace the supplied title, time, participants or two-section layout', async () => {
  const input = { title: '预算评审', startedAt: new Date(2026, 0, 8, 9, 5).getTime(), notes: '不增预算', timeline: [] };
  const value = { summary: '讨论预算。暂不调整。', points: [{ topic: '预算上限', detail: '不增加预算。' }] };
  const expected = '# 预算评审\n- 时间：2026-01-08 09:05\n- 参会人：未标注\n\n## 一、会议摘要\n讨论预算。暂不调整。\n\n## 二、重点内容\n- **预算上限**：不增加预算。';
  assert.equal(renderStructuredMinutes({ ...input, participants: [], ...value }), expected);
  const json = JSON.stringify(value);
  const mixed = JSON.stringify({ ...value, points: [null, {}, { topic: '空' }, ...value.points, { detail: '缺少标题' }, ''] });
  assert.equal(await modelMeetingMinutes(input, async () => mixed), expected);
  const short = await modelMeetingMinutes(input, async () => JSON.stringify({ summary: '暂缓发布。', points: [null] }));
  assert.match(short, /暂缓发布。\n\n## 二、重点内容\n- 暂无可用要点。/);
  const extra = { ...value, title: '伪造标题', startedAt: 0, participants: ['路人'], todo: ['第三节'],
    points: [{ ...value.points[0], extra: '其他' }] };
  for (const reply of [json, '```json\n' + json + '\n```', ' \n```\n' + json + '\n``` ', '说明' + json + '结束',
    '以下是纪要：\n```JSON\n' + JSON.stringify(extra, null, 2) + '\n```\n请查收。']) {
    assert.equal(await modelMeetingMinutes(input, async () => reply), expected);
  }
  for (const reply of ['null', '[]', '{}', '{bad json}', '只返回了文字', undefined,
    ...[' ', '＠\n@', 123].map(summary => JSON.stringify({ ...value, summary }))]) {
    assert.equal(await modelMeetingMinutes(input, async () => reply), undefined);
  }
  for (const point of [null, '文本', { topic: '空' }, { topic: '内容', detail: '\t＠' }, { topic: '内容', detail: 42 }]) {
    const minutes = await modelMeetingMinutes(input, async () => JSON.stringify({ ...value, points: [point] }));
    assert.match(minutes, /讨论预算。[\s\S]*暂不调整。/);
  }
  const local = draftMeetingMinutes({ ...input, notes: '## 三、待办事项\n@小王 **确认**\n保留否定：不加价。' });
  assert.deepEqual(local.match(/^#+ .+$/gmu), ['# 预算评审', '## 一、会议摘要', '## 二、重点内容']);
  assert.doesNotMatch(local, /[@＠]/u);
});

test('raw and escaped control characters normalize to one line and follow-ups do not create a new section', async () => {
  const input = { title: '例会', timeline: [] };
  for (const topic of ['待办', '待办事项', '待办\n事项', '行动项', '行动项清单', '待办/行动项']) {
    const json = JSON.stringify({ summary: '确认预算。\r\n\u2028维持原价。', points: [
      { topic: '  ' + topic + '\n', detail: '@小王\u0000\u0007周五复核。' },
      { topic: '采购\t安排', detail: '由＠小李\n确认。\n## 三、备注' },
    ] });
    for (const reply of [json, json.replaceAll('\\n', '\n').replaceAll('\\t', '\t').replace('\\u0000', '\0')]) {
      const minutes = await modelMeetingMinutes(input, async () => reply);
      assert.match(minutes, /确认预算。 维持原价。/);
      assert.match(minutes, /- \*\*后续跟进\*\*：小王 周五复核。\n- \*\*采购 安排\*\*：由小李 确认。 ## 三、备注$/);
      assert.deepEqual(minutes.match(/^#+ .+$/gmu), ['# 例会', '## 一、会议摘要', '## 二、重点内容']);
      assert.doesNotMatch(minutes, /[@＠\x00-\x09\x0b-\x1f\u2028\u2029]/u);
    }
  }
});

test('finish sends current notes and speaker labels on every generation and falls back to the same layout offline', async t => {
  const fixture = profile(t);
  const contexts = [];
  const routes = meetingRoutes({ dataDir: fixture.dataDir, actor: owner, requireRoomId: id => id,
    generate: async context => {
      const data = JSON.parse(context.messages[0].content);
      contexts.push(data);
      return JSON.stringify({ summary: '核对计划。保留原定时间。', points: [{ topic: '排期', detail: data.notes }] });
    } });
  t.after(() => routes.close());
  const call = (channel, input) => routes.handlers['meeting:' + channel](input);
  const row = call('start', { roomId, title: '产品排期' });
  await assert.rejects(call('finish', ref(row)), /meeting\/empty/);
  assert.equal(contexts.length, 0);
  const written = call('update', { ...ref(row), notes: '第一版' });
  const first = await call('finish', ref(written));
  assert.equal(first.generatedBy, 'model');
  assert.deepEqual(contexts[0], { title: row.title, startedAt: row.startedAt, participants: [], notes: written.notes, transcript: [] });
  assert.match(first.minutes, /\*\*排期\*\*：第一版/);
  const next = call('start', { roomId, title: '讨论' });
  const added = call('append', { ...ref(next), cues: parseCaptions('张总：不同意涨价。\n张总：周五复核。') });
  const mixed = call('update', { ...ref(added), notes: '以原价为准' });
  const local = draftMeetingMinutes(mixed);
  assert.ok(local.indexOf(mixed.notes) < local.indexOf('不同意涨价'));
  assert.match(local, /周五复核/);
  const done = await call('finish', ref(mixed));
  const named = call('renameSpeaker', { roomId, meetingId: done.id, speakerId:'remote-1', name:'张经理' });
  const edited = call('update', { ...ref(named), notes:'保留原价，周五复核' });
  const again = await call('finish', ref(edited));
  assert.deepEqual(contexts.at(-1).participants, ['张经理']);
  assert.deepEqual(contexts.at(-1).transcript.map(cue => cue.label), ['张经理','张经理']);
  assert.equal(contexts.at(-1).notes, edited.notes);
  assert.match(again.minutes, /- 参会人：张经理/);
  assert.match(again.minutes, /\*\*排期\*\*：保留原价，周五复核/);
  assert.equal(again.endedAt, done.endedAt);
});

test('autosave coalesces blur and finish during creation, retries caption revisions and never replaces a newer draft', async t => {
  const { invoke } = profile(t).open();
  const calls = [];
  let release, record, race = true;
  const writer = createMeetingAutosave({ roomId, onRecord: next => { record = next; }, onStart: () => {}, onError: assert.ifError,
    invoke: async (channel, input) => {
      calls.push(channel);
      if (channel === 'meeting:start') await new Promise(resolve => { release = resolve; });
      if (channel === 'meeting:update' && race) {
        race = false;
        invoke('append', { ...ref(record), cues: parseCaptions('请核对金额。') });
      }
      return invoke(channel.slice(8), input);
    } });
  writer.edit('第一版', '评审');
  writer.persist();
  writer.edit('补充到第二版', '评审');
  const finish = writer.flush();
  release();
  const latest = await finish;
  assert.equal(calls.filter(channel => channel === 'meeting:start').length, 1);
  assert.equal(latest.notes, '补充到第二版');
  assert.equal(latest.timeline.length, 1);
  assert.match(invoke('finish', ref(latest)).minutes, /补充到第二版/);
  assert.equal(invoke('list', { roomId }).items.length, 1);
});

test('autosave waits 600ms, flushes immediately on exit and refuses a competing notes edit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { invoke } = profile(t).open();
  const calls = [];
  const writer = createMeetingAutosave({ roomId, onRecord: () => {}, onStart: () => {}, onError: assert.ifError,
    invoke: async (channel, input) => { calls.push(channel); return invoke(channel.slice(8), input); } });
  writer.edit('旧', '例会');
  t.mock.timers.tick(400);
  writer.edit('新', '例会');
  t.mock.timers.tick(599);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, ['meeting:start']);
  const first = await writer.flush();
  assert.equal(first.notes, '新');
  writer.edit('离开前最后一句', '例会');
  writer.persist();
  const last = await writer.flush();
  assert.equal(last.notes, '离开前最后一句');
  invoke('update', { ...ref(last), notes: '另一窗口修改' });
  writer.edit('本机草稿', '例会');
  await assert.rejects(writer.flush(), /meeting\/changed/);
  assert.equal(invoke('read', { roomId, id: last.id }).notes, '另一窗口修改');
});

test('numbered chatter in a long transcript cannot crowd out a decision, negation or deadline', () => {
  const timeline = meetingTimeline([
    { source: 'local', at: 0, text: '决定维持 1.5 万元预算，不追加。' },
    { source: 'local', at: 1, text: '这个版本先不投放。' },
    ...Array.from({ length: 30 }, (_, i) => ({ source: 'remote', at: i + 1, text: '这是第 ' + i + ' 页。' })),
    { source: 'remote', at: 40, text: '王经理负责周五提交清单。' },
  ]);
  const minutes = draftMeetingMinutes({ title: '预算评审', startedAt: 10000, notes: '费用控制', timeline });
  const points = minutes.split('## 二、重点内容\n')[1];
  assert.match(points, /费用控制[\s\S]*1.5 万元预算，不追加。[\s\S]*王经理负责周五提交清单/);
  assert.match(points, /这个版本先不投放。/);
  assert.doesNotMatch(points, /这是第|待办事项/);
});

test('Chinese markdown, prose and nonstandard JSON keep the model summary under the two trusted headings', async () => {
  const input = { title:'预算会', timeline:[{ label:'小林', text:'不应回退到逐句字幕' }] };
  const summary = '会议确认维持原预算。';
  for (const reply of [
    '<think>隐藏内容</think>\n## 一、会议摘要\n' + summary + '\n## 二、重点内容\n- **待办事项**：@小李周五复核。',
    '会议摘要：' + summary + '\n1. 复核：小李周五复核。',
    summary + '小李周五复核。',
    JSON.stringify({ summary:summary + '小李周五复核。', points:[] }),
    JSON.stringify({ summary, points:['复核：小李周五复核。'] }),
    '{"会议摘要":"会议确认维持原预算。","重点内容":[{"议题":"复核","内容":"小李周五复核。",}],}',
  ]) {
    const result = await modelMeetingMinutes(input, async () => reply);
    assert.deepEqual(result.match(/^#+ .+$/gmu), ['# 预算会', '## 一、会议摘要', '## 二、重点内容']);
    assert.match(result, /参会人：小林\n\n## 一、会议摘要\n会议确认维持原预算。\n\n## 二、重点内容\n- \*\*.+?\*\*：小李周五复核。$/);
    assert.doesNotMatch(result, /逐句字幕|隐藏内容|待办事项|[@＠]/u);
  }
  const long='字'.repeat(64001);
  assert.ok((await modelMeetingMinutes(input,async()=>long)).includes(long));
  for (const reply of ['抱歉，我无法根据您的资料生成会议纪要。', '<think>内部推理不属于会议摘要</think>', '无内容']) {
    assert.equal(await modelMeetingMinutes(input, async () => reply), undefined);
  }
});

test('SRT, VTT and plain text imports skip blank cues, retain time and decode GB18030 and UTF-16',async t=>{
  const {invoke}=profile(t).open();
  const meeting=invoke('start',{roomId,title:'字幕导入'});
  const srt='1\n00:00:01,000 --> 00:00:02,000\n  \n\n2\n00:00:04,000 --> 00:00:05,000\n本方：有效';
  const cues=parseCaptions(await readCaptionFile(new File([Buffer.from('\ufeff'+srt,'utf16le').swap16()],'in.srt')));
  assert.deepEqual(cues,[{source:'local',at:4000,text:'有效'}]);
  assert.deepEqual(parseCaptions('WEBVTT\n\n00:01 --> 00:02\n<b></b>\n\n00:04 --> 00:05\n本方：有效'),cues);
  assert.deepEqual(parseCaptions('[00:01] 本方：\n[00:04] 本方：有效'),cues);
  assert.equal(await readCaptionFile(new File([Buffer.from('d6d0cec4','hex')],'notes.txt')),'中文');
  const row=invoke('append',{...ref(meeting),cues:[{source:'unknown',text:''},...cues,{source:'local',text:'  '}]});
  assert.equal(row.added,1);
  assert.equal(row.timeline[0].text,'有效');
});

test('U-106 minutes debounce, history switch and drawer cleanup persist the newest edit under the original meeting', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const fixture = profile(t), { invoke, close } = fixture.open();
  const finish = title => {
    const start = invoke('start',{roomId,title});
    return invoke('finish',ref(invoke('update',{...ref(start),notes:title})));
  };
  const one = finish('甲'), two = finish('乙');
  let saved = 0, release;
  const writer = createMeetingAutosave({ roomId, onRecord() {}, onSaved:()=>saved++, onError:assert.ifError,
    invoke:async (channel,input) => {
      if (input.minutes === '编辑中') await new Promise(resolve=>{release=resolve;});
      return invoke(channel.slice(8),input);
    } });
  writer.publish(one);
  writer.editMinutes('草稿');
  t.mock.timers.tick(599);
  assert.equal(invoke('read',{roomId,id:one.id}).minutes,one.minutes);
  t.mock.timers.tick(1);
  await writer.flush();
  assert.equal(saved,1);
  writer.editMinutes('编辑中');
  writer.persist();
  await Promise.resolve();
  writer.editMinutes('甲的最终修改');
  const pending = writer.flush();
  release();
  await pending;
  writer.publish(two);
  writer.editMinutes('乙的最终修改');
  writer.edit('乙的新笔记','乙');
  writer.persist();
  await writer.flush();
  close();
  const next = fixture.open();
  const read = id=>next.invoke('read',{roomId,id});
  assert.equal(read(one.id).minutes,'甲的最终修改');
  assert.equal(read(two.id).minutes,'乙的最终修改');
  assert.equal(read(two.id).notes,'乙的新笔记');
});

test('U-106 saves an intentionally cleared draft and blocks a history switch on competing minutes', async t => {
  const { invoke } = profile(t).open();
  const start = invoke('start',{roomId,title:'核对草稿'});
  const done = invoke('finish',ref(invoke('update',{...ref(start),notes:'准备清单'})));
  let saved = 0;
  const writer = createMeetingAutosave({roomId,onRecord() {},onSaved:()=>saved++,onError:assert.ifError,
    invoke:async (channel,input)=>invoke(channel.slice(8),input)});
  writer.publish(done);
  writer.editMinutes('');
  const empty = await writer.flush();
  assert.equal(invoke('read',{id:done.id,roomId}).minutes,'');
  assert.equal(saved,1);
  invoke('update',{...ref(empty),minutes:'另一窗口的修改'});
  writer.editMinutes('本机手工修订');
  await assert.rejects(writer.flush(),{code:'meeting/changed'});
  await assert.rejects(writer.flush(),{code:'meeting/changed'});
  assert.equal(saved,1);
  assert.equal(invoke('read',{id:done.id,roomId}).minutes,'另一窗口的修改');
});

test('large caption files import all batches in order, including a long timed cue',async t=>{
  const {invoke}=profile(t).open();
  const text='小组进度'.repeat(100000);
  const cues=parseCaptions(await readCaptionFile(new File(['[00:01] '+text+'\n'+'好\n'.repeat(5001)],'long.txt')));
  const batches=[...captionBatches(cues)];
  assert.deepEqual(batches.map(batch=>batch.length),[1,5000,1]);
  let meeting=invoke('start',{roomId,title:'大批字幕'});
  for (const batch of batches) meeting=invoke('append',{...ref(meeting),cues:batch});
  assert.equal(meeting.cueCount,5201);
  assert.equal(meeting.timeline.filter(row=>row.timed).map(row=>row.text).join(''),text);
});
