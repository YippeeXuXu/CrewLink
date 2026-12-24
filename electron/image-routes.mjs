import { randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { constants, copyFileSync, linkSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { CrewLinkError, openDatabase, principalOf, requireOwner, transaction } from '../packages/runtime/shared.mjs';
import { checkProjectPath } from '../packages/runtime/protected-path.mjs';
import { inspectRoot } from '../packages/runtime/file-commit-gateway.mjs';
import { isLoopbackUrl } from '../packages/shared/provider-auth.js';

const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_ENCODED = Math.ceil(MAX_IMAGE / 3) * 4;
const text = maxLength => ({ type:'string', minLength:1, maxLength, validate:v=>!!v.trim() && !v.includes('\0') });
const id = { ...text(256), pattern:/^[A-Za-z0-9_.:-]+$/ };
const optional = rule => ({ ...rule, optional:true });
const object = properties => ({ type:'object', properties });
const version = object({roomId:id, id});
export const IMAGE_SCHEMAS = Object.freeze({
  'image:list': object({ roomId:id, before:optional({type:'number',integer:true,minimum:1,maximum:Number.MAX_SAFE_INTEGER}) }),
  'image:read': version,
  'image:save': version,
  'image:stage': version,
  'image:cancel': object({roomId:id,requestId:id}),
  'image:generate': {
    ...object({ roomId:id, requestId:id, accountId:id, modelId:text(256), expectedBaseUrl:text(2048),
      prompt:text(Number.MAX_SAFE_INTEGER), parentId:optional(id), reference:optional(text(MAX_ENCODED)) }),
    validate:input=>!(input.parentId && input.reference),
  },
});

function fail(code) { throw new CrewLinkError('image/' + code); }

// Validate a bounded PNG envelope without decompressing pixels in the main process.
function png(encoded) {
  if (typeof encoded !== 'string' || encoded.length > MAX_ENCODED || encoded.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) fail('format');
  const data = Buffer.from(encoded,'base64');
  if (data.length < 57 || data.length > MAX_IMAGE || data.readBigUInt64BE() !== 0x89504e470d0a1a0an) fail('format');
  let pixels = false;
  for (let at=8, chunks=0; at+12<=data.length && chunks<4096; chunks++) {
    const length=data.readUInt32BE(at), type=data.toString('latin1',at+4,at+8), end=at+8+length;
    if (end+4>data.length || crc32(data.subarray(at+4,end)) !== data.readUInt32BE(end)) fail('format');
    if (at===8) {
      if (type!=='IHDR' || length!==13) fail('format');
      const w=data.readUInt32BE(16), h=data.readUInt32BE(20);
      if (!w || !h || w>4096 || h>4096) fail('format');
    } else if (type==='IHDR' || type==='acTL') fail('format');
    if (type==='IDAT' && length) pixels=true;
    if (type==='IEND' && !length && pixels && end+4===data.length) return data;
    at=end+4;
  }
  fail('format');
}

async function requestImage({fetchFn, binding, prompt, reference, signal}) {
  const key=binding.getApiKey();
  if (!key && !binding.apiKeyOptional) fail('account');
  const headers = key ? { Authorization:'Bearer '+key } : {};
  const model=binding.model.id;
  let body;
  if (reference) {
    body=new FormData();
    body.set('model',model);
    body.set('prompt',prompt);
    body.set('n','1');
    body.set('image',new Blob([reference],{type:'image/png'}),'reference.png');
  } else {
    headers['Content-Type']='application/json';
    body=JSON.stringify({model,prompt,n:1});
  }
  const url=binding.model.baseUrl + (reference ? '/images/edits' : '/images/generations');
  const response=await fetchFn(url,{method:'POST',body,headers,signal,redirect:'error',credentials:'omit'});
  if (!response.ok || !response.body) { await response.body?.cancel(); fail('service'); }
  let size=0;
  const chunks=[];
  for await (const chunk of response.body) {
    size+=chunk.byteLength;
    if (size > MAX_ENCODED + 65536) fail('format');
    chunks.push(chunk);
  }
  let output;
  try { output=JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { fail('format'); }
  // Ignore revised prompts, remote URLs and arbitrary metadata returned by the service.
  return png(output?.data?.[0]?.b64_json);
}

function savePng(path,bytes,store) {
  if (!isAbsolute(path) || extname(path).toLowerCase()!=='.png') fail('save');
  const parent=realpathSync(dirname(path));
  const destination=checkProjectPath(join(parent,basename(path)));
  if (!store.canBindPath(destination)) fail('save');
  const {stat}=inspectRoot(parent);
  const temp=join(parent,'.crewlink-'+randomUUID()+'.tmp');
  try {
    writeFileSync(temp,bytes,{flag:constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,mode:0o600,flush:true});
    const current=inspectRoot(parent).stat;
    if (stat.dev!==current.dev || stat.ino!==current.ino) fail('save');
    // Publish without replacing an existing file, even if the chosen name
    // appeared while the save dialog was open. Some removable drives lack links.
    try { linkSync(temp,destination); }
    catch (error) {
      if (!['EPERM','ENOTSUP','EOPNOTSUPP','ENOSYS'].includes(error.code)) throw error;
      copyFileSync(temp,destination,constants.COPYFILE_EXCL);
    }
  } finally {
    try { unlinkSync(temp); } catch (error) { if (error.code!=='ENOENT') throw error; }
  }
}

export function imageRoutes({runtime,actor,dataDir,requireRoomId,pickSavePath,fetchFn=globalThis.fetch}) {
  requireOwner(actor);
  const store=runtime.workspaceStore, registry=runtime.providerRegistry;
  let db,closed=false,tail=Promise.resolve();
  const jobs=new Map();
  function check(roomId) {
    if (closed) fail('closed');
    requireRoomId(roomId);
    const project=store.getProject(roomId);
    if (project) {
      if (project.status!=='active' || project.ownerPrincipalId!==principalOf(actor) || project.joinedLinkId ||
          project.members.some(m=>/^(peer|human):/.test(m.principalId))) fail('room');
    } else {
      const prefix='private:'+principalOf(actor)+':';
      if (!roomId.startsWith(prefix) || store.getEmployee(roomId.slice(prefix.length))?.status!=='active') fail('room');
    }
    if (!db) {
      db=openDatabase(join(dataDir,'pictures.sqlite'));
      db.exec(`CREATE TABLE IF NOT EXISTS pictures(
        seq INTEGER PRIMARY KEY, room TEXT NOT NULL, id TEXT NOT NULL, created INTEGER NOT NULL,
        parent TEXT, model TEXT, png BLOB NOT NULL, UNIQUE(room,id));
        CREATE INDEX IF NOT EXISTS picture_history ON pictures(room,seq);`);
    }
  }
  function get({roomId,id}) {
    check(roomId);
    const row=db.prepare('SELECT * FROM pictures WHERE room=? AND id=?').get(roomId,id);
    if (!row) fail('missing');
    return row;
  }
  function view({seq,id,created,parent,model,png}) {
    return {seq,id,created,parent,model,dataUrl:'data:image/png;base64,'+Buffer.from(png).toString('base64')};
  }
  function account({accountId,modelId,expectedBaseUrl}) {
    const target=store.getProviderAccount(accountId);
    if (!target?.enabled || target.apiKind!=='openai-compatible' || target.baseUrl!==expectedBaseUrl ||
        (!target.baseUrl.startsWith('https://') && !isLoopbackUrl(target.baseUrl)) ||
        ![...target.manualModels,...target.discoveredModels].includes(modelId)) fail('account');
    return registry.createBinding({...target,providerAccountId:target.id,modelId});
  }
  function generate(input) {
    const { roomId, requestId } = input;
    check(roomId);
    const key = JSON.stringify([roomId,requestId]);
    if (jobs.has(key)) return jobs.get(key).result;
    const controller = new AbortController();
    const result = tail.then(() => {
      if (controller.signal.aborted) fail('cancelled');
      return execute(input,controller);
    }).finally(() => jobs.delete(key));
    jobs.set(key,{controller,result});
    tail = result.then(()=>{},()=>{});
    return result;
  }
  async function execute(input,controller) {
    const {roomId,requestId,modelId,prompt,parentId,reference}=input;
    check(roomId);
    if (db.prepare('SELECT 1 FROM pictures WHERE room=? AND id=?').get(roomId,requestId)) return view(get({roomId,id:requestId}));
    const binding=account(input);
    const original=reference ? png(reference) : parentId ? get({roomId,id:parentId}).png : undefined;
    const operation={kind:'model',action:original?'image_edit':'image_generate',risk:'medium',roomId};
    const began=Date.now();
    runtime.audit.record({...operation,status:'accepted'});
    try {
      const bytes=await requestImage({fetchFn,binding,prompt,reference:original,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(120000)])});
      if (controller.signal.aborted) fail('cancelled');
      check(roomId);
      account(input);
      const parent=reference ? randomUUID() : parentId ?? null;
      transaction(db,()=>{
        const add=db.prepare('INSERT INTO pictures(room,id,created,parent,model,png) VALUES(?,?,?,?,?,?)');
        if (reference) add.run(roomId,parent,began,null,null,original);
        add.run(roomId,requestId,Date.now(),parent,modelId,bytes);
      });
      runtime.audit.record({...operation,status:'succeeded',durationMs:Date.now()-began});
      return view(get({roomId,id:requestId}));
    } catch (error) {
      const cancelled=controller.signal.aborted;
      if (!closed) runtime.audit.record({...operation,status:cancelled?'cancelled':'failed',durationMs:Date.now()-began});
      if (cancelled) fail('cancelled');
      if (error instanceof CrewLinkError && error.code.startsWith('image/')) throw error;
      fail('service');
    }
  }
  const handlers={
    'image:list': ({roomId,before=Number.MAX_SAFE_INTEGER})=>{
      check(roomId);
      return db.prepare('SELECT seq,id,created,parent,model FROM pictures WHERE room=? AND seq<? ORDER BY seq DESC LIMIT 25').all(roomId,before);
    },
    'image:read': input=>view(get(input)),
    'image:generate': generate,
    'image:cancel': ({roomId,requestId})=>{
      // A late click must not abort the next request, even in the same room.
      const job = jobs.get(JSON.stringify([roomId,requestId]));
      if (!job || job.controller.signal.aborted) return {cancelled:false};
      job.controller.abort();
      return {cancelled:true};
    },
    'image:save': async input=>{
      const row=get(input);
      const path=await pickSavePath({defaultName:'图片-'+row.seq+'.png',extension:'png'});
      if (!path) return {cancelled:true};
      check(input.roomId);
      try { savePng(path,row.png,store); }
      catch (error) { fail(error.code==='EEXIST'?'exists':'save'); }
      return {cancelled:false};
    },
    'image:stage': async input=>{
      const row=get(input);
      const result=await runtime.attachments.stageBytes(input.roomId,{name:'图片-'+row.seq+'.png',mime:'image/png',data:row.png},actor,()=>check(input.roomId));
      check(input.roomId);
      return result;
    },
  };
  return {handlers,get busy(){return jobs.size > 0;},close(){closed=true;for (const job of jobs.values()) job.controller.abort();db?.close();db=undefined;}};
}
