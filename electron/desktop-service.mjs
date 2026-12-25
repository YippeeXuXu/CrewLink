import { mentionsAll } from '../packages/shared/mentions.js';
import { publicText } from '../packages/runtime/partner-public.mjs';
import { hostMentionMembers, joinedMembers, projectMentions } from '../packages/shared/project-mentions.js';
import { desktopCommandJob } from '../packages/runtime/command-jobs.mjs';
import { deliveredPaths, isProjectReference } from '../packages/shared/delivery-reference.js';
import { skillWarnings } from '../packages/runtime/setup-detail.mjs';
import { requireOwner } from '../packages/runtime/shared.mjs';
import { searchPreviewText } from '../packages/shared/search-preview.js';
import { liveTool, toolTurnTrace, activityUpdate } from '../packages/shared/tool-status.js';
import { forwardInput } from './chat-forward.mjs';
import { partnerRoutes } from './partner-routes.mjs';
import { knowledgeHandlers } from './knowledge-routes.mjs';
import { createCapabilityMcp } from './capability-mcp.mjs';
import { imageRoutes } from './image-routes.mjs';
import { companionRoutes } from './companion-routes.mjs';
import { retrospectiveHandlers } from './retrospective-routes.mjs';
import { profileHandlers } from './profile-routes.mjs';
import { exchangeHandlers } from './exchange-routes.mjs';
import { meetingRoutes } from './meeting-routes.mjs';
import { discussionRoutes } from './discussion-routes.mjs';
import { teamRoutes } from './team-routes.mjs';
import { outboxHandlers } from './outbox-routes.mjs';
import { deliveryHandlers } from './delivery-routes.mjs';
import { computeRunId } from '../packages/core/contracts/run-ledger.mjs';
import { businessHandlers } from './business-routes.mjs';
import { conversationSenders, searchMessages } from '../packages/runtime/chat-search.mjs';
import { historyText, messageExcerpt } from '../packages/runtime/knowledge-history.mjs';
import { createMcpSettings } from './mcp-settings.mjs';
import { constants, mkdirSync, readFileSync, writeFileSync, renameSync, openSync, closeSync, fstatSync, unlinkSync } from 'node:fs';
import { join, isAbsolute, extname, basename } from 'node:path';
import { generateKeyPairSync, createPublicKey, randomUUID } from 'node:crypto';
import { createNodeIdentity, CrewLinkError } from '../packages/core/contracts/actor.mjs';
import { providerSecretName, normalizeNetworkConfig, sha256 } from '../packages/runtime/index.mjs';
import { MAX_FILE_BYTES, readSelectedFile, fileFailure } from '../packages/runtime/file-commit-gateway.mjs';
import { principalOf } from '../packages/runtime/shared.mjs';
import { isTemplateMatchingEmployee } from '../packages/shared/template-match.js';
import { MCP_CATALOG } from '../packages/integrations/mcp-catalog-pure.js';

export const DESKTOP_ACTOR = Object.freeze({ kind: 'local-owner', callerId: 'owner' });
function chatFailureReason({status,reason}) {
  if (status === 'outcome_unknown') return '操作结果不明，请先核对写入或外发记录。';
  if (status === 'interrupted') return '应用中断，任务未完成。';
  if (reason?.startsWith('auth/')) return '权限或可见范围已变化。';
  return new Map([
    ['provider/request-failed','模型请求失败，请检查连接或模型配置。'],
    ['provider/retries-exhausted','模型连接多次失败。'],
    ['provider/empty-response','模型没有返回有效内容。'],
    ['provider/max-tokens','模型达到输出上限，回复未完成。'],
    ['attachment/vision-unsupported','当前模型不支持看图。'],
    ['attachment/content-changed','原附件已变化，无法核验。'],
    ['knowledge/core-window','模型窗口不足，无法放入工作说明和项目规则。'],
    ['run/unanswered-delegation','答复未送达原接手人。'],
    ['run/unsent-delegation','交接未送达，尚未派出任务。'],
  ]).get(reason) ?? '执行中断，未取得完整回复。';
}
const defaults = () => ({ preferences: { theme: 'light', accent: 'blue', showThinking: false, defaultWorkDir: '', pinnedRoomKeys: [] } });
function readPrivate(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { const stat = fstatSync(fd); if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid local state'); return readFileSync(fd, 'utf8'); }
  finally { closeSync(fd); }
}
function nodeIdentity(dataDir) {
  const path = join(dataDir, 'node-identity.pem');
  let key;
  try { key = readPrivate(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    key = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
    writeFileSync(path, key, { mode: 0o600, flag: 'wx', flush: true });
  }
  return createNodeIdentity(createPublicKey(key).export({ format: 'pem', type: 'spki' }));
}
/** Trusted desktop facade; only the IPC router supplies calls, never renderer actors. */
export function createDesktopService({ hotUpdater, onRendererReady, mcpFetch, takeNotification, openExternal, capture, getFileIcon, revealFile, rootDir, pickBackupPath, pickExchangePath, restartForProfile, runtime, printPdf, docWorkerHost, writeRichClipboard, pickSavePath, secretService, dataDir, partnerLoopback = false, writeClipboard = async () => { throw new CrewLinkError('desktop/unavailable'); }, readClipboardText = () => '', readClipboardImage = async () => null, readClipboardAttachments = async () => ({ data: await readClipboardImage() }), pickFiles = async () => { throw new CrewLinkError('desktop/unavailable'); }, pickSkillPath = async () => { throw new CrewLinkError('desktop/unavailable'); }, pickDirectory = async () => { throw new CrewLinkError('desktop/unavailable'); }, openPath = async () => { throw new CrewLinkError('desktop/unavailable'); } }) {
  const actor = DESKTOP_ACTOR, store = runtime.workspaceStore;
  const activeRuns = new Map(), listeners = new Set(), pendingDeltas = new Map(), knownKeys = new Set();
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const settingsPath = join(dataDir, 'desktop.json');
  let settings = defaults();
  try { settings = JSON.parse(readPrivate(settingsPath)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  settings = { ...defaults(), ...settings, preferences: { ...defaults().preferences, ...settings.preferences } };
  let identity = nodeIdentity(dataDir);
  const persist = next => {
    const temp = `${settingsPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, settingsPath); settings = next;
    } finally { try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  };
  store.initialize(actor);
  runtime.knowledge.initialize(actor);
  const { provider, baseUrl, models, ...currentSettings } = settings;
  const legacy = typeof provider === 'string' ? {provider, baseUrl, models} : provider;
  runtime.providerRegistry.migrateLegacy(legacy?.provider && legacy?.baseUrl && (legacy.models?.default || legacy.modelId) ? legacy : undefined, actor);
  if (provider !== undefined || baseUrl !== undefined || models !== undefined) persist(currentSettings);
  if (settings.preferences.network) {
    store.setNetworkConfig(settings.preferences.network, actor);
    const { network, ...preferences } = settings.preferences;
    persist({ ...settings, preferences });
  }
  async function dissolve({ projectId }, expected) {
    requireActive(projectId);
    const result = await store.dissolveProject(projectId,actor,expected);
    runtime.business?.stopProject(projectId);
    return result;
  }
  const preferences = () => ({ ...settings.preferences, network: store.getNetworkConfig(), meetingMinutesFormat: store.getMeetingMinutesFormat() });
  store.configureNodeIdentity(identity, actor);
  store.setDefaultProjectsRoot(join(settings.preferences.defaultWorkDir || dataDir, 'projects'), actor);
  const legacyEmployeePatch = input => {
    if (!Object.hasOwn(input, 'modelTier') || ['providerAccountId', 'modelId', 'reasoningEffort'].some(key => Object.hasOwn(input, key))) return input;
    const config = store.getDefaultModelConfig();
    const account = config.providerAccountId && store.getProviderAccount(config.providerAccountId);
    const tier = input.modelTier === 'reasoning' ? /reason/i : input.modelTier === 'fast' ? /flash|mini|chat/i : null;
    const modelId = (tier && account && account.manualModels.find(id => tier.test(id))) || config.modelId;
    return { ...input, providerAccountId: config.providerAccountId, modelId, reasoningEffort: input.modelTier === 'reasoning' ? 'medium' : 'inherit' };
  };
  const requireProject = projectId => {
    const project = store.getProject(projectId);
    if (!project || project.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('auth/project-owner-required');
    return project;
  };
  const requireActive = projectId => { const p = requireProject(projectId); if (p.status !== 'active') throw new CrewLinkError('project/archived'); return p; };
  const room = input => {
    if (input.roomId || input.dmRoomId) {
      if (input.projectId || input.employeeId || (input.roomId && input.dmRoomId && input.roomId !== input.dmRoomId)) throw new CrewLinkError('chat/invalid-room');
      const peer = store.getPeerDm(input.roomId ?? input.dmRoomId, actor);
      if (!peer || peer.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('chat/room-unavailable');
      if (input.kind && input.kind !== 'peer_dm') throw new CrewLinkError('chat/invalid-room');
      return peer.id;
    }
    if (input.kind === 'peer_dm' || (input.kind === 'project_group' && !input.projectId) || (input.kind === 'employee_dm' && input.projectId)) throw new CrewLinkError('chat/invalid-room');
    if (!input.projectId && !store.getEmployee(input.employeeId ?? 'steward')) throw new CrewLinkError('employee/not-found');
    return input.projectId ? requireProject(input.projectId).id : `private:${principalOf(actor)}:${input.employeeId ?? 'steward'}`;
  };
  const uploadRoom = input => {
    const roomId = room(input);
    if (input.projectId && !store.capabilities(roomId, actor).canChat) throw new CrewLinkError('auth/chat-denied');
    return roomId;
  };
  const requireRoomId = roomId => {
    if (store.getProject(roomId)) return requireProject(roomId).id;
    const prefix = `private:${principalOf(actor)}:`;
    if (roomId.startsWith(prefix) && store.getEmployee(roomId.slice(prefix.length))) return roomId;
    const peer = store.getPeerDm(roomId, actor);
    if (peer?.ownerPrincipalId === principalOf(actor)) return roomId;
    throw new CrewLinkError('chat/room-unavailable');
  };
  const visibleRoomMessages = (roomId, messageId) => {
    requireRoomId(roomId);
    const project = store.getProject(roomId);
    if (project?.joinedLinkId && project.status !== 'active') return [];
    return project?.status === 'active' ? store.visibleMessages(roomId, actor, messageId) : store.listMessages(roomId, messageId).filter(x => x.audience.includes(principalOf(actor)));
  };
  function describeTrace(trace, {roomId, runId}) {
    const detail = runtime.knowledge.describeTrace(trace, actor);
    if (!detail.items.some(item => item.messageId)) return detail;
    const run = runId && runtime.runLedger.getRun(runId);
    const trigger = run?.triggerMessageId && visibleRoomMessages(roomId,run.triggerMessageId)[0];
    detail.items = detail.items.map(item => {
      if (!item.messageId) return item;
      const [message] = visibleRoomMessages(roomId,item.messageId);
      const reference = {source:item.source,messageId:item.messageId};
      if (!message) return reference;
      const text = roomId.startsWith('private:') || message.audience.includes(run?.employeePrincipalId)
        ? historyText(message) : message.text;
      return {...reference,text:messageExcerpt({...message,text},trigger?.text).text};
    });
    return detail;
  }
  const summary = (input = {}) => runtime.usageLedger.summary({ ...input, employees: store.listEmployees(), projects: store.listProjects() });
  const legacyUsage = result => ({ ...result, totals: { ...result.totals, calls: result.totals.requestCount },
    employees: result.byEmployee.map(x => ({ ...x, id: x.employeeId, calls: x.requestCount, statuses: [x.sourceStatus] })),
    projects: result.byProject.map(x => ({ ...x, id: x.projectId, calls: x.requestCount, statuses: [x.sourceStatus] })) });
  function planTemplateSync({templateKey, patch}, sync = true) {
    const template = { ...store.getTemplate(templateKey), ...store.previewTemplate(templateKey, patch, actor) };
    const matched = [], skipped = [];
    if (sync) for (const employee of store.listEmployees()) {
      const {id, name} = employee;
      if (!isTemplateMatchingEmployee(employee, template)) {
        skipped.push({id, name, reason: employee.templateDetached ? '已解除绑定或未绑定模板' : '岗位模板不匹配'});
        continue;
      }
      matched.push({ id, name, persona: { before: employee.persona ?? '', beforeLength: employee.persona?.length ?? 0, afterLength: template.prompt.length,
        changed: (employee.persona ?? '') !== template.prompt } });
    }
    return {patch, matched, skipped};
  }
  function withSkillWarnings(employee, library) {
    const warnings = skillWarnings(employee.persona ?? '', library);
    return warnings.length ? { ...employee, skillWarnings: warnings } : employee;
  }
  const saveEmployee = (employeeId, input) => {
    const { instructions, ...fields } = input;
    if (instructions !== undefined) {
      if (fields.persona !== undefined) throw new CrewLinkError('ipc/invalid-payload');
      fields.persona = instructions;
    }
    const employee = employeeId ? store.updateEmployee(employeeId, legacyEmployeePatch(fields), actor) : store.createEmployee(legacyEmployeePatch(fields), actor);
    return withSkillWarnings(employee, runtime.skillRegistry.list(actor));
  };
  const mcpSettings = createMcpSettings({ secretService, read: () => settings.mcpConnections ?? [], write: mcpConnections => persist({ ...settings, mcpConnections }) });
  const mcp = createCapabilityMcp({ secretService, read: () => settings.mcpConnections ?? [], settings: mcpSettings, fetchFn:mcpFetch });
  runtime.engine.setMcpService?.(mcp);
  const partner = partnerRoutes({runtime,dataDir,identity,actor,secretService,loopback:partnerLoopback,
    replaceIdentity(next){ identity=next; store.configureNodeIdentity(identity,actor); },
    redactText:text=>publicValue(text),
    onChanged:roomId=>emit({type:'partner_changed',roomId}),
    onMessage:message=>forwardEvent({type:'message',roomId:message.roomId,
      ...(!message.messageId.startsWith('partner:history:') && {message:messagePreview(message)}),
      visibilityScope:message.visibilityScope,audience:message.audience,fileIds:[]}),
  });
  function clipboardCode(digest) {
    let text;
    try { text = readClipboardText(); } catch { throw new CrewLinkError('link/clipboard-changed'); }
    if (!text || text.length > 8192 || sha256(text.trim()) !== digest) throw new CrewLinkError('link/clipboard-changed');
    return text.trim();
  }
  function projectInvite(code, employees, preview = false) {
    const payload = store.invitePayload(code,actor);
    if (payload.kind === 'project_group' && payload.nodeId !== identity.nodeId && payload.ticket)
      return preview ? partner.previewRemote(payload) : partner.joinRemote(payload,employees);
    return preview ? store.previewInvite(code,actor) : store.joinByCode({inviteCode:code,broughtEmployeeIds:employees},actor);
  }
  function joinedById(id) {
    const link = store.listJoinedLinks(actor).find(l => l.id === id);
    if (!link) throw new CrewLinkError('link/not-found');
    return link;
  }
  const remoteRoom = link => link.kind === 'project_group' && !link.outgoingLinkId && link.connectionStatus !== 'local_preview';
  async function assignPartner(projectId, targets, text, employeeId, triggerMessageId, attachments = [], replyTo) {
    const project = requireActive(projectId);
    if (!project.joinedLinkId || !text.trim() || !targets.length ||
        targets.some(key => !project.members.some(m => m.principalId === key && m.assignable === true)))
      throw new CrewLinkError('auth/employee-invocation-denied');
    const joined = joinedById(project.joinedLinkId);
    const principal = employeeId ? 'local:' + employeeId : principalOf(actor);
    if (!store.capabilities(projectId,principal).canInvokeEmployees) throw new CrewLinkError('auth/employee-invocation-denied');
    if (triggerMessageId && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(triggerMessageId))
      throw new CrewLinkError('ipc/invalid-payload');
    if (replyTo) {
      const [source] = visibleRoomMessages(projectId,replyTo.messageId);
      if (source?.visibilityScope !== 'room_public' || (!source.roomBroadcast && project.members.some(m => !source.audience.includes(m.principalId))))
        throw new CrewLinkError('message/invalid-reply');
      replyTo = {messageId:source.messageId};
    }
    if (remoteRoom(joined)) return partner.assignRemote(joined.id,targets,text,employeeId,triggerMessageId,attachments,replyTo);
    const previous = triggerMessageId && store.getMessage(triggerMessageId);
    if (previous) {
      if (previous.roomId !== projectId || previous.authorPrincipalId !== principal || previous.text !== text ||
          previous.replyTo?.messageId !== replyTo?.messageId || previous.attachments.length !== attachments.length ||
          previous.attachments.some((file,i)=>file.id !== attachments[i].id))
        throw new CrewLinkError('message/trigger-conflict');
      return {message:previous};
    }
    const outgoing = store.listOutgoingLinks(actor).find(l => l.id === joined.outgoingLinkId && l.status === 'active');
    const peer = outgoing?.joinedPeersJson.find(p => p.joinedLinkId === joined.id);
    if (!peer || (employeeId && !peer.employees.some(e => e.employeeId === employeeId))) throw new CrewLinkError('auth/employee-invocation-denied');
    const requester = { kind:employeeId ? 'peer-employee' : 'peer-human', callerId:'local-preview',nodeId:peer.nodeId,employeeId };
    const employeeIds = targets.map(key => key.slice(('peer:' + joined.hostNodeId + ':').length));
    const host = requireActive(outgoing.projectId);
    if (!store.capabilities(host.id,requester).canInvokeEmployees) throw new CrewLinkError('auth/employee-invocation-denied');
    const safeText = publicText(publicValue(text));
    if (!safeText) throw new CrewLinkError('auth/chat-denied');
    // As on a remote connection, resolve a peer's files only from its own
    // authenticated message. Never let it pass arbitrary host attachment IDs.
    const hostMessage = attachments.length && store.appendMessage({
      roomId:host.id, text:safeText, role:'user', authorPrincipalId:principalOf(requester),
      authorLabel:publicText(publicValue(store.getUserProfile().displayName)), visibilityScope:'room_public',
      audience:host.members.map(m=>m.principalId), attachments:attachments.map(file=>mirrorAttachment(projectId,host.id,file.id)),
    },actor);
    const group = runtime.engine.startGroupRuns({projectId:host.id,employeeIds,text:safeText,
      ...(hostMessage && {triggerMessageId:hostMessage.messageId})},requester);
    const message = store.appendMessage({roomId:projectId, messageId:triggerMessageId, text, attachments, replyTo, role:employeeId ? 'assistant' : 'user',
      authorPrincipalId:principal,authorLabel:employeeId ? store.getEmployee(employeeId).name : store.getUserProfile().displayName,
      visibilityScope:'room_public', linkMirror:true, audience:project.members.map(m => m.principalId)},actor);
    forwardEvent({type:'message',roomId:projectId,message});
    return {message, assigned:{ok:true,employeeIds,runIds:group.runs.map(run => run.runId)}};
  }
  const team = teamRoutes({runtime,actor,dataDir,secretService});
  const companion = companionRoutes({runtime,actor,redact:value=>publicValue(value),
    sendChat:input=>handlers['chat:send'](input),stageImage:input=>handlers['chat:stageImageBytes'](input)});
  const discussions = discussionRoutes({runtime,actor,dataDir,requireRoomId,redact:value=>publicValue(value)});
  const images = imageRoutes({runtime,actor,dataDir,requireRoomId,pickSavePath});
  const meetings = meetingRoutes({ dataDir, actor, requireRoomId, capture,
    getMinutesFormat: () => store.getMeetingMinutesFormat(),
    publish(record, { projectId, employeeId, roomId }) {
      const project = requireActive(projectId);
      if (project.joinedLinkId || project.members.some(member => /^(peer|human):/.test(member.principalId))
        || !store.capabilities(projectId, actor).canChat) throw new CrewLinkError('auth/chat-denied');
      const member = project.members.find(item => item.principalId === 'local:' + employeeId);
      const employee = employeeId && store.getEmployee(employeeId);
      if (employeeId && (!member || employee?.status !== 'active')) throw new CrewLinkError('meeting/recipient');
      const meetingSource = { id: record.id, roomId, revision: record.revision, title: record.title, employeeId };
      const triggerMessageId = 'meeting:' + record.id + (employeeId ? ':assign:' : ':share:') + sha256(JSON.stringify([projectId, employeeId, record.minutes]));
      const prior = store.getMessage(triggerMessageId);
      if (prior) {
        if (prior.roomId !== projectId || prior.meetingSource?.id !== record.id) throw new CrewLinkError('message/trigger-conflict');
        return { recorded: true, messageId: triggerMessageId };
      }
      const instruction = member?.role === 'coordinator'
        ? '请按纪要拆解行动项，@对应成员接力执行，跟进并汇总结果。'
        : '请立即执行纪要中的行动项，反馈进度和交付结果。';
      const text = '【会议纪要】' + record.title + '\n' + record.minutes.trim() +
        (employee ? '\n\n@' + employee.name + ' ' + instruction : '');
      if (employee) return handlers['chat:send']({ projectId, employeeId, text, meetingSource, triggerMessageId, waitForAll: true });
      const message = store.appendMessage({ roomId: projectId, messageId: triggerMessageId, meetingSource,
        role: 'user', text, authorLabel: store.getUserProfile().displayName, visibilityScope: 'room_public',
        audience: project.members.map(item => item.principalId) }, actor);
      forwardEvent({ type: 'message', roomId: projectId, message });
      return { messageId: message.messageId };
    },
    generate: async (context, signal) => publicValue(await runtime.generateMeeting(publicValue(context), signal)),
  });
  const delivery = deliveryHandlers({runtime,actor,assertAttachmentAccess:partner.assertAttachmentAccess,getFileIcon,openPath,revealFile,dataDir,docWorkerHost,requireRoomId,visibleRoomMessages,writeRichClipboard,pickSavePath,printPdf});
  const inspectSubmission = ({roomId,triggerMessageId,targets,steering}) => {
    const message = store.getMessage(triggerMessageId);
    const runs = targets.map(id=>runtime.runLedger.getRun(computeRunId({roomId,triggerMessageId,employeePrincipalId:'local:'+id})));
    if (!message && !runs.some(Boolean)) return {status:'absent'};
    if (message?.roomId===roomId && message.authorPrincipalId===principalOf(actor) && (steering || (runs.length && runs.every(Boolean)))) return {status:'accepted'};
    return {status:'uncertain'};
  };
  const isBusy = () => activeRuns.size > 0 || discussions.busy || images.busy || capture?.busy;
  function updates() {
    requireOwner(actor);
    if (!hotUpdater) throw new CrewLinkError('update/unavailable');
    return hotUpdater;
  }
  const handlers = {
    'update:status': () => updates().status(),
    'update:check': () => updates().check(),
    'update:configure': ({source}) => updates().configure(source),
    'update:download': ({version}) => updates().download(version),
    'update:rollback': () => updates().rollback(),
    'update:restart': () => {
      if (isBusy()) throw new CrewLinkError('update/busy');
      return updates().restart();
    },
    ...profileHandlers({runtime,actor,rootDir,dataDir,pickSavePath,pickBackupPath,restartForProfile,readPreferences:()=>settings.preferences,
      isBusy,redact:value=>publicValue(value)}),
    ...exchangeHandlers({runtime,actor,pickSavePath,pickExchangePath,publicValue:value=>publicValue(value)}),
    ...companion.handlers, ...retrospectiveHandlers({runtime,actor,dataDir}),
    ...discussions.handlers, ...meetings.handlers, ...images.handlers,
    'meeting:transcription': () => { requireOwner(actor); return store.getMeetingTranscription(); },
    'meeting:saveTranscription': input => store.updateMeetingTranscription(input, actor),
    ...partner.handlers, ...team.handlers, ...delivery.handlers,
    ...knowledgeHandlers({runtime,actor,visibleRoomMessages}),
    ...outboxHandlers({dataDir,actor,inspectSubmission,requireRoomId,
      restoreDraft(roomId,draft) {
        const project = store.getProject(roomId);
        if (project && (project.status !== 'active' || !store.capabilities(roomId,actor).canChat)) return;
        const restored = {...draft};
        const unavailable = [];
        if (draft.replyTo && !visibleRoomMessages(roomId,draft.replyTo).length) {
          delete restored.replyTo;
          delete restored.delivery;
          unavailable.push('原引用');
        }
        if (restored.delivery) {
          try { delivery.revision({...restored.delivery, roomId, messageId:restored.replyTo}); }
          catch { delete restored.delivery; unavailable.push('文件版本'); }
        }
        const canReadFiles = !project || store.capabilities(roomId,actor).fileIds.includes(roomId);
        const attachments = draft.attachments.flatMap(({id}) => {
          if (!canReadFiles) return [];
          try { return [runtime.attachments.get(roomId,id)]; } catch { return []; }
        });
        if (attachments.length!==draft.attachments.length) unavailable.push('部分附件');
        return {...restored,attachments,...(unavailable.length && {unavailable})};
      },
      async steerChat(input,checkPaused) {
        const {roomId,runId,employeeId,triggerMessageId,text,vision,replyTo} = input;
        if (room({...input,roomId:undefined}) !== roomId || (vision && vision.employeeId !== employeeId)) throw new CrewLinkError('chat/invalid-room');
        const attachments = input.attachments.length ? await runtime.attachments.prepare(roomId,input.attachments,actor,{original:Boolean(vision)}) : [];
        checkPaused();
        return runtime.engine.steerRun({roomId,runId,employeeId,triggerMessageId,text,vision,replyTo,attachments},actor);
      },
      sendChat:(payload,checkPaused)=>handlers['chat:send'](payload,false,checkPaused)}),
    ...businessHandlers({runtime,pickFiles,actor}),
    'schedules:list': () => runtime.scheduler.list(),
    'schedules:create': input => runtime.scheduler.create(input),
    'schedules:update': ({id,patch}) => runtime.scheduler.update(id,patch),
    'schedules:delete': ({id}) => runtime.scheduler.delete(id),
    'schedules:runNow': ({id}) => runtime.scheduler.runNow(id),
    'schedules:retryFailed': ({id,chainRootId}) => runtime.scheduler.retryFailed(id,chainRootId),
    'schedules:history': ({id}) => runtime.scheduler.history(id),
    'prompt:optimize': input => {
      const {roomId,requestId} = input;
      let held = '';
      return runtime.engine.optimizePrompt(input, actor, chunk => {
        rememberKeys();
        const [delta, suffix] = splitDelta(held + chunk);
        held = suffix;
        if (delta) emit(clean({type:'prompt_delta',roomId,requestId,delta}));
      });
    },
    'prompt:cancel': input => runtime.engine.cancelPrompt(input, actor),
    'operations:device': () => runtime.audit.metrics(actor, store),
    'operations:configure': input => runtime.audit.configure(input,actor),
    'operations:query': async input => {
      await runtime.approvalGateway.flushRevocationAudit();
      return runtime.audit.query(input, actor);
    },
    'operations:summary': () => runtime.audit.summary(actor),
    'operations:open': async () => { if(await openPath(runtime.audit.getDirectory(actor))) throw new CrewLinkError('desktop/operation-failed'); return {opened:true}; },
    'company:read': () => store.getCompany(),
    'company:update': ({ patch }) => store.updateCompany(patch, actor),
    'project:read': ({ projectId }) => requireProject(projectId),
    'project:setExternalPolicy': async ({ projectId, principalId, ...patch }) => {
      requireActive(projectId);
      if (!/^(peer|human):/.test(principalId)) throw new CrewLinkError('auth/external-member-required');
      const synchronized = await partner.setProjectExternalPolicy({ projectId, principalId, accessLevel:patch.accessLevel });
      return synchronized ?? store.setProjectGrant(projectId, principalId, patch, actor);
    },
    'mcp:save': input => mcpSettings.save(input),
    'mcp:discover': ({ id }) => mcp.discover(id),
    'mcp:import': input => mcpSettings.importConfig(input),
    'runtime:bootstrap': ({deferUsage,restoreUnread} = {}) => {
      const skills = runtime.skillRegistry.list(actor);
      const employees = store.listEmployees().map(row => withSkillWarnings(row, skills)), projects = store.listProjects(), peerDms = store.listPeerDms(actor);
      const outgoingLinks = store.listOutgoingLinks(actor);
      partner.decorateMembers(projects, outgoingLinks);
      const usageSummary = !deferUsage && runtime.usageLedger.summary({employees,projects}), activeGrants = runtime.approvalGateway.listActiveGrants();
      const employeeTemplates = store.listTemplates();
      const providerAccounts = runtime.providerRegistry.listAccounts(actor), defaultModelConfig = store.getDefaultModelConfig();
      const roomIds = [...employees.map(e => `private:${principalOf(actor)}:${e.id}`),
        ...projects.filter(p => p.status === 'active').map(p => p.id), ...peerDms.map(p => p.id)];
      rememberKeys();
      const cursors = restoreUnread && store.readCursors(actor), unreadRooms = [];
      const roomSummaries = roomIds.flatMap(roomId => {
        const message = store.latestOwnerMessage(roomId, actor);
        if (!message) return [];
        if (restoreUnread) {
          // The empty key is the upgrade boundary. Existing history must not become new mail.
          const after = cursors.get(roomId) ?? cursors.get('');
          if (message.seq > after) unreadRooms.push({roomId,after,through:message.seq});
        }
        const text = searchPreviewText(redact(message.text)) || (message.attachments?.length ? '[附件]' : '');
        return [{ roomId, seq: message.seq, createdAt: message.createdAt, text: text.slice(0, 120) }];
      });
      const recordingRoomId = capture?.recordingRoomId;
      const snapshot = { ...(roomIds.includes(recordingRoomId) && { recordingRoomId }),
        pendingInteractions: runtime.interactions.list(), activeRuns: [...activeRuns.values()], company: store.getCompany(), userProfile: store.getUserProfile(), defaultProjectsRoot: store.defaultProjectsRoot,
        providerAccounts, skills, defaultModelConfig, employees, employeeTemplates, employeeBatchUndo: store.employeeBatchUndo,
        projects, peerDms, roomSummaries, outgoingLinks, joinedLinks: store.listJoinedLinks(actor),
        pendingApprovals: runtime.approvalGateway.listPendingApprovals(), activeGrants, ...(restoreUnread && {unreadRooms,notification:takeNotification?.()}), nodeIdentity: identity, preferences: preferences(),
        presets: runtime.providerRegistry.presets(), grants: activeGrants, ...(!deferUsage && {usageSummary,usage:legacyUsage(usageSummary)}), templates: employeeTemplates,
        mcpConnections: mcpSettings.list(), mcpCatalog: MCP_CATALOG.map(({ id, title, summary, fields }) => ({ id, title, summary, fields })) };
      onRendererReady?.();
      onRendererReady = undefined;
      return snapshot;
    },
    'skill:syncLocal': input => runtime.skillRegistry.syncLocalSkillDirs(input, actor),
    'skill:list': () => runtime.skillRegistry.list(actor),
    'skill:restoreDefault': ({ id }) => runtime.skillRegistry.restoreDefault(id, actor),
    'skill:save': input => runtime.skillRegistry.save(input, actor),
    'skill:delete': ({ id }) => runtime.skillRegistry.delete(id, actor),
    'skill:importFromPath': ({ path }) => runtime.skillRegistry.importFromPath(path, actor),
    'dialog:pickSkillPath': () => pickSkillPath(),
    'provider:saveAccount': async input => {
      const account = runtime.providerRegistry.saveAccount(input, actor);
      if (input.apiKey !== undefined) {
        const result = await runtime.providerRegistry.discoverAccountModels(account.id, actor);
        const updated = input.removedModels?.length ? runtime.providerRegistry.saveAccount({ id: account.id, removedModels: input.removedModels }, actor) : result.account;
        return { ...updated, discovery: result.discovery, reason: result.reason, manualInputAllowed: true };
      }
      return account;
    },
    'provider:removeAccount': ({ accountId }) => { rememberKeys(); return runtime.providerRegistry.removeAccount(accountId, actor); },
    'provider:discoverAccountModels': ({ accountId }) => runtime.providerRegistry.discoverAccountModels(accountId, actor),
    'provider:discoverAccount': ({ accountId, metadataOnly }) => runtime.providerRegistry.discoverAccountModels(accountId, actor, metadataOnly),
    'provider:testConnection': input => runtime.providerRegistry.testConnection(input, actor),
    'defaultModel:save': input => store.setDefaultModelConfig(input, actor),
    'userProfile:save': input => store.updateUserProfile(input, actor),
    'system:openExternal': async ({ url }) => {
      requireOwner(actor);
      await openExternal(url);
      return { opened: true };
    },
    'dialog:pickDirectory': async ({ defaultPath } = {}) => {
      if (defaultPath && (!isAbsolute(defaultPath) || defaultPath.includes('\0'))) throw new CrewLinkError('file/absolute-path-required');
      return pickDirectory({ defaultPath });
    },
    'preferences:save': input => {
      const network = input.network === undefined ? undefined : normalizeNetworkConfig(input.network);
      if (input.pinnedRoomKeys !== undefined) {
        if (!Array.isArray(input.pinnedRoomKeys) || input.pinnedRoomKeys.some(key => typeof key !== 'string' || !/^(employee|project|peer):[A-Za-z0-9_.:-]{1,256}$/.test(key))) throw new CrewLinkError('preferences/invalid-pins');
        input = { ...input, pinnedRoomKeys: [...new Set(input.pinnedRoomKeys)] };
      }
      if (input.defaultWorkDir && !isAbsolute(input.defaultWorkDir)) throw new CrewLinkError('file/absolute-path-required');
      const { network: ignoredNetwork, meetingMinutesFormat, ...patch } = input;
      const next = { ...settings.preferences, ...patch };
      const previousRoot = store.defaultProjectsRoot;
      if (Object.hasOwn(patch, 'defaultWorkDir')) store.setDefaultProjectsRoot(join(next.defaultWorkDir || dataDir, 'projects'), actor);
      try { persist({ ...settings, preferences: next }); }
      catch (error) { store.setDefaultProjectsRoot(previousRoot, actor); throw error; }
      if (network) store.setNetworkConfig(network, actor);
      if (meetingMinutesFormat !== undefined) store.setMeetingMinutesFormat(meetingMinutesFormat, actor);
      return preferences();
    },
    'employee:create': input => saveEmployee(null, input),
    'employee:update': ({ employeeId, patch }) => { if (!store.getEmployee(employeeId)) throw new CrewLinkError('employee/not-found'); return saveEmployee(employeeId, patch); },
    'employee:batchUpdate': input => store.batchUpdateEmployees(input, actor),
    'employee:undoBatchUpdate': ({ undoId }) => store.undoEmployeeBatch(undoId, actor),
    'employee:delete': async ({ employeeId }) => {
      const result = await store.deleteEmployee(employeeId, actor);
      persist({ ...settings, preferences: { ...settings.preferences, pinnedRoomKeys: settings.preferences.pinnedRoomKeys.filter(key => key !== `employee:${employeeId}`) } });
      return result;
    },
    'employee:applyTemplate': ({ templateKey }) => store.applyTemplate(templateKey, actor),
    'template:previewSync': input => {
      const { matched, skipped } = planTemplateSync(input);
      return { matched, skipped };
    },
    'template:update': input => {
      const { templateKey, syncEmployees } = input;
      const { patch, matched } = planTemplateSync(input, Boolean(syncEmployees?.length));
      if (syncEmployees?.some(row => !matched.some(({ id, persona }) => row.id === id && row.before === persona.before)))
        throw new CrewLinkError('template/sync-conflict');
      const template = store.updateTemplate(templateKey, patch, actor);
      for (const { id, persona } of syncEmployees ?? []) {
        store.updateEmployee(id, { persona }, actor);
      }
      return template;
    },
    'template:reset': ({ templateKey }) => store.resetTemplate(templateKey, actor),
    'project:create': input => store.createProject(input, actor),
    'link:createInvite': async input => {
      if (input.kind !== 'project_group') return store.createInvite(input,actor);
      if (!input.projectId || requireActive(input.projectId).joinedLinkId) throw new CrewLinkError('auth/project-owner-required');
      return partner.createInvite(input);
    },
    'link:previewInvite': ({inviteCode,digest}) => projectInvite(inviteCode ?? clipboardCode(digest),[],true),
    'link:joinByCode': ({inviteCode,broughtEmployeeIds=[]}) => projectInvite(inviteCode,broughtEmployeeIds),
    'link:setBroughtEmployees': input => remoteRoom(joinedById(input.linkId))
      ? partner.setRemoteEmployees(input.linkId,input.employeeIds) : store.setBroughtEmployees(input,actor),
    'link:updateInviteGrant': input => store.updateInviteGrant(input, actor),
    'link:revokeInvite': input => store.revokeInvite(input, actor),
    'link:removePeer': input => store.removePeer(input, actor),
    'link:leaveJoined': input => remoteRoom(joinedById(input.linkId)) ? partner.leaveRemote(input.linkId) : store.leaveJoined(input,actor),
    'project:update': ({ projectId, patch }) => { requireActive(projectId);
      const dir = patch.workspaceDir ?? patch.localDir;
      if (dir && dir !== store.getProject(projectId).localDir) store.existingProjectDirectory(dir);
      return store.updateProject(projectId, patch, actor); },
    'project:archive': dissolve,
    'project:dissolve': input => dissolve(input),
    'project:addMember': ({ projectId, employeeId, role = 'member' }) => {
      requireActive(projectId); if (!store.getEmployee(employeeId)) throw new CrewLinkError('employee/not-found');
      return store.setMember(projectId, `local:${employeeId}`, role, actor);
    },
    'project:removeMember': ({ projectId, employeeId }) => { requireActive(projectId); return store.setMember(projectId, `local:${employeeId}`, null, actor); },
    'project:updateMemberRole': ({ projectId, employeeId, role }) => {
      const project = requireActive(projectId);
      if (!project.members.some(x => x.principalId === `local:${employeeId}`)) throw new CrewLinkError('auth/not-member');
      return store.setMember(projectId, `local:${employeeId}`, role, actor);
    },
    'project:setExternalDownload': ({ projectId, allowExternalDownload }) => {
      requireActive(projectId); return store.updateProject(projectId, { allowExternalDownload }, actor);
    },
    'project:listFiles': ({ projectId, withMetadata, historyOnly }) => {
      if (!historyOnly) return runtime.fileGateway.listProjectFiles({projectId,actor,withMetadata});
      return runtime.fileGateway.projectFileHistory({projectId,actor,includeDigest:true}).map(({sha256,...row})=>({
        ...row,...(isProjectReference(row.path) && delivery.recordedVersion({roomId:projectId,kind:'project-file',
          relPath:row.path,sha256,imported:row.imported,recordedAt:row.recordedAt})),
      })).sort((a,b)=>b.recordedAt-a.recordedAt);
    },
    'project:readFile': ({ projectId, relPath }) => runtime.fileGateway.readProjectFile({ projectId, relPath, actor }),
    'project:importFiles': async ({ projectId }) => {
      requireActive(projectId);
      const paths = await pickFiles();
      if (!paths?.length) return { cancelled: true, files: [] };
      const files = [], failures = [];
      for (const path of paths) {
        requireActive(projectId);
        try {
          const { data } = readSelectedFile(path);
          const { data: ignored, ...file } = await runtime.fileGateway.importProjectFile({ projectId, relPath: basename(path), data, actor });
          files.push(file);
        } catch (error) { failures.push(fileFailure(path, error)); }
      }
      return { cancelled: false, files, failures };
    },
    'project:createDeliverable': async ({ projectId, relPath, text, uploadId }) => {
      requireActive(projectId);
      const extension = extname(relPath).toLowerCase(); let data;
      if (extension === '.docx' || extension === '.xlsx') {
        if (!docWorkerHost) throw new CrewLinkError('doc/worker-unavailable');
        ({ data } = await docWorkerHost.parse({ kind: 'write-office-text', extension, data: Buffer.from(text) }));
      }
      else if (['.txt', '.md', '.csv', '.json'].includes(extension)) data = Buffer.from(text);
      else throw new CrewLinkError('file/unsupported-format');
      return runtime.fileGateway.createDeliverable({ projectId, relPath, data, uploadId, sha256: sha256(data), actor });
    },
    'project:openDir': async ({ projectId }) => {
      const root = runtime.fileGateway.projectDirectory({ projectId, actor });
      const error = await openPath(root); if (error) throw new CrewLinkError('file/open-failed'); return { opened: true };
    },
    'chat:unread': ({roomId,after,through}) => {
      requireRoomId(roomId);
      const rows=[];
      let count=0;
      for (const message of store.ownerMessagesNewest(roomId,actor,null,{after,before:through+1,ascending:true})) {
        if (message.authorPrincipalId !== principalOf(actor) && (message.text || message.attachments?.length))
          rows.push(messagePreview(message));
        if (++count===100) return {rows,cursor:message.seq};
      }
      return {rows,cursor:null};
    },
    'chat:markRead': ({roomId,messageId}) => store.markRead(requireRoomId(roomId),messageId,actor),
    'chat:listMessages': input => {
      const roomId = room(input), titles = new Map();
      const page = { messages:[], pins:[], older:false, newer:false };
      if (input.page) {
        const target = input.around && visibleRoomMessages(roomId,input.around)[0];
        if (input.around && !target) throw new CrewLinkError('chat/message-unavailable');
        function take(range, count) {
          const rows = [];
          for (const message of store.ownerMessagesNewest(roomId,actor,null,range)) {
            if (rows.length === count) { page[range.ascending?'newer':'older']=true; break; }
            rows.push(message);
          }
          return range.ascending ? rows : rows.reverse();
        }
        page.messages = target
          ? [...take({before:target.seq},25),target,...take({after:target.seq,ascending:true},34)]
          : take({before:input.before,after:input.after,ascending:Boolean(input.after)},60);
        const ids = settings.preferences.pinnedMessages?.find(group=>group.roomId===roomId)?.messageIds ?? [];
        page.pins = ids.flatMap(id=>visibleRoomMessages(roomId,id)).map(messagePreview);
      }
      const messages = input.page ? page.messages : visibleRoomMessages(roomId,input.messageId);
      store.markChoices(messages, actor);
      const prompts = new Map(messages.filter(row=>row.role==='user' && row.authorPrincipalId===principalOf(actor))
        .map(row=>[row.messageId,row]));
      for (const failure of runtime.runLedger.chatFailures(roomId,[...prompts.keys()])) {
        const employeeId = failure.principal.slice(6);
        const message = prompts.get(failure.messageId);
        (message.failures ??= []).push({runId:failure.runId,employeeId,reason:chatFailureReason(failure),
          canContinue:failure.status !== 'outcome_unknown'});
      }
      for (const message of messages) {
        if (message.process?.some(step => step.toolName === 'write_local_file' && step.fileReceipt)) {
          const local = runtime.engine.localFileReferences(message,actor);
          for (const step of message.process) {
            if (step.toolName === 'write_local_file' && step.fileReceipt) step.fileReceipt = local.get(step.fileReceipt.id);
          }
        }
        const paths = deliveredPaths(message);
        if (paths.length || message.projectReferences) message.deliveryPaths = paths;
        delete message.projectReferences;
        if (message.contextTrace) message.contextTrace = runtime.knowledge.summarizeTrace(message.contextTrace, actor, titles);
        if (message.thinking || message.process?.length || message.toolCalls?.length) {
          message.hasProcess = true;
          delete message.thinking;
          message.toolCalls = (message.toolCalls ?? []).map(({ id, name }) => ({ id, name }));
          message.process = message.process.map(({ result, ...step }) => {
            const details = result?.details;
            if (step.toolName === 'create_deliverable' && details?.relPath && paths.includes(details.relPath))
              step.result = { details:{relPath:details.relPath} };
            if (step.toolName === 'business_draft' && details) step.result = { details: { draftId: details.draftId, name: details.name } };
            if (details?.summary && ['crewlink_plan_team', 'crewlink_propose_team_setup'].includes(step.toolName)) step.result = { details: { summary: details.summary } };
            return step;
          });
        }
      }
      return input.page ? page : messages;
    },
    'chat:trace': ({ roomId, messageId, section }) => {
      const [message] = visibleRoomMessages(roomId, messageId);
      if (!message) throw new CrewLinkError('chat/message-unavailable');
      if (section === 'choices') return store.submittedChoices(messageId, actor);
      if (section === 'process') {
        // A reply can be saved before the process exits. Resolve the terminal
        // receipt at read time without writing command output into chat history.
        const jobs = message.process?.filter(step=>step.toolName === 'run_shell' && step.result?.details?.jobId);
        if (jobs?.length && message.runId) {
          const calls = runtime.runLedger.getToolCalls(message.runId);
          for (const step of jobs) {
            const call = calls.find(row=>row.callId === step.callId);
            if (call?.outcome) step.outcome = step.result.details.status = call.outcome;
          }
        }
        return { thinking:message.thinking, toolCalls:message.toolCalls, process:message.process };
      }
      const trace = message.contextTrace;
      if (!trace) return [];
      const items = section === 'fixed' ? trace.items.slice(0, trace.fixedCount) : trace.items.slice(trace.fixedCount);
      return describeTrace({items}, message).items;
    },
    'chat:pickAttachments': async input => {
      const roomId = uploadRoom(input), paths = await pickFiles();
      if (!paths?.length) return { cancelled: true, attachments: [] };
      return { cancelled: false, ...await runtime.attachments.stageFiles(roomId, paths, actor) };
    },
    'chat:stageAttachment': input => runtime.attachments.stage(uploadRoom(input), input, actor),
    'chat:stageMarkdown': input => {
      const roomId = room(input);
      const cap = input.projectId && store.capabilities(roomId,actor);
      if (input.roomId || input.dmRoomId || (input.projectId && (!cap.fileIds.includes(roomId) || !cap.canChat)))
        throw new CrewLinkError('auth/file-access-denied');
      return runtime.attachments.stageMarkdown(roomId, input.text, actor);
    },
    'chat:openDraftMarkdown': ({roomId, attachmentId}) => {
      const draft = handlers['draft:read']({roomId}).draft;
      if (!draft?.attachments.some(file => file.id === attachmentId && file.mime === 'text/markdown') ||
          (store.getProject(roomId)?.joinedLinkId && !store.capabilities(roomId,actor).allowExternalDownload))
        throw new CrewLinkError('auth/file-access-denied');
      return delivery.openMarkdown(runtime.attachments.readBytes(roomId,attachmentId,actor).data);
    },
    'chat:stageImageBytes': input => {
      const targetRoom = uploadRoom(input);
      const cleaned = input.dataBase64.replace(/\s+/g, '');
      if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) throw new CrewLinkError('attachment/invalid-image');
      const data = Buffer.from(cleaned, 'base64');
      if (!data.length) throw new CrewLinkError('attachment/invalid-image');
      if (data.length > MAX_FILE_BYTES) throw new CrewLinkError('file/quota-exceeded');
      return runtime.attachments.stageBytes(targetRoom, { data, mime: input.mime, name: input.name }, actor);
    },
    'chat:pasteClipboard': async input => {
      const targetRoom = uploadRoom(input);
      let content;
      try { content = await readClipboardAttachments(input.filesOnly); }
      catch (error) {
        if (error instanceof CrewLinkError) throw error;
        throw new CrewLinkError('attachment/clipboard-unavailable');
      }
      if (content.paths?.length) return runtime.attachments.stageFiles(targetRoom, content.paths, actor, input.limit);
      if (input.filesOnly || !content.data?.length) return { attachments: [], failures: [] };
      const attachment = await runtime.attachments.stageBytes(targetRoom, { data: content.data, mime: 'image/png' }, actor);
      return { attachments: [attachment], failures: [] };
    },
    'chat:pasteClipboardImage': async input => {
      const targetRoom = uploadRoom(input);
      const { data } = await readClipboardAttachments();
      if (!data || !data.length) return { empty: true, attachment: null };
      const attachment = await runtime.attachments.stageBytes(targetRoom, { data, mime: 'image/png', name: input.name }, actor);
      return { empty: false, attachment };
    },
    'attachment:readPreview': async ({ roomId, attachmentId }) => {
      const check = () => {
        requireRoomId(roomId);
        const project = store.getProject(roomId);
        if (!project) return;
        partner.assertAttachmentAccess(roomId,attachmentId);
        const cap = store.capabilities(roomId,actor);
        if (project.status!=='active' || !cap.roomIds.includes(roomId) || cap.fileGrant==='chat_only' || (project.joinedLinkId && !cap.allowExternalDownload)) throw new CrewLinkError('auth/file-access-denied');
      };
      check();
      const preview = await runtime.attachments.preview(roomId, attachmentId);
      check();
      return preview;
    },
    'chat:senders': ({ roomId }) => {
      requireRoomId(roomId);
      return conversationSenders(store.ownerMessagesNewest(roomId, actor, null, { ascending:true }), roomId, store, actor);
    },
    'chat:search': input => {
      requireRoomId(input.roomId);
      const matches = searchMessages(store.ownerSearchMessages(input, actor), input);
      if (!['all','file'].includes(input.filter)) return matches;
      const projects = input.allRooms ? store.listProjects() : [store.getProject(input.roomId)];
      const items = input.paged ? matches.results : matches;
      for (const item of items) {
        item.attachments = item.attachments.flatMap(file => {
          if (!file.relPath) return [file];
          try {
            const version = delivery.recordedVersion({roomId:item.roomId,messageId:item.messageId,kind:'project-file',relPath:file.relPath});
            return [{...file,...version}];
          } catch { return []; }
        });
      }
      if (input.cursor || (input.senderId && input.senderId !== principalOf(actor))) return matches;
      for (const project of projects) {
        if (project?.status !== 'active' || !project.localDir || project.ownerPrincipalId !== principalOf(actor)) continue;
        const cap = store.capabilities(project.id,actor);
        if (!cap.roomIds.includes(project.id) || cap.fileGrant === 'chat_only') continue;
        for (const file of runtime.fileGateway.projectFileHistory({projectId:project.id,actor,includeDigest:true})) {
          if (!file.imported || !isProjectReference(file.path) || file.recordedAt < input.from || file.recordedAt >= input.until ||
              !file.path.toLocaleLowerCase().includes(input.query.trim().toLocaleLowerCase())) continue;
          items.push({ roomId:project.id, imported:true, senderId:principalOf(actor),senderName:'主动导入',
            createdAt:file.recordedAt, kind:'file', snippet:file.path, matchedField:'name',
            attachments:[{id:file.path,relPath:file.path,name:basename(file.path),size:file.size,kind:'file',
              ...delivery.recordedVersion({roomId:project.id,kind:'project-file',relPath:file.path,sha256:file.sha256,imported:true})}] });
        }
      }
      return matches;
    },
    'shell:revealPath': input => {
      if (!revealFile || !visibleRoomMessages(input.roomId,input.messageId).length)
        throw new CrewLinkError('delivery/file-unavailable');
      return runtime.engine.revealCreatedFile(input, actor, revealFile);
    },
    'interaction:respond': input => runtime.interactions.respond(input, actor),
    'chat:forward': async input => {
      // Resolve the source after the remote grant refresh. There must be no
      // await between checking the original audience and publishing a copy.
      const linkId = store.getProject(input.targetConversationId)?.joinedLinkId;
      if (linkId && remoteRoom(joinedById(linkId))) await partner.ensureRemote(linkId);
      return handlers['chat:send'](forwardInput(input, store, actor, visibleRoomMessages));
    },
    'chat:send': async (input, awaitCompletion = false, checkPaused) => {
      if (input.externalMentionIds && (!input.projectId || input.employeeId || input.employeeIds?.length ||
          input.remoteEmployeeIds || input.delivery || input.vision || input.roomId || input.dmRoomId))
        throw new CrewLinkError('chat/invalid-room');
      if (input.remoteEmployeeIds && (!input.projectId || input.employeeId || input.employeeIds?.length ||
          input.roomId || input.dmRoomId || input.delivery || input.vision)) throw new CrewLinkError('chat/invalid-room');
      const joinedId = input.projectId && store.getProject(input.projectId)?.joinedLinkId;
      if (joinedId) {
        if (input.externalMentionIds) throw new CrewLinkError('chat/invalid-room');
        const link = joinedById(joinedId);
        if (!input.forwarded && remoteRoom(link)) await partner.ensureRemote(joinedId);
        if (!store.capabilities(input.projectId,actor).canChat) throw new CrewLinkError('auth/chat-denied');
        if (input.vision || input.delivery) throw new CrewLinkError('auth/file-access-denied');
      }
      // An old composer can expand a broadcast to all employee IDs. Keep
      // only concrete names also present in this message, on either side.
      if (input.projectId && !awaitCompletion && !input.meetingSource && mentionsAll(input.text) &&
          (input.employeeIds?.length || input.employeeId || input.remoteEmployeeIds)) {
        const project = requireActive(input.projectId);
        if (!joinedId) partner.decorateMembers([project]);
        const roster = joinedId ? joinedMembers(project,joinedById(joinedId),store.listEmployees(),store.getUserProfile())
          : hostMentionMembers(project,store.listEmployees());
        const { targets } = projectMentions(input.text, roster, Boolean(joinedId));
        const named = (input.remoteEmployeeIds ?? input.employeeIds ?? [input.employeeId]).filter(id=>targets.includes(id));
        input = input.remoteEmployeeIds ? { ...input, remoteEmployeeIds:named.length ? named : undefined } :
          { ...input, employeeIds:named.length > 1 ? named : undefined, employeeId:named.length === 1 ? named[0] : undefined };
        if (!named.length) delete input.vision;
      }
      // A published form is a human group post. Do not invoke an employee or interpret it as a partner DM.
      if (input.roomId && store.getProject(input.roomId) && Object.keys(input).every(key => ['roomId','text'].includes(key))) {
        const marker = /\[crewlink-form:([A-Za-z0-9_.:-]{1,256})\|[^\[\]\r\n]{1,80}\]$/.exec(input.text);
        if (marker) {
          const project = requireActive(input.roomId);
          const cap = store.capabilities(project.id, actor);
          if (project.joinedLinkId || !cap.canChat || !cap.roomIds.includes(project.id) ||
              !runtime.business.list({}, actor).some(app => app.id === marker[1])) throw new CrewLinkError('auth/chat-denied');
          const message = store.appendMessage({roomId:project.id, text:input.text, role:'user',
            authorLabel:store.getUserProfile().displayName, visibilityScope:'room_public',
            audience:project.members.map(member => member.principalId)}, actor);
          forwardEvent({type:'message', roomId:project.id, message});
          return {message};
        }
      }
      if (input.vision && (input.employeeIds || input.dmRoomId || input.roomId || input.vision.employeeId !== input.employeeId))
        throw new CrewLinkError('attachment/vision-changed');
      const roomId = room(input);
      const humanPost = input.projectId && !input.employeeId && !input.employeeIds?.length && !input.remoteEmployeeIds;
      // A plain photo does not wait for OCR or require a vision model.
      const attachments = input.attachments?.length ? await runtime.attachments.prepare(roomId, input.attachments, actor,
        {original:Boolean(input.vision || humanPost || input.remoteEmployeeIds)}) : [];
      checkPaused?.();
      input = { ...input, attachments };
      if (!input.employeeIds?.length) delete input.employeeIds;
      if (input.remoteEmployeeIds)
        return assignPartner(input.projectId,input.remoteEmployeeIds,input.text,undefined,input.triggerMessageId,attachments,input.replyTo);
      if (humanPost) {
        const project = requireActive(roomId);
        const cap = store.capabilities(roomId, actor);
        if (!cap.canChat || !cap.roomIds.includes(roomId) || (!input.text.trim() && !attachments.length))
          throw new CrewLinkError('auth/chat-denied');
        if (input.externalMentionIds) {
          partner.decorateMembers([project]);
          const { externalIds, targets, ambiguous } = projectMentions(input.text, hostMentionMembers(project,store.listEmployees()), false);
          if (ambiguous || targets.length || input.externalMentionIds.length !== externalIds.length ||
              input.externalMentionIds.some(id => !externalIds.includes(id))) throw new CrewLinkError('auth/not-member');
        }
        const previous = input.triggerMessageId && store.getMessage(input.triggerMessageId);
        if (previous) {
          if (previous.roomId !== roomId || previous.authorPrincipalId !== principalOf(actor) || previous.text !== input.text ||
              previous.replyTo?.messageId !== input.replyTo?.messageId || previous.attachments.length !== attachments.length ||
              previous.attachments.some((file,i)=>file.id !== attachments[i].id)) throw new CrewLinkError('message/trigger-conflict');
          return { message: previous };
        }
        const message = store.appendMessage({ roomId, messageId: input.triggerMessageId, text: input.text, role:'user',
          attachments, replyTo: input.replyTo, forwarded:input.forwarded, groupUpload:!project.joinedLinkId && attachments.length > 0,
          authorLabel: store.getUserProfile().displayName, visibilityScope: 'room_public',
          audience: project.members.map(member => member.principalId) }, actor);
        forwardEvent({ type: 'message', roomId, message });
        return { message };
      }
      if (input.delivery) {
        input.revision = delivery.revision({ ...input.delivery, roomId, messageId: input.replyTo?.messageId });
      }
      if (input.roomId || input.dmRoomId) {
        const result = store.sendPeerMessage({ ...input, roomId }, actor);
        for (const mirrored of result.mirroredMessages) for (const attachment of attachments) runtime.attachments.shareToRoom(roomId, mirrored.roomId, attachment.id, actor);
        for (const message of [result.message, ...result.mirroredMessages]) for (const listener of listeners) {
          try { listener(publicValue({ type: 'message', roomId: message.roomId, message })); } catch { /* Detached renderer. */ }
        }
        return result;
      }
      if (input.waitForAll) {
        const targets = input.employeeIds ?? [input.employeeId ?? 'steward'];
        if (targets[0] && runtime.engine.isBusy(roomId,targets)) throw new CrewLinkError('run/employee-busy');
      }
      if (input.employeeIds?.length) {
        if (input.employeeId || !input.projectId) throw new CrewLinkError('chat/invalid-room');
        const group = runtime.engine.startGroupRuns(input, actor);
        return { runId: group.runs[0]?.runId, attemptId: group.runs[0]?.attemptId, runs: group.runs.map(({ runId, attemptId, employeeId }) => ({ runId, attemptId, employeeId })), skippedEmployeeIds: group.skippedEmployeeIds };
      }
      const handle = runtime.engine.startRun({ ...input, waitForAll:true }, actor);
      return awaitCompletion ? handle : { runId:handle.runId, attemptId:handle.attemptId };
    },
    'chat:steer': input => {
      if (input.vision) {
        requireRoomId(input.roomId);
        if (input.attachments.some(({id})=>runtime.attachments.get(input.roomId,id).kind!=='image'))
          throw new CrewLinkError('attachment/vision-format');
      }
      return runtime.engine.steerRun(input,actor);
    },
    'chat:chain': input => runtime.engine.controlChain(input,actor),
    'chat:continueRun': input => {
      requireRoomId(input.roomId);
      const {runId,attemptId} = runtime.engine.continueRun(input,actor,delivery.revision);
      return {runId,attemptId};
    },
    'chat:commandJob': input => {
      const run = runtime.runLedger.getRun(input.runId);
      if (!run || run.roomId !== requireRoomId(input.roomId)) throw new CrewLinkError('chat/room-unavailable');
      return desktopCommandJob(store,actor,input,runtime.runLedger);
    },
    'chat:cancelRun': ({ runId }) => runtime.engine.cancelRun(runId, actor).then(({ runId, status }) => ({ runId, status })),
    // Only a parsed invite label and a digest leave this process. Recheck the
    // clipboard on click so replacing the code cannot change the chosen room.
    'clipboard:inspectInvite': () => {
      try {
        const text = readClipboardText();
        if (!text || text.length > 8192) return null;
        const code = text.trim();
        return { label:store.previewInvite(code,actor).label, digest:sha256(code) };
      } catch { return null; }
    },
    'link:joinClipboard': ({ digest,broughtEmployeeIds=[] }) => projectInvite(clipboardCode(digest),broughtEmployeeIds),
    'clipboard:writeText': async ({ text }) => {
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 1024 * 1024) throw new CrewLinkError('ipc/invalid-payload');
      await writeClipboard(text); return { copied: true };
    },
    'approval:decide': ({ approvalId, decision }) => runtime.approvalGateway.decideApproval(approvalId, actor, decision),
    'approval:listGrants': input => runtime.approvalGateway.listActiveGrants(input),
    'approval:revokeGrant': ({ grantId }) => runtime.approvalGateway.revokeGrant(grantId, actor),
    'approval:revokeAllGrants': () => runtime.approvalGateway.revokeAllGrants(actor),
    'usage:summary': input => legacyUsage(summary(input)),
  };
  runtime.engine.setOrganizationActions?.({ redact:value => publicValue(value), deleteEmployee:handlers['employee:delete'], dissolveProject:dissolve });
  let keysByLength = [], keyRevision;
  function rememberKeys() {
    if (!secretService) return;
    const revision = secretService.revision;
    // Retain rotated keys for in-flight replies. Unversioned adapters still refresh on every call.
    if (revision !== undefined && revision === keyRevision) return;
    const count = knownKeys.size;
    for (const name of [...store.listProviderAccounts().map(x => providerSecretName(x.id)), ...runtime.providerRegistry.presets().map(x => `provider.${x.id}`)]) {
      if (secretService?.has(name)) { const key = secretService.get(name); if (key) knownKeys.add(key); }
    }
    // An unavailable keychain must not prevent startup or switching back to offline ASR.
    try {
      const asrKey = store.getMeetingApiKey();
      if (asrKey) knownKeys.add(asrKey);
    } catch (error) { if (error.code !== 'meeting/key-storage') throw error; }
    if (knownKeys.size !== count) keysByLength = [...knownKeys].sort((a,b) => b.length - a.length);
    keyRevision = revision;
  }
  const redact = text => keysByLength.reduce((value, key) => value.replaceAll(key, '[密钥已隐藏]'), text);
  const clean = item => typeof item === 'string' ? redact(item) : Array.isArray(item) ? item.map(clean) : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([k, v]) => [k, clean(v)])) : item;
  const publicValue = value => { rememberKeys(); return clean(value); };
  function mirrorAttachment(source, target, id) {
    const targetId = randomUUID();
    runtime.attachments.shareToRoom(source,target,id,actor,targetId);
    const file = runtime.attachments.get(target,targetId);
    return {...file,name:publicText(publicValue(file.name)) || '附件'};
  }
  store.setPartnerAttachmentMirror(mirrorAttachment,actor);
  store.setPartnerRedactor(publicValue,actor);
  runtime.engine.setPartnerAssignment?.(assignPartner);
  function emit(event) {
    if (event.type === 'partner_changed' || event.type === 'message' || event.type === 'schedules_changed' || event.type === 'knowledge_changed' || event.type === 'prompt_delta') {
      for (const listener of listeners) { try { listener(structuredClone(event)); } catch { /* Detached renderer. */ } }
      return;
    }
    if (event.type === 'run_status' && ['committed', 'failed', 'cancelled', 'interrupted', 'outcome_unknown'].includes(event.status)) {
      activeRuns.delete(event.runId);
    }
    else {
      const run = activeRuns.get(event.runId) ?? { startedAt:event.startedAt ?? Date.now(), employeeId:event.employeeId, runId: event.runId, roomId: event.roomId, status: 'running', text: '', thinking: '', tools: {} };
      run.visibilityScope = event.visibilityScope;
      if (event.chain) run.chain = event.chain;
      if (event.chainRootId) run.chainRootId = event.chainRootId;
      if (event.rootEmployeeIds) run.rootEmployeeIds = event.rootEmployeeIds;
      if (event.contextTrace) run.contextTrace = event.contextTrace;
      if (event.type === 'activity') Object.assign(run, activityUpdate(run, event));
      if (event.type === 'run_status') run.status = event.status;
      if (event.type === 'text_delta') run.text += event.delta;
      if (event.type === 'thinking_delta') run.thinking += event.delta;
      if (event.type === 'tool_start' && run.text) Object.assign(run, toolTurnTrace(run));
      if (event.type === 'tool_start' || event.type === 'tool_end') run.tools[event.callId] = liveTool(event);
      activeRuns.set(event.runId, run);
    }
    for (const listener of listeners) { try { listener(structuredClone(event)); } catch { /* A detached renderer cannot interrupt a run. */ } }
  }
  function messagePreview({roomId,messageId,seq,createdAt,authorPrincipalId,authorLabel,text,attachments}) {
    return {roomId,messageId,seq,createdAt,authorPrincipalId,authorLabel,text:text || (attachments?.length?'[附件]':'')};
  }
  function splitDelta(value) {
    const text = redact(value);
    // Hold only a suffix that can still become a key in the next provider chunk.
    let held = 0;
    for (const key of knownKeys) for (let n = Math.min(key.length - 1, text.length); n > held; n--) {
      if (text.endsWith(key.slice(0, n))) { held = n; break; }
    }
    return held ? [text.slice(0, -held), text.slice(-held)] : [text, ''];
  }
  function forwardEvent(event) {
    if (event.type === 'run_status' && event.messageId && event.status === 'committed') {
      const message = store.getMessage(event.messageId);
      if (message?.roomId === event.roomId && message.audience.includes(principalOf(actor))) event.message=messagePreview(message);
    }
    if (event.contextTrace) event.contextTrace = describeTrace(event.contextTrace, event);
    rememberKeys();
    if (event.discardDraft) {
      pendingDeltas.delete(event.runId + ':text_delta');
      pendingDeltas.delete(event.runId + ':thinking_delta');
    }
    if (['text_delta', 'thinking_delta'].includes(event.type)) {
      const id = `${event.runId}:${event.type}`;
      const [delta, held] = splitDelta((pendingDeltas.get(id)?.delta ?? '') + event.delta);
      if (held) pendingDeltas.set(id, { ...event, delta: held }); else pendingDeltas.delete(id);
      if (delta) emit(clean({ ...event, delta }));
    } else {
      if (event.type === 'run_status' && ['committed', 'failed', 'cancelled', 'interrupted', 'outcome_unknown'].includes(event.status)) {
        for (const [id, pending] of pendingDeltas) if (pending.runId === event.runId) {
          // A terminal owner-only status must not revive a file-scoped content event after revocation.
          if (event.visibilityScope !== 'owner_only') emit(clean({ ...pending, delta: '[密钥片段已隐藏]' }));
          pendingDeltas.delete(id);
        }
      }
      emit(clean(event));
    }
  }
  rememberKeys();
  const unsubscribe = runtime.engine.subscribe(actor, forwardEvent, ({ runId, roomId, status }) => {
    // Content events can be suppressed after revocation, including during an automatic handoff.
    if (activeRuns.has(runId)) forwardEvent({ type:'run_status', runId, roomId, status,
      visibilityScope:'owner_only', audience:[principalOf(actor)], fileIds:[] });
  });
  // Resume scoped work only after the desktop listeners and model bindings are ready.
  runtime.completeStartup();
  runtime.autoMemory.start(actor, emit);
  runtime.scheduler.start(actor, input => handlers['chat:send'](input, true), emit);
  let closing;
  const unregister = runtime.onClose(close);
  function close() {
    if (closing) return closing;
    closing = partner.close().finally(unregister);
    runtime.scheduler.dispose(); runtime.autoMemory.dispose();
    images.close(); companion.close(); discussions.close(); meetings.close(); team.close(); delivery.close();
    unsubscribe(); listeners.clear(); pendingDeltas.clear(); knownKeys.clear(); keysByLength = []; activeRuns.clear();
    return closing;
  }
  return {
    handlers, publicValue,
    recordError(channel) { try { runtime.audit.record({kind:'ipc',action:channel.replace(':','_').toLowerCase(),status:'failed'}); } catch { /* Keep the operation error. */ } },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    close,
  };
}
