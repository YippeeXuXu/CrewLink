// npm run build:hot-update -- --keygen --key-file /outside/release.pem
// Pin release.pem.pub via CREWLINK_UPDATE_PUBLIC_KEY_FILE when building each base.
// Build on the native target with --version X.Y.Z --min-base-version X.Y.Z --key-file /outside/release.pem.
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { canonicalPayload, isUpdateVersion, sha256, unpackUpdate, verifyManifest } from '../packages/runtime/hot-updater.mjs';

const root = realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root,'package.json')));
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
  url,fullInstallUrl='https://github.com/YippeeXuXu/CrewLink/releases/latest',otherTarget} = {}) {
  if (!isUpdateVersion(version) || !isUpdateVersion(minBaseVersion)) throw Error('请使用有效的版本号');
  const pem = keyFile ? readFileSync(outside(realpathSync(keyFile))) : process.env.CREWLINK_UPDATE_PRIVATE_KEY;
  if (!pem) throw Error('请指定 --key-file 或 CREWLINK_UPDATE_PRIVATE_KEY');
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('需要 Ed25519 私钥');
  // Only public build inputs reach Vite and the bytecode compiler.
  delete process.env.CREWLINK_UPDATE_PRIVATE_KEY;
  const { baseAbi, hotBusinessFiles } = await import('./protect-release.mjs');
  const files = await withRenderer(hotBusinessFiles);
  const bytes = gzipSync(JSON.stringify([...files].map(([name,data]) => [name,data.toString('base64')])));
  const filename = 'crewlink-'+version+'-'+process.platform+'-'+process.arch+'.gz';
  const manifest = {version,baseAbi:baseAbi(),minBaseVersion,summary,fullInstallUrl,
    url:url ?? 'https://github.com/YippeeXuXu/CrewLink/releases/download/v'+version+'/'+filename,
    sha256:sha256(bytes),size:bytes.length};
  manifest.signature = sign(null,canonicalPayload(manifest),key).toString('base64');
  verifyManifest(manifest,key);
  unpackUpdate(bytes,manifest);
  let document = manifest;
  if (otherTarget) {
    const other = verifyManifest(JSON.parse(readFileSync(otherTarget)),key);
    if (other.version !== version || other.baseAbi === manifest.baseAbi) throw Error('合并时需要同版本、不同底座的签名清单');
    document = {targets:[manifest,other]};
  }
  mkdirSync(outDir,{recursive:true});
  writeFileSync(join(outDir,filename),bytes);
  writeFileSync(join(outDir,filename+'.sha256'),manifest.sha256+'  '+filename+'\n');
  writeFileSync(join(outDir,'update-manifest.json'),JSON.stringify(document,null,2)+'\n');
  return {filename,manifest};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const str = {type:'string'};
  const {values:v} = parseArgs({options:{keygen:{type:'boolean'},'key-file':str,version:str,'min-base-version':str,
    summary:str,'out-dir':str,url:str,'full-install-url':str,'other-target':str}});
  if (v.keygen) keygen(v['key-file']);
  else {
    const {filename,manifest} = await buildHotUpdate({keyFile:v['key-file'],version:v.version,minBaseVersion:v['min-base-version'],
      summary:v.summary,outDir:v['out-dir'] && resolve(v['out-dir']),url:v.url,fullInstallUrl:v['full-install-url'],otherTarget:v['other-target']});
    console.log(filename,manifest.size,'bytes',manifest.sha256,manifest.baseAbi);
  }
}
