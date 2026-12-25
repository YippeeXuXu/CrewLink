import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { bundle, findAll, deferred, plain, writer, designer, roomA, roomB, project, harness } from './helpers/chat-pane.mjs';

test('file picker stages documents without sending and attachment-only send uses ids then clears the composer', async t => {
  const attachment = { id: 'document', name: '方案.docx', kind: 'file', size: 1024 };
  const h = harness(t, async method => method === 'chat:listMessages' ? [] : method === 'chat:pickAttachments' ? { cancelled: false, attachments: [attachment] } : { runId: 'sent' });
  await h.settle();
  await h.button('添加附件').props.onClick();
  assert.equal(h.calls.filter(call => call.method === 'chat:send').length, 0);
  assert.equal(h.attachments()[0].props.attachment.id, 'document');
  assert.equal(h.one('textarea').props.value, '');
  assert.equal(h.button('发送').props.disabled, false);
  await h.button('发送').props.onClick();
  assert.deepEqual(h.calls.find(call => call.method === 'chat:send').payload, { employeeId: 'writer', text: '', triggerMessageId: 'trigger-id', attachments: [{ id: 'document' }], waitForAll: true });
  assert.equal(h.attachments().length, 0); assert.equal(h.one('textarea').props.value, '');
  assert.equal(h.button('发送').props.disabled, true);
});

test('drop stages through the preload path and a completion after changing rooms belongs to its original draft', async t => {
  const staged = deferred();
  const h = harness(t, async method => method === 'chat:listMessages' ? [] : method === 'chat:stageAttachment' ? staged.promise : {});
  await h.settle();
  h.one('textarea').props.onChange({ target: { value: '原会话的说明' } });
  h.one('section', node => node.props['aria-label'] === '沟通区').props.onDrop({ preventDefault() {}, dataTransfer: { files: [{ name: '照片.png', size: 100 }] } });
  assert.deepEqual(h.calls.find(call => call.method === 'chat:stageAttachment').payload, { employeeId: 'writer', path: '/fixture/照片.png' });
  assert.equal(h.calls.some(call => call.method === 'chat:send'), false);
  h.props.selection = { employeeId: 'designer' }; h.props.employee = designer; await h.settle();
  h.one('textarea').props.onChange({ target: { value: '新会话草稿' } });
  staged.resolve({ id: 'photo', name: '照片.png', kind: 'image' }); await h.settle();
  assert.equal(h.attachments().length, 0); assert.equal(h.one('textarea').props.value, '新会话草稿');
  h.props.selection = { employeeId: 'writer' }; h.props.employee = writer; await h.settle();
  assert.equal(h.attachments()[0].props.attachment.id, 'photo'); assert.equal(h.attachments()[0].props.roomId, roomA);
  assert.equal(h.one('textarea').props.value, '原会话的说明');
});

test('private reply leaves text untouched and sends only the quoted message id without mentions', async t => {
  const message = { messageId: 'original', roomId: roomA, authorPrincipalId: 'local:writer', role: 'assistant', text: '# **标题**\n> __重点__ ~~旧内容~~ `代码`' };
  const h = harness(t, async method => method === 'chat:listMessages' ? [message] : {});
  await h.settle(); h.one('textarea').props.onChange({ target: { value: '我的补充' } });
  h.one('message').props.onQuote(message);
  assert.equal(h.one('textarea').props.value, '我的补充');
  const excerpt = h.one('span', node => node.props.title);
  assert.equal(excerpt.props.title, '标题 重点 旧内容 代码');
  assert.equal(excerpt.props.children.at(-1), '标题 重点 旧内容 代码');
  assert.ok(h.button('取消引用')); assert.equal(h.one('select'), undefined);
  await h.button('发送').props.onClick();
  const payload = h.calls.find(call => call.method === 'chat:send').payload;
  assert.equal(payload.text, '我的补充'); assert.deepEqual(payload.replyTo, { messageId: 'original' });
  assert.equal(payload.text.includes('@'), false); assert.equal(h.button('取消引用'), undefined);
});

test('group mention picker filters, dismisses until text changes, then selects the exact employee', async t => {
  const h = harness(t); await h.settle();
  h.props.selection = { projectId: 'project' }; h.props.employee = undefined;
  h.props.project = { id: 'project', name: '项目', status: 'active', members: [{ principalId: 'local:writer', role: 'coordinator' }, { principalId: 'local:designer', role: 'executor' }] };
  await h.settle();
  h.one('textarea').props.onChange({ target: { value: '请 @all' } });
  assert.deepEqual(plain(h.one('mention-menu').props.items).map(item => item.label), ['所有人']);
  h.one('textarea').props.onChange({ target: { value: '请 @设计' } });
  assert.deepEqual(plain(h.one('mention-menu').props.items).map(item => item.id), ['designer']);
  h.one('mention-menu').props.onClose();
  assert.equal(h.one('mention-menu'), undefined);
  h.one('textarea').props.onChange({ target: { value: '请 @设计员' } });
  assert.ok(h.one('mention-menu'));
  h.one('mention-menu').props.onChoose({ id: 'designer', label: '设计员工' });
  assert.equal(h.one('textarea').props.value, '请 @设计员工 ');
  assert.equal(h.one('mention-menu'), undefined);
  assert.equal(h.one('select').props.value, 'designer');
  assert.equal(h.calls.filter(call => call.method === 'chat:send').length, 0);
});

test('Phase 1 · 普通发图与 @所有人 不排队、不绑定看图服务，删除一个点名也不会留下隐形收件人',async t=>{
  const image = {id:'photo',name:'图.png',kind:'image',mime:'image/png'};
  const h = harness(t, async method => method === 'chat:listMessages' ? [] :
    method === 'chat:pickAttachments' ? {attachments:[image]} : {});
  h.props.data.providerAccounts=[];
  h.switchRoom({projectId:project.id},undefined,project);
  h.emit({type:'activity',roomId:project.id,runId:'busy',employeeId:writer.id,phase:'thinking'});
  const type = value => h.one('textarea').props.onChange({target:{value}});
  await h.settle();
  h.one('select').props.onChange(writer.id);
  assert.match(h.one('textarea').props.value,/@写作员工/);
  type('');
  await h.button('添加附件').props.onClick();
  await h.button('发送').props.onClick();
  type('@所有人 会议改期');
  await h.button('发送').props.onClick();
  const sent = h.calls.filter(c=>c.method==='chat:send').map(c=>c.payload);
  assert.deepEqual(sent.map(s=>s.text),['','@所有人 会议改期']);
  assert.deepEqual(sent[0].attachments,[{id:image.id}]);
  for (const payload of sent) for (const key of ['employeeId','employeeIds','waitForAll','vision']) assert.ok(!(key in payload));
  assert.equal(h.calls.some(c=>c.method==='outbox:save'),false);
});

test('joined read-only projects disable the composer and point to the current grant', async t => {
  const h = harness(t);
  const joined = { ...project, joinedLinkId:'joined' };
  h.props.data.joinedLinks = [{ id:'joined', roomId:project.id, accessLevel:'read_only', connectionStatus:'connected' }];
  h.switchRoom({ projectId:project.id },undefined,joined);
  assert.equal(h.one('textarea').props.disabled,true);
  assert.match(h.one('textarea').props.placeholder,/仅可查看/);
  h.props.data.joinedLinks[0].accessLevel = 'participate';
  h.one('textarea').props.onChange({target:{value:'@设计 这是发言'}});
  await h.button('发送').props.onClick();
  const post = h.calls.find(call=>call.method==='chat:send').payload;
  assert.equal(post.employeeId,undefined);
  assert.equal(post.employeeIds,undefined);
  h.props.data.joinedLinks[0].accessLevel = 'coordinate';
  assert.equal(h.one('textarea').props.disabled,false);
});

test('U-210 · joined chat distinguishes public mentions, local help, remote assignment and revocation', async t => {
  const event = {roomId:project.id, messageId:'join', role:'system', systemEvent:'member_joined', text:'我 加入了群聊'};
  const h = harness(t, async method => method === 'chat:listMessages' ? [event] : {});
  const link = {id:'joined', roomId:project.id, accessLevel:'coordinate', connectionStatus:'connected', broughtEmployeeIdsJson:['writer']};
  const joined = {...project,joinedLinkId:link.id,members:[
    project.members[0], project.members[1], {principalId:'human:host',name:'群主',role:'owner'},
    ...Array.from({length:6},(_,i)=>({principalId:'peer:host:'+i,name:'讲师'+i,assignable:true})),
  ]};
  h.props.data.joinedLinks = [link];
  h.switchRoom({projectId:project.id},undefined,joined);
  await h.settle();
  assert.equal(h.one('message'),undefined);
  assert.equal(h.one('div',n=>n.props.className==='message-time-divider').props.children,event.text);
  assert.equal(h.one('button',n=>n.props.className==='prompt-chip'),undefined);
  assert.equal(h.one('select').props.value,'');
  assert.equal(h.button('添加附件').props.disabled,false);
  const type = value => h.one('textarea').props.onChange({target:{value}});
  const post = async text => {
    type(text);
    await h.button('发送').props.onClick();
    return h.calls.filter(c=>c.method==='chat:send').at(-1).payload;
  };
  type('@');
  const menu = h.one('mention-menu').props.items;
  assert.equal(menu.length,10);
  assert.equal(menu.find(m=>m.label==='讲师5').description,'对方员工·可安排');
  assert.equal(menu.some(m=>m.label==='设计员工'),false);
  const accounts = h.props.data.providerAccounts;
  h.props.data.providerAccounts = [];
  const remote = await post('@讲师5 讲解');
  assert.deepEqual(remote.remoteEmployeeIds,['peer:host:5']);
  assert.equal(remote.employeeId,undefined);
  const human = await post('@群主 谢谢');
  assert.equal(human.remoteEmployeeIds,undefined);
  assert.equal(human.employeeId,undefined);
  h.props.data.joinedLinks = [{...link,accessLevel:'participate'}];
  assert.deepEqual((await post('@讲师5 讲解')).remoteEmployeeIds,['peer:host:5']);
  h.props.data.providerAccounts = accounts;
  assert.equal((await post('@写作员工 记录')).employeeId,'writer');
  h.props.data.joinedLinks = [{...link,connectionStatus:'offline'}];
  h.emit({type:'partner_changed',roomId:project.id});
  await h.settle();
  assert.ok(h.refreshCount() > 0);
  assert.equal(h.one('textarea').props.disabled,true);
});

test('the work popover opens the matching pending card, even when a different card is selected', async t => {
  const h = harness(t);
  h.switchRoom({projectId:project.id},undefined,project);
  for (const employeeId of ['writer','designer']) {
    h.emit({ type:'activity',roomId:project.id,runId:employeeId,employeeId,phase:'awaiting_confirmation' });
    h.emit({ type:'approval_required',roomId:project.id,runId:employeeId,approval:{id:employeeId,employeeId,status:'pending'} });
  }
  const activity = h.one('activity').props;
  assert.equal(activity.runs.length,2);
  activity.onHandle(activity.cards[1]);
  assert.equal(h.dock().expanded,true);
  assert.equal(h.dock().card.employeeId,'designer');
});

test('late history responses cannot replace the newly selected room', async t => {
  const first = deferred(), second = deferred();
  const h = harness(t, (method, payload) => method === 'chat:listMessages' ? payload.employeeId === 'writer' ? first.promise : second.promise : Promise.resolve({}));
  h.props.selection = { employeeId: 'designer' }; h.props.employee = designer; h.render();
  second.resolve([{ messageId: 'new-room', roomId: roomB, text: '当前会话' }]); await h.settle();
  first.resolve([{ messageId: 'old-room', roomId: roomA, text: '旧会话' }]); await h.settle();
  assert.equal(h.one('message').props.message.messageId, 'new-room');
});

test('choice events are scoped to their room, answered through the dock and cleared when the run ends', async t => {
  let history = [];
  const h = harness(t, async method => method === 'chat:listMessages' ? history : {}); await h.settle();
  const choice = { id: 'question', roomId: roomA, runId: 'run', employeeId: 'writer', employeeName: '写作员工', status: 'pending', expiresAt: Date.now() + 60000, options: [{ id: 'a', label: '方案 A' }, { id: 'b', label: '方案 B' }] };
  h.emit({ type: 'interaction', roomId: roomB, interaction: { ...choice, id: 'other-question', roomId: roomB } });
  assert.equal(h.dock().cards.length, 0);
  h.emit({ type: 'interaction', roomId: roomA, interaction: choice });
  assert.equal(h.dock().card.id, 'question');
  h.dock().expand();
  await h.dock().respond({ selectedIds: ['a'] });
  assert.deepEqual(h.calls.find(call => call.method === 'interaction:respond').payload, { interactionId: 'question', selectedIds: ['a'] });
  assert.equal(h.dock().cards.length, 0);
  h.props.data = { ...h.props.data, pendingInteractions: [choice] }; h.render();
  assert.equal(h.dock().cards.length, 0, 'stale bootstrap cannot revive an answered choice');
  h.emit({ type: 'activity', runId: 'run', roomId: roomA, phase: 'thinking', employeeId: 'writer' });
  h.emit({ type: 'thinking_delta', runId: 'run', roomId: roomA, delta: '隐藏的思考' });
  assert.equal(h.one('message'), undefined); assert.equal(h.one('activity').props.runs.length, 1);
  h.emit({ type: 'text_delta', runId: 'run', roomId: roomA, delta: '最终答复' });
  assert.equal(h.one('message'), undefined);
  assert.equal(h.one('activity').props.runs[0].text, '最终答复');
  assert.equal(typeof h.one('activity').props.onStop, 'function');
  h.emit({ type: 'interaction', roomId: roomA, interaction: choice });
  history = [{ messageId: 'final', runId: 'run', roomId: roomA, text: '最终答复', authorPrincipalId: 'local:writer' }];
  history[0].role = 'assistant';
  h.emit({ type: 'message', roomId: roomA }); await h.settle();
  assert.equal(h.one('message'), undefined, 'history arriving before completion must not show a second reply');
  h.emit({ type: 'run_status', runId: 'run', roomId: roomA, status: 'committed' }); await h.settle();
  assert.equal(h.dock().cards.length, 0); assert.equal(h.one('activity').props.runs.length, 0);
  assert.equal(findAll(h.render(), node => node.type === 'message').length, 1); assert.equal(h.one('message').props.message.messageId, 'final');
  h.props.data = { ...h.props.data, activeRuns: [{ runId: 'run', roomId: roomA, status: 'running', text: '旧快照' }] }; h.render();
  assert.equal(h.one('activity').props.runs.length, 0); assert.equal(h.refreshCount(), 1);
});


test('quoting a project employee preserves the draft and sends no assignment', async t => {
  const message = { messageId: 'group-reply', roomId: 'project', authorPrincipalId: 'local:designer', role: 'assistant', text: '设计方案' };
  const h = harness(t, async method => method === 'chat:listMessages' ? [message] : {});
  h.props.selection = { projectId: 'project' }; h.props.project = { id: 'project', name: '项目', status: 'active', members: [{ principalId: 'local:writer', role: 'coordinator' }, { principalId: 'local:designer', role: 'member' }] }; h.props.employee = undefined; h.render();
  await h.settle(); h.one('textarea').props.onChange({ target: { value: '请继续完善' } });
  assert.equal(h.one('select').props.value, '');
  h.one('message').props.onQuote(message);
  assert.equal(h.one('select').props.value, ''); assert.equal(h.one('textarea').props.value, '请继续完善');
  await h.button('发送').props.onClick();
  const payload = h.calls.find(call => call.method === 'chat:send').payload;
  assert.equal(payload.employeeId, undefined); assert.equal(payload.projectId, 'project'); assert.deepEqual(payload.replyTo, { messageId: 'group-reply' });
});

test('approval leaves the conversation readable and submits quietly', async t => {
  const h = harness(t); await h.settle();
  h.props.data.pendingApprovals = [{ id: 'permission', status: 'pending', roomId: roomA, employeeId: 'writer', title: '读取项目文件', targetLabel: '预算.xlsx' }]; h.props.data = { ...h.props.data }; h.render();
  assert.equal(h.dock().expanded, false);
  assert.equal(h.one('div', node => node.props.className === 'messages').props.inert, undefined);
  h.dock().expand();
  assert.equal(h.one('div', node => node.props.className === 'messages').props.inert, undefined);
  h.dock().collapse();
  assert.equal(h.one('div', node => node.props.className === 'messages is-obscured'), undefined);
  h.dock().expand();
  await h.dock().decide('approve_once');
  assert.equal(h.feedback(), undefined);
  assert.equal(h.notices.length, 0); assert.equal(h.dock().cards.length, 0);
  assert.equal(h.one('div', node => node.props.className === 'messages is-obscured'), undefined);
});

test('approval auto-resume survives room switch, clears on terminal run_status, and handles already-decided errors', async t => {
  let roomMessages = {
    project: [{ messageId: 'u1', roomId: 'project', role: 'user', text: '请读取文档' }],
    [roomB]: [],
  };
  let failAlreadyDecided = false;
  const h = harness(t, async (method, payload) => {
    if (method === 'chat:listMessages') return payload.projectId ? roomMessages.project : roomMessages[roomB];
    if (method === 'approval:decide' && failAlreadyDecided) throw new Error('approval/already-decided');
    return {};
  });
  h.props.selection = { projectId: 'project' }; h.props.employee = undefined;
  h.props.project = { id: 'project', name: '项目', status: 'active', members: [{ principalId: 'local:writer', role: 'coordinator' }] };
  h.render(); await h.settle();
  h.emit({ type: 'activity', runId: 'run-a', roomId: 'project', phase: 'awaiting_confirmation', employeeId: 'writer' });
  h.emit({ type: 'approval_required', runId: 'run-a', roomId: 'project', approval: { id: 'app-1', status: 'pending', projectId: 'project', employeeId: 'writer' } });
  assert.equal(h.dock().cards.length, 1);
  h.dock().expand();
  await h.dock().decide('approve_once');
  assert.equal(h.dock().cards.length, 0);
  // Switch away to roomB while the run is resuming, then complete in project room.
  h.props.selection = { employeeId: 'designer' }; h.props.employee = designer; h.props.project = undefined;
  h.render(); await h.settle();
  roomMessages.project = [
    ...roomMessages.project,
    { messageId: 'a1', runId: 'run-a', roomId: 'project', role: 'assistant', authorPrincipalId: 'local:writer', text: '已完成读取' },
  ];
  h.emit({ type: 'run_status', runId: 'run-a', roomId: 'project', status: 'committed' });
  await h.settle();
  // Stale bootstrap snapshot cannot revive the finished run or decided approval.
  h.props.data = { ...h.props.data, activeRuns: [{ runId: 'run-a', roomId: 'project', status: 'running', text: '旧快照' }], pendingApprovals: [{ id: 'app-1', runId: 'run-a', roomId: 'project', status: 'pending', projectId: 'project' }] };
  h.props.selection = { projectId: 'project' }; h.props.employee = undefined;
  h.props.project = { id: 'project', name: '项目', status: 'active', members: [{ principalId: 'local:writer', role: 'coordinator' }] };
  h.render(); await h.settle();
  assert.equal(h.dock().cards.length, 0);
  assert.equal(h.one('activity').props.runs.length, 0);
  const renderedMessages = findAll(h.render(), node => node.type === 'message');
  assert.equal(renderedMessages.length, 2);
  assert.equal(renderedMessages[1].props.message.text, '已完成读取');
  h.advance(4000);

  // An approval card whose run ends before user action is cleared on terminal run_status.
  h.emit({ type: 'approval_required', runId: 'run-b', roomId: 'project', approval: { id: 'app-2', status: 'pending', projectId: 'project', employeeId: 'writer' } });
  assert.equal(h.dock().cards.length, 1);
  h.emit({ type: 'run_status', runId: 'run-b', roomId: 'project', status: 'cancelled' });
  await h.settle();
  assert.equal(h.dock().cards.length, 0);
  assert.equal(h.feedback()[0], '已停止本次回复');
  h.advance(2200);
  assert.equal(h.one('div', node => node.props.className === 'composer-toast'), undefined, 'the run status does not show a second stop message');

  // Already-decided errors still dismiss the stale card cleanly.
  h.emit({ type: 'approval_required', runId: 'run-c', roomId: 'project', approval: { id: 'app-3', status: 'pending', projectId: 'project', employeeId: 'writer' } });
  failAlreadyDecided = true;
  h.dock().expand();
  await h.dock().decide('approve_once');
  assert.equal(h.dock().cards.length, 0);
  assert.equal(h.feedback()[0], '这项确认已结束');
});

test('switching rooms and paging preserves each pending answer and a late arrival leaves the active question in place', async t => {
  const h = harness(t);
  const question = (id, roomId, employeeId) => ({ id, roomId, employeeId, status: 'pending', expiresAt: h.now() + 5000 });
  const emit = interaction => h.emit({ type: 'interaction', roomId: interaction.roomId, interaction });
  emit(question('shared-id', roomA, 'writer'));
  h.dock().expand();
  h.dock().setAnswer(() => ({ selected: ['first'], custom: '房间 A 的回答' }));
  emit(question('later', roomA, 'writer'));
  assert.equal(h.dock().card.id, 'shared-id');
  assert.equal(h.dock().expanded, true);
  h.dock().selectCard(h.dock().cards[1]);
  h.dock().setAnswer(() => ({ selected: ['second'], custom: '第二题' }));
  h.dock().collapse();
  h.dock().expand();
  assert.equal(h.dock().answer.custom, '第二题');

  emit(question('shared-id', roomB, 'designer'));
  h.switchRoom({ employeeId: 'designer' }, designer);
  assert.equal(h.dock().expanded, false);
  assert.equal(h.dock().answer.custom, '');
  h.dock().expand();
  h.dock().setAnswer(() => ({ selected: [], custom: '房间 B 的回答' }));
  h.switchRoom({ employeeId: 'writer' }, writer);
  assert.equal(h.dock().expanded, false);
  assert.equal(h.dock().card.id, 'later');
  assert.equal(h.dock().answer.custom, '第二题');
  h.dock().expand();
  h.dock().selectCard(h.dock().cards[0]);
  assert.deepEqual(plain(h.dock().answer), { selected: ['first'], custom: '房间 A 的回答' });
  h.emit({ type: 'interaction', roomId: roomA, interaction: { ...question('shared-id', roomA, 'writer'), status: 'cancelled' } });
  assert.equal(h.dock().expanded, false);
  assert.equal(h.dock().card.id, 'later');
  assert.ok(h.feedback());
  h.dock().expand();
  assert.equal(h.feedback(), undefined);
  h.switchRoom({ employeeId: 'designer' }, designer);
  assert.equal(h.dock().answer.custom, '房间 B 的回答');
});

test('an in-flight approval blocks duplicate clicks and resolves only its own card after switching rooms', async t => {
  const decision = deferred();
  const h = harness(t, method => method === 'approval:decide' ? decision.promise : []);
  const emit = (id, runId) => h.emit({ type: 'approval_required', runId, roomId: 'project', approval: { id, status: 'pending', projectId: 'project', employeeId: 'writer' } });
  h.switchRoom({ projectId: 'project' }, undefined, project);
  emit('first', 'run-one'); emit('second', 'run-two');
  h.dock().expand();
  const approve = h.dock().decide;
  const pending = approve('approve_once');
  await approve('approve_once');
  assert.equal(h.calls.filter(call => call.method === 'approval:decide').length, 1);
  assert.equal(h.dock().busy, true);
  h.switchRoom({ employeeId: 'designer' }, designer);
  h.props.data = { ...h.props.data, pendingApprovals: [{ id: 'second', runId: 'run-two', status: 'pending', projectId: 'project', employeeId: 'writer' }] };
  h.render();
  decision.resolve({ approvalId: 'first', decision: 'approve_once' });
  await pending;
  assert.equal(h.feedback(), undefined);
  h.switchRoom({ projectId: 'project' }, undefined, project);
  assert.deepEqual(plain(h.dock().cards.map(card => card.id)), ['second']);
  assert.equal(h.dock().expanded, false);
  assert.equal(h.feedback(), undefined);
});

test('bootstrap restores only authorized pending cards, preserves a newer event and cannot restore an expired card', async t => {
  const h = harness(t);
  const expired = { id: 'expired', employeeId: 'writer', roomId: roomA, runId: 'expired-run', status: 'pending', expiresAt: h.now() + 800 };
  const next = { ...expired, id: 'live', runId: 'live-run', expiresAt: h.now() + 5000 };
  h.emit({ type: 'interaction', roomId: roomA, interaction: expired });
  h.props.snapshotRevision = 0;
  h.props.data = { ...h.props.data, pendingInteractions: [next, { ...next, id: 'not-for-owner', audience: ['human:external'] }, { ...next, id: 'no-membership', roomId: 'unavailable' }] };
  assert.deepEqual(plain(h.dock().cards.map(item => item.id)), ['expired', 'live']);
  h.dock().expand();
  h.advance(800);
  assert.equal(h.dock().expanded, false);
  assert.equal(h.dock().card.id, 'live');
  assert.equal(h.feedback()[0], '确认已超时');
  h.advance(2200);
  assert.equal(h.feedback(), undefined);
  h.props.data = { ...h.props.data, pendingInteractions: [expired, next] };
  assert.deepEqual(plain(h.dock().cards.map(item => item.id)), ['live']);
});

test('offscreen timeout and cancellation each wait for their room to show the identified result', t => {
  const h = harness(t);
  const choice = (id, question, duration) => ({ id, runId: `${id}-run`, question, roomId: roomA, employeeId: 'writer', status: 'pending', expiresAt: h.now() + duration });
  const emit = interaction => h.emit({ type: 'interaction', roomId: roomA, runId: interaction.runId, interaction });
  h.switchRoom({ employeeId: 'designer' }, designer);
  const review = choice('review', '审核哪一版预算？', 5000);
  emit(choice('summary', '汇报用哪种格式？', 400));
  emit(review);
  emit(choice('grouping', '按哪个维度汇总？', 60000));
  h.advance(500);
  emit({ ...review, status: 'cancelled' });
  h.emit({ type: 'run_status', roomId: roomA, runId: review.runId, status: 'cancelled' });
  h.advance(8000);
  assert.equal(h.feedback(), undefined);
  h.switchRoom({ employeeId: 'writer' }, writer);
  assert.equal(h.dock().card.id, 'grouping');
  assert.deepEqual(plain(h.feedback()), ['确认已超时', '汇报用哪种格式？']);
  h.dock().expand();
  assert.equal(h.feedback(), undefined);
  h.advance(8000);
  assert.equal(h.feedback(), undefined);
  assert.equal(h.one('div', node => node.props.className === 'composer-toast'), undefined);
  h.dock().collapse();
  assert.deepEqual(plain(h.feedback()), ['确认已超时', '汇报用哪种格式？']);
  h.advance(2200);
  assert.deepEqual(plain(h.feedback()), ['已停止本次回复', '审核哪一版预算？']);
  h.advance(2200);
  assert.equal(h.feedback(), undefined);
});

test('U-207 · 群内按实际收件人发送，委派来源和缺少身份的事件不占用空闲同事', async t => {
  const h = harness(t);
  h.switchRoom({ projectId:project.id }, null, project);
  await h.settle();
  const running = { runId:'child', roomId:project.id, employeeId:writer.id, phase:'thinking',
    chainRootId:'original', rootEmployeeIds:[designer.id], status:'running' };
  h.props.data = { ...h.props.data, activeRuns:[running] };
  const type = value => h.one('textarea').props.onChange({target:{value}});
  type('核对预算');
  assert.ok(h.button('发送'), '未点名时不受协调员忙碌影响');
  h.one('select').props.onChange(designer.id);
  assert.equal(h.button('本轮插话'), undefined);
  await h.button('发送').props.onClick();
  h.emit({type:'activity',roomId:project.id,runId:'unknown',phase:'thinking'});
  type('@写作员工 @设计员工 核对结果');
  await h.button('加入队列').props.onClick();
  await h.settle();
  type('＠设计员工 独立作图');
  await h.button('发送').props.onClick();
  await h.settle();
  const sent = () => h.calls.filter(call=>call.method==='chat:send').map(call=>call.payload);
  assert.deepEqual(sent().map(({text,employeeId})=>[text,employeeId]), [['核对预算 @设计员工 ',designer.id],['＠设计员工 独立作图',designer.id]]);
  assert.equal(findAll(h.render(),node=>node.props?.['aria-label']==='丢弃待发消息').length,1);
  const drawing = {roomId:project.id,runId:'drawing',employeeId:designer.id,chainRootId:'new'};
  h.emit({...drawing,type:'activity',phase:'thinking'});
  h.emit({...running,type:'run_status',status:'committed'});
  await h.settle();
  assert.equal(sent().length,2,'仍有一位收件人忙，整条多人消息继续待发');
  h.emit({...drawing,type:'run_status',status:'committed'});
  await h.settle();
  assert.deepEqual(sent()[2].employeeIds,[writer.id,designer.id]);
  assert.equal(sent()[2].text,'@写作员工 @设计员工 核对结果');
});

test('U-207 · 两条独立运行交错回复，插话和待发引导只发给指定员工，停止只暂停对应待发', async t => {
  const h = harness(t, async (method,input) => method==='chat:listMessages' ? [] : { messageId:input.triggerMessageId });
  h.switchRoom({projectId:project.id}, null, project);
  await h.settle();
  const event = (person, props) => h.emit({ roomId:project.id, employeeId:person.id, runId:'run-'+person.id,
    chainRootId:'chain-'+person.id, type:'activity', phase:'thinking', ...props });
  const type = value => h.one('textarea').props.onChange({target:{value}});
  event(writer);
  type('@设计员工 画图');
  await h.button('发送').props.onClick();
  event(designer);
  event(designer,{type:'text_delta',delta:'图稿'});
  event(writer,{type:'text_delta',delta:'文案'});
  event(designer,{type:'text_delta',delta:'完成'});
  assert.deepEqual(plain(h.one('activity').props.runs.map(run=>run.text)),['文案','图稿完成']);
  type('@设计员工 蓝色');
  await h.button('本轮插话').props.onClick();
  assert.equal(h.calls.find(call=>call.method==='chat:steer').payload.runId,'run-designer');
  type('@写作员工 含税');
  await h.button('加入队列').props.onClick();
  await h.settle();
  await h.button('立即引导').props.onClick();
  assert.equal(h.calls.find(call=>call.method==='outbox:steer').payload.runId,'run-writer');
  for (const person of [writer,designer]) {
    type('@'+person.name+' 下一份');
    await h.button('加入队列').props.onClick();
    await h.settle();
  }
  // The writer also delegated to the busy designer. Cancelling that queued handoff must
  // not freeze the designer's independent job or the next message for that job.
  const handoff = {runId:'handoff',chainRootId:'chain-writer'};
  event(designer,{...handoff,phase:'queued'});
  await h.one('activity').props.onChain('run-writer','stop');
  assert.deepEqual(h.calls.filter(call=>call.method==='chat:chain').map(call=>call.payload),[{runId:'run-writer',action:'stop'}]);
  event(designer,{...handoff,type:'run_status',status:'cancelled'});
  event(writer,{type:'run_status',status:'cancelled'});
  assert.deepEqual(plain(h.one('activity').props.runs.map(run=>run.employeeId)),[designer.id]);
  event(designer,{type:'run_status',status:'committed'});
  await h.settle(); await h.settle();
  const sent = () => h.calls.filter(call=>call.method==='chat:send').map(call=>call.payload.text);
  assert.deepEqual(sent(),['@设计员工 画图','@设计员工 下一份']);
  await h.button('继续发送').props.onClick();
  await h.settle();
  assert.deepEqual(sent(),['@设计员工 画图','@设计员工 下一份','@写作员工 下一份']);
});

test('a mixed group waits as one item until every recipient is free', async t => {
  const h = harness(t, async method => method === 'chat:listMessages' ? [] : method === 'chat:pickAttachments' ? { cancelled: false, attachments: [{ id: 'budget', name: '预算.xlsx', kind: 'file' }] } : {});
  h.switchRoom({ projectId: project.id }, null, project);
  h.emit({ type: 'activity', runId: 'busy-run', roomId: project.id, employeeId: writer.id, phase: 'thinking', startedAt: h.now() });
  await h.button('添加附件').props.onClick();
  h.one('textarea').props.onChange({ target: { value: '@写作员工 @设计员工 核对预算' } });
  const send = h.button('加入队列');
  await Promise.all([send.props.onClick(),send.props.onClick()]);
  assert.equal(h.one('textarea').props.value, '');
  assert.equal(h.calls.filter(call => call.method === 'chat:send').length, 0);
  h.switchRoom({ employeeId: designer.id }, designer);
  h.emit({ type: 'run_status', runId: 'busy-run', roomId: project.id, status: 'committed' });
  await h.settle();
  assert.deepEqual(h.calls.filter(call => call.method === 'chat:send').map(call => call.payload), [{
    projectId: project.id, employeeIds: [writer.id, designer.id], text: '@写作员工 @设计员工 核对预算',
    triggerMessageId: 'trigger-id', attachments: [{ id: 'budget' }], waitForAll: true,
  }]);
});

test('a send whose result was lost observes the recorded trigger before repeating anything', async t => {
  let history = [];
  const h = harness(t, async (method, payload) => {
    if (method === 'chat:listMessages') return history;
    if (method === 'chat:send') {
      history = [{ messageId: payload.triggerMessageId, roomId: roomA, text: payload.text, authorPrincipalId: 'local-owner:owner' }];
      throw new Error('ipc/transport-unavailable');
    }
    return {};
  });
  await h.settle();
  h.one('textarea').props.onChange({ target: { value: '请继续写本周总结' } });
  await h.button('发送').props.onClick();
  await h.settle();
  assert.equal(h.one('textarea').props.value, '');
  assert.equal(h.one('message').props.message.messageId, 'trigger-id');
  assert.equal(h.calls.filter(call => call.method === 'chat:send').length, 1);
});

test('an explicit queue retry keeps the same trigger after a recoverable failure', async t => {
  let submissions = 0;
  const h = harness(t, async method => {
    if (method === 'chat:listMessages') return [];
    if (method === 'chat:send' && ++submissions === 1) throw new Error('provider/key-required');
    return {};
  });
  await h.settle();
  h.emit({ type: 'activity', runId: 'first', roomId: roomA, employeeId: writer.id, phase: 'thinking' });
  h.one('textarea').props.onChange({ target: { value: '下一条' } });
  await h.button('加入队列').props.onClick();
  h.emit({ type: 'run_status', runId: 'first', roomId: roomA, status: 'committed' });
  await h.settle();
  assert.equal(submissions, 1);
  h.button('重试').props.onClick();
  h.render();
  await h.settle();
  assert.deepEqual(h.calls.filter(call => call.method === 'chat:send').map(call => call.payload.triggerMessageId), ['trigger-id', 'trigger-id']);
  assert.equal(h.one('details', node => node.props.className === 'chat-outbox'), undefined);
});

test('archived project messages remain recoverable in another conversation after a renderer reload', async t => {
  const h = harness(t);
  h.switchRoom({ projectId: project.id }, null, project);
  h.emit({ type: 'activity', runId: 'ongoing', roomId: project.id, employeeId: writer.id, phase: 'thinking' });
  h.one('textarea').props.onChange({ target: { value: '@写作员工 稍候执行这项工作' } });
  await h.button('加入队列').props.onClick();
  h.props.data = { ...h.props.data, projects: [{ ...project, status: 'archived' }] };
  h.emit({ type: 'run_status', runId: 'ongoing', roomId: project.id, status: 'committed' });
  await h.settle();
  assert.equal(h.calls.some(call => call.method === 'chat:send'), false);
  const reopened = h.reopen({ data: h.props.data, selection: { employeeId: writer.id }, employee: writer });
  await reopened.settle();
  assert.ok(reopened.one('details', node => node.props.className === 'chat-outbox'));
  assert.equal(reopened.calls.some(call => call.method === 'chat:send'), false);
  await reopened.button('复制正文').props.onClick();
  assert.deepEqual(reopened.calls.find(call => call.method === 'clipboard:writeText')?.payload, { text: '@写作员工 稍候执行这项工作' });
  await reopened.button('丢弃待发消息').props.onClick();
  assert.equal(reopened.one('details', node => node.props.className === 'chat-outbox'), undefined);
});

test('reading an older reply preserves scroll when a message arrives and supports returning after a jump', async t => {
  let history = [{ messageId: 'long', roomId: roomA, text: '长回复' }, { messageId: 'next', roomId: roomA, text: '稍早的消息' }];
  const h = harness(t, async method => method === 'chat:listMessages' ? history : {});
  await h.settle();
  let top = 255, height = 1200;
  const viewport = {
    clientHeight: 240, get scrollHeight() { return height; }, get scrollTop() { return top; },
    set scrollTop(value) { top = Math.min(height - this.clientHeight, Math.max(0, value)); },
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [{ dataset: { messageId: 'long' }, getBoundingClientRect: () => ({ top: 16 - top, bottom: 750 - top, height: 734 }), focus() {} }, { dataset: { messageId: 'next' }, getBoundingClientRect: () => ({ top: 760 - top, bottom: 960 - top, height: 200 }), focus() {} }],
  };
  const timeline = () => h.one('div', node => node.props.className === 'messages');
  timeline().props.ref.current = viewport;
  timeline().props.onScroll({ currentTarget: viewport });
  assert.ok(h.button('本条开头'));
  h.emit({ type: 'text_delta', roomId: roomA, runId: 'stream', delta: '实时内容' });
  assert.equal(top, 255);
  history = [...history, { messageId: 'new', roomId: roomA, runId: 'stream', text: '新消息' }];
  height = 1300;
  h.emit({ type: 'run_status', roomId: roomA, runId: 'stream', status: 'committed' });
  await h.settle();
  assert.equal(top, 255);
  assert.ok(h.one('div', node => node.props.className === 'new-message-divider'));
  h.button('本条开头').props.onClick();
  assert.equal(top, 4);
  h.button('返回原处').props.onClick();
  assert.equal(top, 255);
  assert.equal(h.button('返回原处'), undefined);
  assert.equal(h.button('本条开头'), undefined);
  h.button('↓ 1 条新消息').props.onClick();
  assert.equal(top, 1060);
  assert.equal(h.one('div', node => node.props.className === 'new-message-divider'), undefined);
});

test('U-177 · reaching the bottom, resize and room changes dismiss a long reply anchor, sending while reading preserves it', async t => {
  const h = harness(t, async method => method === 'chat:listMessages' ? [{ messageId: 'long', roomId: roomA, text: '长回复' }] : {});
  await h.settle();
  const viewport = { scrollTop: 0, scrollHeight: 1400, clientHeight: 300, getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [article] };
  const article = { dataset: { messageId: 'long' }, focus() {},
    getBoundingClientRect: () => ({ top: -viewport.scrollTop, bottom: 1200 - viewport.scrollTop, height: 1200 }) };
  const timeline = () => h.one('div', node => node.props.className === 'messages').props;
  timeline().ref.current = viewport;
  function scroll(top) { viewport.scrollTop = top; timeline().onScroll({ currentTarget: viewport }); }
  function jump() { scroll(240); h.button('本条开头').props.onClick(); assert.ok(h.button('返回原处')); }
  function cleared() { assert.equal(h.button('返回原处'), undefined); assert.equal(h.button('本条开头'), undefined); }
  jump(); scroll(950); assert.ok(h.button('返回原处')); scroll(1100); cleared();
  jump(); viewport.scrollHeight = 2000; viewport.clientHeight = 1200; scroll(0); cleared();
  viewport.clientHeight = 300; viewport.scrollHeight = 1400;
  jump(); h.one('textarea').props.onChange({ target: { value: '新消息' } });
  await h.button('发送').props.onClick(); await h.settle(); assert.ok(h.button('返回原处'));
  scroll(1100); cleared();
  jump(); h.switchRoom({ employeeId: designer.id }, designer); await h.settle(); cleared();
  h.switchRoom({ employeeId: writer.id }, writer); await h.settle(); cleared();
});

test('U-177 · late layout of both replies, images and composer resize follows the bottom until the user scrolls up',async t=>{
  const observers=new Set();
  class ResizeObserver {
    constructor(callback) { this.callback=callback; this.nodes=new Set(); observers.add(this); }
    observe(node) { this.nodes.add(node); }
    disconnect() { observers.delete(this); }
  }
  let history=[{messageId:'mine',roomId:roomA,role:'user',text:'交办'.repeat(500)}];
  const h=harness(t,async method=>method==='chat:listMessages'?history:{},{ResizeObserver});
  const timeline=()=>h.one('div',node=>node.props.className==='messages').props;
  const content={}, viewport={top:0,scrollHeight:900,clientHeight:300,
    get scrollTop(){return this.top;},
    set scrollTop(value){this.top=Math.max(0,Math.min(value,this.scrollHeight-this.clientHeight));},
    getBoundingClientRect:()=>({top:0}),querySelectorAll:()=>[]};
  timeline().ref.current=viewport;
  h.one('div',node=>node.props.className==='message-history').props.ref.current=content;
  const resize=target=>{
    const observer=[...observers].find(o=>o.nodes.has(target));
    assert.ok(observer);
    observer.callback([{target}]);
  };
  await h.settle();
  assert.equal(viewport.scrollTop,600);
  assert.ok(h.one('message').props.initiallyExpanded);
  viewport.scrollHeight+=520; resize(content);
  assert.equal(viewport.scrollTop,1120);
  history=[...history,{messageId:'reply',roomId:roomA,role:'assistant',text:'| 列 |\n| --- |\n| 数据 |'.repeat(100)}];
  h.emit({type:'message',roomId:roomA}); await h.settle();
  viewport.scrollHeight+=1700; resize(content);
  assert.equal(viewport.scrollTop,2820);
  assert.ok(h.one('message',n=>n.props.message.role==='assistant').props.initiallyExpanded);
  const input=h.one('textarea').props;
  input.ref.current={style:{set height(value){
    viewport.clientHeight=value==='auto'?400:195;
    viewport.scrollTop=viewport.scrollTop;
  }},scrollHeight:180,getBoundingClientRect:()=>({width:310})};
  input.onChange({target:{value:'草稿\n'.repeat(10)}});
  h.render();
  // The auto-height measurement clamped the old scroll position. Chromium can
  // deliver that scroll event before ResizeObserver (or skip the resize entirely).
  timeline().onScroll({currentTarget:viewport});
  assert.equal(viewport.scrollTop,2925);
  resize(viewport);
  assert.equal(viewport.scrollTop,2925);
  viewport.scrollTop-=24; timeline().onScroll({currentTarget:viewport});
  viewport.scrollHeight+=80; resize(content);
  assert.equal(viewport.scrollTop,2901);
  assert.ok(h.button('↓ 回到底部'));
  h.button('↓ 回到底部').props.onClick();
  assert.equal(viewport.scrollTop,3005);
});

test('right panel reflow preserves the first visible message offset or follows the bottom', async t => {
  const h = harness(t, async method => method === 'chat:listMessages' ? [{ messageId: 'anchor', roomId: roomA, text: '阅读中' }] : {});
  await h.settle();
  const article = {
    isConnected: true, dataset: { messageId: 'anchor' },
    getBoundingClientRect() {
      const top = (h.props.deliveryBlocked ? 480 : 320) - viewport.scrollTop;
      return { top, bottom: top + 120, height: 120 };
    },
  };
  const viewport = {
    clientHeight: 240, top: 0,
    get scrollTop() { return this.top; },
    set scrollTop(value) { this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); },
    get scrollHeight() { return h.props.deliveryBlocked ? 1600 : 1200; },
    getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [article],
  };
  const timeline = () => h.one('div', node => node.props.className === 'messages').props;
  timeline().ref.current = viewport;
  h.props.deliveryBlocked = true;
  await h.settle();
  viewport.scrollTop = 500;
  timeline().onScroll({ currentTarget: viewport });
  h.props.deliveryBlocked = false;
  await h.settle();
  assert.equal(article.getBoundingClientRect().top, -20);
  h.props.deliveryBlocked = true;
  await h.settle();
  assert.equal(article.getBoundingClientRect().top, -20);
  viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
  timeline().onScroll({ currentTarget: viewport });
  h.props.deliveryBlocked = false;
  await h.settle();
  assert.equal(viewport.scrollTop, viewport.scrollHeight - viewport.clientHeight);
});

test('room entry marks the first unread even without a prior visit and breaks same-author grouping', async t => {
  const history = ['old', 'unread', 'next'].map((messageId, i) => ({
    messageId, roomId: roomA, authorPrincipalId: 'local:writer', text: messageId, createdAt: 60000 * i,
  }));
  const h = harness(t, async method => method === 'chat:listMessages' ? history : {}, { nextProps: { firstUnread: 'unread' } });
  const tree = await h.settle();
  const stream = findAll(tree, node => node.type === 'message' || node.props?.className === 'new-message-divider');
  assert.deepEqual(stream.map(n => n.props.message?.messageId ?? n.props.children), ['old', '以下为新消息', 'unread', 'next']);
  assert.equal(stream[2].props.grouped, false);
  assert.equal(stream[3].props.grouped, true);
});

test('空私聊和群聊起手句只填写并聚焦草稿，保留已有文字', async t => {
  const h = harness(t);
  h.props.employee = {...writer,role:'文案编辑'};
  await h.settle();
  const chips = () => findAll(h.render(), n=>n.props?.className==='prompt-chip');
  assert.equal(chips().length,3);
  let focused = 0;
  h.one('textarea').props.ref.current = {style:{},scrollHeight:48,focus:()=>focused++};
  h.button('拟三个文章标题').props.onClick();
  h.button('把这段文字改得更简洁').props.onClick();
  assert.equal(h.one('textarea').props.value,'拟三个文章标题\n把这段文字改得更简洁');
  h.switchRoom({projectId:project.id},undefined,project);
  await h.settle();
  chips()[1].props.onClick();
  assert.match(h.one('textarea').props.value,/^@设计员工 /);
  assert.equal(focused,3);
  assert.ok(!h.calls.some(c=>c.method==='chat:send'));
});

test('只有胶囊可提交选择和审批，不显示重复回执，仍可撤销有效授权', async t => {
  const h = harness(t, async method => method==='approval:decide' ? {grant:{id:'g'}} :
    method==='approval:listGrants' ? [{id:'g'}] : []);
  await h.settle();
  h.emit({type:'interaction',roomId:roomA,interaction:{id:'c',employeeId:'writer',status:'pending',question:'格式？',allowCustom:true,options:[{id:'a',label:'摘要'},{id:'b',label:'全文'}]}});
  assert.equal(h.one('article', n => n.props.className?.includes('inline-confirmation')), undefined);
  assert.equal(h.button('摘要'), undefined);
  h.dock().expand();
  await h.dock().respond({ selectedIds: ['a'] });
  assert.deepEqual(h.calls.find(c=>c.method==='interaction:respond').payload,{interactionId:'c',selectedIds:['a']});
  assert.equal(h.dock().cards.length,0);
  assert.equal(h.one('div', n => n.props.className === 'handled-strip'), undefined);
  assert.equal(h.feedback(), undefined);
  h.emit({type:'approval_required',roomId:roomA,approval:{id:'a',employeeId:'writer',status:'pending',onceOnly:true}});
  assert.equal(h.button('仅本次允许'),undefined);
  h.dock().expand();
  await h.dock().decide('approve_once');
  assert.equal(h.feedback(), undefined);
  h.render();
  await h.settle();
  await h.button('撤销授权').props.onClick();
  assert.deepEqual(h.calls.find(c=>c.method==='approval:revokeGrant').payload,{grantId:'g'});
});

test('停止只发送当前房间正在工作的运行编号，排除等待确认和其他会话', async t => {
  const h = harness(t);await h.settle();
  for (const [runId,roomId,phase] of [['a',roomA,'typing'],['b',roomA,'thinking'],['c',roomB,'thinking'],['d',roomA,'awaiting_confirmation']])
    h.emit({type:'activity',roomId,runId,phase});
  const activity = h.one('activity').props;
  await activity.onStop(activity.runs);
  assert.deepEqual(h.calls.filter(c=>c.method==='chat:cancelRun').map(c=>c.payload.runId),['a','b']);
});

test('clock uses the visible room and recipient, send is text only, inline targets open their own panels', async t => {
  const h = harness(t, async method => method === 'chat:listMessages' ? [{messageId:'m',text:'报告.docx',roomId:project.id}] : []);
  const scopes = [];
  let person, room;
  const group = { id: 'hr', name: '示例甲方 | 人力资源工作组', status: 'active' };
  h.props.data.projects = [project, group];
  Object.assign(h.props,{openSchedules:x=>scopes.push(plain(x)),files:[{path:'output/报告.docx'}],
    openRoom:target=>{room=plain(target);},openPerson:id=>{person=id;}});
  await h.settle();
  assert.equal(h.button('发送').props.children,'发送');
  h.button('定时任务').props.onClick();
  h.switchRoom({projectId:project.id},undefined,project);
  await h.settle();
  h.one('select',n=>n.props.label==='回复员工').props.onChange(designer.id);
  h.button('定时任务').props.onClick();
  assert.deepEqual(scopes,[{targetType:'dm',roomId:roomA,employeeId:writer.id},{targetType:'project',roomId:project.id,employeeId:designer.id}]);
  const refs = h.one('message').props.references;
  refs.open(refs.match('@设计员工',0).target);
  assert.equal(person,designer.id);
  refs.open(refs.match('报告.docx',0).target);
  assert.deepEqual(h.calls.find(c=>c.method==='deliverables:openWith').payload,{roomId:project.id,kind:'project-file',relPath:'output/报告.docx'});
  refs.open(refs.match(group.name,0).target);
  assert.deepEqual(room,{projectId:group.id});
});

test('voice input previews draft, cancels without changes and commits final text only after stop', async t => {
  let running = false;
  const h = harness(t, async method => {
    if (method==='chat:listMessages') return [];
    if (method==='dictation:start') running=true;
    if (method==='dictation:stop' || method==='dictation:cancel') running=false;
    return {available:true,running,transcript:running?'你好':'你好。',status:{local:'listening'}};
  });
  await h.settle();
  const voice = ()=>findAll(h.render(),n=>n.props?.voice)[0].props.voice;
  h.one('textarea').props.onChange({target:{value:'原稿'}});
  voice().toggle(); await h.settle();
  assert.equal(h.one('textarea').props.value,'原稿\n你好');
  assert.ok(h.button('发送').props.disabled);
  voice().cancel();
  assert.equal(h.one('textarea').props.value,'原稿');
  voice().toggle(); await h.settle();
  voice().toggle(); h.advance(250); await h.settle();
  assert.equal(h.one('textarea').props.value,'原稿\n你好。');
  assert.ok(!h.calls.some(x=>x.method.startsWith('meeting:') || x.method==='chat:send'));
});

test('dictation commits a delayed tail to the original room, including when switching during stop',async t=>{
  const tail=deferred();
  const h=harness(t,async method=>{
    if (method==='chat:listMessages') return [];
    if (method==='dictation:stop') return tail.promise;
    return {running:true,available:true,transcript:'开头',partial:{local:'暂定'}};
  });
  await h.settle();
  const voice=()=>findAll(h.render(),n=>n.props?.voice)[0].props.voice;
  h.one('textarea').props.onChange({target:{value:'原稿'}});
  voice().toggle(); await h.settle();
  voice().toggle();
  h.switchRoom({employeeId:designer.id},designer);
  h.one('textarea').props.onChange({target:{value:'另一个草稿'}});
  tail.resolve({running:false,available:true,transcript:'开头和结尾。'});
  await h.settle();
  assert.equal(h.one('textarea').props.value,'另一个草稿');
  h.switchRoom({employeeId:writer.id},writer);
  assert.equal(h.one('textarea').props.value,'原稿\n开头和结尾。');
  assert.equal(h.calls.filter(c=>c.method==='dictation:stop').length,1);
  assert.ok(!h.calls.some(c=>c.method==='dictation:cancel'));
});

test('a room change, multi-select or failed poll preserves the last partial even if stop fails',async t=>{
  const h=harness(t,async method=>{
    if (method==='chat:listMessages') return [{messageId:'m',roomId:roomA,text:'已发送'}];
    if (method==='dictation:start') return {available:true,running:true,transcript:'你好',partial:{local:'世界'}};
    if (method==='dictation:poll' || method==='dictation:stop') throw Error('interrupted');
    return {};
  });
  await h.settle();
  const voice=()=>findAll(h.render(),n=>n.props?.voice)[0].props.voice;
  voice().toggle(); await h.settle();
  h.switchRoom({employeeId:designer.id},designer); await h.settle();
  assert.equal(h.one('textarea').props.value,'');
  h.switchRoom({employeeId:writer.id},writer); await h.settle();
  assert.equal(h.one('textarea').props.value,'你好世界');
  voice().toggle(); await h.settle();
  h.one('message').props.onSelect('m');
  h.render();
  await h.settle();
  findAll(h.render(),n=>n.props?.onForward && n.props?.onCancel)[0].props.onCancel();
  assert.equal(h.one('textarea').props.value,'你好世界\n你好世界');
  voice().toggle(); await h.settle();
  h.advance(250); await h.settle();
  assert.equal(h.one('textarea').props.value,'你好世界\n你好世界\n你好世界');
  assert.ok(!voice().state);
  assert.ok(!h.calls.some(c=>['dictation:cancel','chat:send'].includes(c.method)));
});

test('首次欢迎卡按步切换，跳过后重新打开仍保持关闭', () => {
  const saved = new Map();
  function mount() {
    const module = { exports:{} };
    runInNewContext(bundle.outputFiles[0].text, {module,exports:module.exports,
      localStorage:{getItem:key=>saved.get(key),setItem:(key,value)=>saved.set(key,value)}});
    return () => { module.exports.begin(); return module.exports.WelcomeSteps(); };
  }
  const draw = mount();
  const click = label => findAll(draw(), n=>n.type==='button' && n.props.children===label)[0].props.onClick();
  assert.match(JSON.stringify(draw()), /认识默认管家/);
  click('下一步');
  assert.match(JSON.stringify(draw()), /把文件拖进来/);
  click('下一步');
  assert.match(JSON.stringify(draw()), /一句话拉群/);
  click('上一步');
  click('跳过');
  assert.equal(draw(), null);
  assert.equal(mount()(), null);
});

test('空管家本地迎新与示例只预填，发送走原路径，密钥错误保留修复入口', async t => {
  const h = harness(t, async method => {
    if (method === 'chat:listMessages') return [];
    if (method === 'chat:send') throw new Error('provider/invalid-api-key');
    return {};
  });
  const steward = {id:'steward',name:'默认管家',status:'active'};
  h.props.data.employees.push(steward);
  h.props.savePreferences = ()=>{};
  let account, models = 0;
  h.props.editKey = a=>{account=a;};
  h.props.openModels = ()=>{models++;};
  h.switchRoom({employeeId:steward.id},steward);
  await h.settle();
  assert.equal(findAll(h.render(), n=>n.props?.className==='prompt-chip').length,3);
  assert.ok(h.one('p', n=>String(n.props.children).includes('我是你的管家')));
  assert.equal(h.button('更多工具').props['aria-expanded'],false);
  h.button('更多工具').props.onClick();
  const menu = h.one('menu', n=>n.props.label==='更多工具');
  assert.equal(menu.props.open,true);
  assert.deepEqual(findAll(menu,n=>n.props?.role==='menuitem').map(n=>n.props.children.at(-1)),
    ['命令面板','润色提问','图片创作','会议录音与纪要','定时任务']);
  menu.props.onOpenChange(false);
  h.button('写一封周报催交通知').props.onClick();
  assert.equal(h.one('textarea').props.value,'写一封周报催交通知');
  assert.equal(h.calls.some(c=>c.method==='chat:send'),false);
  await h.button('发送').props.onClick();
  assert.deepEqual(h.calls.filter(c=>c.method==='chat:send').map(c=>c.payload.text),['写一封周报催交通知']);
  h.advance(5000);
  assert.match(h.one('div',n=>n.props.className==='model-repair').props.children[0].props.children,/密钥无效/);
  h.button('修改密钥').props.onClick();
  assert.equal(account.id,'model-account');
  h.button('换模型').props.onClick();
  assert.equal(models,1);
  h.button('关闭模型提示').props.onClick();
  assert.equal(h.button('修改密钥'),undefined);
  assert.equal(h.one('textarea').props.value,'写一封周报催交通知');
});

test('steward setup probes before saving, selects the default, collapses and returns after disabling', async () => {
  const module = {exports:{}}, calls=[];
  let ok=false;
  runInNewContext(bundle.outputFiles[0].text, { module, exports:module.exports,probeInvoke:async (method,payload) => {
    calls.push([method,plain(payload)]);
    if (method==='provider:testConnection') return {ok,message:'请检查密钥'};
    if (method==='provider:saveAccount') return {id:'account'};
  }});
  const {begin,StewardSetup}=module.exports;
  const employee={id:'steward',name:'默认管家'}, data={employees:[employee],providerAccounts:[]};
  const props={employee,data,hasModel:false,onReady(){},refresh(){props.hasModel=true;data.defaultModelConfig=calls.at(-1)[1];}};
  function render(){begin();return StewardSetup(props);}
  const form=()=>findAll(render(),n=>n.type==='form')[0];
  const input={value:'fixture'};
  const submit=()=>form().props.onSubmit({preventDefault(){},currentTarget:{elements:{secret:input}}});
  const brands = findAll(render(),n=>n.props?.className==='brand-options')[0].props.children;
  assert.deepEqual(plain(brands.map(b=>b.props.children)),['DeepSeek','通义千问','豆包','智谱','Kimi','OpenAI','Claude']);
  assert.equal(findAll(render(),n=>n.type==='details')[0].props.open,undefined);
  assert.equal(findAll(render(),n=>n.type==='input' && n.props.type==='password').length,1);
  assert.equal(findAll(render(),n=>n.type==='input')[0].props.type,'password');
  await submit();
  assert.deepEqual(calls.map(c=>c[0]),['provider:testConnection']);
  ok=true;
  await submit();
  assert.equal(input.value,'');
  assert.equal(calls[2][0],'provider:saveAccount');
  assert.equal(calls[2][1].baseUrl,'https://api.deepseek.com/v1');
  assert.deepEqual(data.defaultModelConfig,{providerAccountId:'account',modelId:'deepseek-v4.1-flash',reasoningEffort:'off'});
  assert.match(render().props.children.join(''),/DeepSeek 已连通/);
  props.hasModel=false;
  assert.ok(form());
  const password=findAll(render(),n=>n.props?.name==='secret')[0];
  input.value='other-key'; input.focus=()=>{};
  password.props.ref.current=input;
  findAll(render(),n=>n.props?.children==='通义千问')[0].props.onClick();
  assert.equal(input.value,'');
  input.value=' test-key ';
  await submit();
  assert.deepEqual(calls.slice(-3).map(c=>c[0]),['provider:testConnection','provider:saveAccount','defaultModel:save']);
  const [probe,account,model]=calls.slice(-3).map(c=>c[1]);
  assert.equal(probe.baseUrl,'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(account.vendor,'custom');
  assert.equal(account.apiKey,'test-key');
  assert.deepEqual(account.manualModels,[probe.modelId]);
  assert.deepEqual(model,{providerAccountId:'account',modelId:'qwen-plus',reasoningEffort:'off'});
});

test('a failed or oversized drop does not discard subsequent attachments', async t=>{
  const h=harness(t,async(method,input)=>{
    if (method==='chat:listMessages') return [];
    if (method==='chat:stageAttachment') {
      if (input.path.endsWith('missing.txt')) throw new Error('file/io-failed');
      return {id:'keep',name:'keep.txt',kind:'file',size:10};
    }
  });
  await h.settle();
  const files=[{name:'large.txt',size:51*1024*1024},{name:'missing.txt',size:1},{name:'keep.txt',size:10}];
  h.one('section',node=>node.props['aria-label']==='沟通区').props.onDrop({preventDefault(){},dataTransfer:{files}});
  await h.settle();
  assert.equal(h.attachments()[0].props.attachment.id,'keep');
  assert.match(h.one('div', node=>node.props.className==='composer-toast').props.children,/2 个附件未添加.*large\.txt/);
});

test('U-111 steering at the end of a turn queues one follow-up only on a definitive refusal',async t=>{
  for (const reason of ['run/not-active','ipc/transport-unavailable']) {
    const h=harness(t,async method=>{
      if (method==='chat:steer') throw new Error(reason);
      return method==='chat:listMessages' ? [] : {};
    });
    await h.settle();
    h.emit({type:'activity',roomId:roomA,employeeId:writer.id,runId:'long',phase:'thinking'});
    h.one('textarea').props.onChange({target:{value:'请计入退货'}});
    await h.button('本轮插话').props.onClick();
    h.emit({type:'run_status',roomId:roomA,runId:'long',employeeId:writer.id,status:'committed'});
    await h.settle();
    const queued = reason==='run/not-active';
    assert.equal(h.one('textarea').props.value,queued?'':'请计入退货');
    assert.deepEqual(h.calls.filter(c=>c.method==='chat:send').map(c=>c.payload.text),queued?['请计入退货']:[]);
  }
});

test('U-140/143 · stopped outbox and a distinct new draft coexist across reload; only resume sends',async t=>{
  const h=harness(t);
  await h.settle();
  h.emit({type:'activity',runId:'budget',roomId:roomA,employeeId:writer.id,phase:'thinking'});
  for (const text of ['含税','只看华东']) {
    h.one('textarea').props.onChange({target:{value:text}});
    await h.button('加入队列').props.onClick();
    await h.settle();
  }
  await h.one('activity').props.onChain('budget','stop');
  h.one('textarea').props.onChange({target:{value:'新的草稿'}});
  await h.settle();
  const next=h.reopen();
  await next.settle(); await next.settle();
  assert.equal(next.one('textarea').props.value,'新的草稿');
  assert.equal(next.calls.some(call=>call.method==='chat:send'),false);
  await next.button('上移').props.onClick();
  next.button('编辑').props.onClick();
  next.one('textarea',node=>node.props['aria-label']==='编辑待发消息').props.onChange({target:{value:'华东区'}});
  await next.button('保存').props.onClick();
  assert.equal(next.one('textarea').props.value,'新的草稿');
  await next.button('继续发送').props.onClick();
  await next.settle(); await next.settle(); await next.settle();
  assert.deepEqual(next.calls.filter(call=>call.method==='chat:send').map(call=>call.payload.text),['华东区','含税']);
});

test('U-144 · an empty group offers add member directly and never prompts for a group model',async t=>{
  const h=harness(t);
  h.switchRoom({projectId:project.id},null,{...project,members:project.members.slice(0,1)});
  await h.settle();
  const select=h.one('select',node=>node.props.label==='添加员工');
  assert.ok(select);
  const quick = h.one('button',node=>node.props.className==='prompt-chip');
  assert.ok(quick);
  await quick.props.onClick();
  assert.deepEqual(h.calls.find(c=>c.method==='project:addMember').payload,{projectId:project.id,employeeId:'writer',role:'executor'});
  assert.equal(h.button('配置模型'),undefined);
  await select.props.onChange('writer');
  assert.equal(h.calls.filter(call=>call.method==='project:addMember').length,2);
  assert.deepEqual(h.calls.findLast(call=>call.method==='project:addMember').payload,{projectId:project.id,employeeId:'writer',role:'executor'});
});

test('U-140 · after a stop an idle recipient accepts a new message without resuming the paused queue',async t=>{
  const h=harness(t);
  await h.settle();
  h.emit({type:'activity',runId:'first',roomId:roomA,employeeId:writer.id,phase:'thinking'});
  h.one('textarea').props.onChange({target:{value:'保留在队列'}});
  await h.button('加入队列').props.onClick();
  await h.one('activity').props.onChain('first','stop');
  h.emit({type:'run_status',runId:'first',roomId:roomA,employeeId:writer.id,status:'cancelled'});
  await h.settle();
  h.one('textarea').props.onChange({target:{value:'直接发新工作'}});
  assert.ok(h.button('发送'),'空闲时应能单发');
  await h.button('发送').props.onClick();
  await h.settle();
  const sends=()=>h.calls.filter(call=>call.method==='chat:send').map(call=>call.payload.text);
  assert.deepEqual(sends(),['直接发新工作']);
  assert.ok(h.button('继续发送'));
  await h.button('继续发送').props.onClick();
  await h.settle();
  assert.deepEqual(sends(),['直接发新工作','保留在队列']);
});

test('U-140 · stopping one employee holds only overlapping recipients, including across reload',async t=>{
  const h=harness(t);
  h.switchRoom({projectId:project.id},null,project);
  await h.settle();
  for (const employee of [writer,designer]) {
    h.emit({type:'activity',runId:employee.id,roomId:project.id,employeeId:employee.id,phase:'thinking'});
    h.one('textarea').props.onChange({target:{value:'@'+employee.name+' 独立工作'}});
    await h.button('加入队列').props.onClick();
    await h.settle();
  }
  const activity=h.one('activity').props;
  await activity.onStop(activity.runs.filter(run=>run.employeeId===writer.id));
  for (const employee of [writer,designer])
    h.emit({type:'run_status',runId:employee.id,roomId:project.id,employeeId:employee.id,status:employee===writer?'cancelled':'committed'});
  await h.settle();await h.settle();
  assert.deepEqual(h.calls.filter(call=>call.method==='chat:cancelRun').map(call=>call.payload.runId),[writer.id]);
  assert.deepEqual(h.calls.filter(call=>call.method==='chat:send').map(call=>call.payload.employeeId),[designer.id]);
  const next=h.reopen({selection:{projectId:project.id},employee:null,project});
  await next.settle();await next.settle();
  assert.equal(next.calls.some(call=>call.method==='chat:send'),false);
  await next.button('继续发送').props.onClick();
  await next.settle();
  assert.deepEqual(next.calls.filter(call=>call.method==='chat:send').map(call=>call.payload.employeeId),[writer.id]);
});

test('U-140 · live steering reconciles a lost reply against the exact saved message instead of restoring it as a draft',async t=>{
  const history=[];
  const h=harness(t,async (method,payload)=>{
    if (method==='chat:listMessages') return [...history];
    if (method==='chat:steer') {
      history.push({messageId:payload.triggerMessageId ?? 'server-created',text:payload.text,roomId:roomA,authorPrincipalId:'local-owner:owner'});
      throw new Error('ipc/transport-unavailable');
    }
    return {};
  });
  await h.settle();
  h.emit({type:'activity',runId:'first',roomId:roomA,employeeId:writer.id,phase:'thinking'});
  h.one('textarea').props.onChange({target:{value:'只看华东'}});
  await h.button('本轮插话').props.onClick();
  await h.settle();
  assert.equal(h.one('textarea').props.value,'');
  const next=h.reopen();
  await next.settle();await next.settle();
  assert.equal(next.one('textarea').props.value,'');
  assert.deepEqual(history.map(row=>row.messageId),['trigger-id']);
  assert.equal(next.calls.some(call=>call.method==='chat:send'),false);
});

test('U-143 · a default original image cannot silently switch providers in place, after switching rooms or after restart',async t=>{
  for (const mode of ['in place','switch rooms','restart','explicit change']) {
    const image={id:'pic',name:'报价.png',kind:'image',mime:'image/png',size:72};
    let h=harness(t,async method=>method==='chat:listMessages'?[]:method==='chat:pickAttachments'?{attachments:[image]}:{runId:'started'});
    const config=name=>({...h.props.data,providerAccounts:[{id:'acct-'+name,enabled:true,hasApiKey:true,
      baseUrl:'https://'+name+'.invalid',manualModels:['photo']}],defaultModelConfig:{providerAccountId:'acct-'+name,modelId:'photo'}});
    h.props.data=config('first');
    await h.settle();
    await h.button('添加附件').props.onClick();
    await h.settle();
    assert.equal(h.one('summary',e=>e.props.children==='原图'),undefined);
    assert.equal(h.attachments()[0].props.imageMode,undefined);
    if (mode==='switch rooms') h.switchRoom({employeeId:'designer'},designer);
    h.props.data=config('second');
    if (mode==='switch rooms') h.switchRoom({employeeId:'writer'},writer);
    if (mode==='restart') h=h.reopen({data:h.props.data});
    await h.settle(); await h.settle();
    await h.button('发送').props.onClick();
    assert.equal(h.calls.some(c=>c.method==='chat:send'),false,mode);
    assert.equal(h.attachments().length,1);
    if (mode==='explicit change') {
      h.attachments()[0].props.onRemove();
      await h.settle();
      await h.button('添加附件').props.onClick();
      await h.settle();
      await h.button('发送').props.onClick();
      const send=h.calls.find(c=>c.method==='chat:send').payload;
      assert.equal(send.vision.accountId,'acct-second');
      assert.deepEqual(send.attachments,[{id:'pic'}]);
    }
  }
});

test('U-140 · an active private chat accepts a photo-only correction directly or keeps it queued on ordinary send',async t=>{
  for (const direct of [true,false]) {
    const image={id:'pic',name:'报价.png',kind:'image',mime:'image/png',size:72};
    const h=harness(t,async (method,input)=>method==='chat:listMessages'?[]:method==='chat:pickAttachments'?{attachments:[image]}:
      method==='chat:steer'?{messageId:input.triggerMessageId}:{runId:'started'});
    h.props.data.providerAccounts[0].baseUrl='https://fixture.invalid';
    await h.settle();
    h.emit({type:'activity',runId:'live',roomId:roomA,employeeId:writer.id,phase:'thinking'});
    await h.button('添加附件').props.onClick();
    await h.settle();
    assert.ok(h.button('本轮插话'));
    await h.button(direct?'本轮插话':'加入队列').props.onClick();
    await h.settle();
    const sent=h.calls.filter(c=>c.method==='chat:steer');
    assert.equal(sent.length,direct?1:0);
    if (direct) {
      assert.equal(sent[0].payload.runId,'live');
      assert.equal(sent[0].payload.vision.employeeId,'writer');
      assert.deepEqual(sent[0].payload.attachments,[{id:'pic'}]);
    }
    assert.equal(h.calls.some(c=>c.method==='chat:send'),false);
    assert.equal(h.attachments().length,0);
  }
});

test('an old paused outbox never captures a direct photo correction or clears a rejected photo',async t=>{
  for (const mode of ['room','employee','stopped']) {
    const image={id:'pic',name:'报价.png',kind:'image',mime:'image/png',size:72};
    const h=harness(t,async(method,input)=>{
      if (method==='chat:listMessages') return [];
      if (method==='chat:pickAttachments') return {attachments:[image]};
      if (method==='chat:steer' && mode==='stopped') throw new Error('run/not-active');
      return {messageId:input.triggerMessageId};
    });
    h.props.data.providerAccounts[0].baseUrl='https://fixture.invalid';
    await h.settle();
    h.emit({type:'activity',runId:'old',roomId:roomA,employeeId:writer.id,phase:'thinking'});
    h.one('textarea').props.onChange({target:{value:'旧的待发'}});
    await h.button('加入队列').props.onClick(); await h.settle();
    if (mode==='employee') await h.one('activity').props.onStop([{runId:'old',employeeId:writer.id}]);
    else await h.one('activity').props.onChain('old','stop');
    h.emit({type:'run_status',runId:'old',roomId:roomA,employeeId:writer.id,status:'cancelled'});
    await h.settle();
    h.one('textarea').props.onChange({target:{value:'新的工作'}});
    await h.button('发送').props.onClick();
    h.emit({type:'activity',runId:'new',roomId:roomA,employeeId:writer.id,phase:'thinking'});
    await h.button('添加附件').props.onClick(); await h.settle();
    await h.button('本轮插话').props.onClick(); await h.settle();
    assert.equal(h.attachments().length,mode==='stopped'?1:0);
    const calls=h.calls.filter(c=>c.method==='chat:steer');
    assert.equal(calls.length,1,mode);
    assert.equal(calls[0].payload.runId,'new');
    assert.deepEqual(calls[0].payload.attachments,[{id:'pic'}]);
    h.emit({type:'run_status',runId:'new',roomId:roomA,employeeId:writer.id,status:'committed'});
    await h.settle();
    assert.deepEqual(h.calls.filter(c=>c.method==='chat:send').map(c=>c.payload.text),['新的工作']);
    assert.ok(h.button('继续发送'));
    assert.equal(findAll(h.render(),node=>node.props?.['aria-label']==='丢弃待发消息').length,1);
  }
});

test('U-167 long paste lets the user add an instruction, preview the draft, remove it or send',async t=>{
  const longText = '  标题\r\n' + '文🧾'.repeat(5000) + '\n  ';
  const h = harness(t,async method=>{
    if (method==='chat:listMessages') return [];
    if (method==='chat:stageMarkdown') return {id:'markdown',name:'长文本.md',kind:'file',mime:'text/markdown',size:10000};
    return {};
  });
  await h.settle();
  let prevented = 0;
  const paste = () => h.one('textarea').props.onPaste({preventDefault(){prevented++;},clipboardData:{
    types:['text/plain'],getData:format=>format==='text/plain' ? longText : '',files:[],
  }});
  h.one('textarea').props.onChange({target:{value:'按附件核对'}});
  paste();
  await h.settle();
  assert.equal(prevented,1);
  assert.deepEqual(h.calls.find(c=>c.method==='chat:stageMarkdown').payload,{employeeId:'writer',text:longText});
  assert.equal(h.one('textarea').props.value,'按附件核对');
  await h.attachments()[0].props.onOpen();
  assert.deepEqual(h.calls.find(c=>c.method==='chat:openDraftMarkdown').payload,{roomId:roomA,attachmentId:'markdown'});
  h.attachments()[0].props.onRemove();
  assert.equal(h.attachments().length,0);
  assert.equal(h.calls.some(c=>c.method==='chat:send'),false);
  paste();
  await h.settle();
  await h.button('发送').props.onClick();
  const sent=h.calls.find(c=>c.method==='chat:send').payload;
  assert.equal(sent.text,'按附件核对');
  assert.deepEqual(sent.attachments,[{id:'markdown'}]);
});

test('U-167 send turns a long group draft into Markdown and retries the same attachment and recipients',async t=>{
  let attempt = 0;
  const h = harness(t,async method=>{
    if (method==='chat:listMessages') return [];
    if (method==='chat:stageMarkdown') return {id:'markdown',name:'长文本.md',kind:'file',mime:'text/markdown'};
    if (method==='chat:send' && !attempt++) throw new Error('offline');
    return {};
  });
  h.switchRoom({projectId:project.id},null,project);
  await h.settle();
  const text='@设计员工 [skill:review] \r\n'+'材料'.repeat(5000)+'\n ';
  h.one('textarea').props.onChange({target:{value:text}});
  await h.button('发送').props.onClick();
  assert.equal(h.one('textarea').props.value,text);
  await h.button('发送').props.onClick();
  assert.equal(h.one('textarea').props.value,'');
  const staged=h.calls.filter(c=>c.method==='chat:stageMarkdown');
  assert.deepEqual(staged.map(s=>s.payload),[{projectId:project.id,text}]);
  const sent=h.calls.filter(c=>c.method==='chat:send');
  assert.equal(sent.length,2);
  assert.deepEqual(sent[0].payload,sent[1].payload);
  assert.equal(sent[0].payload.employeeId,'designer');
  assert.equal(sent[0].payload.text,'[skill:review]');
  assert.deepEqual(sent[0].payload.attachments,[{id:'markdown'}]);
});

test('U-163 stream is scoped to request and room, cancellable, restorable and never sent as partial output',async t=>{
  const jobs=[];
  const h = harness(t,async method=>{
    if (method==='chat:listMessages') return [];
    if (method==='prompt:optimize') {const job=deferred(); jobs.push(job); return job.promise;}
    return {};
  });
  await h.settle();
  assert.equal(h.button('润色提问').props.disabled,true);
  h.one('textarea').props.onChange({target:{value:'核对一下'}});
  h.button('润色提问').props.onClick();
  const {payload}=h.calls.find(c=>c.method==='prompt:optimize');
  assert.deepEqual(payload,{roomId:roomA,employeeId:'writer',requestId:'trigger-id',draft:'核对一下',attachmentNames:[]});
  const emit = (requestId,delta) => h.emit({type:'prompt_delta',roomId:roomA,requestId,delta});
  emit('other','无关');
  assert.equal(h.one('textarea').props.value,'核对一下');
  emit(payload.requestId,'逐项');
  emit(payload.requestId,'核对');
  assert.equal(h.one('textarea').props.value,'逐项核对');
  assert.ok(h.button('发送').props.disabled);
  h.one('textarea').props.onKeyDown({key:'Enter',nativeEvent:{}});
  assert.equal(h.calls.some(c=>c.method==='chat:send'),false);
  jobs[0].resolve({text:'逐项核对。'});
  await h.settle();
  assert.equal(h.one('textarea').props.value,'逐项核对。');
  h.button('还原原文').props.onClick();
  assert.equal(h.one('textarea').props.value,'核对一下');
  h.button('润色提问').props.onClick();
  h.button('停止优化').props.onClick();
  jobs[1].resolve({text:'过期结果'});
  await h.settle();
  assert.equal(h.one('textarea').props.value,'核对一下');
  h.button('润色提问').props.onClick();
  h.switchRoom({employeeId:'designer'},designer);
  jobs[2].resolve({text:'另一会话结果'});
  await h.settle();
  assert.equal(h.one('textarea').props.value,'');
  assert.equal(h.calls.filter(c=>c.method==='prompt:cancel').length,2);
  h.switchRoom({employeeId:'writer'},writer);
  assert.equal(h.one('textarea').props.value,'核对一下');
});

test('U-165 slash keyboard inserts markers, routes exact commands without exposing occupancy',async t=>{
  const opened=[];
  const h=harness(t,async method=>method==='chat:listMessages' ? [] : method==='knowledge:status' ? {estimatedTokens:37,usable:100} : {},
    {nextProps:{savePreferences(){},openKnowledge:id=>opened.push(id),openSettings:id=>opened.push(id),openSchedules:scope=>opened.push(plain(scope))}});
  h.props.data.skills=[{id:'polish',name:'润色',enabled:true,description:'压缩报告'}, {id:'proof',name:'校对',enabled:true}];
  await h.settle();
  const type=value=>h.one('textarea').props.onChange({target:{value}});
  const key=key=>h.one('textarea').props.onKeyDown({key,nativeEvent:{},preventDefault(){}});
  type('初稿 /');
  h.render();
  await h.settle();
  const menu=()=>h.one('command-menu').props;
  assert.deepEqual(plain(menu().commands.filter(c=>c.group==='会话与系统动作').map(c=>c.name)),['压缩','润色提问','MCP','用量','讨论','会议','定时']);
  assert.equal(menu().commands.find(c=>c.name==='压缩').description,'整理前文，保留原消息');
  key('ArrowDown'); key('Enter');
  assert.equal(h.one('textarea').props.value,'初稿 [skill:proof] ');
  h.props.data.skills = [
    {id:'tech-charts',name:'统计图',enabled:true,description:'关系图请改用 diagram-design 绘制'},
    {id:'synced-1',name:'diagram-design',enabled:true},
    {id:'diagram-design',name:'商业关系图',enabled:true},
  ];
  type('/diagram-design');
  assert.equal(menu().commands[menu().highlighted].id,'diagram-design');
  assert.equal(menu().commands[0].id,'diagram-design');
  key('Enter');
  assert.equal(h.one('textarea').props.value,'[skill:diagram-design] ');
  type('初稿 /压缩'); key('Enter');
  assert.equal(h.one('textarea').props.value,'初稿 ');
  assert.deepEqual(opened,['writer']);
  type('/MCP'); key('Enter');
  type('/用量'); key('Enter');
  type('/定时'); key('Enter');
  assert.deepEqual(opened.slice(1),['MCP 与工具权限','用量统计',{roomId:roomA,targetType:'dm',employeeId:'writer'}]);
  type('/会议'); key('Enter');
  assert.equal(h.one('meeting').props.roomId,roomA);
  type('/讨论'); key('Enter');
  assert.equal(h.one('discussion').props.roomId,roomA);
  const external={...project,members:[...project.members,{principalId:'human:external'}]};
  h.switchRoom({projectId:project.id},null,external);
  type('/');
  assert.deepEqual(plain(menu().commands.map(c=>c.name)),['管理常用指令']);
  assert.equal(h.button('润色提问'),undefined);
});

test('U-163/165/167 · 斜线触发只优化完整草稿，取消或重启不保存半成品，改写后长文仍按附件发送',async t=>{
  const jobs=[];
  const h=harness(t,async method=>{
    if (method==='chat:listMessages') return [];
    if (method==='prompt:optimize') { const job=deferred(); jobs.push(job); return job.promise; }
    if (method==='chat:stageMarkdown') return {id:'long',kind:'file',name:'长文本.md',mime:'text/markdown'};
    return {};
  },{nextProps:{savePreferences(){}}});
  const input=()=>h.one('textarea').props;
  const type=value=>input().onChange({target:{value}});
  const key=key=>input().onKeyDown({key,nativeEvent:{},preventDefault(){}});
  await h.settle();
  const source='  [skill:proof]  '+ '分段材料。'.repeat(3000)+'\n';
  type(source+'/润色提问');
  key('Enter');
  assert.equal(h.calls.find(c=>c.method==='prompt:optimize').payload.draft,source);
  h.emit({type:'prompt_delta',roomId:roomA,requestId:'trigger-id',delta:'临时结果'});
  assert.equal(input().value,'临时结果');
  key('Escape');
  assert.equal(input().value,source);
  h.button('润色提问').props.onClick();
  jobs[1].resolve({text:source+'请复核。'});
  await h.settle();
  assert.equal(input().value,source+'请复核。');
  type(input().value+'补充');
  assert.equal(h.button('还原原文'),undefined);
  await h.button('发送').props.onClick();
  assert.equal(h.calls.find(c=>c.method==='chat:stageMarkdown').payload.text,source+'请复核。补充');
  assert.deepEqual(h.calls.find(c=>c.method==='chat:send').payload.attachments,[{id:'long'}]);
  type('/原文');
  key('Escape');
  assert.equal(h.button('润色提问').props.disabled,false);
  h.button('润色提问').props.onClick();
  h.emit({type:'prompt_delta',roomId:roomA,requestId:h.calls.findLast(c=>c.method==='prompt:optimize').payload.requestId,delta:'临时'});
  assert.equal(input().value,'临时');
  const restored=h.reopen();
  await restored.settle();
  assert.equal(restored.one('textarea').props.value,'/原文');
});

test('U-180 · 长文粘贴时保留原本点名的群成员，队列重启后按同一附件和收件人发送',async t=>{
  const draft='@设计员工 @写作员工 请核对'+ '文'.repeat(5000);
  const handler=async method=>{
    if (method==='chat:listMessages') return [];
    if (method==='chat:stageMarkdown') return {id:'long-180',name:'长文本.md',kind:'file',mime:'text/markdown'};
    return {};
  };
  const h=harness(t,handler);
  h.switchRoom({projectId:project.id},null,project);
  await h.settle();
  h.emit({type:'run_status',runId:'busy-180',roomId:project.id,employeeId:writer.id,status:'running'});
  h.one('textarea').props.onPaste({preventDefault(){},clipboardData:{
    types:['text/plain'],getData:key=>key==='text/plain'?draft:'',files:[],
  }});
  await h.settle();
  assert.equal(h.one('textarea').props.value,'@设计员工 @写作员工 ');
  await h.button('加入队列').props.onClick();
  await h.settle();
  assert.equal(h.calls.some(call=>call.method==='chat:send'),false);
  const reopened=h.reopen({selection:{projectId:project.id},employee:null,project});
  await reopened.settle(); await reopened.settle();
  const sent=reopened.calls.find(call=>call.method==='chat:send').payload;
  assert.deepEqual(sent.employeeIds,['designer','writer']);
  assert.deepEqual(sent.attachments,[{id:'long-180'}]);
});

test('U-181 · 原交办的重新回答只打开讨论，继续完成仅提交原运行编号并保留新草稿',async t=>{
  const failure={runId:'failed-run',employeeId:'writer',reason:'模型请求失败',canContinue:true};
  const prompt={messageId:'failed-message',roomId:roomA,seq:1,text:'请写报告',role:'user',authorPrincipalId:'local-owner:owner',
    authorLabel:'我',createdAt:Date.now(),failures:[failure]};
  const h=harness(t,async method=>method==='chat:listMessages'?[prompt]:{});
  await h.settle();
  h.one('textarea').props.onChange({target:{value:'下一份工作'}});
  await h.one('message').props.onResume(prompt,failure,true);
  assert.equal(h.one('discussion').props.retryMode,'original');
  assert.equal(h.one('discussion').props.recipient.id,'writer');
  assert.deepEqual(plain(h.one('discussion').props.sources),[prompt]);
  assert.equal(h.calls.some(call=>call.method==='chat:continueRun'),false);
  await h.one('message').props.onResume(prompt,failure);
  assert.deepEqual(h.calls.find(call=>call.method==='chat:continueRun').payload,{roomId:roomA,runId:failure.runId});
  assert.equal(h.calls.some(call=>call.method==='chat:send'),false);
  assert.equal(h.one('textarea').props.value,'下一份工作');
  assert.deepEqual(plain(h.one('message').props.message.failures),[]);
});
