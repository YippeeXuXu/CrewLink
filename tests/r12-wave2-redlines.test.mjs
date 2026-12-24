import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { IpcRouter, EMPTY_PAYLOAD } from '../electron/ipc-router.mjs';
import { ApprovalGateway } from '../packages/runtime/approval-gateway.mjs';
import { SqliteRunLedger } from '../packages/core/contracts/run-ledger.mjs';
import { intersectCapabilities, deriveHandoffScope, filterVisibleItems } from '../packages/core/contracts/policy.mjs';
import { limitEmployeePolicy } from '../packages/shared/employee-permissions.js';
import { homeLock } from '../packages/company-core/home-lock.js';
import { replaceFile } from '../packages/company-core/files.js';
import { publicDocumentUrl, publicLookup } from '../packages/runtime/capability-web.mjs';
import { commandNetwork } from '../packages/runtime/command-network.mjs';
import { commandPlan } from '../packages/runtime/capability-command.mjs';
import { manageFilePlan } from '../packages/runtime/capability-local.mjs';
import { request } from 'node:http';

const actor = {kind:'local-owner',callerId:'owner'};
function fixture(t, parent = process.env.CREWLINK_DATA_DIR || tmpdir()) {
  const dir = realpathSync(mkdtempSync(join(parent,'crewlink-redline-')));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  return dir;
}

test('R12 redline · credentials and destructive commands fail before any platform launcher', t=>{
  const cwd = fixture(t);
  const ctx = {actor,roomId:'p',projectId:'p',employeeId:'e',ownerTask:'检查项目'};
  const store = {getProject:()=>({localDir:cwd,status:'active'}),getEmployee:()=>({status:'active'}),
    effectiveEmployeePolicy:()=>({sandbox:'workspace_write',approval:'on_request',reviewer:'user'})};
  for (const platform of ['darwin','linux','win32']) {
    const services = {store,external:false,commandRuntime:{platform,spawn:()=>assert.fail('must not launch')}};
    for (const command of ['echo ok; sudo true','/usr/sbin/diskutil list','mkfs.ext4 volume','su root','shutdown.exe /r',
      'reboot','rm -rf /','rm -fr -- /*','cat .env.production | wc -l','echo ok > .ssh/config','cat dir/credentials.json',
      'cat .config/gcloud/a','cat client.PEM','cat ~/.aws/config','echo api_key=fixture','cat ../outside',
      'python -c \'open("secrets.json")\'','echo $(cat private/id_ed25519)','curl https://user:password@example.org/'])
      assert.throws(()=>commandPlan(ctx,{command},services),{code:'command/blocked'},command);
  }
});

test('R12 redline · SSRF rejects non-public hosts, rebinding and private CONNECT destinations', async t=>{
  for (const link of ['https://127.1/','https://[::1]/','https://169.254.169.254/','https://office.internal/','https://user@example.org/'])
    assert.throws(()=>publicDocumentUrl(link));
  for (const address of ['127.0.0.1','10.0.0.1','169.254.1.1','192.168.2.5','172.16.1.1','100.64.1.1','::1'])
    publicLookup('example.org',{},error=>assert.ok(error),(_,options,done)=>done(null,address));
  const broker = await commandNetwork({proxyPort:1,resolve:(_host,_options,done)=>done(null,'127.0.0.1')});
  t.after(()=>broker.close());
  for (const path of ['127.0.0.1:443','example.org:22','host.internal:443','rebind.example.org:443']) {
    const status = await new Promise((resolve,reject)=>{
      const req = request({host:'127.0.0.1',port:broker.port,method:'CONNECT',path,agent:false});
      req.once('connect',(res,socket)=>{socket.destroy();resolve(res.statusCode);});
      req.once('error',reject); req.end();
    });
    assert.equal(status,403);
  }
});

test('R12 redline · Electron isolation and IPC reject nested frames, unknown tools and extra fields',async()=>{
  const main = readFileSync(new URL('../electron/main.mjs',import.meta.url),'utf8');
  for (const setting of ['contextIsolation: true','sandbox: true','nodeIntegration: false','webSecurity: true','webviewTag: false'])
    assert.ok(main.includes(setting),setting);
  const preload = readFileSync(new URL('../electron/preload.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(preload,/secrets\.get|run_shell|ipcRenderer\.sendSync|child_process/);
  const fileUrl='file:///app/index.html',frame={url:fileUrl,parent:null};
  const event={sender:{id:1,mainFrame:frame},senderFrame:frame};
  const router = new IpcRouter({fileUrl,webContentsId:1});
  let calls=0;
  router.register('crewlink:test',EMPTY_PAYLOAD,()=>++calls);
  await assert.rejects(router.dispatch('crewlink:test',{...event,senderFrame:{url:fileUrl,parent:frame}},{}));
  await assert.rejects(router.dispatch('crewlink:test',event,{command:'pwd'}),{code:'ipc/invalid-payload'});
  await assert.rejects(router.dispatch('run_shell',event,{}),{code:'ipc/unknown-channel'});
  assert.equal(calls,0);
});

test('R12 redline · permission intersections and tainted file history never widen on handoff',()=>{
  const full = {roomIds:['p'],fileIds:['a','b'],fileGrant:'read_and_deliver',isOwner:true};
  const reader = {...full,fileIds:['a'],fileGrant:'read_only',isOwner:false};
  const cap = audienceSet=>intersectCapabilities({originRequester:full,actingEmployee:full,targetResource:full,audienceSet});
  const derived = deriveHandoffScope(cap([reader,full]),full);
  const material = fileIds=>({visibility:'file_read_required',roomId:'p',fileIds});
  const items = [material(['a']),material(['a','b']),material([]),{roomId:'p',visibility:'owner_only'}];
  assert.equal(derived.fileGrant,'read_only');
  assert.deepEqual(filterVisibleItems(items,derived),[items[0]]);
  for (const audience of [[],[full,undefined],[full,{...reader,fileGrant:'chat_only'}]])
    assert.deepEqual(filterVisibleItems(items,cap(audience)),[]);
  assert.equal(limitEmployeePolicy({sandbox:'danger_full_access'},{sandboxLimit:'read_only'}).sandbox,'read_only');
});

test('R12 redline · a one-shot approval binds the requester, operation, resource, employee, run and call',async t=>{
  const gateway = new ApprovalGateway();
  t.after(()=>gateway.close());
  const input={onceOnly:true,operation:'local_command',projectId:'p',resource:'task-A',employeeId:'e',runId:'r',callId:'c'};
  const approval = gateway.requestApproval(input,actor);
  await assert.rejects(gateway.decideApproval(approval.id,actor,'approve_project'),{code:'approval/once-only'});
  await gateway.decideApproval(approval.id,actor,'approve_once');
  for (const patch of [{projectId:'other'},{callId:'c2'},{runId:'r2'},{employeeId:'e2'},{operation:'local_write'},{resource:'task-B'}])
    assert.throws(()=>gateway.consume({...input,...patch},actor),{code:'approval/required'});
  assert.throws(()=>gateway.consume(input,{...actor,callerId:'other'}),{code:'approval/required'});
  assert.equal(gateway.consume(input,actor).approvalId,approval.id);
  assert.throws(()=>gateway.consume(input,actor),{code:'approval/required'});
  assert.deepEqual(gateway.listActiveGrants(),[]);
});

test('R12 redline · a crashed non-idempotent dispatch cannot automatically start again',t=>{
  const file=join(fixture(t),'ledger.sqlite');
  let db=new SqliteRunLedger(file);
  const {runId}=db.recordAccepted({roomId:'p',triggerMessageId:'m',employeePrincipalId:'local:e'});
  db.markRunning(runId); db.recordToolDispatched(runId,{callId:'shell',idempotency:'non_idempotent'}); db.close();
  db=new SqliteRunLedger(file); t.after(()=>db.close());
  const [row]=db.recoverPendingRuns();
  assert.equal(row.status,'outcome_unknown'); assert.equal(row.autoRetryAllowed,false);
  assert.throws(()=>db.markRunning(runId),{code:'run/invalid-transition'});
  assert.equal(db.getToolCalls(runId).length,1);
});

test('R12 redline · home lock ownership and atomic replacement survive failed writes and takeover',async t=>{
  const dir=fixture(t),lock=join(dir,'state.lock'),state=join(dir,'state.json'),stage=join(dir,'stage');
  const first=homeLock(lock,{pid:11}),second=homeLock(lock,{pid:22,isAlive:()=>true});
  t.after(()=>{first.release();second.release();});
  assert.equal(first.claim(),undefined); assert.equal(second.claim().pid,11);
  assert.ok(first.owns() && !second.owns());
  writeFileSync(state,'old');
  await assert.rejects(replaceFile(stage,state),{code:'ENOENT'});
  assert.equal(readFileSync(state,'utf8'),'old');
  writeFileSync(stage,'new'); await replaceFile(stage,state);
  assert.equal(readFileSync(state,'utf8'),'new'); assert.ok(!existsSync(stage));
  first.release(); second.claim(); first.release(); assert.ok(second.owns());
});

test('R12 redline · EXDEV copies the full tree before trash, keeping both copies on trash failure',async t=>{
  const root=fixture(t),destination=fixture(t,process.cwd());
  const realVolumes=statSync(root).dev!==statSync(destination).dev;
  t.diagnostic(realVolumes?'Two physical volumes':'EXDEV injected in a separate file worker');
  for (const rejectTrash of [false,true]) {
    const name=rejectTrash?'kept':'moved', source=join(root,name), target=join(destination,name);
    const bytes=randomBytes(16384);
    mkdirSync(join(source,'nested'),{recursive:true});
    writeFileSync(join(source,'nested','data.bin'),bytes);
    const verify=dir=>assert.deepEqual(readFileSync(join(dir,'nested','data.bin')),bytes);
    const trash=join(root,'test-trash');
    const services={external:false,trashItem:path=>{
      assert.equal(path,source); verify(source); verify(target);
      if (rejectTrash) throw new Error('trash unavailable');
      renameSync(source,trash);
    }};
    if (realVolumes) {
      const plan=manageFilePlan('move_local_file',{path:source,destination:target},{ownerPaths:[root,destination]},services);
      const run=plan.execute({authorize(){}});
      if (rejectTrash) await assert.rejects(run,{code:'file/copy-retained'});
      else await run;
    } else {
      const pin=dir=>({root:dir,rootIdentity:statSync(dir),relPath:name});
      const worker=new URL('../packages/runtime/file-io-worker.mjs',import.meta.url);
      const injected="import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';fs.renameSync=()=>{throw Object.assign(new Error(),{code:'EXDEV'})};syncBuiltinESMExports();await import("+JSON.stringify(worker.href)+")";
      const input=JSON.stringify({...pin(root),operation:'local-move',destination:pin(destination),original:statSync(source),canTrash:true})+'\n';
      const result=spawnSync(process.execPath,['--input-type=module','-e',injected],{input,encoding:'utf8'});
      assert.equal(result.status,0,result.stdout); assert.ok(JSON.parse(result.stdout).trashSource);
      if (rejectTrash) assert.throws(()=>services.trashItem(source)); else services.trashItem(source);
    }
    verify(target); verify(rejectTrash?source:trash); assert.equal(existsSync(source),rejectTrash);
  }
});
