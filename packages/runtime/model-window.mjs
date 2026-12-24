import { DEFAULT_COMPACTION } from '../shared/compaction.js';

// All thresholds are in input tokens. Account for CJK separately from ASCII.
export const DEFAULT_WINDOW = 256_000;
export function estimateTokens(text) {
  let units = 0;
  for (let i = 0; i < text.length; i++) units += text.charCodeAt(i) < 128 ? 1 : 4;
  return Math.ceil(units / 4);
}

export function modelWindow({ contextWindow, maxTokens = 0 } = {}, {lightPercent} = DEFAULT_COMPACTION) {
  const width = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : DEFAULT_WINDOW;
  const usable = Math.floor(Math.max(width - maxTokens, width / 2));
  return { usable, check: Math.floor(usable * lightPercent / 100), hard: usable };
}

// The SDK keeps immutable completed results. Never count their UI metadata twice,
// or serialize a base64 payload to approximate the cost of a vision input.
const resultCosts = new WeakMap();
export function messageTokens(message) {
  if (resultCosts.has(message)) return resultCosts.get(message);
  let images = 0;
  const payload = JSON.stringify(message, function (key, value) {
    if (this === message && key === 'details') return undefined;
    if (value?.type === 'image' && value.data) { images++; return undefined; }
    return value;
  });
  const cost = estimateTokens(payload) + images * 1600 + 1;
  if (message.role === 'toolResult') resultCosts.set(message, cost);
  return cost;
}
export const transcriptTokens = messages => messages.reduce((n, m) => n + messageTokens(m), 1);

// Keep usage calibration and overflow recovery local to the selected candidate.
// A smaller fallback must neither inherit nor shrink the primary model's budget.
export function trackWindow(ctx) {
  const states = new WeakMap();
  let active;
  const state = model => {
    if (!states.has(model)) states.set(model, { ...modelWindow(model), retries:0, extra:0, limit:Infinity });
    return states.get(model);
  };
  ctx.observeUsage = (model, usage) => {
    const window = state(model);
    const actual = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
    if (actual > 0 && window.sent) window.extra = Math.max(0, actual - window.sent);
    // The recovery ceiling only fits the rejected request. Keep the smaller
    // history, but leave room for new evidence and the next tool call.
    delete window.ceiling;
  };
  ctx.shrinkContext = model => {
    const window = state(model);
    if (window.retries >= 3 || !window.sent) return false;
    window.retries++;
    window.limit = Math.floor((ctx.contextTrace?.recentCount ?? 0) / 2);
    window.ceiling = Math.floor((window.sent + window.fixed) / 2);
    return true;
  };
  // One CJK character per remaining token is safe for a mixed text batch.
  ctx.readBudgetChars = () => {
    const available = Math.min(active.hard - active.extra, active.ceiling ?? Infinity);
    // Old reads and history can be indexed to make space for the next page.
    return Math.max(0, Math.min(available - active.fixed, Math.max(50 * 1024, available - active.sent)));
  };
  return (model, settings = DEFAULT_COMPACTION) => {
    const window = active = state(model);
    const available = Math.max(0, window.hard - window.extra);
    const threshold = percent => Math.max(0, Math.floor(window.usable * percent / 100) - window.extra);
    return {
      usable:window.usable, extra:window.extra, rejected:window.ceiling !== undefined ? window.sent : undefined,
      ai:Math.min(available, threshold(settings.aiPercent)),
      target:threshold((settings.targetMinPercent + settings.targetMaxPercent) / 2),
      hard: Math.min(available, window.ceiling ?? Infinity),
      check: Math.min(settings.enabled ? threshold(settings.lightPercent) : available, window.ceiling ?? Infinity),
      limit:window.limit, retries:window.retries,
      record(messages, fixed) {
        window.sent = transcriptTokens(messages);
        window.fixed = fixed;
      },
    };
  };
}
