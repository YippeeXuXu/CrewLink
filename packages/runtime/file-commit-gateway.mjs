import { readBatch, validateBatch } from './file-tool-options.mjs';
import { parseKind, archiveExtension, archiveError } from '../shared/document-formats.js';
import { MAX_PAGE_CHARS, textPage } from '../shared/text-page.js';
import { decodeText } from '../shared/text-decoding.js';
import { lstatSync, realpathSync, opendirSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isAbsolute, relative, resolve, extname, parse, join, sep, basename } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validateRelativeDeliverablePath, validateRelativeReadPath } from '../core/contracts/file-gateway.mjs';
import { assertExplicitCaller, requireOwner, principalOf, openDatabase, id, CrewLinkError } from './shared.mjs';
import { actingEmployeeId } from './permission-policy.mjs';
import { checkProjectPath, checkWindowsPath } from './protected-path.mjs';

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const sha256 = data => createHash('sha256').update(data).digest('hex');
const workerPath = fileURLToPath(new URL('./file-io-worker.mjs', import.meta.url));
const readKind = path => parseKind(extname(path).toLowerCase());
const officeFormat = path => /\.(docx|xlsx|pptx|pdf)$/i.exec(path)?.[1].toLowerCase();
export async function readFilePage(path, data, worker, { offset = 0, limit = MAX_PAGE_CHARS, archiveEntry } = {}) {
  const kind = readKind(path);
  const options = { offset, limit };
  if (archiveExtension.test(extname(path))) {
    try {
      if (!worker) throw new CrewLinkError('doc/worker-unavailable');
      const request = archiveEntry === undefined ? {kind} : {
        kind:'read-archive-entry', extension:extname(path), filename:validateRelativeDeliverablePath(archiveEntry),
      };
      return { ...await worker.parse({ ...request, data, options }), archiveEntry };
    } catch (error) {
      const reason = archiveError(error.code === 'file/unsafe-path' ? 'doc/archive-unsafe' : error.code);
      return { ...textPage(reason,options), extractionStatus:'unavailable', extractionError:reason };
    }
  }
  if (!kind && (!worker || data.byteLength <= 2 * 1024 * 1024)) return textPage(decodeText(data), options);
  if (!worker) throw new CrewLinkError('doc/worker-unavailable');
  const result = await worker.parse({ kind: kind ?? 'parse-text', data, options });
  if (result.nextOffset !== undefined) return result;
  // Older parser adapters may only return a prefix. Never report that prefix as complete.
  const page = textPage(result.text ?? JSON.stringify(result), options);
  if (result.truncated) {
    page.truncated = true;
    page.totalChars = result.totalChars ?? null;
    page.nextOffset ??= page.offset + page.text.length;
  }
  return page;
}

const officeRequired = () => new CrewLinkError('delivery/office-required',
  '不能用纯文本写入 Word、Excel、PowerPoint 或 PDF。请用 create_deliverable 的 office 字段生成对应格式。');
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
export function inspectRoot(path) {
  const absolute = resolve(path); let current = parse(absolute).root; const ancestors = [];
  for (const part of absolute.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part); const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new CrewLinkError('file/unsafe-path');
    if (process.platform === 'win32') checkWindowsPath(parse(absolute).root, current, realpathSync.native(current));
    ancestors.push({ path: current, dev: stat.dev, ino: stat.ino });
  }
  return { stat: lstatSync(absolute), ancestors };
}
export function runFileIO(root, operation, fields = {}, { bytes = Buffer.alloc(0), signal, onDispatched } = {}) {
  const input = Buffer.concat([Buffer.from(`${JSON.stringify({ ...root, operation, ...fields })}\n`), bytes]);
  signal?.throwIfAborted();
  onDispatched?.(operation === 'list' || operation === 'read' ? 'idempotent' : 'non_idempotent');
  signal?.throwIfAborted();
  const child = spawnSync(process.execPath, [workerPath], { input, maxBuffer: MAX_FILE_BYTES + 2 * 1024 * 1024,
    timeout: 30000, env: { ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true });
  if (child.error || child.signal) throw new CrewLinkError('file/io-outcome-unknown');
  return workerResult(child.stdout, child.status);
}
function workerResult(stdout, status) {
  const separator = stdout.indexOf(10);
  if (separator < 0) throw new CrewLinkError('file/io-outcome-unknown');
  let result;
  try { result = JSON.parse(stdout.subarray(0, separator).toString('utf8')); } catch { throw new CrewLinkError('file/io-outcome-unknown'); }
  if (!result.ok) throw new CrewLinkError(result.code);
  if (status !== 0) throw new CrewLinkError('file/io-outcome-unknown');
  return { ...result, data: stdout.subarray(separator + 1) };
}
// Read-only dispatch keeps the event loop responsive and preserves the same pinned
// cwd worker and bounded binary protocol as synchronous commits.
export function readWorker(root, operation, fields, { signal, onDispatched }) {
  signal?.throwIfAborted();
  onDispatched?.('idempotent');
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [workerPath], {
      encoding:'buffer', timeout:30000, maxBuffer:MAX_FILE_BYTES + 2 * 1024 * 1024,
      env:{ ELECTRON_RUN_AS_NODE:'1' }, windowsHide:true, killSignal:'SIGKILL', signal,
    }, (error, stdout) => {
      try {
        signal?.throwIfAborted();
        if (error && error.code !== 1) throw new CrewLinkError('file/io-failed');
        resolve(workerResult(stdout, error ? 1 : 0));
      } catch (cause) { reject(cause); }
    });
    child.stdin.on('error', () => reject(new CrewLinkError('file/io-failed')));
    child.stdin.end(JSON.stringify({ ...root, operation, ...fields }) + '\n');
  });
}
// Desktop selections and chat attachments share the same bounded, no-link read.
export function selectedFileRequest(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/).includes('..')
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) throw new CrewLinkError('file/unsafe-path');
  if (process.platform === 'darwin' && /^\/(tmp|var)\//.test(path)) path = '/private' + path;
  checkProjectPath(path);
  const root = parse(path).root, { dev, ino } = lstatSync(root);
  return { root, rootIdentity:{ dev, ino }, relPath:path.slice(root.length) };
}
export function readSelectedFile(path) {
  const {relPath,...root} = selectedFileRequest(path);
  return runFileIO(root, 'read', { relPath });
}
export function fileFailure(path, error) {
  const code = /^(?:file|attachment)\/[a-z-]+$/.test(error?.code) ? error.code : 'file/io-failed';
  return { name: typeof path === 'string' ? basename(path) : '', code };
}

export class FileCommitGateway {
  #snapshot;
  onDelivery(snapshot) {
    this.#snapshot = snapshot;
    return () => { if (this.#snapshot === snapshot) this.#snapshot = undefined; };
  }
  #capture(projectId, relPath, bytes, edit) {
    try { this.#snapshot?.(projectId, relPath, bytes, edit); }
    catch { throw new CrewLinkError('file/upload-outcome-unknown'); }
  }
  #db; #store; #approval; #worker; #audit; #roots = new Map(); serializer;
  constructor({ dataDir, filename = dataDir ? join(dataDir, 'uploads.sqlite') : ':memory:', workspaceStore, approvalGateway, docWorkerHost, audit, serializer = workspaceStore?.serializer } = {}) {
    if (!workspaceStore || !serializer || (approvalGateway && approvalGateway.serializer !== serializer)) throw new TypeError('Shared project serializer required');
    this.#store = workspaceStore; this.#approval = approvalGateway; this.#worker = docWorkerHost; this.serializer = serializer;
    this.#audit = audit;
    this.#db = openDatabase(filename);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS uploads (upload_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS uploads_committed_location ON uploads(json_extract(data,'$.projectId'), json_extract(data,'$.relPath'))
        WHERE json_extract(data,'$.status')='committed';`);
  }
  #root(projectId) {
    const project = this.#store.getProject(projectId);
    if (!project || project.status !== 'active') throw new CrewLinkError('file/project-unavailable');
    if(this.#store.canBindPath?.(project.localDir)===false) throw new CrewLinkError('file/protected-path');
    checkProjectPath(project.localDir);
    const binding = this.#store.directoryBinding?.(projectId);
    const pinned = this.#roots.get(projectId);
    const root = project.localDir;
    const { stat, ancestors } = inspectRoot(root);
    if (ancestors.length && !same(stat, ancestors.at(-1))) throw new CrewLinkError('file/project-directory-changed');
    if (pinned?.root === root && pinned.binding === binding) {
      const changed = ancestors.findIndex((entry, i) => !same(entry, pinned.ancestors[i]));
      if (changed >= 0) {
        // Only renew automatically at an existing mount boundary, never its empty mountpoint.
        const parentDev = ancestors[changed - 1]?.dev ?? lstatSync(parse(root).root).dev;
        if (pinned.ancestors[changed].dev === parentDev || ancestors[changed].dev === parentDev)
          throw new CrewLinkError('file/project-directory-changed');
      }
    }
    this.#roots.set(projectId, { root, binding, ancestors });
    return { root, rootIdentity: { dev: stat.dev, ino: stat.ino } };
  }

  #checkAccess(projectId, actor, operation, resource, options, newDocument = false) {
    assertExplicitCaller(actor); options?.signal?.throwIfAborted();
    const employeeId = actingEmployeeId(actor, options?.employeeId);
    const project = this.#store.getProject(projectId);
    if (!project || project.status !== 'active') throw new CrewLinkError('file/project-unavailable');
    checkProjectPath(join(project.localDir, resource));
    const cap = this.#store.capabilities(projectId, actor);
    if (!cap.roomIds.includes(projectId) || cap.fileGrant === 'chat_only' || (operation === 'file_delivery' && cap.fileGrant !== 'read_and_deliver')
      || (operation === 'file_delivery' && !newDocument && !cap.canModifyOriginal)
      || (options?.externalDownload && !cap.allowExternalDownload)) throw new CrewLinkError('auth/file-access-denied');
    options?.authorize?.();
    if (!employeeId) return null;
    if (!cap.canInvokeEmployees) throw new CrewLinkError('auth/employee-invocation-denied');
    const acting = this.#store.capabilities(projectId, 'local:' + employeeId);
    if (acting.fileGrant === 'chat_only' || (operation === 'file_delivery' && acting.fileGrant !== 'read_and_deliver')) throw new CrewLinkError('auth/file-access-denied');
    return project;
  }
  async #validateOffice(format, bytes) {
    if (!bytes) throw officeRequired();
    if (!this.#worker) throw new CrewLinkError('doc/worker-unavailable');
    const parsed = await this.#worker.parse({ kind: 'parse-' + format, data: bytes });
    const units = { docx: 'blocks', xlsx: 'sheets', pptx: 'slides' };
    if (format === 'pdf' ? !(parsed?.pageCount > 0) : !parsed?.[units[format]]?.length)
      throw new CrewLinkError('doc/invalid-document');
  }
  async #fileOperation(projectId, actor, operation, resource, options, action, { newDocument = false, binary, archiveOriginal = false } = {}) {
    const { runId, callId, signal } = options;
    const employeeId = actingEmployeeId(actor, options.employeeId);
    const boundRoot = this.#store.getProject(projectId)?.localDir;
    const binding = this.#store.directoryBinding?.(projectId);
    const authorize = () => {
      if (this.#store.getProject(projectId)?.localDir !== boundRoot || this.#store.directoryBinding?.(projectId) !== binding) throw new CrewLinkError('file/project-directory-changed');
      return this.#checkAccess(projectId, actor, operation, resource, options, newDocument || archiveOriginal);
    };
    const started = Date.now();
    const record = (status, kind = 'file', target = resource, extra = {}) => {
      if (!employeeId && actor.kind === 'local-owner') return;
      return this.#audit?.record({ roomId: projectId, projectId, runId, employeeId, kind, action: operation, status,
        risk: operation === 'sensitive_read' ? 'low' : 'medium', target, callId, durationMs: Date.now() - started, ...extra });
    };
    try {
      const format = operation === 'file_delivery' && officeFormat(resource);
      if (format && !archiveOriginal) {
        // Parse a private copy before any project I/O. Recheck authority inside the queue after parsing.
        authorize();
        await this.#validateOffice(format, binary);
        signal?.throwIfAborted();
      }
      const result = await this.serializer.run(projectId, () => {
        const current = authorize();
        if (options.requireApproval || employeeId) {
          if (!this.#approval) throw new CrewLinkError('approval/unavailable');
          const display = operation === 'file_delivery' ? options.ownerApproval : undefined;
          this.#approval.consume({ projectId, operation, resource, employeeId, runId, callId, onceOnly:Boolean(display) }, actor, { signal, display, authorize: () => {
            if (authorize()?.localDir !== current?.localDir) throw new CrewLinkError('file/project-directory-changed');
          } });
        }
        return action(current);
      }, { readOnly: operation === 'sensitive_read' });
      try { record('succeeded'); } catch { /* I/O already finished. Never retry a write for a logging error. */ }
      return result;
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : '';
      const status = code === 'approval/required' ? 'pending' : code === 'file/protected-path' || code.startsWith('auth/') ? 'denied'
        : signal?.aborted ? 'cancelled' : code.endsWith('outcome-unknown') ? 'outcome_unknown' : 'failed';
      try { record(status, 'file', code === 'file/protected-path' ? '' : resource); } catch { /* Preserve the original result. */ }
      throw error;
    }
  }
  projectPath(projectId, value, { directory = false, read = false } = {}) {
    if (typeof value !== 'string' || value.split(/[\\/]/).includes('..') || /^[/\\]{2}/.test(value))
      throw new CrewLinkError('file/unsafe-path');
    if (isAbsolute(value)) {
      const root = this.#store.getProject(projectId)?.localDir;
      if (!root) throw new CrewLinkError('file/project-unavailable');
      // macOS stores /var and /tmp selections under their canonical /private paths.
      if (process.platform === 'darwin' && /^\/(var|tmp)\//.test(value) && root.startsWith('/private/')) value = '/private' + value;
      value = relative(root, value);
    }
    if (directory) {
      value = value.replace(/[\\/]+$/, '');
      if (!value || value === '.') return '.';
    }
    return read || directory ? validateRelativeReadPath(value) : validateRelativeDeliverablePath(value);
  }
  projectDirectory({ projectId, actor }) {
    requireOwner(actor);
    if (this.#store.getProject(projectId)?.joinedLinkId) throw new CrewLinkError('auth/project-owner-required');
    this.#checkAccess(projectId, actor, 'sensitive_read', '.');
    const { root } = this.#root(projectId);
    opendirSync(root).closeSync();
    return root;
  }
  // Only committed deliveries and explicit imports belong in the workbench.
  projectFileHistory({ projectId, actor, includeDigest = false }) {
    requireOwner(actor);
    this.#checkAccess(projectId, actor, 'sensitive_read', '.');
    const directory = sha256(this.#store.getProject(projectId).localDir);
    const files = new Map();
    const receipts = this.#db.prepare(`SELECT data FROM uploads WHERE json_extract(data,'$.projectId')=?
      AND json_extract(data,'$.status')='committed' ORDER BY rowid DESC`);
    for (const row of receipts.iterate(projectId)) {
      const { relPath: path, size, imported, recordedAt, directoryHash, sha256: digest } = JSON.parse(row.data);
      if (directoryHash !== directory || files.has(path)) continue;
      if (path.split('/').some(part => /^(?:~|\._|\.DS_Store$|Thumbs\.db$)|(?:~|\.(?:tmp|temp|swp|part|crdownload))$/i.test(part))) continue;
      files.set(path, { type: 'file', path, size, imported: Boolean(imported), recordedAt, ...(includeDigest && { sha256:digest }) });
    }
    return [...files.values()];
  }
  listProjectFiles({ projectId, actor, relPath, subdir, withMetadata = false, compact = false,
    recursive = !compact, limit = 50, offset = 0, ...options }) {
    assertExplicitCaller(actor);
    if (subdir !== undefined && relPath !== undefined && subdir !== relPath) throw new CrewLinkError('file/unsafe-path');
    const rel = this.projectPath(projectId, subdir ?? relPath ?? '.', { directory: true });
    if (typeof recursive !== 'boolean' || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(limit) || limit < 1) throw new CrewLinkError('file/invalid-page');
    return this.#fileOperation(projectId, actor, 'sensitive_read', rel, options, async () => {
      const { files, truncated, skipped, total, nextOffset, scanned } = await readWorker(this.#root(projectId),
        'list', { relPath: rel === '.' ? '' : rel, compact, recursive, limit, offset }, options);
      this.#checkAccess(projectId, actor, 'sensitive_read', rel, options);
      if (compact) return { files, total, offset, nextOffset, truncated, skipped, ...(total === null && {
        scanned, scanIncomplete:true,
        hint:nextOffset === null ? '本轮遍历达到资源边界，尚未列全。请按 subdir 分目录继续读取。' : '扫描尚未完成，请翻页并按 subdir 补查未列出的目录。',
      }) };
      return withMetadata ? { files, truncated, skipped } : files;
    });
  }
  // Pin a filename for the owner's chat view. The file's contents stay inside the no-link worker.
  projectReferenceDigest({ projectId, relPath, actor, authorize }) {
    requireOwner(actor);
    const rel = this.projectPath(projectId, relPath, {read:true});
    return this.#readOperation(projectId,actor,rel,{authorize},async root =>
      (await readWorker(root,'read',{ relPath:rel, metadataOnly:true },{})).sha256);
  }
  // Called with a pinned, successful group delivery receipt, never a peer path.
  readSharedDelivery({ projectId, relPath, actor, authorize }) {
    requireOwner(actor);
    const rel = this.projectPath(projectId, relPath, { read:true });
    return this.#readOperation(projectId,actor,rel,{authorize},root => readWorker(root,'read',{relPath:rel},{}));
  }
  // Internal byte access for the document worker. Never register this method as IPC.
  readProjectBytes({ projectId, relPath, actor, ...options }) {
    assertExplicitCaller(actor); const rel = this.projectPath(projectId, relPath, { read: true });
    if (actor.kind !== 'local-owner') options.externalDownload = true;
    return this.#fileOperation(projectId, actor, 'sensitive_read', rel, options, () => {
      const { data, sha256, size } = runFileIO(this.#root(projectId), 'read', { relPath: rel }, options);
      return { data, sha256, size };
    });
  }
  async #projectPage(root, rel, options) {
    const file = await readWorker(root, 'read', { relPath: rel }, options);
    let page;
    try { page = await readFilePage(rel, file.data, this.#worker, options); }
    catch (error) {
      if (!readKind(rel)) throw error;
      page = { ...textPage(''), extractionStatus:'unavailable', text:'已保存原件，暂不可预览' };
    }
    return {relPath:rel,...page,sha256:file.sha256,size:file.size,mtimeMs:file.mtimeMs};
  }
  #readOperation(projectId, actor, resource, options, read) {
    return this.#fileOperation(projectId, actor, 'sensitive_read', resource, options, async () => {
      const result = await read(this.#root(projectId));
      this.#checkAccess(projectId, actor, 'sensitive_read', resource, options);
      return result;
    });
  }
  async readProjectFile({ projectId, relPath, actor, ...options }) {
    assertExplicitCaller(actor); const rel = this.projectPath(projectId, relPath, { read:true });
    return this.#readOperation(projectId,actor,rel,options,async root => ({
      ...await this.#projectPage(root,rel,options),visibilityScope:'file_read_required',fileIds:[projectId],
    }));
  }
  async readProjectFiles({ projectId, relPaths, actor, ...options }) {
    assertExplicitCaller(actor);
    validateBatch(relPaths,options);
    const paths = relPaths.map(path=>checkProjectPath(this.projectPath(projectId,path,{read:true})));
    const resource = '批量读取 ' + paths.length + ' 个文件 · ' + paths.join('、');
    return this.#readOperation(projectId,actor,resource,options,root=>
      readBatch(paths,options,(rel,limit)=>this.#projectPage(root,rel,{...options,offset:0,limit})));
  }
  async searchProjectFiles({projectId,actor,subdir,relPath,query,regex,caseSensitive,extensions,limit,offset,...options}) {
    assertExplicitCaller(actor);
    if (subdir !== undefined && relPath !== undefined && subdir !== relPath) throw new CrewLinkError('file/unsafe-path');
    const rel = this.projectPath(projectId,subdir ?? relPath ?? '.',{directory:true});
    return this.#readOperation(projectId,actor,rel,options,async root=>{
      const {matches,scanned,skipped,truncated,nextOffset} = await readWorker(root,'search',
        {relPath:rel === '.' ? '' : rel,search:{query,regex,caseSensitive,extensions,limit,offset}},options);
      return {matches,scanned,skipped,truncated,nextOffset};
    });
  }
  async editProjectFile({projectId,actor,relPath,expectedSha256,edits,oldText,newText,startLine,endLine,...options}) {
    assertExplicitCaller(actor);
    const rel = this.projectPath(projectId,relPath);
    if (readKind(rel)) throw officeRequired();
    if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256)) throw new CrewLinkError('file/invalid-edit');
    const bytes = Buffer.from(JSON.stringify({edits,oldText,newText,startLine,endLine}));
    return this.#fileOperation(projectId,actor,'file_delivery',rel,options,()=>{
      const {size,sha256,changes,diff,data,editedFrom} = runFileIO(this.#root(projectId),'edit',{relPath:rel,expectedSha256,capture:Boolean(this.#snapshot)},{...options,bytes});
      if (this.#snapshot && data.length !== size) throw new CrewLinkError('file/io-outcome-unknown');
      this.#capture(projectId,rel,data,{sha256,editedFrom});
      return {relPath:rel,size,sha256,changes,diff};
    });
  }
  // Startup reconciliation uses the exact operation, directory and bytes. A
  // matching filename or a pending upload alone is never proof of completion.
  verifiedDeliveries({projectId,actor,runId,employeeId,calls}) {
    requireOwner(actor);
    const project=this.#store.getProject(projectId);
    const owner=principalOf(actor);
    if (project?.status!=='active' || project.joinedLinkId || project.ownerPrincipalId!==owner) return [];
    const receipts=this.#db.prepare(`SELECT data FROM uploads WHERE json_extract(data,'$.projectId')=?
      AND json_extract(data,'$.status')='committed' AND json_extract(data,'$.operation.runId')=?
      AND json_extract(data,'$.directoryHash')=?`).all(projectId,runId,sha256(project.localDir));
    const files=[];
    for (const row of receipts) {
      const {operation,principalId,relPath,sha256:digest}=JSON.parse(row.data);
      if (principalId!==owner || operation.employeeId!==employeeId || !operation.audience.includes(owner)
        || !calls.some(call=>call.callId===operation.callId && call.idempotency==='non_idempotent'
          && (call.outcome==='succeeded' || call.status==='dispatched'))) continue;
      try {
        this.#checkAccess(projectId,actor,'sensitive_read',validateRelativeReadPath(relPath),{employeeId});
        const read=runFileIO(this.#root(projectId),'read',{relPath});
        if (read.sha256===digest) files.push({relPath,size:read.size,sha256:digest,callId:operation.callId,audience:operation.audience});
      } catch { /* An unavailable or revoked file remains unverified. */ }
    }
    return files;
  }
  getDeliverableOrigin({ projectId, relPath, actor }) {
    requireOwner(actor);
    const rel = validateRelativeReadPath(relPath);
    this.#checkAccess(projectId, actor, 'sensitive_read', rel);
    const row = this.#db.prepare(`SELECT data FROM uploads WHERE json_extract(data,'$.projectId')=? AND json_extract(data,'$.relPath')=?
      AND json_extract(data,'$.status')='committed' AND json_extract(data,'$.directoryHash')=?
      ORDER BY rowid DESC LIMIT 1`).get(projectId, rel, sha256(this.#store.getProject(projectId).localDir));
    const receipt = row && JSON.parse(row.data);
    if (!receipt?.source) return null;
    this.#checkAccess(projectId, actor, 'sensitive_read', receipt.source.relPath);
    return { source: receipt.source, sha256: receipt.sha256 };
  }
  createDeliverable({ projectId, relPath, data, uploadId, sha256: expectedHash, source, actor, ...options }) {
    assertExplicitCaller(actor); id(uploadId);
    const target = this.projectPath(projectId, relPath);
    const rel = isAbsolute(relPath) ? target.replace(/^deliverables\//, '') : target;
    if (!(typeof data === 'string' || data instanceof Uint8Array)) throw new TypeError('File bytes required');
    const bytes = Buffer.from(data);
    if (bytes.length > MAX_FILE_BYTES) throw new CrewLinkError('file/quota-exceeded');
    const digest = sha256(bytes);
    if (!/^[a-f0-9]{64}$/.test(expectedHash ?? '') || expectedHash !== digest) throw new CrewLinkError('file/hash-mismatch');
    let origin;
    if (source) {
      const sourcePath = this.projectPath(projectId, source.relPath, { read: true });
      if (sourcePath === rel || !/^[a-f0-9]{64}$/.test(source.sha256 ?? '')) throw new CrewLinkError('file/invalid-replacement');
      origin = { relPath: sourcePath, sha256: source.sha256 };
    }
    return this.#fileOperation(projectId, actor, 'file_delivery', rel, options, () => {
      const root = this.#root(projectId);
      const previous = this.#db.prepare('SELECT data FROM uploads WHERE upload_id=?').get(uploadId);
      if (previous) {
        const upload = JSON.parse(previous.data);
        if (upload.projectId !== projectId || upload.principalId !== principalOf(actor) || upload.sha256 !== digest || upload.requestedPath !== rel
          || upload.source?.relPath !== origin?.relPath || upload.source?.sha256 !== origin?.sha256) throw new CrewLinkError('file/upload-id-conflict');
        if (upload.status !== 'committed') throw new CrewLinkError('file/upload-outcome-unknown');
        if (upload.directoryHash !== sha256(root.root)) throw new CrewLinkError('file/upload-id-conflict');
        if (runFileIO(root, 'read', { relPath: upload.relPath }, options).sha256 !== digest) throw new CrewLinkError('file/external-modification-detected');
        const { directoryHash, recordedAt, operation, ...receipt } = upload;
        return { ...receipt, deduplicated: true };
      }
      if (origin) {
        this.#checkAccess(projectId, actor, 'sensitive_read', origin.relPath, options);
        if (runFileIO(root, 'read', { relPath: origin.relPath }, { signal: options.signal }).sha256 !== origin.sha256) throw new CrewLinkError('file/external-modification-detected');
      }
      const upload = { uploadId, projectId, principalId: principalOf(actor), requestedPath: rel, sha256: digest, size: bytes.length, status: 'pending', ...(origin ? { source: origin } : {}) };
      const onDispatched = idempotency => {
        this.#db.prepare('INSERT INTO uploads(upload_id,data) VALUES(?,?)').run(uploadId, JSON.stringify(upload));
        try {
          options.onDispatched?.(idempotency);
          options.signal?.throwIfAborted();
        } catch (error) {
          this.#db.prepare('DELETE FROM uploads WHERE upload_id=?').run(uploadId);
          throw error;
        }
      };
      const file = runFileIO(root, 'create', { relPath: rel, sha256: digest }, { ...options, bytes, onDispatched });
      const result = { ...upload, status: 'committed', relPath: file.relPath };
      const receipt = { ...result, recordedAt: Date.now(), directoryHash: sha256(root.root) };
      if (options.runId && options.callId && options.employeeId && options.audience)
        receipt.operation={runId:options.runId,callId:options.callId,employeeId:options.employeeId,audience:options.audience};
      try { this.#db.prepare('UPDATE uploads SET data=? WHERE upload_id=?').run(JSON.stringify(receipt), uploadId); }
      catch { throw new CrewLinkError('file/upload-outcome-unknown'); }
      this.#capture(projectId, result.relPath, bytes);
      return result;
    }, { newDocument: true, binary: typeof data === 'string' ? undefined : bytes });
  }
  writeProjectFile({ projectId, relPath, text, expectedSha256, actor, ...options }) {
    assertExplicitCaller(actor); const rel = this.projectPath(projectId, relPath);
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_FILE_BYTES || (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256))) throw new TypeError('Invalid project write');
    return this.#fileOperation(projectId, actor, 'file_delivery', rel, options, () => {
      const { data: ignored, ...result } = runFileIO(this.#root(projectId), 'write', { relPath: rel, expectedSha256 }, { ...options, bytes: Buffer.from(text) });
      this.#capture(projectId, rel, Buffer.from(text));
      return result;
    }, { newDocument: expectedSha256 === undefined });
  }
  // Archive the selected bytes without parsing on the import path.
  importProjectFile({ projectId, relPath, data, actor }) {
    requireOwner(actor); const rel = validateRelativeDeliverablePath(relPath), bytes = Buffer.from(data);
    if (bytes.length > MAX_FILE_BYTES) throw new CrewLinkError('file/quota-exceeded');
    return this.#fileOperation(projectId, actor, 'file_delivery', rel, {}, () => {
      const root = this.#root(projectId);
      const file = runFileIO(root, 'import', { relPath: rel, sha256: sha256(bytes) }, { bytes });
      this.#db.prepare('INSERT INTO uploads(upload_id,data) VALUES(?,?)').run('import/' + randomUUID(), JSON.stringify({
        projectId, relPath: file.relPath, size: file.size, sha256: sha256(bytes), status: 'committed', imported: true,
        recordedAt: Date.now(), directoryHash: sha256(root.root),
      }));
      this.#capture(projectId, file.relPath, bytes);
      return file;
    }, { archiveOriginal: true });
  }
  replaceOriginalWithConfirm({ projectId, relPath, deliverablePath, expectedSha256, expectedMtimeMs, expectedSize, actor }) {
    requireOwner(actor);
    const rel = checkProjectPath(validateRelativeDeliverablePath(relPath)), delivery = checkProjectPath(validateRelativeDeliverablePath(deliverablePath));
    if (!delivery.startsWith('deliverables/') || rel.startsWith('deliverables/')) throw new CrewLinkError('file/invalid-replacement');
    const project = this.#store.getProject(projectId);
    if (project?.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('auth/project-owner-required');
    return this.readProjectBytes({ projectId, relPath: delivery, actor }).then(source => {
      // Validate against the destination format. The worker rechecks the exact source digest at commit.
      return this.#fileOperation(projectId, actor, 'file_delivery', rel, {}, () => {
        const current = this.#store.getProject(projectId);
        if (current.ownerPrincipalId !== principalOf(actor) || current.localDir !== project.localDir)
          throw new CrewLinkError('file/project-directory-changed');
        const { sha256, size } = runFileIO(this.#root(projectId), 'replace', {
          relPath: rel, deliverablePath: delivery, sourceSha256: source.sha256, expectedSha256, expectedMtimeMs, expectedSize,
        });
        return { relPath: rel, sha256, size };
      }, { binary: source.data });
    });
  }
  close() { this.#db.close(); }
}
