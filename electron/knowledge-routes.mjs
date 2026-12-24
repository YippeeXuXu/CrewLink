import { CrewLinkError } from '../packages/runtime/shared.mjs';

const identifier = { type: 'string', minLength: 1, maxLength: 256, pattern: /^[A-Za-z0-9_.:-]+$/ };
const text = maxLength => ({ type: 'string', minLength: 1, maxLength, validate: value => Boolean(value.trim()) });
const optional = schema => ({ ...schema, optional: true });
const choice = (...values) => ({ type: 'string', enum: values });
const object = (properties, validate) => ({ type: 'object', properties, ...(validate ? { validate } : {}) });

const room = { roomId: identifier };
const conversation = { ...room, employeeId:optional(identifier) };
const scope = choice('personal', 'company', 'project');
const visibility = choice('internal', 'external');
const revision = { type: 'number', integer: true, minimum: 1 };

export const KNOWLEDGE_SCHEMAS = Object.freeze({
  'knowledge:library': object({}),
  'knowledge:configureAutoMemory': object({ enabled: { type: 'boolean' } }),
  'knowledge:organize': object({}),
  'knowledge:promote': object({ entryId: identifier, expectedRevision: revision }),
  'knowledge:semantic': object({}),
  'knowledge:configureSemantic': object({ enabled: {type:'boolean'}, port: optional({type:'number',integer:true,minimum:1024,maximum:65535}),
    model: optional({type:'string',pattern:/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,119}$/}) },
    input=>input.enabled ? Boolean(input.port && input.model) : input.port===undefined && input.model===undefined),
  'knowledge:list': object({ scope, projectId: optional(identifier) }, input => Boolean(input.projectId) === (input.scope === 'project')),
  'knowledge:save': object({
    entryId: optional(identifier), expectedRevision: optional(revision), scope: optional(scope), projectId: optional(identifier),
    copy: optional({ type: 'boolean' }), visibility: optional(visibility), title: text(120), text: text(Number.MAX_SAFE_INTEGER),
  }, input => {
    if (Boolean(input.entryId) !== Boolean(input.expectedRevision)) return false;
    if (input.copy && (!input.entryId || input.scope !== 'project')) return false;
    // Older editors omit the destination entirely when changing only the text.
    if (!input.scope) return Boolean(input.entryId) && !input.projectId;
    return Boolean(input.projectId) === (input.scope === 'project')
      && (input.visibility !== 'external' || input.scope === 'company');
  }),
  'knowledge:communication': object({ expectedRevision: revision, enabled: optional({type:'boolean'}), reset: optional({type:'boolean'}) },
    input => input.reset === true ? input.enabled === undefined : input.reset === undefined && input.enabled !== undefined),
  'knowledge:forget': object({ entryId: identifier, expectedRevision: revision }),
  'knowledge:status': object(conversation),
  'knowledge:compress': object({ ...conversation, cancel:optional({type:'boolean'}) }, input => !input.cancel || Boolean(input.employeeId)),
  'knowledge:restore': object(conversation),
  'knowledge:search': object({ ...room, query: text(1000) }),
  'knowledge:suggestions': object({}),
  'knowledge:decide': object({ suggestionId: identifier, action: choice('adopt', 'dismiss', 'rollback') }),
});

export const KNOWLEDGE_CHANNELS = Object.freeze(Object.keys(KNOWLEDGE_SCHEMAS));

export function knowledgeHandlers({ runtime, actor, visibleRoomMessages }) {
  const store = runtime.knowledge;
  const active = new Map();
  const key = ({roomId,employeeId}) => JSON.stringify([roomId,employeeId]);
  const status = input => {
    const data = store.status(input,visibleRoomMessages(input.roomId),actor);
    const live = data.employeeId && runtime.engine?.activeContextWindow?.(input.roomId,data.employeeId,actor);
    return {...data, compacting:active.has(key({...input,employeeId:data.employeeId})),
      ...(live && {estimatedTokens:live.estimatedTokens,contextWindow:live.contextWindow,usable:live.usable,
        modelId:live.modelId,occupancySource:'request'})};
  };
  function compress(input) {
    const messages = visibleRoomMessages(input.roomId);
    // Preserve the synchronous, local excerpt command used by pre-upgrade clients.
    if (!input.employeeId) return store.compress(input,messages,actor);
    const task = key(input);
    if (input.cancel) {
      active.get(task)?.abort();
      return status(input);
    }
    if (active.has(task)) throw new CrewLinkError('knowledge/busy');
    const controller = new AbortController();
    active.set(task,controller);
    return (async () => {
      try { await runtime.engine.compressConversation(input,actor,controller.signal); }
      finally {
        active.delete(task);
        if (controller.signal.aborted) throw new CrewLinkError('run/cancelled');
      }
      return status(input);
    })();
  }
  return {
    'knowledge:library': () => store.library(actor),
    'knowledge:configureAutoMemory': input => store.configureAutoMemory(input, actor),
    'knowledge:organize': () => runtime.autoMemory.run(actor, { force: true }),
    'knowledge:promote': input => store.promote(input, actor),
    'knowledge:semantic': () => ({ ...store.semantic.read(actor), bundled: store.bundledEmbedding }),
    'knowledge:configureSemantic': async input => ({ ...await store.semantic.configure(input,actor), bundled: store.bundledEmbedding }),
    'knowledge:list': input => store.list(input, actor),
    'knowledge:save': input => store.save(input, actor),
    'knowledge:communication': input => store.updateCommunication(input, actor),
    'knowledge:forget': input => store.forget(input, actor),
    'knowledge:status': status,
    'knowledge:compress': compress,
    'knowledge:restore': input => store.restore(input, visibleRoomMessages(input.roomId), actor),
    'knowledge:search': input => store.search(input, visibleRoomMessages(input.roomId), actor),
    'knowledge:suggestions': () => store.suggestions(visibleRoomMessages, actor),
    'knowledge:decide': input => store.decide(input, visibleRoomMessages, actor),
  };
}
