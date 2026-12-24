import { contextBridge, ipcRenderer, webUtils } from 'electron';

const channels = new Set([
  'update:status','update:check','update:configure','update:download','update:rollback','update:restart',
  'companion:status','companion:start','companion:confirm','companion:stop',
  'retrospective:read','retrospective:adopt','retrospective:undo',
  'profile:list','profile:rename','profile:create','profile:switch','profile:export','profile:restore',
  'exchange:catalog','exchange:preview','exchange:export','exchange:decide',
  'meeting:transcription','meeting:saveTranscription','meeting:retry','meeting:cancel','meeting:audio','meeting:renameSpeaker','meeting:asrStatus','meeting:configureAsr','meeting:downloadAsr','dictation:start','dictation:poll','dictation:stop','dictation:cancel','meeting:live','meeting:poll','meeting:stop','meeting:list','meeting:read','meeting:start','meeting:append','meeting:finish','meeting:publish','meeting:update','meeting:delete',
  'discussion:origin','discussion:list','discussion:open','discussion:ask','discussion:stop','discussion:keep','discussion:discard',
  'discussion:helpers','discussion:configure',
  'image:list','image:read','image:generate','image:cancel','image:save','image:stage',
  'knowledge:library','knowledge:semantic','knowledge:configureSemantic',
  'knowledge:configureAutoMemory','knowledge:organize','knowledge:promote',
  'knowledge:list','knowledge:save','knowledge:communication','knowledge:forget','knowledge:status','knowledge:compress','knowledge:restore',
  'knowledge:search','knowledge:suggestions','knowledge:decide',
  'prompt:optimize','prompt:cancel',
  'operations:device','operations:configure','operations:query','operations:summary','operations:open',
  'shell:revealPath','shell:openCreatedFile',
  'deliverables:listOpenWithApps','deliverables:openWith','deliverables:reveal',
  'delivery:resolve','delivery:copy','delivery:export','delivery:save',
  'partner:preview','partner:setEmployees','partner:state','partner:invite','partner:join','partner:sync','partner:assign','partner:updateAccess','partner:revoke','partner:remove','partner:rotate','partner:resume','partner:pause',
  'team:held','team:resolve','team:state','team:login','team:logout','team:invite','team:createProject','team:grant','team:send','team:messages',
  'team:layout','team:publish','team:publishNote','team:refresh','team:comments','team:revoke','team:sync',
  'draft:read','draft:save','outbox:change','outbox:pause','outbox:steer','outbox:list','outbox:save','outbox:remove','outbox:send',
  'schedules:list','schedules:create','schedules:update','schedules:delete','schedules:runNow','schedules:retryFailed','schedules:history',
  'business:share','business:revoke','business:list','business:read','business:publish','business:restore','business:copy','business:submit','business:resolve','business:pick','business:import','business:dismiss',
  'clipboard:inspectInvite', 'link:joinClipboard', 'clipboard:writeText', 'company:read', 'company:update', 'project:read', 'project:setExternalPolicy',
  'chat:continueRun', 'chat:pickAttachments', 'chat:stageAttachment', 'chat:stageImageBytes', 'chat:stageMarkdown', 'chat:openDraftMarkdown', 'chat:pasteClipboardImage', 'chat:pasteClipboard', 'attachment:readPreview', 'chat:senders', 'chat:search', 'interaction:respond',
  'mcp:save', 'mcp:import', 'mcp:discover',
  'skill:list', 'skill:syncLocal', 'skill:save', 'skill:restoreDefault', 'skill:delete', 'skill:importFromPath', 'dialog:pickSkillPath',
  'provider:saveAccount', 'provider:removeAccount', 'provider:discoverAccountModels', 'provider:discoverAccount', 'provider:testConnection', 'defaultModel:save', 'userProfile:save',
  'link:previewInvite', 'link:setBroughtEmployees', 'link:createInvite', 'link:joinByCode', 'link:updateInviteGrant', 'link:revokeInvite', 'link:removePeer', 'link:leaveJoined',
  'system:openExternal', 'dialog:pickDirectory', 'runtime:bootstrap', 'preferences:save',
  'employee:delete', 'template:update', 'template:previewSync', 'template:reset', 'employee:create', 'employee:update', 'employee:batchUpdate', 'employee:undoBatchUpdate', 'employee:applyTemplate',
  'project:dissolve', 'project:importFiles', 'project:create', 'project:update', 'project:archive', 'project:addMember', 'project:removeMember', 'project:updateMemberRole', 'project:setExternalDownload',
  'project:listFiles', 'project:readFile', 'project:createDeliverable', 'project:openDir',
  'chat:unread', 'chat:markRead', 'chat:listMessages', 'chat:trace', 'chat:forward', 'chat:send', 'chat:steer', 'chat:chain', 'chat:cancelRun', 'chat:commandJob', 'approval:decide', 'approval:listGrants', 'approval:revokeGrant', 'approval:revokeAllGrants', 'usage:summary',
]);
contextBridge.exposeInMainWorld('crewlink', Object.freeze({
  webAudio: process.platform !== 'darwin',
  getPathForFile(file) { return webUtils.getPathForFile(file); },
  invoke(channel, payload = {}) {
    if (!channels.has(channel)) return Promise.reject(new Error('ipc/unknown-channel'));
    return ipcRenderer.invoke(`crewlink:${channel}`, payload);
  },
  onEvent(callback) {
    if (typeof callback !== 'function') throw new TypeError('Event callback required');
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.addListener('crewlink:event', listener);
    return () => ipcRenderer.removeListener('crewlink:event', listener);
  },
}));
