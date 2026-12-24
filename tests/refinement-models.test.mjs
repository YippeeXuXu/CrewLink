import test from 'node:test';
import assert from 'node:assert/strict';
import { ENGLISH_NAMES, pickRandomEnglishName } from '../packages/shared/english-names.js';
import { reasoningOptionsForModel, alignReasoningEffort, reasoningLevelForModel } from '../packages/shared/model-reasoning.js';
import { normalizeProvider } from '../packages/runtime/provider-registry.mjs';
import { defaultProjectRecipient, effortLabel, employeeEffortLabel, employeeModelConfig } from '../apps/desktop/presentation.js';
import { isLoopbackUrl } from '../packages/shared/provider-auth.js';

test('loopback readiness uses the parsed HTTP hostname, enabled account and selected model', () => {
  for (const baseUrl of ['http://127.0.0.1:8787/v1', 'https://localhost/v1', 'http://[::1]/v1']) {
    assert.equal(isLoopbackUrl(baseUrl), true);
    const account = { id: 'local', baseUrl, enabled: true, hasApiKey: false, manualModels: ['local-model'] };
    const data = { providerAccounts: [account], defaultModelConfig: { providerAccountId: 'local', modelId: 'local-model' } };
    assert.equal(employeeModelConfig({}, data).ready, true);
    account.enabled = false; assert.equal(employeeModelConfig({}, data).ready, false);
  }
  for (const baseUrl of ['http://localhost.example/v1', 'https://127.0.0.1.example/v1', 'http://localhost@remote.test/v1', 'file://localhost/v1', 'not-a-url']) assert.equal(isLoopbackUrl(baseUrl), false);
});

test('100 distinct English names exclude existing names, including case and exhausted pools', () => {
  assert.equal(ENGLISH_NAMES.length, 100);
  assert.equal(new Set(ENGLISH_NAMES).size, 100);
  assert.ok(ENGLISH_NAMES.every(name => /^[A-Z][a-z]+$/.test(name)));
  const used = [];
  for (let i = 0; i < 105; i++) {
    const name = pickRandomEnglishName(used.map(name => ` ${name.toUpperCase()} `));
    assert.ok(!used.includes(name)); used.push(name);
  }
  assert.equal(new Set(used.slice(0, 100)).size, 100);
  assert.equal(pickRandomEnglishName(ENGLISH_NAMES.slice(1)), ENGLISH_NAMES[0]);
});

test('model effort options follow capabilities and normalize stale choices', () => {
  const cases = [
    [['', undefined, 'gpt-4other', 'deepseek-chat', 'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'claude-3-5-haiku-20241022'], ['off']],
    [['deepseek-reasoner', 'deepseek-r1', 'deepseek-ai/DeepSeek-R1-0528', 'qwq', 'Qwen/QwQ-32B'], ['off', 'on', 'none']],
    [['o1', 'o3-mini', 'o4-mini', 'gpt-5', 'gpt-5.1', 'claude-opus-4', 'gemini-2.5-pro', 'gemini-3-pro-preview'], ['off', 'none', 'low', 'medium', 'high', 'xhigh']],
    [['claude-3-7-sonnet', 'claude-sonnet-4-5', 'gemini-2.5-flash'], ['off', 'none', 'low', 'medium', 'high']],
    [['custom-model', 'other/o30'], ['off', 'low', 'medium', 'high']],
  ];
  for (const [models, expected] of cases) for (const model of models) {
    const { supported, options } = reasoningOptionsForModel(model);
    assert.equal(supported, expected.length > 1, model);
    assert.deepEqual(options.map(option => option.value), expected, model);
    for (const value of ['inherit', 'off', 'on', 'default', 'low', 'medium', 'high', 'none', 'xhigh', 'max']) {
      const aligned = alignReasoningEffort(model, value);
      assert.equal(aligned, expected.includes(value) ? value : 'off', `${model}: ${value}`);
    }
  }
  assert.equal(normalizeProvider({ modelId: 'deepseek-chat', reasoningEffort: 'high' }).reasoning, false);
  assert.equal(normalizeProvider({ modelId: 'deepseek-reasoner', reasoningEffort: 'off' }).reasoning, false);
  assert.equal(normalizeProvider({ modelId: 'deepseek-reasoner', reasoningEffort: 'on' }).reasoning, true);
  assert.deepEqual(['off', 'none', 'on', 'xhigh'].map(effortLabel), ['默认', '关闭思考', '开启思考', '极高']);
  assert.equal(reasoningLevelForModel('deepseek-reasoner', 'on'), 'high');
  assert.equal(reasoningLevelForModel('custom', 'default'), 'off');
  assert.equal(reasoningLevelForModel('gpt-5', 'low'), 'low');
});

test('project recipients prefer the first coordinator in membership order and skip outsiders', () => {
  const employees = [{ id: 'steward' }, { id: 'engineer' }, { id: 'lead2' }, { id: 'lead1' }];
  const project = { members: [{ principalId: 'local:engineer', role: 'member' }, { principalId: 'peer:outside', role: 'coordinator' }, { principalId: 'local:lead1', role: 'coordinator' }, { principalId: 'local:lead2', role: 'coordinator' }] };
  assert.equal(defaultProjectRecipient(project, employees).id, 'lead1');
  assert.equal(defaultProjectRecipient({ members: project.members.slice(0, 2) }, employees).id, 'engineer');
  assert.equal(defaultProjectRecipient({ members: [] }, employees), undefined);
});

test('employee badges use the effective model capability after default/account fallback', () => {
  const data = { defaultModelConfig: { providerAccountId:'a', modelId:'deepseek-chat', reasoningEffort:'high' }, providerAccounts:[{ id:'a', label:'DeepSeek', enabled:true, manualModels:['deepseek-chat', 'deepseek-reasoner'] }] };
  assert.equal(employeeEffortLabel({ reasoningEffort:'inherit' }, data), '默认');
  assert.equal(employeeEffortLabel({ providerAccountId:'a', modelId:'deepseek-reasoner', reasoningEffort:'off' }, data), '默认');
  assert.equal(employeeEffortLabel({ providerAccountId:'removed', modelId:'gpt-5', reasoningEffort:'high' }, data), '默认');
});

test('vision targets resolve to the current account and require a usable model',()=>{
  const account={id:'single',baseUrl:'http://127.0.0.1:8467',enabled:true,manualModels:['local-vision']};
  const data={providerAccounts:[account],defaultModelConfig:{providerAccountId:'single',modelId:'local-vision'}};
  const target={providerAccountId:'single',modelId:'local-vision'};
  assert.equal(employeeModelConfig(target,data).ready,true);
  assert.equal(employeeModelConfig({},data).modelId,'local-vision');
  assert.equal(employeeModelConfig({...target,modelId:'removed'},data).modelId,'local-vision');
  account.enabled=false;
  assert.equal(employeeModelConfig(target,data).ready,false);
});
