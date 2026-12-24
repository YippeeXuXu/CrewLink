// A dedicated process pins the working directory for basename-only I/O on POSIX.
// Windows also checks canonical drive paths and rejects redirected components.
import { fileSearch } from './file-search.mjs';
import { editText } from './file-edit.mjs';
import { constants, lstatSync, realpathSync, fstatSync, openSync, closeSync, mkdirSync, readdirSync, readSync, writeSync, fsyncSync, fchmodSync, ftruncateSync, readFileSync, renameSync, unlinkSync, rmdirSync, cpSync, copyFileSync } from 'node:fs';
import { dirname, basename, extname, parse, join, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validateRelativeDeliverablePath, validateRelativeReadPath } from '../core/contracts/file-gateway.mjs';
import { checkWindowsPath, isProtectedPath } from './protected-path.mjs';

const MAX = 50 * 1024 * 1024;
const TREE_LIMIT = 25000;
const windows = process.platform === 'win32';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = code => { const error = new Error(code); error.code = code; throw error; };
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
function checkedStat(root, path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) fail('file/unsafe-path');
  if (windows) checkWindowsPath(root, resolve(path), realpathSync.native(path));
  return stat;
}
const descend = (root, part, create = false) => {
  if (windows) checkedStat(root, '.');
  if (create) { try { mkdirSync(part, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
  const before = checkedStat(root, part);
  if (!before.isDirectory()) fail('file/unsafe-path');
  process.chdir(part);
  if (!same(before, checkedStat(root, '.'))) fail('file/unsafe-path');
};
function enterRoot(request) {
  const root = parse(request.root).root;
  if (windows && !/^[a-z]:[\\/]$/i.test(root)) fail('file/unsafe-path');
  process.chdir(root);
  for (const part of request.root.slice(root.length).split(sep).filter(Boolean)) descend(root, part);
  if (!same(checkedStat(request.root, '.'), request.rootIdentity)) fail('file/project-directory-changed');
}
function enterParent(request, relPath, create = false) {
  enterRoot(request);
  const rel = request.operation === 'read' ? validateRelativeReadPath(relPath) : validateRelativeDeliverablePath(relPath);
  for (const part of rel.split('/').slice(0, -1)) descend(request.root, part, create);
  return basename(rel);
}
function verifyParent(request, relPath, afterWrite = false) {
  let current = parse(request.root).root;
  const expected = join(request.root, dirname(relPath));
  try {
    for (const part of expected.slice(current.length).split(sep).filter(Boolean)) {
      current = join(current, part);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail('file/unsafe-path');
    }
    if (!same(checkedStat(request.root, current), checkedStat(request.root, '.'))) fail('file/unsafe-path');
  } catch (error) { if (afterWrite) fail('file/io-outcome-unknown'); throw error; }
}
function readFd(fd) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) fail('file/unsafe-path');
  if (stat.size > MAX) fail('file/quota-exceeded');
  const data = Buffer.allocUnsafe(stat.size);
  let total = 0;
  while (total < stat.size) {
    const length = readSync(fd, data, total, stat.size - total, total);
    if (!length) break;
    total += length;
  }
  const after = fstatSync(fd);
  if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || total !== after.size) fail('file/external-modification-detected');
  return { data, stat: after, sha256: hash(data) };
}
function openExisting(name, flags) {
  // Windows has no O_NOFOLLOW. Verify the real leaf and opened identity before I/O.
  const before = windows && checkedStat(process.cwd(), name);
  if (windows && (!before.isFile() || before.nlink !== 1)) fail('file/unsafe-path');
  const fd = openSync(name, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (windows && !same(before, fstatSync(fd))) { closeSync(fd); fail('file/unsafe-path'); }
  return fd;
}
function readLeaf(name) {
  const fd = openExisting(name, constants.O_RDONLY);
  try {
    const result = readFd(fd);
    if (!same(result.stat, lstatSync(name))) fail('file/external-modification-detected');
    return result;
  } finally { closeSync(fd); }
}
function writeFd(fd, data) {
  let offset = 0;
  while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset, offset);
  fsyncSync(fd);
}
function localList(request) {
  const { offset = 0, limit = 200, recursive, maxDepth = Infinity, keyword = '' } = request;
  const entries = [], needle = keyword.normalize('NFC').toLowerCase();
  let matches = 0, skipped = 0, truncated = false;
  const walk = (rel, depth) => {
    enterRoot(request);
    for (const part of rel.split('/').filter(Boolean)) descend(request.root,part);
    const names = readdirSync('.').sort();
    const children = [];
    for (const name of names) {
      if (/[\\\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(name)) continue;
      const path = rel ? rel + '/' + name : name;
      if (!request.fullAccess && isProtectedPath(join(request.root,path))) continue;
      let stat;
      try { stat = checkedStat(request.root,name); }
      catch { skipped++; continue; }
      if (stat.isDirectory() && recursive && depth < maxDepth) children.push(path);
      if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) continue;
      if (!name.normalize('NFC').toLowerCase().includes(needle) || matches++ < offset) continue;
      if (entries.length === limit) { truncated = true; return; }
      entries.push({ name, path, type:stat.isDirectory()?'directory':'file' });
    }
    verifyParent(request,rel ? rel + '/entry' : 'entry');
    for (const child of children) {
      try { walk(child,depth + 1); } catch { skipped++; }
      if (truncated) return;
    }
  };
  walk('',1);
  return { meta:{ entries, skipped, offset, truncated, nextOffset:truncated ? offset + entries.length : null } };
}

function search(request) {
  const searcher = fileSearch(request.search);
  const ignored = /^(?:node_modules|\.git)$/i;
  const scope = request.relPath ? validateRelativeReadPath(request.relPath) : '';
  if (scope.split('/').some(name=>ignored.test(name))) return {meta:searcher.result()};
  const pending = [scope];
  while (pending.length && !searcher.done) {
    const rel = pending.pop();
    let names;
    try {
      enterRoot(request);
      for (const part of rel.split('/').filter(Boolean)) descend(request.root,part);
      names = readdirSync('.',{withFileTypes:true}).sort((a,b)=>a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    } catch (error) {
      if (rel === scope) throw error;
      searcher.skip();
      continue;
    }
    const children = [];
    for (const entry of names) {
      if (searcher.done) break;
      const {name} = entry;
      if (ignored.test(name) || (!entry.isDirectory() && !searcher.accepts(name))) continue;
      const path = rel ? rel + '/' + name : name;
      try {
        if ((!request.fullAccess && isProtectedPath(join(request.root,path))) || validateRelativeReadPath(path) !== path) continue;
        if (entry.isDirectory()) children.push(path);
        else if (entry.isFile()) {
          const fd = openExisting(name,constants.O_RDONLY);
          try { searcher.scan(fd,path,fstatSync(fd)); } finally { closeSync(fd); }
        }
      } catch { searcher.skip(); }
    }
    verifyParent(request,rel ? rel+'/entry' : 'entry');
    for (let i=children.length-1;i>=0;i--) pending.push(children[i]);
  }
  return {meta:searcher.result()};
}

function checkOriginal(request, name) {
  const current = checkedStat(request.root, name);
  if (!(current.isDirectory() || (current.isFile() && current.nlink === 1)) || !same(current,request.original)
    || current.mtimeMs !== request.original.mtimeMs || current.size !== request.original.size
    || current.ctimeMs !== request.original.ctimeMs) fail('file/external-modification-detected');
  return current;
}

function manage(request) {
  const { operation, destination } = request;
  const name = enterParent(request, request.relPath, operation === 'local-mkdir');
  verifyParent(request,request.relPath);
  if (operation === 'local-mkdir') {
    mkdirSync(name, {mode:0o700});
    verifyParent(request,request.relPath,true);
    return {meta:{}};
  }
  const stat = checkOriginal(request,name);
  const source = resolve(name);
  const checkTree = path => {
    if (!request.fullAccess && isProtectedPath(path)) fail('file/protected-path');
    const item = checkedStat(request.root,path);
    if (item.isDirectory()) {
      for (const child of readdirSync(path)) checkTree(join(path,child));
    } else if (!item.isFile() || item.nlink !== 1) fail('file/unsafe-path');
  };
  if (operation === 'local-delete') {
    if (stat.isDirectory()) rmdirSync(name);
    else unlinkSync(name);
    return {meta:{}};
  }
  // Moving or copying a parent must not bypass the checks on its children.
  if (stat.isDirectory()) checkTree(source);
  if (operation === 'local-trash') return {meta:{}};
  const target = enterParent(destination, destination.relPath, true);
  verifyParent(destination,destination.relPath);
  checkOriginal(request,source);
  if (lstatSync(target,{throwIfNoEntry:false})) fail('EEXIST');
  const move = operation === 'local-move';
  if (move) {
    try {
      renameSync(source,target);
      verifyParent(destination,destination.relPath,true);
      return {meta:{}};
    } catch (error) {
      if (error.code !== 'EXDEV' || (stat.isDirectory() && !request.canTrash)) throw error;
    }
  }
  if (stat.isDirectory()) {
    cpSync(source,target,{recursive:true,force:false,errorOnExist:true,filter:path=>{
      const item = checkedStat(request.root,path);
      if ((!request.fullAccess && isProtectedPath(path)) || (!item.isDirectory() && !(item.isFile() && item.nlink === 1))) fail('file/unsafe-path');
      return true;
    }});
  } else copyFileSync(source,target,constants.COPYFILE_EXCL);
  verifyParent(destination,destination.relPath,true);
  if (move) {
    checkOriginal(request,source);
    // A cross-volume directory move finishes in the OS trash, never via recursive unlink.
    if (request.canTrash) return {meta:{trashSource:true}};
    unlinkSync(source);
  }
  return {meta:{}};
}

function execute(request, bytes) {
  if (request.operation === 'search') return search(request);
  if (request.operation === 'edit') {
    const name = enterParent(request,request.relPath);
    if (request.original) checkOriginal(request,name);
    const before = readLeaf(name);
    if (request.expectedSha256 && request.expectedSha256 !== before.sha256) fail('file/external-modification-detected');
    const result = editText(before.data,JSON.parse(bytes.toString()));
    const {meta} = execute({...request,operation:'local-write',expectedSha256:undefined,original:before.stat,mode:before.stat.mode & 0o777},result.bytes);
    return {meta:{...meta,changes:result.changes,diff:result.diff,...(request.capture && {editedFrom:before.sha256})},...(request.capture && {data:result.bytes})};
  }
  if (request.operation === 'local-list') return localList(request);
  if (['local-mkdir','local-copy','local-move','local-delete','local-trash'].includes(request.operation)) return manage(request);
  if (request.operation === 'local-write') {
    const name = enterParent(request, request.relPath, !request.original);
    if (request.original) {
      checkOriginal(request,name);
      if (request.append || request.expectedSha256) {
        const before = readLeaf(name);
        if (request.expectedSha256 && request.expectedSha256 !== before.sha256) fail('file/external-modification-detected');
        if (request.append) bytes = Buffer.concat([before.data,bytes]);
      }
    }
    if (bytes.length > MAX) fail('file/quota-exceeded');
    const temp = request.original ? '.crewlink-' + randomUUID() : name;
    verifyParent(request,request.relPath);
    const fd = openSync(temp,constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,0o600);
    let committed = false;
    try {
      writeFd(fd, bytes);
      if (!windows && request.mode !== undefined) fchmodSync(fd, request.mode);
      verifyParent(request,request.relPath);
      if (!same(fstatSync(fd),lstatSync(temp))) fail('file/unsafe-path');
      if (request.original) {
        checkOriginal(request,name);
        renameSync(temp,name);
      }
      committed = true;
      verifyParent(request,request.relPath,true);
      return {meta:{size:bytes.length,sha256:hash(bytes)}};
    } finally {
      try {
        if (!committed && same(fstatSync(fd),lstatSync(temp))) unlinkSync(temp);
      } finally { closeSync(fd); }
    }
  }
  if (request.operation === 'read') {
    const name = enterParent(request, request.relPath), file = readLeaf(name);
    verifyParent(request, request.relPath);
    return { meta: { sha256: file.sha256, size: file.stat.size, mtimeMs: file.stat.mtimeMs }, data: request.metadataOnly ? undefined : file.data };
  }
  if (request.operation === 'list') {
    const files = [];
    const { compact, offset, limit, recursive = true } = request;
    let skipped = 0, truncated = false, pathBytes = 0, scanned = 0, chars = 0;
    const add = (path, stat) => {
      const index = scanned++;
      const directory = stat.isDirectory();
      if (!compact) {
        files.push({ path, type:directory ? 'directory' : 'file', size:stat.size, mtimeMs:stat.mtimeMs });
        return;
      }
      // Count the authorized entries, but never serialize off-page metadata.
      if (index !== offset + files.length || files.length >= limit) return;
      const item = directory ? path + '/' : path;
      if (files.length && chars + item.length > 6000) return;
      files.push(item);
      chars += item.length + 3;
    };
    // Leave room for serialization before the parent's 30s / 52 MiB worker limits.
    const deadline = Date.now() + 25000;
    const enter = rel => {
      enterRoot(request);
      for (const part of rel.split('/').filter(Boolean)) descend(request.root, part);
    };
    const walk = (rel, directory) => {
      enter(rel);
      const names = readdirSync('.');
      if (compact) names.sort();
      if (directory) add(rel, directory);
      let restore = false;
      for (const name of names) {
        if (truncated || scanned - (compact ? offset : 0) >= TREE_LIMIT || pathBytes >= 44 * 1024 * 1024 || Date.now() >= deadline) {
          truncated = true;
          return;
        }
        try {
          const path = rel ? `${rel}/${name}` : name;
          if (isProtectedPath(join(request.root, path))) continue;
          if (validateRelativeReadPath(path) !== path) { skipped++; continue; }
          // A failed recursive descent can leave cwd anywhere along the child path.
          if (restore) { enter(rel); restore = false; }
          const stat = checkedStat(request.root, name);
          if (!stat.isFile() && !stat.isDirectory()) { skipped++; continue; }
          pathBytes += Buffer.byteLength(path);
          if (recursive && stat.isDirectory()) { restore = true; walk(path, stat); }
          else add(path, stat);
        } catch { skipped++; }
      }
    };
    walk(request.relPath ? validateRelativeReadPath(request.relPath) : '');
    if (!compact) return { meta: { files, truncated, skipped } };
    // A complete page at the traversal boundary may still have unseen siblings.
    const more = offset + files.length < scanned || (truncated && files.length > 0);
    return { meta: { files, total:truncated ? null : scanned, scanned, skipped,
      truncated:truncated || more, nextOffset:more ? offset + files.length : null } };
  }
  if (request.operation === 'create' || request.operation === 'import') {
    if (bytes.length > MAX) fail('file/quota-exceeded');
    if (hash(bytes) !== request.sha256) fail('file/hash-mismatch');
    const rel = request.operation === 'import' ? validateRelativeDeliverablePath(request.relPath) : `deliverables/${validateRelativeDeliverablePath(request.relPath)}`;
    const name = enterParent(request, rel, true), extension = extname(name);
    let fd, chosen;
    for (let version = 0; version < 1000; version++) {
      chosen = version ? `${basename(name, extension)}.v${version}-${randomUUID().slice(0, 8)}${extension}` : name;
      try { fd = openSync(chosen, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, request.readOnly ? 0o400 : 0o600); break; }
      catch (e) { if (e.code !== 'EEXIST') throw e; if (lstatSync(chosen).isSymbolicLink()) fail('file/unsafe-path'); }
    }
    if (fd === undefined) fail('file/name-conflicts');
    try { verifyParent(request, rel); writeFd(fd, bytes); verifyParent(request, rel, true); }
    finally { closeSync(fd); }
    return { meta: { relPath: rel.slice(0, -name.length) + chosen, sha256: request.sha256, size: bytes.length } };
  }
  if (request.operation === 'write') {
    if (bytes.length > MAX) fail('file/quota-exceeded');
    const rel = validateRelativeDeliverablePath(request.relPath), name = enterParent(request, rel, !request.expectedSha256);
    const fd = request.expectedSha256 ? openExisting(name, constants.O_RDWR)
      : openSync(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      if (request.expectedSha256) {
        const before = readFd(fd);
        if (before.sha256 !== request.expectedSha256 || !same(before.stat, lstatSync(name))) fail('file/external-modification-detected');
      }
      verifyParent(request, rel); writeFd(fd, bytes); ftruncateSync(fd, bytes.length); fsyncSync(fd); verifyParent(request, rel, true);
      return { meta: { relPath: rel, sha256: hash(bytes), size: bytes.length } };
    } finally { closeSync(fd); }
  }
  if (request.operation === 'replace') {
    const sourceName = enterParent(request, request.deliverablePath), source = readLeaf(sourceName);
    if (source.sha256 !== request.sourceSha256) fail('file/external-modification-detected');
    const name = enterParent(request, request.relPath);
    const fd = openExisting(name, constants.O_RDWR);
    try {
      const before = readFd(fd);
      if (before.sha256 !== request.expectedSha256 || before.stat.mtimeMs !== request.expectedMtimeMs
        || (request.expectedSize !== undefined && before.stat.size !== request.expectedSize)) fail('file/external-modification-detected');
      const latest = readFd(fd);
      if (!same(latest.stat, lstatSync(name)) || latest.stat.mtimeMs !== before.stat.mtimeMs || latest.stat.size !== before.stat.size || latest.sha256 !== before.sha256) fail('file/external-modification-detected');
      // Write the checked inode, not a freshly resolved destination pathname.
      // This is an explicit in-place replacement; the retained deliverable remains its recovery copy.
      verifyParent(request, request.relPath);
      writeFd(fd, source.data); ftruncateSync(fd, source.data.length); fsyncSync(fd);
      verifyParent(request, request.relPath, true);
      return { meta: { relPath: request.relPath, sha256: source.sha256, size: source.data.length } };
    } finally { closeSync(fd); }
  }
  fail('file/invalid-operation');
}
const errorCode = error => ['ELOOP', 'ENOTDIR'].includes(error.code) ? 'file/unsafe-path' : error.code ?? 'file/io-failed';
if (process.send && process.argv[2] === '--attachments') {
  process.on('disconnect', () => process.exit(0));
  process.on('message', ({ request, bytes }) => {
    try {
      if (!['import','read'].includes(request.operation) || !request.relPath.startsWith('attachments/')) fail('file/invalid-operation');
      if (request.source) {
        // A drag imports directly from the checked source. No round trip through
        // the main process and no additional process for the second half.
        const source = execute({ ...request.source, operation:'read' });
        bytes = source.data;
        if (request.readOnly && source.meta.sha256 !== request.sha256) fail('attachment/content-changed');
        request.sha256 = source.meta.sha256;
      }
      const { meta, data } = execute(request,bytes);
      process.chdir(parse(request.root).root);
      process.send({ ok:true, ...meta, data });
    } catch (error) { process.send({ ok:false, code:errorCode(error) }); }
  });
} else try {
  const input = readFileSync(0), separator = input.indexOf(10);
  if (separator < 0 || separator > 65536) fail('file/invalid-request');
  const request = JSON.parse(input.subarray(0, separator).toString('utf8'));
  const result = execute(request, input.subarray(separator + 1));
  for (const chunk of [Buffer.from(`${JSON.stringify({ ok: true, ...result.meta })}\n`), result.data]) {
    let offset = 0;
    while (chunk && offset < chunk.length) offset += writeSync(1, chunk, offset);
  }
} catch (error) {
  const code = errorCode(error);
  writeSync(1, Buffer.from(`${JSON.stringify({ ok: false, code })}\n`));
  process.exitCode = 1;
}
