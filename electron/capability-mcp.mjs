import { textPage } from '../packages/shared/text-page.js';
import { mcpActions, MCP_ACTION_LABELS, MCP_ERRORS } from '../packages/shared/mcp-actions.js';
import { createHash } from 'node:crypto';
import { buildCatalogInstall, MCP_CATALOG, validateMcpUrl } from '../packages/integrations/mcp-catalog-pure.js';
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';
import { withMcpTools } from './mcp-transport.mjs';

// Only these adapters can treat a business call as a read. Arbitrary tools
// require owner confirmation, even when a remote server claims readOnlyHint.
const actions = {
  'tools/list': {},
  'tools/call': { write:true },
  search_documents: { args:query => ({query}) },
  get_document: { args:id => ({id}) },
  list_events: { args:date => ({date}) },
  create_draft: { write:true, args:text => ({text}) },
  'resolve-library-id': { args:libraryName => ({libraryName,query:libraryName}) },
  issue_read: { args:subject => {
    const match = /^([\w-]{1,39})\/([\w.-]{1,100})#([1-9]\d{0,8})$/.exec(subject);
    if (!match) denied();
    return { method:'get',owner:match[1],repo:match[2],issue_number:Number(match[3]) };
  } },
};
const denied = () => { throw new CrewLinkError('auth/tool-denied'); };
const unavailable = () => { throw new CrewLinkError('mcp/unavailable'); };
const keyFor = id => 'mcp.' + createHash('sha256').update(id).digest('hex').slice(0,40);

function connection(id, saved) {
  const config = JSON.parse(saved);
  const entry = MCP_CATALOG.find(item => item.id === id);
  const { capability, secrets } = entry ? buildCatalogInstall(entry,config.values) : config;
  const values = new Map(secrets.map(({name,value}) => [name,value]));
  const fill = value => value.replace(/\$CREWLINK_SECRET_([A-Z][A-Z0-9_]*)/g, (_,name) => values.get(name) || unavailable());
  const transport = capability.transport, redact = [...values.values()];
  if (transport === 'stdio') {
    const env = Object.fromEntries(Object.entries(capability.env ?? {}).map(([key,value])=>[key,fill(value)]));
    const args = capability.args.map(fill);
    redact.push(...Object.values(env), ...args, ...args.filter(arg=>arg.includes('=')).map(arg=>arg.slice(arg.indexOf('=')+1)));
    return {transport,command:capability.command,args,env,redact};
  }
  const url = validateMcpUrl(fill(capability.url));
  const headers = {};
  for (const [key,value] of Object.entries(capability.headers ?? {})) {
    if (!/^[a-z0-9_-]+$/i.test(key) || /^(?:host|content-length|transfer-encoding|connection|proxy-.*|origin|mcp-.*|accept|content-type)$/i.test(key)) unavailable();
    headers[key] = fill(value);
    if (/^(?:Bearer|Basic)\s+/i.test(headers[key])) redact.push(headers[key].replace(/^\S+\s+/,''));
    if (/^cookie$/i.test(key)) redact.push(...headers[key].split(';').map(pair=>pair.slice(pair.indexOf('=')+1).trim()));
  }
  const parsed = new URL(url);
  redact.push(url, ...Object.values(headers), ...parsed.searchParams.values(), ...parsed.pathname.split('/').filter(part=>part.length>=12));
  return {transport,url,headers,redact};
}

function safeText(text,redact) {
  for (const value of new Set(redact.filter(Boolean).sort((a,b)=>b.length-a.length))) {
    text = text.replaceAll(value,'[已隐藏]').replaceAll(JSON.stringify(value).slice(1,-1),'[已隐藏]');
  }
  return text;
}

export function createCapabilityMcp({ read, secretService, settings, fetchFn = fetch, timeoutMs = 15000 }) {
  const enabled = () => read().filter(item=>item.enabled === true &&
    (item.id.startsWith('import-') || MCP_CATALOG.some(entry=>entry.id===item.id)));
  // Unlocking, refreshing or reloading a profile can reconstruct identical rows.
  // A new save always changes revision, even when only the encrypted endpoint changed.
  const current = entry => entry && enabled().some(row=>row.id===entry.id && row.revision===entry.revision && row.transport===entry.transport);
  async function request(entry,options,run) {
    let endpoint;
    try { endpoint = connection(entry.id,secretService.get(keyFor(entry.id))); }
    catch { unavailable(); }
    return withMcpTools(endpoint,{...options,fetchFn,timeoutMs},(tools,call)=>run(tools,call,text=>safeText(text,endpoint.redact)));
  }
  return {
    settings,
    async discover(id) {
      const entry = enabled().find(row=>row.id===id);
      const authorize = () => { if (!current(entry)) denied(); };
      authorize();
      try {
        return await request(entry,{authorize},(tools,_call,safe)=>({names:tools.map(tool=>safe(tool.name))}));
      } catch (error) {
        return {error:MCP_ERRORS[error.code] ?? '配置已经停用或变更，请刷新后重试。'};
      }
    },
    list(_employeeId,write) {
      return enabled().flatMap(item => mcpActions(item.id,item.transport).filter(name => Boolean(actions[name].write) === write)
        .map(name => ({service:item.id, action:name, label:MCP_ACTION_LABELS[name]})));
    },
    prepare(_employeeId, {service,action,subject,name,arguments:input,offset,limit},write) {
      const entry = enabled().find(item=>item.id===service);
      if (!entry || !mcpActions(service,entry.transport).includes(action) || Boolean(actions[action].write) !== write) denied();
      const generic = action === 'tools/call', listing = action === 'tools/list';
      if (generic && (typeof name !== 'string' || !name.trim() || !input || Array.isArray(input) || typeof input!=='object')) denied();
      const args = generic ? input : actions[action].args?.(subject);
      const check = () => { if (!current(entry)) denied(); };
      const resource = generic ? name+'（可能写入、删除或对外发送）'
        : MCP_ACTION_LABELS[action] + (listing ? '' : (write ? '（确认后只保存草稿）\n' : ' · ') + subject);
      return {
        resource:entry.title + ' · ' + resource,
        ...(generic && {mcpArguments:JSON.stringify(args,null,2),key:JSON.stringify([service,name,args])}),
        risk:write ? 'high' : 'medium',
        check,
        async execute({signal,authorize}) {
          const validate = () => { check(); authorize(); };
          validate();
          return request(entry,{signal,authorize:validate},async (tools,call,safe) => {
            let resultText;
            if (listing) {
              resultText = JSON.stringify(tools.map(({name,description,inputSchema})=>({name,description,inputSchema})));
            } else {
              const tool = tools.find(item => item.name === (generic ? name : action));
              if (!tool) throw new CrewLinkError('mcp/not-listed');
              if (!generic && ((!write && tool.annotations?.readOnlyHint !== true) || tool.annotations?.destructiveHint === true)) unavailable();
              const result = await call(tool.name,args,write);
              validate();
              const text = result.content?.filter(item=>item.type==='text' && typeof item.text==='string').map(item=>item.text).join('\n');
              resultText = text || JSON.stringify(result.structuredContent ?? result.content);
              if (!resultText) unavailable();
            }
            const {text:untrustedText,...page} = textPage(safe(resultText),{offset,limit});
            return {untrustedText,...page};
          });
        },
      };
    },
  };
}
