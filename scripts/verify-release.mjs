import { listPackage, extractFile, statFile } from '@electron/asar';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUILTIN_TEMPLATES, formatPriority } from '../packages/company-core/builtin-templates.js';
import { BUILTIN_SKILL_IDS, BUILTIN_SKILL_RESOURCES, bundledReference } from '../packages/runtime/skill-registry.mjs';

export function verifyRelease(resources) {
  const archive = join(resources,'app.asar');
  const unpacked = join(resources,'app.asar.unpacked');
  if (existsSync(join(resources,'app'))) throw Error('Unexpected fallback app');
  const markers = new Set(['createCrewLinkRuntime','registerDesktopRoutes','installMeetingPermissions',
    'class DocWorkerHost','function bundledSession','用户指定的字数、句数、受众',formatPriority,
    '主动多想一步。先交付约定成果','先查对话和获准材料','【管理员什么时候说话】']);
  for (const {instructions, approach} of BUILTIN_TEMPLATES) if (instructions) {
    const body=instructions.replace(formatPriority,'').trim();
    markers.add(body.slice(0,48));
    if (approach) markers.add(approach.slice(0,48));
    for (const section of body.split('\n\n# ').slice(1)) markers.add(section.slice(0,48));
  }
  for (const key of BUILTIN_SKILL_IDS) {
    const content=readFileSync(join('skills',key,'SKILL.md'),'utf8');
    const body=content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,'').trim();
    const sample=body.split(/\r?\n/).find(line=>line.length>=24);
    if (!sample) throw Error('Missing body scan marker for '+key);
    markers.add(content.split(/\r?\n/).find(line=>line.length>=24));
    markers.add(sample.slice(0,48));
    for (const resource of BUILTIN_SKILL_RESOURCES[key] ?? []) {
      const reference = readFileSync(bundledReference(key, resource),'utf8');
      const line = reference.split(/\r?\n/).find(value => value.length >= 24);
      if (!line) throw Error('Missing reference scan marker for '+resource);
      markers.add(line.slice(0,48));
    }
  }
  const allowed = new Set(['main.cjs','dist/preload.cjs','dist/renderer/crewlink-pcm.js']);
  const expected = new Set([...allowed,'LICENSE','NOTICE','package.json','main.jsc','dist/renderer/index.html','THIRD-PARTY-NOTICES.txt']);
  const external = new Set(['vision-ocr.swift','windows-ocr.ps1']);
  for (const name of ['compiler','doc','embed','io','speech']) {
    external.add(name+'.cjs'); external.add(name+'.jsc');
  }
  let count=0, encryptedChunks=0;
  function scan(file,bytes) {
    count++;
    if (/\.cjs$/.test(file) && file!=='dist/preload.cjs' &&
        (bytes.length>1536 || !bytes.includes('cachedDataRejected') || !bytes.includes('aes-256-gcm'))) {
      throw Error('Unexpected loader '+file);
    }
    const text=bytes.toString();
    for (const marker of markers) {
      const escaped=JSON.stringify(marker).slice(1,-1).replace(/[^\x00-\x7f]/g,ch=>'\\u'+ch.charCodeAt(0).toString(16).padStart(4,'0'));
      if (text.includes(marker)||text.includes(escaped)||bytes.includes(Buffer.from(marker,'utf16le'))) throw Error('Plaintext marker in '+file);
    }
  }
  for (const raw of listPackage(archive)) {
    const entry=raw.replace(/^[/\\]/,'');
    const file=entry.replaceAll('\\','/');
    if (file.startsWith('node_modules/')||file==='node_modules'||statFile(archive,entry).files) continue;
    if (!expected.delete(file) && !/^dist\/renderer\/assets\/[\w.-]+\.(css|js\.enc)$/.test(file)) throw Error('Unexpected ASAR file '+file);
    if (file.endsWith('.js.enc')) encryptedChunks++;
    const data=extractFile(archive,entry);
    if ((file==='LICENSE' || file==='NOTICE') && !data.equals(readFileSync(file))) throw Error('Invalid release '+file);
    if (file==='package.json') {
      const pkg = JSON.parse(data);
      if (pkg.main!=='main.cjs') throw Error('Wrong protected entry');
      if (pkg.license!=='MIT') throw Error('Invalid release license');
    }
    if (file==='THIRD-PARTY-NOTICES.txt' && !data.equals(readFileSync(join('skills',file)))) throw Error('Invalid skill notices');
    if (file==='dist/renderer/crewlink-pcm.js' && !data.equals(readFileSync('public/crewlink-pcm.js'))) throw Error('Unexpected worklet');
    scan(file,data);
  }
  for (const item of readdirSync(unpacked)) {
    if (item==='node_modules') continue;
    if (!external.delete(item)) throw Error('Unexpected external asset '+item);
    scan(item,readFileSync(join(unpacked,item)));
  }
  function checkLoose(dir) {
    for (const item of readdirSync(dir,{withFileTypes:true})) {
      const full=join(dir,item.name);
      if (full===unpacked || full===archive) continue;
      if (item.isDirectory()) checkLoose(full);
      else if (/\.(?:[cm]?[jt]sx?|map|md|crewlink-pack)$/i.test(item.name)) throw Error('Loose source '+full);
      else if (/\.(?:txt|json|html|css)$/i.test(item.name)) scan(full,readFileSync(full));
    }
  }
  checkLoose(resources);
  if (!encryptedChunks||expected.size||external.size) throw Error('Incomplete release '+[...expected,...external]);
  console.log(JSON.stringify({checked:count,encryptedChunks,skills:BUILTIN_SKILL_IDS.length,markers:markers.size,unexpectedSource:0,plaintextHits:0,exceptions:[...allowed]}));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) verifyRelease(resolve(process.argv[2]));
