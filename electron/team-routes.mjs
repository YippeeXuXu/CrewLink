import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { TeamClient } from '../server/client.mjs';
import { businessBoard, businessFields, formulaText } from '../packages/shared/business-board.js';
import { openDatabase, requireOwner, CrewLinkError } from '../packages/runtime/shared.mjs';

const object = properties=>({type:'object',properties});
const str = (maxLength,minLength=1)=>({type:'string',minLength,maxLength});
const optional = rule=>({...rule,optional:true});
const number = (minimum=1)=>({type:'number',integer:true,minimum,maximum:Number.MAX_SAFE_INTEGER});
const id = {...str(256),pattern:/^[a-zA-Z0-9_.:-]+$/};
const access = {type:'string',enum:['base','event','view']};
const entry = {projectId:id,appId:id,version:number(),access,code:str(4000,0)};
const audience = {reporter:str(60),userId:optional(id),expiresAt:number()};
export const TEAM_SCHEMAS = {
  'team:held':object({}), 'team:resolve':object({seq:number(),decision:{type:'string',enum:['apply','archive']},
    version:optional(number()),values:optional({type:'object',properties:{},additionalProperties:str(4000,0),validate:values=>Object.keys(values).length<=100})}),
  'team:state':object({}), 'team:logout':object({}), 'team:sync':object({}),
  'team:login':object({url:str(2048),name:str(60),password:str(128),device:str(80),remember:optional({type:'boolean'}),invite:optional(str(256))}),
  'team:invite':object({expiresAt:number()}), 'team:createProject':object({name:str(100)}),
  'team:grant':object({projectId:id,userId:id,rights:{type:'array',maxItems:3,items:{type:'string',enum:['view','collaborate','download']}}}),
  'team:messages':object({projectId:id,after:optional(number(0)),before:optional(number())}),
  'team:send':object({projectId:id,text:str(4000000),deliveryId:id}),
  'team:layout':object({appId:id,version:number()}),
  'team:publish':object({...entry,...audience}),
  'team:publishNote':object({projectId:id,title:str(120),description:str(64000),...audience}),
  'team:comments':object({id,after:number(0)}),
  'team:revoke':object({id}), 'team:refresh':object({id}),
};
const fail = code=>{throw new CrewLinkError('team/'+code);};
const keyName='team.current';
function snapshot(app,access,code,at) {
  const {config,entries}=app;
  if (access!=='view') {
    if (access==='event' && config.mode!=='events') fail('input');
    return {fields:businessFields(config,access).filter(f=>f.key!=='reporter'),code};
  }
  const keys=['code','title','group','plan','actual','gap'];
  const board=businessBoard(config,entries,at);
  return {headers:[...keys.map(key=>config.labels[key]),'状态'],formula:formulaText(config)+' 单位为'+config.unit+'。',
    rows:board.rows.filter(row=>!code || row.code===code).map(row=>[...keys.map(key=>row[key]??null),
      [row.conflict&&'待确认',row.stale&&'已过期',row.gap==null&&'待填报'].filter(Boolean).join(' · ')||'已填报'])};
}

// Credentials stay in the OS-backed secret service. A server can only deliver into an
// application published by this profile, matching the site, project, link and version.
export function teamRoutes({runtime,dataDir,actor,secretService}) {
  requireOwner(actor);
  const db=openDatabase(join(dataDir,'team-bindings.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS shares(site TEXT,user TEXT,link TEXT,data TEXT,PRIMARY KEY(site,user,link))');
  db.exec(`CREATE TABLE IF NOT EXISTS held(site TEXT,user TEXT,seq INTEGER,data TEXT,reason TEXT,done TEXT,PRIMARY KEY(site,user,seq));
    CREATE TABLE IF NOT EXISTS unmatched(site TEXT,user TEXT,seq INTEGER,reporter TEXT,reason TEXT,PRIMARY KEY(site,user,seq));
    CREATE TABLE IF NOT EXISTS progress(site TEXT,user TEXT,seq INTEGER,PRIMARY KEY(site,user));`);
  let current, closed=false, queue=Promise.resolve();
  function session() {
    if (!current && secretService?.has?.(keyName)) {
      try {
        const {url,token,siteId,userId}=JSON.parse(secretService.get(keyName));
        if (![url,token,siteId,userId].every(value=>typeof value==='string' && value.length>0)) fail('session');
        current={client:new TeamClient({url,token}),siteId,userId};
      } catch { fail('session'); }
    }
    return current;
  }
  function binding({siteId,userId},linkId) {
    const row=db.prepare('SELECT data FROM shares WHERE site=? AND user=? AND link=?').get(siteId,userId,linkId);
    return row ? JSON.parse(row.data) : null;
  }
  function matches(s,share,item) {
    const {input,grant}=item;
    return share && share.projectId===item.projectId && share.appId===input.id && share.version===input.version &&
      ['base','event'].includes(share.access) && share.access===input.kind && share.reporter===grant.reporter &&
      share.code===grant.code && grant.sourceId===s.siteId+':'+item.linkId && item.createdAt<=share.expiresAt;
  }
  function appFor(input,batch=0) {
    const app=runtime.business.read({id:input.appId,batch},actor);
    if (app.draft || app.version!==input.version) fail('conflict');
    return app;
  }
  async function publication(client,input,app) {
    const at=Date.now(), {access,code}=input;
    const first=snapshot(app,access,code,at);
    if (access!=='view') return first;
    const {headers,formula}=first;
    const upload=randomUUID();
    let pages=0,total=0,rows=[],bytes=0;
    async function stage() {
      const receipt=await client.call('stageView',{projectId:input.projectId,upload,part:pages,headers,rows});
      if (receipt.count!==rows.length || closed) fail('conflict');
      pages++;
      rows=[];
      bytes=0;
    }
    for (let index=0;;index++) {
      const page=index?appFor(input,index):app;
      if (closed || page.updatedAt!==app.updatedAt || (page.batch?.index??0)!==index) fail('conflict');
      const view=index?snapshot(page,access,code,at):first;
      for (const row of view.rows) {
        const length=Buffer.byteLength(JSON.stringify(row))+1;
        if (bytes+length>3800000 || rows.length===5000) await stage();
        rows.push(row);
        bytes+=length;
        total++;
      }
      if (!page.batch || (index+1)*page.batch.size>=page.batch.total || (code && total)) break;
    }
    if (!pages) return {headers,formula,rows};
    if (rows.length) await stage();
    if (appFor(input).updatedAt!==app.updatedAt) fail('conflict');
    return {headers,formula,rows:[],upload,pages,total};
  }
  function source(s,item) {
    return {...item.grant,site:s.client.url,projectId:item.projectId,linkId:item.linkId,submittedAt:item.createdAt,originalVersion:item.input.version};
  }
  const saveDecision=(s,seq,done)=>db.prepare('UPDATE held SET done=? WHERE site=? AND user=? AND seq=?').run(done,s.siteId,s.userId,seq);
  function review(s,item,reason) {
    const share=binding(s,item.linkId);
    if (!matches(s,share,item)) fail('denied');
    const summary={seq:item.seq,reason,name:share.title,sourceVersion:item.input.version,reporter:share.reporter};
    let app;
    try { app=runtime.business.read({id:share.appId},actor); } catch(error) {
      if (error.code!=='business/unavailable') throw error;
    }
    const original=app?.versions.find(v=>v.version===share.version);
    if (!original) return {...summary,archiveOnly:true,reason:app?'本机缺少原表版本':'本机找不到原应用'};
    return {...summary,name:app.config.name,version:app.version,
      fields:businessFields(app.config,share.access).filter(f=>f.key!=='reporter'),
      originalFields:businessFields(original.config,share.access),values:item.input.values,code:share.code};
  }
  function heldItems(s) {
    const rows=db.prepare('SELECT * FROM held WHERE site=? AND user=? AND done IS NULL ORDER BY seq LIMIT 100').all(s.siteId,s.userId);
    const unmatched=db.prepare('SELECT seq,reporter,reason FROM unmatched WHERE site=? AND user=? ORDER BY seq LIMIT 100').all(s.siteId,s.userId);
    return [...rows.map(row=>review(s,JSON.parse(row.data),row.reason)),...unmatched.map(row=>({...row,unmatched:true}))];
  }
  async function resolveHeld(s,decision) {
    const row=db.prepare('SELECT * FROM held WHERE site=? AND user=? AND seq=? AND done IS NULL').get(s.siteId,s.userId,decision.seq);
    if (!row) fail('conflict');
    const item=JSON.parse(row.data);
    const current=review(s,item,row.reason);
    if (decision.decision==='apply') {
      if (current.archiveOnly) fail('denied');
      if (!decision.values || !decision.version) fail('input');
      runtime.business.receiveDelivery({...item.input,version:decision.version,values:decision.values},source(s,item),actor);
    }
    // Keep the owner's resolution so an interrupted acknowledgement does not reapply the entry.
    saveDecision(s,item.seq,decision.decision);
    await s.client.ack({seq:item.seq});
    return {resolved:true};
  }
  async function sync(s) {
    const ids=[s.siteId,s.userId];
    let after=db.prepare('SELECT seq FROM progress WHERE site=? AND user=?').get(...ids)?.seq??0;
    let received=0,held=0,conflicts=0,more=false;
    do {
      const page=await s.client.inbox({after});
      if (closed) fail('offline');
      // Refresh only the range covered by this page. Another original publisher may have
      // processed its receipts since our previous pass. Keep no form values on this device.
      db.prepare('DELETE FROM unmatched WHERE site=? AND user=? AND seq>? AND seq<=?')
        .run(...ids,after,page.more?page.items.at(-1).seq:Number.MAX_SAFE_INTEGER);
      if (!page.items.length && after && !received && !held) { after=0;more=true;continue; }
      if (!page.items.length) {more=false;break;}
      for (const item of page.items) {
        if (closed || !Number.isSafeInteger(item.seq) || item.seq<=after) fail('offline');
        after=item.seq;
        const share=binding(s,item.linkId), {input,grant}=item;
        if (!matches(s,share,item)) {
          db.prepare('INSERT OR REPLACE INTO unmatched VALUES(?,?,?,?,?)').run(...ids,item.seq,grant.reporter,
            share?'站点来件与本机发布授权不符':'本机没有这份表单的发布记录');
          held++; continue;
        }
        const prior=db.prepare('SELECT done FROM held WHERE site=? AND user=? AND seq=?').get(...ids,item.seq);
        if (prior && !prior.done) { held++;continue; }
        if (!prior) try {
          const receipt=runtime.business.receiveDelivery(input,source(s,item),actor);
          conflicts+=receipt.conflicts;
        } catch (error) {
          const reason=error.code==='business/changed'?'布局版本已变化':error.code==='business/missing-base'?'找不到主记录':'字段或应用状态需要核对';
          db.prepare('INSERT OR IGNORE INTO held VALUES(?,?,?,?,?,NULL)').run(...ids,item.seq,JSON.stringify(item),reason);
          held++; continue;
        }
        // A lost acknowledgement is safe to retry. The local receipt is already durable.
        await s.client.ack({seq:item.seq});
        received++;
      }
      more=page.more;
    } while (more && received+held<2000);
    db.prepare('INSERT OR REPLACE INTO progress VALUES(?,?,?)').run(...ids,more?after:0);
    return {received,held,conflicts,more:!!more};
  }
  async function execute(action,input) {
    if (closed) fail('offline');
    if (action==='login') {
      if (session()) fail('conflict');
      const {url,remember,...details}=input;
      const client=new TeamClient({url});
      const info=await client.health();
      const login=await client.login(details);
      if (closed || login.siteId!==info.siteId) fail('version');
      const identity={siteId:info.siteId,userId:login.user.id};
      let saved=false;
      if (remember) try {
        secretService.set(keyName,JSON.stringify({...identity,url:client.url,token:client.token}));
        saved=true;
      } catch { /* An unavailable system keychain permits an in-memory session only. */ }
      current={...identity,client};
      return {saved};
    }
    if (action==='logout') {
      let previous;
      try { previous=session(); } catch { /* A broken local binding must not prevent disconnecting. */ }
      current=null;
      if (secretService?.has?.(keyName)) secretService.delete(keyName);
      if (!previous) return {revoked:false};
      try { await previous.client.logout(); return {revoked:true}; } catch { return {revoked:false}; }
    }
    const s=session();
    if (!s && action==='state') return {connected:false};
    if (!s) fail('session');
    const {client}=s;
    if (action==='held') return heldItems(s);
    if (action==='resolve') return resolveHeld(s,input);
    if (action==='state') {
      const state=await client.state();
      if (closed || state.siteId!==s.siteId || state.user?.id!==s.userId) fail('session');
      return {connected:true,url:client.url,user:state.user,deviceId:state.deviceId,projects:state.projects,members:state.members,
        links:state.links.map(link=>({...link,local:!!binding(s,link.id)})),pending:state.pending};
    }
    if (action==='layout') return {config:appFor(input).config};
    if (action==='publishNote') {
      const result=await client.publish({...input,access:'comment',appId:'note',version:1});
      return validateLink(client,result);
    }
    if (action==='publish') {
      const app=appFor(input);
      const payload={...input,reporter:input.reporter.trim(),code:input.code.trim(),title:app.config.name};
      const view=await publication(client,payload,app);
      const result=validateLink(client,await client.publish({...payload,...view}));
      if (payload.access==='view') result.count=view.total??view.rows.length;
      try {
        if (closed) fail('offline');
        appFor(input);
        db.prepare('INSERT INTO shares VALUES(?,?,?,?)').run(s.siteId,s.userId,result.id,JSON.stringify(payload));
      } catch(error) { await client.revoke({id:result.id}); throw error; }
      return result;
    }
    if (action==='refresh') {
      const share=binding(s,input.id);
      if (share?.access!=='view') fail('denied');
      const view=await publication(client,share,appFor(share));
      return {...await client.call('refresh',{id:input.id,...view}),count:view.total??view.rows.length};
    }
    if (action==='send' && Buffer.byteLength(JSON.stringify(input))>4000000) fail('limit');
    if (action==='messages' && input.before!==undefined) {
      const result=await client.messages(input);
      if (!result.newestFirst) fail('version');
      return result;
    }
    if (action==='sync') return sync(s);
    if (action==='comments') return client.call('comments',input);
    if (!['invite','createProject','grant','send','messages','revoke'].includes(action)) fail('input');
    return client[action](input);
  }
  const handlers={};
  for (const channel of Object.keys(TEAM_SCHEMAS)) handlers[channel]=input=>{
    const result=queue.then(()=>execute(channel.slice(5),input));
    queue=result.catch(()=>{});
    return result;
  };
  return {handlers,close(){closed=true;current=null;db.close();}};
}
function validateLink(client,result) {
  let url;
  try { url=new URL(result.url); } catch { fail('input'); }
  if (url.origin!==client.url || url.username || url.password || url.pathname!=='/' || url.search || !/^#[\w-]{30,128}$/.test(url.hash)) fail('input');
  return {id:result.id,url:url.href};
}
