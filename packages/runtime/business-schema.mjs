import { BLOCKS, LABELS, fieldKey, configIssue } from '../shared/business-board.js';
import { CrewLinkError } from './shared.mjs';

const text = (maxLength = 60, minLength = 1) => ({ type: 'string', maxLength, minLength });
const integer = (maximum = 36500, minimum = 0) => ({ type: 'integer', minimum, maximum });
const choice = values => ({ type: 'string', enum: values });
const array = (items, maxItems, minItems = 0) => ({ type: 'array', items, maxItems, minItems });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const id = { ...text(256), pattern: '^[a-zA-Z0-9_.:-]+$' };
const labels = Object.fromEntries(Object.keys(LABELS).map(key => [key, text(100)]));
const layout = {
  name: text(200), unit: text(100), mode: choice(['snapshot', 'events', 'tasks']), formula: choice(['shortfall', 'balance']),
  staleDays: integer(), periodDays: integer(), labels: object(labels),
  extras: array(object({ key: { ...text(33), pattern: '^x[a-z0-9]{1,32}$' }, label: text(100) }), 50),
  required: array({ ...text(33), pattern: fieldKey.source }, 100),
  pages: array(object({ name: text(100), blocks: array(choice(Object.keys(BLOCKS)), 50, 1) }), 50, 1),
};
const config = object({ ...layout, showProgress: { type: 'boolean' } }, Object.keys(layout));

export const BUSINESS_TOOLS = [
  { name: 'business_catalog', label: '查看应用结构', description: '查看当前项目或当前私聊的业务应用字段和布局，不读取填报记录。', parameters: object({}), replay: 'safe' },
  { name: 'business_draft', label: '起草业务应用', replay: 'never',
    description: '只起草，用户在业务应用预览后发布。新建传 template（recruitment 招聘、purchase 分批采购、custom 通用、monthly_plan 月计划、project_tasks 项目任务）。修改传 id，优先用上次返回的 draftId 原地更新草案。patch 局部覆盖，labels 合并，pages、required 和 extras 各传完整列表。任务模式 tasks 默认按状态跟踪，需百分比时传 showProgress: true。filter 筛选，table 明细，metrics 指标，distribution 分布，trend 更新趋势。',
    parameters: object({
      id, template: choice(['recruitment', 'purchase', 'custom', 'monthly_plan', 'project_tasks']),
      patch: object({ ...config.properties, labels: object(labels, []) }, []),
    }, []) },
];

export const BUSINESS_REQUESTS = {
  list: object({ projectId: id, includeDrafts: { type: 'boolean' } }, []),
  read: object({ id, batch: integer(999_999) }, ['id']),
  publish: object({ id, draftId: id, draftUpdatedAt: integer(Number.MAX_SAFE_INTEGER), projectId: id, version: integer(1e8), config }, ['version', 'config']),
  restore: object({ id, version: integer(1e8, 1), target: integer(1e8, 1) }),
  copy: object({ id, version: integer(1e8, 1) }),
  submit: object({ id, version: integer(1e8, 1), kind: choice(['base', 'event']),
    values: { type: 'object', properties: {}, required: [], additionalProperties: text(4000, 0), maxProperties: 100, propertyNames: { pattern: fieldKey.source } } }),
  resolve: object({ id, entryId: id, currentId: id, choice: choice(['accept', 'keep']) }),
  pick: object({ id }),
  import: object({ id, version: integer(1e8, 1), token: id, sheet: integer(1_048_575), kind: choice(['base', 'event']),
    mapping: { type: 'object', properties: {}, required: [], additionalProperties: integer(1023), maxProperties: 100, propertyNames: { pattern: fieldKey.source } } }),
  dismiss: object({ id, draftUpdatedAt: integer(Number.MAX_SAFE_INTEGER) }, ['id']),
  share: object({ id, version: integer(1e8, 1), reporter: text(60), code: text(4000, 0),
    access: choice(['base', 'event', 'view']) }),
  revoke: object({ id, grantId: id }),
};

// The very same declarations are checked for model arguments, host calls and IPC.
export function matchesBusinessSchema(value, rule) {
  if (!rule) return false;
  if (rule.type === 'object') {
    return value != null && [Object.prototype, null].includes(Object.getPrototypeOf(value))
      && Object.keys(value).length <= (rule.maxProperties ?? 128)
      && rule.required.every(key => Object.hasOwn(value, key))
      && Object.entries(value).every(([key, item]) => (!rule.propertyNames || fieldKey.test(key))
        && matchesBusinessSchema(item, Object.hasOwn(rule.properties, key) ? rule.properties[key] : rule.additionalProperties));
  }
  if (rule.type === 'array') return Array.isArray(value) && value.length >= rule.minItems && value.length <= rule.maxItems && value.every(x => matchesBusinessSchema(x, rule.items));
  if (rule.type === 'integer') return Number.isSafeInteger(value) && value >= rule.minimum && value <= rule.maximum;
  if (rule.type === 'boolean') return typeof value === 'boolean';
  return rule.type === 'string' && typeof value === 'string' && value.length >= (rule.minLength ?? 0) && value.length <= (rule.maxLength ?? 256)
    && (!rule.enum || rule.enum.includes(value)) && (!rule.pattern || new RegExp(rule.pattern).test(value));
}
export function validateConfig(value) {
  if (!matchesBusinessSchema(value, config) || configIssue(value)) throw new CrewLinkError('business/invalid-config');
}
