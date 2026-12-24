import { BUSINESS_REQUESTS, matchesBusinessSchema } from '../packages/runtime/business-schema.mjs';

function ipcRule(rule) {
  if (rule.type === 'integer') return { ...rule, type: 'number', integer: true };
  if (rule.type === 'array') return { ...rule, items: ipcRule(rule.items) };
  if (rule.type !== 'object') return { ...rule, ...(rule.pattern ? { pattern: new RegExp(rule.pattern) } : {}) };
  return {
    type: 'object',
    properties: Object.fromEntries(Object.entries(rule.properties).map(([name, child]) => [name, { ...ipcRule(child), optional: !rule.required.includes(name) }])),
    ...(rule.additionalProperties ? { additionalProperties: ipcRule(rule.additionalProperties) } : {}),
    validate: value => matchesBusinessSchema(value, rule),
  };
}
export const BUSINESS_SCHEMAS = Object.freeze(Object.fromEntries(
  Object.entries(BUSINESS_REQUESTS).map(([key, rule]) => ['business:' + key, ipcRule(rule)]),
));
export function businessHandlers({ runtime, pickFiles, actor }) {
  return Object.fromEntries(Object.keys(BUSINESS_REQUESTS).map(key => [
    'business:' + key, input => runtime.business[key](input, actor, pickFiles),
  ]));
}
