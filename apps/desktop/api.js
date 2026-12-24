import { alignReasoningEffort } from '../../packages/shared/model-reasoning.js';
import { MCP_CATALOG } from '../../packages/integrations/mcp-catalog-data.js';
import { usageCalendar } from '../../packages/shared/usage-calendar.js';
import { BUILTIN_TEMPLATES } from '../../packages/company-core/builtin-templates.js';
export const isDesktop = Boolean(globalThis.window?.crewlink?.invoke);
export const preview = {
  userProfile: { displayName: '我', avatarPreset: 'partner', avatarTone: 'indigo', avatarImage: '' }, defaultProjectsRoot: '应用数据/projects',
  skills: [{ id: 'crewlink-setup', name: 'CrewLink 配置助手', description: '指导默认管家在私聊中配置员工和项目群。', source: 'builtin', enabled: true, content: '# CrewLink 配置助手\n\n浏览器预览。桌面端加载完整内置指南。' }, { id: 'preview-guide', name: '项目资料整理', description: '整理项目内的文档与交付记录，保留原始资料和引用来源，生成清楚易读的摘要。', source: 'custom', enabled: false, content: '---\nname: 项目资料整理\ndescription: 整理项目文档与交付记录\n---\n\n保留原始资料和引用来源。' }], providerAccounts: [], defaultModelConfig: { providerAccountId: null, modelId: null, reasoningEffort: 'off' }, peerDms: [], joinedLinks: [], outgoingLinks: [],
  employeeTemplates: BUILTIN_TEMPLATES.filter(t => t.kind === 'agent').map(t => ({ ...t, persona: t.instructions })),
  pendingInteractions: [], activeRuns: [], company: { id: 'company', name: '我的公司', description: '' }, employees: [{ id: 'steward', sandbox:'workspace_write', approval:'on_request', reviewer:'user', name: '默认管家', role: '公司总管', avatarPreset: 'steward', avatarTone: 'indigo', reasoningEffort: 'inherit', persona: '', modelTier: 'default', status: 'active' }], projects: [],
  presets: [{ id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }, { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' }, { id: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com' }, { id: 'siliconflow', name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1' }, { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' }, { id: 'magpie', name: 'Magpie', baseUrl: 'http://127.0.0.1:3425/v1' }, { id: 'custom', name: '自定义兼容', baseUrl: '' }],
  preferences: { network: { mode: 'p2p_only', customDomainUrl: '', customRelayUrl: '', allowBrowserGuestFallback: false }, theme: 'light', showThinking: false, defaultWorkDir: '', pinnedRoomKeys: [] }, templates: [], mcpCatalog: MCP_CATALOG.map(({ id, title, summary, fields }) => ({ id, title, summary, fields })), mcpConnections: [], pendingApprovals: [], grants: [], nodeIdentity: null,
  usage: { totals: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, requestCount: 0 }, dailySeries: usageCalendar(), byEmployee: [], byProject: [] },
};
// Preview fixtures are explicitly local and reset on reload. Never persist entered secrets.
if (isDesktop) preview.skills = [];
const previewBuiltin = preview.skills.find(skill => skill.source === 'builtin');
if (!isDesktop) preview.providerAccounts = preview.presets.map(preset => ({ id: `preview-${preset.id}`, vendor: preset.id, apiKind: preset.id === 'anthropic' ? 'anthropic' : 'openai-compatible', label: preset.name, baseUrl: preset.baseUrl, enabled: true, hasApiKey: false, manualModels: preset.id === 'deepseek' ? ['deepseek-chat', 'deepseek-reasoner'] : [], discoveredModels: [] }));
export async function invoke(channel, payload = {}) {
  if (isDesktop) {
    if (window.crewlink.webAudio && /^(dictation:|meeting:(live|poll|stop|cancel|asrStatus|configureAsr|downloadAsr)$)/.test(channel)) {
      const {captureRequest} = await import('./web-capture.js');
      return captureRequest(channel,payload,window.crewlink.invoke);
    }
    return window.crewlink.invoke(channel, payload);
  }
  if (channel === 'runtime:bootstrap') return structuredClone(preview);
  if (channel === 'chat:search' && payload.paged) return { results: [], nextCursor: null };
  if (channel === 'chat:listMessages' || channel === 'chat:search') return [];
  if (channel === 'company:read') return structuredClone(preview.company);
  if (channel === 'company:update') { Object.assign(preview.company, payload.patch); return structuredClone(preview.company); }
  if (channel === 'approval:listGrants') return structuredClone(preview.grants);
  if (channel === 'usage:summary') return structuredClone(preview.usage);
  if (channel === 'preferences:save') { Object.assign(preview.preferences, payload); return structuredClone(preview.preferences); }
  if (channel === 'userProfile:save') { Object.assign(preview.userProfile, payload); return structuredClone(preview.userProfile); }
  if (channel === 'defaultModel:save') {
    const account = preview.providerAccounts.find(row => row.id === payload.providerAccountId);
    preview.defaultModelConfig = { ...payload, reasoningEffort: alignReasoningEffort(payload.modelId, payload.reasoningEffort, account) };
    return structuredClone(preview.defaultModelConfig);
  }
  if (channel === 'provider:saveAccount') {
    const { apiKey, removedModels = [], ...safe } = payload;
    const old = preview.providerAccounts.find(account => account.id === payload.id);
    const account = { manualModels: [], discoveredModels: [], enabled: true, ...old, ...safe, hasApiKey: Boolean(apiKey) || old?.hasApiKey || false, id: old?.id ?? `preview-${Date.now()}` };
    account.manualModels = account.manualModels.filter(model => !removedModels.includes(model));
    account.discoveredModels = account.discoveredModels.filter(model => !removedModels.includes(model));
    preview.providerAccounts = old ? preview.providerAccounts.map(row => row.id === account.id ? account : row) : [...preview.providerAccounts, account];
    return structuredClone(account);
  }
  if (channel === 'provider:removeAccount') { preview.providerAccounts = preview.providerAccounts.filter(row => row.id !== payload.accountId); return { removed: true }; }
  if (channel === 'provider:discoverAccount') return { account: structuredClone(preview.providerAccounts.find(row => row.id === payload.accountId)), discovery: 'unavailable', reason: '浏览器预览不连接模型服务，可手动补充模型。' };
  if (channel === 'skill:restoreDefault' && payload.id === previewBuiltin.id) {
    payload = { id:previewBuiltin.id, name:previewBuiltin.name, description:previewBuiltin.description, content:previewBuiltin.content };
    channel = 'skill:save';
  }
  if (channel === 'skill:save') {
    const old = preview.skills.find(row => row.id === payload.id);
    const name = payload.content?.match(/^name:\s*(.+)$/m)?.[1], description = payload.content?.match(/^description:\s*(.+)$/m)?.[1];
    const skill = { source: 'custom', enabled: true, ...old, ...payload, ...(name ? { name, description } : {}), id: old?.id ?? `preview-skill-${Date.now()}` };
    if (!skill.name) throw new Error('ipc/invalid-payload');
    if (skill.source === 'builtin') skill.customized = skill.content !== previewBuiltin.content;
    preview.skills = old ? preview.skills.map(row => row.id === skill.id ? skill : row) : [...preview.skills, skill]; return structuredClone(skill);
  }
  if (channel === 'skill:delete') { preview.skills = preview.skills.filter(row => row.id !== payload.id); return { removed: true }; }
  if (channel === 'mcp:save') {
    const old = preview.mcpConnections.find(row => row.id === payload.id), entry = preview.mcpCatalog.find(row => row.id === payload.id);
    const configuredFields = [...new Set([...(old?.configuredFields ?? []), ...Object.keys(payload.values).filter(key => payload.values[key].trim())])];
    if (entry?.fields.some(field => field.required && !configuredFields.includes(field.key))) throw new Error('mcp/missing-field');
    const connection = { id: payload.id, title: entry?.title ?? old?.title, configuredFields, enabled: payload.enabled, transport: old?.transport };
    preview.mcpConnections = [...preview.mcpConnections.filter(row => row.id !== connection.id), connection]; return structuredClone(connection);
  }
  if (channel === 'mcp:import') {
    let source;
    try { source = /^https?:\/\//i.test(payload.raw.trim()) ? { name: new URL(payload.raw.trim()).hostname, url: payload.raw.trim() } : JSON.parse(payload.raw); }
    catch { throw new Error('mcp/invalid'); }
    const entries = source?.mcpServers ? Object.entries(source.mcpServers) : [[source?.name, source]];
    if (!entries.length || entries.some(([name, config]) => typeof name !== 'string' || !config || (!config.url && !config.command))) throw new Error('mcp/invalid');
    const rows = entries.map(([name], index) => ({ id: `preview-import-${Date.now()}-${index}`, title: name, enabled: false, configuredFields: [] }));
    preview.mcpConnections.push(...rows); return structuredClone(rows);
  }
  if (channel === 'approval:revokeGrant') { preview.grants = preview.grants.filter(row => row.id !== payload.grantId); return { revoked: true }; }
  throw new Error('preview/unavailable');
}
// One contextBridge crossing per event, regardless of how many panels are mounted.
const listeners = new Set();
let detachEvents;
let cancelFrame, pendingEvents = [];
function flushEvents() {
  cancelFrame = undefined;
  const batch=pendingEvents;
  pendingEvents=[];
  for (const event of batch) for (const receive of [...listeners]) {
    try { receive(event); } catch (error) { console.error(error); }
  }
}
export function subscribe(callback) {
  if (!window.crewlink?.onEvent) return () => {};
  const listener = event => callback(event);
  listeners.add(listener);
  detachEvents ??= window.crewlink.onEvent(event => {
    pendingEvents.push(event);
    // Background windows can suspend animation frames. Never block an approval or a queued job.
    if (cancelFrame) return;
    if (typeof requestAnimationFrame==='undefined') return flushEvents();
    if (document.hidden) {
      const timer=setTimeout(flushEvents,16);
      cancelFrame=()=>clearTimeout(timer);
    } else {
      const id=requestAnimationFrame(flushEvents);
      cancelFrame=()=>cancelAnimationFrame(id);
    }
  });
  return () => {
    if (listeners.delete(listener) && !listeners.size) {
      cancelFrame?.();
      cancelFrame=undefined;
      pendingEvents=[];
      detachEvents?.();
      detachEvents = undefined;
    }
  };
}
