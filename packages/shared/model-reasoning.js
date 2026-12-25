// Model IDs may include a router namespace, a release date or a quantization suffix.
export const REASONING_LABELS = Object.freeze({
  off: '默认（由模型决定）', none: '关闭思考', on: '开启思考',
  minimal: '最低', low: '快速', medium: '均衡', high: '深度', xhigh: '极高', max: '最高', ultra: '超强', persistent: '持续',
});
export const REASONING_EFFORTS = Object.freeze(['default', ...Object.keys(REASONING_LABELS)]);
const levels = ['low', 'medium', 'high'];
const deepSeekV4 = /(?:^|\/)deepseek-v4/i;

// Older callers pass a transport name instead of an account and use the family fallback.
export function reasoningOptionsForModel(modelId, account) {
  const model = String(modelId ?? '').trim().toLowerCase().split('/').at(-1);
  const declared = account?.reasoningLevelsByModel?.[modelId];
  let values;
  if (Array.isArray(declared) && declared.length) {
    values = ['off', 'none', ...declared];
  } else if (deepSeekV4.test(model)) {
    values = ['off', 'none', 'low', 'high', 'max'];
  } else if (model.match(/\b(?:gpt-[56]|codex|o[134])(?:$|[-.:])/)) {
    values = ['off', 'none', ...levels, 'xhigh'];
  } else if (model.match(/^(?:claude-(?:3[.-]7|4|sonnet|opus)|sonnet|opus|gemini-(?:2\.5|[34]))(?:$|[-.:])/)) {
    values = ['off', 'none', ...levels];
    if (model.match(/\b(?:opus|pro|ultra)\b/)) values.push('xhigh');
  } else if (model.match(/^(?:deepseek-(?:reasoner|r1|v3[.-]2)|qwq)(?:$|[-.:])|\bthinking\b/)) {
    values = ['off', 'on', 'none'];
  } else if (!model || model.match(/^(?:gpt-[34]|deepseek-chat|qwen-turbo|claude-3(?:[.-]5)?-haiku)/)) {
    return { supported: false, options: [{ value: 'off', label: '当前模型不支持调节' }] };
  } else {
    // Keep existing adjustable levels for private aliases whose capabilities are unknown.
    values = ['off', ...levels];
  }
  return { supported: true, options: values.map(value => ({ value, label: REASONING_LABELS[value] })) };
}

export function normalizeReasoningEffort(value, modelId, account) {
  const { options } = reasoningOptionsForModel(modelId, account);
  // Existing V4 profiles used the binary switch, which previously requested high.
  if (value === 'on' && deepSeekV4.test(modelId)) value = 'high';
  return options.some(option => option.value === value) ? value : 'off';
}

// Older workspace and preview callers pass the model first.
export function alignReasoningEffort(modelId, effort, account) {
  return normalizeReasoningEffort(effort, modelId, account);
}

export function reasoningLevelForModel(modelId, effort, account) {
  const aligned = normalizeReasoningEffort(effort, modelId, account);
  return aligned === 'on' ? 'high' : aligned;
}

const modelNames = new Map([
  ['deepseek-chat', 'DeepSeek Chat'], ['deepseek-reasoner', 'DeepSeek Reasoner'],
  ['deepseek-v3', 'DeepSeek V3'], ['deepseek-r1', 'DeepSeek R1'],
]);
export function friendlyModelName(id) {
  if (!id) return id;
  id = id.replace(/^auto\//, '');
  if (modelNames.has(id)) return modelNames.get(id);
  const deepseek = /^deepseek-(v[\d.]+)(?:-(flash|pro))?$/i.exec(id);
  if (deepseek) return 'DeepSeek ' + deepseek[1].toUpperCase() + (deepseek[2] ? ' ' + (deepseek[2].toLowerCase() === 'flash' ? 'Flash' : 'Pro') : '');
  const claude = /^claude-(sonnet|opus|haiku)-(\d+)(?:-(\d{1,2}))?$/.exec(id);
  if (claude) return `Claude ${claude[1][0].toUpperCase() + claude[1].slice(1)} ${claude[2]}${claude[3] ? '.' + claude[3] : ''}`;
  if (/^gpt-\d+(?:\.\d+)?o?(?:-mini|-nano|-pro)?$/.test(id)) return id.replace('gpt', 'GPT').replace(/-(mini|nano|pro)$/, ' $1');
  const gemini = /^gemini-(\d+(?:\.\d+)?)-(pro|flash|flash-lite)$/.exec(id);
  if (gemini) return `Gemini ${gemini[1]} ${gemini[2].split('-').map(word => word[0].toUpperCase() + word.slice(1)).join('-')}`;
  return id;
}
