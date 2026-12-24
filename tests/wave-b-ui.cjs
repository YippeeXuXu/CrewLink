// Run after build:renderer, with Playwright on NODE_PATH. The test window is hidden.
// Optional CREWLINK_SCREENSHOTS points to a directory for visual inspection.
const { mkdtempSync, rmSync, realpathSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');

async function fixture() {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const { createCrewLinkRuntime } = await import('../packages/runtime/index.mjs');
  const { createDesktopService, DESKTOP_ACTOR: owner } = await import('../electron/desktop-service.mjs');
  const { IpcRouter, registerDesktopRoutes } = await import('../electron/ipc-router.mjs');
  const dataDir = process.env.CREWLINK_DATA_DIR;
  assert.ok(dataDir && dataDir.endsWith('isolated-store'));
  await app.whenReady();
  const { DocWorkerHost } = await import('../electron/doc-worker-host.mjs');
  const { sha256 } = await import('../packages/runtime/index.mjs');
  const { AssistantMessageEventStream } = await import('@earendil-works/pi-ai');
  const docWorkerHost = new DocWorkerHost({utilityProcess:require('electron').utilityProcess});
  const secretService = new Map();
  const runtime = createCrewLinkRuntime({dataDir,secretService,docWorkerHost,
    streamFn(model,context) {
      const stream = new AssistantMessageEventStream();
      const prompt = JSON.stringify(context.messages.at(-1).content);
      const text = ['更新奖金','补充门店全名','C54','B55'].every(value=>prompt.includes(value))
        ? '两处修改要求已核对。' : '已开始核对门店清单。';
      const message = { role:'assistant', content:[{type:'text',text}], api:model.api,
        provider:model.provider, model:model.id, timestamp:Date.now(), stopReason:'stop',
        usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{total:0}} };
      queueMicrotask(()=>stream.push({type:'done',reason:'stop',message}));
      return stream;
    }});
  const service = createDesktopService({runtime,secretService,dataDir,docWorkerHost,openPath:path=>{
    globalThis.openedDigest=sha256(require('node:fs').readFileSync(path)); return '';
  }});
  const store = runtime.workspaceStore;
  const account=store.saveProviderAccount({vendor:'magpie',label:'离线验收',manualModels:['writer']},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'writer',reasoningEffort:'off'},owner);
  const group = store.createProject({name:'门店复盘'},owner);
  const roomId = group.id;
  for (const [id,name] of [['editor','李悦'],['lead','张岚']]) {
    store.createEmployee({id,name},owner);
    await store.setMember(roomId,'local:'+id,id==='lead'?'coordinator':'executor',owner);
  }
  for (const title of ['运营例会','预算评审']) {
    const {id}=service.handlers['meeting:start']({roomId,title});
    const key={id,roomId};
    service.handlers['meeting:update']({...key,expectedRevision:1,notes:'核对清单'});
    await service.handlers['meeting:finish']({...key,expectedRevision:2});
    service.handlers['meeting:update']({...key,expectedRevision:3,minutes:title+'\n\n请在周五前核对门店清单。'});
  }
  const rows=Array.from({length:250},(_,i)=>(i+1)+',门店 '+(i+1)+',3000');
  const data=Buffer.from(rows.join('\n'));
  const {relPath}=await runtime.fileGateway.createDeliverable({projectId:roomId,relPath:'奖金.csv',data,uploadId:'initial',sha256:sha256(data),actor:owner});
  const {messageId}=store.appendMessage({ roomId, role:'assistant',authorLabel:'李悦',authorPrincipalId:'local:editor',
    text:'请核对 \x60'+relPath+'\x60',visibilityScope:'room_public',audience:store.getProject(roomId).members.map(item=>item.principalId) },
    {kind:'local-employee',callerId:'runtime',employeeId:'editor'});
  globalThis.expectedDigest=sha256(data);
  require('node:fs').writeFileSync(join(group.localDir,relPath),'同名新文件');
  const renderer = resolve(__dirname,'../dist/renderer/index.html');
  const window = new BrowserWindow({show:false,width:1280,height:840,webPreferences:{
    preload:resolve(__dirname,'../dist/preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true,
  }});
  const router = registerDesktopRoutes(new IpcRouter({fileUrl:pathToFileURL(renderer).href,webContentsId:window.webContents.id}),service);
  const detach = router.attach(ipcMain);
  app.once('before-quit',()=>{ detach(); service.close(); void runtime.close(); });
  await window.loadFile(renderer);
}

async function exercise(page, app) {
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  const button = name=>page.getByRole('button',{name,exact:true});
  const select = async (name,value)=>{
    await page.getByRole('combobox',{name,exact:true}).click();
    await page.getByRole('option',{name:value}).click();
  };
  const capture = async name=>{
    if (!process.env.CREWLINK_SCREENSHOTS) return;
    mkdirSync(process.env.CREWLINK_SCREENSHOTS,{recursive:true});
    for(const theme of ['light','dark']) {
      await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
      await page.screenshot({path:join(process.env.CREWLINK_SCREENSHOTS,name+'-'+theme+'.png'),scale:'css',animations:'disabled'});
    }
    await page.evaluate(()=>document.documentElement.dataset.theme='light');
  };
  const width = async (w,h)=>{
    await app.evaluate(({BrowserWindow},[w,h])=>BrowserWindow.getAllWindows()[0].setContentSize(w,h),[w,h]);
    await page.waitForFunction(width=>window.innerWidth===width,w);
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert.deepEqual(await page.locator('.meeting-footer,.meeting-layout,.meeting-content').evaluateAll(nodes=>
      nodes.filter(node=>node.scrollWidth > node.clientWidth+1).map(node=>node.className)),[]);
  };
  const history = async title => {
    await button('历史记录').click();
    await page.locator('.meeting-record').filter({hasText:title}).click();
    await page.locator('.chat-drawer-head h2').filter({hasText:title}).waitFor();
  };
  try {
    await page.getByText('群聊',{exact:true}).click();
    await page.getByText('门店复盘',{exact:true}).first().click();
    await button('会议录音与纪要').click();
    await history('运营例会');
    const minutes = page.getByRole('textbox',{name:'会议纪要',exact:true});
    await minutes.fill('请张岚核对门店清单。');
    await history('预算评审');
    await history('运营例会');
    assert.equal(await minutes.inputValue(),'请张岚核对门店清单。');
    await minutes.fill('请张岚周五前核对门店清单。');
    await page.getByText('已自动保存',{exact:true}).waitFor();
    assert.match(await page.getByRole('combobox',{name:'行动项负责人'}).innerText(),/张岚/);
    await capture('meeting');
    await width(760,560);
    await capture('narrow');
    await button('仅发纪要').click();
    await page.getByText('纪要已发群',{exact:true}).waitFor();
    await select('行动项负责人',/李悦/);
    await button('发群并派活').click();
    await page.getByText('已发群并派活',{exact:true}).waitFor();
    const posts = await page.evaluate(async () => {
      const info=await window.crewlink.invoke('runtime:bootstrap');
      return window.crewlink.invoke('chat:listMessages',{projectId:info.projects.find(p=>p.name==='门店复盘').id});
    });
    assert.ok(posts.some(m=>m.meetingSource?.employeeId==='editor' && m.text.includes('@李悦')));
    await button('收起会议记录').click();
    await width(1280,840);
    await page.locator('article').getByText(/奖金\.csv/).first().click();
    assert.equal(await app.evaluate(()=>globalThis.openedDigest===globalThis.expectedDigest),true);
    assert.equal(await page.locator('.delivery-pane').count(),0);
    const article=page.locator('article').filter({hasText:'奖金.csv'}).first();
    await article.locator('.bubble').click({button:'right'});
    await article.getByRole('menuitem',{name:'引用',exact:true}).click();
    const draft=page.getByRole('textbox',{name:'消息草稿'});
    await page.getByText(/奖金.csv · 第 1 版/).first().waitFor();
    await draft.fill('更新奖金 C54，补充门店全名 B55');
    await capture('file-quote');
    await width(760,560);
    await capture('file-quote-narrow');
    assert.match(await page.getByRole('combobox',{name:'回复员工'}).innerText(),/李悦/);
    await button('发送').click();
    await page.waitForFunction(()=>document.querySelector('[aria-label="消息草稿"]').value==='');
    await page.waitForFunction(async projectId=>{
      const rows=await window.crewlink.invoke('chat:listMessages',{projectId});
      return rows.some(m=>m.authorPrincipalId==='local:editor' && m.text==='两处修改要求已核对。');
    },posts[0].roomId,{polling:100});
    assert.deepEqual(errors,[]);
    console.log('Wave B UI passed: history, draft, coordinator, selected member, publish, native snapshot opening and quoted file revision.');
  } catch(error) {
    console.error(error,errors);
    if (page.isClosed()) throw error;
    await capture('failure');
    console.error((await page.locator('body').innerText()).slice(-1300),errors);
    throw error;
  }
}

async function launch() {
  const { _electron } = require('playwright');
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-wave-b-')));
  let app;
  try {
    app=await _electron.launch({executablePath:process.env.CREWLINK_TEST_ELECTRON || require('electron'),args:['--user-data-dir='+join(dir,'chromium'),__filename],timeout:15000,
      env:{...process.env,CREWLINK_DATA_DIR:join(dir,'isolated-store')}});
    app.on('console',message=>{ if(message.type()==='error') console.error(message.text()); });
    await exercise(await app.firstWindow({timeout:15000}),app);
  } finally {
    await app?.close();
    rmSync(dir,{recursive:true,force:true});
  }
}
(process.versions.electron ? fixture() : launch()).catch(error=>{console.error(error);process.exit(1);});
