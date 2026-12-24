// After build:renderer, run with Playwright on NODE_PATH. No network or real profile.
const { mkdtempSync, rmSync, realpathSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');

async function fixture() {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const { createCrewLinkRuntime } = await import('../packages/runtime/index.mjs');
  const { createDesktopService, DESKTOP_ACTOR:owner } = await import('../electron/desktop-service.mjs');
  const { IpcRouter, registerDesktopRoutes } = await import('../electron/ipc-router.mjs');
  const { AssistantMessageEventStream } = await import('@earendil-works/pi-ai');
  const dataDir = process.env.CREWLINK_DATA_DIR;
  assert.ok(dataDir?.endsWith('isolated-store'));
  await app.whenReady();
  mkdirSync(dataDir,{recursive:true});
  const {handoffSections}=await import('../packages/runtime/context-compaction.mjs');
  const secretService = new Map();
  const runtime = createCrewLinkRuntime({dataDir,localSkillDirs:[],secretService,streamFn(model,context) {
    const stream=new AssistantMessageEventStream();
    const compact=context.systemPrompt?.includes('上下文交接');
    const items=['核对华东区域本月订单。','使用最终确认的含税价。','按订单编号去重。','已完成金额核对，待出表。','已验证单价为 128 元。','已读订单原表。','尚未交付。','林一核对金额。','无','无','按区域汇总。'];
    const summary=handoffSections.map((heading,i)=>(i+1)+'. '+heading+'：'+items[i]).join('\n');
    const text=compact?summary:JSON.stringify(context.messages).includes('已验证单价')?'已按阶段摘要核对订单。':'未收到交接。';
    const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),content:[{type:'text',text}],
      stopReason:'stop',usage:{input:80,output:50,cacheRead:0,cacheWrite:0,totalTokens:130,cost:{total:0}}};
    setTimeout(()=>stream.push({type:'done',reason:'stop',message}),compact?950:20);
    return stream;
  }});
  const service=createDesktopService({runtime,secretService,dataDir});
  const store=runtime.workspaceStore;
  const account=store.saveProviderAccount({vendor:'magpie',label:'测试账户',manualModels:['writer','editor'],contextWindowByModel:{writer:64000,editor:128000}},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'writer',reasoningEffort:'off'},owner);
  const group=store.createProject({name:'订单核对组',includeSteward:true},owner);
  store.createEmployee({id:'editor',name:'林一',role:'会计',persona:'核对订单与税额。'},owner);
  await store.setMember(group.id,'local:editor','coordinator',owner);
  const audience=store.getProject(group.id).members.map(m=>m.principalId);
  for(let i=0;i<22;i++) store.appendMessage({roomId:group.id,role:'user',text:'第'+(i+1)+'批订单，已验证单价为 128 元。'+'按订单编号去重，核对含税价。'.repeat(120),audience},owner);
  store.appendMessage({roomId:group.id,role:'user',text:'本月订单请按区域汇总。',audience},owner);
  const renderer=resolve(__dirname,'../dist/renderer/index.html');
  const win = new BrowserWindow({show:false,width:1280,height:840,titleBarStyle:process.platform==='darwin'?'hiddenInset':'hidden',
    ...(process.platform==='win32' && {titleBarOverlay:{height:32}}),
    webPreferences:{preload:resolve(__dirname,'../dist/preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true}});
  const router=registerDesktopRoutes(new IpcRouter({fileUrl:pathToFileURL(renderer).href,webContentsId:win.webContents.id}),service);
  const detach=router.attach(ipcMain);
  const stop=service.subscribe(event=>win.webContents.send('crewlink:event',event));
  app.once('before-quit',()=>{stop();detach();service.close();void runtime.close();});
  await win.loadFile(renderer);
}

async function exercise(page, app) {
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
  const capture=async name=>{
    if (!process.env.CREWLINK_SCREENSHOTS) return;
    mkdirSync(process.env.CREWLINK_SCREENSHOTS,{recursive:true});
    await page.screenshot({path:join(process.env.CREWLINK_SCREENSHOTS,name+'.png'),scale:'css',animations:'disabled'});
  };
  const select=async (name,option)=>{
    await page.getByRole('combobox',{name,exact:true}).click();
    await page.getByRole('option',{name:option,exact:true}).click();
  };
  const settings=page.locator('[data-setting-id="compaction"]'), panel=page.locator('.knowledge-conversation');
  const noOverflow=async()=>assert.deepEqual(await page.locator('.compact-settings,.compact-settings .setting-row,.knowledge-conversation,.knowledge-summary,.modal-body').evaluateAll(nodes=>nodes.filter(n=>n.clientWidth&&n.scrollWidth>n.clientWidth+1).map(n=>n.className)),[]);
  const close=async()=>{await page.keyboard.press('Escape');await page.getByRole('dialog').waitFor({state:'hidden'});};
  const open=async()=>{await button('会话记忆与压缩').click();await panel.locator('.knowledge-context-status').waitFor();};
  const ratios=['轻量压缩触发比例','AI 压缩触发比例','目标占用下限','目标占用上限'];
  const fields=ratios.map(label=>settings.getByLabel(label,{exact:true}));
  try {
    await page.locator('.chat-header').waitFor();
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(()=>document.documentElement.dataset.theme='light');
    await button('设置').click();
    await settings.scrollIntoViewIfNeeded();
    const toggle=settings.getByRole('switch');
    assert.ok(await toggle.isChecked());
    await toggle.click();
    await page.waitForFunction(()=>document.querySelector('.compact-settings input[role=switch]')?.checked===false);
    await toggle.click();
    await page.waitForFunction(()=>document.querySelector('.compact-settings input[role=switch]')?.checked===true);
    await select('压缩模型','editor');
    await settings.getByRole('combobox').filter({hasText:'editor'}).waitFor();
    assert.deepEqual(await Promise.all(fields.map(field=>field.inputValue())),['80','85','30','40']);
    await fields[0].fill('90');
    assert.ok(await button('保存比例').isDisabled());
    const values=['78','84','29','39'];
    for (const [i,field] of fields.entries()) await field.fill(values[i]);
    await button('保存比例').click();
    await page.waitForFunction(()=>document.querySelector('.compact-settings button.secondary-button')?.disabled && !document.querySelector('.compact-settings input:disabled'));
    await settings.evaluate(node=>node.scrollIntoView({block:'center'}));
    await noOverflow(); await capture('settings-light');
    await close();
    await button('设置').click();
    await settings.scrollIntoViewIfNeeded();
    assert.deepEqual(await Promise.all(fields.map(field=>field.inputValue())),values);
    assert.equal(await settings.getByRole('combobox').innerText(),'editor');
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(760,560));
    await page.waitForFunction(()=>innerWidth===760);
    await page.evaluate(()=>document.documentElement.dataset.theme='dark');
    await settings.evaluate(node=>node.scrollIntoView({block:'center'}));
    await noOverflow(); await capture('settings-dark-narrow');
    await close();
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1280,840));
    await page.waitForFunction(()=>innerWidth===1280);
    await page.getByText('群聊',{exact:true}).click();
    await page.getByText('订单核对组',{exact:true}).first().click();
    await page.locator('.messages').getByText('本月订单请按区域汇总。',{exact:true}).waitFor();
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(760,560));
    await page.waitForFunction(()=>innerWidth===760);
    await page.getByRole('textbox',{name:'消息草稿'}).fill('请按订单编号核对。');
    await button('发送').click();
    await page.getByText('正在整理上下文…',{exact:false}).first().waitFor();
    await capture('activity');
    await page.locator('.messages').getByText('已按阶段摘要核对订单。',{exact:true}).waitFor();
    assert.equal(await page.locator('.messages').getByText('已验证单价为 128 元。',{exact:true}).count(),0);
    await open();
    await panel.locator('.knowledge-summary').waitFor();
    assert.match(await panel.innerText(),/压缩前.*压缩后.*释放/);
    await noOverflow(); await capture('summary-dark-narrow');
    await panel.locator('summary').click();
    const source=button('查看原消息',panel).first();
    await source.scrollIntoViewIfNeeded(); await noOverflow(); await capture('sources-dark-narrow');
    await source.click();
    await panel.waitFor({state:'hidden'});
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1280,840));
    await page.evaluate(()=>document.documentElement.dataset.theme='light');
    await open();
    await panel.locator('.knowledge-summary').waitFor(); await capture('summary-light');
    await button('更新阶段摘要',panel).click();
    await button('停止整理',panel).click();
    await button('更新阶段摘要',panel).waitFor();
    assert.match(await panel.locator('.knowledge-summary').innerText(),/已验证单价/);
    await button('更新阶段摘要',panel).click();
    await button('更新阶段摘要',panel).waitFor();
    assert.equal(await panel.locator('.error').count(),0);
    await button('恢复原始上下文',panel).click();
    await panel.getByText('已恢复原始上下文').waitFor();
    await button('立即压缩',panel).click();
    await panel.locator('.knowledge-summary').waitFor();
    await noOverflow();
    await close();
    assert.deepEqual(errors,[]);
    console.log('U-136 Electron passed: settings, live activity, handoff, sources, stop, update, restore, manual, light/dark, 760×560.');
  } catch(e) {
    console.error(errors,(await page.locator('body').innerText()).slice(-1300));
    await capture('failure');
    throw e;
  }
}

async function launch() {
  const {_electron}=require('playwright');
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-u136-')));
  let app;
  try {
    app=await _electron.launch({executablePath:process.env.CREWLINK_TEST_ELECTRON || require('electron'),
      args:['--user-data-dir='+join(dir,'chromium'),__filename],timeout:20000,env:{...process.env,CREWLINK_DATA_DIR:join(dir,'isolated-store')}});
    await exercise(await app.firstWindow(),app);
  } finally {
    await app?.close();
    rmSync(dir,{recursive:true,force:true});
  }
}
(process.versions.electron ? fixture() : launch()).catch(error=>{console.error(error);process.exit(1);});
