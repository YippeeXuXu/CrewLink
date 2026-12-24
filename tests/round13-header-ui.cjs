// After build:renderer, run with Playwright on NODE_PATH. macOS also needs clang and Node headers.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, realpathSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, dirname, resolve } = require('node:path');
const { _electron } = require('playwright');

async function run() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-r13-header-')));
  const mac = process.platform === 'darwin';
  const probe = join(dir, 'hit.node');
  let app;
  try {
    if (mac) execFileSync('clang', ['-bundle', '-undefined', 'dynamic_lookup', '-framework', 'AppKit',
      '-I' + resolve(dirname(process.execPath), '../include/node'), join(__dirname, 'round13-header-hit.m'), '-o', probe]);
    app = await _electron.launch({ executablePath:require('electron'),
      args:['--user-data-dir=' + join(dir, 'chromium'), resolve(__dirname, '..')],
      env:{ ...process.env, CREWLINK_DATA_DIR:join(dir, 'store') } });
    const page = await app.firstWindow();
    const button = name => page.getByRole('button', {name, exact:true}).first();
    await page.locator('.chat-header').waitFor();
    async function check(selector, dragging = true, fraction = 0.5) {
      const point = await page.locator(selector).evaluate((node, fraction) => {
        const rect = node.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width * fraction), y = Math.round(rect.top + rect.height / 2);
        const stack = document.elementsFromPoint(x,y);
        return { x, y, inside:node.contains(stack[0]), regions:stack.map(el => getComputedStyle(el).webkitAppRegion) };
      }, fraction);
      const debug = selector + ' ' + JSON.stringify(point);
      assert.ok(point.inside, debug);
      assert.equal(point.regions[0], dragging ? 'drag' : 'no-drag', debug);
      if (dragging) assert.ok(!point.regions.includes('no-drag'), debug);
      if (mac) {
        const frameHit = await app.evaluate(({ BrowserWindow }, {probe, x, y}) => {
          const load = process.getBuiltinModule('module').createRequire(probe);
          return load(probe)(BrowserWindow.getAllWindows()[0].getNativeWindowHandle(), x, y);
        }, { probe, ...point });
        assert.equal(frameHit, dragging, 'AppKit ' + debug);
      }
      return point;
    }
    for (const width of [1280, 760]) {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 680), width);
      await page.waitForFunction(w => innerWidth === w, width);
      const center = await check('.chat-header');
      const spacer = await page.locator('.chat-drag-space').boundingBox();
      assert.ok(spacer.width > 0.45 * (await page.locator('.chat-header').boundingBox()).width);
      // A clipped message action still has a rectangle directly behind the header.
      await page.locator('.messages').evaluate(scroller => {
        const slot = document.createElement('div');
        slot.id = 'header-test-history';
        slot.style.cssText = 'height:1800px;padding-top:300px';
        slot.innerHTML = '<button style="display:block;width:100%;height:90px">历史消息操作</button>';
        scroller.prepend(slot);
        scroller.scrollTop += slot.firstChild.getBoundingClientRect().top - 1;
      });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const clipped = await page.locator('#header-test-history button').boundingBox();
      assert.ok(clipped.y < center.y && clipped.y + clipped.height > center.y);
      assert.equal(await page.locator('#header-test-history button').evaluate(n=>getComputedStyle(n).webkitAppRegion), 'none');
      for (const x of [0.05, 0.5, 0.95]) await check('.chat-drag-space', true, x);
      await check('.chat-header');
      await check('.header-actions');
      await check('.conversation-title', false);
      await check('.header-actions button:first-child', false);
      await check('.header-actions button:last-child', false);
      await page.locator('#header-test-history').evaluate(node => node.remove());
      for (const name of ['展开对话详情','收起对话详情','查找聊天记录','查找聊天记录']) await button(name).click();
      for (const name of ['团队','联结','设置']) {
        await button(name).click();
        const header = name === '设置' ? '.settings-modal > .modal-header' : '.module-header';
        await page.locator(header).waitFor();
        // Use the space between controls, even when a tab is exactly at window center.
        const gap = await page.locator(header).evaluate(el => {
          const r = el.getBoundingClientRect(), y = r.y + r.height/2;
          const rects = [...el.querySelectorAll('button,h1')].map(n=>n.getBoundingClientRect())
            .filter(b=>b.top<=y && y<=b.bottom).sort((a,b)=>a.x-b.x);
          let start=r.x, best=0, mid;
          for (const b of [...rects, {x:r.right}]) {
            if (b.x-start>best) { best=b.x-start; mid=(start+b.x)/2; }
            start=b.right;
          }
          return (mid-r.x)/r.width;
        });
        await check(header, true, gap);
        if (name === '设置') {
          await check(header + ' button', false);
          await page.locator(header + ' button').click();
        }
      }
      await button('消息').click();
      await check('.chat-header');
      console.log(JSON.stringify({ width, center, macFrameChecked:mac, pages:5 }));
    }
  } finally {
    await app?.close();
    rmSync(dir, {recursive:true, force:true});
  }
}
run().catch(error=>{ console.error(error); process.exitCode=1; });
