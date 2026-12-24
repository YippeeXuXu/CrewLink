import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createDesktopService, DESKTOP_ACTOR as actor } from '../electron/desktop-service.mjs';
import { registerDesktopRoutes, IpcRouter } from '../electron/ipc-router.mjs';
import { notificationTarget } from '../electron/notification-target.mjs';
import { historyRefresh, mergePage } from '../apps/desktop/chat-history.js';

function fixture(t) {
  const dataDir=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-history-'))), secretService=new Map();
  let runtime, desktop, router;
  const frame={ url:'file:///test.html' };
  function open() {
    runtime=createCrewLinkRuntime({dataDir,secretService});
    desktop=createDesktopService({runtime,dataDir,secretService});
    router=registerDesktopRoutes(new IpcRouter({fileUrl:frame.url,webContentsId:1}),desktop);
  }
  async function close() { await desktop.close(); await runtime.close(); }
  open();
  t.after(async()=>{ await close(); rmSync(dataDir,{recursive:true,force:true}); });
  const invoke=(method,input={})=>router.dispatch('crewlink:'+method,{sender:{id:1,mainFrame:frame},senderFrame:frame},input);
  return {invoke,get runtime(){return runtime;},async restart(legacy=false) {
    await close();
    if (legacy) {
      const db=new DatabaseSync(join(dataDir,'workspace.sqlite'));
      db.exec('DROP TABLE read_cursors'); db.close();
    }
    open();
  }};
}
const roomId='private:local-owner:owner:steward';
function post(store,i,patch={}) {
  return store.appendMessage({roomId,role:'assistant',authorPrincipalId:'local:steward',authorLabel:'小周',
    messageId:'m'+i,text:'第'+i+'条',audience:['local-owner:owner'],visibilityScope:'room_public',...patch},actor);
}

test('展开历史召回按原查询显示摘要，不泄露当前不可见的消息或持久化正文',async t=>{
  const {invoke,runtime}=fixture(t), store=runtime.workspaceStore;
  const visible=post(store,1,{text:'预算确认 200 元。\n蓝图已交付。'});
  const hidden=post(store,2,{text:'隐藏的报价明细',audience:['local:other']});
  const query=post(store,3,{role:'user',text:'蓝图',authorPrincipalId:'local-owner:owner'});
  const run=runtime.runLedger.recordAccepted({roomId,triggerMessageId:query.messageId,employeePrincipalId:'local:steward'});
  const recall=runtime.knowledge.context({actor,employeeId:'steward',roomId},[visible],query.text,false,0);
  const items=[...recall.trace,{source:'历史消息 · 小周',messageId:hidden.messageId}];
  const reply=store.appendMessage({roomId,role:'assistant',runId:run.runId,text:'收到',audience:['local-owner:owner'],
    visibilityScope:'room_public',contextTrace:{fixedCount:recall.background.length,items}}, {kind:'local-employee',callerId:'runtime',employeeId:'steward'});
  const expanded=await invoke('chat:trace',{roomId,messageId:reply.messageId,section:'recalled'});
  assert.equal(expanded[0].text,'蓝图已交付。');
  assert.equal(expanded[0].text,recall.materials[0].text);
  assert.equal(expanded[1].text,undefined);
  assert.doesNotMatch(JSON.stringify(expanded),/隐藏的报价明细/);
  assert.ok(store.getMessage(reply.messageId).contextTrace.items.every(item=>!('text' in item)));
});

test('U-113 desktop hydration seeks bounded visible pages and resolves off-page references without the full conversation',async t=>{
  const {invoke,runtime}=fixture(t), store=runtime.workspaceStore;
  for (let i=1;i<=180;i++) post(store,i);
  post(store,181,{audience:['local:other']});
  const list=store.listMessages.bind(store);
  store.listMessages=(id,key)=>{assert.ok(key,'full history scan');return list(id,key);};
  runtime.usageLedger.listAttempts=()=>assert.fail('usage should load only on demand');
  const boot=await invoke('runtime:bootstrap',{deferUsage:true,restoreUnread:true});
  assert.ok(!('usage' in boot));
  assert.equal(boot.unreadRooms[0].through,180);
  const page=options=>invoke('chat:listMessages',{page:true,...options});
  const latest=await page({});
  assert.equal(latest.messages.length,60); assert.equal(latest.messages[0].messageId,'m121');
  assert.equal(latest.older,true);assert.equal(latest.newer,false);
  const earlier=await page({before:latest.messages[0].seq});
  const merged=mergePage({...latest,roomId},earlier,roomId,{before:121});
  assert.deepEqual(merged.messages.map(m=>m.seq),Array.from({length:120},(_,i)=>i+61));
  const around=await page({around:'m3'});
  assert.equal(around.messages[0].seq,1); assert.equal(around.older,false);assert.equal(around.newer,true);
  const after=await page({after:around.messages.at(-1).seq});
  assert.equal(after.messages[0].seq,38);
  assert.equal((await invoke('chat:listMessages',{messageId:'m3'}))[0].text,'第3条');
  await assert.rejects(page({around:'m181'}),{code:'chat/message-unavailable'});
  await assert.rejects(page({after:1,before:20}),{code:'ipc/invalid-payload'});
  await assert.rejects(page({before:-1}),{code:'ipc/invalid-payload'});
});

test('U-115 legacy history stays quiet, per-room visibility cursors survive restart and replay only unseen incoming rows',async t=>{
  const f=fixture(t), invoke=f.invoke;
  post(f.runtime.workspaceStore,1);
  await f.restart(true);
  const boot=()=>invoke('runtime:bootstrap',{deferUsage:true,restoreUnread:true});
  assert.deepEqual((await boot()).unreadRooms,[]);
  const store=f.runtime.workspaceStore;
  const project=store.createProject({name:'旁路'},actor);
  const other=post(store,2,{roomId:project.id});
  post(store,3,{authorPrincipalId:'local-owner:owner',role:'user'});
  post(store,4,{audience:['local:other']});
  for(let n=5;n<=212;n++) post(store,n);
  const mark=messageId=>invoke('chat:markRead',{roomId,messageId});
  await assert.rejects(mark(other.messageId),{code:'chat/message-unavailable'});
  await assert.rejects(mark('m4'),{code:'chat/message-unavailable'});
  const read=async room=>{
    const rows=[];
    let after=room.after;
    do {
      const page=await invoke('chat:unread',{...room,after});
      assert.ok(page.rows.length<=100);
      rows.push(...page.rows); after=page.cursor;
    } while (after);
    return rows;
  };
  const initial=(await boot()).unreadRooms.find(r=>r.roomId===roomId);
  const unread=await read(initial);
  assert.equal(unread.length,208);assert.equal(unread[0].messageId,'m5');
  assert.equal(await mark('m209'),209);
  assert.equal(await mark('m6'),209);
  await f.restart();
  const rooms=(await boot()).unreadRooms;
  assert.deepEqual((await read(rooms.find(r=>r.roomId===roomId))).map(m=>m.messageId),['m210','m211','m212']);
  assert.deepEqual((await read(rooms.find(r=>r.roomId===project.id))).map(m=>m.messageId),['m2']);
  await mark('m212');
  assert.deepEqual((await boot()).unreadRooms.map(row=>row.roomId),[project.id]);
});

test('U-113 five terminal events coalesce into one history query and bootstrap, without refreshing a room already left',async()=>{
  let boots=0,pages=0;
  const current={current:roomId}, refresh=historyRefresh(async()=>boots++,async()=>pages++,current,assert.fail);
  for(let i=0;i<5;i++){refresh({roomId},false);refresh({roomId},true);}
  await Promise.resolve();
  assert.deepEqual([boots,pages],[1,1]);
  refresh({roomId},true);
  current.current='elsewhere';
  await Promise.resolve();
  assert.deepEqual([boots,pages],[2,1]);
});

test('U-147 across frames only skip completions present in both history and settled bootstrap',async()=>{
  const rows=Array.from({length:6},(_,i)=>({seq:i+1,messageId:'m'+i,runId:'run'+i,roomId}));
  const current={current:roomId}, page=Promise.withResolvers(), bootstrap=Promise.withResolvers();
  let boots=0,pages=0;
  const state=(seq,activeRuns=[])=>({roomSummaries:[{roomId,seq}],activeRuns});
  const reload=historyRefresh(async()=>++boots===1 ? bootstrap.promise : state(6),
    async()=>++pages===1 ? page.promise : {messages:rows},current,assert.fail);
  const frame=()=>new Promise(resolve=>setImmediate(resolve));
  const commit=i=>reload({...rows[i],status:'committed'},true);
  commit(0);
  await frame();
  commit(1);
  page.resolve({messages:rows.slice(0,5)});
  await frame();
  commit(2);
  bootstrap.resolve(state(5));
  await frame();
  commit(3);commit(4);
  await frame();
  assert.deepEqual([boots,pages],[1,1]);
  commit(5);
  await frame();
  assert.deepEqual([boots,pages],[2,2]);
  reload({roomId,choiceRecorded:true},false);
  await frame();
  assert.deepEqual([boots,pages],[2,3]);
  for (const incomplete of [state(4),state(5,[{runId:'run4'}])]) {
    let count=0;
    const check=historyRefresh(async()=>{count++;return incomplete;},async()=>({messages:rows}),current,assert.fail);
    check({...rows[0],status:'committed'},true);
    await frame();
    check({...rows[4],status:'committed'},true);
    await frame();
    assert.equal(count,2);
  }
});

test('U-115 notification targets carry only a room and exact message or approval/choice key',()=>{
  const event={type:'run_status',roomId,status:'committed',messageId:'m42',message:{text:'private'}};
  assert.deepEqual(notificationTarget(event),{roomId,messageId:'m42'});
  assert.equal(notificationTarget({...event,reason:'run/no-reply'}),null);
  assert.equal(notificationTarget({...event,status:'failed'}),null);
  assert.equal(notificationTarget({...event,messageId:undefined}),null);
  assert.deepEqual(notificationTarget({type:'approval_required',roomId,approval:{id:'a'}}),{roomId,cardKey:JSON.stringify([roomId,'approval','a'])});
  assert.deepEqual(notificationTarget({type:'interaction',roomId,interaction:{id:'q',status:'pending'}}),{roomId,cardKey:JSON.stringify([roomId,'choice','q'])});
});
