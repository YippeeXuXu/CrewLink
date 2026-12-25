import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, renameSync, statSync, utimesSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCrewLinkRuntime, sha256, MAX_FILE_BYTES } from '../packages/runtime/index.mjs';
import { principalOf } from '../packages/runtime/shared.mjs';
import { batchReadOptions, readBatch } from '../packages/runtime/file-tool-options.mjs';
import { scheduleTools } from '../packages/runtime/agent-context.mjs';
import { textPage } from '../packages/shared/text-page.js';

const owner = { kind: 'local-owner', callerId: 'owner' };
const peer = { kind: 'peer-human', callerId: 'peer', nodeId: 'b'.repeat(64) };
async function setup(t, extras = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-files-'))), project = join(root, 'project'), outside = join(root, 'outside'); mkdirSync(project); mkdirSync(outside);
  const runtime = createCrewLinkRuntime({ dataDir: join(root, 'data'), ...extras }); runtime.initialize(owner);
  runtime.workspaceStore.createProject({ includeSteward:true, id: 'p', localDir: project }, owner);
  await runtime.workspaceStore.setMember('p', principalOf(peer), 'member', owner);
  await runtime.workspaceStore.setProjectGrant('p', principalOf(peer), { accessLevel: 'coordinate' }, owner);
  t.after(async () => { await runtime.close(); rmSync(root, { recursive: true, force: true }); });
  const deliver = (uploadId = 'upload', overrides = {}) => runtime.fileGateway.createDeliverable({ projectId: 'p', relPath: 'report.txt', data: 'new-content', sha256: sha256('new-content'), uploadId, actor: peer, ...overrides });
  return { root, project, outside, runtime, deliver };
}

test('exclusive delivery never overwrites original, conflicts version and uploadId deduplicates durably', async t => {
  const { runtime, root, project, deliver } = await setup(t); writeFileSync(join(project, 'report.txt'), 'original');
  const first = await deliver(), second = await deliver('second'), duplicate = await deliver();
  assert.equal(readFileSync(join(project, 'report.txt'), 'utf8'), 'original');
  assert.equal(readFileSync(join(project, first.relPath), 'utf8'), 'new-content');
  assert.notEqual(first.relPath, second.relPath); assert.equal(duplicate.relPath, first.relPath); assert.equal(duplicate.deduplicated, true);
  await assert.rejects(deliver('upload', { data: 'different', sha256: sha256('different') }), { code: 'file/upload-id-conflict' });
  await runtime.close();
  const reopened = createCrewLinkRuntime({ dataDir: join(root, 'data') });
  try { const again = await reopened.fileGateway.createDeliverable({ projectId: 'p', relPath: 'report.txt', data: 'new-content', sha256: sha256('new-content'), uploadId: 'upload', actor: peer }); assert.equal(again.deduplicated, true); }
  finally { await reopened.close(); }
});

test('serialized revocation linearizes before a queued commit; later grants cannot revive earlier denied operation', async t => {
  const { runtime, project, deliver } = await setup(t);
  let release; const barrier = new Promise(resolve => { release = resolve; });
  const hold = runtime.workspaceStore.serializer.run('p', () => barrier);
  const revoke = runtime.workspaceStore.setProjectGrant('p', principalOf(peer), { accessLevel: 'read_only' }, owner);
  const commit = deliver(); const rejected = assert.rejects(commit, { code: 'auth/file-access-denied' });
  release(); await hold; await revoke; await rejected;
  assert.deepEqual(readdirSync(project), []);
  await runtime.workspaceStore.setProjectGrant('p', principalOf(peer), { accessLevel: 'coordinate' }, owner);
  assert.equal((await deliver('after-regrant')).status, 'committed');
});

test('approval revocation uses the same queue as file commits', async t => {
  const { runtime, deliver } = await setup(t);
  const request = runtime.approvalGateway.requestApproval({ projectId: 'p', operation: 'file_delivery', resource: 'report.txt' }, peer);
  const { grant } = await runtime.approvalGateway.decideApproval(request.id, owner, 'approve_project');
  const revoke = runtime.approvalGateway.revokeGrant(grant.id, owner);
  const pending = deliver('revoked-approval', { requireApproval: true });
  await revoke; await assert.rejects(pending, { code: 'approval/required' });
});

test('concurrent project reads cannot cross a writer or a global revocation, even after a failed read', async t => {
  const { runtime } = await setup(t);
  const queue = runtime.workspaceStore.serializer, events = [];
  const slow = Promise.withResolvers(), revoke = Promise.withResolvers();
  const read = (name, fn) => queue.run('p', () => { events.push(name); return fn?.(); }, {readOnly:true});
  const first = read('first', () => slow.promise);
  const second = read('second', () => { throw new Error('failed read'); });
  const write = queue.run('p', () => events.push('write'));
  const next = read('next');
  const barrier = queue.runAll(() => { events.push('revoke'); return revoke.promise; });
  const last = read('last');
  try {
    await assert.rejects(second, /failed read/);
    assert.deepEqual(events,['first','second']);
    slow.resolve();
    await Promise.all([first,write,next]);
    await new Promise(setImmediate);
    assert.deepEqual(events,['first','second','write','next','revoke']);
  } finally { slow.resolve(); revoke.resolve(); }
  await Promise.all([barrier,last]);
  assert.equal(events.at(-1),'last');
});

test('compact listings page stable shallow paths, cap long pages and keep recursive metadata for the desktop', async t => {
  const { project, runtime } = await setup(t);
  const list = options => runtime.fileGateway.listProjectFiles({projectId:'p',actor:owner,compact:true,...options});
  mkdirSync(join(project,'md','nested'),{recursive:true});
  writeFileSync(join(project,'md','nested','child.md'),'nested');
  const names = Array.from({length:65}, (_, i) => 'md/'+String(i).padStart(2,'0')+'.md');
  for (const name of names) writeFileSync(join(project,name),'markdown');
  assert.deepEqual((await list({})).files,['md/']);
  const first = await list({subdir:'md/'});
  assert.deepEqual([first.files.length,first.total,first.nextOffset,first.truncated],[50,66,50,true]);
  const tail = await list({relPath:'md',offset:first.nextOffset});
  assert.deepEqual([...first.files,...tail.files],[...names,'md/nested/']);
  assert.equal(tail.nextOffset,null);
  assert.equal(tail.truncated,false);
  assert.deepEqual((await list({recursive:true,offset:67})).files,['md/nested/child.md']);
  assert.ok((await list({compact:false})).some(item => item.path === 'md/nested/child.md' && item.size === 6));
  assert.throws(()=>list({subdir:'../'}),{code:'file/unsafe-path'});
  assert.throws(()=>list({offset:-1}),{code:'file/invalid-page'});
  mkdirSync(join(project,'wide'));
  for (let i=0;i<60;i++) writeFileSync(join(project,'wide',i+'x'.repeat(160)), '');
  const wide = await list({subdir:'wide',limit:1200});
  assert.ok(JSON.stringify(wide).length < 6200 && wide.nextOffset > 0 && wide.nextOffset < 60);
  const rest = await list({subdir:'wide',offset:wide.nextOffset});
  assert.equal(new Set([...wide.files,...rest.files]).size,60);
});

test('symlink leaves, deliverables directory and parent swaps cannot escape project', async t => {
  const { runtime, project, outside, deliver } = await setup(t);
  writeFileSync(join(outside, 'secret.txt'), 'outside-secret'); symlinkSync(join(outside, 'secret.txt'), join(project, 'link.txt'));
  await assert.rejects(runtime.fileGateway.readProjectFile({ projectId: 'p', relPath: 'link.txt', actor: owner }), { code: 'file/unsafe-path' });
  symlinkSync(outside, join(project, 'deliverables'));
  await assert.rejects(deliver(), { code: 'file/unsafe-path' });
  assert.deepEqual(readdirSync(outside), ['secret.txt']); rmSync(join(project, 'deliverables'));
  mkdirSync(join(project, 'deliverables')); mkdirSync(join(project, 'deliverables', 'nested'));
  let release; const barrier = new Promise(resolve => { release = resolve; });
  const hold = runtime.workspaceStore.serializer.run('p', () => barrier);
  const pending = deliver('parent-swap', { relPath: 'nested/result.txt' });
  renameSync(join(project, 'deliverables', 'nested'), join(project, 'deliverables', 'old'));
  symlinkSync(outside, join(project, 'deliverables', 'nested')); release(); await hold;
  await assert.rejects(pending, { code: 'file/unsafe-path' }); assert.deepEqual(readdirSync(outside), ['secret.txt']);
});

test('root replacement by symlink and unsafe cross-platform names are rejected', async t => {
  const { project, outside, deliver } = await setup(t);
  for (const relPath of ['../x', '/tmp/x', '\\\\server\\share', 'CON.txt', 'a/../x', 'NUL', 'dir./x', 'a:b', 'LPT1.log']) assert.throws(() => deliver('x', { relPath }), { code: 'file/unsafe-path' });
  renameSync(project, `${project}-old`); symlinkSync(outside, project);
  await assert.rejects(deliver('root-swap'), { code: 'file/unsafe-path' });
});

test('hash, quota, missing actor and external-download authorization fail closed', async t => {
  const { runtime, project, deliver } = await setup(t); writeFileSync(join(project, 'a.txt'), 'a');
  assert.throws(() => deliver('bad-hash', { sha256: '0'.repeat(64) }), { code: 'file/hash-mismatch' });
  assert.throws(() => deliver('huge', { data: Buffer.alloc(MAX_FILE_BYTES + 1) }), { code: 'file/quota-exceeded' });
  assert.throws(() => deliver('no-actor', { actor: undefined }), { code: 'auth/missing-identity' });
  const request = { projectId: 'p', relPath: 'a.txt', actor: peer };
  assert.equal((await runtime.fileGateway.readProjectBytes(request)).data.toString(), 'a');
  await runtime.workspaceStore.updateProject('p', { allowExternalDownload:false }, owner);
  await assert.rejects(runtime.fileGateway.readProjectFile({ ...request, externalDownload: true }), { code: 'auth/file-access-denied' });
  assert.equal((await runtime.fileGateway.readProjectFile(request)).text, 'a');
  await assert.rejects(runtime.fileGateway.readProjectBytes(request), { code: 'auth/file-access-denied' });
  await runtime.workspaceStore.updateProject('p', { allowExternalDownload:true }, owner);
  assert.equal((await runtime.fileGateway.readProjectBytes(request)).data.toString(), 'a');
});

test('explicit local-owner replacement double-checks mtime, size and sha256, keeps deliverable', async t => {
  const { runtime, project, deliver } = await setup(t); const path = join(project, 'report.txt'); writeFileSync(path, 'original');
  const delivery = await deliver();
  const original = await runtime.fileGateway.readProjectFile({ projectId: 'p', relPath: 'report.txt', actor: owner });
  const request = { projectId: 'p', relPath: 'report.txt', deliverablePath: delivery.relPath, expectedSha256: original.sha256, expectedMtimeMs: original.mtimeMs, actor: owner };
  assert.throws(() => runtime.fileGateway.replaceOriginalWithConfirm({ ...request, actor: peer }), { code: 'auth/local-owner-required' });
  writeFileSync(path, 'changed!');
  await assert.rejects(runtime.fileGateway.replaceOriginalWithConfirm(request), { code: 'file/external-modification-detected' });
  const altered = await runtime.fileGateway.readProjectFile({ projectId: 'p', relPath: 'report.txt', actor: owner });
  const beforeStat = statSync(path); writeFileSync(path, 'another!'); utimesSync(path, beforeStat.atime, beforeStat.mtime);
  await assert.rejects(runtime.fileGateway.replaceOriginalWithConfirm({ ...request, expectedMtimeMs: statSync(path).mtimeMs, expectedSha256: altered.sha256 }), { code: 'file/external-modification-detected' });
  const latest = await runtime.fileGateway.readProjectFile({ projectId: 'p', relPath: 'report.txt', actor: owner });
  await runtime.fileGateway.replaceOriginalWithConfirm({ ...request, expectedMtimeMs: latest.mtimeMs, expectedSha256: latest.sha256 });
  assert.equal(readFileSync(path, 'utf8'), 'new-content'); assert.equal(readFileSync(join(project, delivery.relPath), 'utf8'), 'new-content');
  assert.ok(readdirSync(project).every(x => !x.startsWith('.crewlink-')));
});

test('Office/PDF bytes dispatch through the injected doc worker and remain file-scoped', async t => {
  const calls = [], { runtime, project } = await setup(t, { docWorkerHost: { parse: async request => { calls.push(request); return { text: 'parsed-document' }; } } });
  for (const format of ['docx', 'xlsx', 'pptx', 'pdf']) {
    writeFileSync(join(project, `a.${format}`), 'document-bytes');
    const result = await runtime.fileGateway.readProjectFile({ projectId: 'p', relPath: `a.${format}`, actor: owner });
    assert.equal(result.text, 'parsed-document'); assert.equal(result.visibilityScope, 'file_read_required'); assert.equal(calls.at(-1).kind, `parse-${format}`); assert.ok(calls.at(-1).data instanceof Uint8Array);
  }
});

test('pinned cwd prevents final-syscall ancestor substitution from overwriting an outside file', async t => {
  const { root, project, outside } = await setup(t);
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  mkdirSync(join(project, 'sub')); mkdirSync(join(project, 'deliverables'));
  writeFileSync(join(project, 'sub', 'original.txt'), 'original');
  writeFileSync(join(project, 'deliverables', 'edit.txt'), 'replacement');
  writeFileSync(join(outside, 'original.txt'), 'OUTSIDE_MUST_NOT_CHANGE');
  const original = statSync(join(project, 'sub', 'original.txt')), rootStat = statSync(project);
  const hook = join(root, 'syscall-interleaving.mjs');
  writeFileSync(hook, `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst open = fs.openSync;\nlet once = true;\nfs.openSync = function(path, flags, ...args) {\n  if (once && path === 'original.txt' && (flags & fs.constants.O_RDWR)) {\n    once = false;\n    fs.renameSync(${JSON.stringify(join(project, 'sub'))}, ${JSON.stringify(join(project, 'moved'))});\n    fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(join(project, 'sub'))});\n  }\n  return open.call(fs, path, flags, ...args);\n};\nsyncBuiltinESMExports();\n`);
  const request = { root: project, rootIdentity: { dev: rootStat.dev, ino: rootStat.ino }, operation: 'replace', relPath: 'sub/original.txt', deliverablePath: 'deliverables/edit.txt', sourceSha256: sha256('replacement'), expectedSha256: sha256('original'), expectedMtimeMs: original.mtimeMs };
  const child = spawnSync(process.execPath, ['--import', hook, fileURLToPath(new URL('../packages/runtime/file-io-worker.mjs', import.meta.url))], { input: `${JSON.stringify(request)}\n`, encoding: 'utf8' });
  assert.equal(child.status, 1); assert.equal(JSON.parse(child.stdout).code, 'file/unsafe-path');
  assert.equal(readFileSync(join(outside, 'original.txt'), 'utf8'), 'OUTSIDE_MUST_NOT_CHANGE');
  assert.equal(readFileSync(join(project, 'moved', 'original.txt'), 'utf8'), 'original');
});

test('Windows real paths compare whole components, accept drive case and reject junction redirects', async () => {
  const {checkWindowsPath}=await import('../packages/runtime/protected-path.mjs');
  const root='D:/Work/Project', child='d:/work/project/资料/a.txt';
  checkWindowsPath(root,child,'D:\\Work\\Project\\资料\\a.txt');
  checkWindowsPath('c:\\','C:/Users','c:/users');
  for (const resolved of ['C:/Work/Project/资料/a.txt','D:/Work/Project-backup/a.txt','D:/Work/Project/other.txt','//host/share/a.txt']) {
    assert.throws(()=>checkWindowsPath(root,child,resolved),{code:'file/unsafe-path'});
  }
  assert.throws(()=>checkWindowsPath(root,'D:/Work/Project2/a.txt','D:/Work/Project2/a.txt'),{code:'file/unsafe-path'});
});

test('tree worker skips individual stat and directory errors, fails on the root and truncates only after 25,000 entries', async t=>{
  const {root,project}=await setup(t);
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath,pathToFileURL}=await import('node:url');
  const hook=join(root,'tree-io.mjs'), stat=statSync(project);
  mkdirSync(join(project,'bad-dir'));
  mkdirSync(join(project,'good-dir'));
  writeFileSync(join(project,'good-dir','nested.txt'),'nested');
  writeFileSync(join(project,'after.txt'),'after');
  // Inject a failing external drive and a large flat directory without creating 25,001 fixtures.
  writeFileSync(hook,`import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import {basename} from 'node:path';
    const {readdirSync,lstatSync}=fs;
    const entry=lstatSync(${JSON.stringify(join(project,'after.txt'))});
    const native=fs.realpathSync.native;
    fs.realpathSync.native=path=>String(path).startsWith('item-')?process.cwd()+'/'+path:native(path);
    const deny=()=>{throw Object.assign(new Error(),{code:'EACCES'});};
    fs.readdirSync=(path,...args)=>{
      if (process.env.TREE_CASE==='root' || basename(process.cwd())==='bad-dir') deny();
      if (process.env.TREE_CASE==='large') return Array.from({length:25001},(_,i)=>'item-'+i);
      if (basename(process.cwd())==='project') return ['bad-stat','bad-dir','good-dir','after.txt'];
      return readdirSync(path,...args);
    };
    fs.lstatSync=(path,...args)=>path==='bad-stat'?deny():String(path).startsWith('item-')?entry:lstatSync(path,...args);
    syncBuiltinESMExports();`);
  const request={root:project,rootIdentity:{dev:stat.dev,ino:stat.ino},operation:'list'};
  function list(mode) {
    const child=spawnSync(process.execPath,['--import',pathToFileURL(hook).href,fileURLToPath(new URL('../packages/runtime/file-io-worker.mjs',import.meta.url))],{
      input:JSON.stringify(request)+'\n',encoding:'utf8',maxBuffer:8*1024*1024,env:{...process.env,TREE_CASE:mode},
    });
    assert.ifError(child.error);
    return JSON.parse(child.stdout);
  }
  const mixed=list('mixed');
  assert.deepEqual(mixed.files.map(row=>row.path),['good-dir','good-dir/nested.txt','after.txt']);
  assert.equal(mixed.skipped,2);
  assert.equal(mixed.truncated,false);
  assert.deepEqual(list('root'),{ok:false,code:'EACCES'});
  const large=list('large');
  assert.equal(large.truncated,true);
  assert.equal(large.files.length,25000);
  assert.equal(large.files.at(-1).path,'item-24999');
  Object.assign(request,{compact:true,offset:0,limit:50});
  const page = list('large');
  assert.equal(page.total,null);
  assert.equal(page.nextOffset,50);
  request.offset=25000;
  const last = list('large');
  assert.deepEqual(last.files,['item-9999']);
  assert.equal(last.total,25001);
  assert.equal(last.nextOffset,null);
});

test('owner rebind refreshes an identical directory path without accepting unrelated replacements or stale writes', async t => {
  const { project, runtime, root, deliver } = await setup(t);
  const list = () => runtime.fileGateway.listProjectFiles({ projectId:'p', actor:owner });
  await list();
  renameSync(project, join(root, 'previous'));
  mkdirSync(project);
  writeFileSync(join(project,'new.txt'), '新盘');
  await runtime.workspaceStore.updateProject('p', { name:'改名' }, owner);
  await assert.rejects(list(), {code:'file/project-directory-changed'});
  const rebind = runtime.workspaceStore.updateProject('p', { workspaceDir:project }, owner);
  const stale = assert.rejects(deliver('stale'), {code:'file/project-directory-changed'});
  await rebind;
  await stale;
  assert.deepEqual((await list()).map(row=>row.path),['new.txt']);
  assert.equal((await deliver('fresh')).status,'committed');
});

test('a remounted volume refreshes its pin but an empty mount point cannot replace it',async t=>{
  const {project,runtime}=await setup(t);
  const {default:fs}=await import('node:fs');
  const {syncBuiltinESMExports}=await import('node:module');
  const original=fs.lstatSync;
  const parentDev=original(join(project,'..')).dev;
  let dev=parentDev+1;
  const mock=t.mock.method(fs,'lstatSync',(path,...args)=>{
    const stat=original(path,...args);
    if (path===project) stat.dev=dev;
    return stat;
  });
  syncBuiltinESMExports();
  try {
    const open=()=>runtime.fileGateway.projectDirectory({projectId:'p',actor:owner});
    assert.equal(open(),project);
    dev=parentDev;
    assert.throws(open,{code:'file/project-directory-changed'});
    dev=parentDev+2;
    assert.equal(open(),project);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('U-100 · a batch reads authorized files without approval, with independent continuation receipts',async t=>{
  const {runtime,project}=await setup(t);
  const {workspaceStore:store,fileGateway:gateway,approvalGateway:approvals}=runtime;
  store.updateEmployee('steward',{sandbox:'read_only'},owner);
  const relPaths = Array.from({length:200},(_,i)=>'日志 '+i+'.md');
  const text='甲😀乙丙';
  for (const name of relPaths) writeFileSync(join(project,name),text);
  const input = {projectId:'p',actor:owner,employeeId:'steward',relPaths,maxChars:8,perFileLimit:3};
  const result=await gateway.readProjectFiles(input);
  assert.equal(result.files.length,4);
  assert.deepEqual(result.deferred,relPaths.slice(4).map(path=>({path,nextOffset:0})));
  assert.match(result.hint,/nextOffset/);
  assert.equal(result.files.map(file=>file.text).join(''),'甲😀甲😀甲甲');
  assert.equal(result.chars,8);
  for (const [i,file] of result.files.entries()) {
    assert.equal(file.path,relPaths[i]);
    assert.equal(file.sha256,sha256(text));
    assert.equal(file.size,Buffer.byteLength(text));
    assert.equal(file.truncated,true);
    assert.equal(file.nextOffset,file.text.length);
  }
  assert.equal(approvals.listActiveGrants().length,0);
  for (const invalid of [[],[...relPaths,'多余.md']])
    await assert.rejects(gateway.readProjectFiles({...input,relPaths:invalid}),{code:'file/invalid-batch'});
  await assert.rejects(gateway.readProjectFiles({...input,relPaths:['.env']}),{code:'file/protected-path'});
  await assert.rejects(gateway.readProjectFiles({...input,relPaths:['../out.txt']}),{code:'file/unsafe-path'});
  const mixed=await gateway.readProjectFiles({projectId:'p',actor:owner,relPaths:[relPaths[0],'不存在.md']});
  assert.equal(mixed.files[0].text,text);
  assert.ok(mixed.files[1].error);
});

test('Wave 1 · 200 files use ten concurrent reads, spend only the model window and preserve asymmetric pages',async()=>{
  const paths=Array.from({length:200},(_,i)=>i+'.txt');
  let active=0, peak=0, calls=0;
  const observed=[];
  const read=async (path,limit)=>{
    calls++;
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setImmediate(resolve));
    active--;
    const body=path===paths[0]?'甲'.repeat(130000):'文件 '+path;
    return {...textPage(body,{limit}),size:Buffer.byteLength(body),sha256:sha256(body)};
  };
  const batch=await readBatch(paths,{windowChars:140000},read,path=>observed.push(path));
  assert.equal(peak,10);
  assert.equal(calls,200);
  assert.deepEqual(observed,paths);
  assert.equal(batch.files[0].text.length,130000);
  assert.equal(batch.truncated,false);
  const none=await readBatch(paths,{windowChars:0},read,path=>observed.push(path));
  assert.equal(calls,200);
  assert.deepEqual(none.files,[]);
  assert.equal(none.chars,0);
  assert.equal(none.truncated,true);
  assert.deepEqual(none.deferred,paths.map(path=>({path,nextOffset:0})));
  assert.deepEqual(observed,paths);
  const short=await readBatch(paths,{windowChars:1},async()=>textPage('😀'));
  assert.deepEqual(short.files,[]);
  assert.equal(short.deferred.length,200);
  assert.equal(short.chars,0);
});

test('Wave 1 · ten simultaneous batch tools share ten worker slots without nesting a tool lock', {timeout:5000},async()=>{
  const ctx={readBudgetChars:()=>2048};
  const paths=Array.from({length:10},(_,i)=>i+'.txt');
  let active=0,peak=0,calls=0;
  const read=async path=>{
    calls++;
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setImmediate(resolve));
    active--;
    return textPage(path);
  };
  const tools=scheduleTools(['read_project_files','read_local_files'].map(name=>({
    name,execute:()=>readBatch(paths,batchReadOptions(ctx),read),
  })),{sandbox:'danger_full_access',approval:'never'},10);
  const results=await Promise.all(paths.map((_,i)=>tools[i%2].execute()));
  assert.equal(calls,100);
  assert.equal(peak,10);
  assert.ok(results.every(batch=>batch.files.length===10));
});

test('U-100 · streaming search handles chunk boundaries, mixed newlines, paging, excluded trees, unsafe files and cancellation', async t=>{
  const {runtime,project,outside}=await setup(t);
  const search = args=>runtime.fileGateway.searchProjectFiles({actor:owner,projectId:'p',query:'目标',...args});
  for (const path of ['src','src/node_modules','src/.git','src/.ssh','other']) {
    mkdirSync(join(project,path));
    if (path!=='src') writeFileSync(join(project,path,'隐藏.ts'),'目标');
  }
  const root=join(project,'src');
  writeFileSync(join(root,'a.ts'),'a'.repeat(65535)+'\r\n目标1\n'+ 'b'.repeat(65520)+'目标2\rEnd');
  writeFileSync(join(root,'b.TS'),Buffer.from('\ufeffHello\r目标3','utf16le'));
  writeFileSync(join(root,'note.txt'),'目标4');
  writeFileSync(join(root,'hidden.ts'),'目标\x00');
  writeFileSync(join(root,'large.ts'),'目标'+'a'.repeat(8*1024*1024));
  writeFileSync(join(outside,'escape.ts'),'目标');
  symlinkSync(join(outside,'escape.ts'),join(root,'alias.ts'));
  symlinkSync(outside,join(root,'link'),'dir');
  const args = {subdir:'src',extensions:['.ts'],limit:2};
  const first=await search(args), last=await search({...args,offset:first.nextOffset});
  assert.deepEqual(first.matches.map(m=>[m.path,m.line]),[['src/a.ts',2],['src/a.ts',3]]);
  assert.equal(first.matches[1].snippet.endsWith('目标2'),true);
  assert.ok(first.matches[1].snippet.length < 250);
  assert.deepEqual(last.matches,[{path:'src/b.TS',line:2,snippet:'目标3'}]);
  assert.equal(last.truncated,false);
  assert.equal((await search({query:'目标[34]',regex:true,relPath:'src'})).matches.length,2);
  assert.equal((await search({query:'hello',extensions:['ts']})).matches.length,1);
  assert.equal((await search({query:'hello',caseSensitive:true})).matches.length,0);
  await assert.rejects(search({query:'[',regex:true}),{code:'file/invalid-regex'});
  await assert.rejects(search({subdir:'src/link'}),{code:'file/unsafe-path'});
  await assert.rejects(search({subdir:'../outside'}),{code:'file/unsafe-path'});
  await assert.rejects(search({signal:AbortSignal.abort()}),{name:'AbortError'});
  await runtime.workspaceStore.setMember('p',principalOf(peer),null,owner);
  await assert.rejects(search({actor:peer}),{code:'auth/file-access-denied'});
  await assert.rejects(runtime.fileGateway.readProjectFiles({projectId:'p',actor:peer,relPaths:['src/a.ts']}),{code:'auth/file-access-denied'});
});

test('U-100 · search scans 1000 Markdown files without losing results beyond a directory page', async t => {
  const {runtime, project} = await setup(t);
  const expected = [], times = [];
  const body = '项目资料整理记录，检查当日文档和后续工作。\n'.repeat(64);
  let bytes = 0;
  for (let i = 0; i < 1000; i++) {
    const dir = 'd' + i % 25, path = dir + '/doc-' + i + '.md';
    if (i < 25) mkdirSync(join(project, dir));
    const hit = i % 101 === 0;
    const text = body + (hit ? '本期目标词完成' : '材料已检查');
    writeFileSync(join(project, path), text);
    bytes += Buffer.byteLength(text);
    if (hit) expected.push({path, line:65, snippet:'本期目标词完成'});
  }
  // Check every result. Report timing without coupling success to the machine running the suite.
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    const result = await runtime.fileGateway.searchProjectFiles({projectId:'p', actor:owner, query:'目标词', extensions:['md']});
    if (i) times.push(performance.now() - start);
    assert.equal(result.scanned, 1000);
    assert.equal(result.skipped, 0);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.matches, expected);
  }
  t.diagnostic('1000 files · ' + bytes + ' bytes · 10 matches · median of 5 scans ' + times.sort((a,b)=>a-b)[2].toFixed(1) + ' ms');
});

test('U-112 · exact and line edits share original positions, preserve BOM and CRLF, and reject ambiguity without partial writes',async t=>{
  const {runtime,project}=await setup(t);
  const path=join(project,'main.js');
  const lines=Array.from({length:500},(_,i)=>'const item'+i+' = 0;');
  const raw=()=>Buffer.from('\ufeff'+lines.join('\r\n')+'\r\n');
  writeFileSync(path,raw(),{mode:0o755});
  const edit=args=>runtime.fileGateway.editProjectFile({projectId:'p',actor:owner,relPath:'main.js',...args});
  const original=sha256(raw());
  const receipt=await edit({expectedSha256:original,edits:[
    {startLine:500,endLine:500,newText:'末尾'}, {oldText:lines[1],newText:'第二行'},
  ]});
  lines[1]='第二行'; lines[499]='末尾';
  assert.deepEqual(readFileSync(path),raw());
  assert.equal(receipt.sha256,sha256(raw()));
  assert.equal(receipt.changes,2);
  assert.deepEqual(receipt.diff.map(row=>row.line),[2,500]);
  assert.ok(JSON.stringify(receipt).length<600);
  if(process.platform!=='win32') assert.equal(statSync(path).mode & 0o111,0o111);
  for(const [patch,code] of [
    [{expectedSha256:original,oldText:'末尾',newText:'错误'},'external-modification-detected'],
    [{oldText:' = 0;',newText:''},'edit-ambiguous'],
    [{edits:[{oldText:'末尾',newText:'错误'},{oldText:'缺失',newText:''}]},'edit-not-found'],
    [{edits:[{startLine:1,endLine:2,newText:''},{oldText:'第二行',newText:'错误'}]},'edit-overlap'],
    [{startLine:501,endLine:502,newText:'越界'},'edit-line-range'],
    [{oldText:'末尾',newText:'错误',edits:[]},'invalid-edit'],
    [{relPath:'broken.docx',oldText:'末尾',newText:''},null],
  ]) {
    await assert.rejects(edit(patch),{code:code?'file/'+code:'delivery/office-required'});
    assert.deepEqual(readFileSync(path),raw());
  }
  await edit({startLine:3,endLine:5,newText:''});
  lines.splice(2,3);
  assert.deepEqual(readFileSync(path),raw());
  runtime.workspaceStore.updateEmployee('steward',{sandbox:'read_only'},owner);
  await assert.rejects(edit({employeeId:'steward',oldText:'末尾',newText:'错误'}),{code:'approval/required'});
});
