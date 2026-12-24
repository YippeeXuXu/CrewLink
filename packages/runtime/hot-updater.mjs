// The trust anchor, loader and ABI live in the immutable base. Nothing under userData is required/imported.
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { mkdirSync, lstatSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const DEFAULT_UPDATE_SOURCE = 'https://github.com/YippeeXuXu/CrewLink/releases/latest/download/update-manifest.json';
export const MAX_PACKAGE = 64 * 1024 * 1024;
const MAX_MANIFEST = 64 * 1024;
class UpdateError extends Error {}
function requireValid(ok, message = '更新清单格式无效') {
  if (!ok) throw new UpdateError(message);
}
export function isUpdateUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/[^/]/i.test(value) || /[\\\s\x00-\x1f\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !url.hash;
  } catch { return false; }
}
export function isUpdateVersion(v) {
  return typeof v === 'string' && v.length <= 80 &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/.test(v) &&
    !v.split(/[-.]/).some(x => /^0\d/.test(x));
}
export function compareVersions(a,b) {
  requireValid(isUpdateVersion(a) && isUpdateVersion(b));
  const parts = v => v.replace('-', '.').split('.');
  const left = parts(a), right = parts(b);
  for (let i=0; i<Math.max(left.length,right.length); i++) {
    const x = left[i], y = right[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return (x === undefined ? 1 : -1) * (i === 3 ? 1 : -1);
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx !== ny) return nx ? -1 : 1;
    return (nx ? BigInt(x) < BigInt(y) : x < y) ? -1 : 1;
  }
  return 0;
}
export const sha256 = data => createHash('sha256').update(data).digest('hex');
const fields = ['baseAbi','fullInstallUrl','minBaseVersion','sha256','size','summary','url','version'];
export function canonicalPayload(manifest) {
  requireValid(manifest && typeof manifest === 'object' && Object.keys(manifest).every(k => fields.includes(k) || k === 'signature'));
  requireValid(isUpdateVersion(manifest.version) && isUpdateVersion(manifest.minBaseVersion) &&
    typeof manifest.baseAbi === 'string' && /^[\w.-]{1,160}$/.test(manifest.baseAbi) &&
    typeof manifest.summary === 'string' && manifest.summary.length <= 2048 &&
    typeof manifest.sha256 === 'string' && /^[a-f0-9]{64}$/.test(manifest.sha256));
  requireValid(isUpdateUrl(manifest.url) && isUpdateUrl(manifest.fullInstallUrl), '更新链接必须使用 HTTPS');
  requireValid(Number.isSafeInteger(manifest.size) && manifest.size > 0 && manifest.size <= MAX_PACKAGE, '更新包大小超出限制');
  return Buffer.from(JSON.stringify(Object.fromEntries(fields.map(k => [k,manifest[k]]))));
}
export function verifyManifest(manifest, publicKey) {
  const payload = canonicalPayload(manifest);
  let key;
  try { key = publicKey?.type === 'public' ? publicKey : createPublicKey(publicKey); } catch {}
  requireValid(key?.asymmetricKeyType === 'ed25519', '当前底座未配置有效的更新公钥');
  requireValid(typeof manifest.signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(manifest.signature) &&
    verify(null, payload, key, Buffer.from(manifest.signature,'base64')), '更新清单签名验证失败');
  return manifest;
}

// This format only represents regular files. Never extract a general-purpose archive or resolve its paths.
export function unpackUpdate(bytes, manifest) {
  requireValid(bytes.length === manifest.size && sha256(bytes) === manifest.sha256, '更新包 SHA-256 或体积校验失败');
  const entries = JSON.parse(gunzipSync(bytes,{maxOutputLength:96*1024*1024}).toString('utf8'));
  requireValid(Array.isArray(entries) && entries.length <= 512, '更新包格式无效');
  const files = new Map(), seen = new Set();
  for (const entry of entries) {
    requireValid(Array.isArray(entry) && entry.length === 2, '更新包只允许普通文件');
    const [name,body] = entry;
    requireValid(typeof name === 'string' && name.length <= 200 && !name.includes('..') && !seen.has(name.toLowerCase()) &&
      /^(?:main\.jsc|payload\.json|skills\/assets\.json\.enc|dist\/renderer\/(?:index\.html|crewlink-pcm\.js|assets\/[\w-][\w.-]*\.(?:css|js\.enc)))$/.test(name),
    '更新包含不安全的路径或重复文件');
    requireValid(typeof body === 'string' && body.length > 0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(body),'更新包文件格式无效');
    seen.add(name.toLowerCase());
    files.set(name,Buffer.from(body,'base64'));
  }
  for (const name of ['main.jsc','payload.json','skills/assets.json.enc','dist/renderer/index.html','dist/renderer/crewlink-pcm.js'])
    requireValid(files.has(name),'更新包缺少业务文件');
  requireValid([...files.keys()].some(name => name.endsWith('.js.enc')), '更新包缺少界面文件');
  return files;
}

async function receive(fetchFn, url, limit, progress) {
  const signal = AbortSignal.timeout(progress ? 120000 : 20000);
  for (let hop=0; hop<=5; hop++) {
    requireValid(isUpdateUrl(url), '更新链接必须使用 HTTPS');
    const response = await fetchFn(url, {redirect:'manual',credentials:'omit',cache:'no-store',signal});
    if (response.redirected || (response.url && !isUpdateUrl(response.url))) {
      await response.body?.cancel();
      throw new UpdateError('更新重定向不安全');
    }
    if ([301,302,303,307,308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      requireValid(location,'更新重定向无效');
      url = new URL(location,url).href;
      continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw new UpdateError(response.ok ? '更新内容超出大小限制' : '无法获取更新，请检查更新源');
    }
    let length = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      requireValid(length <= limit,'更新内容超出大小限制');
      chunks.push(chunk);
      progress?.(Math.min(99,Math.floor(length*100/limit)));
    }
    return Buffer.concat(chunks,length);
  }
  throw new UpdateError('更新重定向次数过多');
}

function directory(path, create = false) {
  if (create && !lstatSync(path,{throwIfNoEntry:false})) mkdirSync(path,{mode:0o700});
  requireValid(lstatSync(path).isDirectory(),'更新目录不安全');
  return path;
}
function readLocal(path, limit) {
  const info = lstatSync(path);
  requireValid(info.isFile() && info.nlink === 1 && info.size <= limit,'本地更新文件不安全');
  return readFileSync(path);
}
const writeNew = (path, data) => writeFileSync(path,data,{flag:'wx',mode:0o600,flush:true});
const bootFailure = '上次启动未完成，已自动回退';
const invalidPackage = '增量包损坏或与底座不兼容，已自动回退';

export function createHotUpdater({userData,baseVersion,baseAbi,publicKey,fetchFn = globalThis.fetch,relaunch}) {
  const root = join(userData,'updates'), stateFile = join(root,'state.json'), versions = join(root,'versions');
  let runningVersion = baseVersion, state = {source:''}, view = {status:'idle'}, candidate;
  const status = () => ({baseVersion,runningVersion,source:state.source,defaultSource:DEFAULT_UPDATE_SOURCE,
    rollbackReason:state.rollbackReason,...view});
  const show = next => { view = next; return status(); };
  const failure = error => show({status:'error',error:error instanceof UpdateError ? error.message : '更新失败，请检查网络和存储空间后重试'});
  const busy = () => ['checking','downloading','ready'].includes(view.status);
  const compatible = m => m.baseAbi === baseAbi && compareVersions(m.minBaseVersion,baseVersion) <= 0;
  try {
    if (lstatSync(root,{throwIfNoEntry:false}) && directory(root) && lstatSync(stateFile,{throwIfNoEntry:false})) {
      const saved = JSON.parse(readLocal(stateFile,MAX_MANIFEST));
      requireValid(saved.source === '' || isUpdateUrl(saved.source));
      for (const v of [saved.active,saved.previous]) requireValid(v == null || isUpdateVersion(v));
      requireValid(!saved.pendingBoot || (saved.active && saved.pendingBoot.version === saved.active));
      state = {source:saved.source,active:saved.active,previous:saved.previous,pendingBoot:saved.pendingBoot,
        rollbackReason:[bootFailure,invalidPackage].includes(saved.rollbackReason) ? saved.rollbackReason : undefined};
    }
  } catch { state = {source:'',rollbackReason:invalidPackage}; }
  function commit(next) {
    directory(root,true);
    const tmp = join(root,'.state-'+randomUUID());
    try {
      writeNew(tmp,JSON.stringify(next));
      renameSync(tmp,stateFile);
      state = next;
    } finally { rmSync(tmp,{force:true}); }
  }
  function stage(m,bytes) {
    directory(root,true);
    directory(versions,true);
    const dest = join(versions,m.version), tmp = join(versions,'.stage-'+randomUUID());
    mkdirSync(tmp,{mode:0o700});
    try {
      // Keep the signed representation intact; on every boot, unpack only into authenticated memory.
      writeNew(join(tmp,'update-manifest.json'),JSON.stringify(m));
      writeNew(join(tmp,'business.gz'),bytes);
      if (lstatSync(dest,{throwIfNoEntry:false})) {
        directory(dest);
        requireValid(m.version !== state.active && m.version !== state.previous,'该版本仍在使用');
        // A retry after rollback can replace only our two inactive regular files.
        for (const name of ['business.gz','update-manifest.json']) {
          const path = join(dest,name), info = lstatSync(path,{throwIfNoEntry:false});
          if (!info) continue;
          requireValid(info.isFile() && info.nlink === 1,'已有更新目录不安全');
          rmSync(path);
        }
        rmdirSync(dest);
      }
      renameSync(tmp,dest);
      commit({source:state.source,active:m.version,previous:runningVersion === baseVersion ? null : runningVersion});
    } finally { rmSync(tmp,{recursive:true,force:true}); }
  }
  function load(version) {
    directory(root);
    directory(versions);
    const path = directory(join(versions,version));
    const m = verifyManifest(JSON.parse(readLocal(join(path,'update-manifest.json'),MAX_MANIFEST)),publicKey);
    requireValid(m.version === version && compareVersions(version,baseVersion)>0 && compatible(m));
    return unpackUpdate(readLocal(join(path,'business.gz'),m.size),m);
  }
  function restore(reason) {
    commit({source:state.source,active:state.previous,rollbackReason:reason});
  }
  return {
    status,
    // Called once, before executing any mutable business code. A failed write always fails closed.
    beginBoot() {
      try {
        if (state.pendingBoot) restore(bootFailure);
        while (state.active) {
          let files;
          try { files = load(state.active); }
          catch { restore(invalidPackage); continue; }
          commit({...state,pendingBoot:{version:state.active,attempts:1}});
          runningVersion = state.active;
          return files;
        }
      } catch { state = {source:state.source,rollbackReason:invalidPackage}; }
      return null;
    },
    confirmBoot() {
      if (state.pendingBoot?.version === runningVersion) commit({...state,pendingBoot:undefined});
    },
    configure(source) {
      if (busy()) return status();
      try {
        requireValid(source === '' || isUpdateUrl(source),'请输入有效的 HTTPS 更新源');
        commit({...state,source});
        candidate = undefined;
        return show({status:'idle'});
      } catch (error) { return failure(error); }
    },
    async check() {
      if (busy()) return status();
      show({status:'checking'});
      candidate = undefined;
      try {
        requireValid(publicKey,'当前底座未配置更新公钥');
        const bytes = await receive(fetchFn,state.source || DEFAULT_UPDATE_SOURCE,MAX_MANIFEST);
        let document;
        try { document = JSON.parse(bytes); } catch { throw new UpdateError('更新清单格式无效'); }
        requireValid(document && typeof document === 'object');
        // A single Releases URL may serve independently signed native targets.
        const targets = Array.isArray(document.targets) ? document.targets : [document];
        const nativePrefix = baseAbi.split('-').slice(0,3).join('-')+'-';
        const target = targets.find(item => item?.baseAbi === baseAbi) ??
          targets.find(item => typeof item?.baseAbi === 'string' && item.baseAbi.startsWith(nativePrefix)) ?? targets[0];
        const m = verifyManifest(target,publicKey);
        const detail = {version:m.version,summary:m.summary,size:m.size};
        if (!compatible(m)) return show({...detail,status:'requires_full_install',fullInstallUrl:m.fullInstallUrl});
        if (compareVersions(m.version,runningVersion) <= 0) return show({status:'up_to_date'});
        candidate = m;
        return show({...detail,status:'available'});
      } catch (error) { return failure(error); }
    },
    async download(version) {
      if (busy()) return status();
      try {
        requireValid(candidate && view.status === 'available' && candidate.version === version,'请重新检查更新');
        const m = candidate;
        show({...view,status:'downloading',progress:0});
        const bytes = await receive(fetchFn,m.url,m.size,progress => { view.progress = progress; });
        unpackUpdate(bytes,m);
        stage(m,bytes);
        return show({...view,status:'ready',progress:100});
      } catch (error) { return failure(error); }
    },
    rollback() {
      if (['checking','downloading'].includes(view.status) || runningVersion === baseVersion) return status();
      try {
        commit({source:state.source});
        return show({status:'ready',version:baseVersion});
      } catch (error) { return failure(error); }
    },
    restart() {
      if (view.status === 'ready') relaunch?.();
      return status();
    },
  };
}
