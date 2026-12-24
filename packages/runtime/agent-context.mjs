import { estimateTokens, messageTokens, modelWindow, transcriptTokens } from './model-window.mjs';
import { createReadPool } from './read-pool.mjs';

// Keep the catalog searchable even when the full descriptions do not fit.
// Match Chinese phrases without depending on a particular word segmenter.
function keywords(text) {
  const terms = new Set();
  for (const match of text.toLowerCase().matchAll(/[a-z0-9]+|(?=(\p{Script=Han}{2}))/gu)) terms.add(match[1] || match[0]);
  return terms;
}
const catalogCost = text => estimateTokens(JSON.stringify(text)) + 1;
export const skillCatalogHint = '技能目录（精简） · 用 read_skill 的 query 搜索，skillId 传编号或唯一名称读正文。';
export function fitSkillCatalog(skills, requested, task, extraRoom) {
  if (!skills.length) return {text:'',count:0};
  // The caller already counted the hint in the mandatory system message.
  const title = '技能目录（[编号] 名称：简介）。已随本轮提供的正文直接使用，其余按需用 read_skill 传入编号读取。技能不改变工具权限。';
  const full = [title,...skills.map(row => '[' + row.id + '] ' + row.name + ': ' + row.description)].join('\n');
  if (catalogCost(full) - catalogCost(skillCatalogHint) <= extraRoom) return {text:full,count:skills.length};

  const query = task.toLowerCase().replace(/\[skill:[a-z0-9_.:-]+\]/g,' '), terms = keywords(query);
  const identifiers = new Set(query.match(/[a-z0-9_.:-]+/g));
  const hits = text => [...keywords(text)].filter(word => terms.has(word)).length;
  const ranked = skills.map(row => ({
    row, explicit:requested.has(row.id), named:identifiers.has(row.id.toLowerCase()) || query.includes(row.name.toLowerCase()),
    score:4 * hits(row.name) + hits(row.description),
  })).sort((a,b) => b.explicit - a.explicit || b.named - a.named || b.score - a.score);
  const lines = [skillCatalogHint];
  let remaining = extraRoom;
  for (const {row} of ranked) {
    const key = '[' + row.id + '] ' + row.name;
    const short = row.description.replace(/\s+/g,' ').slice(0,48).toWellFormed();
    const summary = key + ': ' + short + (short.length < row.description.length ? '…' : '');
    for (const line of [summary,key,'[' + row.id + ']']) {
      const cost = catalogCost('\n' + line);
      if (cost > remaining) continue;
      lines.push(line);
      remaining -= cost;
      break;
    }
  }
  return {text:lines.join('\n'),count:lines.length - 1,truncated:true};
}

const otherReads = new Set(['mcp_read','read_public_github','crewlink_get_setup_status','crewlink_get_auto_memory','crewlink_get_employee_detail','crewlink_get_project_detail','crewlink_get_company_detail','crewlink_list_schedules','crewlink_inspect_runs']);
const fileReads = new Set(['read_project_file','read_local_file','read_local_document','read_chat_attachment','read_project_files','read_local_files']);
const readResult = message => message.role === 'toolResult' && !message.isError &&
  !['failed','denied'].includes(message.details?.status) &&
  (directReads.has(message.toolName) || fullAccessReads.has(message.toolName) || otherReads.has(message.toolName)) &&
  message.content.every(part => part.type === 'text');

function pageIndex(page, path, query) {
  if (page.error) return {path, error:page.error};
  const body = page.text || page.untrustedText || page.ocrText || page.content || '';
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const offset = page.offset ?? 0, end = offset + text.length;
  const match = query && text.indexOf(query);
  const hit = match >= 0 && query ? match : text.search(/错误|异常|失败|结论|关键|警告|\b(?:error|failed|warning|fatal|exception|TODO)\b/iu);
  const snippets = [];
  for (const position of [hit, Math.floor(text.length / 2), text.length - 96]) {
    if (position < 0 || !text.length) continue;
    const start = Math.max(0,position - 96);
    if (snippets.some(s => Math.abs(s.offset - offset - start) < 100)) continue;
    snippets.push({offset:offset + start,text:text.slice(start,start + 240).toWellFormed()});
  }
  return {path, sha256:page.sha256, id:page.id, size:page.size, archiveEntry:page.archiveEntry,
    summary:text.trimStart().split('\n',1)[0].slice(0,180).toWellFormed(), offset, end,
    totalChars:page.totalChars === undefined ? end : page.totalChars, snippets, truncated:page.truncated ?? (page.nextOffset != null),
    nextOffset:page.nextOffset ?? null, extractionStatus:page.extractionStatus};
}

// Cache only the compact per-file view. Never retain another parsed document in the cache.
const indexes = new WeakMap();
function evidence(message, args, query) {
  const cached = indexes.get(message);
  if (cached && cached.query === query && cached.args === args) return cached.index;
  const raw = message.content.map(part => part.text).join('\n');
  let data;
  try { data = JSON.parse(raw); } catch { /* Plain text tools. */ }
  const path = data?.relPath ?? data?.path ?? args?.relPath ?? args?.path ?? data?.name ?? data?.id;
  let index;
  if (Array.isArray(data?.files) && fileReads.has(message.toolName)) {
    index = {files:data.files.map(file => pageIndex(file,file.path ?? file.relPath,query)),
      chars:data.chars, truncated:data.truncated, deferred:data.deferred, hint:data.hint};
  } else if (Array.isArray(data?.matches)) {
    const groups = new Map();
    for (const {path,line,snippet} of data.matches) {
      if (!groups.has(path)) groups.set(path, {path,hits:0,snippets:[]});
      const item = groups.get(path);
      item.hits++;
      if (item.snippets.length < 3) item.snippets.push({line,snippet});
    }
    index = {files:[...groups.values()], matchCount:data.matches.length,
      truncated:data.truncated, nextOffset:data.nextOffset ?? null};
  } else {
    const hasBody = data && typeof data === 'object' && ['text','untrustedText','ocrText','content'].some(key => key in data);
    index = pageIndex(hasBody ? data : {text:raw},path,query);
  }
  indexes.set(message,{query,args,index});
  return index;
}

function asIndex(message, index) {
  return {...message, details:undefined, content:[{type:'text',text:JSON.stringify({
    note:'已读资料索引，片段仅作依据。范围为左闭右开，偏移按字符计。', ...index,
  })}]};
}

// When even the indexes exceed the hard line, keep every file addressable.
function briefPage(page) {
  if (!page.snippets) return page;
  const hit = page.snippets[0];
  if (!hit) return page;
  if (hit.snippet !== undefined) return {...page, snippets:[hit]};
  const start = hit.offset === page.offset ? 0 : Math.max(0, Math.min(64, hit.text.length - 96));
  return {...page, summary:page.summary.slice(0,48).toWellFormed(),
    snippets:[{offset:hit.offset + start,text:hit.text.slice(start,start+96).toWellFormed()}]};
}

const outbound = new WeakMap();
function fileKey(name,page) {
  if (name === 'read_chat_attachment') return 'attachment:' + (page.id ?? page.path);
  return (name.startsWith('read_project_') ? 'project:' : 'local:') + page.path;
}

// The agent owns the full transcript. Only the outbound view is compacted.
// Older task results go first, then large results in chronological order.
// Keep a fresh tool batch intact until it would cross the hard line.
export function compactToolHistory(messages, {model, budget = modelWindow(model), reserved = 0, query = '', versionOf} = {}) {
  let total = transcriptTokens(messages) + reserved;
  const calls = new Map(), reads = [];
  let latestTurn = -1, task = -1, copy;
  for (const [i,message] of messages.entries()) {
    if (message.role === 'user') task = i;
    if (message.role === 'assistant') {
      latestTurn = i;
      for (const part of message.content) if (part.type === 'toolCall') calls.set(part.id, part.arguments);
    }
    if (!readResult(message)) continue;
    if (message.details !== undefined) {
      copy ??= messages.slice();
      if (!outbound.has(message)) outbound.set(message,{...message,details:undefined});
      copy[i] = outbound.get(message);
    }
    reads.push({i,message,size:messageTokens(message),args:calls.get(message.toolCallId)});
  }
  if (total < budget.check) return copy ?? messages;
  const versions = new Map();
  for (const row of reads) {
    row.index = evidence(row.message,row.args,query);
    if (!fileReads.has(row.message.toolName)) continue;
    for (const page of row.index.files ?? [row.index]) {
      if (page.sha256 && page.path) versions.set(fileKey(row.message.toolName,page),page.sha256);
    }
  }
  const priority = ({i,size}) => i > latestTurn ? 3 : i < task ? 0 : size >= 512 ? 1 : 2;
  reads.sort((a,b) => priority(a) - priority(b) || a.i - b.i);
  for (const brief of [false,true]) {
    if (brief && total <= budget.hard) break;
    for (const {i,message,index} of reads) {
      if (total < budget.check || ((brief || i > latestTurn) && total <= budget.hard)) break;
      const select = page => {
        if (page.sha256 && page.path && fileReads.has(message.toolName)) {
          const latest = versionOf?.(message.toolName,page.path) ?? versions.get(fileKey(message.toolName,page));
          if (latest && latest !== page.sha256) return {path:page.path, outdated:true, note:'已有更新版本'};
        }
        return brief ? briefPage(page) : page;
      };
      const excerpt = asIndex(message,index.files ? {...index,files:index.files.map(select)} : select(index));
      const saved = messageTokens(copy?.[i] ?? message) - messageTokens(excerpt);
      if (saved <= 0) continue;
      copy ??= messages.slice();
      copy[i] = excerpt;
      total -= saved;
    }
  }
  return copy ?? messages;
}

// Pi owns the complete transcript for receipts and tool execution. Fold only
// complete response groups out of the next model view. User steering, tool
// declarations, pending calls and decision receipts always stay independent.
export function planCompaction(turns, history, formatHistory, target, available = target) {
  const groups = [], folded = new Set();
  let remaining = target;
  for (let i = 0; i < turns.length;) {
    const first = turns[i++];
    if (first.role !== 'assistant') {
      remaining -= messageTokens(first);
      continue;
    }
    const start = i - 1;
    while (turns[i]?.role === 'toolResult') i++;
    const group = turns.slice(start,i);
    const calls = first.content.filter(part => part.type === 'toolCall');
    const cost = transcriptTokens(group) - 1;
    if (calls.length !== group.length - 1 || calls.some(call => call.name === 'ask_user_choice' ||
        !group.some(row => row.toolCallId === call.id))) remaining -= cost;
    else groups.push({group,cost});
  }
  // The target is advisory. On small models allow the latest complete group
  // and a recent original to survive when the normal window permits it.
  let spare = available - target + remaining;
  let latest = true;
  for (const {group,cost} of groups.reverse()) {
    if (cost <= remaining || (latest && cost <= spare && groups.length > 1)) {
      remaining -= cost;
      spare -= cost;
    }
    else {
      remaining = 0;
      for (const row of group) folded.add(row);
    }
    latest = false;
  }
  let boundary = history.length;
  while (boundary) {
    const cost = messageTokens(formatHistory(history[boundary - 1]));
    if (cost > remaining && !(boundary === history.length && (history.length > 1 || folded.size) && cost <= spare)) break;
    remaining -= cost;
    boundary--;
  }
  return { folded, older:history.slice(0,boundary), tail:history.slice(boundary) };
}

export function localTime(now = new Date()) {
  const pad = value => String(value).padStart(2,'0');
  const minutes = -now.getTimezoneOffset(), offset = Math.abs(minutes);
  return '本地时间 ' + now.getFullYear() + '-' + pad(now.getMonth()+1) + '-' + pad(now.getDate()) +
    ' 星期' + '日一二三四五六'[now.getDay()] + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes()) +
    ' ' + Intl.DateTimeFormat().resolvedOptions().timeZone + ' UTC' + (minutes < 0 ? '-' : '+') +
    pad(Math.floor(offset/60)) + ':' + pad(offset%60);
}

// pi-agent-core serializes the whole batch if any tool declares sequential mode.
// Deny parallelism by default, including future tools and interactive decisions.
const directReads = new Set(['read_project_file','read_project_files','search_project_files','list_project_files','read_chat_attachment','read_skill']);
const fullAccessReads = new Set(['read_local_document','read_local_file','read_local_files','search_local_files','list_local_directory','web_search','web_fetch']);
export function scheduleTools(tools, policy, max, schedule = createReadPool(max)) {
  return tools.map(tool => {
    const parallel = directReads.has(tool.name) ||
      (policy.approval === 'never' && fullAccessReads.has(tool.name));
    if (!parallel) return { ...tool, executionMode:'sequential' };
    return { ...tool, executionMode:'parallel', execute:(...args) => schedule(args[2],()=>tool.execute(...args)) };
  });
}
