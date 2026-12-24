import { build, transform } from 'esbuild';
import { createCipheriv, createDecipheriv, randomBytes, createHash, createPublicKey } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, cpSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { BUILTIN_SKILL_IDS, BUILTIN_SKILL_RESOURCES, bundledReference, parseSkillContent } from '../packages/runtime/skill-registry.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const pkg = JSON.parse(readFileSync(join(root,'package.json')));
const read = file => readFileSync(join(root,file),'utf8');
const entries = {
  main:'electron/main.mjs', doc:'electron/doc-worker-entry.mjs',
  io:'packages/runtime/file-io-worker.mjs', embed:'packages/memory/embedding-worker.mjs',
  speech:'packages/runtime/meeting-decoder.mjs', compiler:'packages/runtime/capability-transpile.mjs',
};
const assets = {};
for (const key of BUILTIN_SKILL_IDS) {
  const content = read('skills/'+key+'/SKILL.md');
  parseSkillContent(content);
  assets[key] = content;
  for (const resource of BUILTIN_SKILL_RESOURCES[key] ?? []) {
    const body = readFileSync(bundledReference(key, resource), 'utf8');
    if (!body.trim()) throw Error('Empty skill reference '+resource);
    assets[key+'/'+resource] = body;
  }
}
for (const dir of readdirSync(join(root,'skills'), {withFileTypes:true})) {
  if (!dir.name.startsWith('.') && dir.name !== 'THIRD-PARTY-NOTICES.txt' &&
      (!dir.isDirectory() || !BUILTIN_SKILL_IDS.includes(dir.name))) throw Error('Unexpected skill asset '+dir.name);
}
for (const file of readdirSync(join(root,'catalog'))) {
  if (!file.startsWith('.') && file.endsWith('.crewlink-pack')) assets[file] = read('catalog/'+file);
}

// Pin a public key at base build time only. A runtime environment variable or a mirror cannot change trust.
function updateKey() {
  const pem = process.env.CREWLINK_UPDATE_PUBLIC_KEY || (process.env.CREWLINK_UPDATE_PUBLIC_KEY_FILE &&
    readFileSync(process.env.CREWLINK_UPDATE_PUBLIC_KEY_FILE,'utf8'));
  if (!pem) {
    console.warn('No update public key pinned. This base will reject all hot updates.');
    return '';
  }
  if (!pem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) throw Error('Expected a public PEM');
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Expected an Ed25519 public key');
  return key.export({format:'pem',type:'spki'});
}
export function baseAbi(target = process.platform+'-'+process.arch) {
  const lock = JSON.parse(read('package-lock.json')).packages;
  const prod = Object.entries(lock).filter(([id,item]) => id && !item.dev).map(([id,item]) => [id,item.version,item.integrity]);
  const hash = createHash('sha256').update(JSON.stringify(prod));
  for (const file of ['electron/preload.mjs',...Object.values(entries).slice(1)]) hash.update(read(file).replaceAll('\r\n','\n'));
  return ['v1',target,'electron',pkg.devDependencies.electron,hash.digest('hex').slice(0,24)].join('-');
}

function sealed(name, key, data) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(name));
  const body = cipher.update(data);
  cipher.final();
  const tag = cipher.getAuthTag();

  const start = performance.now();
  const decipher = createDecipheriv('aes-256-gcm',key,iv);
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(tag);
  const plain = decipher.update(body);
  decipher.final();
  const duration = performance.now()-start;
  if (!plain.equals(data)) throw Error('Invalid encrypted payload '+name);
  if (name==='main.jsc') console.log('Main AES-GCM verification (ms)',duration.toFixed(3));
  return Buffer.concat([iv,tag,body]);
}

function rendererFiles(renderer, key, emit) {
  const required = new Set(['index.html','crewlink-pcm.js']);
  for (const file of readdirSync(renderer,{recursive:true})) {
    const path = file.replaceAll('\\','/'), name = 'dist/renderer/'+path;
    required.delete(path);
    if (/^assets\/[\w.-]+\.js$/.test(path)) emit(name+'.enc',sealed(name+'.enc',key,readFileSync(join(renderer,file))));
    else if (path==='index.html'||path==='crewlink-pcm.js'||/^assets\/[\w.-]+\.css$/.test(path)) emit(name,readFileSync(join(renderer,file)));
    else if (path!=='assets') throw Error('Unknown renderer asset '+path);
  }
  if (required.size) throw Error('Missing renderer output: '+[...required].join(', '));
}

function compile(source) {
  const env = {...process.env,ELECTRON_RUN_AS_NODE:'1'};
  delete env.CREWLINK_UPDATE_PRIVATE_KEY;
  return execFileSync(electron,[join(root,'scripts/compile-bytecode.cjs'),pkg.devDependencies.electron,process.platform,process.arch],
    {input:source,env,timeout:60000,maxBuffer:32*1024*1024});
}

async function bundle(entry, preview, hot=false) {
  const bootstrap = entry === entries.main && !hot;
  const output = await build({
    entryPoints:[preview ? 'electron/preview-main.mjs' : bootstrap ? 'electron/release-bootstrap.cjs' : entry], absWorkingDir:root,
    define:bootstrap ? {BASE_ABI:JSON.stringify(baseAbi()), UPDATE_PUBLIC_KEY:JSON.stringify(updateKey())} : {},
    bundle:true, write:false, platform:'node', format:'cjs', target:'node24',
    minify:true, legalComments:'none', packages:'external',
    plugins:[{ name:'release-paths', setup(api) {
      // pi exports only the import condition. Resolve it at build time, relative to shipped dependencies.
      api.onResolve({filter:/^@earendil-works\//}, ({path}) => ({
        path:'./'+relative(root,fileURLToPath(import.meta.resolve(path))).replaceAll('\\','/'), external:true,
      }));
      api.onLoad({ filter:/\.[mj]*js$/ }, ({path}) => {
        const id = relative(root,path).replaceAll('\\','/');
        let contents = readFileSync(path,'utf8');
        if (id==='electron/preview-main.mjs') contents = contents.replace("await import('./main.mjs')","require('./release-bootstrap.cjs')");
        if (id==='packages/runtime/skill-registry.mjs') {
          contents = contents.replace(/readFileSync\(new URL\(.*SKILL.md.*'utf8'\)/,'releaseAssets[key]')
            .replace("readFileSync(bundledReference(id, resource), 'utf8')", "releaseAssets[id + '/' + resource]");
          if (!contents.includes("releaseAssets[id + '/' + resource]")) throw Error('Unmapped skill references');
        }
        if (id==='electron/exchange-routes.mjs') contents = contents.replace(/readPackage\(fileURLToPath\(new URL\(.*catalog.*\)\)\)/,"releaseAssets[entry.id+'.'+extension]");
        for (const [name,file] of Object.entries(entries)) {
          if (name==='main') continue;
          contents = contents.replaceAll("'./"+file.split('/').pop()+"', import.meta.url","'./"+name+".cjs', import.meta.url")
            .replaceAll("'./"+file.split('/').pop()+"',import.meta.url","'./"+name+".cjs',import.meta.url");
        }
        const base = id==='electron/main.mjs' ? 'releaseApp+"/electron"' : 'releaseRoot';
        contents = contents.replaceAll('import.meta.url','releaseURL('+base+'+"/entry.cjs").href')
          .replace('import(entry)','releaseImport(entry)').replace("import('@number0/iroh')","Promise.resolve({default:require('@number0/iroh')})");
        if (/new URL\(.*(?:SKILL\.md|catalog\/|worker.*\.mjs|decoder\.mjs|transpile\.mjs)/.test(contents) ||
            /\bimport\(\s*(?:entry|['"]@number0)/.test(contents)) throw Error('Unmapped release path in '+id);
        return {contents,loader:'js'};
      });
    }}],
  });
  return '(function(require,releaseRoot,releaseApp,releaseOpen,releaseImport,releaseCache){const releaseURL=require("node:url").pathToFileURL;\n'+
    (hot ? 'const releaseAssets=JSON.parse(releaseOpen("skills/assets.json.enc"));\n' :
      entry===entries.main ? 'const releaseAssets='+JSON.stringify(assets)+';\n' : '')+
    output.outputFiles[0].text+'\n})';
}

export async function hotBusinessFiles(renderer, version = pkg.version) {
  const key = randomBytes(32);
  const source = await bundle(entries.main,false,true);
  const files = new Map([
    // Carry the compiler host's ABI through offline signing. The v1 loader uses only length and key.
    ['payload.json',Buffer.from(JSON.stringify({length:source.length,key:key.toString('base64'),baseAbi:baseAbi(),version}))],
    ['main.jsc',sealed('main.jsc',key,compile(source))],
    ['skills/assets.json.enc',sealed('skills/assets.json.enc',key,Buffer.from(JSON.stringify(assets)))],
  ]);
  rendererFiles(renderer,key,(name,bytes) => files.set(name,bytes));
  return files;
}

export async function protect(app, workers, preview=false, renderer=join(root,'dist/renderer')) {
  const arch = {darwin:'arm64',win32:'x64'}[process.platform];
  if (process.arch!==arch) throw Error('Build on the target Mac arm64 or Windows x64 host');
  mkdirSync(workers,{recursive:true});
  mkdirSync(join(app,'dist/renderer/assets'),{recursive:true});
  cpSync(join(root,'skills/THIRD-PARTY-NOTICES.txt'),join(app,'THIRD-PARTY-NOTICES.txt'));
  for (const file of ['vision-ocr.swift','windows-ocr.ps1']) cpSync(join(root,'packages/runtime',file),join(workers,file));
  const preload = await build({entryPoints:[join(root,'electron/preload.mjs')],bundle:true,external:['electron'],
    platform:'node',format:'cjs',minify:true,legalComments:'none',write:false});
  writeFileSync(join(app,'dist/preload.cjs'),preload.outputFiles[0].contents);
  for (const [name,entry] of Object.entries(entries)) {
    const main = name==='main', dir = main ? app : workers;
    const key = randomBytes(32);
    if (main) rendererFiles(renderer,key,(file,bytes) => writeFileSync(join(app,file),bytes));
    const source = await bundle(entry,main && preview);
    const data = compile(source);
    writeFileSync(join(dir,name+'.jsc'),sealed(name+'.jsc',key,data));
    const loader = await transform(read('scripts/release-loader.cjs'),{minify:true,platform:'node',define:{
      MAIN:String(main),KEY:JSON.stringify(key.toString('base64')),PAYLOAD:JSON.stringify(name+'.jsc'),LENGTH:String(source.length),
    }});
    writeFileSync(join(dir,name+'.cjs'),loader.code);
    console.log('Protected',name,data.length);
  }
}
