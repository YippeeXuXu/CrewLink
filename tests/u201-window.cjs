// With Playwright on NODE_PATH: node tests/u201-window.cjs
// Real chat pane and CSS with synthetic in-memory IPC, no account or app profile.
const { buildSync } = require('esbuild');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');

async function exercise() {
  const { createElement } = require('react');
  const { createRoot } = require('react-dom/client');
  const roomId = 'private:local-owner:owner:steward';
  const rows = [{roomId, messageId:'prompt', seq:1, role:'user', authorPrincipalId:'local-owner:owner', createdAt:Date.now(),
    text:'请核对门店报表。\n\n'.repeat(100) + '|甲|乙|丙|丁|戊|己|\n|---|---|---|---|---|---|\n|1|2|3|4|5|6|\n\n提示末行。'}];
  window.crewlink = {invoke:async name => name === 'chat:listMessages' ? rows.slice() : []};
  const { default:ChatPane, usePendingConfirmations } = require('../apps/desktop/ChatPane.jsx');
  const { preview:data } = require('../apps/desktop/api.js');
  data.providerAccounts = [{id:'account',enabled:true,hasApiKey:true,manualModels:['model']}];
  data.defaultModelConfig = {providerAccountId:'account',modelId:'model'};
  function Pane() {
    return createElement(ChatPane, {selection:{employeeId:'steward'}, employee:data.employees[0], data,
      confirmations:usePendingConfirmations(data), refresh:async()=>{}, openModels(){}});
  }
  const root = createRoot(document.querySelector('.conversation-layout'));
  const find = selector => document.querySelector(selector);
  const measurements = {};
  async function until(condition, label) {
    const deadline = performance.now() + 1500;
    while (!condition()) {
      if (performance.now() > deadline) throw Error(label + ' ' + JSON.stringify(measurements));
      await new Promise(resolve => setTimeout(resolve, 16));
    }
  }
  function checkEnd(label) {
    const pane = find('.messages'), last = find('.message:last-child');
    return until(() => {
      const viewport = pane.getBoundingClientRect();
      const line = last.querySelector('.message-markdown > :last-child').getBoundingClientRect();
      const bubble = last.querySelector('.bubble').getBoundingClientRect();
      const bar = last.querySelector('.message-actions')?.getBoundingClientRect();
      const gap = viewport.bottom - (bar ?? bubble).bottom, distance = pane.scrollHeight - pane.scrollTop - pane.clientHeight;
      measurements[label] = {distance, gap, scrollHeight:pane.scrollHeight};
      return Math.abs(distance) <= 1 && gap >= 12 && gap <= 40 && !find('.chat-reading-actions') &&
        line.top >= viewport.top && line.bottom <= bubble.bottom &&
        (last.classList.contains('mine') ? !bar : bar && bar.top >= bubble.bottom && bar.height >= 28);
    }, label + ' 末行、操作栏或底部间距异常');
  }
  root.render(createElement(Pane, {key:'sent'}));
  await until(() => find('.mine .message-expand[aria-expanded=true]'), '本人长消息未展开');
  await checkEnd('sent');
  rows.push({roomId, messageId:'reply', seq:2, role:'assistant', hasProcess:true, authorPrincipalId:'local:steward',
    createdAt:Date.now(), text:'门店核对情况。\n\n'.repeat(48) +
      '> 核对结果\n\n```js\n' + 'veryLongIdentifier'.repeat(24) + '\n```\n\n' +
      '|甲|乙|丙|丁|戊|己|\n|---|---|---|---|---|---|\n|1|2|3|4|5|6|\n\n回复末行。'});
  // Reopening history folds the prompt, leaving its table far below the fold.
  root.render(createElement(Pane, {key:'history'}));
  await until(() => find('.mine .collapsed thead') && find('.message:last-child .message-expand[aria-expanded=true]'), '历史折叠状态异常');
  const cell = find('.mine .collapsed td[data-label]');
  if (!cell || getComputedStyle(cell).display !== 'block') throw Error('未触发窄列布局，无法验证折叠的表格');
  await checkEnd('history');
  const incoming = find('.message:last-child .bubble');
  for (const selector of ['blockquote', '.markdown-code-block', 'pre', '.markdown-table-scroll']) {
    const child = incoming.querySelector(selector);
    if (!child || child.scrollWidth > child.clientWidth + 1 || child.getBoundingClientRect().right > incoming.getBoundingClientRect().right)
      throw Error('回复气泡内容超宽或缺失 ' + selector);
  }
  const prompt = find('.mine .message-expand');
  for (const state of ['true','false']) {
    prompt.click();
    await until(() => prompt.getAttribute('aria-expanded') === state, '无法切换长消息');
    await checkEnd('expanded=' + state);
  }
  find('.messages').scrollTop -= 160;
  await until(() => find('.chat-reading-actions')?.textContent.includes('本条开头') &&
    find('.chat-reading-actions')?.textContent.includes('回到底部'), '主动上翻没有阅读定位');
  find('.chat-reading-actions button:last-child').click();
  await checkEnd('latest');
  return measurements;
}

function html({width=880, height=720, theme='light'} = {}) {
  const dir = resolve(__dirname,'..');
  const css = readFileSync(join(dir,'apps/desktop/styles.css'),'utf8');
  const js = buildSync({stdin:{resolveDir:__dirname, contents:`(${exercise})().then(
    measurements => document.body.dataset.result = JSON.stringify({ok:true, measurements}),
    error => document.body.dataset.result = JSON.stringify({ok:false, error:error.message}))`},
    bundle:true, write:false, jsx:'automatic', define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0].text;
  return `<!doctype html><html data-theme="${theme}"><meta charset="utf-8"><style>${css}</style>
    <body><div class="conversation-layout" style="width:${width}px;height:${height}px"></div><script>${js}</script></body></html>`;
}
module.exports = {html};

async function run() {
  const dir = mkdtempSync(join(tmpdir(),'crewlink-u201-'));
  let browser;
  try {
    browser = await require('playwright').chromium.launch({env:{...process.env,CREWLINK_DATA_DIR:dir}});
    for (const theme of ['light','dark']) for (const [width,height] of [[880,720],[480,500]]) {
      const page = await browser.newPage({viewport:{width,height}});
      await page.setContent(html({width,height,theme}));
      await page.waitForFunction(() => document.body.dataset.result);
      const result = JSON.parse(await page.locator('body').getAttribute('data-result'));
      console.log(theme,width,result);
      if (process.env.CREWLINK_SCREENSHOTS) await page.screenshot({path:join(process.env.CREWLINK_SCREENSHOTS,`u201-${theme}-${width}.png`)});
      await page.close();
      if (!result.ok) throw Error(result.error);
    }
  } finally {
    await browser?.close();
    rmSync(dir,{recursive:true,force:true});
  }
}
if (require.main === module) run().catch(error=>{ console.error(error); process.exitCode=1; });
