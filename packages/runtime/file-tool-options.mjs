import { CrewLinkError } from '../core/contracts/actor.mjs';
import { MAX_PAGE_CHARS } from '../shared/text-page.js';
import { createReadPool } from './read-pool.mjs';

const positive = maximum => ({type:'integer',minimum:1,maximum});
const path = {type:'string',minLength:1,maxLength:4096};
export const DEFAULT_READ_CHARS = 100_000;
const BATCH_FILES = 200, READ_CONCURRENCY = 10;
const MAX_BATCH_CHARS = BATCH_FILES * MAX_PAGE_CHARS;
export const batchOptions = key => ({
  [key]:{type:'array',items:path,minItems:1,maxItems:BATCH_FILES},
  maxChars:positive(MAX_BATCH_CHARS), perFileLimit:positive(MAX_PAGE_CHARS),
});
export const batchHint = '多份资料优先批量读，一次最多 200 个。按当前模型可用窗口分配，可用 maxChars 和 perFileLimit 缩小总量和单份字符数。截断的文件按 nextOffset 续读，deferred 列出本批未读文件。';
export const searchOptions = {
  query:{type:'string',minLength:1,maxLength:512}, regex:{type:'boolean'}, caseSensitive:{type:'boolean'},
  extensions:{type:'array',items:{type:'string',minLength:1,maxLength:64},maxItems:50},
  limit:positive(200), offset:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},
};
export const searchHint = '查找代码或资料先全文检索。query 默认不区分大小写的关键词，regex=true 按正则匹配，extensions 如 ["js","md"]。每行返回一个片段，默认 50 行，传 nextOffset 续页。';
const replacement = {
  oldText:{type:'string',minLength:1}, newText:{type:'string'},
  startLine:positive(Number.MAX_SAFE_INTEGER), endLine:positive(Number.MAX_SAFE_INTEGER),
};
export const editOptions = {
  expectedSha256:{type:'string',pattern:'^[a-f0-9]{64}$'}, ...replacement,
  edits:{type:'array',minItems:1,maxItems:100,items:{type:'object',properties:replacement,required:['newText'],additionalProperties:false}},
};
export const editHint = '局部修改已有文本，传读取的 expectedSha256。用唯一 oldText 或从 1 开始的 startLine/endLine（含首尾行）配 newText。多处用 edits 数组，均按原文定位，不能重叠。';
export const fileToolErrors = {
  'file/invalid-edit':'请用 oldText 或首尾行号定位，并提供 newText。多处修改请只传 edits 数组。',
  'file/edit-not-found':'原文未命中，请核对空格和换行，或改用行号区间。',
  'file/edit-ambiguous':'原文有多处匹配，请补充上下文或改用行号区间。',
  'file/edit-overlap':'编辑范围重叠，请合并后再替换。',
  'file/edit-line-range':'行号超出原文范围，请核对起止行。',
  'file/edit-encoding':'只支持局部编辑 UTF-8 或带字节序标记的 UTF-16 纯文本。',
  'file/external-modification-detected':'原文件已变更，未覆盖。请重新读取并核对 sha256。',
  'file/invalid-regex':'正则表达式无效，请核对 query 或使用关键词。',
  'file/invalid-batch':'请一次传入 1 至 200 个文件，并使用有效的字符预算。',
};

export function validateBatch(paths, {maxChars = MAX_BATCH_CHARS, perFileLimit = MAX_PAGE_CHARS}) {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > BATCH_FILES ||
      !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > MAX_BATCH_CHARS ||
      !Number.isSafeInteger(perFileLimit) || perFileLimit < 1 || perFileLimit > MAX_PAGE_CHARS)
    throw new CrewLinkError('file/invalid-batch');
}

// Sibling batches share file workers, never the tool slots their callers hold.
export function batchReadOptions(ctx, windowChars = ctx.readBudgetChars?.()) {
  return {windowChars, scheduleRead:ctx.scheduleBatchRead ??= createReadPool(READ_CONCURRENCY)};
}

// Spend the budget in request order and record only what the model saw.
export async function readBatch(paths, {maxChars = MAX_BATCH_CHARS, perFileLimit = MAX_PAGE_CHARS, windowChars = MAX_PAGE_CHARS,
  signal, scheduleRead = createReadPool(READ_CONCURRENCY)}, read, record) {
  const files = [], deferred = [];
  const budget = Math.max(0, Math.min(maxChars, Math.floor(windowChars)));
  let remaining = budget;
  for (let i = 0; i < paths.length; i += READ_CONCURRENCY) {
    if (!remaining) {
      for (const path of paths.slice(i)) deferred.push({path,nextOffset:0});
      break;
    }
    // A large file can use spare room left by small siblings. An equal share
    // would truncate it even when the entire batch fits in the window.
    const limit = Math.min(perFileLimit, MAX_PAGE_CHARS, remaining);
    const pages = await Promise.allSettled(paths.slice(i,i+READ_CONCURRENCY).map(async path => {
      try { return await scheduleRead(signal,()=>read(path, limit)); }
      catch (error) {
        signal?.throwIfAborted();
        if (['ENOENT','file/unsafe-path','file/quota-exceeded','file/io-failed','capability/unavailable'].includes(error.code) ||
            error instanceof TypeError) return {error:error.code === 'ENOENT' ? '文件不存在' : '无法读取此文件'};
        throw error;
      }
    }));
    // Do not release a project read barrier with sibling I/O still in flight.
    const failed = pages.find(row=>row.status === 'rejected');
    if (failed) throw failed.reason;
    for (const [index,{value:page}] of pages.entries()) {
      const path = paths[i+index];
      if (page.error) { files.push({path,...page}); continue; }
      const {size,sha256,totalChars,extractionStatus} = page;
      let text = page.text.slice(0,Math.min(remaining,limit));
      if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0,-1);
      if (!text && (page.text || page.truncated)) {
        deferred.push({path,nextOffset:0});
        continue;
      }
      remaining -= text.length;
      const truncated = page.truncated || text.length < page.text.length;
      const file = {path,size,sha256,totalChars,offset:0,truncated,nextOffset:truncated ? text.length : null,text,extractionStatus};
      record?.(path,file);
      files.push(file);
    }
  }
  return {files,chars:budget-remaining,truncated:deferred.length>0 || files.some(file=>file.truncated),
    ...(deferred.length && {deferred,hint:'本批可用字符不足。deferred 中的文件尚未读取，可单独按 nextOffset 从 0 开始。'}),
    ...(files.length === paths.length && files.every(file=>file.error) && {status:'failed'})};
}
