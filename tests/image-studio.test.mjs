import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { encodePng } from '../packages/office/png.js';
import { imageRoutes, IMAGE_SCHEMAS } from '../electron/image-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';

const actor = { kind:'local-owner',callerId:'owner' };
const roomId = 'private:local-owner:owner:steward';
const png=color=>encodePng({width:1,height:1,data:Buffer.from([...color,255])});
const source=png([7,122,25]), result=png([68,0,163]);
async function fixture(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-pictures-'))), dataDir=join(root,'data');
  const requests=[], options={path:join(root,'另存.png')};
  const runtime=createCrewLinkRuntime({dataDir,rootDir:dataDir,secretService:new Map(),ocr:async()=>{await options.ocr?.(); return '';}});
  runtime.initialize(actor);
  const server=createServer(async (request,reply)=>{
    const chunks=[];
    for await (const bytes of request) chunks.push(bytes);
    const body=Buffer.concat(chunks);
    requests.push({path:request.url,body,headers:request.headers});
    await options.gate?.();
    if (options.redirect) { reply.writeHead(307,{Location:'/should-not-follow'});reply.end();return; }
    reply.writeHead(options.status??200,{'content-type':'application/json'});
    reply.end(JSON.stringify(options.json??{data:[{b64_json:result.toString('base64'),revised_prompt:'SECRET_RESPONSE_TEXT'}]}));
  });
  let routes;
  t.after(async()=>{
    routes?.close();server.closeAllConnections();server.close();
    await runtime.close();rmSync(root,{recursive:true,force:true});
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
  const account=runtime.providerRegistry.saveAccount({vendor:'custom',label:'测试图片服务',baseUrl,manualModels:['test-image']},actor);
  const request=(overrides={})=>({roomId,prompt:'招聘背景，留空白',modelId:'test-image',accountId:account.id,expectedBaseUrl:baseUrl,requestId:randomUUID(),...overrides});
  const init={runtime,dataDir,actor,requireRoomId:()=>{},pickSavePath:async()=>options.path};
  routes=imageRoutes(init);
  async function call(name,input) {
    const channel='image:'+name;
    return routes.handlers[channel](validateSchema(input,IMAGE_SCHEMAS[channel]));
  }
  return {request,requests,call,options,runtime,init,account,reopen:()=>{routes.close();routes=imageRoutes(init);}};
}

test('image generation and revision retain versions locally, only stage on request and never send chat automatically',async t=>{
  const {request,requests,call,runtime,reopen,options}=await fixture(t);
  const input=request();
  const first=await call('generate',input);
  assert.equal(first.dataUrl,'data:image/png;base64,'+result.toString('base64'));
  assert.equal(first.parent,null);
  assert.deepEqual(await call('generate',input),first);
  assert.equal(requests.length,1);
  assert.equal(requests[0].path,'/v1/images/generations');
  assert.equal(requests[0].headers.authorization,undefined);
  assert.deepEqual(JSON.parse(requests[0].body.toString()),{model:input.modelId,prompt:input.prompt,n:1});
  const second=await call('generate',request({parentId:first.id,prompt:'改为浅色'}));
  assert.equal(second.parent,first.id);
  assert.equal(requests[1].path,'/v1/images/edits');
  assert.match(requests[1].headers['content-type'],/multipart\/form-data/);
  assert.ok(requests[1].body.includes(result));
  assert.ok(requests[1].body.includes('改为浅色'));
  const third=await call('generate',request({reference:source.toString('base64')}));
  assert.ok(requests[2].body.includes(source));
  reopen();
  const all=await call('list',{roomId});
  assert.deepEqual(all.map(v=>v.id),[third.id,third.parent,second.id,first.id]);
  assert.doesNotMatch(JSON.stringify(all),/SECRET_RESPONSE_TEXT|招聘背景|base64/);
  assert.deepEqual(await call('list',{roomId,before:second.seq}),[all.at(-1)]);
  const original=await call('read',{roomId,id:third.parent});
  assert.equal(original.dataUrl,'data:image/png;base64,'+source.toString('base64'));
  assert.equal(original.model,null);
  assert.deepEqual(await call('save',{roomId,id:third.parent}),{cancelled:false});
  assert.deepEqual(readFileSync(options.path),source);
  await assert.rejects(call('save',{roomId,id:third.id}),{code:'image/exists'});
  assert.deepEqual(readFileSync(options.path),source);
  options.path=null;
  assert.deepEqual(await call('save',{roomId,id:third.id}),{cancelled:true});
  const attachment=await call('stage',{roomId,id:second.id});
  assert.equal(attachment.mime,'image/png');
  assert.equal(attachment.roomId,roomId);
  assert.equal((await runtime.attachments.preview(roomId,attachment.id)).dataUrl,second.dataUrl);
  assert.equal(runtime.workspaceStore.listMessages(roomId).length,0);
  assert.doesNotMatch(JSON.stringify(runtime.audit.query({},actor)),/招聘背景|SECRET_RESPONSE_TEXT|base64/);
});

test('image requests are tied to the configured service and an internal room, including after the service replies',async t=>{
  const {request,requests,call,runtime,account,options,init}=await fixture(t);
  const projectId=runtime.workspaceStore.createProject({name:'内部项目'},actor).id;
  assert.throws(()=>imageRoutes({...init,actor:{kind:'local-employee',callerId:'owner',employeeId:'steward'}}),{code:'auth/local-owner-required'});
  for (const patch of [{expectedBaseUrl:'https://example.invalid'},{modelId:'absent'},{accountId:'absent'}]) {
    await assert.rejects(call('generate',request(patch)),{code:'image/account'});
  }
  await assert.rejects(call('generate',request({roomId:'private:local-owner:someone:steward'})),{code:'image/room'});
  await assert.rejects(call('generate',request({path:'arbitrary'})),{code:'ipc/invalid-payload'});
  await assert.rejects(call('generate',request({reference:'AAAA',parentId:'absent'})),{code:'ipc/invalid-payload'});
  assert.equal(requests.length,0);
  const pic=await call('generate',request());
  await assert.rejects(call('read',{roomId:projectId,id:pic.id}),{code:'image/missing'});
  await assert.rejects(call('generate',request({roomId:projectId,parentId:pic.id})),{code:'image/missing'});
  const accepted=Promise.withResolvers(),release=Promise.withResolvers();
  options.gate=()=>{accepted.resolve();return release.promise;};
  const late=call('generate',request({roomId:projectId}));
  await accepted.promise;
  const next=request({prompt:'完整'.repeat(2300)+'最后'});
  const queued=call('generate',next), repeated=call('generate',next);
  assert.equal(requests.length,2);
  await runtime.workspaceStore.setMember(projectId,'human:partner','member',actor);
  release.resolve();
  await assert.rejects(late,{code:'image/room'});
  assert.equal((await queued).id,next.requestId);
  assert.deepEqual(await repeated,await queued);
  assert.equal(JSON.parse(requests.at(-1).body).prompt,next.prompt);
  await assert.rejects(call('list',{roomId:projectId}),{code:'image/room'});
  await runtime.workspaceStore.setMember(projectId,'human:partner',null,actor);
  assert.deepEqual(await call('list',{roomId:projectId}),[]);
  runtime.providerRegistry.saveAccount({id:account.id,enabled:false},actor);
  await assert.rejects(call('generate',request()),{code:'image/account'});
  assert.equal(requests.length,3);
});

test('bad picture inputs, redirects and incompatible responses never create versions or expose server errors',async t=>{
  const {request,requests,call,options}=await fixture(t);
  const invalid=Buffer.from(source);
  invalid[25]=255;
  for(const reference of [invalid.toString('base64'),'AAAA',Buffer.concat([source,source]).toString('base64')]) {
    await assert.rejects(call('generate',request({reference})),{code:'image/format'});
  }
  assert.equal(requests.length,0);
  options.redirect=true;
  await assert.rejects(call('generate',request()),{code:'image/service'});
  assert.equal(requests.length,1);
  options.redirect=false;
  options.status=400;
  options.json={error:'SECRET_RESPONSE_TEXT'};
  await assert.rejects(call('generate',request()),error=>error.code==='image/service'&&!error.message.includes('SECRET'));
  options.status=200;
  options.json={data:[{url:'https://example.invalid/ignored.png'}]};
  await assert.rejects(call('generate',request({reference:source.toString('base64')})),{code:'image/format'});
  assert.deepEqual(await call('list',{roomId}),[]);
});

test('stop waiting only aborts the live request in this room, does not retry or store a late response',async t=>{
  const {request,requests,call,options,runtime}=await fixture(t);
  const accepted=Promise.withResolvers(),release=Promise.withResolvers();
  options.gate=()=>{accepted.resolve();return release.promise;};
  const input=request({reference:source.toString('base64')});
  const pending=call('generate',input);
  await accepted.promise;
  const cancel={roomId,requestId:input.requestId};
  assert.deepEqual(await call('cancel',{...cancel,roomId:'other'}),{cancelled:false});
  assert.deepEqual(await call('cancel',{roomId,requestId:'previous'}),{cancelled:false});
  const aborted=assert.rejects(pending,{code:'image/cancelled'});
  assert.deepEqual(await call('cancel',cancel),{cancelled:true});
  release.resolve();
  await aborted;
  assert.deepEqual(await call('cancel',cancel),{cancelled:false});
  assert.equal(requests.length,1);
  assert.deepEqual(await call('list',{roomId}),[]);
  assert.equal(runtime.audit.query({},actor)[0].status,'cancelled');
  await call('generate',request());
  assert.equal(requests.length,2);
  assert.equal((await call('list',{roomId})).length,1);
});

test('an external member joining during attachment OCR leaves no staged file or attachment record',async t=>{
  const {request,call,options,runtime,init}=await fixture(t);
  const project=runtime.workspaceStore.createProject({name:'产品设计'},actor);
  const picture=await call('generate',request({roomId:project.id}));
  options.ocr=()=>runtime.workspaceStore.setMember(project.id,'human:partner','member',actor);
  await assert.rejects(call('stage',{roomId:project.id,id:picture.id}),{code:'image/room'});
  const db=new DatabaseSync(join(init.dataDir,'attachments.sqlite'),{readOnly:true});
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get().n,0); }
  finally { db.close(); }
  const folder=join(init.dataDir,'attachments');
  if (existsSync(folder)) assert.equal(readdirSync(folder,{recursive:true,withFileTypes:true}).some(item=>item.isFile()),false);
});
