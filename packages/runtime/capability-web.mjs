import pkg from '../../package.json' with { type: 'json' };
import { proseLinks } from '../shared/external-url.js';
import { textPage } from '../shared/text-page.js';
import { lookup } from 'node:dns';
import { Agent, get } from 'node:https';
import { pipeline, Readable } from 'node:stream';
import { createGunzip, createBrotliDecompress, createInflate } from 'node:zlib';
import { CrewLinkError } from './shared.mjs';
import { isProtectedPath } from './protected-path.mjs';

// Do not send recognizable personal records or local paths in a query or a URL.
function privateData(text) {
  return /[\w.+-]{1,64}@[\w.-]{1,253}\.[a-z]{2,}|(?:^|\D)(?:1[3-9]\d{9}|\d{17}[\dX])(?:\D|$)|(?:^|[?=&\s])(?:\/(?:Users|home|private|etc|Volumes)\/|[a-z]:[\\/]|~\/)|\b(?:github_pat_|xox[baprs]-|AKIA[A-Z0-9]{16}|AIza[\w-]{20,})|(?:密码|口令|身份证号|手机号|银行卡号)\s*[:=：]\s*\S/iu.test(text);
}

export function validSearchQuery(query) {
  if (typeof query !== 'string' || !/[\p{L}\p{N}]/u.test(query)) return false;
  const text = query.normalize('NFKC');
  if (privateData(text) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]|(?:bearer|password|secret|credential|token|api.?key|\bsk-|gh[pousr]_|[a-z0-9_-]{32,})/iu.test(text)) return false;
  if (/(?:^|[\s"'(=])(?:[a-z]:|~|\.{0,2})\/(?=\S)|file:\/\//i.test(text)) return false;
  return !text.split(/[\s,;:"'()=]+/).some(isProtectedPath);
}

// Only messages produced here can cross the tool boundary. An adapter or
// OS exception may use the same code while embedding a URL or credential.
class PublicReadError extends CrewLinkError {}
const failed = message => new PublicReadError('material/unavailable',message);
export function webFailure(error) {
  if (error instanceof CrewLinkError) {
    if (error instanceof PublicReadError && error.message !== error.code) return error.message;
    if (error.code === 'material/not-text') return '网页没有可读取的文本，可能需要登录或在浏览器中加载。';
    if (error.code === 'material/too-large') return '网页内容超过读取大小限制。';
  }
  const code = error?.code ?? '';
  if (['TimeoutError','AbortError'].includes(error?.name) || code === 'ETIMEDOUT') return '网页读取超时，请检查网络或代理。';
  if (/CERT|TLS|SSL|SELF_SIGNED/.test(code)) return '网页安全连接失败，请检查网站或代理证书。';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '无法解析网页域名，请检查网络或代理。';
  if (code === 'ERR_PROXY_TUNNEL' || code === 'ERR_INVALID_URL') return '无法建立代理连接，请检查代理地址和授权。';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return '网站或代理拒绝或中断了连接。';
  if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA' || code === 'ERR_ENCODING_NOT_SUPPORTED' || code.startsWith?.('Z_')) return '网页编码或压缩格式异常，无法解码。';
  return '无法读取公开网页，请检查网址、网络与代理设置。';
}
// Validate the normalized destination even when CONNECT delegates DNS to the proxy.
// Requiring a DNS suffix excludes *all* literals, including bracketed IPv6 and numeric IPv4 aliases.
function publicHost(host) {
  return host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host)
    && !/(?:^|\.)(?:local|localhost|internal|home|lan|onion|arpa)$/i.test(host);
}

export const MAX_PAGE_BYTES = 2 * 1024 * 1024;

export function publicDocumentUrl(link) {
  if (typeof link !== 'string' || link.length > 2048 || /[\\\s\x00-\x1f]|%(?:00|0a|0d|5c)/i.test(link)) throw failed();
  try {
    const url = publicUrl(link);
    const decoded = decodeURIComponent(link);
    if (privateData(decoded.normalize('NFKC')) || /(?:access[_-]?key|session[_-]?id|cookie|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[A-Z0-9]{16}|AIza[\w-]{20,})/i.test(decoded)
      || /[?&#](?:key|auth|authorization|passwd|pwd|session|sig|jwt|private[_-]?key)=/i.test(decoded)) throw failed();
    return url;
  } catch { throw failed(); }
}

function acceptedLink(link) {
  try { return !/(^|\.)github\.com$/i.test(publicDocumentUrl(link).hostname); }
  catch { return false; }
}

// Compatibility for older index-only calls. Direct URL reads never consult this list.
export function submittedPages(text) {
  const pages = [];
  for (const {url:link} of proseLinks(text)) {
    if (!/^https:\/\//i.test(link)) continue;
    if (acceptedLink(link) && !pages.includes(link)) pages.push(link);
  }
  return pages;
}

// Resolve each connection independently and keep the original TLS server name.
export function publicLookup(host, _options, callback, resolve = lookup) {
  resolve(host, { family:4 }, (error,address) => {
    if (error) return callback(error);
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return callback(failed());
    const [a,b,c] = address.split('.').map(Number);
    if (address.split('.').some(part=>Number(part)>255) || [0,10,127].includes(a) || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99)))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113)) return callback(failed('域名解析到非公网地址，已阻止直连。请检查系统代理或 DNS 设置。'));
    callback(null,address,4);
  });
}

function outboundAgent(host, env) {
  const proxy = env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY;
  if (!proxy) return false;
  const bypass = (env.no_proxy || env.NO_PROXY || '').toLowerCase().split(/[\s,]+/).some(entry => {
    const [pattern, port] = entry.split(':');
    if (port && port !== '443') return false;
    const domain = pattern.replace(/^\*?\./, '').replace(/\.$/, '');
    return pattern === '*' || host === domain || host.endsWith('.' + domain);
  });
  if (bypass) return false;
  const endpoint = new URL(proxy);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) throw failed();
  // Node's HTTPS agent sends CONNECT host:443, then verifies TLS for the original host.
  // Scope the agent to this request. Never change the global proxy or retry directly on errors.
  return new Agent({ proxyEnv: { HTTPS_PROXY: endpoint.href }, keepAlive: false });
}

// Electron resolves the OS proxy/PAC for each destination. Keep Node's pinned
// lookup for DIRECT and its TLS verification for CONNECT. Never bypass a failed proxy.
export function systemPublicGet(resolveProxy) {
  return async (url, options = {}) => {
    const env = options.env ?? process.env;
    if (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy) return publicGet(url,options);
    const target = new URL(url);
    if (!publicHost(target.hostname) || target.protocol !== 'https:' || target.port || target.username || target.password) throw failed();
    const {signal} = options;
    signal?.throwIfAborted();
    const stopped = Promise.withResolvers();
    const abort = () => stopped.reject(signal.reason);
    signal?.addEventListener('abort', abort, {once:true});
    let route;
    try {
      route = (await Promise.race([resolveProxy(target.origin + '/'), stopped.promise])).split(';')[0].trim();
    } catch {
      signal?.throwIfAborted();
      throw failed('无法读取系统代理配置，请检查代理服务。');
    } finally { signal?.removeEventListener('abort', abort); }
    if (route === 'DIRECT') return publicGet(url,options);
    const match = /^(PROXY|HTTPS)\s+(\[[\da-f:]+\]|[\w.-]+):(\d{1,5})$/i.exec(route);
    if (!match) throw failed('系统代理类型不受支持，请使用 HTTP 或 HTTPS 代理。');
    const proxy = (match[1].toUpperCase() === 'HTTPS' ? 'https://' : 'http://') + match[2] + ':' + match[3];
    return publicGet(url,{...options, env:{ ...env, HTTPS_PROXY:proxy }});
  };
}

export function publicGet(url, { signal, headers, redirect, env = process.env, resolveHost = lookup } = {}) {
  return new Promise((resolve,reject) => {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.port || target.username || target.password || !publicHost(target.hostname)) throw failed();
    signal?.throwIfAborted();
    const req = get(target,{signal, family:4, agent:outboundAgent(target.hostname,env),
      lookup:(host, options, callback) => publicLookup(host, options, callback, resolveHost),
      headers:{Accept:'text/html,text/plain,application/xhtml+xml,application/json','Accept-Encoding':'gzip, deflate, br','User-Agent':`CrewLink/${pkg.version} (public document reader)`, ...headers}}, response => {
      try {
        if (response.statusCode !== 200) {
          response.destroy();
          if (redirect !== 'manual') return reject(failed('网页请求返回 HTTP ' + response.statusCode + '。'));
          return resolve(new Response(null, { status: response.statusCode, headers: response.headers }));
        }
        const encoding = response.headers['content-encoding']?.trim().toLowerCase();
        const decode = new Map([['gzip',createGunzip],['br',createBrotliDecompress],['deflate',createInflate]]).get(encoding);
        if (encoding && encoding !== 'identity' && !decode) {
          response.destroy();
          return reject(failed('网站使用了不支持的压缩格式。'));
        }
        const body = decode ? pipeline(response,decode(),()=>{}) : response;
        resolve(new Response(Readable.toWeb(body), {headers:response.headers}));
      } catch { response.destroy(); reject(failed()); }
    });
    req.once('error',reject);
  });
}

export async function boundedText(response, signal, limit = 512*1024, onChunk) {
  const oversized = Number(response.headers.get('content-length')) > limit;
  if (!response.ok || response.redirected || !response.body || oversized) {
    await response.body?.cancel();
    throw oversized ? new CrewLinkError('material/too-large') : failed();
  }
  const charset = /charset\s*=\s*["']?([\w.-]+)/i.exec(response.headers.get('content-type'))?.[1] ?? 'utf-8';
  let decoder;
  try { decoder = new TextDecoder(/^gb(?:k|2312)$/i.test(charset) ? 'gb18030' : charset,{fatal:true}); }
  catch { await response.body.cancel(); throw failed('网页声明了不支持的字符编码。'); }
  const reader = response.body.getReader();
  let size = 0, value = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new CrewLinkError('material/too-large');
      value += decoder.decode(chunk.value,{stream:true});
      if (onChunk?.(value)) break;
    }
    return value + decoder.decode();
  } finally { await reader.cancel().catch(()=>{}); }
}

function plainText(html) {
  // Strip inert markup without a browser, subresource loads, script or CSS evaluation.
  const entities = { amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ' };
  const tags = /<[^<>]{0,4096}>/g;
  let cursor = 0, hidden = '', result = '';
  for (const match of html.matchAll(tags)) {
    if (!hidden) result += html.slice(cursor,match.index) + ' ';
    const marker = /^<(\/?)(script|style|noscript|svg|template)\b/i.exec(match[0]);
    if (marker) {
      const name = marker[2].toLowerCase();
      if (!hidden && !marker[1]) hidden = name;
      else if (hidden === name && marker[1]) hidden = '';
    }
    cursor = match.index + match[0].length;
  }
  if (!hidden) result += html.slice(cursor);
  return result.replace(/&(amp|lt|gt|quot|apos|nbsp);/g,(_,name)=>entities[name])
    .replace(/\s+/g,' ').trim();
}

// Only unauthenticated document reads follow redirects. Search credentials never enter this path.
export async function fetchPublicDocument(link, { signal, authorize, fetchFn = publicGet, github = false, headers }) {
  let target = publicDocumentUrl(link);
  for (let hops = 0; ; hops++) {
    signal.throwIfAborted();
    if (github && !['raw.githubusercontent.com', 'api.github.com', 'github.com'].includes(target.hostname)) throw failed();
    authorize?.();
    const response = await fetchFn(target.href, { signal, credentials:'omit', redirect:'manual',
      referrerPolicy:'no-referrer', cache:'no-store', headers });
    if (response.redirected) { await response.body?.cancel(); throw failed(); }
    if (![301,302,303,307,308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (hops >= 5 || !location || /[\\\x00-\x1f]/.test(location)) throw failed('网页重定向过多或缺少有效地址。');
    try { target = publicDocumentUrl(new URL(location, target).href); }
    catch { throw failed('重定向目标不符合公开 HTTPS 网页要求。'); }
  }
}

export async function readPage({ url, offset, limit }, { signal, publicFetch = publicGet, authorize }) {
  const deadline = AbortSignal.timeout(12000);
  const guard = signal ? AbortSignal.any([signal,deadline]) : deadline;
  const response = await fetchPublicDocument(url, { signal:guard, fetchFn:publicFetch, authorize });
  const type = response.headers.get('content-type')?.split(';')[0]?.toLowerCase().trim();
  if (!response.ok) {
    await response.body?.cancel();
    throw failed('网站返回 HTTP ' + response.status + (response.status === 429 ? '，请求过于频繁。' : [401,403].includes(response.status) ? '，访问被拒绝或需要登录。' : '。'));
  }
  if (!['text/plain','text/html','text/markdown','application/xhtml+xml','application/json'].includes(type)) {
    await response.body?.cancel();
    throw new CrewLinkError('material/not-text');
  }
  const body = await boundedText(response,guard,MAX_PAGE_BYTES);
  const content = ['text/html','application/xhtml+xml'].includes(type) ? plainText(body) : body.trim();
  if (!content || content.includes('\0')) throw new CrewLinkError('material/not-text');
  const {text:untrustedText,...page} = textPage(content,{offset,limit});
  return {source:url,untrustedText,...page};
}

const duck = 'https://html.duckduckgo.com/html/';
const wiki = 'https://zh.wikipedia.org/w/api.php';
function publicUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\\\s\x00-\x1f]/.test(value)) throw failed();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !publicHost(url.hostname)
    || /(?:password|credential|secret|token|api.?key|signature|bearer|sk-)/i.test(decodeURIComponent(url.pathname+url.search+url.hash))) throw failed();
  url.hash = '';
  return url;
}
function decodeEntities(text) {
  return text.replace(/&(?:amp|quot|apos|#(?:x[0-9a-f]+|\d+));/gi,entity=>{
    if (entity[1] !== '#') return ({'&amp;':'&','&quot;':'"','&apos;':"'"})[entity.toLowerCase()];
    const code = parseInt(entity.slice(entity[2].toLowerCase()==='x'?3:2,-1),entity[2].toLowerCase()==='x'?16:10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}
function searchLink(href) {
  const link = decodeEntities(href);
  const parsed = new URL(link,duck);
  if (/(^|\.)duckduckgo\.com$/.test(parsed.hostname)) {
    if (parsed.pathname !== '/l/') throw failed();
    return publicUrl(parsed.searchParams.get('uddg')).href;
  }
  return publicUrl(parsed.href).href;
}
function htmlEntries(body) {
  const entries = [];
  // HTML and Lite have different wrappers, but both identify the title and snippet by class.
  for (const match of body.matchAll(/<(a|td(?=[^<>]{0,4096}result-snippet))\b([^<>]{1,4096})>([\s\S]{0,8192}?)<\/\1\s*>/gi)) {
    const attrs = match[2];
    const classes = /\bclass\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1]?.split(/\s+/) ?? [];
    if (classes.includes('result__a') || classes.includes('result-link')) {
      const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
      if (href) entries.push({title:match[3],url:href});
    } else if (entries.length && (classes.includes('result__snippet') || classes.includes('result-snippet'))) {
      entries.at(-1).snippet = match[3];
    }
  }
  return entries;
}
function searchResults(entries,limit,key) {
  if (!Array.isArray(entries)) throw failed();
  const results = [], seen = new Set();
  const clean = text => decodeEntities(plainText(text)).replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,' ').trim();
  for (const item of entries) {
    if (typeof item?.title !== 'string') continue;
    try {
      const source = searchLink(item.url ?? item.link);
      const title = clean(item.title);
      const untrustedSnippet = clean(item.snippet ?? item.description ?? item.content ?? '');
      if (!title || seen.has(source) || (key && [source,title,untrustedSnippet].some(value=>value.includes(key)))) continue;
      results.push({source,title,untrustedSnippet});
      seen.add(source);
      if (results.length === limit) break;
    } catch { /* Ignore individual malformed or non-public links. */ }
  }
  return results;
}

async function searchRequest(url,{signal,fetchFn,timeoutMs,key}) {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(),timeoutMs);
  const guard = signal ? AbortSignal.any([signal,controller.signal]) : controller.signal;
  const headers = {'User-Agent':`CrewLink/${pkg.version} (desktop web search)`,Accept:'text/html, application/json'};
  if (key) headers.Authorization = 'Bearer '+key;
  let cancel;
  try {
    guard.throwIfAborted();
    const aborted = new Promise((_,reject)=>{
      cancel = ()=>reject(failed('网页检索超时，请检查网络或代理。'));
      guard.addEventListener('abort',cancel,{once:true});
    });
    const request = async () => {
      const response = await fetchFn(url.href,{headers,signal:guard,credentials:'omit',redirect:'error'});
      const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (!response.ok) { await response.body?.cancel(); throw failed('检索服务返回 HTTP ' + response.status + '。'); }
      if (!['text/html','application/json'].includes(type)) {
        await response.body?.cancel();
        throw failed();
      }
      const body = await boundedText(response,guard);
      return type === 'text/html' ? body : JSON.parse(body);
    };
    return await Promise.race([request(),aborted]);
  } finally {
    clearTimeout(timer);
    if (cancel) guard.removeEventListener('abort',cancel);
  }
}

// Only the trusted runtime may select a provider. Its key is never sent to the public fallback.
export async function searchWeb({query,limit=5}, {
  signal, fetchFn=publicGet, endpoint=process.env.CREWLINK_SEARCH_ENDPOINT,
  key=process.env.CREWLINK_SEARCH_KEY, timeoutMs=10000, authorize,
} = {}) {
  if (!validSearchQuery(query) || (key && query.includes(key)) || !Number.isSafeInteger(limit) || limit<1) throw failed();
  const primary = publicUrl(endpoint || duck);
  primary.searchParams.set('q',query);
  if (endpoint) primary.searchParams.set('limit',String(limit));
  const credential = endpoint ? key : undefined;
  const opts = {signal,fetchFn,timeoutMs};
  let primaryReason = '未找到可用结果。';
  authorize?.();
  try {
    const body = await searchRequest(primary,{...opts,key:credential});
    const entries = typeof body === 'string' ? htmlEntries(body) : body.results ?? body.web?.results ?? body.items;
    const results = searchResults(entries,limit,credential);
    if (results.length) return {results};
  } catch (error) { signal?.throwIfAborted(); primaryReason = webFailure(error); }
  signal?.throwIfAborted();
  authorize?.();
  const fallback = new URL(wiki);
  fallback.search = new URLSearchParams({action:'query',list:'search',format:'json',srlimit:String(limit),srsearch:query});
  const body = await searchRequest(fallback,opts).catch(error => {
    signal?.throwIfAborted();
    throw failed('首选检索服务：' + primaryReason + '备用服务：' + webFailure(error));
  });
  const entries = body?.query?.search;
  if (!Array.isArray(entries)) throw failed();
  const results = searchResults(entries.filter(item=>Number.isSafeInteger(item.pageid) && item.pageid>0)
    .map(item=>({...item,url:'https://zh.wikipedia.org/?curid='+item.pageid})),limit);
  return {results,fallback:'中文维基百科'};
}
