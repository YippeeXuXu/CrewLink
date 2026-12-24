import { DEFAULT_WINDOW } from './model-window.mjs';
import { normalizeReasoningEffort, reasoningOptionsForModel, reasoningLevelForModel, REASONING_LABELS } from '../shared/model-reasoning.js';
export { reasoningOptionsForModel, alignReasoningEffort, normalizeReasoningEffort, REASONING_EFFORTS } from '../shared/model-reasoning.js';
import { contentText, normalizeContext } from '@earendil-works/pi-ai';
import { streamSimple as completions } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as anthropic } from '@earendil-works/pi-ai/api/anthropic-messages';
import { randomUUID } from 'node:crypto';
import { CrewLinkError, requireOwner } from './shared.mjs';
import { isLoopbackUrl, normalizeProviderBaseUrl, sameProviderEndpoint } from '../shared/provider-auth.js';
export { isLoopbackUrl } from '../shared/provider-auth.js';

export const PROVIDER_PRESETS = Object.freeze([
  { id: 'magpie', name: 'Magpie', baseUrl: 'http://127.0.0.1:3425/v1', api: 'openai-completions', apiKind: 'openai-compatible', models: [] },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', api: 'openai-completions', models: ['deepseek-chat', 'deepseek-reasoner'], preferred: true },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', api: 'openai-completions', models: [] },
  { id: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com', api: 'anthropic-messages', models: [] },
  { id: 'siliconflow', name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', api: 'openai-completions', models: [] },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', api: 'openai-completions', models: [] },
  { id: 'custom', name: 'OpenAI compatible', baseUrl: '', api: 'openai-completions', models: [] },
].map(p => Object.freeze({ ...p, apiKind: p.api === 'anthropic-messages' ? 'anthropic' : 'openai-compatible', models: Object.freeze(p.models) })));
export function providerSecretName(accountId) {
  if (typeof accountId !== 'string' || !/^[A-Za-z0-9_-]{1,47}$/.test(accountId)) throw new TypeError('Invalid provider account id');
  return `provider_${accountId}_api_key`;
}
export function baseUrlOf(value, apiKind) {
  try { return normalizeProviderBaseUrl(value, apiKind); }
  catch { throw new CrewLinkError('provider/invalid-url'); }
}
export function normalizeModels(models = []) {
  if (!Array.isArray(models) || models.length > 10000 || models.some(x => typeof x !== 'string' || !x.trim() || x.length > 256)) throw new TypeError('Invalid models');
  return [...new Set(models.map(x => x.trim()))].sort();
}
function declaredLevels(model) {
  for (const list of [model.reasoning_levels, model.supported_reasoning_levels, model.supported_reasoning_efforts]) {
    if (!Array.isArray(list)) continue;
    const values = list.map(item => typeof item === 'string' ? item : item?.effort)
      .filter(value => typeof value === 'string' && Object.hasOwn(REASONING_LABELS, value) && !['off', 'none', 'on'].includes(value));
    if (values.length) return [...new Set(values)];
  }
  return [];
}
const validWindow = n => Number.isSafeInteger(n) && n > 0;
export function normalizeProviderAccount(input) {
  const preset = PROVIDER_PRESETS.find(p => p.id === (input.vendor ?? 'custom'));
  if (!preset) throw new CrewLinkError('provider/unsupported');
  const accountId = input.id ?? randomUUID(); providerSecretName(accountId);
  const apiKind = input.apiKind ?? (preset.id === 'anthropic' ? 'anthropic' : 'openai-compatible');
  if (!['openai-compatible', 'anthropic'].includes(apiKind) || typeof (input.enabled ?? true) !== 'boolean'
    || typeof (input.label ?? preset.name) !== 'string' || !(input.label ?? preset.name).trim() || (input.label ?? preset.name).length > 120) throw new TypeError('Invalid provider account');
  return { id: accountId, vendor: preset.id, label: input.label ?? preset.name, baseUrl: baseUrlOf(input.baseUrl ?? preset.baseUrl, apiKind), apiKind,
    discoveredModels: normalizeModels(input.discoveredModels), manualModels: normalizeModels(input.manualModels), enabled: input.enabled ?? true,
    ...(validWindow(input.contextWindow) && { contextWindow: input.contextWindow }),
    contextWindowByModel: Object.fromEntries(Object.entries(input.contextWindowByModel ?? {}).filter(([, size]) => validWindow(size))),
    reasoningLevelsByModel: input.reasoningLevelsByModel ?? {} };
}
export function normalizeProvider(config = {}) {
  const preset = PROVIDER_PRESETS.find(p => p.id === (config.vendor ?? config.provider ?? (config.apiKind ? 'custom' : 'deepseek')));
  if (!preset) throw new CrewLinkError('provider/unsupported');
  if (config.apiKind !== undefined && !['openai-compatible', 'anthropic'].includes(config.apiKind)) throw new TypeError('Invalid provider protocol');
  const modelId = config.modelId ?? (preset.id === 'deepseek' ? 'deepseek-chat' : '');
  if (typeof modelId !== 'string' || !modelId.trim() || modelId.length > 256) throw new CrewLinkError('provider/model-required');
  const api = config.apiKind ? (config.apiKind === 'anthropic' ? 'anthropic-messages' : 'openai-completions') : preset.api;
  const hasExplicitMaxTokens = config.maxTokens !== undefined;
  const reasoningEffort = normalizeReasoningEffort(config.reasoningEffort ?? (config.reasoning ? 'high' : 'off'), modelId, config);
  return { provider: preset.id, api,
    baseUrl: baseUrlOf(config.baseUrl ?? preset.baseUrl, config.apiKind ?? preset.apiKind), modelId,
    secretName: config.providerAccountId ? providerSecretName(config.providerAccountId) : config.secretName ?? `provider.${preset.id}`,
    reasoningEffort, reasoning: !['off', 'none'].includes(reasoningEffort),
    contextWindow: config.contextWindowByModel?.[modelId] ?? config.contextWindow ?? DEFAULT_WINDOW,
    maxTokens: config.maxTokens ?? (api === 'anthropic-messages' ? 32768 : 65536), hasExplicitMaxTokens };
}
/** Only this main-process closure reads a plaintext key. */
export function createProviderBinding(config, secretService) {
  const c = normalizeProvider(config);
  const apiKeyOptional = isLoopbackUrl(c.baseUrl);
  const stream = c.api === 'anthropic-messages' ? anthropic : completions;
  const model = { id: c.modelId, name: c.modelId, provider: c.provider, api: c.api, baseUrl: c.baseUrl,
    reasoning: c.reasoning, input: ['text'], contextWindow: c.contextWindow, maxTokens: c.maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const binary = reasoningOptionsForModel(c.modelId, config).options.some(option => option.value === 'on');
  const declared = config.reasoningLevelsByModel?.[c.modelId];
  const nativeAnthropic = c.api === 'anthropic-messages';
  if (nativeAnthropic && (declared?.length || c.reasoningEffort === 'xhigh' || /(?:opus|sonnet)-4[.-][6-9]|4[.-][6-9]-(?:opus|sonnet)/i.test(c.modelId))) {
    model.compat = { forceAdaptiveThinking: true };
    model.thinkingLevelMap = Object.fromEntries((declared ?? ['xhigh']).map(level => [level, level]));
  }
  function requestOptions(options) {
    const requested = options.reasoningEffort ?? options.reasoning ?? c.reasoningEffort;
    // Agent translates the binary "on" setting to the SDK's high level.
    const effort = binary && requested === 'high' ? 'on' : normalizeReasoningEffort(requested, c.modelId, config);
    const reasoning = effort === 'on' ? 'high' : ['none', 'off'].includes(effort) ? undefined : effort;
    return {
      ...options, reasoning,
      onPayload: async (params, targetModel) => {
        // The Messages API requires max_tokens. Compatible chat endpoints can choose their own limits.
        if (!nativeAnthropic && !c.hasExplicitMaxTokens) {
          delete params.max_tokens;
          delete params.max_completion_tokens;
          delete params.thinking_token_budget;
        }
        if (nativeAnthropic) {
          if (effort === 'none') params.thinking = { type: 'disabled' };
        } else if (binary) {
          delete params.reasoning_effort;
          delete params.reasoning;
          delete params.thinking;
          if (effort !== 'off') {
            if (c.provider === 'openrouter') params.reasoning = { enabled: effort === 'on' };
            else params.thinking = { type: effort === 'on' ? 'enabled' : 'disabled' };
          }
        } else if (effort !== 'off' && (declared?.length || ['none', 'xhigh', 'max'].includes(effort))) {
          // Pi may clamp or omit provider-specific levels before serialization.
          if (c.provider === 'openrouter') params.reasoning = { effort };
          else params.reasoning_effort = effort;
        }
        return options.onPayload ? options.onPayload(params, targetModel) : params;
      },
    };
  }
  return { model, apiKeyOptional, reasoningLevel: reasoningLevelForModel(c.modelId, c.reasoningEffort, config), streamFn: (model, context, options = {}) => {
    // Pi Agent already supplies a transcript. Direct review and discussion calls use Context shorthand.
    const first = context.messages[0];
    if (first?.role === 'system' && (context.systemPrompt || context.tools?.length)) {
      const existing = contentText(first.content);
      const content = context.systemPrompt && context.systemPrompt !== existing
        ? [context.systemPrompt, existing].filter(Boolean).join('\n') : first.content;
      const tools = new Map([...(context.tools ?? []), ...(first.toolsAdded ?? [])].map(tool => [tool.name, tool]));
      context = { messages: [{ ...first, content, ...(tools.size ? { toolsAdded: [...tools.values()] } : {}) }, ...context.messages.slice(1)] };
    } else context = normalizeContext(context);
    const streamOptions = requestOptions(options);
    if (streamOptions.apiKey || !apiKeyOptional) return stream(model, context, streamOptions);
    // Pi's SDK requires a key even for unauthenticated local gateways. The
    // placeholder only satisfies its constructor; it never reaches the wire.
    const fetch = streamOptions.fetch ?? globalThis.fetch;
    return stream(model, context, { ...streamOptions, apiKey: 'crewlink-local-no-auth', fetch: (input, init) => {
      const headers = new Headers(init?.headers ?? input?.headers);
      headers.delete('authorization'); headers.delete('x-api-key');
      return fetch(input, { ...init, headers });
    } });
  },
    getApiKey: () => secretService?.get(c.secretName) ?? undefined };
}
export class ProviderRegistry {
  #secretService; #fetch; #store;
  constructor({ secretService, fetchFn = globalThis.fetch, workspaceStore } = {}) { this.#secretService = secretService; this.#fetch = fetchFn; this.#store = workspaceStore; }
  presets() { return structuredClone(PROVIDER_PRESETS); }
  createBinding(config) {
    const binding = createProviderBinding(config, this.#secretService);
    if (!config.providerAccountId || !this.#store) return binding;
    return { ...binding, getApiKey: () => {
      const current = this.#store.getProviderAccount(config.providerAccountId);
      if (!current?.enabled || baseUrlOf(current.baseUrl, current.apiKind) !== binding.model.baseUrl || current.apiKind !== config.apiKind) throw new CrewLinkError('provider/account-changed');
      return binding.getApiKey();
    } };
  }
  listAccounts(actor) { requireOwner(actor); return this.#store.listProviderAccounts().map(row => ({ ...row, hasApiKey: Boolean(this.#secretService?.has(providerSecretName(row.id))) })); }
  saveAccount(input, actor) {
    requireOwner(actor);
    const old = input.id ? this.#store.getProviderAccount(input.id) : null;
    const removedModels = new Set(normalizeModels(input.removedModels));
    const account = normalizeProviderAccount({ ...old, ...input, discoveredModels: old?.discoveredModels ?? [], reasoningLevelsByModel: old?.reasoningLevelsByModel });
    account.manualModels = account.manualModels.filter(model => !removedModels.has(model));
    account.discoveredModels = account.discoveredModels.filter(model => !removedModels.has(model));
    const endpointChanged = old && !sameProviderEndpoint(old, account);
    const secretName = providerSecretName(account.id);
    if (input.apiKey !== undefined) {
      if (typeof input.apiKey !== 'string' || input.apiKey.length > 16384 || (!input.apiKey.trim() && !isLoopbackUrl(account.baseUrl))) throw new TypeError('Invalid API key');
      if (input.apiKey.trim() && !this.#secretService) throw new CrewLinkError('provider/secret-store-unavailable');
    }
    if (endpointChanged || input.apiKey !== undefined) {
      account.discoveredModels = [];
      account.reasoningLevelsByModel = {};
    }
    if (endpointChanged) {
      account.contextWindowByModel = {};
      delete account.contextWindow;
    }
    for (const id of removedModels) {
      delete account.reasoningLevelsByModel[id];
      delete account.contextWindowByModel[id];
    }
    // Unbind before changing the destination. If persistence fails, neither
    // endpoint can accidentally inherit credentials intended for the other.
    if (endpointChanged && this.#secretService?.has(secretName)) this.#secretService.delete(secretName);
    this.#store.saveProviderAccount(account, actor);
    if (input.apiKey !== undefined) {
      if (input.apiKey.trim()) this.#secretService.set(secretName, input.apiKey.trim());
      else if (this.#secretService?.has(secretName)) this.#secretService.delete(secretName);
    }
    return this.listAccounts(actor).find(x => x.id === account.id);
  }
  removeAccount(accountId, actor) {
    requireOwner(actor);
    if (!this.#store.getProviderAccount(accountId)) throw new CrewLinkError('provider/account-not-found');
    this.#secretService?.delete(providerSecretName(accountId));
    this.#store.removeProviderAccount(accountId, actor); return { removed: true };
  }
  migrateLegacy(config, actor) {
    requireOwner(actor);
    if (this.#store.hasAccountConfiguration()) return;
    const legacy = config ?? this.#store.getLegacyProviderConfig();
    if (!legacy) return;
    // A deterministic id makes a crash between secret and SQLite writes retryable.
    const normalized = normalizeProvider({ ...legacy, modelId: legacy.models?.default ?? legacy.modelId ?? 'deepseek-chat' });
    const employeeModels = this.#store.listEmployees().map(x => x.providerConfig).filter(c => c && c.provider === normalized.provider && c.baseUrl === normalized.baseUrl).map(c => c.modelId);
    const account = normalizeProviderAccount({ id: 'legacy-primary', vendor: normalized.provider, baseUrl: normalized.baseUrl,
      apiKind: normalized.api === 'anthropic-messages' ? 'anthropic' : 'openai-compatible',
      contextWindow: legacy.contextWindow, contextWindowByModel: legacy.contextWindowByModel,
      manualModels: [...Object.values(legacy.models ?? { default: normalized.modelId }), ...employeeModels] });
    const key = this.#secretService?.get(legacy.secretName ?? `provider.${account.vendor}`);
    if (key) this.#secretService.set(providerSecretName(account.id), key);
    this.#store.migrateLegacyProvider(account, { providerAccountId: account.id, modelId: legacy.models?.default ?? legacy.modelId ?? 'deepseek-chat', reasoningEffort: 'off' }, actor);
  }
  async testConnection({ accountId, baseUrl, apiKind, apiKey, modelId = '' }, actor) {
    requireOwner(actor);
    const started = performance.now();
    if (accountId !== undefined) providerSecretName(accountId);
    const account = accountId ? this.#store?.getProviderAccount(accountId) : null;
    if (accountId && !account) throw new CrewLinkError('provider/account-not-found');
    apiKind ??= account?.apiKind ?? 'openai-compatible';
    if (!['openai-compatible', 'anthropic'].includes(apiKind)) throw new TypeError('Invalid provider protocol');
    if (typeof modelId !== 'string' || modelId.length > 256) throw new TypeError('Invalid model ID');
    if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.length > 16384)) throw new TypeError('Invalid API key');
    modelId = modelId.trim();
    let key = apiKey?.trim();
    let normalizedBaseUrl = '', status = null;
    // Never echo upstream bodies/errors. Also redact credentials pasted into returned form fields.
    const safe = value => key ? value.replaceAll(key, '[密钥已隐藏]') : value;
    const result = (ok, message) => ({ ok, latencyMs: Math.round(performance.now() - started), normalizedBaseUrl: safe(normalizedBaseUrl), modelId: safe(modelId), status, message });
    try { normalizedBaseUrl = baseUrlOf(baseUrl ?? account?.baseUrl, apiKind); }
    catch { return result(false, '接口地址无效，请填写 HTTP 或 HTTPS API 地址'); }
    if (!key && account && sameProviderEndpoint(account, { baseUrl: normalizedBaseUrl, apiKind })) key = await this.#secretService?.get(providerSecretName(account.id));
    if (!key && !isLoopbackUrl(normalizedBaseUrl)) return result(false, '请填写 API Key，或先保存此账户的 API Key');
    const isAnthropic = apiKind === 'anthropic';
    const root = normalizedBaseUrl + (isAnthropic ? '/v1' : '');
    const headers = isAnthropic ? { ...(key ? { 'x-api-key': key } : {}), 'anthropic-version': '2023-06-01' } : key ? { Authorization: `Bearer ${key}` } : {};
    const body = modelId ? { model: modelId, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1, stream: false } : undefined;
    try {
      const response = await this.#fetch(`${root}/${modelId ? (isAnthropic ? 'messages' : 'chat/completions') : 'models'}`, {
        method: modelId ? 'POST' : 'GET', headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000), redirect: 'error',
      });
      status = response.status;
      if (!response.ok) {
        await response.body?.cancel();
        const message = [401, 403].includes(status) ? `认证失败（HTTP ${status}），请检查 API Key`
          : status === 404 ? '接口地址或模型 ID 不存在（HTTP 404）'
          : status === 429 ? '请求被限流（HTTP 429）'
          : `连接失败（HTTP ${status}），请检查接口协议、模型 ID 或稍后重试`;
        return result(false, message);
      }
      let data;
      try { data = await response.json(); }
      catch (error) { if (error instanceof SyntaxError) return result(false, '接口响应格式不正确，请检查 API 地址和接口协议'); throw error; }
      const items = modelId ? (isAnthropic ? data?.content : data?.choices) : data?.data;
      if (data?.error || !Array.isArray(items) || (modelId && !items.length)) return result(false, '接口响应格式不正确，请检查 API 地址和接口协议');
      const success = result(true, '');
      return { ...success, message: `连接成功（${success.latencyMs} ms）` };
    } catch { return result(false, '连接超时或网络不可达'); }
  }
  async #discover(config) {
    const apiKey = await this.#secretService?.get(config.secretName);
    if (!apiKey && !isLoopbackUrl(config.baseUrl)) return { models: [], discovery: 'unavailable', reason: '尚未保存此账户的 API Key，请先保存后重试。', manualInputAllowed: true };
    try {
      const isAnthropic = config.api === 'anthropic-messages';
      const root = isAnthropic ? config.baseUrl.replace(/\/v1$/, '') + '/v1' : config.baseUrl;
      const response = await this.#fetch(`${root}/models`, { method: 'GET', headers: isAnthropic
        ? { ...(apiKey ? { 'x-api-key': apiKey } : {}), 'anthropic-version': '2023-06-01' } : apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (!response.ok) return { models: [], discovery: 'unavailable', reason: [401, 403].includes(response.status) ? '账户认证失败，请检查 API Key 与模型访问权限；也可手动添加模型 ID。' : '供应商暂不支持模型查询或服务不可用，可手动添加模型 ID。', manualInputAllowed: true };
      const data = await response.json();
      if (!Array.isArray(data?.data)) throw new TypeError('Invalid model catalog');
      const entries = data.data.filter(x => typeof x?.id === 'string' && x.id.trim());
      const models = normalizeModels(entries.map(x => x.id));
      const reasoningLevelsByModel = Object.fromEntries(entries.map(x => [x.id.trim(), declaredLevels(x)]).filter(([, levels]) => levels.length));
      const contextWindowByModel = Object.fromEntries(entries
        .map(x => [x.id.trim(), x.contextWindow ?? x.context_window ?? x.context_length])
        .filter(([, size]) => validWindow(size)));
      return { models, reasoningLevelsByModel, contextWindowByModel, discovery: 'available', reason: models.length ? null : '供应商未返回可用模型，可手动添加模型 ID。', manualInputAllowed: true };
    } catch { return { models: [], discovery: 'unavailable', reason: '模型清单获取失败，请检查网络和服务地址，或手动添加模型 ID。', manualInputAllowed: true }; }
  }
  async discoverAccountModels(accountId, actor, metadataOnly = false) {
    requireOwner(actor); const account = this.#store.getProviderAccount(accountId);
    if (!account) throw new CrewLinkError('provider/account-not-found');
    const secretName = providerSecretName(account.id), originalKey = this.#secretService?.get(secretName);
    const result = await this.#discover(normalizeProvider({ ...account, providerAccountId: account.id, modelId: 'discovery' }));
    const current = this.#store.getProviderAccount(accountId);
    // Do not write a stale response after the user edits, deletes, or rotates this account.
    if (!current || current.baseUrl !== account.baseUrl || current.apiKind !== account.apiKind || this.#secretService?.get(secretName) !== originalKey) throw new CrewLinkError('provider/account-changed');
    if (result.discovery === 'available') {
      const discoveredModels = metadataOnly ? current.discoveredModels : result.models;
      const selected = new Set([...discoveredModels, ...current.manualModels]);
      const reasoningLevelsByModel = Object.fromEntries(Object.entries(result.reasoningLevelsByModel).filter(([id]) => selected.has(id)));
      const contextWindowByModel = Object.fromEntries(Object.entries({ ...current.contextWindowByModel, ...result.contextWindowByModel })
        .filter(([id]) => selected.has(id)));
      this.#store.saveProviderAccount({ ...current, discoveredModels, reasoningLevelsByModel, contextWindowByModel }, actor);
    }
    return { ...result, account: this.listAccounts(actor).find(x => x.id === accountId) };
  }
  async listModels(config = {}, actor) {
    requireOwner(actor);
    const result = await this.#discover(normalizeProvider({ ...config, modelId: config.modelId || 'manual' }));
    const models = result.discovery === 'available' ? result.models : PROVIDER_PRESETS.find(p => p.id === (config.provider ?? 'deepseek'))?.models ?? [];
    return { ...result, models: models.map(id => ({ id, name: id })) };
  }
}
