// npm run build:renderer && node tests/wave-c-performance.cjs
// Runs exclusively in a disposable profile. Timings exclude fixture creation and Electron process launch.
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { mkdtempSync, realpathSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
if (!process.versions.electron) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-wave-c-')));
  try {
    const child=spawnSync(require('electron'),[__filename],{stdio:'inherit',env:{...process.env,CREWLINK_DATA_DIR:dir}});
    process.exitCode=child.status ?? 1;
  } finally { rmSync(dir,{recursive:true,force:true}); }
  return;
}
const { app, BrowserWindow, ipcMain } = require('electron');
const dir=process.env.CREWLINK_DATA_DIR;
assert.ok(dir && dir.includes('crewlink-wave-c-'));
app.setPath('userData',dir);
const dataDir = process.env.CREWLINK_DATA_DIR = join(dir,'profile');
async function measure() {
  await app.whenReady();
  const { createCrewLinkRuntime } = await import('../packages/runtime/index.mjs');
  const { createDesktopService, DESKTOP_ACTOR: owner } = await import('../electron/desktop-service.mjs');
  const { IpcRouter, registerDesktopRoutes } = await import('../electron/ipc-router.mjs');
  const secretService = new Map();
  const open = () => {
    const runtime = createCrewLinkRuntime({ dataDir,secretService });
    return { runtime, service:createDesktopService({ dataDir,secretService,runtime }) };
  };
  const seed = open();
  const store = seed.runtime.workspaceStore;
  const append = (db,roomId,i)=>db.appendMessage({ roomId, messageId:roomId+'-'+i, role:'assistant',
    runId:'run-'+i, authorLabel:'员工',authorPrincipalId:'local:steward', visibilityScope:'room_public',
    audience:['local-owner:owner'],text:'回访记录 '+i+' 核对各门店上周订单、退货与库存。' },owner);
  for (const id of ['alpha','beta']) {
    // The schedule below explicitly targets the steward. New groups do not include it by default.
    store.createProject({id,name:id,includeSteward:true},owner);
    for (let i=1;i<=1000;i++) append(store,id,i);
    store.markRead?.(id,id+'-1000',owner);
  }
  for (let i=0;i<10000;i++) seed.runtime.usageLedger.recordAttempt({attemptId:'u'+i,runId:'r'+i,employeeId:'steward',
    projectId:'alpha',provider:'fixture',model:'offline',status:'provider_reported',inputTokens:10,outputTokens:5,
    cachedTokens:0,cacheWriteTokens:0,outcome:'succeeded'},owner);
  await seed.service.close(); await seed.runtime.close();
  const start = performance.now();
  const {runtime, service} = open();
  const renderer = resolve(__dirname,'../dist/renderer/index.html');
  const win = new BrowserWindow({show:false,width:1280,height:840,webPreferences:{
    preload:resolve(__dirname,'../dist/preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,
    backgroundThrottling:false,webSecurity:true}});
  const wc = win.webContents;
  const router = registerDesktopRoutes(new IpcRouter({fileUrl:pathToFileURL(renderer).href,webContentsId:wc.id}),service);
  let boots=0,loads=0,bootstrapMs,reads=0;
  const detach=router.attach({handle(name,handler){ipcMain.handle(name,(...args)=>{
    if(name==='crewlink:runtime:bootstrap') {
      boots++;
      const started=performance.now();
      return handler(...args).finally(()=>bootstrapMs ??= performance.now()-started);
    }
    if(name==='crewlink:chat:listMessages') loads++;
    if(name==='crewlink:chat:markRead') reads++;
    return handler(...args);
  });},removeHandler:name=>ipcMain.removeHandler(name)});
  const js=code=>wc.executeJavaScript(code).catch(error=>{console.error(code);throw error;});
  const wait=expr=>js(`new Promise((resolve,reject)=>{let n=0;function check(){if(${expr})resolve();else if(++n>300) reject(Error(document.body.innerText.slice(0,500)));else requestAnimationFrame(check)}check()})`);
  await win.loadFile(renderer);
  await wait("document.querySelector('#rooms-group')?.parentElement.previousElementSibling?.innerText.includes('2')");
  const cold=performance.now()-start;
  await js("document.querySelector('[aria-controls=rooms-group]').click()");
  await wait("document.querySelector('[title=alpha]')");
  const timings=[];
  for(const id of ['beta','alpha','beta','alpha']) {
    const then=performance.now();
    await js("document.querySelector('[title="+id+"]').click()");
    await wait("document.querySelector('[data-message-id="+id+"-1000]')?.getBoundingClientRect().height");
    timings.push(performance.now()-then);
  }
  const articles=await js("document.querySelectorAll('[data-message-id]').length");
  boots=loads=0;
  const then=performance.now();
  for(let i=1001;i<=1005;i++){
    const message=append(runtime.workspaceStore,'alpha',i);
    wc.send('crewlink:event',{type:'run_status',status:'committed',roomId:'alpha',runId:message.runId,messageId:message.messageId});
  }
  await wait("document.querySelector('[data-message-id=alpha-1005]')?.getBoundingClientRect().height");
  const burst=performance.now()-then;
  await js('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())))');
  console.log(JSON.stringify({cold,bootstrapMs,timings,articles,burst,boots,loads}));
  if(runtime.workspaceStore.markRead) {
    assert.equal(boots,1); assert.equal(loads,1);
    assert.equal(articles,60);
    const paint=()=>js('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())))');
    await js("document.querySelector('.messages').scrollTop=450");
    await paint();
    const anchor=()=>js(`(()=>{const root=document.querySelector('.messages'), top=root.getBoundingClientRect().top;
      const row=[...root.querySelectorAll('[data-message-id]')].find(node=>node.getBoundingClientRect().bottom>top);
      return [row.dataset.messageId,Math.round(row.getBoundingClientRect().top-top)];})()`);
    const before=await anchor();
    await js("document.querySelector('.history-page').click()");
    await wait("document.querySelector('[data-message-id=alpha-900]')");
    await paint();
    assert.deepEqual(await anchor(),before);
    loads=0;
    wc.send('crewlink:event',{type:'notification_open',target:{roomId:'beta',messageId:'beta-4'}});
    await wait("document.querySelector('[data-message-id=beta-4].message-highlight')");
    await paint();
    assert.equal(loads,1,'old notification goes directly to the target page');
    assert.ok(await js(`(()=>{const box=document.querySelector('.messages').getBoundingClientRect();
      const row=document.querySelector('[data-message-id=beta-4]').getBoundingClientRect();
      return row.top>=box.top && row.bottom<=box.bottom;})()`));
    await js("document.querySelector('[title=alpha]').click()");
    await wait("document.querySelector('[data-message-id="+before[0]+"]')");
    await paint();
    assert.deepEqual(await anchor(),before);
    assert.equal(reads,0,'background windows must never advance read cursors');
    const capture=async name=>{
      const output=process.env.CREWLINK_SCREENSHOTS;
      if (!output) return;
      const {mkdirSync,writeFileSync}=require('node:fs');
      mkdirSync(output,{recursive:true});
      for (const theme of ['light','dark']) {
        await js("document.documentElement.dataset.theme='"+theme+"'");
        await paint();
        const frame=await win.capturePage();
        writeFileSync(join(output,name+'-'+theme+'.png'),frame.toPNG());
      }
    };
    const click=async selector=>{
      const node='document.querySelector('+JSON.stringify(selector)+')';
      await wait(node);
      await js(node+'.click()');
    };
    await click('button[aria-label="查找聊天记录"]');
    await wait('document.querySelector(".chat-search-panel")');
    await click('button[aria-label="搜索范围"]');
    await wait("document.querySelectorAll('[role=option]').length>=2");
    await click('[role=option][data-index="1"]');
    await js(`(()=>{
      const input=document.querySelector('input[aria-label="搜索聊天记录"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'回访记录');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await wait("document.querySelectorAll('.search-result').length===50 && document.querySelector('.search-room')");
    await capture('search');
    await click('.search-more');
    await wait("document.querySelectorAll('.search-result').length===100");
    await js("document.querySelector('.search-results').scrollTop=2300");
    await paint();
    const previousTop=await js("document.querySelector('.search-results').scrollTop");
    await js("document.querySelectorAll('.search-result')[30].querySelector('button').click()");
    await wait("document.querySelector('[data-message-id^=beta-].message-highlight')");
    await click('button[aria-label="查找聊天记录"]');
    await wait("document.querySelectorAll('.search-result').length===100");
    await paint();
    assert.equal(await js("document.querySelector('.search-results').scrollTop"),previousTop);
    await click('button[aria-label="关闭聊天记录搜索"]');
    const task=runtime.scheduler.create({title:'门店周报',targetType:'project',roomId:'beta',employeeId:'steward',
      cronExpr:'0 9 * * 1',prompt:'汇总各门店返单情况',enabled:false});
    const now=Date.now(), schedules=runtime.workspaceStore.schedules;
    schedules.claim(task.id,now-5000,false);
    schedules.finish(task.id,now,null,false,{chainRootId:'beta-950',members:[
      {role:'lead',employeeName:'张岚',status:'succeeded',triggerMessageId:'beta-950',summary:'请分组核对本周订单。'},
      {role:'member',employeeName:'李悦',status:'succeeded',messageId:'beta-952',files:['deliverables/门店周报.xlsx']},
      {role:'member',employeeName:'吴敏',status:'failed'},
      {role:'summary',employeeName:'张岚',status:'succeeded',summary:'订单已核对，退货明细待补。'}
    ]});
    await click('button[aria-label="定时任务"]');
    await wait("document.querySelector('.schedule-card')");
    await click('.schedule-card [aria-expanded]');
    await wait("document.querySelectorAll('.schedule-member').length===4");
    assert.ok(await js("document.querySelector('.schedule-card').innerText.includes('仅重跑失败成员')"));
    await capture('schedule');
    await click('.schedule-member .text-button');
    await wait("document.querySelector('[data-message-id=beta-952].message-highlight')");
  }
  detach(); await service.close(); await runtime.close();
}
measure().then(()=>app.exit(0),error=>{console.error(error);app.exit(1);});
