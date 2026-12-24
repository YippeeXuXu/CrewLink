import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { IpcRouter, registerDesktopRoutes } from '../electron/ipc-router.mjs';
import { createDesktopService, DESKTOP_ACTOR as owner } from '../electron/desktop-service.mjs';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { canonicalPayload, createHotUpdater } from '../packages/runtime/hot-updater.mjs';
import { createSetupTools } from '../packages/runtime/setup-tools.mjs';

const tool = 'crewlink_get_setup_status';
const scope = {actor:owner, roomId:'private:local-owner:owner:steward', employeeId:'steward'};
const trust = {fileUrl:'file:///controlled/renderer/index.html', webContentsId:99};
const frame = {url:trust.fileUrl, parent:null};
const event = {senderFrame:frame, sender:{id:99, mainFrame:frame}};
const mirror = 'https://mirror.example.test/releases/update-manifest.json';
const baseVersion = '1.0.0';
const version = '1.1.0-preview.4';

function fixture(t,streamFn,makeUpdater) {
  const dataDir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'u211-ipc-'));
  const actions = [], capture = {busy:false,close(){}};
  let state = {status:'idle',baseVersion,runningVersion:baseVersion,source:'',defaultSource:mirror};
  const hotUpdater = makeUpdater?.(dataDir) ?? {
    status: () => ({...state}),
    configure(source) { actions.push('configure'); return state = {...state,source}; },
    async check() {
      actions.push('check');
      return state = {...state,status:'available',version,size:3800000,summary:'发布摘要不进入模型',fullInstallUrl:mirror};
    },
    download(value) {
      actions.push(['download',value]);
      return state = {...state,status:'ready',version:value};
    },
    rollback() { actions.push('rollback'); return state = {...state,status:'ready',version:state.baseVersion}; },
    restart() { actions.push('restart'); return state; },
  };
  const secretService = {has:()=>false,get:()=>undefined};
  const runtime = createCrewLinkRuntime({dataDir,hotUpdater,secretService,localSkillDirs:[],streamFn});
  const service = createDesktopService({runtime,dataDir,secretService,capture,hotUpdater,
    onRendererReady:() => actions.push('boot'),partnerLoopback:true});
  t.after(async () => {
    await service.close();
    await runtime.close();
    rmSync(dataDir,{recursive:true,force:true});
  });
  const router = registerDesktopRoutes(new IpcRouter(trust),service);
  const invoke = (name,payload={},sender=event) => router.dispatch('crewlink:'+name,sender,payload);
  const tools = createSetupTools(runtime);
  const read = (args,context) => tools.execute(tool,args,{...scope,...context});
  return {runtime,invoke,read,hotUpdater,actions,capture,dataDir};
}

test('U-211 · 界面、IPC 和默认管家共用检查结果，下载、回退与重启仅由独立的界面操作触发', async t => {
  const {invoke,read,actions,capture} = fixture(t);
  await invoke('update:configure',{source:mirror});
  const current = read({appUpdate:'status'}).appUpdate;
  assert.deepEqual(current,{baseVersion,runningVersion:baseVersion,status:'idle'});
  const report = await read({appUpdate:'check'});
  assert.deepEqual(report,{appUpdate:{...current,status:'available',version,size:3800000}});
  assert.equal((await invoke('update:status')).source,mirror);
  assert.equal((await invoke('update:status')).version,version);
  assert.deepEqual(actions,['configure','check']);
  await invoke('update:download',{version});
  assert.equal(read({appUpdate:'status'}).appUpdate.status,'ready');
  capture.busy = true;
  await assert.rejects(invoke('update:restart'),{code:'update/busy'});
  assert.deepEqual(actions,['configure','check',['download',version]]);
  capture.busy = false;
  await invoke('update:restart');
  assert.equal((await invoke('update:rollback')).version,current.baseVersion);
  assert.deepEqual(actions.slice(-2),['restart','rollback']);
  assert.equal((await invoke('update:configure',{source:''})).source,'');
  assert.equal((await invoke('update:check')).status,'available');
});

test('U-211 · 严格校验更新 IPC 身份、来源和参数，异常不泄露下载地址', async t => {
  const {invoke,actions,hotUpdater} = fixture(t);
  for (const action of ['status','check','download','configure','rollback','restart']) {
    await assert.rejects(invoke('update:'+action,{}, {...event,senderFrame:{...frame,parent:frame}}),{code:'ipc/untrusted-sender'});
    await assert.rejects(invoke('update:'+action,{actor:owner}),{code:'ipc/invalid-payload'});
  }
  for (const source of ['file:///tmp/local','http://insecure.test','https://u:p@mirror.test/a',123,'https://a.test/'+'a'.repeat(2048)])
    await assert.rejects(invoke('update:configure',{source}),{code:'ipc/invalid-payload'});
  for (const payload of [{},{version:'../1.0.0'},{version,url:mirror},{version,signature:'forged'},{version,force:true}])
    await assert.rejects(invoke('update:download',payload),{code:'ipc/invalid-payload'});
  await assert.rejects(invoke('update:check',{url:mirror}),{code:'ipc/invalid-payload'});
  assert.deepEqual(actions,[]);
  hotUpdater.check = () => { throw Error('sensitive '+mirror); };
  await assert.rejects(invoke('update:check'),{code:'desktop/operation-failed',message:'desktop/operation-failed'});
});

test('U-211 · 启动成功回执仅来自可信主页首次成功构造的启动快照', async t => {
  const {runtime,invoke,actions} = fixture(t);
  await invoke('update:status');
  await assert.rejects(invoke('runtime:bootstrap',{}, {...event,senderFrame:{...frame,parent:frame}}),{code:'ipc/untrusted-sender'});
  const broken = t.mock.method(runtime.workspaceStore,'listJoinedLinks',() => { throw Error('startup failed'); });
  await assert.rejects(invoke('runtime:bootstrap'),{code:'desktop/operation-failed'});
  broken.mock.restore();
  assert.deepEqual(actions,[]);
  await invoke('runtime:bootstrap');
  await invoke('runtime:bootstrap');
  assert.deepEqual(actions,['boot']);
});

test('U-211 · 普通员工、群聊、外部来源、撤权和越权参数不能经管家检查或操作更新', async t => {
  const {runtime,read,actions,hotUpdater} = fixture(t);
  for (const context of [{employeeId:'writer',roomId:'private:local-owner:owner:writer'},{projectId:'group'},
    {roomId:'group'},{external:true},{foreignSource:true},{delegated:true},{inbox:{}},{readPublicMaterial:true}])
    assert.throws(() => read({appUpdate:'check'},context),{code:'auth/setup-denied'});
  assert.throws(() => read({appUpdate:'check'},{actor:{kind:'local-employee',callerId:'runtime',employeeId:'steward'}}),
    {code:'auth/local-owner-required'});
  for (const args of [{appUpdate:'check',source:mirror},{appUpdate:'restart'},{appUpdate:'rollback'},{appUpdate:'download'},
    {appUpdate:'configure'},{appUpdate:'check',includeMcp:true}])
    assert.throws(() => read(args),{code:'setup/invalid-arguments'});
  assert.deepEqual(actions,[]);
  const pending = Promise.withResolvers();
  hotUpdater.check = () => pending.promise;
  const result = read({appUpdate:'check'});
  runtime.skillRegistry.save({id:'crewlink-setup',enabled:false},owner);
  pending.resolve(hotUpdater.status());
  await assert.rejects(result,{code:'auth/setup-denied'});
  assert.throws(() => read({appUpdate:'status'}),{code:'auth/setup-denied'});
});

test('U-211 · 真实管家工具回合只收到状态字段，界面可回读检查结果', async t => {
  const requests = [];
  const {runtime,invoke,actions} = fixture(t,(model,request) => {
    requests.push(structuredClone(request));
    const first = requests.length === 1;
    const message = {role:'assistant',model:model.id,api:model.api,provider:model.provider,timestamp:Date.now(),
      usage:{input:100,output:50,cacheRead:0,cacheWrite:0,totalTokens:150,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
      stopReason:first?'toolUse':'stop',content:[first?{type:'toolCall',name:tool,id:'check',arguments:{appUpdate:'check'}}
        :{type:'text',text:'已检查更新'}]};
    const output = new AssistantMessageEventStream();
    queueMicrotask(() => {
      output.push({type:'start',partial:message});
      output.push({type:'done',reason:message.stopReason,message});
    });
    return output;
  });
  const store = runtime.workspaceStore;
  const account = store.saveProviderAccount({vendor:'magpie',manualModels:['worker'],contextWindow:128000},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'worker',reasoningEffort:'off'},owner);
  await invoke('update:configure',{source:mirror});
  assert.equal((await runtime.engine.startRun({text:'帮我检查 CrewLink 更新。'},owner).completion).status,'committed');
  const result = requests[1].messages.find(message => message.role === 'toolResult' && message.toolName === tool);
  assert.equal(JSON.parse(result.content[0].text).appUpdate.version,version);
  assert.doesNotMatch(JSON.stringify(result),/mirror\.example|fullInstallUrl|发布摘要不进入模型/);
  assert.equal((await invoke('update:status')).version,version);
  assert.deepEqual(actions,['configure','check']);
});

test('U-211 · 设置写入镜像，管家只向已保存源验签检查，重建更新器保留地址', async t => {
  const {publicKey,privateKey} = generateKeyPairSync('ed25519');
  const calls = [];
  const metadata = {version,baseAbi:'test-v1',minBaseVersion:baseVersion,sha256:'0'.repeat(64),size:123456,
    summary:'签名摘要不进入管家上下文',url:'https://cdn.example.test/business.gz',fullInstallUrl:'https://cdn.example.test/full'};
  const signature = sign(null,canonicalPayload(metadata),privateKey).toString('base64');
  const makeUpdater = userData => createHotUpdater({userData,baseVersion,baseAbi:metadata.baseAbi,publicKey,
    fetchFn:async url => { calls.push(url); return Response.json({...metadata,signature}); }});
  const {invoke,read,dataDir} = fixture(t,undefined,makeUpdater);
  assert.equal((await invoke('update:configure',{source:mirror})).source,mirror);
  assert.equal(makeUpdater(dataDir).status().source,mirror);
  assert.equal(read({appUpdate:'status'}).appUpdate.status,'idle');
  assert.deepEqual(calls,[]);
  const report = await read({appUpdate:'check'});
  assert.equal(report.appUpdate.status,'available');
  assert.doesNotMatch(JSON.stringify(report),/https:|签名摘要/);
  const current = await invoke('update:status');
  assert.equal(current.version,report.appUpdate.version);
  assert.equal(current.summary,metadata.summary);
  assert.deepEqual(calls,[mirror]);
  await invoke('update:configure',{source:''});
  assert.equal(makeUpdater(dataDir).status().source,'');
});
