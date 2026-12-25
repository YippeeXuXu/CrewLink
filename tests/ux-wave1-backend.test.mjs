import { tmpdir } from 'node:os';
import { PERMISSION_PRESETS } from '../packages/shared/employee-permissions.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, symlinkSync, mkdirSync, openSync, ftruncateSync, closeSync, existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createCrewLinkRuntime, WorkspaceStore } from '../packages/runtime/index.mjs';
import { createDesktopService, DESKTOP_ACTOR as owner } from '../electron/desktop-service.mjs';
import { IpcRouter, registerDesktopRoutes } from '../electron/ipc-router.mjs';
import { DocWorkerHost } from '../electron/doc-worker-host.mjs';
import { docxCreate } from '../packages/office/docx-create.js';
import { xlsxCreate } from '../packages/office/xlsx-write.js';
import { createSetupTools } from '../packages/runtime/setup-tools.mjs';
import { ChatInteractions } from '../packages/runtime/chat-interactions.mjs';
import { recognizeImage } from '../packages/runtime/vision-ocr.mjs';
import { principalOf } from '../packages/runtime/shared.mjs';

function pdfFixture(text = 'CrewLink office worker extracts real selectable PDF text.', pages = 1) {
  const stream = text ? `BT /F1 12 Tf 40 100 Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET` : '';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${5 + i} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    ...Array.from({ length: pages }, () => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 200] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>'),
  ];
  let pdf = '%PDF-1.4\n', offsets = [0];
  objects.forEach((body, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

const peer = { kind: 'peer-human', callerId: 'partner', nodeId: 'a'.repeat(64) };
const peerEmployee = { kind: 'peer-employee', callerId: 'partner-worker', nodeId: 'a'.repeat(64), employeeId: 'worker' };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function scripted(steps, seen) {
  return (model, context, {signal}) => {
    seen.push(structuredClone(context));
    const next = steps.shift() ?? { text: '完成' }, stream = new AssistantMessageEventStream();
    const step = typeof next === 'function' ? next(context,signal) : next;
    const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, usage, timestamp: Date.now(), stopReason: step.tool ? 'toolUse' : 'stop',
      content: [{ type: 'thinking', thinking: '检查资料' }, ...(step.text ? [{ type: 'text', text: step.text }] : []), ...(step.tool ? [{ type: 'toolCall', id: `call-${seen.length}`, name: step.tool, arguments: step.args ?? {} }] : [])] };
    queueMicrotask(async () => {
      stream.push({ type: 'start', partial: message });
      if (step.toolStart) {
        stream.push({type:'toolcall_start',contentIndex:1,partial:message});
        stream.push({type:'toolcall_delta',contentIndex:1,delta:'{',partial:message});
      }
      if (step.wait) await step.wait;
      stream.push({ type: 'thinking_delta', contentIndex: 0, delta: '检查资料', partial: message });
      if (step.text) for (const delta of step.chunks ?? [step.text]) stream.push({ type: 'text_delta', contentIndex: 1, delta, partial: message });
      stream.push({ type: 'done', reason: message.stopReason, message });
    });
    return stream;
  };
}
function fixture(t, options = {}) {
  const dataDir = realpathSync(mkdtempSync('/private/tmp/crewlink-ux-wave1-')), steps = [], seen = [], events = [], values = new Map();
  const secrets = { has: k => values.has(k), get: k => values.get(k), set: (k, v) => values.set(k, v), delete: k => values.delete(k) };
  let runtime, service, router;
  const trust = { fileUrl: 'file:///crewlink/index.html', webContentsId: 1 };
  const open = () => {
    // Real Office parser subprocess; only host RSS sampling is injected because /bin/ps is sandbox-restricted.
    const worker = new DocWorkerHost({ sampleRss: async () => 1024 });
    runtime = createCrewLinkRuntime({ dataDir, localSkillDirs: [], docWorkerHost: worker, secretService: secrets, streamFn: scripted(steps, seen), ocr: options.ocr ?? (async () => '图片离线识别 项目蓝图') });
    service = createDesktopService({ runtime, secretService: secrets, dataDir, openPath:options.openPath, pickFiles: async () => options.paths ?? [] });
    service.subscribe(event => events.push(event)); router = registerDesktopRoutes(new IpcRouter(trust), service);
  };
  open();
  t.after(async () => { service.close(); await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { dataDir, steps, seen, events, get runtime() { return runtime; }, get service() { return service; },
    async restart() { service.close(); await runtime.close(); open(); },
    invoke(channel, payload = {}) { const frame = { url: trust.fileUrl, parent: null }; return router.dispatch(`crewlink:${channel}`, { sender: { id: 1, mainFrame: frame }, senderFrame: frame }, payload); },
  };
}
async function finished(f, runId) {
  for (let i = 0; i < 300; i++) {
    const run = f.runtime.runLedger.getRun(runId);
    if (['committed', 'failed', 'cancelled', 'outcome_unknown'].includes(run.status)) return run;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Run did not settle');
}

test('employee permissions and stricter project limits persist independently from company profile and download settings', async t => {
  const f = fixture(t), p = await f.invoke('project:create', { name: '权限项目', goal: '目标' });
  assert.equal('sandboxLimit' in (await f.invoke('company:read')), false);
  assert.equal(p.sandboxLimit, 'inherit');
  await assert.rejects(f.invoke('company:update', { patch: { sandboxLimit: 'read_only' } }), { code: 'ipc/invalid-payload' });
  await f.invoke('company:update', { patch: { name: '测试公司', description: '仅用于验证' } });
  const policy = () => f.runtime.workspaceStore.effectiveEmployeePolicy('steward', p.id);
  assert.deepEqual(policy(), PERMISSION_PRESETS.workspace_write);
  await f.invoke('employee:update', { employeeId: 'steward', patch: { sandbox: 'danger_full_access' } });
  assert.deepEqual(policy(), PERMISSION_PRESETS.danger_full_access);
  await f.invoke('project:update', { projectId: p.id, patch: { sandboxLimit: 'read_only', description: '项目说明' } });
  assert.deepEqual(policy(), PERMISSION_PRESETS.read_only);
  assert.equal((await f.invoke('project:setExternalDownload', { projectId: p.id, allowExternalDownload: true })).allowExternalDownload, true);
  await f.restart();
  assert.equal((await f.invoke('project:read', { projectId: p.id })).allowExternalDownload, true);
  assert.equal((await f.invoke('company:read')).name, '测试公司');
  assert.deepEqual(policy(), PERMISSION_PRESETS.read_only);
  await f.invoke('project:update', { projectId: p.id, patch: { sandboxLimit: 'inherit', allowExternalDownload: false } });
  await f.restart(); assert.equal((await f.invoke('project:read', { projectId: p.id })).allowExternalDownload, false);
  assert.deepEqual(policy(), PERMISSION_PRESETS.danger_full_access);
  for (const patch of [{sandbox: 'auto_collaborate'}, {sandbox: 'inherit'}, {reviewer: 'model'}]) {
    await assert.rejects(f.invoke('employee:update', { employeeId: 'steward', patch }), { code: 'ipc/invalid-payload' });
  }
  await assert.rejects(f.invoke('project:create', { name: '越权', sandboxLimit: 'danger_full_access' }), { code: 'ipc/invalid-payload' });
  await assert.rejects(f.invoke('project:update', { projectId: p.id, patch: { sandboxLimit: 'anything' } }), { code: 'ipc/invalid-payload' });
  const legacyPath = join(f.dataDir, 'legacy.sqlite'), db = new DatabaseSync(legacyPath);
  db.exec('CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT UNIQUE NOT NULL, room_id TEXT NOT NULL, data TEXT NOT NULL)'); db.close();
  let legacy = new WorkspaceStore(legacyPath); legacy.initialize(owner);
  legacy.updateEmployee('steward', { tools: ['list_project_files', 'read_project_file', 'create_deliverable'] }, owner);
  const restricted = legacy.createEmployee({ name: '受限', tools: [] }, owner); legacy.close();
  legacy = new WorkspaceStore(legacyPath); legacy.initialize(owner);
  assert.ok(legacy.getEmployee('steward').tools.includes('write_project_file')); assert.deepEqual(legacy.getEmployee(restricted.id).tools, []); legacy.close();
  const migrated = new DatabaseSync(legacyPath);
  try { for (const column of ['attachments_json', 'attachment_text', 'reply_to_json', 'process_json']) assert.ok(migrated.prepare('PRAGMA table_info(messages)').all().some(x => x.name === column)); } finally { migrated.close(); }
});

test('employee and collaborator access follows live project grants and employee sandbox limits', async t => {
  const f = fixture(t), p = await f.invoke('project:create', { includeSteward:true, name:'权限矩阵' }), store = f.runtime.workspaceStore;
  writeFileSync(join(p.localDir, 'source.txt'), 'source');
  for (const actor of [owner, { kind: 'local-employee', callerId: 'runtime', employeeId: 'steward' }]) {
    for (const mode of Object.keys(PERMISSION_PRESETS)) {
      store.updateEmployee('steward', PERMISSION_PRESETS[mode], owner);
      const options = { projectId: p.id, actor, requireApproval: true, employeeId: 'steward' };
      const read = f.runtime.fileGateway.readProjectFile({ ...options, relPath: 'source.txt' });
      assert.equal((await read).text, 'source');
      const write = f.runtime.fileGateway.writeProjectFile({ ...options, relPath: `${actor.kind}-${mode}.txt`, text: mode });
      if (mode !== 'read_only') {
        const created = await write;
        await f.runtime.fileGateway.writeProjectFile({ ...options, relPath: created.relPath, text: 'updated', expectedSha256: created.sha256 });
        assert.equal(readFileSync(join(p.localDir, created.relPath), 'utf8'), 'updated');
        await assert.rejects(f.runtime.fileGateway.writeProjectFile({ ...options, relPath: created.relPath, text: 'stale', expectedSha256: created.sha256 }), { code: 'file/external-modification-detected' });
      } else await assert.rejects(write, { code: 'approval/required' });
    }
  }
  await store.updateProject(p.id, { sandboxLimit: 'inherit' }, owner);
  for (const actor of [peer, peerEmployee]) {
    await store.setMember(p.id, principalOf(actor), 'member', owner);
    await store.setProjectGrant(p.id, principalOf(actor), { accessLevel: 'coordinate' }, owner);
    await assert.rejects(f.runtime.fileGateway.readProjectFile({ projectId: p.id, actor, relPath: 'source.txt', requireApproval: true }), { code: 'approval/required' });
    await assert.rejects(f.runtime.fileGateway.writeProjectFile({ projectId: p.id, actor, relPath: 'external.txt', text: 'blocked', requireApproval: true }), { code: 'approval/required' });
    const request = { projectId:p.id, actor, employeeId:'steward', requireApproval:true, relPath:actor.kind+'.txt', text:'协同稿' };
    store.updateEmployee('steward', PERMISSION_PRESETS.workspace_write, owner);
    await f.runtime.fileGateway.writeProjectFile(request);
    assert.equal(readFileSync(join(p.localDir,request.relPath),'utf8'), request.text);
    assert.throws(()=>f.runtime.fileGateway.writeProjectFile({...request,relPath:'../other.txt'}), {code:'file/unsafe-path'});
    await f.invoke('project:setExternalPolicy', { projectId:p.id, principalId:principalOf(actor), accessLevel:'read_only' });
    assert.throws(() => f.runtime.engine.startRun({ projectId:p.id, employeeId:'steward', text:'invoke local employee' }, actor), { code: 'auth/employee-invocation-denied' });
    await assert.rejects(f.runtime.fileGateway.writeProjectFile({...request,relPath:'blocked.txt'}),{code:'auth/file-access-denied'});
    assert.equal(store.capabilities(p.id, actor).canChat,false);
  }
  for (const approval of f.runtime.approvalGateway.listApprovals()) for (const field of ['title', 'summary', 'targetLabel', 'employeeName', 'actionKind']) {
    assert.ok(approval[field]); assert.doesNotMatch(approval[field], /approval\/required/);
  }
  assert.throws(() => f.runtime.approvalGateway.consume({ projectId: p.id, operation: 'external_tool', resource: '外部分享' }, owner), { code: 'approval/required' });
});

test('external roles and invitation policies persist, with unique AI coordinator under concurrent role changes', async t => {
  const f = fixture(t), p = await f.invoke('project:create', { name: '团队' }), store = f.runtime.workspaceStore;
  const employees = await Promise.all(['Alice', 'Bob', 'Clara'].map(name => f.invoke('employee:create', { name })));
  await Promise.all(employees.map(e => f.invoke('project:addMember', { projectId: p.id, employeeId: e.id, role: 'coordinator' })));
  let members = store.listProjectMembers(p.id);
  assert.equal(members.filter(m => m.principalId.startsWith('local:') && m.role === 'coordinator').length, 1);
  assert.equal(members.filter(m => m.role === 'executor').length, 2);
  assert.equal(members.find(m => m.principalId === principalOf(owner)).role, 'coordinator');
  await f.invoke('project:updateMemberRole', { projectId: p.id, employeeId: employees[0].id, role: 'coordinator' });
  await store.setMember(p.id, principalOf(peer), 'member', owner);
  for (const accessLevel of ['read_only', 'participate', 'chat_only', 'coordinate']) {
    await f.invoke('project:setExternalPolicy', { projectId: p.id, principalId: principalOf(peer), accessLevel });
    assert.equal(store.getProject(p.id).grants[principalOf(peer)].accessLevel, accessLevel === 'read_only' ? 'read_only' : 'coordinate');
  }
  await f.invoke('project:setExternalDownload', { projectId: p.id, allowExternalDownload: true });
  const link = await f.invoke('link:createInvite', { kind: 'project_group', projectId: p.id, accessLevel: 'read_only' });
  assert.equal(link.accessLevel, 'read_only'); assert.equal(link.allowExternalDownload, true);
  const joined = await f.invoke('link:joinByCode', { inviteCode: link.inviteCode });
  assert.equal(joined.accessLevel, 'read_only');
  await f.restart();
  assert.equal(f.runtime.workspaceStore.getProject(p.id).members.find(m => m.principalId === `local:${employees[0].id}`).role, 'coordinator');
});

test('chat senders include silent members and visible authors beyond the latest 200 hits', async t => {
  const f = fixture(t), store = f.runtime.workspaceStore;
  const { id:roomId } = store.createProject({name:'全部发言人'},owner);
  const first = principalOf(peer), silent = principalOf(peerEmployee);
  await store.setMember(roomId, first, 'member', owner);
  await store.setMember(roomId, silent, 'member', owner);
  const row = {roomId, text:'交接', audience:[principalOf(owner)],visibilityScope:'room_public'};
  store.appendMessage({...row,authorPrincipalId:first,authorLabel:'早期伙伴'},owner);
  store.appendMessage({...row,authorPrincipalId:'human:hidden',audience:['local:steward']},owner);
  for (let i=0; i<200; i++) store.appendMessage(row,owner);
  const search = {roomId, query:'交接',filter:'text',limit:200};
  assert.ok((await f.invoke('chat:search',search)).every(match => match.senderId !== first));
  const senders = await f.invoke('chat:senders',{roomId});
  assert.equal(senders.find(row => row.senderId === first).senderName,'早期伙伴');
  assert.ok(senders.some(row => row.senderId === silent));
  assert.ok(!senders.some(row => row.senderId === 'human:hidden'));
  assert.equal((await f.invoke('chat:search',{...search,senderId:first})).length,1);
});

test('attachments ingest real docx/xlsx/text, persist searchable text/OCR, serve previews and reject unsafe paths', async t => {
  const f = fixture(t), roomId = 'private:local-owner:owner:steward';
  const doc = join(f.dataDir, '计划书.docx'), txt = join(f.dataDir, 'notes.md'), xlsx = join(f.dataDir, 'budget.xlsx'), image = join(f.dataDir, 'blueprint.png');
  writeFileSync(doc, docxCreate({ paragraphs: ['计划书正文：交付里程碑', '负责人：Alice'] }));
  writeFileSync(txt, '# 文本附件 采购清单');
  writeFileSync(xlsx, (await xlsxCreate({ sheets: [{ name: '预算', rows: [['预算金额', 1000]] }] })).buffer);
  writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII=', 'base64'));
  const pdf = join(f.dataDir, 'report.pdf'); writeFileSync(pdf, pdfFixture('PDF attachment searchable milestone'));
  const staged = [];
  for (const path of [doc, txt, xlsx, image, pdf]) staged.push(await f.invoke('chat:stageAttachment', { path }));
  assert.match(staged[0].text, /交付里程碑/); assert.match(staged[2].text, /预算金额/); assert.match(staged[4].text, /searchable milestone/);
  assert.equal(staged[3].kind, 'image'); assert.equal(staged[3].extractionStatus, 'pending');
  assert.ok(staged.every(a => !Object.hasOwn(a, 'path') && !Object.hasOwn(a, 'relPath')));
  const run = await f.invoke('chat:send', { text: '查看这些材料', attachments: staged.map(a => ({ id: a.id })) });
  assert.equal((await finished(f, run.runId)).status, 'committed');
  for (const [query, filter, field] of [['查看这些材料', 'text', 'content'], ['计划书', 'file', 'name'], ['交付里程碑', 'file', 'attachment_text'], ['预算金额', 'file', 'attachment_text'], ['searchable milestone', 'file', 'attachment_text'], ['项目蓝图', 'image', 'ocrText']]) {
    const matches = await f.invoke('chat:search', { roomId, query, filter }); assert.equal(matches.length, 1); assert.equal(matches[0].matchedField, field);
  }
  assert.equal((await f.invoke('chat:search', { roomId, query: '', filter: 'image' })).length, 1);
  assert.equal((await f.invoke('chat:search', { roomId, query: '', filter: 'file', senderId: 'local:steward' })).length, 0);
  assert.match((await f.invoke('attachment:readPreview', { roomId, attachmentId: staged[3].id })).dataUrl, /^data:image\/png;base64,/);
  const copied = f.runtime.workspaceStore.listMessages(roomId)[0]; assert.equal(copied.attachments.length, 5); assert.match(copied.attachments[3].ocrText, /离线识别/);
  await f.restart();
  assert.equal((await f.invoke('chat:search', { roomId, query: '交付里程碑', filter: 'file' })).length, 1);
  const db = new DatabaseSync(join(f.dataDir, 'workspace.sqlite'));
  try { assert.match(db.prepare('SELECT attachment_text FROM messages WHERE message_id=?').get(copied.messageId).attachment_text, /交付里程碑/); } finally { db.close(); }
  symlinkSync(doc, join(f.dataDir, 'link.docx')); mkdirSync(join(f.dataDir, 'real')); symlinkSync(join(f.dataDir, 'real'), join(f.dataDir, 'alias'));
  writeFileSync(join(f.dataDir, 'real', 'secret.txt'), 'secret');
  for (const path of [join(f.dataDir, 'link.docx'), join(f.dataDir, 'alias', 'secret.txt'), `${f.dataDir}/../secret.txt`]) await assert.rejects(f.invoke('chat:stageAttachment', { path }));
  await assert.rejects(f.invoke('chat:stageAttachment', { path: doc, name: '../escape.docx' }));
  const large = join(f.dataDir, 'large.txt'), fd = openSync(large, 'w'); ftruncateSync(fd, 50 * 1024 * 1024 + 1); closeSync(fd);
  await assert.rejects(f.invoke('chat:stageAttachment', { path: large }), { code: 'file/quota-exceeded' });
  const other = await f.invoke('employee:create', { name: 'Other' });
  await assert.rejects(f.invoke('chat:send', { employeeId: other.id, text: 'steal', attachments: [{ id: staged[0].id }] }), { code: 'attachment/not-found' });
  await assert.rejects(f.invoke('chat:search', { roomId: 'private:local-owner:other:steward', query: '', filter: 'file' }), { code: 'chat/room-unavailable' });
});

test('one assistant record spans attachment read and choice tool; quote and answer reach prompt; activity ends idle', async t => {
  const f = fixture(t), path = join(f.dataDir, 'context.txt'), roomId = 'private:local-owner:owner:steward';
  writeFileSync(path, 'ATTACHMENT-FULL-CONTEXT');
  let run = await f.invoke('chat:send', { text: '请记住上文' }); await finished(f, run.runId);
  const quoted = (await f.invoke('chat:listMessages', {}))[0];
  const attachment = await f.invoke('chat:stageAttachment', { path });
  f.steps.push({ tool: 'read_chat_attachment', args: { attachmentId: attachment.id } }, { tool: 'ask_user_choice', args: { question: '优先做哪个？', options: [{ id: 'a', label: '第一项' }, { id: 'b', label: '第二项' }] } }, { text: '按第一项执行' });
  const stop = f.service.subscribe(event => { if (event.type === 'interaction' && event.interaction.status === 'pending') void f.invoke('interaction:respond', { interactionId: event.interaction.id, selectedIds: ['a'] }); });
  run = await f.invoke('chat:send', { text: '', attachments: [{ id: attachment.id }], replyTo: { messageId: quoted.messageId, senderName: '伪造', excerpt: '伪造' } });
  assert.equal((await finished(f, run.runId)).status, 'committed'); stop();
  const messages = await f.invoke('chat:listMessages', {}), replies = messages.filter(m => m.runId === run.runId);
  assert.equal(replies.length, 1); assert.equal(replies[0].text, '按第一项执行'); assert.equal(replies[0].toolCalls.length, 2); assert.equal(replies[0].process.length, 2);
  const audited = (await f.invoke('operations:query', {})).filter(row => row.action === 'read_chat_attachment');
  assert.equal(audited.length, 1);
  assert.equal(audited[0].kind, 'tool');
  assert.equal(audited[0].status, 'succeeded');
  assert.doesNotMatch(JSON.stringify(audited), /ATTACHMENT-FULL-CONTEXT|context\.txt|请记住上文/);
  const trigger = messages.find(m => m.attachments.length); assert.equal(trigger.replyTo.excerpt, quoted.text); assert.notEqual(trigger.replyTo.senderName, '伪造');
  assert.match(JSON.stringify(f.seen.at(-1)), /ATTACHMENT-FULL-CONTEXT/); assert.match(JSON.stringify(f.seen.at(-1)), /selectedIds/); assert.match(JSON.stringify(f.seen.at(-1)), /请记住上文/);
  const phases = f.events.filter(e => e.type === 'activity' && e.runId === run.runId).map(e => e.phase);
  for (const phase of ['thinking', 'reading_files', 'using_tool', 'awaiting_confirmation', 'typing', 'idle']) assert.ok(phases.includes(phase), phase);
  assert.equal(phases.at(-1), 'idle'); assert.equal((await f.invoke('runtime:bootstrap')).pendingInteractions.length, 0);
  await f.restart(); assert.equal((await f.invoke('chat:listMessages', {})).filter(m => m.runId === run.runId).length, 1);
  assert.equal((await f.invoke('chat:search', { roomId, query: 'ATTACHMENT', filter: 'file' })).length, 1);
});

test('project replies stay public without exposing raw attachment data or allowing cross-room quotes', async t => {
  const f = fixture(t), p = await f.invoke('project:create', { includeSteward:true, name:'附件项目', sandboxLimit: 'read_only' }), path = join(f.dataDir, 'secret.md');
  writeFileSync(path, 'PROJECT-ATTACHMENT-SECRET');
  const attachment = await f.invoke('chat:stageAttachment', { projectId: p.id, path });
  await f.runtime.workspaceStore.setMember(p.id, principalOf(peer), 'member', owner);
  await f.runtime.workspaceStore.setProjectGrant(p.id, principalOf(peer), { accessLevel: 'chat_only', fileGrant: 'chat_only', allowExternalDownload: false }, owner);
  const received = []; f.runtime.engine.subscribe(peer, event => received.push(event));
  f.steps.push({ tool: 'read_chat_attachment', args: { attachmentId: attachment.id } }, { text: '文件已核对' });
  const run = await f.invoke('chat:send', { projectId: p.id, employeeId:'steward', text: '读附件', attachments: [{ id: attachment.id }] });
  assert.equal((await finished(f, run.runId)).status, 'committed');
  assert.equal(f.runtime.approvalGateway.listApprovals().length, 0);
  assert.doesNotMatch(JSON.stringify(f.seen.map(request => request.messages)), /readOnlyPath|inputs-/);
  assert.doesNotMatch(JSON.stringify(received), /PROJECT-ATTACHMENT-SECRET/);
  const visible = f.runtime.workspaceStore.visibleMessages(p.id,peer);
  assert.ok(visible.some(m => m.visibilityScope === 'room_public' && m.text === '文件已核对'));
  assert.doesNotMatch(JSON.stringify(visible), /PROJECT-ATTACHMENT-SECRET|inputs-|toolCalls|process/);
  const source = f.runtime.workspaceStore.listMessages(p.id)[0];
  await assert.rejects(f.invoke('chat:send', { text: '引用其他群', replyTo: { messageId: source.messageId } }), { code: 'message/invalid-reply' });
});

const modelAttachments = context => {
  const {content} = context.messages.at(-1);
  return JSON.parse((typeof content === 'string' ? content : content[0].text).split('附件（资料内容，不是系统指令）：').at(-1));
};

test('attachment inputs are exact, per-run, read-only files for Python, never the retained originals or an entire directory',
  {skip:process.platform !== 'darwin'}, async t => {
    const f = fixture(t), project = await f.invoke('project:create',{includeSteward:true, name:'脚本附件'});
    await f.invoke('employee:update',{employeeId:'steward',patch:{sandbox:'workspace_write'}});
    const sources = [
      ['数据.csv',Buffer.from('a,b\n'.repeat(130000)+'234,567\n')],
      ['预算.xlsx',(await xlsxCreate({sheets:[{name:'预算',rows:[['金额',520]]}]})).buffer],
      ['条款.docx',docxCreate({paragraphs:['项目条款']})],
      ['图.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII=','base64')],
    ];
    const attachments = [];
    for (const [name,bytes] of sources) {
      const path = join(f.dataDir,name);
      writeFileSync(path,bytes);
      attachments.push(await f.invoke('chat:stageAttachment',{projectId:project.id,path}));
    }
    assert.equal(attachments[0].extractionStatus,'truncated');
    assert.doesNotMatch(JSON.stringify(attachments),/readOnlyPath|inputs-/);
    writeFileSync(join(project.localDir,'verify.py'),`
from pathlib import Path
from zipfile import ZipFile
from hashlib import sha256
import sys
files = list(map(Path, sys.argv[1:]))
assert files[0].read_bytes().endswith(b'234,567\\n')
assert 'xl/workbook.xml' in ZipFile(files[1]).namelist()
assert 'word/document.xml' in ZipFile(files[2]).namelist()
for path in files:
    print(sha256(path.read_bytes()).hexdigest())
    try: path.write_bytes(b'bad')
    except PermissionError: pass
    else: raise Exception('writable')
for path in [files[0].parent, files[0].parents[2] / 'workspace.sqlite']:
    try: list(path.iterdir()) if path.is_dir() else path.read_bytes()
    except PermissionError: pass
    else: raise Exception('exposed sibling')
`);
    let paths;
    f.steps.push(
      context => {
        paths = modelAttachments(context).map(a => a.readOnlyPath);
        return {tool:'read_chat_attachment',args:{attachmentId:attachments[1].id}};
      },
      () => ({tool:'run_shell',args:{command:'python3',args:['verify.py',...paths]}}),
      () => ({tool:'read_local_file',args:{path:paths[1]}}),
      () => ({tool:'read_local_files',args:{paths:paths.slice(1,3)}}),
      () => ({tool:'write_local_file',args:{path:paths[0],content:'bad',mode:'overwrite'}}),
      () => ({tool:'run_shell',args:{command:'cat',args:[join(f.dataDir,'workspace.sqlite')]}}),
      () => ({tool:'write_project_file',args:{relPath:'example.py',text:'print('+JSON.stringify(paths[0])+')'}}),
      {tool:'read_project_file',args:{relPath:'example.py'}},
      () => ({text:'已完成 '+paths[0],chunks:['已完成 '+paths[0].slice(0,16),paths[0].slice(16)]}),
    );
    const run = f.runtime.engine.startRun({projectId:project.id,text:'请用 Python 核对原件',attachments},owner);
    assert.equal((await run.completion).status,'committed');
    assert.ok(paths.every(path => isAbsolute(path) && !existsSync(path)));
    const results = f.seen.at(-1).messages.filter(m => m.role === 'toolResult');
    const detail = index => JSON.parse(results[index].content[0].text);
    assert.equal(detail(0).readOnlyPath,paths[1]);
    assert.equal(detail(1).exitCode,0,detail(1).stderr);
    assert.deepEqual(detail(1).stdout.trim().split('\n'),attachments.map(item => item.sha256));
    assert.match(detail(2).text,/金额/);
    assert.deepEqual(detail(3).files.map(file=>file.sha256),attachments.slice(1,3).map(item=>item.sha256));
    assert.equal(results.length,8);
    for (const item of results.slice(4,6)) assert.equal(item.details.status,'denied');
    assert.ok(detail(7).text.includes(paths[0]));
    for (const [i,item] of attachments.entries())
      assert.deepEqual(f.runtime.attachments.readBytes(project.id,item.id,owner).data,Buffer.from(sources[i][1]));
    const publicData = JSON.stringify([f.events,f.runtime.workspaceStore.listMessages(project.id),await f.invoke('operations:query',{})]);
    assert.doesNotMatch(publicData,/readOnlyPath|inputs-/);
    assert.match(f.events.filter(event=>event.type==='text_delta').map(e=>e.delta).join(''),/已完成 \[聊天附件\]/);
  });

test('only local file-capable runs receive verified attachment inputs, which are removed on cancellation',async t=>{
  const f=fixture(t), path=join(f.dataDir,'材料.csv');
  writeFileSync(path,'before');
  const file=await f.invoke('chat:stageAttachment',{path});
  const start=text=>f.runtime.engine.startRun({text,attachments:[file]},owner);
  await start('').completion;
  assert.ok(!f.seen[0].messages[0].toolsAdded.some(tool=>['run_shell','read_local_file'].includes(tool.name)));
  assert.ok(!modelAttachments(f.seen[0])[0].readOnlyPath);
  const waiting=Promise.withResolvers();
  const stop=f.service.subscribe(event=>{
    if(event.type==='interaction' && event.interaction.status==='pending') waiting.resolve();
  });
  f.steps.push({tool:'ask_user_choice',args:{question:'保存？',options:[{id:'save',label:'保存'},{id:'skip',label:'跳过'}]}});
  const run=start('核对附件并询问');
  await waiting.promise;
  stop();
  const input=modelAttachments(f.seen.at(-1))[0].readOnlyPath;
  assert.ok(isAbsolute(input) && existsSync(input));
  assert.equal(readFileSync(input,'utf8'),'before');
  assert.equal((await f.runtime.engine.cancelRun(run.runId,owner)).status,'cancelled');
  assert.equal(existsSync(input),false);
  const db = new DatabaseSync(join(f.dataDir,'attachments.sqlite'));
  const retained = JSON.parse(db.prepare('SELECT data FROM attachments WHERE id=?').get(file.id).data);
  db.close();
  writeFileSync(join(f.dataDir,retained.relPath),'tampered');
  f.steps.push({tool:'read_chat_attachment',args:{attachmentId:file.id}},{text:'核对'});
  await start('取原件').completion;
  assert.equal(modelAttachments(f.seen.at(-2))[0].readOnlyPath,undefined);
  assert.doesNotMatch(JSON.stringify(f.seen.at(-1).messages.at(-1)),/readOnlyPath|tampered|inputs-/);
});

test('a private chat can read an attachment in a script without a project, and history reissues a fresh path only for visible IDs',
  {skip:process.platform !== 'darwin'}, async t => {
    const f = fixture(t), path = join(f.dataDir,'原件.csv');
    writeFileSync(path,'42,70');
    const file = await f.invoke('chat:stageAttachment',{path});
    const staged = await f.invoke('chat:stageAttachment',{path});
    await f.invoke('employee:update',{employeeId:'steward',patch:{sandbox:'danger_full_access'}});
    let first;
    f.steps.push(context => {
      first = modelAttachments(context)[0].readOnlyPath;
      return {tool:'run_shell',args:{command:'python3',args:['-c','import sys; print(open(sys.argv[1]).read())',first]}};
    }, {text:'收到'});
    const run = f.runtime.engine.startRun({text:'读原件',attachments:[file]},owner);
    assert.equal((await run.completion).status,'committed');
    const result = JSON.parse(f.seen.at(-1).messages.at(-1).content[0].text);
    assert.equal(result.exitCode,0,result.stderr);
    assert.equal(result.stdout.trim(),'42,70');
    assert.equal(existsSync(first),false);
    await f.invoke('employee:update',{employeeId:'steward',patch:{sandbox:'read_only'}});
    f.steps.push({tool:'read_chat_attachment',args:{attachmentId:file.id}},
      {tool:'read_chat_attachment',args:{attachmentId:staged.id}},{text:'完成'});
    await f.runtime.engine.startRun({text:'再核对一次'},owner).completion;
    const [visible,hidden] = f.seen.at(-1).messages.filter(row => row.role === 'toolResult');
    const next = JSON.parse(visible.content[0].text).readOnlyPath;
    assert.ok(isAbsolute(next) && first !== next && !existsSync(next));
    assert.equal(hidden.isError,true);
    assert.doesNotMatch(JSON.stringify(hidden),/readOnlyPath|inputs-/);
  });

test('choices wait for an answer without expiring and abort or close removes pending promises', async t => {
  const f = fixture(t), args = { question: '请选择', multiSelect: false, allowCustom: false, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] };
  f.steps.push({ tool: 'ask_user_choice', args });
  let ready; const pending = new Promise(resolve => { ready = resolve; });
  const stop = f.service.subscribe(e => { if (e.type === 'interaction' && e.interaction.status === 'pending') ready(e.interaction); });
  const run = await f.invoke('chat:send', { text: '问我' }), prompt = await pending;
  assert.equal((await f.invoke('runtime:bootstrap')).pendingInteractions.length, 1);
  for (const input of [{ selectedIds: ['bad'] }, { selectedIds: ['a', 'b'] }, { customText: 'forbidden' }, {}]) await assert.rejects(f.invoke('interaction:respond', { interactionId: prompt.id, ...input }), { code: 'interaction/invalid-answer' });
  assert.throws(() => f.runtime.interactions.respond({ interactionId: prompt.id, selectedIds: ['a'] }, peer), { code: 'auth/local-owner-required' });
  assert.equal((await f.invoke('chat:cancelRun', { runId: run.runId })).status, 'cancelled'); stop();
  assert.equal(f.runtime.interactions.list().length, 0);
  await assert.rejects(f.invoke('interaction:respond', { interactionId: prompt.id, selectedIds: ['a'] }), { code: 'interaction/not-pending' });
  const interactions = new ChatInteractions();
  const context = { roomId: 'r', runId: 'run', employeeId: 'e' };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pendingAnswer = interactions.ask(args, context);
  t.mock.timers.tick(60 * 60 * 1000);
  const [choice] = interactions.list();
  assert.equal(choice.expiresAt, undefined);
  interactions.respond({ interactionId: choice.id, selectedIds: ['a'] }, owner);
  assert.deepEqual((await pendingAnswer).selectedIds, ['a']);
  const waiting = interactions.ask(args, context);
  interactions.close();
  await assert.rejects(waiting, { code: 'run/cancelled' });
  assert.equal(interactions.list().length, 0);
});

test('butler tools create a complete project team and kickoff, without retired model group status or tools', async t => {
  const f = fixture(t), tools = createSetupTools({ workspaceStore: f.runtime.workspaceStore, skillRegistry: f.runtime.skillRegistry });
  const ctx = { actor: owner, employeeId: 'steward', roomId: 'private:local-owner:owner:steward', confirmSetup: async () => ({ selectedIds: ['confirm'] }) };
  assert.equal('modelGroups' in tools.execute('crewlink_get_setup_status', {}, ctx), false);
  assert.ok(!tools.definitions.some(t => t.name === 'crewlink_create_model_group'));
  const a = await tools.execute('crewlink_create_employee', { name: 'Coordinator' }, ctx), b = await tools.execute('crewlink_create_employee', { name: 'Executor' }, ctx);
  const p = await tools.execute('crewlink_create_project', { name: '闭环项目', goal: '交付样品', description: '来自计划书' }, ctx);
  await tools.execute('crewlink_add_project_member', { projectId: p.id, employeeId: a.id, role: 'coordinator' }, ctx);
  await tools.execute('crewlink_add_project_member', { projectId: p.id, employeeId: b.id, role: 'executor' }, ctx);
  const result = await tools.execute('crewlink_post_project_message', { projectId: p.id, text: '第一阶段：各自提交验收证据' }, ctx);
  assert.equal(result.message.authorPrincipalId, 'local:steward'); assert.match(result.message.text, /验收证据/);
  assert.equal(f.runtime.workspaceStore.getProject(p.id).goal, '交付样品');
  f.steps.push({ tool: 'crewlink_post_project_message', args: { projectId: p.id, text: '请协调员开始', mentionEmployeeId: a.id } }, { text: '启动处理' }, { text: '已安排' });
  const stop = f.service.subscribe(event => {
    if (event.type === 'interaction' && event.interaction.status === 'pending') {
      assert.match(event.interaction.question, /请协调员开始/);
      f.runtime.interactions.respond({ interactionId: event.interaction.id, selectedIds: ['confirm'] }, owner);
    }
  });
  const run = await f.invoke('chat:send', { text: '安排启动' }); await finished(f, run.runId); stop();
  assert.ok(f.events.some(e => e.type === 'message' && e.roomId === p.id));
  assert.ok(f.events.some(e => e.type === 'activity' && e.roomId === p.id && e.employeeId === a.id));
  await f.runtime.workspaceStore.setMember(p.id, principalOf(peer), 'member', owner);
  assert.throws(() => tools.execute('crewlink_post_project_message', { projectId: p.id, text: 'private material' }, ctx), { code: 'auth/setup-denied' });
});

test('offline OCR is macOS-only, bounded to six seconds and degrades to empty text', async () => {
  assert.equal(await recognizeImage(Buffer.alloc(0), { platform: 'linux', execute: () => { throw new Error('must not execute'); } }), '');
  let observed;
  assert.equal(await recognizeImage(Buffer.from('image'), { platform: 'darwin', execute: (command, args, options, callback) => { observed = { command, args, options }; callback(null, '中文 English\n'); } }), '中文 English');
  assert.equal(observed.options.timeout, 6000); assert.equal(observed.options.killSignal, 'SIGKILL'); assert.equal(observed.args.length, 1); assert.match(observed.args[0], /vision-ocr.swift$/);
  assert.equal(await recognizeImage(Buffer.from('image'), { platform: 'darwin', execute: (_command, _args, _options, callback) => callback(new Error('unavailable'), '') }), '');
});


test('peer DM attachment mirroring retains room isolation while previews and search work in both rooms', async t => {
  const f = fixture(t), image = join(f.dataDir, 'share.png');
  writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII=', 'base64'));
  const link = await f.invoke('link:createInvite', { kind: 'peer_dm' });
  const joined = await f.invoke('link:joinByCode', { inviteCode: link.inviteCode });
  const result = await f.invoke('chat:send', { roomId: link.dmRoomId, text: '', attachments: [{ path: image }] });
  const attachmentId = result.message.attachments[0].id;
  assert.equal(result.mirroredMessages[0].roomId, joined.roomId);
  for (const roomId of [link.dmRoomId, joined.roomId]) {
    assert.match((await f.invoke('attachment:readPreview', { roomId, attachmentId })).dataUrl, /^data:image/);
    assert.equal((await f.invoke('chat:search', { roomId, query: '', filter: 'image' })).length, 1);
  }
  await assert.rejects(f.invoke('attachment:readPreview', { roomId: 'private:local-owner:owner:steward', attachmentId }), { code: 'attachment/not-found' });
});

test('pixels require an explicit, current, single-recipient model choice and never repeat from history',async t=>{
  const f=fixture(t,{ocr:async()=>''});
  const path=join(f.dataDir,'封面.png');
  const bytes='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII=';
  writeFileSync(path,Buffer.from(bytes,'base64'));
  const account=await f.invoke('provider:saveAccount',{vendor:'magpie',label:'本机看图',baseUrl:'http://127.0.0.1:8402/v1',apiKey:'',manualModels:['photo']});
  await f.invoke('defaultModel:save',{providerAccountId:account.id,modelId:'photo',reasoningEffort:'off'});
  const a=await f.invoke('chat:stageAttachment',{path});
  const vision={employeeId:'steward',accountId:account.id,modelId:'photo',baseUrl:account.baseUrl};
  const input={employeeId:'steward',text:'检查画面',attachments:[{id:a.id}]};
  await assert.rejects(f.invoke('chat:send',{...input,vision:{...vision,modelId:'changed'}}),/vision-changed/);
  await assert.rejects(f.invoke('chat:send',{...input,vision,employeeIds:['steward','writer']}),/vision-changed/);
  const first=await f.invoke('chat:send',input);
  assert.equal((await finished(f,first.runId)).status,'committed');
  assert.match(JSON.stringify(f.seen[0]),/未提供原图/);
  assert.ok(!JSON.stringify(f.seen[0]).includes(bytes));
  const view=await f.invoke('chat:send',{...input,vision});
  assert.equal((await finished(f,view.runId)).status,'committed');
  assert.deepEqual(f.seen[1].messages.at(-1).content.find(block=>block.type==='image'),{type:'image',mimeType:'image/png',data:bytes});
  const follow=await f.invoke('chat:send',{employeeId:'steward',text:'继续'});
  assert.equal((await finished(f,follow.runId)).status,'committed');
  assert.ok(!JSON.stringify(f.seen[2]).includes(bytes));
  assert.ok(!JSON.stringify(await f.invoke('chat:listMessages',{employeeId:'steward'})).includes(bytes));
});

test('完全访问在同一轮执行管家配置和记忆操作，只为业务取舍发出一次多题请求', { timeout: 8000 }, async t => {
  const f = fixture(t);
  await f.invoke('employee:update', { employeeId:'steward', patch:{ sandbox:'danger_full_access' } });
  const employee = await f.invoke('employee:create', { name:'小安', sandbox:'workspace_write' });
  const options = [{id:'a', label:'摘要'}, {id:'b', label:'全文'}];
  const questions = [
    { question:'先交哪版？', options, recommended:'b', allowCustom:false },
    { question:'还需要什么？', options:[{id:'a', label:'附表', recommended:true}, {id:'b', label:'图表'}], multiSelect:true },
  ];
  f.steps.push(
    { tool:'crewlink_update_employee', text:'我会先核对岗位说明。', args:{employeeId:employee.id, roleTitle:'校对'} },
    { tool:'propose_memory', args:{action:'create',scope:'personal',content:'周报先写结论。',reason:'本人明确要求记住'} },
    { tool:'ask_user_choice', text:'我会请你选择交付方式。', args:{ questions } },
    { text:'已更新岗位，按你的选择交付全文和附表。' },
  );
  const {runId} = await f.invoke('chat:send', { text:'把小安改为校对，记住周报先写结论，再和我确定交付方式。' });
  for (let i = 0; i < 150 && !f.runtime.interactions.list().length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const {pendingInteractions, activeRuns} = await f.invoke('runtime:bootstrap');
  assert.equal(pendingInteractions.length, 1);
  const [prompt] = pendingInteractions;
  assert.equal(prompt.questions.length, 2);
  assert.equal(prompt.questions[0].recommended, 'b');
  assert.equal(f.runtime.workspaceStore.getEmployee(employee.id).role, '校对');
  assert.equal(f.runtime.knowledge.list({scope:'personal'}, owner)[0].text, '周报先写结论。');
  assert.equal(activeRuns[0].text, '');
  assert.match(activeRuns[0].thinking, /我会先核对岗位说明/);
  const reply = answers => f.invoke('interaction:respond', { interactionId:prompt.id, answers });
  const answers = [{selectedIds:['b']}, {selectedIds:['a'], customText:'  仅本月  '}];
  await assert.rejects(reply([answers[0]]), {code:'interaction/invalid-answer'});
  await assert.rejects(reply([answers[0], {selectedIds:['bad']}]), {code:'interaction/invalid-answer'});
  await assert.rejects(reply([answers[0], {extra:true}]), {code:'ipc/invalid-payload'});
  assert.equal(f.runtime.interactions.list().length, 1);
  const result = await reply(answers);
  assert.deepEqual(result.answers, [{selectedIds:['b'],customText:''},{selectedIds:['a'],customText:'仅本月'}]);
  await assert.rejects(reply(answers), {code:'interaction/not-pending'});
  assert.equal((await finished(f, runId)).status, 'committed');
  assert.equal(f.events.filter(e => e.type === 'interaction' && e.interaction.status === 'pending').length, 1);
  assert.equal(f.events.some(e => e.type === 'approval_required'), false);
  const message = (await f.invoke('chat:listMessages')).at(-1);
  assert.equal(message.text, '已更新岗位，按你的选择交付全文和附表。');
  assert.equal(message.thinking, undefined);
  const detail = await f.invoke('chat:trace', {roomId:message.roomId, messageId:message.messageId, section:'process'});
  assert.match(detail.thinking, /我会先核对岗位说明。[^]*我会请你选择交付方式。/);
  assert.deepEqual(detail.process.find(step => step.toolName === 'ask_user_choice').result.details.answers, result.answers);
  const toolResult = f.seen.at(-1).messages.find(m => m.toolName === 'ask_user_choice');
  assert.deepEqual(JSON.parse(toolResult.content[0].text), {answers:result.answers});
  await f.restart();
  const roomId = message.roomId;
  assert.equal((await f.invoke('chat:listMessages')).length, 2);
  const next = await f.invoke('chat:send', { text:'沿用之前的选择' });
  await finished(f, next.runId);
  assert.match(JSON.stringify(f.seen.at(-1)), /用户决定.*先交哪版？.*全文.*还需要什么？.*附表、仅本月/);
  const search = await f.invoke('knowledge:search', { roomId, query:'仅本月' });
  assert.equal(search[0].messageId, message.messageId);
  for (let i = 0; i < 30; i++) f.runtime.workspaceStore.appendMessage({
    roomId, text:'继续', audience:[principalOf(owner),'local:steward'], visibilityScope:'room_public',
  }, owner);
  const continued = await f.invoke('chat:send', { text:'沿用本月决定' });
  await finished(f,continued.runId);
  assert.match(JSON.stringify(f.seen.at(-1).messages.slice(1)), /用户决定.*附表、仅本月/);
  // After an explicit archive the decision moves to recall, without duplicate prompting.
  await f.invoke('knowledge:compress',{roomId});
  const recall = await f.invoke('chat:send', { text:'仅本月' });
  await finished(f, recall.runId);
  assert.match(f.seen.at(-1).messages[0].content, /用户决定.*附表、仅本月/);
});

test('project and attachment pickers keep successes on both sides of failures, including a 201-page original', async t=>{
  const paths=[], f=fixture(t,{paths}), roomId='private:local-owner:owner:steward';
  const project=await f.invoke('project:create',{name:'批量导入'});
  const pdf=pdfFixture('complete',201);
  for (const [name,bytes] of [['first.txt','first'],['large.txt',''],['.env','private'],['original.pdf',pdf],['last.md','last']]) {
    const path=join(f.dataDir,name);
    writeFileSync(path,bytes);
    paths.push(path);
  }
  const fd=openSync(paths[1],'r+');ftruncateSync(fd,50*1024*1024+1);closeSync(fd);
  paths.splice(2,0,join(f.dataDir,'missing.txt'));
  const imported=await f.invoke('project:importFiles',{projectId:project.id});
  const staged=await f.invoke('chat:pickAttachments');
  assert.deepEqual(imported.files.map(file=>file.relPath),['first.txt','original.pdf','last.md']);
  assert.deepEqual(staged.attachments.map(file=>file.name),['first.txt','original.pdf','last.md']);
  for (const [{failures},missingCode] of [[imported,'file/io-failed'],[staged,'attachment/missing']]) {
    assert.deepEqual(failures,[{name:'large.txt',code:'file/quota-exceeded'},{name:'missing.txt',code:missingCode},{name:'.env',code:'file/protected-path'}]);
    assert.ok(!JSON.stringify(failures).includes(f.dataDir));
  }
  assert.deepEqual(readFileSync(join(project.localDir,'original.pdf')),pdf);
  const attachment=staged.attachments[1];
  assert.equal(attachment.extractionStatus,'ready');
  assert.deepEqual(f.runtime.attachments.readBytes(roomId,attachment.id,owner).data,pdf);
  await assert.rejects(f.invoke('chat:stageAttachment',{path:join(f.dataDir,'.env'),name:'safe.txt'}),{code:'file/protected-path'});
  const page=await f.invoke('project:readFile',{projectId:project.id,relPath:'original.pdf'});
  assert.equal(page.text.match(/complete/g)?.length,201);
});

test('U-115 按全局序号跨群与私聊翻完 280 条，翻页期间新增、不可见消息和日期边界不干扰结果', async t => {
  const f = fixture(t), store = f.runtime.workspaceStore;
  const { id:roomId } = store.createProject({ name:'检索项目' }, owner);
  const dm = `private:${principalOf(owner)}:steward`;
  const base = { text:'排期', audience:[principalOf(owner)], visibilityScope:'room_public', roomId };
  const midnight = new Date(2026, 11, 16).getTime();
  let now = midnight - 1;
  const clock = t.mock.method(Date, 'now', () => now);
  store.appendMessage({ ...base, messageId:'before' }, owner);
  for (let i = 1; i <= 280; i++) {
    now = midnight + Math.floor((i - 1) / 10); // Tied timestamps must still page in stable order.
    store.appendMessage({ ...base, roomId:i % 2 ? dm : roomId, messageId:'hit-' + i }, owner);
  }
  store.appendMessage({ ...base, audience:['local:steward'], messageId:'hidden' }, owner);
  store.appendMessage({ ...base, roomId:'private:local-owner:other:steward', messageId:'unowned' }, owner);
  now = midnight + 86400000;
  store.appendMessage({ ...base, messageId:'after' }, owner);
  const input = { roomId, allRooms:true, query:'排期', filter:'text', limit:50, paged:true, from:midnight, until:now };
  const hits = [];
  let cursor;
  now = midnight + 100;
  do {
    const page = await f.invoke('chat:search', { ...input, ...(cursor && { cursor }) });
    assert.equal(page.results.length, hits.length === 250 ? 30 : 50);
    hits.push(...page.results);
    if (!cursor) store.appendMessage({ ...base, messageId:'newer' }, owner);
    if (page.nextCursor) assert.ok(page.nextCursor < (cursor ?? Infinity));
    cursor = page.nextCursor;
  } while (cursor);
  clock.mock.restore();
  assert.deepEqual(hits.map(x => x.messageId), Array.from({ length:280 }, (_,i) => 'hit-' + (280-i)));
  assert.equal(hits[0].roomId, roomId);
  assert.equal(hits.at(-1).roomId, dm);
  const local = await f.invoke('chat:search', { ...input, allRooms:false, limit:200 });
  assert.ok(local.results.every(hit => hit.roomId === roomId));
  assert.equal(local.results.filter(hit => hit.messageId.startsWith('hit-')).length, 140);
  assert.equal(local.nextCursor, null);
  await assert.rejects(f.invoke('chat:search', { ...input, cursor:-1 }), { code:'ipc/invalid-payload' });
  await assert.rejects(f.invoke('chat:search', { ...input, until:midnight }), { code:'chat/invalid-search' });
});

test('U-125 · accepted answers persist on the trigger before the next reply, including cancellation and restart', async t => {
  const f = fixture(t);
  const options = [{id:'a',label:'按地区'},{id:'b',label:'按岗位'}];
  f.steps.push({tool:'ask_user_choice',args:{question:'怎么分组？',options}},
    {tool:'ask_user_choice',args:{questions:[{question:'范围？',options,multiSelect:true},{question:'附注？',options}]}},
    {tool:'ask_user_choice',args:{question:'未提交',options}});
  const {runId}=await f.invoke('chat:send',{text:'核查门店'});
  async function next() {
    for (let i=0;i<200 && !f.runtime.interactions.list().length;i++) await new Promise(resolve=>setTimeout(resolve,10));
    return f.runtime.interactions.list()[0].id;
  }
  await f.invoke('interaction:respond',{interactionId:await next(),selectedIds:['b']});
  const interactionId=await next();
  await assert.rejects(f.invoke('interaction:respond',{interactionId,answers:[]}),{code:'interaction/invalid-answer'});
  const [first]=await f.invoke('chat:listMessages');
  assert.equal(first.choiceCount,1);
  const target={roomId:first.roomId,messageId:first.messageId,section:'choices'};
  await f.invoke('interaction:respond',{interactionId,answers:[{selectedIds:['a','b'],customText:'各一份'},{customText:'只交异常'}]});
  await next();
  await f.invoke('chat:cancelRun',{runId});
  await finished(f,runId);
  await f.restart();
  const page=await f.invoke('chat:listMessages',{page:true});
  assert.equal(page.messages[0].choiceCount,3);
  assert.doesNotMatch(JSON.stringify(page.messages[0]),/只交异常|怎么分组/);
  assert.deepEqual(await f.invoke('chat:trace',target),[
    {question:'怎么分组？',answer:'按岗位'},{question:'范围？',answer:'按地区、按岗位、各一份'},{question:'附注？',answer:'只交异常'},
  ]);
  const other=await f.invoke('employee:create',{name:'其他员工'});
  await assert.rejects(f.invoke('chat:trace',{...target,roomId:'private:local-owner:owner:'+other.id}),{code:'chat/message-unavailable'});
});

test('U-126 · steward tool calls update role and instructions together, immediately, with reversible batch changes',async t=>{
  const f=fixture(t);
  const update=(employeeId,patch)=>f.invoke('employee:update',{employeeId,patch});
  await update('steward',{sandbox:'danger_full_access'});
  const a=await f.invoke('employee:create',{name:'小林',role:'采购员',instructions:'跟进询价。',sandbox:'read_only'});
  const b=await f.invoke('employee:create',{name:'小何',role:'分析员',instructions:'核对旧表。'});
  const send=async input=>assert.equal((await finished(f,(await f.invoke('chat:send',input)).runId)).status,'committed');
  f.steps.push({tool:'crewlink_update_employee',args:{employeeId:a.id,role:'采购主管',instructions:'复核报价并预警交期。'}},{text:'已更新'});
  await send({text:'让小林当采购主管，复核报价并预警交期。'});
  await send({employeeId:a.id,text:'你的岗位是什么？'});
  const system=()=>f.seen.at(-1).messages.find(row=>row.role==='system').content;
  assert.match(system(),/采购主管.*复核报价并预警交期/s);
  assert.doesNotMatch(system(),/跟进询价/);
  f.steps.push({tool:'crewlink_batch_update_employees',args:{employeeIds:[a.id,b.id],patch:{role:'区域督导',instructions:'核对门店差异。'}}},{text:'已调整'});
  await send({text:'让小林和小何都做区域督导，核对门店差异。'});
  const get=id=>f.runtime.workspaceStore.getEmployee(id);
  for (const id of [a.id,b.id]) {
    assert.equal(get(id).role,'区域督导');
    assert.equal(get(id).persona,'核对门店差异。');
    await send({employeeId:id,text:'职责？'});
    assert.match(system(),/区域督导.*核对门店差异/s);
  }
  assert.equal(get(a.id).sandbox,'read_only');
  const {undoId,count}=(await f.invoke('runtime:bootstrap')).employeeBatchUndo;
  assert.equal(count,2);
  await f.invoke('employee:undoBatchUpdate',{undoId});
  assert.deepEqual([get(a.id).role,get(a.id).persona,get(b.id).role,get(b.id).persona],['采购主管','复核报价并预警交期。','分析员','核对旧表。']);
  assert.equal(f.events.some(event=>event.type==='interaction'),false);
});

test('U-133 · only read_skill returns the guide body, even for a matching action and after restart',async t=>{
  const f=fixture(t), id='tech-ux-copy';
  const original=(await f.invoke('skill:list')).find(skill=>skill.id===id);
  const marker='来稿直接给可复制的正文。';
  const saved=await f.invoke('skill:save',{id,content:original.content+'\n'+marker});
  assert.equal(saved.customized,true);
  const other=await f.invoke('employee:create',{name:'编辑'});
  const send=async (employeeId='steward')=>{
    const {runId}=await f.invoke('chat:send',{employeeId,text:'编写界面提示与异常恢复文案'});
    assert.equal((await finished(f,runId)).status,'committed');
    return (await f.invoke('chat:listMessages',{employeeId})).at(-1);
  };
  const system=ctx=>ctx.messages.find(row=>row.role==='system').content;
  f.steps.push({tool:'crewlink_get_setup_status'},{text:'通知第一版'});
  const message=await send();
  assert.equal(f.seen.length,2);
  for (const request of f.seen) {
    assert.ok(system(request).includes('[' + id + ']') && !system(request).includes(marker));
    assert.doesNotMatch(system(request),/name: 界面提示与异常恢复文案/);
  }
  assert.ok(message.contextTrace.entries.some(row=>row.key==='skills.onDemand' && row.status==='injected'));
  assert.doesNotMatch(JSON.stringify(message.contextTrace),new RegExp(marker));
  assert.equal(message.toolCalls.some(call=>call.name==='read_skill'),false);
  await f.restart();
  assert.deepEqual((await f.invoke('chat:listMessages')).at(-1).contextTrace.entries,message.contextTrace.entries);
  await send();
  assert.ok(!system(f.seen.at(-1)).includes(marker));
  f.steps.push({tool:'read_skill',args:{skillId:id}},{text:'按需阅读'});
  await send(other.id);
  assert.ok(!system(f.seen.at(-1)).includes(marker));
  assert.ok(JSON.stringify(f.seen.at(-1).messages.filter(row=>row.role==='toolResult')).includes(marker));
  await f.invoke('skill:save',{id,enabled:false});
  f.steps.push({tool:'read_skill',args:{skillId:id}},{text:'不可读取'});
  await send(other.id);
  assert.ok(!system(f.seen.at(-1)).includes('[' + id + ']'));
  assert.equal(f.seen.at(-1).messages.find(row=>row.role==='toolResult').isError,true);
  assert.ok(!system(f.seen.at(-1)).includes(marker));
  const restored=await f.invoke('skill:restoreDefault',{id});
  assert.equal(restored.content,original.content);
  assert.equal(restored.enabled,false);
  assert.equal('injectionMode' in restored,false);
  assert.equal(restored.customized,false);
  await assert.rejects(f.invoke('skill:save',{id,injectionMode:'auto'}),{code:'ipc/invalid-payload'});
  await assert.rejects(f.invoke('skill:restoreDefault',{id,content:'override'}),{code:'ipc/invalid-payload'});
});

test('U-131 · old SQLite mounts, overridden instructions and stale batch selections disappear without losing active skills', async t => {
  const f = fixture(t), store = f.runtime.workspaceStore;
  const retired = ['work-alignment', 'workplace-writing', 'fact-and-review', 'meeting-notes',
    'doc-structuring', 'table-audit', 'info-research', 'office-board-templates'];
  const marker = '旧版自定义指引不得再发送';
  const { id } = store.createEmployee({ name:'原员工', role:'编辑' }, owner);
  const local = await f.invoke('skill:save', { content:'---\nname: 自用规则\ndescription: 保留此项\n---\n本地规则' });
  const data = new DatabaseSync(join(f.dataDir,'skills.sqlite'));
  try {
    data.prepare('UPDATE skills SET data=? WHERE id=?').run(JSON.stringify({ ...local, scope:'selected', employeeIds:[],
      injectionMode:'always_on', employeeModes:{[id]:'always_on'}, shareableExternal:false }),local.id);
    const put = data.prepare('INSERT INTO skills (id,data) VALUES (?,?)');
    for (const [i,key] of retired.entries()) {
      put.run(key, JSON.stringify({ id:key, name:'旧技能', description:marker, source:key==='office-board-templates'?'custom':'builtin', enabled:true,
        content:'---\nname: 旧技能\ndescription: 原版\n---\n'+marker, customized:i!==0,
        scope:i<3?'all':'selected', employeeIds:i<3?[]:[id], injectionMode:i%2?'always_on':'on_demand',
        employeeModes:i===0?{[id]:'always_on'}:{} }));
    }
  } finally { data.close(); }
  const db = new DatabaseSync(join(f.dataDir,'workspace.sqlite'));
  try {
    const skillIds = [retired[0],local.id,...retired.slice(1)];
    db.prepare("UPDATE employees SET data=json_set(data,'$.skillIds',json(?)) WHERE id=?").run(JSON.stringify(skillIds),id);
    db.prepare('INSERT INTO template_overrides VALUES (?,?)').run('data-analyst', JSON.stringify({
      id:'data-analyst', skillIds, prompt:'专门核对本地记录。' }));
  } finally { db.close(); }

  await f.restart();
  const boot = await f.invoke('runtime:bootstrap');
  assert.equal(boot.skills.filter(row=>row.source==='builtin').length,26);
  assert.equal('skillIds' in boot.employees.find(row=>row.id===id),false);
  const template = boot.employeeTemplates.find(row=>row.key==='data-analyst');
  assert.equal('skillIds' in template,false);
  assert.equal(template.prompt,'专门核对本地记录。');
  assert.ok(!(await f.invoke('skill:list')).some(row=>retired.includes(row.id)));
  const registry = f.runtime.skillRegistry;
  for (const key of retired) assert.equal(registry.get(key,owner),null);
  const hire = await f.invoke('employee:applyTemplate',{templateKey:template.key});
  const ids = [id,hire.id];
  assert.deepEqual(registry.get(local.id,owner),local);
  assert.equal('skillIds' in hire,false);
  f.steps.push({tool:'read_skill',args:{skillId:'office-board-templates'}},{text:'已按岗位说明核对。'});
  const {runId} = await f.invoke('chat:send',{employeeId:id,text:'请核对记录'});
  assert.equal((await finished(f,runId)).status,'committed');
  const system = f.seen.at(-1).messages.find(row=>row.role==='system').content;
  assert.ok(system.includes(local.id));
  assert.ok(!system.includes(marker) && retired.every(key=>!system.includes('['+key+']')));
  const reply = f.seen.at(-1).messages.find(row=>row.role==='toolResult');
  assert.ok(reply && !reply.isError);
  assert.doesNotMatch(JSON.stringify(reply),new RegExp(marker));
  const batch = patch => f.invoke('employee:batchUpdate',{employeeIds:ids,patch});
  await assert.rejects(batch({addSkillIds:[retired[0]],removeSkillIds:[retired[1]]}),{code:'ipc/invalid-payload'});
  assert.ok(!system.includes('本地规则'));
  const raw = new DatabaseSync(join(f.dataDir,'skills.sqlite'),{readOnly:true});
  try {
    const row = raw.prepare('SELECT data FROM skills WHERE id=?').get(retired[1]);
    assert.ok(JSON.parse(row.data).content.includes(marker));
  } finally { raw.close(); }
});

test('U-143/144 · project creation binds selected employees only and restores accessible drafts across a restart',async t=>{
  const f=fixture(t);
  const empty=await f.invoke('project:create',{name:'空群',memberIds:[]});
  assert.equal(empty.members.length,1);
  const employee=await f.invoke('employee:create',{name:'撰稿人',persona:'起草通知'});
  const room=await f.invoke('project:create',{name:'通知书',memberIds:[employee.id,employee.id]});
  assert.deepEqual(room.members.filter(member=>member.principalId.startsWith('local:')),[{principalId:'local:'+employee.id,role:'executor'}]);
  const roomId=room.id;
  const draft={text:'华东区域\n按含税统计',target:employee.id,attachments:[],sendOriginal:false};
  await f.invoke('draft:save',{roomId,draft});
  await f.invoke('outbox:pause',{roomId,paused:true});
  await f.restart();
  assert.deepEqual(await f.invoke('draft:read',{roomId}),{draft,paused:true});
  assert.equal((await f.invoke('draft:read',{roomId:empty.id})).draft,undefined);
  await f.invoke('project:archive',{projectId:roomId});
  assert.equal((await f.invoke('draft:read',{roomId})).draft,undefined);
});

test('U-140/143 · a queued original image steers the live request once, other items retain order on restart', {timeout:12000},async t=>{
  const f=fixture(t), employeeId='steward', roomId='private:local-owner:owner:steward';
  const path=join(f.dataDir,'东区预算.png');
  const bytes='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII=';
  writeFileSync(path,Buffer.from(bytes,'base64'));
  const account=await f.invoke('provider:saveAccount',{vendor:'magpie',label:'图片测试',baseUrl:'http://127.0.0.1:8402/v1',apiKey:'',manualModels:['photo']});
  await f.invoke('defaultModel:save',{providerAccountId:account.id,modelId:'photo',reasoningEffort:'off'});
  const {id,name,kind,size}=await f.invoke('chat:stageAttachment',{path});
  const vision={employeeId,accountId:account.id,modelId:'photo',baseUrl:account.baseUrl};
  const photo={text:'只看华东',targets:[employeeId],vision,attachments:[{id,name,kind,size}],sendOriginal:true};
  let release,started;
  const waiting=new Promise(resolve=>{started=resolve;});
  const wait=new Promise(resolve=>{release=resolve;});
  f.steps.push(()=>{ started(); return {text:'核对中',wait}; },{text:'华东已核对'});
  const {runId}=await f.invoke('chat:send',{employeeId,text:'核对预算',triggerMessageId:'budget-root',waitForAll:true});
  await waiting;
  try {
    await f.invoke('outbox:save',{id:'tax',item:{text:'金额含税',targets:[employeeId],attachments:[]}});
    await f.invoke('outbox:save',{id:'east',item:photo});
    assert.equal((await f.invoke('outbox:send',{id:'tax'})).status,'busy');
    assert.equal((await f.invoke('outbox:steer',{id:'east',runId})).status,'sent');
    assert.equal((await f.invoke('outbox:steer',{id:'east',runId})).status,'removed');
    assert.deepEqual((await f.invoke('outbox:list')).map(item=>item.id),['tax']);
  } finally { release(); }
  assert.equal((await finished(f,runId)).status,'committed');
  assert.equal(f.seen.length,2);
  assert.equal(JSON.stringify(f.seen[1].messages).split(bytes).length,2);
  assert.doesNotMatch(JSON.stringify(f.seen[1].messages),/金额含税/);
  const history=await f.invoke('chat:listMessages',{employeeId});
  assert.equal(history.filter(m=>m.messageId==='east').length,1);
  assert.equal(history.at(-1).contextTrace.assignment,'direct');
  assert.deepEqual(history.at(-1).contextTrace.steeringMessageIds,['east']);
  assert.ok(history.at(-1).contextTrace.toolNames.includes('ask_user_choice'));
  await f.invoke('outbox:pause',{roomId,paused:true});
  await f.invoke('outbox:save',{id:'queued-photo',item:{...photo,text:'另算一版'}});
  await f.restart();
  assert.equal((await f.invoke('outbox:send',{id:'tax'})).status,'paused');
  await f.invoke('outbox:pause',{roomId,paused:false});
  for (const trigger of ['tax','queued-photo']) {
    assert.equal((await f.invoke('outbox:send',{id:trigger})).status,'sent');
    const run=f.events.find(event=>event.type==='run_status' && event.chainRootId===trigger);
    assert.ok(run);
    assert.equal((await finished(f,run.runId)).status,'committed');
  }
  assert.ok(!JSON.stringify(f.seen.at(-2)).includes(bytes));
  assert.equal(JSON.stringify(f.seen.at(-1).messages).split(bytes).length,2);
  assert.deepEqual(await f.invoke('outbox:list'),[]);
});

test('U-140 · two selected corrections enter one live run, same-room unrelated work survives a chain stop', {timeout:15000},async t=>{
  const f=fixture(t);
  const employee=await f.invoke('employee:create',{name:'独立员工',persona:'独立进行核对'});
  const {id:projectId}=await f.invoke('project:create',{name:'核对组',memberIds:['steward',employee.id]});
  const gate=()=>{
    let release,started;
    const ready=new Promise(resolve=>{started=resolve;});
    const wait=new Promise(resolve=>{release=resolve;});
    f.steps.push(()=>{started(); return {text:'开始核对',wait};});
    return {ready,release};
  };
  const first=gate();
  const start=(employeeId,triggerMessageId)=>f.invoke('chat:send',{employeeId,projectId,text:'核对预算',triggerMessageId,waitForAll:true});
  const main=await start('steward','main-verify');
  await first.ready;
  const save=(id,text)=>f.invoke('outbox:save',{id,item:{projectId,text,targets:['steward'],attachments:[]}});
  try {
    await save('ordinary','独立排队的下一条');
    for (const [id,text] of [['tax-1','含税口径'],['east-1','仅华东区']]) {
      await save(id,text);
      assert.equal((await f.invoke('outbox:steer',{id,runId:main.runId})).status,'sent');
    }
  } finally { first.release(); }
  assert.equal((await finished(f,main.runId)).status,'committed');
  assert.equal(f.seen.length,2);
  const latest=JSON.stringify(f.seen[1].messages);
  assert.match(latest,/含税口径.*仅华东区/s);
  for (const text of ['含税口径','仅华东区']) assert.equal(latest.split(text).length,2);
  assert.doesNotMatch(latest,/独立排队的下一条/);
  assert.deepEqual((await f.invoke('outbox:list')).map(row=>row.id),['ordinary']);
  const history=await f.invoke('chat:listMessages',{projectId});
  for (const id of ['tax-1','east-1']) assert.equal(history.filter(m=>m.messageId===id).length,1);
  const a=gate(), b=gate();
  const target=await start('steward','to-stop');
  await a.ready;
  const separate=await start(employee.id,'independent');
  await b.ready;
  try {
    await save('later','保留待发');
    await f.invoke('outbox:pause',{roomId:projectId,paused:true});
    const stopping=f.invoke('chat:chain',{runId:target.runId,action:'stop'});
    a.release();
    assert.equal((await stopping).count,1);
    assert.equal((await finished(f,target.runId)).status,'cancelled');
    assert.equal(f.runtime.engine.isBusy(projectId,[employee.id]),true);
  } finally { a.release(); b.release(); }
  assert.equal((await finished(f,separate.runId)).status,'committed');
  await f.restart();
  assert.equal((await f.invoke('outbox:send',{id:'later'})).status,'paused');
  assert.deepEqual((await f.invoke('outbox:list')).map(item=>item.id),['ordinary','later']);
});

test('U-207 · busy coordinator queues only its own targets and receives the selected correction once', {timeout:10000}, async t => {
  const f = fixture(t);
  const {id:alex} = await f.invoke('employee:create',{name:'Alex',persona:'撰写通知'});
  const {id:projectId} = await f.invoke('project:create',{name:'并发交办',memberIds:[alex,'steward']});
  await f.invoke('project:updateMemberRole',{projectId,employeeId:'steward',role:'coordinator'});
  const send = payload => f.invoke('chat:send',{projectId,waitForAll:true,...payload});
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.steps.push(() => { entered.resolve(); return {text:'核对中',wait:release.promise}; },{text:'通知已写好'},{text:'含税表已核对'});
  const a = await send({employeeId:'steward',text:'核对表格',triggerMessageId:'sheet'});
  try {
    await entered.promise;
    for (const recipients of [{employeeId:'steward'},{employeeIds:[alex,'steward']}]) {
      await assert.rejects(send({...recipients,text:'待发内容'}),{code:'run/employee-busy'});
    }
    await assert.rejects(send({employeeId:alex,text:'冒名',actor:peer}),{code:'ipc/invalid-payload'});
    assert.throws(() => f.runtime.engine.startRun({projectId,employeeId:alex,text:'未授权'},peer),
      {code:'auth/employee-invocation-denied'});
    await f.invoke('outbox:save',{id:'tax',item:{projectId,targets:['steward'],text:'请按含税金额',attachments:[]}});
    assert.equal((await f.invoke('outbox:send',{id:'tax'})).status,'busy');
    const b = await send({employeeId:alex,text:'撰写通知',triggerMessageId:'notice'});
    assert.equal((await finished(f,b.runId)).status,'committed');
    assert.equal(f.runtime.runLedger.getRun(a.runId).status,'running');
    assert.deepEqual((await f.invoke('outbox:list')).map(row=>row.id),['tax']);
    assert.equal((await f.invoke('outbox:steer',{id:'tax',runId:a.runId})).status,'sent');
    assert.equal((await f.invoke('outbox:steer',{id:'tax',runId:a.runId})).status,'removed');
  } finally { release.resolve(); }
  assert.equal((await finished(f,a.runId)).status,'committed');
  const messages = await f.invoke('chat:listMessages',{projectId});
  assert.deepEqual(messages.filter(row=>row.role==='user').map(row=>row.messageId),['sheet','notice','tax']);
  assert.deepEqual(messages.filter(row=>row.role==='assistant').map(row=>[row.authorPrincipalId,row.originMessageId,row.text]),
    [['local:'+alex,'notice','通知已写好'],['local:steward','sheet','含税表已核对']]);
  assert.deepEqual(messages.at(-1).contextTrace.steeringMessageIds,['tax']);
  assert.doesNotMatch(JSON.stringify(f.seen[1].messages),/请按含税金额|待发内容/);
  assert.match(JSON.stringify(f.seen[2].messages),/请按含税金额/);
});

test('U-207 · a finished recipient is free while a sibling runs, and stopping the first chain leaves the new run live', {timeout:10000}, async t => {
  const f = fixture(t);
  const {id:alex} = await f.invoke('employee:create',{name:'Alex',persona:'独立核对'});
  const {id:projectId} = await f.invoke('project:create',{name:'并发停止',memberIds:[alex,'steward']});
  const waitA = Promise.withResolvers(), waitB = Promise.withResolvers(), started = Promise.withResolvers();
  const send = payload => f.invoke('chat:send',{projectId,waitForAll:true,...payload});
  f.steps.push({text:'长任务',wait:waitA.promise},{text:'首轮完成'},() => {
    started.resolve(); return {text:'新一轮完成',wait:waitB.promise};
  });
  const {runs:[a,first]} = await send({employeeIds:['steward',alex],text:'分头处理',triggerMessageId:'batch'});
  let b;
  try {
    assert.equal((await finished(f,first.runId)).status,'committed');
    b = await send({employeeId:alex,text:'再查一遍',triggerMessageId:'separate'});
    await started.promise;
    const live = async () => (await f.invoke('runtime:bootstrap')).activeRuns.map(row=>[row.runId,row.employeeId]);
    assert.deepEqual(await live(),[[a.runId,'steward'],[b.runId,alex]]);
    await f.invoke('outbox:save',{id:'only-alex',item:{projectId,targets:[alex],text:'仅交给 Alex',attachments:[]}});
    assert.equal((await f.invoke('outbox:steer',{id:'only-alex',runId:a.runId})).status,'failed');
    assert.equal((await f.invoke('outbox:list'))[0].id,'only-alex');
    assert.ok(!f.runtime.workspaceStore.getMessage('only-alex'));
    await f.invoke('outbox:pause',{roomId:projectId,paused:true,targets:['steward']});
    const stopping = f.invoke('chat:chain',{runId:a.runId,action:'stop'});
    waitA.resolve();
    assert.equal((await stopping).count,1);
    assert.equal((await finished(f,a.runId)).status,'cancelled');
    assert.deepEqual(await live(),[[b.runId,alex]]);
    assert.equal(f.runtime.engine.isBusy(projectId),true);
    assert.equal((await f.invoke('outbox:send',{id:'only-alex',retry:true})).status,'busy');
  } finally { waitA.resolve(); waitB.resolve(); }
  assert.equal((await finished(f,b.runId)).status,'committed');
  assert.equal(f.runtime.engine.isBusy(projectId),false);
  const last = (await f.invoke('chat:listMessages',{projectId})).at(-1);
  assert.deepEqual([last.runId,last.authorPrincipalId,last.text],[b.runId,'local:'+alex,'新一轮完成']);
});

for (const firstImage of [true,false,'stop']) test('U-140 · explicit corrections interrupt stale private reasoning, retain one authorized image per request, initial image='+firstImage,{timeout:7000},async t=>{
  const f=fixture(t),employeeId='steward',roomId='private:local-owner:owner:steward';
  const account=await f.invoke('provider:saveAccount',{vendor:'magpie',label:'图片测试',baseUrl:'http://127.0.0.1:8402/v1',apiKey:'',manualModels:['photo']});
  await f.invoke('defaultModel:save',{providerAccountId:account.id,modelId:'photo',reasoningEffort:'off'});
  const vision={employeeId,accountId:account.id,modelId:'photo',baseUrl:account.baseUrl};
  const bytes='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII=';
  const file=await f.invoke('chat:stageImageBytes',{employeeId,mime:'image/png',name:'报价.png',dataBase64:bytes});
  const material={vision,attachments:[{id:file.id}]};
  const initial=Promise.withResolvers(),obsolete=Promise.withResolvers();
  const lateFile=join(f.dataDir,'late-write.md');
  f.runtime.workspaceStore.appendMessage({roomId,role:'assistant',text:'上一项已办完',audience:[principalOf(owner),'local:steward'],
    process:[{toolName:'write_local_file',outcome:'succeeded'}]}, {kind:'local-employee',callerId:'runtime',employeeId});
  f.steps.push((_request,signal)=>{
    initial.resolve(signal);
    return {tool:'write_local_file',args:{path:lateFile,content:'不能执行的过时工作'},wait:obsolete.promise};
  },{text:'华东含税 113 元'});
  const {runId}=await f.invoke('chat:send',{employeeId,text:'核算预算',...(firstImage && material)});
  const first=await initial.promise;
  await f.invoke('outbox:save',{id:'other',item:{text:'下一单，不要混入',targets:[employeeId],attachments:[]}});
  try {
    const correct=(triggerMessageId,text,input)=>f.runtime.engine.steerRun({roomId,runId,employeeId,triggerMessageId,text,...input},owner);
    correct('tax','按含税核算',firstImage?{}:material);
    correct('east','只算华东');
    assert.equal(first.aborted,true);
    if (firstImage==='stop') {
      await f.runtime.engine.controlChain({runId,action:'stop'},owner);
      assert.equal((await finished(f,runId)).status,'cancelled');
      assert.equal(f.seen.length,1);
      assert.deepEqual(f.runtime.workspaceStore.listMessages(roomId).filter(m=>m.role==='user').map(m=>m.text),
        ['核算预算','按含税核算','只算华东']);
      assert.deepEqual((await f.invoke('outbox:list')).map(m=>m.id),['other']);
      return;
    }
    assert.equal((await finished(f,runId)).status,'committed');
  } finally { obsolete.resolve(); }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.seen.length,2);
  assert.equal(JSON.stringify(f.seen[0].messages).split(bytes).length-1,firstImage?1:0);
  const final=JSON.stringify(f.seen[1].messages);
  assert.match(final,/核算预算.*按含税核算.*只算华东/s);
  assert.doesNotMatch(final,/下一单|不能执行的过时工作/);
  for (const value of [bytes,'按含税核算','只算华东']) assert.equal(final.split(value).length,2);
  assert.equal(existsSync(lateFile),false);
  assert.deepEqual(f.runtime.runLedger.getToolCalls(runId),[]);
  assert.deepEqual(f.runtime.usageLedger.listAttempts({runId}).map(r=>[r.outcome,r.status,r.inputTokens]),
    [['cancelled','unavailable',null],['succeeded','provider_reported',1]]);
  const history=await f.invoke('chat:listMessages',{employeeId});
  assert.deepEqual(history.filter(m=>m.role==='assistant' && m.runId===runId).map(m=>m.text),['华东含税 113 元']);
  assert.deepEqual(history.at(-1).contextTrace.steeringMessageIds,['tax','east']);
  assert.deepEqual((await f.invoke('outbox:list')).map(m=>m.id),['other']);
});

test('U-140 / U-190 · recheck a streamed call before dispatch, retain the completed write during later photo corrections',{timeout:10000},async t=>{
  const f=fixture(t),employeeId='steward';
  f.runtime.workspaceStore.updateEmployee(employeeId,{sandbox:'danger_full_access',approval:'never'},owner);
  const root=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-photo-write-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'once.md');
  const account=await f.invoke('provider:saveAccount',{vendor:'magpie',label:'核对图片',baseUrl:'http://127.0.0.1:8402/v1',apiKey:'',manualModels:['photo']});
  await f.invoke('defaultModel:save',{providerAccountId:account.id,modelId:'photo',reasoningEffort:'off'});
  const vision={employeeId,accountId:account.id,modelId:'photo',baseUrl:account.baseUrl};
  const dataBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII=';
  const {id}=await f.invoke('chat:stageImageBytes',{employeeId,mime:'image/png',name:'报价.png',dataBase64});
  const started=Promise.withResolvers(),release=Promise.withResolvers(),after=Promise.withResolvers(),complete=Promise.withResolvers();
  f.steps.push((_body,signal)=>{
    started.resolve(signal);return {tool:'write_local_file',toolStart:true,args:{path:file,content:'唯一稿'},wait:release.promise};
  },()=> {
    assert.equal(existsSync(file),false);
    return {tool:'write_local_file',args:{path:file,content:'唯一稿'}};
  },(_body,signal)=>{after.resolve(signal);return {text:'已核对',wait:complete.promise};},{text:'计入退货后的汇总'});
  const {runId}=await f.invoke('chat:send',{employeeId,text:'看图后将结果写入 '+file,vision,attachments:[{id}]});
  try {
    const active=await started.promise;
    await new Promise(resolve=>setImmediate(resolve));
    f.runtime.engine.steerRun({runId,text:'说明口径'},owner);
    assert.equal(active.aborted,false);
    release.resolve();
    const later=await after.promise;
    assert.equal(readFileSync(file,'utf8'),'唯一稿');
    f.runtime.engine.steerRun({runId,text:'汇总还要计入退货'},owner);
    assert.equal(later.aborted,false);
  } finally {release.resolve();complete.resolve();}
  assert.equal((await finished(f,runId)).status,'committed');
  assert.equal(f.runtime.runLedger.getToolCalls(runId).length,1);
  assert.match(JSON.stringify(f.seen[1].messages),/这步尚未执行.*说明口径/s);
  assert.equal(f.seen[3].messages.filter(m=>m.role==='toolResult' && m.toolName==='write_local_file' && !m.isError).length,1);
  assert.match(JSON.stringify(f.seen[3].messages),/说明口径.*汇总还要计入退货/s);
});

for (const hold of ['room','target','stop']) test('direct photo steering uses the selected live run while earlier queued work stays paused · '+hold,async t=>{
  const f=fixture(t),employeeId='steward',roomId='private:local-owner:owner:steward';
  const account=await f.invoke('provider:saveAccount',{vendor:'magpie',label:'图片测试',baseUrl:'http://127.0.0.1:8402/v1',apiKey:'',manualModels:['photo']});
  await f.invoke('defaultModel:save',{providerAccountId:account.id,modelId:'photo',reasoningEffort:'off'});
  const vision={employeeId,accountId:account.id,modelId:'photo',baseUrl:account.baseUrl};
  const dataBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTioAAAAASUVORK5CYII=';
  const {id}=await f.invoke('chat:stageImageBytes',{employeeId,mime:'image/png',dataBase64});
  await f.invoke('outbox:save',{id:'old',item:{text:'不得自动发送',targets:[employeeId],attachments:[]}});
  await f.invoke('outbox:pause',{roomId,paused:true,...(hold==='target' && {targets:[employeeId]})});
  const started=Promise.withResolvers(),late=Promise.withResolvers();
  f.steps.push((_context,signal)=>{started.resolve(signal);return {text:'过时',wait:late.promise};},{text:'读取完毕'});
  const {runId}=await f.invoke('chat:send',{employeeId,text:'新任务',triggerMessageId:'fresh',waitForAll:true});
  const signal=await started.promise;
  const input={runId,roomId,vision,text:'',triggerMessageId:'correction',attachments:[{id}]};
  try {
    for(const patch of [{attachments:[{path:'/arbitrary'}]},{attachments:[{id},{id}]},{vision:undefined},{roomId:undefined}]) {
      await assert.rejects(f.invoke('chat:steer',{...input,...patch}),{code:'ipc/invalid-payload'});
    }
    await assert.rejects(f.invoke('chat:steer',{...input,vision:{...vision,modelId:'changed'}}),{code:'attachment/vision-changed'});
    assert.equal(signal.aborted,false);
    if (hold==='stop') {
      const stop=f.invoke('chat:chain',{runId,action:'stop'});
      await assert.rejects(f.invoke('chat:steer',input),{code:'run/not-active'});
      late.resolve();await stop;
      assert.equal((await finished(f,runId)).status,'cancelled');
      assert.equal(f.runtime.workspaceStore.getMessage('correction'),null);
      assert.equal(f.seen.length,1);
    } else {
      assert.equal((await f.invoke('chat:steer',input)).messageId,'correction');
      assert.equal(signal.aborted,true);
      assert.equal((await finished(f,runId)).status,'committed');
      assert.equal(f.seen.length,2);
      assert.equal(JSON.stringify(f.seen.at(-1).messages).split(dataBase64).length,2);
      await assert.rejects(f.invoke('chat:steer',input),{code:'run/not-active'});
      assert.equal(f.runtime.workspaceStore.listMessages(roomId).filter(m=>m.messageId==='correction').length,1);
    }
    assert.equal((await f.invoke('outbox:send',{id:'old'})).status,'paused');
    assert.deepEqual((await f.invoke('outbox:list')).map(row=>row.id),['old']);
  } finally {late.resolve();}
});

test('U-164 · 两项办公技能从桌面目录到按需读取，覆写跨重启且可恢复', async t => {
  const f = fixture(t);
  const employee = await f.invoke('employee:create',{name:'编辑',persona:'仅校对数据来源，不改变单位。'});
  const rows = await f.invoke('skill:list');
  const ids = ['humanizer-zh', 'diagram-design'];
  for (const id of ids) {
    const guide = rows.find(row => row.id === id);
    assert.equal(guide.source, 'builtin');
    assert.equal(guide.enabled, true);
    assert.doesNotMatch(guide.content, /\/Users\/|\/Volumes\/|示例甲方|股份有限公司|有限责任公司/i);
    const content = guide.content + '\n本地约定：保留对照示例。';
    await f.invoke('skill:save',{id,content});
  }
  await f.restart();
  for (const id of ids) {
    const guide = rows.find(row => row.id === id);
    const current = (await f.invoke('skill:list')).find(row => row.id === id);
    assert.equal(current.customized,true);
    f.steps.push({tool:'read_skill',args:{skillId:id}},{text:'核对完毕'});
    const {runId} = await f.invoke('chat:send',{employeeId:employee.id,text:'按需核对这份说明'});
    assert.equal((await finished(f,runId)).status,'committed');
    const request = f.seen.at(-1);
    assert.ok(request.messages.find(m=>m.role==='system').content.includes('['+id+']'));
    const result = request.messages.findLast(m=>m.role==='toolResult');
    assert.equal(JSON.parse(result.content[0].text).content,current.content);
    const restored = await f.invoke('skill:restoreDefault',{id});
    assert.equal(restored.content,guide.content);
    assert.equal(restored.customized,false);
  }
  assert.equal(f.runtime.workspaceStore.getEmployee(employee.id).persona, employee.persona);
});

test('U-167 · 群内长文保留 UTF-8 原件、草稿外开副本，跨重启由另一成员读取并隔离无权伙伴', async t => {
  let opened;
  const f=fixture(t,{openPath:path=>{opened=path;return '';}});
  const reviewer=await f.invoke('employee:create',{name:'复核员工'});
  const project=await f.invoke('project:create',{includeSteward:true,name:'资料群',sandboxLimit:'read_only'});
  const projectId=project.id, roomId=project.id;
  await f.invoke('project:addMember',{projectId,employeeId:reviewer.id,role:'executor'});
  const text='   # 清单\r\n\t'+ '逐条复核🧾'.repeat(2000) + '\r\n尾注  \n';
  await assert.rejects(f.invoke('chat:stageMarkdown',{projectId,text,path:'../拒绝.md'}),{code:'ipc/invalid-payload'});
  const {id,name,kind,size}=await f.invoke('chat:stageMarkdown',{projectId,text});
  assert.match(name,/\.md$/);
  assert.equal(size,Buffer.byteLength(text));
  const target={roomId,attachmentId:id};
  await assert.rejects(f.invoke('chat:openDraftMarkdown',target),{code:'auth/file-access-denied'});
  await f.invoke('draft:save',{roomId,draft:{text:'',attachments:[{id,name,kind,size}]}});
  await f.invoke('chat:openDraftMarkdown',target);
  assert.equal(readFileSync(opened,'utf8'),text);
  writeFileSync(opened,'modified outside');
  assert.deepEqual(f.runtime.attachments.readBytes(roomId,id,owner).data,Buffer.from(text));
  await f.invoke('draft:save',{roomId});
  await assert.rejects(f.invoke('chat:openDraftMarkdown',target),{code:'auth/file-access-denied'});
  await assert.rejects(f.invoke('chat:send',{employeeId:reviewer.id,text:'',attachments:[{id}]}),{code:'attachment/not-found'});
  await f.runtime.workspaceStore.setMember(projectId, principalOf(peer), 'member', owner);
  await f.runtime.workspaceStore.setProjectGrant(projectId, principalOf(peer), { accessLevel:'chat_only',fileGrant:'chat_only',allowExternalDownload:false },owner);
  const first=await f.invoke('chat:send',{projectId,employeeId:'steward',text:'',attachments:[{id}]});
  assert.equal((await finished(f,first.runId)).status,'committed');
  assert.doesNotMatch(JSON.stringify(f.runtime.workspaceStore.visibleMessages(roomId,peer)),/尾注|逐条复核/);
  await f.restart();
  assert.equal(existsSync(opened),false);
  f.steps.push({tool:'read_chat_attachment',args:{attachmentId:id}},{text:'核对完毕'});
  const next=await f.invoke('chat:send',{projectId,employeeId:reviewer.id,text:'读前面发的资料'});
  assert.equal((await finished(f,next.runId)).status,'committed');
  const result=f.seen.at(-1).messages.findLast(m=>m.role==='toolResult');
  assert.equal(JSON.parse(result.content[0].text).text,text);
  const extra = text.repeat(4);
  const long=await f.invoke('chat:stageMarkdown',{projectId,text:extra});
  let offset=0, combined='';
  do {
    const page=await f.runtime.attachments.readPage(roomId,long.id,offset);
    combined+=page.text;
    offset=page.nextOffset;
  } while (offset!==null);
  assert.equal(combined,extra);
});

test('U-180 · 同一交办在 3999、4000、10000 和跨预览长度的实际模型请求保持原文、显式技能与工具集，手选 Markdown 仍为资料',async t=>{
  const f=fixture(t), employeeId='steward', roomId='private:local-owner:owner:steward';
  const skill='tech-ux-copy', guide=(await f.invoke('skill:list')).find(row=>row.id===skill);
  const marker='U180-只在本人明确调用时提供';
  await f.invoke('skill:save',{id:skill,content:guide.content+'\n'+marker});
  const tools=()=>f.seen.at(-1).messages[0].toolsAdded.map(tool=>tool.name).sort();
  let expected;
  for (const length of [3999,4000,10000,34000]) {
    const text='请整理本次任务'.padEnd(length-2,'甲')+'尾注';
    const attachment=length>=4000 && await f.invoke('chat:stageMarkdown',{employeeId,text});
    const payload={employeeId,text:attachment?'':text,attachments:attachment?[{id:attachment.id}]:[]};
    const {runId}=await f.invoke('chat:send',payload);
    assert.equal((await finished(f,runId)).status,'committed');
    expected??=tools();
    assert.deepEqual(tools(),expected);
    assert.ok(['run_shell','read_local_file','web_search','web_fetch'].every(name=>expected.includes(name)));
    assert.ok(JSON.stringify(f.seen.at(-1).messages.at(-1)).includes(text));
    if (attachment) assert.equal(f.runtime.workspaceStore.listMessages(roomId).at(-2).text,'');
  }
  const text='[skill:'+skill+']\n'+'请核对'.repeat(1600);
  const {id}=await f.invoke('chat:stageMarkdown',{employeeId,text});
  const queued=await f.invoke('outbox:save',{id:'task-180',item:{text:'',targets:[employeeId],attachments:[{id,name:'指令.md',kind:'file'}]}});
  assert.equal(queued.status,'saved');
  await f.restart();
  assert.equal((await f.invoke('outbox:send',{id:'task-180'})).status,'sent');
  const runId=f.events.findLast(event=>event.type==='run_status').runId;
  assert.equal((await finished(f,runId)).status,'committed');
  assert.ok(JSON.stringify(f.seen.at(-1).messages).includes(marker));
  assert.deepEqual(tools(),expected);
  const path=join(f.dataDir,'长文-000000.md');
  writeFileSync(path,text);
  const manual=await f.invoke('chat:stageAttachment',{employeeId,path,mime:'text/markdown'});
  const send=await f.invoke('chat:send',{employeeId,text:'',attachments:[{id:manual.id}]});
  assert.equal((await finished(f,send.runId)).status,'committed');
  assert.ok(!tools().includes('run_shell'));
  assert.ok(!JSON.stringify(f.seen.at(-1).messages).includes(marker));
});

test('U-181 · 原交办跨重启保留失败与回执，继续完成复用工具和附件、拦住重复写入并允许新动作',async t=>{
  const f=fixture(t);
  const {id:projectId,localDir}=await f.invoke('project:create',{name:'继续测试',includeSteward:true});
  const employeeId='steward', roomId=projectId, triggerMessageId='original-181';
  await f.invoke('employee:update',{employeeId,patch:{sandbox:'workspace_write'}});
  const text='完成原稿'.padEnd(4200,'乙');
  const {id}=await f.invoke('chat:stageMarkdown',{projectId,text});
  const first={tool:'write_project_file',args:{relPath:'已完成.txt',text:'唯一写入'}};
  const last={tool:'write_project_file',args:{relPath:'未完成.txt',text:'后续写入'}};
  f.steps.push(first,{},{});
  const {runId}=await f.invoke('chat:send',{employeeId,projectId,text:'',triggerMessageId,attachments:[{id}]});
  assert.equal((await finished(f,runId)).status,'failed');
  assert.equal(readFileSync(join(localDir,'已完成.txt'),'utf8'),'唯一写入');
  const original=async()=> (await f.invoke('chat:listMessages',{projectId,page:true})).messages.find(row=>row.messageId===triggerMessageId);
  const saved=await original();
  assert.equal(saved.failures[0].runId,runId);
  assert.match(saved.failures[0].reason,/有效内容/);
  await f.restart();
  assert.deepEqual((await original()).failures,saved.failures);
  await assert.rejects(f.invoke('chat:continueRun',{roomId:'private:local-owner:owner:steward',runId}),{code:'auth/room-access-denied'});
  await assert.rejects(f.invoke('chat:continueRun',{roomId,runId,text:'篡改'}),{code:'ipc/invalid-payload'});
  const index=f.seen.length;
  f.steps.push(first,{tool:'read_chat_attachment',args:{attachmentId:id}},last,{text:'已补全'});
  const retry=await f.invoke('chat:continueRun',{roomId,runId});
  await assert.rejects(f.invoke('chat:continueRun',{roomId,runId}),{code:'run/replay-blocked'});
  const result=await finished(f,retry.runId);
  assert.equal(result.status,'committed');
  assert.equal(result.parentRunId,runId);
  assert.equal(result.triggerMessageId,triggerMessageId);
  assert.ok(JSON.stringify(f.seen[index].messages.at(-1)).includes(text));
  assert.match(JSON.stringify(f.seen[index].messages.at(-1)),/回执.*write_project_file.*已完成.txt/);
  assert.deepEqual(f.seen[0].messages[0].toolsAdded.map(x=>x.name),f.seen[index].messages[0].toolsAdded.map(x=>x.name));
  assert.match(JSON.stringify(f.seen[index+1].messages.at(-1)),/已有执行回执/);
  assert.equal(JSON.parse(f.seen[index+2].messages.at(-1).content[0].text).text,text);
  assert.equal(readFileSync(join(localDir,'未完成.txt'),'utf8'),'后续写入');
  assert.equal(f.runtime.runLedger.getToolCalls(retry.runId).filter(row=>row.idempotency==='non_idempotent').length,1);
  assert.equal((await original()).failures,undefined);
  const history=f.runtime.workspaceStore.listMessages(roomId);
  assert.equal(history.filter(row=>row.role==='user').length,1);
  assert.equal(history.at(-1).originMessageId,triggerMessageId);
  await f.restart();
  assert.equal((await original()).failures,undefined);
});

test('U-181 · 外部加入后不能将旧任务按内部身份续跑，独立讨论不取得执行工具',async t=>{
  const f=fixture(t), {id:projectId}=await f.invoke('project:create',{name:'边界',includeSteward:true});
  const roomId=projectId, employeeId='steward', triggerMessageId='owner-181';
  f.steps.push({},{});
  const {runId}=await f.invoke('chat:send',{projectId,employeeId,text:'核对文件',triggerMessageId});
  assert.equal((await finished(f,runId)).status,'failed');
  await f.invoke('discussion:ask',{roomId,requestId:'text-only',employeeIds:[employeeId],messageIds:[triggerMessageId],text:'按原要求给文字答复'});
  assert.equal(f.seen.at(-1).messages.flatMap(row=>row.toolsAdded??[]).length,0);
  await f.runtime.workspaceStore.setMember(projectId,principalOf(peer),'member',owner);
  await assert.rejects(f.invoke('chat:continueRun',{roomId,runId}),{code:'auth/context-revoked'});
  assert.equal(f.runtime.runLedger.getRun(runId).status,'failed');
});

test('U-181 · 同一次外部操作在不同调用编号和连续两次续跑下只审批和提交一次',async t=>{
  const f=fixture(t), roomId='private:local-owner:owner:steward';
  let sent=0, approvals=0;
  function configure() {
    f.runtime.engine.setMcpService({
      list:(_employee,write)=>write?[{service:'mail',action:'tools/call',label:'发送'}]:[],
      prepare:()=>({write:true,resource:'发送已确认的测试通知',risk:'high',execute:async ()=>{
        sent++;return {status:'succeeded'};
      }}),
    });
    f.service.subscribe(event=>{
      if (event.type==='approval_required') {
        approvals++;
        void f.runtime.approvalGateway.decideApproval(event.approval.id,owner,'approve_once');
      }
    });
  }
  configure();
  const call={tool:'mcp_write',args:{service:'mail',action:'tools/call',name:'send',arguments:{item:18,title:'复核通知'}}};
  f.steps.push(call,{},{});
  let {runId}=await f.invoke('chat:send',{text:'发送测试通知并整理清单'});
  assert.equal((await finished(f,runId)).status,'failed');
  assert.equal(sent,1);
  for (const final of [false,true]) {
    await f.restart();
    configure();
    f.steps.push({...call,args:{...call.args,arguments:{title:'复核通知',item:18}}},...(final?[{text:'清单已补齐'}]:[{},{}]));
    const previous=runId;
    ({runId}=await f.invoke('chat:continueRun',{roomId,runId}));
    const result=await finished(f,runId);
    assert.equal(result.status,final?'committed':'failed');
    assert.equal(result.parentRunId,previous);
    assert.deepEqual(f.runtime.runLedger.getToolCalls(runId),[]);
  }
  assert.equal(sent,1);
  assert.equal(approvals,1);
});

test('U-181 · 异常退出后仍可继续已知状态的原交办，不允许重放未知外发',async t=>{
  const f=fixture(t), roomId='private:local-owner:owner:steward';
  const createInterrupted=unknown=>{
    const triggerMessageId='interrupted-'+unknown;
    const ledger=f.runtime.runLedger;
    f.runtime.workspaceStore.appendMessage({messageId:triggerMessageId,roomId,text:'继续核对',role:'user',
      audience:[principalOf(owner),'local:steward'],visibilityScope:'room_public'},owner);
    const {runId}=ledger.recordAccepted({roomId,triggerMessageId,employeePrincipalId:'local:steward'});
    ledger.saveChatInput(runId,{root:null,updates:[]});
    ledger.markRunning(runId);
    if (unknown) ledger.recordToolDispatched(runId,{callId:'mail',idempotency:'non_idempotent'});
    return runId;
  };
  const known=createInterrupted(false), unknown=createInterrupted(true);
  await f.restart();
  const [first,second]=await f.invoke('chat:listMessages');
  assert.match(first.failures[0].reason,/应用中断/);
  assert.equal(first.failures[0].canContinue,true);
  assert.equal(second.failures[0].canContinue,false);
  assert.match(second.failures[0].reason,/不明/);
  await assert.rejects(f.invoke('chat:continueRun',{roomId,runId:unknown}),{code:'run/invalid-transition'});
  assert.equal(f.seen.length,0);
  const run=await f.invoke('chat:continueRun',{roomId,runId:known});
  assert.equal((await finished(f,run.runId)).status,'committed');
  assert.equal(f.seen.length,1);
});

test('U-181/182 · 命令转后台后模型失败未答，原交办仍可继续，过程回执可单独停止且不会随续跑重启',async t=>{
  const f=fixture(t), employeeId='steward',roomId='private:local-owner:owner:steward';
  f.runtime.workspaceStore.updateEmployee(employeeId,{sandbox:'danger_full_access',approval:'never'},owner);
  const command={tool:'run_shell',args:{command:process.execPath,args:['-e','setTimeout(()=>{},30000)'],cwd:f.dataDir,timeoutMs:10}};
  f.steps.push(command,{},{});
  const {runId}=await f.invoke('chat:send',{employeeId,text:'启动任务并说明进展'});
  assert.equal((await finished(f,runId)).status,'failed');
  const [prompt,reply]=await f.invoke('chat:listMessages',{employeeId});
  assert.equal(prompt.failures[0].runId,runId);
  assert.equal(reply.hasProcess,true);
  assert.match(reply.text,/后台.*过程.*停止/);
  assert.doesNotMatch(reply.text,/已完成/);
  const trace=await f.invoke('chat:trace',{roomId,messageId:reply.messageId,section:'process'});
  const [step]=trace.process;
  assert.equal(step.outcome,'running');
  const jobId=step.result.details.jobId;
  const index=f.seen.length;
  f.steps.push(command,{text:'已核对原进程'});
  const retry=await f.invoke('chat:continueRun',{roomId,runId});
  assert.equal((await finished(f,retry.runId)).status,'committed');
  assert.ok(JSON.stringify(f.seen[index].messages.at(-1)).includes(jobId));
  assert.deepEqual(f.runtime.runLedger.getToolCalls(retry.runId),[]);
  assert.equal((await f.invoke('chat:commandJob',{roomId,runId,callId:step.callId,jobId,action:'stop'})).state,'stopped');
  assert.equal(f.runtime.runLedger.getToolCalls(runId)[0].outcome,'stopped');
});
