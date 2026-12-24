// npm run build:hot-update -- --keygen --key-file /outside/release.pem
// Pin release.pem.pub via CREWLINK_UPDATE_PUBLIC_KEY_FILE when building each base.
// Build on the native target with --version X.Y.Z --min-base-version X.Y.Z --key-file /outside/release.pem.
// Or run --prepare --target win32-x64 on Windows without a key. On the signer,
// use --target win32-x64 --native-package <gz> --native-sha256 <trusted CI log digest>
// and --other-target <signed Mac manifest>. Never relabel another platform's V8 cache.
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { canonicalPayload, isUpdateVersion, MAX_PACKAGE, sha256, unpackUpdate, verifyManifest } from '../packages/runtime/hot-updater.mjs';

const root = realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root,'package.json')));
const host = process.platform+'-'+process.arch;
function outside(file) {
  const rel = relative(root,file);
  if (!isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..') throw Error('签名私钥必须位于仓库之外');
  return file;
}
export function keygen(file) {
  if (!file || !isAbsolute(file)) throw Error('请用 --key-file 指定仓库外的绝对路径');
  outside(join(realpathSync(dirname(file)),file.split(/[\\/]/).at(-1)));
  const {privateKey,publicKey} = generateKeyPairSync('ed25519');
  writeFileSync(file,privateKey.export({format:'pem',type:'pkcs8'}),{flag:'wx',mode:0o600});
  writeFileSync(file+'.pub',publicKey.export({format:'pem',type:'spki'}),{flag:'wx',mode:0o644});
}
// An independent output avoids emptying dist/renderer while a full release is being sealed.
export async function withRenderer(consume) {
  const { build } = await import('vite');
  const renderer = mkdtempSync(join(tmpdir(),'crewlink-renderer-'));
  try {
    await build({root,logLevel:'warn',build:{outDir:renderer,emptyOutDir:true}});
    return await consume(renderer);
  } finally { rmSync(renderer,{recursive:true,force:true}); }
}

// First updater-capable base. Bumping the business package alone must not raise this floor.
export async function buildHotUpdate({keyFile,version=pkg.version,minBaseVersion='0.4.0-preview.3',summary='',outDir=join(root,'dist','hot-update'),
  url,fullInstallUrl='https://github.com/YippeeXuXu/CrewLink/releases/latest',otherTarget,
  target=host,baseAbi:expectedAbi,prepare=false,nativePackage,nativeSha256} = {}) {
  if (!isUpdateVersion(version) || !isUpdateVersion(minBaseVersion)) throw Error('请使用有效的版本号');
  if (![host,'darwin-arm64','win32-x64'].includes(target)) throw Error('不支持的 --target');
  if (prepare && (keyFile || otherTarget || nativePackage)) throw Error('--prepare 仅生成本机未签名包');
  if (target !== host && !nativePackage) throw Error('跨平台签名需要目标机 --prepare 生成的 --native-package');
  if (nativePackage ? !/^[a-f0-9]{64}$/.test(nativeSha256) : nativeSha256 !== undefined)
    throw Error('请同时提供 --native-package 和可信构建日志中的 --native-sha256');
  // Only public build inputs reach Vite and the bytecode compiler.
  const envKey = process.env.CREWLINK_UPDATE_PRIVATE_KEY;
  delete process.env.CREWLINK_UPDATE_PRIVATE_KEY;
  const { baseAbi, hotBusinessFiles } = await import('./protect-release.mjs');
  const abi = baseAbi(target);
  if (expectedAbi !== undefined && expectedAbi !== abi) throw Error('--base-abi 与目标平台或当前底座不匹配，预期 '+abi);
  let key;
  if (!prepare) {
    const pem = keyFile ? readFileSync(outside(realpathSync(keyFile))) : envKey;
    if (!pem) throw Error('请指定 --key-file 或 CREWLINK_UPDATE_PRIVATE_KEY');
    key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw Error('需要 Ed25519 私钥');
  }
  let bytes;
  if (nativePackage) {
    const stat = statSync(nativePackage);
    if (!stat.isFile() || stat.size > MAX_PACKAGE) throw Error('原生更新包无效或过大');
    bytes = readFileSync(nativePackage);
    if (sha256(bytes) !== nativeSha256) throw Error('原生更新包与构建日志的 SHA-256 不匹配');
  } else {
    const files = await withRenderer(renderer => hotBusinessFiles(renderer,version));
    bytes = gzipSync(JSON.stringify([...files].map(([name,data]) => [name,data.toString('base64')])));
  }
  const filename = 'crewlink-'+version+'-'+target+'.gz';
  const manifest = {version,baseAbi:abi,minBaseVersion,summary,fullInstallUrl,
    url:url ?? 'https://github.com/YippeeXuXu/CrewLink/releases/download/v'+version+'/'+filename,
    sha256:sha256(bytes),size:bytes.length};
  const payload = canonicalPayload(manifest);
  const metadata = JSON.parse(unpackUpdate(bytes,manifest).get('payload.json'));
  if (metadata.baseAbi !== abi || metadata.version !== version) throw Error('原生更新包的平台、底座或版本不匹配');
  let document = manifest;
  if (!prepare) {
    manifest.signature = sign(null,payload,key).toString('base64');
    verifyManifest(manifest,key);
  }
  if (otherTarget) {
    const other = verifyManifest(JSON.parse(readFileSync(otherTarget)),key);
    if (other.version !== version || other.baseAbi === manifest.baseAbi) throw Error('合并时需要同版本、不同底座的签名清单');
    document = {targets:[manifest,other]};
  }
  mkdirSync(outDir,{recursive:true});
  writeFileSync(join(outDir,filename),bytes);
  writeFileSync(join(outDir,filename+'.sha256'),manifest.sha256+'  '+filename+'\n');
  if (!prepare) writeFileSync(join(outDir,'update-manifest.json'),JSON.stringify(document,null,2)+'\n');
  return {filename,manifest};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const str = {type:'string'};
  const {values:v} = parseArgs({options:{keygen:{type:'boolean'},'key-file':str,version:str,'min-base-version':str,
    summary:str,'out-dir':str,url:str,'full-install-url':str,'other-target':str,target:str,'base-abi':str,
    prepare:{type:'boolean'},'native-package':str,'native-sha256':str}});
  if (v.keygen) keygen(v['key-file']);
  else {
    const {filename,manifest} = await buildHotUpdate({keyFile:v['key-file'],version:v.version,minBaseVersion:v['min-base-version'],
      target:v.target,baseAbi:v['base-abi'],prepare:v.prepare,nativePackage:v['native-package'],nativeSha256:v['native-sha256'],
      summary:v.summary,outDir:v['out-dir'] && resolve(v['out-dir']),url:v.url,fullInstallUrl:v['full-install-url'],otherTarget:v['other-target']});
    console.log(filename,manifest.size,'bytes',manifest.sha256,manifest.baseAbi);
  }
}
