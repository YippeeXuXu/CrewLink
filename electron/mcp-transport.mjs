import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import pkg from '../package.json' with { type: 'json' };
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';
import { boundedText } from '../packages/runtime/capability-web.mjs';

const maxBytes = 2 * 1024 * 1024;
const fail = (code = 'protocol') => { throw new CrewLinkError('mcp/' + code); };

// Remote diagnostics can contain authorization headers, URLs or private input.
// Only fixed categories leave the transport, never the remote text itself.
function rejection({error,result}) {
  if (error?.code === -32602) return 'invalid-arguments';
  const detail = JSON.stringify(error ?? [result.content,result.structuredContent]);
  if (/quota|credit[s]? exhausted|usage limit|配额|额度|限额|余额不足/i.test(detail)) return 'quota';
  if (/\b429\b|too many requests|rate[ _-]?limit|throttl|限流|频控|频率|过于频繁/i.test(detail)) return 'rate-limited';
  if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden|api[ _-]?key|authentication|未授权|无权限|鉴权/i.test(detail)) return 'unauthorized';
  return 'rejected';
}

function checkHttpStatus(response) {
  if (response.status === 429) fail('rate-limited');
  if ([401,403].includes(response.status)) fail('unauthorized');
  if (!response.ok || response.redirected) fail('http');
}

// Both legacy SSE and stdio carry successive messages in a single open stream.
async function* frames(stream, sse) {
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let buffer = '';
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk,{stream:true});
    if (buffer.length > maxBytes) fail('too-large');
    const parts = buffer.split(sse ? /\r?\n\r?\n/ : /\r?\n/);
    buffer = parts.pop();
    for (const part of parts) {
      if (!part.trim()) continue;
      if (!sse) { yield {data:part}; continue; }
      const lines = part.split(/\r?\n/);
      const data = lines.filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
      if (data) yield {event:lines.find(line=>line.startsWith('event:'))?.slice(6).trim(),data};
    }
  }
}

async function receive(iterator,id) {
  for (;;) {
    const {done,value} = await iterator.next();
    if (done) fail('disconnected');
    const message = JSON.parse(value.data);
    if (message.id === id && !message.method) return message;
  }
}

function stdio({command,args,env},signal) {
  // Never inherit provider credentials or Electron/Node startup flags from the desktop.
  const base = Object.fromEntries(['PATH','HOME','TMPDIR','LANG','SystemRoot','USERPROFILE','TEMP','PATHEXT']
    .filter(key => process.env[key]).map(key => [key,process.env[key]]));
  const child = spawn(command,args,{env:{...base,...env},shell:false,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const stop = () => {
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  };
  signal.addEventListener('abort',stop,{once:true});
  child.on('error',error => child.stdout.destroy(error));
  child.stdin.on('error',error => child.stdout.destroy(error));
  const messages = frames(Readable.toWeb(child.stdout),false);
  return {
    async send(message) {
      child.stdin.write(JSON.stringify(message)+'\n');
      if (message.id !== undefined) return receive(messages,message.id);
    },
    close() { signal.removeEventListener('abort',stop); stop(); },
  };
}

function http(endpoint,signal,fetchFn) {
  const headers = {...endpoint.headers,'Content-Type':'application/json',Accept:'application/json, text/event-stream'};
  let messages, url = endpoint.url;
  async function openEvents() {
    const response = await fetchFn(url,{method:'GET',headers:{...endpoint.headers,Accept:'text/event-stream'},
      signal,redirect:'error',credentials:'omit'});
    checkHttpStatus(response);
    if (!/^text\/event-stream\b/i.test(response.headers.get('content-type'))) fail('http');
    messages = frames(response.body,true);
    const {value} = await messages.next();
    if (value?.event !== 'endpoint') fail();
    const target = new URL(value.data,url);
    if (target.origin !== new URL(url).origin || target.username || target.password) fail('endpoint');
    url = target.href;
    endpoint.redact.push(url,...target.searchParams.values());
  }
  return {
    async send(message) {
      if (endpoint.transport === 'sse' && !messages) await openEvents();
      const post = () => fetchFn(url,{method:'POST',headers:{...headers},redirect:'error',credentials:'omit',
        body:JSON.stringify(message),signal});
      let response = await post();
      if (message.method === 'initialize' && !messages && [404,405].includes(response.status)) {
        await response.body?.cancel();
        await openEvents();
        response = await post();
      }
      if (!response.ok || response.redirected || messages || message.id === undefined) {
        await response.body?.cancel();
        checkHttpStatus(response);
        if (message.id !== undefined) return receive(messages,message.id);
        return;
      }
      if (message.method === 'initialize') {
        const session = response.headers.get('mcp-session-id');
        if (session) {
          if (!/^[\x21-\x7e]{1,256}$/.test(session)) fail();
          headers['Mcp-Session-Id'] = session;
          endpoint.redact.push(session);
        }
      }
      if (/^text\/event-stream\b/i.test(response.headers.get('content-type'))) {
        const events = frames(response.body,true);
        try { return await receive(events,message.id); }
        finally { await events.return(); }
      }
      return JSON.parse(await boundedText(response,signal,maxBytes));
    },
    version(version) { headers['MCP-Protocol-Version'] = version; },
  };
}

export async function withMcpTools(endpoint,{signal,authorize,fetchFn,timeoutMs},run) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const closed = new AbortController();
  const guard = AbortSignal.any([closed.signal,timeout,...(signal ? [signal] : [])]);
  let channel, sequence = 0, sentWrite = false;
  async function rpc(method,params,write = false) {
    authorize();
    guard.throwIfAborted();
    const id = method.startsWith('notifications/') ? undefined : ++sequence;
    if (write) sentWrite = true;
    const message = await channel.send({jsonrpc:'2.0',id,method,params});
    if (id === undefined) return;
    if (message?.jsonrpc !== '2.0' || message.id !== id || (!message.result && !message.error)) fail();
    if (message.error || message.result.isError) {
      sentWrite = false;
      fail(rejection(message));
    }
    return message.result;
  }
  try {
    authorize();
    guard.throwIfAborted();
    channel = endpoint.transport === 'stdio' ? stdio(endpoint,guard) : http(endpoint,guard,fetchFn);
    const init = await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'CrewLink',version:pkg.version}});
    if (!['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(init.protocolVersion)) fail();
    channel.version?.(init.protocolVersion);
    await rpc('notifications/initialized',{});
    const tools = [], seen = new Set();
    let cursor, size = 0;
    do {
      const page = await rpc('tools/list',cursor ? {cursor} : {});
      if (!Array.isArray(page.tools)) fail();
      size += JSON.stringify(page.tools).length;
      if (size > maxBytes) fail('too-large');
      for (const tool of page.tools) if (typeof tool?.name === 'string' && tool.name) tools.push(tool);
      cursor = page.nextCursor;
      if (cursor && (typeof cursor !== 'string' || seen.has(cursor))) fail();
      seen.add(cursor);
    } while (cursor);
    authorize();
    return await run(tools,(name,args,write) => rpc('tools/call',{name,arguments:args},write));
  } catch (error) {
    if (sentWrite && !['mcp/rate-limited','mcp/unauthorized'].includes(error.code)) fail('outcome-unknown');
    if (timeout.aborted) fail('timeout');
    if (error instanceof CrewLinkError && !error.code.startsWith('material/')) throw error;
    if (['ENOENT','EACCES'].includes(error.code)) fail('program');
    if (error instanceof SyntaxError) fail();
    fail('unavailable');
  } finally {
    channel?.close?.();
    closed.abort();
  }
}
