import { DEFAULT_READ_CHARS, batchReadOptions, readBatch, validateBatch } from './file-tool-options.mjs';
import { parseKind, textExtension as text } from '../shared/document-formats.js';
import { FILE_ACTIONS } from '../shared/tool-status.js';
import { textPage } from '../shared/text-page.js';
import { decodeText } from '../shared/text-decoding.js';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lstatSync } from 'node:fs';
import { inside, localLabel, mentionedPaths, pathKey, workspacePath } from './local-path.mjs';
import { basename, dirname, extname, isAbsolute, relative, sep, join } from 'node:path';
import { validateRelativeReadPath } from '../core/contracts/file-gateway.mjs';
import { CrewLinkError } from './shared.mjs';
import { prepareOfficeDeliverable, validateOfficeRequest } from './delivery-office.mjs';
import { inspectRoot, MAX_FILE_BYTES, readFilePage, readWorker } from './file-commit-gateway.mjs';
import { unrestrictedHost } from './permission-policy.mjs';
import { isProtectedPath } from './protected-path.mjs';
import { recognizeImage } from './vision-ocr.mjs';

const writableText = path => text.test(extname(path)) || /^(?:\.gitignore|\.gitattributes|\.editorconfig|\.dockerignore|Dockerfile|Makefile|README|LICENSE)$/i.test(basename(path));
const office = /^\.(?:docx|xlsx|pptx|pdf)$/i;
const image = /^\.(?:png|jpe?g|webp)$/i;
const denied = () => { throw new CrewLinkError('auth/tool-denied'); };
const failed = () => new CrewLinkError('capability/unavailable');
const reader = fileURLToPath(new URL('./file-io-worker.mjs', import.meta.url));
const compiler = fileURLToPath(new URL('./capability-transpile.mjs', import.meta.url));

function allowed(path) {
  return !isProtectedPath(path) && (writableText(path) || parseKind(extname(path).toLowerCase()) || image.test(extname(path)));
}

// Legacy numbered references are independent of workspace authorization.
export function submittedDocuments(task, services) {
  return mentionedPaths(task,services).filter(allowed).slice(0,200);
}

function runWorker(script, input, signal, maxBuffer, writing = false) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script], {
      encoding:'buffer', timeout:15000, signal, maxBuffer, killSignal:'SIGKILL',
      env:{ ELECTRON_RUN_AS_NODE:'1' }, windowsHide:true,
    }, (error, output) => {
      if (!error) return resolve(output);
      if (writing) {
        let code;
        try { code = JSON.parse(output.toString()).code; } catch { /* No worker receipt. */ }
        if (!code || code === 'file/io-outcome-unknown') return reject(new CrewLinkError('file/io-outcome-unknown'));
        return reject(new CrewLinkError(code));
      }
      reject(failed());
    });
    child.stdin.on('error', () => reject(failed()));
    child.stdin.end(input);
  });
}

async function read(root, relPath, signal, maxBytes) {
  const { dev, ino } = inspectRoot(root).stat;
  const input = JSON.stringify({ root, rootIdentity:{dev,ino}, operation:'read', relPath }) + '\n';
  const output = await runWorker(reader,input,signal,maxBytes + 4096);
  const end = output.indexOf(10);
  if (end < 0 || end > 4096) throw failed();
  const meta = JSON.parse(output.toString('utf8',0,end));
  if (!meta.ok || meta.size > maxBytes || meta.size !== output.length - end - 1) throw failed();
  return {data:output.subarray(end + 1), sha256:meta.sha256};
}

// A page observes the hash of the complete source, even for a nonzero offset.
export function recordFileVersion(ctx, path, digest) {
  (ctx.fileVersions ??= new Map()).set(pathKey(path),digest);
}

export function observedVersion(ctx, path) {
  return ctx.fileVersions?.get(pathKey(path));
}

export async function readSubmittedDocument(path, { signal, docWorkerHost, ocr = recognizeImage, authorize, fullAccess }, range = {}, ctx) {
  if (!isAbsolute(path) || (!fullAccess && isProtectedPath(path))) denied();
  const {data,sha256} = await read(dirname(path), basename(path), signal, MAX_FILE_BYTES);
  authorize();
  const options = { limit:DEFAULT_READ_CHARS, ...range };
  let page;
  try {
    page = image.test(extname(path)) ? textPage(await ocr(data), options)
      : await readFilePage(path, data, docWorkerHost, options);
  } catch (error) {
    if (!parseKind(extname(path).toLowerCase()) || !['doc/no-text','doc/encrypted-document','doc/invalid-document'].includes(error.code)) throw error;
    page = { ...textPage(''), extractionStatus:'unavailable', text:'暂时无法提取此文件的正文，原件已保留。' };
  }
  if (ctx) recordFileVersion(ctx,path,sha256);
  return { name:basename(path), size:data.length, sha256, ...page };
}

export const PROJECT_TASKS = Object.freeze({
  line_count:'统计行数和字符数', numeric_summary:'汇总纯数字表格', build_typescript:'将单个 TypeScript 文件转成 JavaScript 预览',
});

export function projectTask(ctx, { task, relPath }, services) {
  const { store } = services;
  const project = ctx.projectId && store.getProject(ctx.projectId);
  if (!project || project.status !== 'active' || !project.localDir || !Object.hasOwn(PROJECT_TASKS,task)
    || typeof relPath !== 'string' || relPath.split(/[\\/]/).includes('..') || relPath.length > 256 || !allowed(relPath) || !text.test(extname(relPath))
    || validateRelativeReadPath(relPath) !== relPath || isProtectedPath(project.localDir)) denied();
  const build = task === 'build_typescript';
  const root = project.localDir;
  function check() {
    if (store.getProject(ctx.projectId)?.localDir !== root) denied();
    if (build && (!services.canChange || !/\.ts$/iu.test(relPath))) denied();
  }
  check();
  return {
    resource:PROJECT_TASKS[task] + ' · ' + relPath, check,
    async execute({signal,authorize}) {
      const {data} = await read(root, relPath, signal, 512*1024);
      authorize();
      const body = decodeText(data);
      if (body.includes('\0')) throw failed();
      if (build) {
        // No project scripts, plugins, package installation or code evaluation.
        const result = await runWorker(compiler, Buffer.from(body), signal, 1024*1024);
        return { preview:result.toString('utf8',0,40000), truncated:result.length>40000, saved:false };
      }
      if (task === 'line_count') return { lines:body ? body.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(body)) : 0, characters:[...body].length };
      const parts = body.trim().split(/[,\t]|\r?\n/);
      let sum = 0, min = Infinity, max = -Infinity;
      for (const field of parts) {
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(field.trim())) throw new CrewLinkError('capability/non-numeric');
        const value = Number(field);
        sum += value;
        if (!Number.isFinite(sum)) throw failed();
        min = Math.min(min,value);
        max = Math.max(max,value);
      }
      return { count:parts.length, sum, min, max, mean:sum/parts.length };
    },
  };
}

// Pin the closest existing parent, then create missing components inside the I/O worker.
function pin(path, directory = false) {
  let root = directory ? path : dirname(path);
  while (!directory && !lstatSync(root,{throwIfNoEntry:false})) {
    if (dirname(root) === root) throw new CrewLinkError('ENOENT');
    root = dirname(root);
  }
  const {dev,ino} = inspectRoot(root).stat;
  return {root,rootIdentity:{dev,ino},relPath:relative(root,path).split(sep).join('/')};
}
function original(path, directory = false) {
  const stat = lstatSync(path,{throwIfNoEntry:false});
  if (!stat) return;
  if (!(directory && stat.isDirectory()) && (!stat.isFile() || stat.nlink !== 1)) throw new CrewLinkError('file/unsafe-path');
  const {dev,ino,size,mtimeMs,ctimeMs} = stat;
  return {dev,ino,size,mtimeMs,ctimeMs};
}
function checkPin(request) {
  const current = inspectRoot(request.root).stat;
  if (current.dev !== request.rootIdentity.dev || current.ino !== request.rootIdentity.ino) denied();
}
async function dispatch(request,signal,bytes = Buffer.alloc(0)) {
  const input = Buffer.concat([Buffer.from(JSON.stringify(request)+'\n'),bytes]);
  const listing = request.operation === 'local-list';
  const output = await runWorker(reader,input,signal,listing ? 32*1024*1024 : 32*1024,!listing);
  const {ok,...result} = JSON.parse(output.toString());
  if (!ok) throw failed();
  return result;
}

function protectRevisionSource(ctx,base,path) {
  if (base && ctx.returnReference?.filePath && inside(path,join(base,ctx.returnReference.filePath))) denied();
}

export function localFilePlan(args, services, write, ctx = {ownerTask:''}) {
  const {path:input,mode='create',content,office:document,expectedSha256,...listing} = args;
  const {path,base,scoped} = workspacePath(input,ctx,services,!write);
  if (write) protectRevisionSource(ctx,base,path);
  const label = localLabel(path);
  if (write) {
    if (document) {
      validateOfficeRequest(document);
      if (content !== undefined || document.sourcePath || mode === 'append' || extname(path).toLowerCase() !== '.' + document.format)
        throw new CrewLinkError('delivery/invalid-office-target');
    } else {
      if (office.test(extname(path))) throw new CrewLinkError('delivery/office-required');
      if ((!unrestrictedHost(ctx,services) && !writableText(path)) || typeof content !== 'string' || content.includes('\0')) denied();
    }
  }
  const request = {...pin(path,!write),fullAccess:unrestrictedHost(ctx,services),operation:write?'local-write':'local-list'};
  if (write) {
    request.append = mode === 'append';
    request.original = original(path);
    if (request.original && mode === 'create') throw new CrewLinkError('EEXIST');
    request.expectedSha256 = expectedSha256 ?? (mode !== 'create' ? observedVersion(ctx,path) : undefined);
    if (request.expectedSha256 && !request.original) throw new CrewLinkError('file/external-modification-detected');
    if (!request.original && mode === 'update') throw new CrewLinkError('ENOENT');
  } else Object.assign(request,listing);
  const overwrite = request.original && !request.append;
  const action = overwrite ? '覆盖原文' : request.original ? '追加内容' : '新建';
  return {
    key:pathKey(path), risk:request.original?'medium':'low', write, scoped,
    directories:scoped ? [] : [write ? dirname(path) : path],
    replaceOriginal:Boolean(overwrite),
    resource: write && request.original ? action+' · '+label : label,
    check() {
      if (ctx.projectId && services.store.getProject(ctx.projectId)?.localDir !== base) denied();
      checkPin(request);
    },
    async execute({signal,authorize,docWorkerHost}) {
      if (!write) {
        const page = await dispatch(request,signal);
        return {directory:label,...page};
      }
      const bytes = document ? (await prepareOfficeDeliverable({docWorkerHost, printPdf:services.printPdf,
        options:{signal,authorize},relPath:basename(path),office:document})).data : Buffer.from(content);
      authorize();
      const result = await dispatch(request,signal,bytes);
      recordFileVersion(ctx,path,result.sha256);
      return {target:label,action,size:result.size,sha256:result.sha256};
    },
  };
}

export function localReadPlan({path:input,...range},ctx,services) {
  if (!services.external && ctx.attachmentInputs?.has(input)) {
    return {
      key:input,resource:'聊天附件',risk:'low',scoped:true,
      check: () => ctx.attachmentInputs.check(input),
      execute: options => readSubmittedDocument(input,options,range,ctx),
    };
  }
  const {path,base,scoped} = workspacePath(input,ctx,services,true);
  const parent = pin(path);
  if (!original(path)) throw new CrewLinkError('ENOENT');
  return {
    key:pathKey(path),resource:localLabel(path),risk:'low',scoped,
    directories:scoped ? [] : [dirname(path)],
    check() {
      if (ctx.projectId && services.store.getProject(ctx.projectId)?.localDir !== base) denied();
      checkPin(parent);
    },
    execute: options => readSubmittedDocument(path,options,range,ctx),
  };
}

export function localBatchPlan({paths,...budget},ctx,services) {
  validateBatch(paths,budget);
  const targets = new Map(paths.map(input=>{
    if (!services.external && ctx.attachmentInputs?.has(input)) return [input,{path:input,attachment:true}];
    const target = workspacePath(input,ctx,services,true);
    return [input,{...target,parent:pin(target.path)}];
  }));
  const labels = [...targets.values()].map(row=>row.attachment ? '聊天附件' : localLabel(row.path));
  return {
    key:JSON.stringify([...targets.values()].map(row=>pathKey(row.path)).sort()),
    directories:[...new Set([...targets.values()].filter(row=>!row.attachment && !row.scoped).map(row=>dirname(row.path)))],
    resource:'批量读取 · '+labels.join('、'),risk:'low',scoped:[...targets.values()].every(row=>row.attachment || row.scoped),
    check(_started,input) {
      // Revalidate the whole set around approval and after the batch. While
      // parsing one file, only that file needs its pinned parent rechecked.
      for (const row of input === undefined ? targets.values() : [targets.get(input)]) {
        if (row.attachment) ctx.attachmentInputs.check(row.path);
        else {
          if (ctx.projectId && services.store.getProject(ctx.projectId)?.localDir !== row.base) denied();
          checkPin(row.parent);
        }
      }
    },
    execute: options=>readBatch(paths,{...budget,...batchReadOptions(ctx),signal:options.signal},
      (input,limit)=>readSubmittedDocument(targets.get(input).path,{...options,authorize:()=>options.authorize(input)},{limit}),
      (input,page)=>recordFileVersion(ctx,targets.get(input).path,page.sha256)),
  };
}

export function localSearchPlan({path:input,...search},ctx,services) {
  const {path,base,scoped} = workspacePath(input,ctx,services,true);
  const fullAccess = unrestrictedHost(ctx,services);
  if (!fullAccess && path.split(sep).some(part=>/^(node_modules|\.git)$/i.test(part))) denied();
  const request = {...pin(path,true),fullAccess};
  return {
    key:pathKey(path),resource:'全文检索 · '+localLabel(path),risk:'low',scoped,
    directories:scoped ? [] : [path],
    check() {
      if (ctx.projectId && services.store.getProject(ctx.projectId)?.localDir !== base) denied();
      checkPin(request);
    },
    async execute(options) {
      const {matches,scanned,skipped,truncated,nextOffset} = await readWorker(request,'search',{search},options);
      return {directory:input,matches,scanned,skipped,truncated,nextOffset};
    },
  };
}

export function localEditPlan({path:input,expectedSha256,...edit},ctx,services) {
  const {path,base,scoped} = workspacePath(input,ctx,services);
  protectRevisionSource(ctx,base,path);
  if (parseKind(extname(path).toLowerCase())) throw new CrewLinkError('delivery/office-required');
  if (!unrestrictedHost(ctx,services) && !writableText(path)) denied();
  const request = {...pin(path),operation:'edit',expectedSha256:expectedSha256 ?? observedVersion(ctx,path),original:original(path)};
  if (!request.original) throw new CrewLinkError('ENOENT');
  const label = localLabel(path);
  return {
    key:pathKey(path),resource:'局部修改 · '+label,risk:'medium',scoped,write:true,
    directories:scoped ? [] : [dirname(path)],
    check() {
      if (ctx.projectId && services.store.getProject(ctx.projectId)?.localDir !== base) denied();
      checkPin(request);
    },
    async execute({signal}) {
      const result = await dispatch(request,signal,Buffer.from(JSON.stringify(edit)));
      recordFileVersion(ctx,path,result.sha256);
      return {target:label,action:'局部修改',...result};
    },
  };
}

export function manageFilePlan(name,args,ctx,services) {
  const {path,base,scoped,root} = workspacePath(args.path,ctx,services);
  const mkdir = name === 'create_local_directory', remove = name === 'delete_local_file';
  if (remove || name === 'move_local_file') protectRevisionSource(ctx,base,path);
  const trash = remove && services.trashItem;
  const operation = mkdir ? 'local-mkdir' : remove ? (trash?'local-trash':'local-delete')
    : name === 'move_local_file' ? 'local-move' : 'local-copy';
  if (base && pathKey(base)===pathKey(path)) denied();
  const request = {...pin(path),operation,fullAccess:unrestrictedHost(ctx,services),canTrash:Boolean(services.trashItem)};
  let target, destinationScoped = true;
  if (mkdir) {
    if (lstatSync(path,{throwIfNoEntry:false})) throw new CrewLinkError('EEXIST');
  } else {
    request.original = original(path,true);
    if (!request.original) throw new CrewLinkError('ENOENT');
    if (root && scoped && lstatSync(path).isDirectory()) denied();
    if (!remove) {
      const dest = workspacePath(args.destination,ctx,services);
      target = dest.path;
      protectRevisionSource(ctx,base,target);
      destinationScoped = dest.scoped;
      if (inside(path,target)) denied();
      request.destination = pin(target);
      if (lstatSync(target,{throwIfNoEntry:false})) throw new CrewLinkError('EEXIST');
    }
  }
  const action = trash ? '移到系统回收站' : remove ? '永久删除文件或空文件夹' : FILE_ACTIONS[name];
  const label = localLabel(path) + (target ? ' → '+localLabel(target) : '');
  return {
    key:JSON.stringify([operation,pathKey(path),target && pathKey(target)]), resource:action+' · '+label,
    directories:[...new Set([!scoped && dirname(path), !destinationScoped && dirname(target)].filter(Boolean))],
    risk:remove?'high':mkdir?'low':'medium',
    write:true,scoped:scoped && destinationScoped,confirm:remove,
    check() {
      if (ctx.projectId && services.store.getProject(ctx.projectId)?.localDir !== base) denied();
      checkPin(request);
      if (target) checkPin(request.destination);
    },
    async execute({signal,authorize}) {
      const {trashSource} = await dispatch(request,signal);
      if (trash || trashSource) {
        authorize();
        const current = original(path,true);
        if (!current || current.dev !== request.original.dev || current.ino !== request.original.ino
          || current.ctimeMs !== request.original.ctimeMs) throw new CrewLinkError('file/external-modification-detected');
        try { await services.trashItem(path); }
        catch { throw new CrewLinkError(trashSource?'file/copy-retained':'file/trash-failed'); }
      }
      return {action,target:label};
    },
  };
}
