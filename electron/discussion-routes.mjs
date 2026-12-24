import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CrewLinkError, openDatabase, requireOwner } from '../packages/runtime/shared.mjs';

const id={type:'string',minLength:1,maxLength:256,pattern:/^[A-Za-z0-9_.:-]+$/};
const text=maxLength=>({type:'string',minLength:1,maxLength,validate:x=>Boolean(x.trim())});
const optional=rule=>({...rule,optional:true});
const object=properties=>({type:'object',properties});
const ids=(min=0)=>({type:'array',items:id,maxItems:Number.MAX_SAFE_INTEGER,validate:items=>items.length>=min && items.length===new Set(items).size});
const model=object({providerAccountId:id,modelId:text(256)});
export const DISCUSSION_SCHEMAS={
  'discussion:origin':object({roomId:id,messageId:id}),
  'discussion:list':object({roomId:id}),
  'discussion:open':object({roomId:id,topicId:id}),
  'discussion:ask':object({roomId:id,requestId:id,topicId:optional(id),messageIds:ids(),employeeIds:ids(1),text:text(Number.MAX_SAFE_INTEGER),model:optional(model)}),
  'discussion:stop':object({requestId:id}),
  'discussion:keep':object({roomId:id,topicId:id,title:text(80)}),
  'discussion:discard':object({roomId:id,topicId:id}),
  'discussion:helpers':object({}),
  'discussion:configure':object({employeeId:id,model:{...model,nullable:true}}),
};

const denied=()=>{throw new CrewLinkError('auth/context-revoked');};
export function discussionRoutes({runtime,actor,dataDir,requireRoomId,redact}) {
  const sessions=new Map(), jobs=new Map(), busy=new Set();
  let db,closed=false;
  function database(){
    requireOwner(actor);
    if (closed) throw new CrewLinkError('runtime/closed');
    if(!db){
      db=openDatabase(join(dataDir,'topics.sqlite'));
      db.exec('CREATE TABLE IF NOT EXISTS topics(id TEXT PRIMARY KEY,room TEXT NOT NULL,updated INTEGER NOT NULL,body TEXT NOT NULL)');
    }
    return db;
  }
  function allowed(topic){
    for(const employeeId of topic.employeeIds) runtime.engine.discussionSources({...topic,employeeId},actor);
    return topic;
  }
  function load({roomId,topicId}){
    requireRoomId(roomId);
    const body=sessions.get(topicId) ?? JSON.parse(database().prepare('SELECT body FROM topics WHERE id=? AND room=?').get(topicId,roomId)?.body??'null');
    if(!body || body.roomId!==roomId) denied();
    return allowed(body);
  }
  function save(topic){
    database().prepare('INSERT OR REPLACE INTO topics VALUES (?,?,?,?)').run(topic.topicId,topic.roomId,Date.now(),JSON.stringify(topic));
  }
  function idle(id){ if(busy.has(id))throw new CrewLinkError('run/employee-busy'); }
  const handlers={
    'discussion:origin':({roomId,messageId})=>{
      requireOwner(actor);requireRoomId(roomId);
      const answer=runtime.workspaceStore.getMessage(messageId);
      if(answer?.roomId!==roomId || !answer.runId || answer.role!=='assistant') denied();
      const run=runtime.runLedger.getRun(answer.runId);
      if(!run || run.roomId!==roomId || !run.employeePrincipalId.startsWith('local:')) denied();
      const employeeId=run.employeePrincipalId.slice(6);
      runtime.engine.discussionSources({roomId,employeeId,messageIds:[messageId,run.triggerMessageId]},actor);
      return {employeeId,messageId:run.triggerMessageId};
    },
    'discussion:helpers':()=>runtime.workspaceStore.listEmployees().map(({id})=>({employeeId:id,model:runtime.workspaceStore.helperModel(id)})),
    'discussion:configure':input=>runtime.workspaceStore.setHelperModel(input,actor),
    'discussion:list':({roomId})=>{
      requireRoomId(roomId);
      const list=[];
      for(const {body} of database().prepare('SELECT body FROM topics WHERE room=? ORDER BY updated DESC').iterate(roomId)){
        try { const {topicId,title,turns}=allowed(JSON.parse(body)); list.push({topicId,title,count:turns.length}); }
        catch { /* Never display a title after its sources have been revoked. */ }
      }
      return list;
    },
    'discussion:open':input=>load(input),
    'discussion:ask':async input=>{
      requireOwner(actor);
      const {roomId,employeeIds,messageIds,requestId,text,model}=input;
      requireRoomId(roomId);
      if(!employeeIds.length || jobs.has(requestId) || closed) denied();
      const topic=input.topicId?load(input):allowed({roomId,employeeIds,messageIds,topicId:randomUUID(),turns:[]});
      if(JSON.stringify([employeeIds,messageIds])!==JSON.stringify([topic.employeeIds,topic.messageIds])) denied();
      idle(topic.topicId);
      const question = redact(text);
      const stop=new AbortController();
      jobs.set(requestId,stop); busy.add(topic.topicId);
      const answers = new Array(employeeIds.length);
      let next, firstError;
      try {
        await Promise.all(employeeIds.map(async (employeeId,index)=>{
          const history=topic.turns.map(turn=>({question:turn.text,answer:turn.answers.find(a=>a.employeeId===employeeId)?.text??''}));
          const signal = stop.signal;
          let modelId;
          try {
            const answer=await runtime.engine.discuss({...topic,employeeId,text,history,model},actor,signal,id=>{
              if (typeof id === 'string' && id.length <= 256) modelId=redact(id);
            });
            signal.throwIfAborted();
            answers[index]={employeeId,text:redact(answer),modelId};
          } catch (error) {
            firstError ??= error;
            answers[index]={employeeId,failed:true};
          }
          if (closed || stop.signal.aborted || !answers.some(answer=>!answer.failed)) return;
          // Save immutable snapshots in participant order, without sharing this turn with peers.
          allowed(topic);
          next={...topic,turns:[...topic.turns,{text:question,answers:answers.filter(Boolean)}]};
          if(next.title) save(next);
          else sessions.set(next.topicId,next);
        }));
        if(closed || stop.signal.aborted) throw new CrewLinkError('run/cancelled');
        allowed(topic);
        if(!next) throw firstError;
        return next;
      } finally { stop.abort(); jobs.delete(requestId); busy.delete(topic.topicId); }
    },
    'discussion:stop':({requestId})=>{requireOwner(actor);jobs.get(requestId)?.abort();return {stopped:jobs.has(requestId)};},
    'discussion:keep':input=>{
      idle(input.topicId);
      const topic={...load(input),title:redact(input.title.trim())};
      save(topic);sessions.delete(input.topicId);return topic;
    },
    'discussion:discard':({roomId,topicId})=>{
      requireRoomId(roomId);idle(topicId);
      if(sessions.get(topicId)?.roomId===roomId) sessions.delete(topicId);
      database().prepare('DELETE FROM topics WHERE id=? AND room=?').run(topicId,roomId);
      return {removed:true};
    },
  };
  return {handlers,get busy(){return jobs.size>0;},close(){ closed=true;for(const stop of jobs.values())stop.abort();sessions.clear();db?.close(); }};
}
