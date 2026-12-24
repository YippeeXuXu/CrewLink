import { HISTORY_SCOPES } from '../packages/shared/history-scope.js';
import { EXTERNAL_ACCESS_LEVELS } from '../packages/shared/external-grants.js';
import { CHAT_LIMITS, COORDINATION_MODES } from '../packages/shared/collaboration-limits.js';
import { safeExternalUrl } from '../packages/shared/external-url.js';
import { isUpdateUrl, isUpdateVersion } from '../packages/runtime/hot-updater.mjs';
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';
import { isAvatarImage, AVATAR_IMAGE_LIMIT } from '../packages/shared/avatar-image.js';
import { REASONING_EFFORTS } from '../packages/shared/model-reasoning.js';

export function validateSchema(value, schema) {
  const fail = () => { throw new CrewLinkError('ipc/invalid-payload'); };
  if (value === null && schema?.nullable) return value;
  if (!schema || !['object', 'string', 'number', 'boolean', 'array'].includes(schema.type)) fail();
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length > (schema.maxItems ?? 1000)) fail();
    for (const item of value) validateSchema(item, schema.items);
  } else if (schema.type === 'object') {
    if (!value || Array.isArray(value) || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail();
    const fields = schema.properties ?? {};
    if (Object.keys(value).some(key => !Object.hasOwn(fields, key))) {
      if (!schema.additionalProperties) fail();
      for (const [key, item] of Object.entries(value)) if (!Object.hasOwn(fields, key)) validateSchema(item, schema.additionalProperties);
    }
    for (const [key, rule] of Object.entries(fields)) {
      if (!Object.hasOwn(value, key)) { if (!rule.optional) fail(); }
      else validateSchema(value[key], rule);
    }
  } else {
    if (typeof value !== schema.type) fail();
    if (schema.type === 'string' && (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? 65536) || (schema.pattern && !schema.pattern.test(value)))) fail();
    if (schema.type === 'number' && (!Number.isFinite(value) || (schema.integer && !Number.isSafeInteger(value)) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) fail();
    if (schema.enum && !schema.enum.includes(value)) fail();
  }
  if (schema.validate && !schema.validate(value)) fail();
  return value;
}
export function validateDevOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new CrewLinkError('ipc/invalid-dev-origin');
  return url.origin;
}
export function assertTrustedSender(event, { fileUrl, devOrigin, webContentsId }) {
  const frame = event?.senderFrame;
  if (!frame || frame !== event?.sender?.mainFrame || event.sender.id !== webContentsId || frame.parent) throw new CrewLinkError('ipc/untrusted-sender');
  try {
    const url = new URL(frame.url);
    const file = fileUrl ? new URL(fileUrl) : null;
    const trustedFile = url.protocol === 'file:' && file && url.hostname === file.hostname && url.pathname === file.pathname && !url.search;
    const trustedDev = devOrigin && url.protocol === 'http:' && url.origin === validateDevOrigin(devOrigin) && !url.username && !url.password;
    if (!trustedFile && !trustedDev) throw new Error('untrusted');
  } catch { throw new CrewLinkError('ipc/untrusted-sender'); }
}
export class IpcRouter {
  #routes = new Map(); #trust;
  constructor(trust) { this.#trust = trust; }
  register(channel, schema, handler) {
    if (typeof channel !== 'string' || !/^crewlink:[a-zA-Z.]+(?::[a-zA-Z]+)?$/.test(channel) || this.#routes.has(channel) || typeof handler !== 'function') throw new TypeError('Invalid or duplicate channel');
    this.#routes.set(channel, { schema, handler }); return this;
  }
  async dispatch(channel, event, payload) {
    assertTrustedSender(event, this.#trust);
    const route = this.#routes.get(channel);
    if (!route) throw new CrewLinkError('ipc/unknown-channel');
    validateSchema(payload, route.schema);
    return route.handler(payload);
  }
  attach(ipcMain) {
    for (const channel of this.#routes.keys()) ipcMain.handle(channel, (event, payload) => this.dispatch(channel, event, payload));
    return () => { for (const channel of this.#routes.keys()) ipcMain.removeHandler(channel); };
  }
}
export const EMPTY_PAYLOAD = Object.freeze({ type: 'object', properties: {} });
export const SECRET_NAME_SCHEMA = Object.freeze({ type: 'string', minLength: 1, maxLength: 64, pattern: /^[a-z][a-z0-9._-]*$/i });
export const HTTPS_URL_SCHEMA = Object.freeze({ type: 'string', minLength: 9, maxLength: 2048 });
export function assertHttpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) throw new CrewLinkError('ipc/invalid-external-url');
  return url.href;
}

const str = (maxLength = 256, optional = false, minLength = 1) => ({ type: 'string', minLength, maxLength, optional });
const ident = { ...str(), pattern: /^[A-Za-z0-9_.:-]+$/ };
const optional = rule => ({ ...rule, optional: true });
const choice = values => ({ type: 'string', enum: values });
const object = properties => ({ type: 'object', properties });
const answerFields = { selectedIds: optional({ type: 'array', items: str(64), maxItems: Number.MAX_SAFE_INTEGER }), customText: str(CHAT_LIMITS.text, true, 0) };
const schedule = {
  title:str(120), prompt:str(CHAT_LIMITS.text), targetType:choice(['dm','project']), roomId:optional(ident),
  employeeId:optional({...ident, nullable:true}), cronExpr:str(120), timezone:optional(str(80)),
  enabled:optional({type:'boolean'}), missedPolicy:optional(choice(['skip','run_once'])),
};
const schedulePatch = object(Object.fromEntries(Object.entries(schedule).map(([k,v]) => [k,optional(v)])));
const tone = choice(['indigo', 'emerald', 'amber', 'rose', 'violet', 'cyan', 'slate', 'coral']);
const avatar = { ...str(64), pattern: /^[a-z][a-z0-9-]*$/ };
const avatarImage = { ...str(AVATAR_IMAGE_LIMIT, true, 0), validate: isAvatarImage };
const effort = choice(REASONING_EFFORTS);
const vendor = choice(['magpie', 'deepseek', 'openai', 'anthropic', 'siliconflow', 'openrouter', 'custom']);
const accountId = { ...str(47), pattern: /^[A-Za-z0-9_-]+$/ };
const percent = optional({ type:'number', integer:true, minimum:1, maximum:99 });
const compaction = object({
  enabled:optional({type:'boolean'}), lightPercent:percent, aiPercent:percent,
  targetMinPercent:percent, targetMaxPercent:percent,
  model:optional({...object({providerAccountId:accountId,modelId:str(256)}),nullable:true}),
});
const modelList = { type: 'array', items: str(), maxItems: 10000 };
const ids = { type: 'array', items: ident, maxItems: 1000 };
const network = object({ mode: choice(['p2p_only', 'domain_preferred']), customDomainUrl: str(2048, false, 0), customRelayUrl: str(2048, false, 0), allowBrowserGuestFallback: { type: 'boolean' } });
const employeePermissions = {
  sandbox: optional(choice(['read_only','workspace_write','danger_full_access'])),
  approval: optional(choice(['on_request','never'])), reviewer: optional(choice(['user','auto_review'])),
};
const employeeFields = { instructions: optional(str(128000)), ...employeePermissions, name: str(120), role: optional(str(120, false, 0)), persona: optional(str(128000, false, 0)), modelTier: optional(choice(['default', 'reasoning', 'fast'])),
  avatarPreset: optional(avatar), avatarTone: optional(tone), avatarImage, templateKey: optional({ ...ident, nullable: true }), providerAccountId: optional({ ...accountId, nullable: true }), modelId: optional({ ...str(), nullable: true }), reasoningEffort: optional(choice(['inherit', ...REASONING_EFFORTS])) };
const templateUpdate = object({ templateKey: ident, patch: object({ avatarPreset: optional(avatar), avatarTone: optional(tone), avatarImage, prompt: optional(str(128000, false, 0)), providerAccountId: employeeFields.providerAccountId, modelId: employeeFields.modelId, reasoningEffort: employeeFields.reasoningEffort }), syncEmployees: optional({ type: 'array', items: object({ id: ident, before: str(128000, false, 0), persona: str(128000, false, 0) }), validate: rows => new Set(rows.map(row => row.id)).size === rows.length }) });
const linkKind = choice(['project_group', 'peer_dm']);
const projectId = { projectId: ident };
const member = { ...projectId, employeeId: ident };
const memberRole = choice(['coordinator', 'executor', 'member']);
const projectPermissions = { sandboxLimit: optional(choice(['inherit','read_only','workspace_write'])), allowAutoReview: optional({type:'boolean'}) };
const externalAccess = choice(EXTERNAL_ACCESS_LEVELS);
const historyScope = optional(choice(HISTORY_SCOPES));
const visionBinding = object({employeeId:ident,accountId,modelId:str(256),baseUrl:str(2048)});
const attachmentInput = { ...object({ id: optional(ident), path: optional(str(4096)), name: optional(str(255)), mime: optional(str(255)), size: optional({ type: 'number', integer: true, minimum: 0, maximum: 52428800 }) }), validate: value => Boolean(value.id) !== Boolean(value.path) };
const replyTo = object({ messageId: ident, senderName: str(120, true, 0), excerpt: str(4000, true, 0) });
const conversation = { projectId: optional(ident), employeeId: optional(ident), roomId: optional(ident), dmRoomId: optional(ident), kind: optional(choice(['employee_dm', 'peer_dm', 'project_group'])) };
import { PARTNER_SCHEMAS } from './partner-routes.mjs';
import { KNOWLEDGE_SCHEMAS } from './knowledge-routes.mjs';
import { DISCUSSION_SCHEMAS } from './discussion-routes.mjs';
import { COMPANION_SCHEMAS } from './companion-routes.mjs';
import { RETROSPECTIVE_SCHEMAS } from './retrospective-routes.mjs';
import { PROFILE_SCHEMAS } from './profile-routes.mjs';
import { EXCHANGE_SCHEMAS } from './exchange-routes.mjs';
import { IMAGE_SCHEMAS } from './image-routes.mjs';
import { MEETING_SCHEMAS } from './meeting-routes.mjs';
import { TEAM_SCHEMAS } from './team-routes.mjs';
import { OUTBOX_SCHEMAS } from './outbox-routes.mjs';
import { DELIVERY_SCHEMAS, revisionSchema } from './delivery-routes.mjs';
import { BUSINESS_SCHEMAS } from './business-routes.mjs';
export const DESKTOP_SCHEMAS = Object.freeze({
  ...COMPANION_SCHEMAS, ...RETROSPECTIVE_SCHEMAS, ...DISCUSSION_SCHEMAS, ...PROFILE_SCHEMAS, ...EXCHANGE_SCHEMAS, ...MEETING_SCHEMAS, ...IMAGE_SCHEMAS,
  ...KNOWLEDGE_SCHEMAS, ...PARTNER_SCHEMAS, ...TEAM_SCHEMAS, ...DELIVERY_SCHEMAS, ...OUTBOX_SCHEMAS, ...BUSINESS_SCHEMAS,
  'update:status': EMPTY_PAYLOAD,
  'update:check': EMPTY_PAYLOAD,
  'update:configure': object({source:{...str(2048, false, 0),validate:value => value === '' || isUpdateUrl(value)}}),
  'update:download': object({version:{...str(128),validate:isUpdateVersion}}),
  'update:rollback': EMPTY_PAYLOAD,
  'update:restart': EMPTY_PAYLOAD,
  'schedules:list': EMPTY_PAYLOAD,
  'schedules:create': { ...object(schedule), validate:x => Boolean(x.targetType === 'dm' ? x.employeeId : x.roomId) },
  'schedules:update': object({id:ident,patch:{...schedulePatch,validate:x=>Object.keys(x).length>0}}),
  'schedules:delete': object({id:ident}),
  'schedules:runNow': object({id:ident}),
  'schedules:retryFailed': object({id:ident,chainRootId:ident}),
  'schedules:history': object({id:ident}),
  'prompt:optimize': object({roomId:ident, requestId:ident, employeeId:optional(ident),
    draft:{...str(CHAT_LIMITS.text),validate:value=>Boolean(value.trim())},
    attachmentNames:{type:'array',maxItems:CHAT_LIMITS.attachments,items:{...str(4096),pattern:/^[^/\\\0\r\n]+$/}}}),
  'prompt:cancel': object({requestId:ident}),
  'operations:device': EMPTY_PAYLOAD,
  'operations:configure': object({lightMode:optional({type:'boolean'}),notifications:optional({type:'boolean'}),compaction:optional(compaction),
    promptModel:optional({...object({providerAccountId:accountId,modelId:str(256)}),nullable:true}), optimizerPrompt:str(CHAT_LIMITS.text,true,0),
    helpersEnabled:optional({type:'boolean'}), reviewerPrompt:str(4000,true,0), helperPrompt:str(4000,true,0),
    reviewer:optional({...object({providerAccountId:accountId,modelId:str(256)}),nullable:true})}),
  'operations:query': object({employeeId:optional(ident),projectId:optional(ident),level:optional(choice(['error','warning','info'])),risk:optional(choice(['low','medium','high'])),since:optional({type:'number',integer:true,minimum:0})}),
  'operations:summary': EMPTY_PAYLOAD,
  'operations:open': EMPTY_PAYLOAD,
  'runtime:bootstrap': object({ deferUsage:optional({type:'boolean'}), restoreUnread:optional({type:'boolean'}) }),
  'company:read': EMPTY_PAYLOAD,
  'company:update': object({ patch: object({ name: optional(str(200)), description: str(64000, true, 0) }) }),
  'project:read': object(projectId),
  'project:setExternalPolicy': object({ ...projectId, principalId: ident, accessLevel: externalAccess }),
  'mcp:save': object({ id: ident, values: { type: 'object', additionalProperties: str(16384, false, 0), validate: value => Object.keys(value).length <= 32 && Object.entries(value).every(([key, text]) => /^[A-Z][A-Z0-9_]*$/.test(key) && typeof text === 'string' && text.length <= 16384) }, enabled: { type: 'boolean' } }),
  'mcp:discover': object({ id: ident }),
  'mcp:import': object({ raw: str(16000) }),
  'dialog:pickSkillPath': EMPTY_PAYLOAD,
  'skill:list': EMPTY_PAYLOAD,
  'skill:syncLocal': object({ dirs: optional({ type: 'array', maxItems: 32, items: { ...str(4096), pattern: /^[^\x00]+$/ } }) }),
  'skill:restoreDefault': object({ id: ident }),
  'skill:save': object({ id: optional(ident), content: optional(str(262144)), enabled: optional({ type: 'boolean' }) }),
  'skill:delete': object({ id: ident }),
  'skill:importFromPath': object({ path: { ...str(4096), pattern: /^[^\x00]+$/ } }),
  'system:openExternal': object({ url: { ...str(8192), validate: value => Boolean(safeExternalUrl(value)) } }),
  'dialog:pickDirectory': object({ defaultPath: optional({ ...str(4096), pattern: /^[^\x00]+$/ }) }),
  'meeting:transcription': object({}),
  'meeting:saveTranscription': { ...object({
    engine: optional(choice(['local', 'cloud'])), baseUrl: optional(str(2048)), model: optional(str(256)),
    language: optional(str(32, false, 0)), apiKey: optional(str(16384, false, 0)),
  }), validate: input => Object.keys(input).length > 0 },
  'provider:saveAccount': object({ id: optional(accountId), vendor: optional(vendor), label: optional(str(120)), baseUrl: optional(str(2048)), apiKind: optional(choice(['openai-compatible', 'anthropic'])), manualModels: optional(modelList), removedModels: optional(modelList), enabled: optional({ type: 'boolean' }), apiKey: optional(str(16384, false, 0)) }),
  'provider:removeAccount': object({ accountId }),
  'provider:discoverAccountModels': object({ accountId }),
  'provider:discoverAccount': object({ accountId, metadataOnly: optional({ type: 'boolean' }) }),
  'provider:testConnection': object({ accountId: optional(accountId), baseUrl: optional(str(2048, false, 0)), apiKind: optional(choice(['openai-compatible', 'anthropic'])), apiKey: optional(str(16384, false, 0)), modelId: optional(str(256, false, 0)) }),
  'defaultModel:save': object({ providerAccountId: optional({ ...accountId, nullable: true }), modelId: optional({ ...str(), nullable: true }), reasoningEffort: effort }),
  'userProfile:save': object({ displayName: optional(str(120)), avatarPreset: optional(avatar), avatarTone: optional(tone), avatarImage }),
  'link:previewInvite': { ...object({inviteCode:optional(str(8192)),digest:optional({...str(64),pattern:/^[a-f0-9]{64}$/})}),
    validate:input => Boolean(input.inviteCode) !== Boolean(input.digest) },
  'link:setBroughtEmployees': object({linkId:ident,employeeIds:{type:'array',items:ident,maxItems:100}}),
  'link:createInvite': object({ kind: linkKind, historyScope, shareHistory: optional({type:'boolean'}), projectId: optional(ident), label: optional(str(120)), accessLevel: optional(externalAccess) }),
  'link:joinByCode': object({ inviteCode: str(8192), broughtEmployeeIds: optional({ type: 'array', items: ident, maxItems: 100 }) }),
  'link:updateInviteGrant': { ...object({ linkId: ident, accessLevel: optional(externalAccess), historyScope, shareHistory:optional({type:'boolean'}) }),
    validate:input => input.accessLevel !== undefined || input.historyScope !== undefined || input.shareHistory !== undefined },
  'link:revokeInvite': object({ linkId: ident }),
  'link:removePeer': object({ linkId: ident, peerId: ident }),
  'link:leaveJoined': object({ linkId: ident }),
  'preferences:save': object({ meetingMinutesFormat: optional({ ...str(4000, false, 0), pattern: /^[^\x00]*$/u }), pinnedMessages:optional({type:'array',maxItems:Number.MAX_SAFE_INTEGER,items:object({roomId:ident,messageIds:{type:'array',maxItems:Number.MAX_SAFE_INTEGER,items:ident}})}),quickCommands:optional({type:'array',maxItems:Number.MAX_SAFE_INTEGER,items:object({name:str(40),text:str(4000)})}), network: optional(network), theme: optional(choice(['light', 'dark', 'system'])), accent: optional(choice(['blue', 'green', 'orange'])), showThinking: optional({ type: 'boolean' }), defaultWorkDir: optional(str(4096, false, 0)), pinnedRoomKeys: optional({ type: 'array', maxItems: Number.MAX_SAFE_INTEGER, items: { ...str(265), pattern: /^(employee|project|peer):[A-Za-z0-9_.:-]{1,256}$/ } }) }),
  'employee:create': object(employeeFields),
  'employee:update': object({ employeeId: ident, patch: object({ ...Object.fromEntries(Object.entries(employeeFields).map(([key, rule]) => [key, optional(rule)])), unbindTemplate: optional({type:'boolean', enum:[true]}), restoreStandardTools: optional({type:'boolean'}) }) }),
  'employee:batchUpdate': object({
    employeeIds: { ...ids, validate: values => values.length > 0 && new Set(values).size === values.length },
    patch: { ...object({ providerAccountId: optional(accountId), modelId: optional(str()), followDefault: optional({ type: 'boolean', enum: [true] }),
      role: optional(str(120)), instructions: employeeFields.instructions, ...employeePermissions, unbindTemplate: optional({type:'boolean',enum:[true]}),
      reasoningEffort: employeeFields.reasoningEffort }),
      validate: p => Boolean(p.modelId) === Boolean(p.providerAccountId) && !(p.followDefault && p.modelId) &&
        Boolean(p.sandbox || p.approval || p.reviewer || p.unbindTemplate || p.role || p.instructions || p.modelId || p.followDefault || p.reasoningEffort) },
  }),
  'employee:undoBatchUpdate': object({ undoId: ident }),
  'employee:delete': object({ employeeId: ident }),
  'template:update': templateUpdate,
  'template:previewSync': templateUpdate,
  'template:reset': object({ templateKey: ident }),
  'employee:applyTemplate': object({ templateKey: ident }),
  'project:create': object({ memberIds: optional({ type:'array', items:ident, maxItems:CHAT_LIMITS.targets }), includeSteward: optional({type:'boolean'}), coordinationMode: optional(choice(COORDINATION_MODES)), ...projectPermissions, allowExternalDownload: optional({ type: 'boolean' }), goal: str(64000, true, 0), description: str(64000, true, 0), name: str(200), workspaceDir: optional(str(4096, false, 0)), localDir: optional(str(4096, false, 0)) }),
  'project:update': object({ ...projectId, patch: object({ coordinationMode: optional(choice(COORDINATION_MODES)), ...projectPermissions, allowExternalDownload: optional({ type: 'boolean' }), goal: str(64000, true, 0), description: str(64000, true, 0), name: optional(str(200)), workspaceDir: optional(str(4096)), localDir: optional(str(4096)) }) }),
  'project:archive': object(projectId),
  'project:dissolve': object(projectId),
  'project:importFiles': object(projectId),
  'project:addMember': object({ ...member, role: optional(memberRole) }),
  'project:removeMember': object(member),
  'project:updateMemberRole': object({ ...member, role: memberRole }),
  'project:setExternalDownload': object({ ...projectId, allowExternalDownload: { type: 'boolean' } }),
  'project:listFiles': object({ ...projectId, historyOnly: optional({ type: 'boolean' }), withMetadata: optional({ type: 'boolean' }) }),
  'project:readFile': object({ ...projectId, relPath: str(4096) }),
  'project:createDeliverable': object({ ...projectId, relPath: str(4096), text: str(500000, false, 0), uploadId: ident }),
  'project:openDir': object(projectId),
  'chat:unread': object({roomId:ident,after:{type:'number',integer:true,minimum:0},through:{type:'number',integer:true,minimum:1,maximum:Number.MAX_SAFE_INTEGER-1}}),
  'chat:markRead': object({roomId:ident,messageId:ident}),
  'chat:listMessages': {
    ...object({...conversation, messageId:optional(ident), page:optional({type:'boolean'}), around:optional(ident),
      before:optional({type:'number',integer:true,minimum:1}),after:optional({type:'number',integer:true,minimum:1})}),
    validate:x=>!(x.page && x.messageId) && [x.before,x.after,x.around].filter(Boolean).length <= (x.page ? 1 : 0),
  },
  'chat:trace': object({ roomId: ident, messageId: ident, section: choice(['process', 'fixed', 'recalled', 'choices']) }),
  'chat:pickAttachments': object(conversation),
  'chat:stageAttachment': object({ ...conversation, path: str(4096), name: optional(str(255)), mime: optional(str(255)), size: optional({ type: 'number', integer: true, minimum: 0, maximum: 52428800 }) }),
  'chat:stageMarkdown': object({ ...conversation, text: str(CHAT_LIMITS.text) }),
  'chat:openDraftMarkdown': object({ roomId: ident, attachmentId: ident }),
  'chat:stageImageBytes': object({ ...conversation, mime: choice(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']), name: optional(str(255)), dataBase64: str(Math.ceil(52428800 * 4 / 3) + 16) }),
  'chat:pasteClipboard': object({ ...conversation, filesOnly: optional({ type: 'boolean' }), limit: optional({ type: 'number', integer: true, minimum: 1, maximum: CHAT_LIMITS.attachments }) }),
  'chat:pasteClipboardImage': object({ ...conversation, name: optional(str(255)) }),
  'attachment:readPreview': object({ roomId: ident, attachmentId: ident }),
  'chat:senders': object({ roomId: ident }),
  'chat:search': object({
    roomId: ident, query: str(1000, false, 0), filter: choice(['all', 'text', 'file', 'image']), senderId: optional(ident),
    allRooms: optional({ type: 'boolean' }), paged: optional({ type: 'boolean' }),
    from: optional({ type: 'number', integer: true, minimum: 0 }), until: optional({ type: 'number', integer: true, minimum: 0 }),
    cursor: optional({ type: 'number', integer: true, minimum: 1 }), limit: optional({ type: 'number', integer: true, minimum: 1, maximum: 200 }),
  }),
  'shell:openCreatedFile': object({ roomId:ident, messageId:ident, receiptId:ident }),
  'shell:revealPath': object({ roomId:ident, messageId:ident, receiptId:ident }),
  'interaction:respond': object({ interactionId: ident, ...answerFields, answers: optional({ type: 'array', items: object(answerFields), maxItems: Number.MAX_SAFE_INTEGER }) }),
  'chat:forward': { ...object({ sourceConversationId: ident, targetConversationId: ident, note: str(CHAT_LIMITS.text, true, 0),
    messageIds: { type: 'array', items: ident, maxItems: Number.MAX_SAFE_INTEGER } }),
    validate: ({ sourceConversationId, targetConversationId, messageIds }) =>
      sourceConversationId !== targetConversationId && messageIds.length > 0 && new Set(messageIds).size === messageIds.length },
  'chat:send': object({ ...conversation,
    externalMentionIds:optional({type:'array',items:ident,maxItems:CHAT_LIMITS.targets,validate:ids => ids.length > 0 && new Set(ids).size === ids.length}),
    remoteEmployeeIds:optional({type:'array',items:ident,maxItems:CHAT_LIMITS.targets,validate:ids => ids.length > 0 && new Set(ids).size === ids.length}), delivery: optional(revisionSchema), vision: optional(visionBinding), waitForAll:optional({type:'boolean'}), employeeIds: optional({ type: 'array', items: ident, maxItems: CHAT_LIMITS.targets }), text: str(CHAT_LIMITS.text, false, 0), triggerMessageId: optional(ident), attachments: optional({ type: 'array', items: attachmentInput, maxItems: CHAT_LIMITS.attachments }), replyTo: optional(replyTo) }),
  'chat:steer': {
    ...object({ runId:ident, text:str(CHAT_LIMITS.text,false,0), triggerMessageId:optional(ident),
      roomId:optional(ident), vision:optional(visionBinding),
      attachments:optional({type:'array',items:object({id:ident}),maxItems:CHAT_LIMITS.attachments}) }),
    validate:({roomId,vision,attachments,triggerMessageId,text}) => vision
      ? Boolean(roomId && triggerMessageId && attachments?.length && new Set(attachments.map(a=>a.id)).size===attachments.length)
      : !roomId && !attachments && Boolean(text.trim()),
  },
  'chat:chain': object({runId:ident,action:{type:'string',enum:['pause','stop']}}),
  'chat:commandJob': object({roomId:ident, runId:ident, callId:str(1024), jobId:ident, action:choice(['status','stop'])}),
  'chat:cancelRun': object({ runId: ident }),
  'chat:continueRun': object({roomId:ident,runId:ident}),
  'clipboard:inspectInvite': object({}),
  'link:joinClipboard': object({ broughtEmployeeIds:optional({type:'array',items:ident,maxItems:100}), digest: { ...str(64), pattern: /^[a-f0-9]{64}$/ } }),
  'clipboard:writeText': object({ text: { ...str(1024 * 1024, false, 0), validate: text => Buffer.byteLength(text, 'utf8') <= 1024 * 1024 } }),
  'approval:decide': object({ approvalId: ident, decision: choice(['approve_once', 'approve_directory', 'approve_project', 'deny']) }),
  'approval:listGrants': object({ projectId: optional(ident) }),
  'approval:revokeGrant': object({ grantId: ident }),
  'approval:revokeAllGrants': object({}),
  'usage:summary': object({ range: optional(choice(['today', '7d', 'all'])) }),
});
export function registerDesktopRoutes(router, service) {
  for (const [channel, schema] of Object.entries(DESKTOP_SCHEMAS)) {
    router.register(`crewlink:${channel}`, schema, async payload => {
      try { return service.publicValue(await service.handlers[channel](payload)); }
      catch (error) {
        if (channel !== 'prompt:optimize' || error.code !== 'run/cancelled') service.recordError?.(channel);
        // Never serialize SDK errors, response bodies, paths containing credentials, or payloads.
        const fallback = /^chat:(stageAttachment|stageImageBytes|stageMarkdown|pickAttachments|pasteClipboardImage|pasteClipboard)$/.test(channel)
          ? 'attachment/import-failed' : 'desktop/operation-failed';
        throw new CrewLinkError(/^[a-z-]+\/[a-z-]+$/.test(error.code ?? '') ? error.code : fallback);
      }
    });
  }
  return router;
}
