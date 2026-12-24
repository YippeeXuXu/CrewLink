// Run on a fresh Vite preview tab using playwright-cli run-code --filename=...
// Exercises the real renderer with a delayed, in-memory IPC fixture. No production state is used.
async page => {
  const fixture = await page.evaluate(async () => structuredClone((await import('/apps/desktop/api.js')).preview));
  await page.addInitScript(data => {
    window.__settingsCalls = [];
    window.crewlink = {
      onEvent: () => () => {},
      async invoke(channel, payload = {}) {
        window.__settingsCalls.push({ channel, payload });
        if (channel === 'runtime:bootstrap') return structuredClone(data);
        if (channel === 'chat:listMessages') return [];
        if (channel === 'usage:summary') {
          await new Promise(resolve => setTimeout(resolve, payload.range === '7d' ? 500 : 150));
          return { ...structuredClone(data.usage), totals: { ...data.usage.totals, totalTokens: { today: 10, '7d': 70, all: 100 }[payload.range] } };
        }
        if (channel === 'preferences:save') { Object.assign(data.preferences, payload); return structuredClone(data.preferences); }
        if (channel === 'provider:saveAccount') {
          const row = data.providerAccounts.find(row => row.id === payload.id);
          Object.assign(row, payload); return structuredClone(row);
        }
        if (channel === 'skill:save') {
          const row = data.skills.find(row => row.id === payload.id);
          Object.assign(row, payload); return structuredClone(row);
        }
        if (channel === 'approval:listGrants') return [];
        throw new Error(`Unexpected test IPC: ${channel}`);
      },
    };
  }, fixture);
  await page.reload();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '设置', exact: true });
  const nav = page.getByRole('navigation', { name: '设置分组' });
  const geometry = [];
  for (const width of [1440, 1024, 780, 650, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await nav.getByRole('button', { name: '模型与引擎', exact: true }).click();
    const card = dialog.locator('.provider-account').first();
    await card.getByRole('button', { name: '配置', exact: true }).click();
    const footer = card.locator('.account-footer');
    const save = await footer.getByRole('button', { name: '保存', exact: true }).boundingBox();
    const remove = await footer.getByRole('button', { name: '删除', exact: true }).boundingBox();
    if (save.y !== remove.y || save.height !== remove.height) throw new Error(`${width}: footer Y/height mismatch`);
    const fetch = await card.getByRole('button', { name: '拉取模型清单', exact: true }).boundingBox();
    const add = await card.getByRole('button', { name: '添加', exact: true }).boundingBox();
    if (fetch.height !== add.height) throw new Error(`${width}: model button heights differ`);
    await card.getByRole('combobox', { name: '接入方式', exact: true }).click();
    const protocols = await card.getByRole('option').evaluateAll(options => options.map(option => option.querySelector('span').textContent));
    if (JSON.stringify(protocols) !== JSON.stringify(['OpenAI 兼容', 'Anthropic'])) throw new Error(`Unexpected protocols: ${protocols}`);
    await page.keyboard.press('Escape');
    await card.getByRole('button', { name: '收起', exact: true }).click();
    await nav.getByRole('button', { name: '通用与关于', exact: true }).click();
    const profile = dialog.locator('.profile-settings');
    const avatar = await profile.locator('.pixel-avatar').boundingBox();
    const rows = await dialog.locator('.preference-row').evaluateAll(elements => elements.map(el => el.getBoundingClientRect().height));
    if (avatar.width !== 40 || avatar.height !== 40 || rows.some(height => height !== 44)) throw new Error(`${width}: general card geometry mismatch`);
    const visibility = await profile.locator('.pixel-avatar').evaluate(el => ({ opacity: getComputedStyle(el).opacity, position: getComputedStyle(el).position }));
    if (visibility.opacity !== '1' || visibility.position === 'absolute') throw new Error(`${width}: avatar is hidden`);
    geometry.push({ width, footerYDiff: save.y - remove.y, modelButtonHeight: fetch.height, avatar: [avatar.width, avatar.height], preferenceRows: rows });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await nav.getByRole('button', { name: '用量统计', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.usage-total-strip strong')?.textContent === '10');
  const bootstrapBefore = await page.evaluate(() => window.__settingsCalls.filter(call => call.channel === 'runtime:bootstrap').length);
  await page.evaluate(() => {
    window.__usageNode = document.querySelector('.usage-panel');
    window.__hiddenFrames = 0; window.__watchUsage = true;
    const check = () => { if (!window.__watchUsage) return; if (!window.__usageNode.isConnected || !window.__usageNode.getBoundingClientRect().height || getComputedStyle(window.__usageNode).visibility === 'hidden' || window.__usageNode.closest('[hidden]')) window.__hiddenFrames++; requestAnimationFrame(check); };
    requestAnimationFrame(check);
  });
  const ranges = dialog.locator('[aria-label="用量时间范围"]');
  await ranges.getByRole('button', { name: '近 7 天', exact: true }).click();
  if (await ranges.getByRole('button', { name: '近 7 天', exact: true }).getAttribute('aria-pressed') !== 'true') throw new Error('Range not optimistic');
  if (await dialog.locator('.usage-total-strip strong').first().textContent() !== '10') throw new Error('Previous summary cleared');
  await ranges.getByRole('button', { name: '全部', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.usage-total-strip strong')?.textContent === '100');
  // Wait for the older 7d response to resolve too, so this checks stale-response rejection.
  await page.waitForTimeout(550);
  const usage = await page.evaluate(() => {
    window.__watchUsage = false;
    return { hiddenFrames: window.__hiddenFrames, sameNode: window.__usageNode === document.querySelector('.usage-panel'), total: document.querySelector('.usage-total-strip strong').textContent, bootstrap: window.__settingsCalls.filter(call => call.channel === 'runtime:bootstrap').length };
  });
  if (usage.hiddenFrames || !usage.sameNode || usage.total !== '100' || usage.bootstrap !== bootstrapBefore) throw new Error(JSON.stringify(usage));
  const cell = dialog.locator('.heat-cell').last();
  await cell.hover();
  const tooltip = dialog.getByRole('tooltip'); await tooltip.waitFor();
  const cellBox = await cell.boundingBox(), tipBox = await tooltip.boundingBox();
  if (tipBox.y < cellBox.y + cellBox.height) throw new Error('Tooltip covers active cell');
  await cell.click(); await nav.hover();
  if (await tooltip.count()) throw new Error('Tooltip remains after pointer leaves');
  const outline = await cell.evaluate(el => ({ outline: getComputedStyle(el).outlineStyle, shadow: getComputedStyle(el).boxShadow }));
  if (outline.outline !== 'none' || outline.shadow !== 'none') throw new Error('Pointer click left focus decoration');
  await page.screenshot({ path: '/tmp/crewlink-settings-fixes-usage.png' });
  await nav.getByRole('button', { name: '通用与关于', exact: true }).click();
  await page.getByRole('button', { name: '暗色', exact: true }).click();
  await page.screenshot({ path: '/tmp/crewlink-settings-fixes-general-dark.png' });
  if (errors.length) throw new Error(errors.join('\n'));
  return { geometry, usage, pageErrors: errors };
};
