// Run against a fresh pure Vite preview with playwright-cli run-code --filename=...
// The browser must already be open at http://127.0.0.1:5173. Screenshots stay in /tmp.
async page => {
  const pages = await page.evaluate(async () => (await import('/apps/desktop/settings-search.js')).settingsSections.map(item => item.label));
  if (pages.length !== 13) throw new Error('Expected 13 settings pages');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '设置', exact: true });
  const results = [];
  for (const width of [1440, 1024, 780, 650, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const reference = await dialog.boundingBox();
    for (const [index, name] of pages.entries()) {
      await page.getByRole('navigation', { name: '设置分组' }).getByRole('button', { name: name === '个人资料' ? '编辑我的资料' : name, exact: true }).click();
      await page.getByRole('heading', { name, exact: true }).waitFor();
      if (name === '用量统计') await page.getByRole('region', { name: '每日 Token 活跃热力图' }).waitFor();
      const geometry = await dialog.boundingBox();
      if (['x', 'y', 'width', 'height'].some(key => Math.abs(reference[key] - geometry[key]) > 1)) throw new Error(`${width} ${name}: dialog moved`);
      const overflow = await dialog.evaluate(element => {
        const pane = element.querySelector('.settings-pane'), rect = pane.getBoundingClientRect();
        return [...element.querySelectorAll('.settings-pane,.settings-card-grid,.skills-panel,.soft-card,.skills-toolbar,.card-actions,.account-summary,.mcp-summary,.heatmap-calendar,.heatmap-dates,.heatmap-grid')].filter(item => {
          const box = item.getBoundingClientRect();
          if (!box.width) return false;
          return item.scrollWidth > item.clientWidth + 1 || box.left < rect.left - 1 || box.right > rect.right + 1;
        }).map(item => item.className);
      });
      if (overflow.length) throw new Error(`${width} ${name}: ${overflow.join(', ')}`);
      await page.screenshot({ path: `/tmp/crewlink-settings-${width}-${index}.png` });
      results.push({ width, name, overflow: 0 });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const nav = page.getByRole('navigation', { name: '设置分组' });
  await nav.getByRole('button', { name: '通用与关于', exact: true }).click();
  await page.getByRole('button', { name: '暗色', exact: true }).click();
  await page.screenshot({ path: '/tmp/crewlink-settings-dark.png' });
  await page.getByRole('button', { name: '浅色', exact: true }).click();
  await nav.getByRole('button', { name: '编辑我的资料', exact: true }).click();
  await page.getByRole('button', { name: '更换我的头像', exact: true }).click();
  await page.getByRole('group', { name: '像素人物' }).waitFor();
  await page.getByRole('button', { name: '更换我的头像', exact: true }).click();
  await nav.getByRole('button', { name: '模型与引擎', exact: true }).click();
  await page.getByRole('combobox', { name: '默认模型', exact: true }).click();
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
  await page.getByText('已自动保存', { exact: true }).waitFor();
  await nav.getByRole('button', { name: '技能', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索技能' }).fill('没有这份技能');
  await page.getByText('没有找到匹配的技能。', { exact: true }).waitFor();
  await page.getByRole('searchbox', { name: '搜索技能' }).fill('');
  await nav.getByRole('button', { name: 'MCP 与工具权限', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索 MCP' }).fill('GitHub');
  await dialog.getByRole('button', { name: '配置', exact: true }).click();
  await page.getByLabel('GitHub Token', { exact: true }).waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.screenshot({ path: '/tmp/crewlink-settings-mcp-expanded.png' });
  if (errors.length) throw new Error(errors.join('\n'));
  return { views: results.length, results, pageErrors: errors };
};
