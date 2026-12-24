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
  const db = new (require('node:sqlite').DatabaseSync)(join(dataDir,'skills.sqlite'));
  db.exec('CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  db.prepare('INSERT INTO skills VALUES (?,?)').run('workplace-writing',JSON.stringify({
    id:'workplace-writing',source:'builtin',enabled:true,scope:'all',employeeIds:[],customized:true,
    name:'旧版写作示例',description:'旧版覆写',content:'旧版写作正文',injectionMode:'always_on',
  }));
  db.close();
  const secretService = new Map([['provider.deepseek','fixture-offline']]);
  let request = 0;
  const runtime = createCrewLinkRuntime({dataDir,localSkillDirs:[],secretService,streamFn(model,context,options) {
    const stream = new AssistantMessageEventStream();
    // Hold one turn until the user stops it. Never rely on a model's response time.
    if (context.messages.at(-1)?.role==='user' && JSON.stringify(context.messages.at(-1).content).includes('先核对预算')) {
      options.signal.addEventListener('abort',()=>stream.push({type:'error',reason:'aborted',
        error:{role:'assistant',content:[],errorMessage:'Stopped',stopReason:'aborted',model:model.id,api:model.api,provider:model.provider,timestamp:Date.now()}}),{once:true});
      return stream;
    }
    const questions = ['交付格式？','汇总口径？','补充说明？'].map(question=>({
      question,options:[{id:'a',label:'方案甲'},{id:'b',label:'方案乙'}],
    }));
    const first = !request++;
    const hasCatalog = context.messages[0].content.includes('[tech-validate]');
    const message = { role:'assistant', api:model.api, provider:model.provider, model:model.id, timestamp:Date.now(),
      content:first ? [{type:'toolCall',id:'ask-1',name:'ask_user_choice',arguments:{questions}}]
        : [{type:'text',text:hasCatalog ? '已按选择整理。' : '未收到技能目录'}],
      stopReason:first?'toolUse':'stop', usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{total:0}} };
    queueMicrotask(()=>stream.push({type:'done',reason:message.stopReason,message}));
    return stream;
  }});
  const service = createDesktopService({runtime,secretService,dataDir});
  const store=runtime.workspaceStore;
  const account=store.saveProviderAccount({vendor:'magpie',label:'测试账户',manualModels:['gpt-5','deepseek-v4-pro']},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'gpt-5',reasoningEffort:'low'},owner);
  const group=store.createProject({name:'周报组'},owner);
  const employee=store.createEmployee({id:'editor',name:'林一',role:'编辑',persona:'整理周报。'},owner);
  await store.setMember(group.id,'local:editor','coordinator',owner);
  store.appendMessage({roomId:group.id,role:'assistant',text:'周报底稿已收到。',authorLabel:employee.name,authorPrincipalId:'local:editor',
    audience:store.getProject(group.id).members.map(m=>m.principalId)},{kind:'local-employee',callerId:'runtime',employeeId:employee.id});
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
  const checkHeader=async ()=>{
    const areas=await page.locator('.chat-drag-space,.chat-header button,.chat-header h1').evaluateAll(nodes=>nodes.map(n=>{
      const r=n.getBoundingClientRect();
      return [n.classList.contains('chat-drag-space'),getComputedStyle(n).webkitAppRegion,r.width];
    }));
    assert.ok(areas.some(([space,region,width])=>space && region==='drag' && width>60));
    assert.ok(areas.every(([space,region])=>space || region==='no-drag'));
  };
  const checkWidth=async()=>{
    assert.deepEqual(await page.locator('.chat-header,.skill-detail,.person-detail,.employee-config,.choice-card,.choice-review,.workbench-members').evaluateAll(nodes=>
      nodes.filter(n=>!n.closest('[aria-hidden=true]') && n.clientWidth && n.scrollWidth>n.clientWidth+1).map(n=>n.className)),[]);
  };
  const openGroup=async()=>{
    await page.getByText('群聊',{exact:true}).click();
    await page.getByText('周报组',{exact:true}).first().click();
    await page.locator('.messages').getByText('周报底稿已收到。',{exact:true}).waitFor();
  };
  try {
    await page.locator('.chat-header').waitFor();
    await checkHeader();
    await button('设置').click();
    await page.getByText('技能',{exact:true}).first().click();
    await page.locator('.skill-filters button').filter({hasText:'内置'}).click();
    assert.equal(await page.locator('.skill-list .skill-open').count(),26);
    assert.equal(await button('配置旧版写作示例').count(),0);
    await page.getByRole('searchbox',{name:'搜索技能'}).fill('数据核对与报告复算');
    await button('配置数据核对与报告复算').click();
    await button('编辑正文').click();
    const editor=page.getByRole('textbox',{name:'技能正文'});
    const original=await editor.inputValue();
    await editor.fill(original+'\n先写时间。');
    await button('保存正文').click();
    await page.getByText('已自定义',{exact:true}).waitFor();
    await capture('skill');
    await checkWidth();
    await button('恢复默认').click();
    await page.getByText('已自定义',{exact:true}).waitFor({state:'hidden'});
    await button('编辑正文').click();
    assert.equal(await editor.inputValue(),original);
    await button('取消',page.locator('.skill-editor-actions')).click();
    await page.keyboard.press('Escape');
    await openGroup();
    const draft=page.getByRole('textbox',{name:'消息草稿'});
    await draft.fill('请安排周报');
    await button('展开对话详情').click();
    await page.getByRole('tab',{name:'成员与伙伴联结'}).click();
    const member='查看林一的资料';
    await button(member,page.locator('.workbench')).click();
    await page.locator('.person-detail').waitFor();
    await button('编辑员工').click();
    await page.getByLabel('工作说明',{exact:true}).fill('核对数字并整理周报。');
    await select('模型选择','gpt-5');
    await page.locator('.employee-config .form-grid [role=combobox]').last().click();
    await page.getByRole('option',{name:'高',exact:true}).click();
    await checkWidth();
    await capture('employee');
    await button('保存',page.getByRole('dialog')).click();
    await page.getByText('核对数字并整理周报。',{exact:true}).waitFor();
    await page.waitForFunction(async () => {
      const data=await window.crewlink.invoke('runtime:bootstrap');
      return data.employees.find(person=>person.id==='editor')?.reasoningEffort==='high';
    },null,{polling:150});
    await page.locator('.person-model-rows').getByText('高',{exact:true}).waitFor();
    assert.match(await page.locator('.person-model-rows').innerText(),/高/);
    const level=page.getByRole('slider',{name:'员工权限'});
    await level.press('Home');
    await page.waitForFunction(()=>document.querySelector('.person-detail input[type=range]')?.value==='0');
    await button('返回群信息').click();
    await button(member,page.locator('.workbench')).waitFor();
    await button('关闭详情').click();
    await button(member,page.locator('.messages')).click();
    await page.locator('.person-detail').waitFor();
    assert.equal(await draft.inputValue(),'请安排周报');
    assert.equal(await level.inputValue(),'0');
    assert.equal(await button('调整技能').count(),0);
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(760,560));
    await page.waitForFunction(()=>innerWidth===760);
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(()=>document.documentElement.dataset.theme='dark');
    await checkWidth(); await checkHeader(); await capture('group-dark');
    await button('关闭详情').click();
    await button('查找聊天记录').click();
    await page.locator('.chat-search-panel').waitFor();
    await button('查找聊天记录').click();
    await page.evaluate(()=>document.documentElement.dataset.theme='light');
    await button('发送').click();
    await page.locator('.dock-capsule').click();
    const card=page.locator('.choice-card');
    const primary=card.locator('.primary-button');
    assert.equal(await primary.innerText(),'下一题');
    await card.locator('label').filter({hasText:'方案乙'}).click();
    await button('补充条件',card).click();
    await card.getByRole('textbox',{name:'补充条件'}).fill('金额保留两位小数');
    await primary.click();
    await card.getByText('汇总口径？',{exact:true}).waitFor();
    assert.equal(await primary.innerText(),'下一题');
    await button('另行输入',card).click();
    const answer = card.getByRole('textbox',{name:'自定义回答'});
    await answer.fill('按区域');
    await answer.press('End');
    await answer.press('Enter');
    await answer.pressSequentially('A');
    await page.keyboard.insertText('区单列退货，空值和零分别统计。');
    assert.equal(await answer.inputValue(),'按区域\nA区单列退货，空值和零分别统计。');
    assert.ok(await answer.evaluate(el => el.clientHeight > 1.5 * parseFloat(getComputedStyle(el).lineHeight)));
    await checkWidth(); await capture('choice');
    await button('其余用推荐',card).click();
    await card.getByText('补充说明？',{exact:true}).waitFor();
    assert.equal(await primary.innerText(),'提交');
    await primary.click();
    await page.locator('.messages').getByText('已按选择整理。',{exact:true}).waitFor();
    const review=page.locator('.message-content > .choice-review');
    assert.equal(await review.locator('summary').innerText(),'已回答提问');
    await capture('answered');
    await review.locator('summary').click();
    await review.getByText('按区域',{exact:false}).waitFor();
    assert.match(await review.innerText(),/交付格式？.*方案乙.*金额保留两位小数.*汇总口径？.*按区域.*A区单列退货.*补充说明？.*方案甲/s);
    assert.equal(await review.locator('input,button').count(),0);
    await checkWidth(); await capture('review');
    await review.locator('summary').click();
    await button('过程',page.locator('.messages')).last().click();
    const manifest = page.locator('.trace-content .trace-manifest');
    await manifest.locator('summary').filter({hasText:'本轮上下文'}).click();
    await manifest.locator('[data-status="injected"]').getByText('技能目录',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1280,840));
    await page.reload();
    await openGroup();
    await review.locator('summary').click();
    await review.getByText('按区域',{exact:false}).waitFor();
    await review.locator('summary').click();
    const rows=page.locator('.chat-outbox li');
    async function send(text) {
      await draft.fill(text);
      await draft.press('Enter');
      await page.waitForFunction(()=>document.querySelector('textarea[aria-label="消息草稿"]').value==='');
    }
    await send('先核对预算');
    await button('停止').waitFor();
    await send('按含税');
    await send('只看华东');
    await rows.nth(1).waitFor();
    await draft.fill('另一个草稿');
    await button('编辑',rows.first()).click();
    await page.getByLabel('编辑待发消息').fill('含税，金额保留两位小数');
    await button('保存',rows.first()).click();
    await rows.first().getByText('含税，金额保留两位小数',{exact:true}).waitFor();
    assert.equal(await draft.inputValue(),'另一个草稿');
    await button('上移',rows.last()).click();
    await rows.first().getByText('只看华东',{exact:true}).waitFor();
    await checkWidth(); await capture('queue');
    await button('立即引导',rows.first()).click();
    await rows.nth(1).waitFor({state:'detached'});
    assert.match(await rows.first().innerText(),/金额保留/);
    await button('停止').click();
    await button('继续发送').waitFor();
    await page.reload();
    await openGroup();
    await button('继续发送').waitFor();
    assert.equal(await rows.count(),1);
    assert.equal(await draft.inputValue(),'另一个草稿');
    await capture('restored');
    await button('继续发送').click();
    await rows.first().waitFor({state:'detached'});
    const sent=page.locator('.messages').getByText('含税，金额保留两位小数',{exact:true});
    await sent.waitFor();
    assert.equal(await sent.count(),1);
    assert.deepEqual(errors,[]);
    console.log('Passed: skill edit, header, member, multiline answers, trace, reload, queue edit, reorder, steer, pause and resume.');
  } catch(e) {
    console.error(errors,(await page.locator('body').innerText()).slice(-1300));
    await capture('failure');
    throw e;
  }
}

async function launch() {
  const {_electron}=require('playwright');
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-round12-')));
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
