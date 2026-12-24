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
  const secretService = new Map();
  const runtime = createCrewLinkRuntime({dataDir,secretService});
  const service = createDesktopService({runtime,secretService,dataDir});
  const store = runtime.workspaceStore;
  const account = store.saveProviderAccount({vendor:'magpie',label:'测试供应',manualModels:['gpt-5','deepseek-v4-pro']},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'gpt-5',reasoningEffort:'low'},owner);
  const first = store.createProject({name:'产品审阅',sandboxLimit:'read_only'},owner);
  store.createProject({name:'资料整理'},owner);
  for (const name of ['Anna','Beth','Cole','Dana','Eric','Fran']) {
    const person = store.createEmployee({name,role:'编辑'},owner);
    await store.setMember(first.id,'local:'+person.id,'executor',owner);
  }
  for(let i=0;i<28;i++) runtime.knowledge.save({scope:'personal',title:'汇总第 '+i+' 期',text:'核对销售进度与项目安排。'},owner);
  for (let i=1;i<=8;i++) service.handlers['schedules:create']({
    title:'周报核对 '+i, targetType:'dm', employeeId:'steward', roomId:'private:local-owner:owner:steward',
    prompt:'核对收入和支出。\n'.repeat(12)+'末行核对完成', cronExpr:'0 17 * * 5', enabled:false,
  });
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
    assert.deepEqual(await page.locator('.team-page,.team-batch-bar,dialog[open],.settings-body,.knowledge-editor').evaluateAll(nodes=>
      nodes.filter(node=>node.scrollWidth > node.clientWidth+1).map(node=>node.className)),[]);
  };
  const invoke = method=>page.evaluate(name=>window.crewlink.invoke(name),method);
  try {
    await button('团队').click();
    await select('按项目筛选','产品审阅');
    await select('按岗位筛选','编辑');
    await select('按模型筛选',/gpt-5/i);
    await button('批量配置').click();
    await button('全选当前').click();
    assert.equal(await page.locator('.team-pick input:checked').count(),6);
    await width(760,560);
    await capture('team');
    await button('配置 6 人').click();
    await select('模型选择','deepseek-v4-pro');
    await select('员工权限','完全访问');
    assert.ok(await button('应用变更').isDisabled());
    await button('确认允许').click();
    assert.ok(await button('应用变更').isEnabled());
    assert.match(await page.locator('.team-batch-preview').innerText(),/1 个项目/);
    await capture('batch');
    assert.ok(await page.locator('.team-batch-preview').evaluate(el=>
      el.getBoundingClientRect().bottom <= el.closest('.modal-body').getBoundingClientRect().bottom+1));
    await button('应用变更').click();
    await button('撤销').waitFor();
    const changed=(await invoke('runtime:bootstrap')).employees.filter(row=>row.role==='编辑');
    assert.equal(changed.length,6);
    assert.ok(changed.every(row=>row.sandbox==='danger_full_access' && row.modelId==='deepseek-v4-pro'));
    await button('撤销').click();
    await button('撤销').waitFor({state:'hidden'});
    assert.ok((await invoke('runtime:bootstrap')).employees.every(row=>row.sandbox==='workspace_write' && !row.modelId));
    await width(1280,840);
    await button('消息').click();
    const groups = page.locator('[aria-controls=rooms-group]');
    if (await groups.getAttribute('aria-expanded') === 'false') await groups.click();
    await page.locator('button[title="产品审阅"]').click();
    await button('展开对话详情').click();
    await page.getByRole('tab',{name:'成员与伙伴联结'}).click();
    const members = page.locator('.project-member-list .project-member-name');
    const role = page.locator('button.project-role[aria-label^="Anna的项目角色"]');
    await role.waitFor();
    const order = await members.allTextContents();
    const roleTop = (await role.boundingBox()).y;
    for (const next of ['协调员','执行人']) {
      if (next === '协调员') {
        await role.click();
        await page.getByRole('menuitemradio',{name:next}).click();
      } else {
        await role.press('Enter');
        await page.keyboard.press('End');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Enter');
      }
      await page.waitForFunction(name => {
        const trigger = document.querySelector('button.project-role[aria-label^="Anna的项目角色"]');
        return trigger?.textContent === name && trigger.getAttribute('aria-disabled') === 'false';
      }, next);
      assert.deepEqual(await members.allTextContents(), order);
      assert.equal((await role.boundingBox()).y, roleTop);
      assert.ok(await role.evaluate(node => document.activeElement === node));
    }
    await capture('roles');
    await button('设置').click();
    await button('记忆知识库').click();
    const search = page.getByRole('searchbox',{name:'搜索记忆'});
    await search.fill('汇总');
    const row=page.locator('.memory-row').nth(14);
    const title=await row.locator('strong').innerText();
    const entry=async()=> (await invoke('knowledge:library')).entries.filter(e=>e.title===title);
    const [before]=await entry();
    const pane = page.locator('.settings-body');
    await row.evaluate(el=>el.scrollIntoView({block:'center'}));
    const scroll = ()=>pane.evaluate(el=>el.scrollTop);
    const top = await scroll();
    assert.ok(top>300);
    await row.getByText('编辑',{exact:true}).click();
    await select('分类','项目背景');
    await select('所属项目','产品审阅');
    await capture('knowledge');
    await button('保存修改').click();
    await page.locator('.knowledge-editor').waitFor({state:'hidden'});
    assert.equal(await search.inputValue(),'汇总');
    assert.equal(await scroll(),top);
    const [moved]=await entry();
    assert.equal(moved.id,before.id);
    assert.equal(moved.revision,before.revision+1);
    assert.equal(moved.scope,'project');
    await row.getByText('编辑',{exact:true}).click();
    await button('复制到项目').click();
    await width(760,560);
    await page.locator('.knowledge-editor').evaluate(el=>el.scrollIntoView({block:'start'}));
    await capture('copy');
    await button('保存副本').click();
    await page.locator('.knowledge-editor').waitFor({state:'hidden'});
    assert.equal(await search.inputValue(),'汇总');
    const copies=await entry();
    assert.equal(copies.length,2);
    assert.equal(new Set(copies.map(e=>e.projectId)).size,2);
    assert.equal(copies.find(e=>e.id===before.id).revision,moved.revision);
    const nav = page.locator('.settings-nav > button');
    assert.equal(await nav.count(),13);
    for (const [w,h,columns] of [[1440,900,3],[760,560,2],[420,650,1]]) {
      await width(w,h);
      const close = await button('关闭设置').boundingBox();
      for (let i=0;i<13;i++) {
        await nav.nth(i).click();
        const title = await pane.locator('.settings-heading h3').innerText();
        assert.equal(title,i === 0 ? '个人资料' : await nav.nth(i).innerText());
        if (title === '定时任务' || title === '技能') {
          const grid = pane.locator('.settings-card-grid');
          await grid.locator('article').first().waitFor();
          assert.equal(await grid.evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),columns);
        }
        if (title === '模型与引擎' || title === '运行与审计') {
          const summary = pane.locator('summary').filter({hasText:title === '模型与引擎' ? '按员工配置' : '运行记录'});
          await summary.waitFor();
          assert.equal(await summary.evaluate(el=>el.parentElement.open),false);
          await summary.click();
          await pane.locator(title === '模型与引擎' ? '[aria-label$="的副手模型"]' : '.audit-filter').first().waitFor();
          await summary.click();
        }
        if (title === 'MCP 与工具权限') await pane.getByRole('button',{name:'配置',exact:true}).first().click();
        assert.deepEqual(await button('关闭设置').boundingBox(),close);
        const problems = await pane.evaluate(body=>{
          const head = body.querySelector('.settings-heading').getBoundingClientRect();
          return [body,...body.querySelectorAll(':scope > :not([popover]),.heatmap-calendar,.heatmap-grid,.heatmap-dates,.settings-card-grid,.schedule-card,.skill-card,.mcp-summary')]
            .filter(el=>{
              const box = el.getBoundingClientRect();
              return box.width && (el.scrollWidth > el.clientWidth+1 || (el.parentElement === body &&
                (Math.abs(box.left-head.left)>1 || Math.abs(box.right-head.right)>1)));
            }).map(el=>el.className);
        });
        assert.deepEqual(problems,[],w+' '+title+' '+problems.join(', '));
        await capture('settings-'+w+'-'+i);
      }
    }
    await width(760,560);
    await page.locator('.settings-nav').getByText('定时任务',{exact:true}).click();
    const history = pane.locator('.schedule-actions [aria-haspopup=dialog]').first();
    await history.click();
    await page.getByRole('dialog',{name:/^运行记录/}).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog',{name:/^运行记录/}).waitFor({state:'hidden'});
    assert.ok(await history.evaluate(el=>el === document.activeElement && el.closest('dialog').open));
    await pane.locator('.schedule-actions [aria-haspopup=menu]').first().click();
    await page.getByRole('menuitem',{name:'编辑',exact:true}).click();
    const editor = page.locator('.schedule-editor');
    const prompt = editor.locator('textarea');
    await prompt.focus();
    await prompt.press('ControlOrMeta+End');
    assert.ok(await prompt.evaluate(el=>el.selectionEnd===el.value.length && el.scrollTop>0 &&
      Math.abs(el.scrollHeight-el.scrollTop-el.clientHeight)<=1 && el.clientHeight%parseFloat(getComputedStyle(el).lineHeight)===0));
    assert.ok(await editor.evaluate(form=>{
      const body=form.querySelector('.modal-body'), fields=body.querySelector('fieldset');
      const controls=[...body.querySelectorAll('.select-trigger,input[type=time],input[name=timezone]')];
      const surfaces=controls.map(el=>{const css=getComputedStyle(el);return [css.backgroundColor,css.border,css.borderRadius].join(' ');});
      return body.scrollHeight>body.clientHeight && fields.scrollHeight<=fields.clientHeight+1 &&
        controls.length>=4 && new Set(surfaces).size===1;
    }));
    await capture('schedule-end');
    await editor.getByRole('button',{name:'取消'}).click();
    assert.deepEqual(errors,[]);
    console.log('Team 6/6 updated and restored. Knowledge moved and copied. Search retained, scroll restored to '+top+'.');
  } catch(error) {
    await capture('failure');
    console.error((await page.locator('body').innerText()).slice(-1300),errors);
    throw error;
  }
}

async function launch() {
  const { _electron } = require('playwright');
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'crewlink-wave-a-')));
  let app;
  try {
    app=await _electron.launch({executablePath:require('electron'),args:['--user-data-dir='+join(dir,'chromium'),__filename],timeout:15000,
      env:{...process.env,CREWLINK_DATA_DIR:join(dir,'isolated-store')}});
    app.on('console',message=>{ if(message.type()==='error') console.error(message.text()); });
    await exercise(await app.firstWindow({timeout:15000}),app);
  } finally {
    await app?.close();
    rmSync(dir,{recursive:true,force:true});
  }
}
(process.versions.electron ? fixture() : launch()).catch(error=>{console.error(error);process.exit(1);});
