import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { createPackage } from '@electron/asar';
import electron from 'electron';
import { canonicalPayload, compareVersions, createHotUpdater, DEFAULT_UPDATE_SOURCE, isUpdateUrl, MAX_PACKAGE,
  sha256, unpackUpdate, verifyManifest } from '../packages/runtime/hot-updater.mjs';
import { buildHotUpdate, keygen } from '../scripts/build-hot-update.mjs';
import { baseAbi } from '../scripts/protect-release.mjs';
import { verifyRelease } from '../scripts/verify-release.mjs';

const baseVersion = JSON.parse(readFileSync('package.json')).version;
const url = 'https://updates.example.org/business.gz', fullInstallUrl = 'https://updates.example.org/download';
const {publicKey,privateKey} = generateKeyPairSync('ed25519');
const version = '1.2.0';
const files = ['payload.json','main.jsc','skills/assets.json.enc','dist/renderer/index.html',
  'dist/renderer/crewlink-pcm.js','dist/renderer/assets/index.js.enc'].map(name => [name,'YQ==']);
const archive = entries => gzipSync(JSON.stringify(entries));
const bytes = archive(files);
function signed(patch = {},body = bytes) {
  const m = {baseAbi:'abi1',minBaseVersion:baseVersion,version,summary:'测试新版本',url,fullInstallUrl,
    size:body.length,sha256:sha256(body),...patch};
  return {...m,signature:sign(null,canonicalPayload(m),privateKey).toString('base64')};
}
function scratch(t) {
  const dir = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'crewlink-hot-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function fixture(t) {
  const userData = scratch(t);
  const stateFile = join(userData,'updates/state.json');
  const f = {userData,stateFile,manifest:signed(),body:bytes,calls:[],restarts:0,
    state:() => JSON.parse(readFileSync(stateFile)),
    open:(options={}) => createHotUpdater({userData,baseVersion,baseAbi:'abi1',publicKey,
      relaunch:() => f.restarts++,fetchFn:async (address,init) => {
        f.calls.push(address);
        assert.equal(init.redirect,'manual');
        return address === url ? new Response(f.body) : Response.json(f.manifest);
      },...options}),
  };
  return f;
}
async function stage(updater,expected=version) {
  const available = await updater.check();
  assert.equal(available.status,'available');
  const ready = await updater.download(expected);
  assert.equal(ready.status,'ready',ready.error);
  assert.equal(ready.progress,100);
}

test('U-211 · 真实 CLI 签名、加固 ASAR 与 Electron 字节码启动、渲染、确认、崩溃及恢复内置底座', async t => {
  const dir = scratch(t), key = join(dir,'ephemeral.pem'), out = join(dir,'update');
  const env = {...process.env,CREWLINK_DATA_DIR:dir,CREWLINK_UPDATE_PUBLIC_KEY_FILE:key+'.pub'};
  delete env.CREWLINK_UPDATE_PRIVATE_KEY;
  delete env.CREWLINK_UPDATE_PUBLIC_KEY;
  const cli = (...args) => execFileSync(process.execPath,['scripts/build-hot-update.mjs',...args],{env,stdio:'pipe',timeout:90000});
  cli('--keygen','--key-file',key);
  assert.throws(() => keygen(resolve('package.json')),/仓库之外/);
  cli('--version',version,'--min-base-version',baseVersion,'--key-file',key,'--out-dir',out,'--summary','界面与技能修订');
  const pub = readFileSync(key+'.pub');
  const m = verifyManifest(JSON.parse(readFileSync(join(out,'update-manifest.json'))),pub);
  const filename = new URL(m.url).pathname.split('/').pop(), data = readFileSync(join(out,filename));
  assert.equal(readFileSync(join(out,filename+'.sha256'),'utf8').trim(),sha256(data)+'  '+filename);
  assert.ok(data.length < 8*1024*1024 && data.length > 100000);
  const contents = unpackUpdate(data,m);
  assert.ok(contents.get('main.jsc').length > 100000 && contents.get('skills/assets.json.enc').length > 10000);
  assert.doesNotMatch([...contents.keys()].join(' '),/\.onnx|\.sqlite|node_modules|models\/|Electron|preload|\.pem|\.mjs/);
  t.diagnostic('签名业务包 '+data.length+' bytes · '+contents.size+' 个文件');
  const config = {userData:dir,baseVersion,baseAbi:m.baseAbi,publicKey:pub,
    fetchFn:async address => address === m.url ? new Response(data) : Response.json(m)};
  await stage(createHotUpdater(config));
  const staged = createHotUpdater(config);
  assert.deepEqual(staged.beginBoot().get('main.jsc'),contents.get('main.jsc'));
  staged.confirmBoot();
  if (!['darwin','win32'].includes(process.platform)) return;
  const app = join(dir,'base'), resources = join(dir,'resources'), external = join(resources,'app.asar.unpacked');
  // Use a fresh process to pin only this test's public key, even when the test runner has a release environment.
  execFileSync(process.execPath,['--input-type=module','-e',
    "import {protect} from './scripts/protect-release.mjs';import {withRenderer} from './scripts/build-hot-update.mjs';await withRenderer(dir=>protect(process.argv[1],process.argv[2],false,dir));",app,external],{env,stdio:'pipe',timeout:90000});
  for (const name of ['LICENSE','NOTICE']) cpSync(name,join(app,name));
  writeFileSync(join(app,'package.json'),JSON.stringify({main:'main.cjs',version:baseVersion,license:JSON.parse(readFileSync('package.json')).license}));
  await createPackage(app,join(resources,'app.asar'));
  verifyRelease(resources);
  symlinkSync(resolve('node_modules'),join(external,'node_modules'),'junction');
  const boot = (expected,mode) => {
    const child = spawnSync(electron,['tests/helpers/hot-boot.cjs',join(resources,'app.asar/main.cjs'),baseVersion,expected,mode],
      {env:{...env,ELECTRON_RUN_AS_NODE:'1'},timeout:30000,encoding:'utf8'});
    assert.equal(child.status,mode === 'crash' ? 73 : 0,child.stderr+child.stdout);
  };
  boot(version,'confirm');
  boot(version,'crash');
  boot(baseVersion,'confirm');
  assert.match(createHotUpdater(config).status().rollbackReason,/启动未完成/);
});

test('热更新 CLI · 在原生 Electron 准备无私钥业务包，签名时拒绝改标平台、修改版本或替换内容', async t => {
  const dir = scratch(t), keyFile = join(dir,'release.pem'), out = join(dir,'unsigned');
  const target = process.platform+'-'+process.arch;
  const other = target === 'win32-x64' ? 'darwin-arm64' : 'win32-x64';
  const env = {...process.env,CREWLINK_DATA_DIR:dir};
  delete env.CREWLINK_UPDATE_PRIVATE_KEY;
  const cli = (...args) => execFileSync(process.execPath,['scripts/build-hot-update.mjs',...args],
    {env,stdio:'pipe',timeout:90000,encoding:'utf8'});
  const log = cli('--prepare','--target',target,'--base-abi',baseAbi(),'--out-dir',out);
  const filename = 'crewlink-'+baseVersion+'-'+target+'.gz', nativePackage = join(out,filename);
  const body = readFileSync(nativePackage), nativeSha256 = sha256(body);
  assert.ok(log.includes(nativeSha256) && log.includes(baseAbi()));
  assert.ok(!existsSync(join(out,'update-manifest.json')));
  keygen(keyFile);
  const args = {keyFile,outDir:dir,nativePackage,nativeSha256};
  await assert.rejects(buildHotUpdate({target:other,keyFile,outDir:dir}),/--native-package/);
  await assert.rejects(buildHotUpdate({...args,target:'win32-arm64'}),/--target/);
  await assert.rejects(buildHotUpdate({...args,baseAbi:baseAbi(other)}),/--base-abi/);
  await assert.rejects(buildHotUpdate({...args,nativeSha256:undefined}),/--native-sha256/);
  await assert.rejects(buildHotUpdate({...args,nativeSha256:'0'.repeat(64)}),/SHA-256/);
  await assert.rejects(buildHotUpdate({...args,target:other}),/平台、底座或版本/);
  await assert.rejects(buildHotUpdate({...args,version:'99.99.99'}),/平台、底座或版本/);
  assert.ok(!existsSync(join(dir,'update-manifest.json')));
  cli('--target',target,'--native-package',nativePackage,'--native-sha256',nativeSha256,
    '--key-file',keyFile,'--out-dir',dir);
  const m = verifyManifest(JSON.parse(readFileSync(join(dir,'update-manifest.json'))),readFileSync(keyFile+'.pub'));
  assert.equal(m.baseAbi,baseAbi());
  assert.deepEqual(readFileSync(join(dir,filename)),body);
});

test('双端清单 · 使用模拟平台包验证签名合并、1.0.0 底座精确选包、下载和启动复验', async t => {
  const dir = scratch(t), keyFile = join(dir,'release.pem'), otherTarget = join(dir,'update-manifest.json');
  keygen(keyFile);
  const targets = ['darwin-arm64','win32-x64'], bodies = new Map();
  for (const target of targets) {
    const abi = baseAbi(target);
    assert.match(abi,new RegExp('^v1-'+target+'-electron-[0-9.]+-[a-f0-9]{24}$'));
    // Fixtures exercise packaging and selection only. No foreign bytecode is executed here.
    const metadata = Buffer.from(JSON.stringify({baseAbi:abi,version:'1.0.1'})).toString('base64');
    const body = archive([['payload.json',metadata],...files.slice(1)]);
    const nativePackage = join(dir,target+'.gz');
    writeFileSync(nativePackage,body);
    const {filename,manifest} = await buildHotUpdate({keyFile,target,baseAbi:abi,version:'1.0.1',minBaseVersion:'1.0.0',
      nativePackage,nativeSha256:sha256(body),outDir:dir,otherTarget:bodies.size ? otherTarget : undefined});
    assert.equal(filename,'crewlink-1.0.1-'+target+'.gz');
    assert.ok(manifest.url.endsWith('/'+filename));
    bodies.set(manifest.url,readFileSync(join(dir,filename)));
  }
  const document = JSON.parse(readFileSync(otherTarget)), pub = readFileSync(keyFile+'.pub');
  assert.equal(document.targets.length,2);
  for (const target of targets) {
    const abi = baseAbi(target), calls = [];
    const config = {baseVersion:'1.0.0',userData:scratch(t),baseAbi:abi,publicKey:pub,
      fetchFn:async address => {
        if (address === DEFAULT_UPDATE_SOURCE) return Response.json(document);
        calls.push(address);
        return new Response(bodies.get(address));
      }};
    await stage(createHotUpdater(config),'1.0.1');
    assert.equal(calls.length,1);
    assert.ok(calls[0].endsWith('/crewlink-1.0.1-'+target+'.gz'));
    assert.equal(JSON.parse(createHotUpdater(config).beginBoot().get('payload.json')).baseAbi,abi);
    const wrong = createHotUpdater({...config,userData:scratch(t),baseAbi:abi+'-incompatible'});
    assert.equal((await wrong.check()).status,'requires_full_install');
  }
});

test('U-211 · 正常切换不打断工作，新版未确认回到上个已确认版，手动回退不自动重启', async t => {
  const f = fixture(t), initial = f.open();
  assert.equal(initial.status().defaultSource,DEFAULT_UPDATE_SOURCE);
  initial.restart();
  await stage(initial);
  assert.equal(initial.status().runningVersion,baseVersion);
  assert.equal(f.restarts,0);
  initial.restart();
  assert.equal(f.restarts,1);
  const first = f.open();
  assert.ok(first.beginBoot());
  assert.deepEqual(f.state().pendingBoot,{version,attempts:1});
  first.confirmBoot();
  assert.ok(!f.state().pendingBoot);
  f.manifest = signed({version:'1.3.0'});
  await stage(first,'1.3.0');
  assert.ok(f.open().beginBoot());
  const previous = f.open();
  assert.ok(previous.beginBoot());
  assert.equal(previous.status().runningVersion,version);
  assert.match(previous.status().rollbackReason,/自动回退/);
  previous.confirmBoot();
  assert.equal(previous.rollback().version,baseVersion);
  assert.equal(f.restarts,1);
  assert.equal(f.open().beginBoot(),null);
  assert.equal(f.open().status().runningVersion,baseVersion);
});

test('U-211 · 清单签名、错误公钥、篡改摘要和包字节均无法激活', async t => {
  const f = fixture(t);
  for (const patch of [{summary:'修改摘要'},{version:'2.0.0'},{sha256:'1'.repeat(64)},{url:fullInstallUrl},
    {signature:'forged'},{newField:'unsigned'},{url:'http://insecure.test'},{fullInstallUrl:'file:///etc/passwd'}]) {
    f.manifest = {...signed(),...patch};
    assert.equal((await f.open().check()).status,'error');
  }
  f.manifest = signed();
  for (const key of [null,'broken',generateKeyPairSync('ed25519').publicKey])
    assert.match((await f.open({publicKey:key}).check()).error,/公钥|签名/);
  f.body = Buffer.from(bytes); f.body[10] ^= 1;
  const updater = f.open();
  await updater.check();
  assert.match((await updater.download(version)).error,/SHA-256/);
  assert.ok(!existsSync(f.stateFile));
});

test('U-211 · 来源、跳转、声明长度及实际流大小均受限，安全跳转可用', async t => {
  const f = fixture(t);
  for (const link of ['http://host/','file:///etc/passwd','https://u:p@host','https:///host','https://a\\b',' https://a'])
    assert.ok(!isUpdateUrl(link));
  assert.equal(f.open().configure('http://mirror').status,'error');
  for (const bad of ['http://a.test','file:///bad']) {
    let calls = 0;
    const u = f.open({fetchFn:async () => { calls++; return Response.redirect(bad); }});
    assert.match((await u.check()).error,/HTTPS/);
    assert.equal(calls,1);
    const v = f.open({fetchFn:async address => address === url ? Response.redirect(bad) : Response.json(f.manifest)});
    await v.check();
    assert.match((await v.download(version)).error,/HTTPS/);
  }
  for (const response of [new Response('x',{headers:{'content-length':MAX_PACKAGE+1}}),new Response(Buffer.alloc(65537))])
    assert.match((await f.open({fetchFn:async () => response}).check()).error,/大小/);
  assert.throws(() => signed({size:MAX_PACKAGE+1}),/大小/);
  const good = f.open({fetchFn:async address => address === DEFAULT_UPDATE_SOURCE ? Response.redirect(fullInstallUrl) : Response.json(f.manifest)});
  assert.equal((await good.check()).status,'available');
  assert.ok(!existsSync(f.stateFile));
});

test('U-211 · 兼容的预览底座可升至正式版，正式版不接受旧预览包降级', async t => {
  const preview = '0.4.0-preview.3';
  const f = fixture(t);
  f.manifest = signed({version:baseVersion,minBaseVersion:preview});
  await stage(f.open({baseVersion:preview}),baseVersion);
  const upgraded = f.open({baseVersion:preview});
  upgraded.beginBoot();
  upgraded.confirmBoot();
  assert.equal(upgraded.status().runningVersion,baseVersion);
  f.manifest = signed({version:preview,minBaseVersion:preview});
  assert.equal((await upgraded.check()).status,'up_to_date');
  assert.equal((await upgraded.download(preview)).status,'error');
  assert.equal(f.state().active,baseVersion);
});

test('U-211 · 只接收签名且兼容的新版本，预发布排序和多平台选择', async t => {
  const f = fixture(t);
  for (const patch of [{baseAbi:'wrong-platform'},{minBaseVersion:'2.0.0'}]) {
    f.manifest = signed(patch);
    const updater = f.open(), result = await updater.check();
    assert.equal(result.status,'requires_full_install');
    assert.equal(result.fullInstallUrl,fullInstallUrl);
    assert.equal((await updater.download(version)).status,'error');
  }
  assert.ok(!existsSync(f.stateFile));
  assert.ok(compareVersions('1.0.0-preview.10','1.0.0-preview.9')>0);
  assert.ok(compareVersions('1.0.0','1.0.0-rc.1')>0);
  f.manifest = signed({version:baseVersion});
  assert.equal((await f.open().check()).status,'up_to_date');
  f.manifest = {targets:[signed({baseAbi:'other'}),signed()]};
  await stage(f.open());
  const changed = f.open({baseAbi:'other'});
  assert.equal(changed.beginBoot(),null);
  assert.match(changed.status().rollbackReason,/不兼容/);
});

test('U-211 · 已签名恶意包的绝对路径、穿越、链接、类型扩展与重复文件被拒绝', async t => {
  const f = fixture(t);
  for (const extra of [['../outside','YQ=='],['C:\\outside','YQ=='],['/tmp/file','YQ=='],['dist/renderer/assets/../x.js.enc','YQ=='],
    {type:'symlink',name:'main.jsc',target:'../outside'},['main.jsc','YQ==',{type:'hardlink'}],['main.jsc','YQ==']]) {
    f.body = archive([extra,...files]);
    f.manifest = signed({},f.body);
    const u = f.open();
    assert.equal((await u.check()).status,'available');
    assert.equal((await u.download(version)).status,'error');
    assert.ok(!existsSync(f.stateFile));
  }
});

test('U-211 · 落盘后被替换的清单、包、符号链接、硬链接和目录不能进入引导',async t => {
  for (const kind of ['manifest','bytes','symlink','hardlink','directory']) {
    const f = fixture(t), dir = join(f.userData,'updates/versions',version);
    if (kind === 'directory') {
      mkdirSync(join(f.userData,'updates'));
      symlinkSync(f.userData,join(f.userData,'updates/versions'),'junction');
      const u = f.open(); await u.check();
      assert.equal((await u.download(version)).status,'error');
      assert.ok(!existsSync(join(f.userData,version)));
      continue;
    }
    await stage(f.open());
    const file = join(dir,'business.gz'), target = join(f.userData,'outside');
    if (kind === 'manifest') writeFileSync(join(dir,'update-manifest.json'),JSON.stringify({...signed(),summary:'forged'}));
    else if (kind === 'bytes') writeFileSync(file,'corrupt');
    else {
      writeFileSync(target,bytes); rmSync(file);
      if (kind === 'symlink') symlinkSync(target,file);
      else linkSync(target,file);
    }
    const boot = f.open();
    assert.equal(boot.beginBoot(),null);
    assert.match(boot.status().rollbackReason,/自动回退/);
  }
});

test('U-211 · 流式进度、并发检查、断流、重试与原子状态切换', async t => {
  const f = fixture(t);
  const sqlite = join(f.userData,'workspace.sqlite');
  writeFileSync(sqlite,'untouched');
  let controller;
  const updater = f.open({fetchFn:async address => address === url
    ? new Response(new ReadableStream({start(stream) { controller = stream; }})) : Response.json(f.manifest)});
  updater.configure('https://mirror.test/update');
  const before = readFileSync(f.stateFile);
  await updater.check();
  const download = updater.download(version);
  controller.enqueue(bytes.subarray(0,20));
  await new Promise(setImmediate);
  assert.ok(updater.status().progress > 0 && updater.status().progress < 100);
  assert.equal((await updater.check()).status,'downloading');
  assert.equal(updater.configure('').source,'https://mirror.test/update');
  controller.error(Error('network reset'));
  assert.equal((await download).status,'error');
  assert.deepEqual(readFileSync(f.stateFile),before);
  await stage(f.open());
  assert.equal(f.state().active,version);
  const retry = f.open();
  retry.beginBoot();
  assert.equal(f.open().beginBoot(),null);
  await stage(f.open());
  assert.equal(readFileSync(sqlite,'utf8'),'untouched');
});
