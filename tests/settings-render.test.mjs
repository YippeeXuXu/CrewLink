import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { searchSettings, settingTarget, rankedMatches, officeSections } from '../apps/desktop/settings-search.js';

test('U-205 · 工作台检索直达自动记忆，管家操作以中文显示且不露出工具参数', async () => {
  for (const term of ['自动记忆','自动记事','立即整理近期会话']) {
    assert.equal(rankedMatches(officeSections,term)[0].label, '记忆知识库');
    assert.equal(settingTarget(term), 'auto-memory');
  }
  const bundle = await build({ entryPoints:[fileURLToPath(new URL('../apps/desktop/components/LiveActivityPopover.jsx',import.meta.url))],
    bundle:true, write:false, platform:'node', format:'cjs', packages:'external', jsx:'automatic' });
  const module = { exports:{} }, require = createRequire(import.meta.url);
  runInNewContext(bundle.outputFiles[0].text, { module, exports:module.exports, require, window:{} });
  for (const [name,label] of [['crewlink_get_auto_memory','查看自动记忆'],['crewlink_update_auto_memory','管理自动记忆']]) {
    const run = {runId:'memory',employeeId:'steward',tools:{step:{name,status:'正在执行',args:{text:'仅限本人查看的记忆'}}}};
    const html = require('react-dom/server').renderToStaticMarkup(require('react').createElement(module.exports.default,
      {runs:[run],employees:[{id:'steward',name:'默认管家'}]}));
    assert.ok(html.includes('正在' + label));
    assert.doesNotMatch(html, /crewlink_|仅限本人/);
  }
});

test('Settings render all MCP brands, compact grants and preview cards without internal enum labels', async () => {
  const result = await build({ stdin: { contents: `
    import React from 'react'; import { renderToStaticMarkup as render } from 'react-dom/server';
    import McpPanel from './apps/desktop/McpPanel.jsx';
    import { ProfileSettings } from './apps/desktop/Settings.jsx';
    import ProfileSpaces from './apps/desktop/ProfileSpaces.jsx';
    export const spaces = render(<ProfileSpaces />);
    import { preview } from './apps/desktop/api.js';
    export const mcp = render(<McpPanel data={preview} />);
    export const profile = render(<ProfileSettings data={preview} />);
  `, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx' }, jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
  const module = { exports: {} };
  runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), console, window: {} });
  const { mcp, profile, spaces } = module.exports;
  assert.match(spaces, /公司资料.*公司名称.*公司简介.*保存公司资料/s);
  assert.equal((mcp.match(/class="mcp-icon"/g) ?? []).length, 6);
  assert.equal((mcp.match(/class="mcp-card"/g) ?? []).length, 6);
  for (const name of ['GitHub','钉钉','高德','百度','Context7','博查']) assert.ok(mcp.includes(name), name);
  assert.doesNotMatch(mcp, /可使用的员工|分配员工|Playwright|PostgreSQL|无需本地运行环境|需要本地运行环境|tier1_zero_env|tier2_local_runtime|catalog-row|provider-mark/);
  assert.match(mcp, /已配置工具.*已启用.*持续授权<\/dt><dd>0/); assert.match(mcp, /导入配置/);
  assert.doesNotMatch(profile, /type="submit"/); assert.match(profile, /更换我的头像/);
  assert.doesNotMatch(profile, /avatar-presets|avatar-tones/);
});

test('Preview settings can save defaults, profile and global MCP settings without retaining credentials', async () => {
  const { invoke, preview } = await import('../apps/desktop/api.js');
  const before = structuredClone(preview);
  try {
    const defaultModel = { providerAccountId: 'preview-deepseek', modelId: 'deepseek-chat', reasoningEffort: 'high' };
    await invoke('defaultModel:save', defaultModel);
    await invoke('userProfile:save', { displayName: '预览测试' });
    await invoke('mcp:save', { id: 'github', values: { GITHUB_TOKEN: 'test-only-preview-credential' }, enabled: true });
    const data = await invoke('runtime:bootstrap');
    assert.deepEqual(data.defaultModelConfig, { ...defaultModel, reasoningEffort: 'off' });
    assert.equal(data.userProfile.displayName, '预览测试');
    assert.equal(data.mcpConnections[0].enabled, true);
    assert.ok(!Object.hasOwn(data.mcpConnections[0],'employeeIds'));
    assert.ok(!JSON.stringify(preview).includes('test-only-preview-credential'));
    assert.equal(data.mcpCatalog.length, 6); assert.equal(data.providerAccounts.length, 7);
    await assert.rejects(invoke('chat:send', { text: 'test' }), /preview\/unavailable/);
  } finally { Object.assign(preview, before); }
});


test('provider form exposes protocol and presets separately; heatmap omits future cells and IM uses 32px color artwork', async () => {
  const result = await build({ stdin: { contents: `
    import React from 'react'; import { renderToStaticMarkup as render } from 'react-dom/server';
    import ModelSettings, { ProviderDialog } from './apps/desktop/ModelSettings.jsx';
    import { UsageHeatmap } from './apps/desktop/UsagePanel.jsx';
    import { IntegrationsPanel } from './apps/desktop/SettingsPanels.jsx';
    import { preview } from './apps/desktop/api.js';
    import { usageCalendar } from './packages/shared/usage-calendar.js';
    export const account = render(<ProviderDialog presets={preview.presets} />);
    export const editing = render(<ProviderDialog account={preview.providerAccounts[0]} presets={preview.presets} />);
    export const summaries = render(<ModelSettings data={{...preview, defaultModelConfig:{providerAccountId:preview.providerAccounts[0].id,modelId:'gpt-5'}}} />);
    export const empty = render(<ModelSettings data={{...preview, providerAccounts:[]}} />);
    export const fixed = render(<ModelSettings data={{...preview, defaultModelConfig:{providerAccountId:preview.providerAccounts[0].id,modelId:'deepseek-chat'}}} />);
    export const heatmap = render(<UsageHeatmap dailySeries={usageCalendar(new Date(2026, 11, 13))} />);
    export const heatmap20 = render(<UsageHeatmap dailySeries={usageCalendar(new Date(2026, 11, 13), { weeks: 20 })} />);
    export const im = render(<IntegrationsPanel />);
  `, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx' }, jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
  class Today extends Date { constructor(...args) { super(...(args.length ? args : [2026, 11, 8, 12])); } }
  const module = { exports: {} };
  runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), console, window: {}, Date: Today });
  const { account, editing, summaries, heatmap, heatmap20, im } = module.exports;
  for (const label of ['配置名称', '接入方式', 'OpenAI 兼容', '服务地址', 'API Key', '地址快捷预设']) assert.ok(account.includes(label), label);
  assert.doesNotMatch(account, /供应商类型|保存账户/);
  assert.match(account, /<dialog[^>]+aria-labelledby=/);
  assert.match(account, /<div class="provider-modal-body">/);
  assert.doesNotMatch(account, /<fieldset[^>]+provider-modal-body/);
  assert.match(account, />添加模型供应<\/h2>/);
  assert.match(account, /placeholder="模型 ID"/);
  assert.match(account, /<footer[^>]+provider-modal-foot/);
  assert.doesNotMatch(account, /danger-text/);
  assert.match(editing, />编辑模型供应<\/h2>/);
  assert.match(editing, /获取可用模型.*<details class="settings-disclosure provider-model-picker"><summary><strong>可用模型 · 已选 \d+ \/ \d+<\/strong><\/summary>.*搜索模型.*仅看已选/s);
  assert.match(editing, /danger-text[^>]*>删除<\/button>/);
  assert.match(summaries, /<h4>全局默认模型<\/h4>.*<fieldset[^>]*class="settings-card".*class="field setting-row".*默认模型.*class="field setting-row".*默认回答深度/s);
  assert.doesNotMatch(summaries, /soft-card|default-model-fields/);
  assert.match(module.exports.empty, /添加平台/);
  assert.doesNotMatch(module.exports.empty, /默认模型|默认回答深度|尚未添加平台/);
  assert.match(module.exports.fixed, /默认模型/);
  assert.doesNotMatch(module.exports.fixed, /默认回答深度/);
  assert.equal((summaries.match(/class="provider-account"/g) ?? []).length, 7);
  assert.equal((summaries.match(/aria-haspopup="dialog"/g) ?? []).length, 7 + 1);
  assert.doesNotMatch(summaries, /account-config|provider-modal|type="password"|收起/);
  assert.doesNotMatch(summaries, /provider-protocol|model-count|已启用模型|OpenAI 兼容/);
  assert.match(summaries, /\+ 添加平台<\/button>/);
  for (const name of ['DeepSeek', 'OpenAI', 'Anthropic', 'OpenRouter', '硅基流动', 'Magpie']) assert.ok(account.includes('>' + name + '</button>'), name);
  assert.match(account, /class="secondary-button"[^>]*>获取可用模型/); assert.match(account, /provider-modal-foot/);
  assert.match(account, /https:\/\/api.example.com\/v1\/chat\/completions/);
  assert.match(account, /type="password"/); assert.match(account, /aria-label="显示 API Key"/);
  assert.match(account, />测试连接<\/button>/); assert.match(account, /aria-live="polite"/);
  assert.equal((heatmap.match(/class="heat-cell /g) ?? []).length, 359);
  assert.match(heatmap, /2025-12-15 — 2026-12-08/); assert.doesNotMatch(heatmap, /2026-12-(09|10|11|12|13)/);
  assert.match(heatmap, /近一年/);
  assert.match(heatmap, /class="heatmap-calendar" style="--heatmap-weeks:52"/);
  assert.match(heatmap20, /class="heatmap-calendar" style="--heatmap-weeks:20"/);
  assert.doesNotMatch(heatmap, /heatmap-scroll/);
  assert.equal((heatmap.match(/tabindex="0"/gi) ?? []).length, 1);
  assert.equal((heatmap20.match(/class="heat-cell /g) ?? []).length, 135);
  assert.match(heatmap20, /2026-07-27 — 2026-12-08/); assert.match(heatmap20, /最近 20 周/);
  assert.equal((im.match(/width="32" height="32" viewBox="0 0 32 32"/g) ?? []).length, 3);
  for (const color of ['#00D6B9', '#3370FF', '#0089FF', '#2AABEE', '#fff']) assert.ok(im.includes(color), color);
});

test('a skill card saves enablement and edited body independently without an outer save button', async () => {
  // Render the real card's state transitions without a browser; leaf controls and IPC are inert.
  const stubs = {
    react: `
      let states = [], deps = [], index = 0, effects = [];
      export function begin() { index = 0; effects = []; }
      export function flush() { effects.forEach(run => run()); }
      export function useState(initial) { const i = index++; if (!(i in states)) states[i] = initial; return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }]; }
      export function useRef(initial) { const i = index++; if (!(i in states)) states[i] = { current: initial }; return states[i]; }
      export function useEffect(run, next) { const i = index++; if (!deps[i] || next.some((value, j) => value !== deps[i][j])) { deps[i] = next; effects.push(run); } }
    `,
    'react/jsx-runtime': `export const Fragment = 'fragment'; export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`,
    './api.js': `export const invoke = async (channel, payload) => { globalThis.calls.push({ channel, payload }); return payload; };`,
    './ui.jsx': `export const Icon = 'icon', Avatar = 'avatar'; export const errorText = String;`,
    './components/Select.jsx': `export const CustomSelect = 'select', MultiSelect = 'multi-select', ActionMenu = 'action-menu';`,
    './components/Markdown.jsx': `export default 'markdown';`,
    './components/InfoTip.jsx': `export const InfoTip = 'tip';`,
  };
  const result = await build({ stdin: { contents: `import { SkillCard } from './apps/desktop/SkillsPanel.jsx'; import { begin, flush } from 'react'; export { SkillCard, begin, flush };`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle: true, write: false, format: 'cjs', jsx: 'automatic', plugins: [{ name: 'skill-state-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) ? { path: args.path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path] }));
  } }] });
  const module = { exports: {} }, calls = [];
  runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, calls, TextEncoder });
  const { SkillCard, begin, flush } = module.exports;
  let skill = { id: 'imported-a', name: '写作', description: '说明', content: 'old', source: 'imported', enabled: true };
  const render = () => { begin(); const tree = SkillCard({ skill, refresh: async () => {} }); flush(); return tree; };
  const find = (tree, matches) => {
    if (!tree || typeof tree !== 'object') return;
    if (matches(tree)) return tree;
    for (const child of [tree.props?.children].flat(Infinity)) { const result = find(child, matches); if (result) return result; }
  };
  find(render(), node => node.type === 'button' && node.props['aria-label'] === '配置写作').props.onClick();
  await find(render(), node => node.props?.role === 'switch').props.onChange();
  assert.equal(calls[0].channel, 'skill:save');
  assert.equal(calls[0].payload.enabled, false);
  find(render(), node => node.type === 'button' && node.props.children === '编辑正文').props.onClick();
  find(render(), node => node.type === 'textarea').props.onChange({ target: { value: 'new' } });
  await find(render(), node => node.type === 'button' && node.props.children === '保存正文').props.onClick();
  assert.equal(calls[1].channel, 'skill:save');
  assert.deepEqual(Object.keys(calls[1].payload).sort(), ['content','id']);
  assert.equal(calls[1].payload.content, 'new');
});

test('provider form tests current unsaved fields, toggles key visibility and clears stale diagnostics', async () => {
  const stubs = {
    react: `
      let states = [], index = 0;
      export function begin() { index = 0; }
      export function useState(initial) { const i = index++; if (!(i in states)) states[i] = initial; return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }]; }
      export function useRef(initial) { const i = index++; if (!(i in states)) states[i] = { current: initial }; return states[i]; }
      export const useId = () => 'api-key'; export const useEffect = () => {};
    `,
    'react/jsx-runtime': `export const Fragment = 'fragment'; export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`,
    './api.js': `export const invoke = (channel, payload) => globalThis.probe(channel, payload);`,
    './ui.jsx': `export const Field = 'field', Form = 'form', Icon = 'icon', Avatar = 'avatar', Modal = 'modal'; export const errorText = String;`,
    './components/Select.jsx': `export const CustomSelect = 'select', GroupedModelSelect = 'models';`,
  };
  const result = await build({ stdin: { contents: `export { ProviderDialog } from './apps/desktop/ModelSettings.jsx'; export { begin } from 'react';`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle: true, write: false, format: 'cjs', jsx: 'automatic', plugins: [{ name: 'provider-state-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) ? { path: args.path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path] }));
  } }] });
  const module = { exports: {} }, calls = []; let complete;
  runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, URL, probe: (channel, payload) => { calls.push({ channel, payload }); return new Promise(resolve => { complete = resolve; }); } });
  const { ProviderDialog, begin } = module.exports;
  const render = () => { begin(); return ProviderDialog({ account: { id: 'saved', label: '账户', hasApiKey: true, apiKind: 'openai-compatible', baseUrl: 'https://old.test/v1', manualModels: ['saved-model'] }, presets: [{ id: 'deepseek', name: 'DeepSeek' }] }); };
  const find = (tree, matches) => {
    if (!tree || typeof tree !== 'object') return;
    if (matches(tree)) return tree;
    for (const child of [tree.props?.children].flat(Infinity)) { const result = find(child, matches); if (result) return result; }
  };
  const button = label => find(render(), node => node.type === 'button' && (node.props.children === label || node.props['aria-label'] === label));
  const input = () => find(render(), node => node.type === 'input' && node.props.id === 'api-key');
  assert.equal(input().props.type, 'password');
  input().props.onChange({ target: { value: 'unsaved-key' } });
  button('显示 API Key').props.onClick(); assert.equal(input().props.type, 'text');
  button('隐藏 API Key').props.onClick(); assert.equal(input().props.type, 'password');
  find(render(), node => node.type === 'field' && node.props.label === '服务地址').props.onChange({ target: { value: 'https://OLD.test:443/v1/chat/completions' } });
  assert.equal(input().props.value, 'unsaved-key');
  find(render(), node => node.type === 'field' && node.props.label === '服务地址').props.onChange({ target: { value: 'https://api.commandcode.ai/provider/v1/chat/completions' } });
  assert.equal(input().props.value, '');
  input().props.onChange({ target: { value: 'unsaved-key' } });
  find(render(), node => node.type === 'input' && node.props['aria-label'] === '手动补充模型 ID').props.onChange({ target: { value: 'deepseek/deepseek-v4.1-flash' } });
  const pending = button('测试连接').props.onClick();
  assert.equal(button('正在测试…').props.disabled, true);
  await button('正在测试…').props.onClick(); assert.equal(calls.length, 1);
  assert.equal(calls[0].channel, 'provider:testConnection');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].payload)), { accountId: 'saved', apiKind: 'openai-compatible', apiKey: 'unsaved-key', baseUrl: 'https://api.commandcode.ai/provider/v1/chat/completions', modelId: 'deepseek/deepseek-v4.1-flash' });
  complete({ ok: true, modelId: calls[0].payload.modelId, message: '连接成功（380 ms）' }); await pending;
  assert.ok(find(render(), node => node.props?.className === 'provider-connection success'));
  assert.equal(input().props.value, 'unsaved-key');
  input().props.onChange({ target: { value: '' } });
  assert.ok(!find(render(), node => node.props?.className === 'provider-connection success'));
  find(render(), node => node.type === 'select').props.onChange('anthropic');
  const failed = button('测试连接').props.onClick();
  assert.equal(calls[1].payload.apiKey, ''); assert.equal(calls[1].payload.apiKind, 'anthropic');
  complete({ ok: false, message: '认证失败（HTTP 401），请检查 API Key' }); await failed;
  assert.ok(find(render(), node => node.props?.className === 'provider-connection error'));
  assert.ok(calls.every(call => call.channel === 'provider:testConnection'));
});

test('provider dialog preserves drafts on failure, stays open after discovery, and guards cancel/save/delete', async () => {
  const stubs = {
    react: `
      let states = [], index = 0;
      export function begin(reset = false) { index = 0; if (reset) states = []; }
      export function useState(initial) { const i = index++; if (!(i in states)) states[i] = initial; return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }]; }
      export function useRef(initial) { const i = index++; if (!(i in states)) states[i] = { current: initial }; return states[i]; }
      export const useId = () => 'provider-test'; export const useEffect = effect => { globalThis.effect = effect; };
    `,
    'react/jsx-runtime': `export const Fragment = 'fragment'; export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`,
    './api.js': `export const invoke = (channel, payload) => globalThis.probe(channel, payload);`,
    './ui.jsx': `export const Field = 'field', Icon = 'icon', Avatar = 'avatar', Modal = 'modal'; export const errorText = error => error.message;`,
    './components/Select.jsx': `export const CustomSelect = 'select', GroupedModelSelect = 'models';`,
  };
  const result = await build({ stdin: { contents: `export { AccountCard, ProviderDialog, default as ModelSettings } from './apps/desktop/ModelSettings.jsx'; export { begin } from 'react';`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle: true, write: false, format: 'cjs', jsx: 'automatic', plugins: [{ name: 'provider-dialog-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) ? { path: args.path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path] }));
  } }] });
  const module = { exports: {} }, calls = []; let resolve, reject, closed = 0, refreshed = 0, valid = true;
  const context = { module, exports: module.exports, URL, probe: (channel, payload) => { calls.push({ channel, payload }); return new Promise((yes, no) => { resolve = yes; reject = no; }); } };
  runInNewContext(result.outputFiles[0].text, context);
  const { AccountCard, ProviderDialog, ModelSettings, begin } = module.exports;
  const presets = [{ id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://example.test/v1' }, { id: 'magpie', name: 'Magpie', baseUrl: 'http://127.0.0.1:3425/v1' }];
  const saved = { id: 'saved', label: '供应商', hasApiKey: true, enabled: true, apiKind: 'openai-compatible', baseUrl: 'https://example.test/v1', manualModels: ['manual'], discoveredModels: ['remote'] };
  let account;
  const refresh = async () => { refreshed++; };
  const picker = {open:false};
  const render = () => {
    begin(); const tree = ProviderDialog({ account, presets, refresh, onClose: () => { closed++; } });
    find(tree,node=>node.type==='details').props.ref.current = picker;
    tree.props.ref.current = { querySelector: () => ({ reportValidity: () => valid }) }; return tree;
  };
  const find = (tree, matches) => {
    if (!tree || typeof tree !== 'object') return;
    if (matches(tree)) return tree;
    for (const child of [tree.props?.children].flat(Infinity)) { const result = find(child, matches); if (result) return result; }
  };
  const button = label => find(render(), node => node.type === 'button' && (node.props.children === label || node.props['aria-label'] === label));
  const input = () => find(render(), node => node.type === 'input' && node.props.id === 'provider-test');
  const submit = () => find(render(), node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  const modelInput = () => find(render(), node => node.props['aria-label'] === '手动补充模型 ID');
  const reset = nextAccount => { account = nextAccount; begin(true); calls.length = 0; closed = refreshed = 0; };

  button('取消').props.onClick(); assert.equal(closed, 1); assert.equal(calls.length, 0);
  reset();
  input().props.onChange({ target: { value: 'draft-key' } });
  modelInput().props.onChange({ target: { value: ' draft-model ' } });
  let prevented = false;
  modelInput().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.equal(modelInput().props.value, '');
  assert.equal(picker.open, true);
  const modelCheck = model => find(render(), node => node.type === 'label' && node.props.className === 'provider-model-option' && node.props.children[1].props.children === model).props.children[0];
  assert.equal(modelCheck('draft-model').props.checked, true);
  modelCheck('draft-model').props.onChange({ target: { checked: false } }); assert.equal(modelCheck('draft-model').props.checked, false);
  modelInput().props.onChange({ target: { value: 'manual' } }); button('添加').props.onClick();
  const failed = submit();
  await submit(); button('取消').props.onClick();
  assert.equal(calls.length, 1); assert.equal(closed, 0);
  reject(new Error('保存失败')); await failed;
  assert.equal(input().props.value, 'draft-key');
  assert.ok(find(render(), node => node.props.role === 'alert' && node.props.children === '保存失败'));
  assert.equal(closed, 0);
  const saving = submit();
  assert.equal(calls[1].payload.apiKey, 'draft-key');
  assert.deepEqual(Array.from(calls[1].payload.manualModels), ['manual']);
  resolve({ ...saved, discoveredModels: [] }); await saving;
  assert.equal(closed, 1); assert.equal(refreshed, 1);
  assert.equal(input().props.value, '');

  reset(saved);
  let preventedCancel = false, stoppedCancel = false;
  render().props.onCancel({ preventDefault() { preventedCancel = true; }, stopPropagation() { stoppedCancel = true; } });
  assert.equal(preventedCancel && stoppedCancel, true); assert.equal(closed, 1); assert.equal(calls.length, 0);
  closed = 0; valid = false;
  await button('获取可用模型').props.onClick(); assert.equal(calls.length, 0);
  valid = true;
  picker.open = false;
  const discovery = button('获取可用模型').props.onClick();
  assert.equal(calls[0].channel, 'provider:saveAccount'); assert.equal('apiKey' in calls[0].payload, false);
  resolve(saved); await new Promise(setImmediate);
  assert.equal(calls[1].channel, 'provider:discoverAccount');
  resolve({ discovery: 'available', models: ['remote'], account: saved }); await discovery;
  assert.equal(closed, 0); assert.equal(refreshed, 1);
  assert.equal(picker.open, true);
  assert.ok(find(render(), node => node.props.role === 'status' && node.props.children === '已获取 1 个模型'));
  modelCheck('manual').props.onChange({ target: { checked: false } });
  modelCheck('remote').props.onChange({ target: { checked: false } });
  const update = submit(); assert.deepEqual(Array.from(calls[2].payload.manualModels), []);
  assert.deepEqual(Array.from(calls[2].payload.removedModels), ['manual', 'remote']);
  resolve({ ...saved, manualModels: [], discoveredModels: [] }); await update; assert.equal(closed, 1);

  reset(saved);
  input().props.onChange({ target: { value: 'rotated-key' } });
  modelCheck('remote').props.onChange({ target: { checked: false } });
  const rotated = submit();
  resolve({ ...saved, discoveredModels: ['remote', 'newly-discovered'] }); await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  assert.deepEqual(Array.from(calls[1].payload.removedModels), ['remote', 'newly-discovered']);
  resolve({ ...saved, discoveredModels: [] }); await rotated;
  assert.equal(closed, 1);

  reset(saved);
  await button('删除').props.onClick(); assert.equal(calls.length, 0);
  button('保留').props.onClick(); assert.equal(button('确认删除'), undefined);
  await button('删除').props.onClick();
  const deleting = button('确认删除').props.onClick();
  await button('确认删除').props.onClick(); assert.equal(calls.length, 1);
  assert.equal(calls[0].channel, 'provider:removeAccount'); assert.equal(calls[0].payload.accountId, 'saved');
  reject(new Error('删除失败')); await deleting; assert.equal(closed, 0);
  const retry = button('确认删除').props.onClick(); resolve({ removed: true }); await retry;
  assert.equal(closed, 1); assert.equal(refreshed, 1);

  reset(saved);
  button('清空').props.onClick(); assert.equal(modelCheck('remote').props.checked, false);
  button('全选').props.onClick(); assert.equal(modelCheck('remote').props.checked, true);
  input().props.onChange({ target: { value: 'old-endpoint-draft-key' } });
  button('Magpie').props.onClick();
  assert.equal(input().props.value, '');
  assert.equal(find(render(), node => node.props.className === 'provider-model-option'), undefined);
  modelInput().props.onChange({ target: { value: 'local-model' } }); button('添加').props.onClick();
  assert.equal(modelCheck('local-model').props.checked, true);
  find(render(), node => node.type === 'field' && node.props.label === '服务地址').props.onChange({ target: { value: 'http://localhost:8788/v1' } });
  assert.equal(find(render(), node => node.props.className === 'provider-model-option'), undefined);
  const localSave = submit();
  assert.equal(calls[0].payload.vendor, 'magpie'); assert.equal('apiKey' in calls[0].payload, false);
  resolve({ ...saved, vendor: 'magpie', baseUrl: 'http://localhost:8788/v1', manualModels: [], discoveredModels: [] }); await localSave;

  begin(true); calls.length = 0; let edited = 0;
  const card = () => { begin(); return AccountCard({ account: saved, refresh, onEdit: () => { edited++; } }); };
  find(card(), node => node.type === 'button').props.onClick(); assert.equal(edited, 1); assert.equal(calls.length, 0);
  const toggle = find(card(), node => node.props.role === 'switch').props.onChange();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { channel: 'provider:saveAccount', payload: { id: 'saved', enabled: false } });
  resolve({ ...saved, enabled: false }); await toggle;

  begin(true);
  const settings = () => { begin(); return ModelSettings({ data: { providerAccounts: [saved], presets }, refresh }); };
  find(settings(), node => node.type === 'button').props.onClick();
  const quick = find(settings(), node => node.type?.name === 'StewardSetup');
  assert.equal(find(settings(), node => node.type === ProviderDialog), undefined);
  assert.equal(quick.props.data.providerAccounts[0].id, saved.id);
  quick.props.manage();
  let editor = find(settings(), node => node.type === ProviderDialog);
  assert.equal(editor.props.account, undefined);
  editor.props.onClose(); assert.equal(find(settings(), node => node.type === ProviderDialog), undefined);
  find(settings(), node => node.type === AccountCard).props.onEdit();
  editor = find(settings(), node => node.type === ProviderDialog); assert.equal(editor.props.account.id, saved.id);

  const magpie = { ...saved, id: 'local', vendor: 'magpie', baseUrl: presets[1].baseUrl, hasApiKey: false };
  const checkRefresh = () => assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))),
    { channel: 'provider:discoverAccount', payload: { accountId: 'local', metadataOnly: true } });
  reset(magpie);
  ModelSettings({ data: { providerAccounts: [saved, magpie], presets }, refresh });
  context.effect();
  assert.equal(calls.length, 1); checkRefresh();
  resolve({ discovery: 'available' }); await new Promise(setImmediate);
  assert.equal(refreshed, 1);
  for (const [action, result] of [[() => button('测试连接').props.onClick(), { ok: true }], [submit, magpie]]) {
    reset(magpie);
    const pending = action();
    resolve(result); await new Promise(setImmediate);
    checkRefresh(); resolve({ discovery: 'available' }); await pending;
    assert.equal(refreshed, 1);
  }
});

test('U-211 · 更新状态从 IPC 回读，检查、下载、回退和重启各由独立操作触发', async () => {
  for (const [term, section, target] of [
    ['检查更新','通用与更新','version'], ['热更新','通用与更新','version'],
    ['更新源','网络与更新源','update-source'], ['回退','运行与操作记录','recovery'],
  ]) {
    assert.equal(searchSettings(term)[0].label, section);
    assert.equal(settingTarget(term), target);
  }
  const result = await build({entryPoints:[fileURLToPath(new URL('../apps/desktop/Settings.jsx',import.meta.url))],
    bundle:true,write:false,jsx:'automatic',platform:'node',format:'cjs',packages:'external'});
  const require = createRequire(import.meta.url), module = {exports:{}}, cells = [], calls = [];
  let cursor, effect, poll, finish, listener;
  const state = {status:'idle',baseVersion:'1.0.0',runningVersion:'1.0.0',source:'',defaultSource:'https://example.org/latest'};
  const react = {...require('react'), useEffect:fn => { effect = fn; }, useState(initial) {
    const i = cursor++;
    if (!(i in cells)) cells[i] = initial;
    return [cells[i],value => { cells[i] = value; }];
  }};
  const window = {crewlink:{onEvent(fn) { listener = fn; return () => {}; }, async invoke(name,payload) {
    calls.push([name,structuredClone(payload)]);
    if (name === 'update:configure') state.source = payload.source;
    if (name === 'update:check') Object.assign(state,{status:'available',version:'1.0.1',size:3984589,summary:'改善消息滚动'});
    if (name === 'update:download') {
      Object.assign(state,{status:'downloading',progress:62});
      await new Promise(resolve => { finish = resolve; });
      state.status = 'ready';
    }
    if (name === 'update:rollback') Object.assign(state,{status:'ready',version:state.baseVersion});
    return {...state};
  }}};
  runInNewContext(result.outputFiles[0].text, {module,exports:module.exports,require:id => id === 'react' ? react : require(id),
    window,console,URL,setTimeout:fn => { poll=fn; },clearTimeout:()=>{}});
  let sourceOnly = false, recovery = false;
  const draw = () => { cursor=0; return module.exports.UpdateSettings({sourceOnly,recovery}); };
  const nodes = el => !el?.props ? [] : [el,...[el.props.children].flat(Infinity).flatMap(nodes)];
  const find = predicate => nodes(draw()).find(predicate)?.props;
  const button = label => find(el => el.type === 'button' && el.props.children === label);
  const field = () => find(el => el.props.label === '更新清单地址');
  const edit = value => field().onChange({target:{value}});
  const html = () => require('react-dom/server').renderToStaticMarkup(draw());
  draw(); let detach = effect(); await new Promise(setImmediate);
  assert.match(html(),/当前版本 v1\.0\.0/);
  assert.deepEqual(calls,[['update:status',{}]]);
  assert.equal(field(), undefined);
  sourceOnly = true;
  assert.equal(button('检查更新'), undefined);
  for (const value of ['http://mirror.example','file:///tmp/x','https://me:pass@mirror.example','https://mirror.example/#fragment']) {
    edit(value); assert.equal(button('保存').disabled,true); assert.equal(button('检查更新'),undefined);
  }
  edit('https://mirror.example/latest'); await button('保存').onClick();
  assert.equal(field().value,state.source); assert.equal(state.source,'https://mirror.example/latest');
  edit(''); await button('保存').onClick(); assert.equal(state.source,'');
  sourceOnly = false;
  await button('检查更新').onClick();
  assert.match(html(),/新版本 1\.0\.1 · 3\.8 MB.*下载更新.*改善消息滚动/s);
  assert.equal(button('立即重启生效'),undefined);
  const downloading = button('下载更新').onClick();
  assert.deepEqual(calls.at(-1),['update:download',{version:'1.0.1'}]);
  detach(); draw(); detach=effect(); await poll();
  assert.match(html(),/正在下载 62%.*<progress/s);
  finish(); await downloading;
  assert.ok(button('立即重启生效')); assert.equal(calls.some(([name]) => name === 'update:restart'),false);
  await button('立即重启生效').onClick();
  assert.deepEqual(calls.at(-1),['update:restart',{}]);
  detach(); draw(); detach=effect();
  async function refresh(patch) {
    Object.assign(state,patch);
    listener({type:'tool_end',toolName:'crewlink_get_setup_status'});
    await new Promise(setImmediate);
  }
  await refresh({status:'requires_full_install',fullInstallUrl:'file:///not-allowed'});
  assert.match(html(),/需要安装完整应用/); assert.doesNotMatch(html(),/下载更新|下载完整安装包|requires_full_install/);
  await refresh({fullInstallUrl:'https://example.org/install'});
  await button('下载完整安装包 ↗').onClick();
  assert.deepEqual(calls.at(-1),['system:openExternal',{url:state.fullInstallUrl}]);
  await refresh({status:'error',error:'验签失败',rollbackReason:'上次启动未完成，已自动回退',runningVersion:'1.0.1'});
  assert.match(html(),/当前版本 v1\.0\.1.*验签失败/s);
  assert.doesNotMatch(html(),/内置版本|回退/);
  recovery = true;
  assert.match(html(),/故障恢复.*内置版本 1\.0\.0.*已自动回退.*验签失败/s);
  await button('回退到内置版本').onClick();
  assert.deepEqual(calls.at(-1),['update:rollback',{}]);
  assert.match(html(),/立即重启生效<\/button>.*role="status">待回退到内置版本 1\.0\.0</s);
  assert.equal(button('回退到内置版本'),undefined);
  recovery = false;
  assert.doesNotMatch(html(),/内置版本|回退/);
  assert.ok(button('立即重启生效'));
  detach();
});
