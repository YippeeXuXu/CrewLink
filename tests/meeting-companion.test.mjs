import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createDesktopService } from '../electron/desktop-service.mjs';
import { IpcRouter, registerDesktopRoutes } from '../electron/ipc-router.mjs';
import { draftMeetingMinutes, meetingInsights, meetingTimeline } from '../packages/runtime/meeting-notes.mjs';
import { captureGuidance, dispatchMeeting, meetingTime, parseCaptions, speakerLabel } from '../apps/desktop/meeting-captions.js';

const timed = (source, at, text) => ({ source, text, at, timed: true });
test('dual audio matches near-identical utterances once at 3s, preserving amounts, polarity and other utterances', () => {
  const utterance = '大家决定明天上午提交最新的项目方案';
  const local = timed('local', 0, utterance);
  const remote = timed('remote', 3000, '大家决定，明天上午提交最新项目方案。');
  const timeline = meetingTimeline([remote, local, timed('remote', 3001, utterance)]);
  assert.equal(timeline.length, 2);
  assert.equal(timeline[0].source, 'local');
  assert.equal(timeline[0].echo.text, remote.text);
  assert.equal(meetingTimeline([local, { ...remote, at: 0 }])[0].source, 'remote');
  for (const other of [
    { ...remote, at: 3001 }, { ...remote, source: 'local' }, { ...remote, source: 'unknown' },
    { ...remote, timed: false }, { ...remote, text: utterance.replace('提交', '不提交') },
    { ...remote, text: utterance.replace('明天', '后天') },
  ]) assert.equal(meetingTimeline([local, other]).length, 2);
  const task = '请小李负责周五下午完成最终版项目交付清单';
  assert.equal(meetingTimeline([timed('local', 0, task), timed('remote', 20, task.replace('小李', '小赵'))]).length, 2);
  const cost = '立项之后本次活动的预算上限最终确定为1.5万元';
  assert.equal(meetingTimeline([timed('local', 0, cost), timed('remote', 20, cost.replace('1.5', '15'))]).length, 2);
});

test('timeline and companion share time references, with actionable gaps and no duplicated echo in minutes', () => {
  const timeline = meetingTimeline(parseCaptions([
    '00:12 我方/现场：本次目标是按时完成交接。',
    '00:14 参会对方：请小陈整理最终的交付清单。',
    '00:15 本方：请小陈整理最终交付清单。',
    '00:18 对方：供应商延期，存在缺口。',
    '01:05 本方：预算是否足够？',
  ].join('\n')).map(cue => ({ ...cue, timed: true })));
  assert.equal(timeline.length, 4);
  assert.equal(speakerLabel(timeline[0].source), '我方/现场');
  assert.equal(speakerLabel(timeline[1].source), '参会对方');
  const insights = meetingInsights(timeline);
  assert.deepEqual(insights.groups.map(g => g.count), [1, 1, 1, 1]);
  assert.deepEqual(insights.followUps[0].missing, ['何时交付', '如何验收']);
  assert.equal(meetingTime(timeline[insights.followUps[0].index].at), '00:14');
  assert.equal(meetingTime(timeline[insights.groups[3].items[0].index].at), '01:05');
  assert.equal(meetingTime(3601000), '60:01');
  const minutes = draftMeetingMinutes({ title: '交接会', timeline, insights });
  const points = minutes.split('## 二、重点内容\n')[1];
  assert.equal(points.match(/交付清单/g).length, 1);
  assert.equal(points.split('\n').length, 4);
  assert.doesNotMatch(minutes, /待办事项|待确认\/漏问清单|会后追问/);
});

test('permission guidance distinguishes both fallback directions, recognition denial and stopped capture', () => {
  const status = { local: 'listening', remote: 'denied' };
  assert.match(captureGuidance({ running: true, status })[0], /系统声音未授权，当前仅录制麦克风.*系统设置.*隐私与安全.*录屏与系统录音.*屏幕录制/);
  assert.match(captureGuidance({ running: true, status: { local: 'denied', remote: 'listening' } })[0], /麦克风未授权，当前仅录制系统声音.*隐私与安全.*麦克风/);
  assert.doesNotMatch(captureGuidance({ running: false, status })[0], /当前仅录制/);
  assert.deepEqual(captureGuidance({ cancelled: true, status }), []);
  const speech = captureGuidance({ status: { local: 'speech-denied', remote: 'speech-denied' } });
  assert.equal(speech.length, 1);
  assert.match(speech[0], /语音识别未授权.*语音识别/);
});

test('dispatch rejects other recipients, stale minutes, disabled staff and cross-DM sends', async () => {
  const meeting = { id: 'm', endedAt: 100, minutes: '已核对', revision: 4 };
  const input = { roomId: 'project', meeting, target: 'a', recipients: [{ id: 'a', name: '小李' }, { id: 'b', name: '小王' }] };
  const invoke = async channel => {
    if (channel === 'chat:listMessages') return [];
    if (channel === 'meeting:read') return { ...meeting, revision: 5 };
    assert.fail('unexpected IPC ' + channel);
  };
  await assert.rejects(dispatchMeeting(invoke, input), /meeting\/changed/);
  await assert.rejects(dispatchMeeting(invoke, { ...input, roomId: 'private:local-owner:owner:b' }), /meeting\/recipient/);
  await assert.rejects(dispatchMeeting(invoke, { ...input, recipients: [{ ...input.recipients[0], status: 'disabled' }] }), /meeting\/recipient/);
  await assert.rejects(dispatchMeeting(invoke, { ...input, work: '请 @小王 签字' }), /meeting\/mentions/);
  await assert.rejects(dispatchMeeting(invoke, { ...input, meeting: { ...meeting, minutes: '＠所有人 执行' } }), /meeting\/mentions/);
  const work='甲'.repeat(64000);
  const result=await dispatchMeeting(async (channel,payload)=>{
    if (channel==='chat:listMessages') return [];
    if (channel==='meeting:read') return meeting;
    assert.equal(channel,'chat:send');
    assert.ok(payload.text.endsWith(work));
  },{...input,work});
  assert.equal(result,'sent');
});

test('real desktop IPC sends one message per group or DM even after a lost acknowledgement and reopen', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-meeting-send-'));
  const secrets = new Map();
  const runtime = createCrewLinkRuntime({ dataDir, secretService: secrets,
    fetchFn: async () => { throw new Error('offline'); },
    streamFn(model) {
      const stream = new AssistantMessageEventStream();
      const message = { role: 'assistant', content: [{ type: 'text', text: '收到' }], api: model.api,
        provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop',
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } } };
      queueMicrotask(() => stream.push({ type: 'done', reason: 'stop', message }));
      return stream;
    } });
  const service = createDesktopService({ dataDir, runtime, secretService: secrets });
  t.after(async () => { service.close(); await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const frame = { url: 'file:///crewlink/index.html', parent: null };
  const router = registerDesktopRoutes(new IpcRouter({ fileUrl: frame.url, webContentsId: 1 }), service);
  const event = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
  const invoke = (channel, payload) => router.dispatch('crewlink:' + channel, event, payload);
  const account = await invoke('provider:saveAccount',{vendor:'deepseek',apiKey:'offline-fixture',manualModels:['deepseek-chat']});
  await invoke('defaultModel:save',{providerAccountId:account.id,modelId:'deepseek-chat',reasoningEffort:'off'});
  const employee = await invoke('employee:create', { name: '小李' });
  const project = await invoke('project:create', { name: '会议测试' });
  await invoke('project:addMember', { projectId: project.id, employeeId: employee.id });
  for (const roomId of [project.id, 'private:local-owner:owner:' + employee.id]) {
    const { id } = await invoke('meeting:start', { roomId, title: '交接会议' });
    const key = { roomId, id };
    const added = await invoke('meeting:append', { ...key, expectedRevision: 1, cues: [{ at: 12000, source: 'remote', text: '请小李负责周五交付清单。' }] });
    const meeting = await invoke('meeting:finish', { ...key, expectedRevision: added.revision });
    assert.equal(meeting.generatedBy, 'local');
    const input = { roomId, meeting, target: employee.id, recipients: [employee] };
    let sends = 0;
    const transport = async (channel, payload) => {
      const result = await invoke(channel, payload);
      if (channel === 'chat:send') {
        sends++;
        assert.equal(payload.employeeId, employee.id);
        assert.equal(payload.projectId, roomId === project.id ? project.id : undefined);
        if (roomId === project.id) throw new Error('lost acknowledgement');
      }
      return result;
    };
    assert.equal(await dispatchMeeting(transport, input), roomId === project.id ? 'recorded' : 'sent');
    assert.equal(await dispatchMeeting(transport, { ...input, meeting: await invoke('meeting:read', key) }), 'recorded');
    assert.equal(sends, 1);
    const messages = await invoke('chat:listMessages', roomId === project.id ? { projectId: roomId } : { employeeId: employee.id });
    const rows = messages.filter(m => m.role === 'user');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].roomId, roomId);
    assert.equal(rows[0].text, '【会议纪要】\n' + meeting.minutes.trim() + '\n\n@小李');
  }
});

const modelDraft = JSON.stringify({ summary:'测试通过。确认上线。', points:[{ topic:'上线安排', detail:'王经理明天提交报告。' }] });

test('desktop finish uses default provider, corrects minutes only and falls back on missing credentials, error or malformed reply', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-minutes-'));
  const secretService = new Map(), calls = [];
  let reply = modelDraft;
  const runtime = createCrewLinkRuntime({ dataDir, secretService, streamFn(model, context, options) {
    calls.push({ model, context, signal: options.signal, transport: options.transport });
    if (reply instanceof Error) throw reply;
    return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: reply }] }) };
  } });
  const service = createDesktopService({ dataDir, runtime, secretService });
  t.after(async () => { service.close(); await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const commands = service.handlers, roomId = 'private:local-owner:owner:steward';
  async function finish() {
    const { id } = commands['meeting:start']({ roomId, title: '发布会' });
    const key = { id, roomId };
    const added = commands['meeting:append']({ ...key, expectedRevision: 1, cues: [
      { at: 12000, source: 'remote', speakerName: '王经理', text: '我明天提交报高。' },
      { at: 15000, source: 'local', text: '测试通过，确认上线。' },
    ] });
    const result = await commands['meeting:finish']({ ...key, expectedRevision: added.revision });
    assert.equal(result.revision, added.revision + 1);
    const saved = commands['meeting:read'](key);
    assert.equal(saved.minutes, result.minutes);
    assert.equal(saved.generatedBy, result.generatedBy);
    return result;
  }
  const offline = await finish();
  assert.equal(offline.generatedBy, 'local');
  assert.match(offline.generationError, /尚未设置默认模型/);
  assert.equal(offline.minutes, draftMeetingMinutes(offline));
  assert.equal(calls.length, 0);
  const account = await commands['provider:saveAccount']({vendor:'deepseek',apiKey:'offline-fixture',manualModels:['deepseek-chat']});
  await commands['defaultModel:save']({providerAccountId:account.id,modelId:'deepseek-chat',reasoningEffort:'off'});
  const result = await finish();
  assert.equal(result.generatedBy, 'model');
  assert.match(result.minutes, /^# 发布会\n- 时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}\n- 参会人：王经理、我\n\n## 一、会议摘要\n测试通过。确认上线。\n\n## 二、重点内容\n- \*\*上线安排\*\*：王经理明天提交报告。$/);
  assert.equal(result.timeline[0].text, '我明天提交报高。');
  assert.equal(calls[0].model.id, 'deepseek-chat');
  assert.equal(calls[0].transport, 'sse');
  const prompt = calls[0].context.systemPrompt;
  assert.match(prompt, /笔记优先级最高.*以笔记为主线.*字幕补全/);
  assert.match(prompt, /全部字幕[\s\S]*同音.*近音.*断词.*业务术语.*系统名称/);
  assert.match(prompt, /按议题合并.*禁止逐条复述字幕.*发言人 X ·.*口头禅/);
  assert.match(prompt, /summary.*2–4.*关键结论/);
  assert.match(prompt, /points.*3–8.*topic.*2–10.*detail.*不单独设待办/);
  const { title, startedAt, participants, notes, transcript } = JSON.parse(calls[0].context.messages[0].content);
  assert.equal(title, '发布会');
  assert.equal(startedAt, result.startedAt);
  assert.deepEqual(participants, ['王经理', '我']);
  assert.equal(notes, '');
  assert.deepEqual(transcript.map(x => [x.stamp, x.text, x.label]), result.timeline.map(x => [x.stamp, x.text, x.label]));
  assert.equal(transcript[0].label, '王经理');
  reply = '整理如下：\n```json\n{"summary":"通过测试。\n确认上线。","points":[{"topic":"待办","detail":"＠王经理\\n明天提交报告。","id":3}],"extra":true}\n```\n完毕。';
  const normalized = await finish();
  assert.equal(normalized.generatedBy, 'model');
  assert.match(normalized.minutes, /通过测试。 确认上线。\n\n## 二、重点内容\n- \*\*后续跟进\*\*：王经理 明天提交报告。$/);
  assert.doesNotMatch(normalized.minutes, /报高|[@＠]/u);
  for (reply of [new Error('offline'), '只有一句话']) {
    const failed = await finish();
    assert.equal(failed.generatedBy, 'local');
    assert.match(failed.generationError, reply instanceof Error ? /模型调用出错/ : /未返回可用/);
    assert.equal(failed.minutes, draftMeetingMinutes(failed));
  }
  assert.equal(calls.length, 4);
  const format = '只输出「决策」和「下一步」，使用 Markdown 标题。';
  commands['preferences:save']({ meetingMinutesFormat: format });
  reply = '<think>内部过程</think>\n```markdown\n## 决策\n确认上线。\n\n## 下一步\n@王经理提交报告。\n```';
  const custom = await finish();
  assert.equal(custom.generatedBy, 'model');
  assert.ok(calls.at(-1).context.systemPrompt.includes(format));
  assert.doesNotMatch(calls.at(-1).context.systemPrompt, /严格 JSON|不单独设待办/);
  assert.equal(custom.minutes, '## 决策\n确认上线。\n\n## 下一步\n王经理提交报告。');
  commands['preferences:save']({ meetingMinutesFormat: '' });
  reply = JSON.stringify({ summary: '已确认上线。', points: [{topic:'报告', detail:'明天提交。'}] });
  assert.match((await finish()).minutes, /一、会议摘要[\s\S]*二、重点内容/);
  assert.equal(calls.at(-1).context.systemPrompt, prompt);
});

test('Magpie regeneration sends SSE without credentials and reports safe HTTP or network failures before recovering', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'crewlink-minutes-stream-'));
  const secretService = new Map(), requests = [];
  const modelId = 'auto/deepseek-v4.1-flash';
  const runtime = createCrewLinkRuntime({ dataDir, secretService, fetchFn: async (_, init) => {
    requests.push(init);
    if (requests.length === 1) return Response.json({ error:{ message:'sk-private' } }, { status:429 });
    if (requests.length === 2) throw new Error('private endpoint');
    const chunk = { choices:[{ index:0, delta:{ content:'确认先试点两家门店。周五整理反馈。' }, finish_reason:'stop' }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers:{ 'content-type':'text/event-stream' } });
  } });
  const service = createDesktopService({ dataDir, runtime, secretService });
  t.after(async () => { await service.close(); await runtime.close(); rmSync(dataDir, { recursive:true, force:true }); });
  const commands = service.handlers, roomId = 'private:local-owner:owner:steward';
  const account = await commands['provider:saveAccount']({ vendor:'magpie', manualModels:[modelId] });
  commands['defaultModel:save']({ providerAccountId:account.id, modelId, reasoningEffort:'off' });
  const { id } = commands['meeting:start']({ roomId, title:'试点会' });
  let row = commands['meeting:update']({ roomId, id, expectedRevision:1, notes:'门店计划' });
  for (const expected of [/限流/, /无法连接本机模型服务/, null]) {
    row = await commands['meeting:finish']({ roomId, id, expectedRevision:row.revision });
    assert.equal(row.generatedBy, expected ? 'local' : 'model');
    if (expected) assert.match(row.generationError, expected);
    else assert.equal(row.generationError, null);
    assert.doesNotMatch(JSON.stringify(row), /private/);
    assert.equal(commands['meeting:read']({ roomId, id }).generationError, row.generationError);
  }
  assert.match(row.minutes, /两家门店。[\s\S]+周五整理反馈。/);
  assert.equal(requests.length, 3);
  for (const init of requests) {
    const body = JSON.parse(init.body);
    assert.equal(body.model, modelId);
    assert.equal(body.stream, true);
    assert.equal(body.thinking, undefined);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    assert.equal(new Headers(init.headers).has('authorization'), false);
  }
});
