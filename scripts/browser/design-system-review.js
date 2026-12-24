// On a fresh local Vite preview tab:
// playwright-cli run-code --filename=/absolute/path/to/scripts/browser/design-system-review.js
// Uses synthetic in-memory IPC only. Screenshots and geometry are not acceptance
// evidence until this script has actually run and the images have been inspected.
async page => {
  const fixture = await page.evaluate(async () => structuredClone((await import('/apps/desktop/api.js')).preview));
  const prefix = await page.evaluate(async () => (await import('/packages/company-core/builtin-templates.js')).formatPriority);
  fixture.preferences.theme = 'light';
  fixture.employees = ['Claire', 'Alex', 'Morgan', 'Robin', 'Sam'].map((name, index) => ({
    ...fixture.employees[0], id: index ? `design-${index}` : 'steward', name,
    role: ['公司管家', '设计师', '工程师', '审查员', '研究员'][index],
    persona: prefix + '\n\n【岗位】' + name + '\n【职责】' + '梳理项目目标与资料，协调分工并核对交付结果。'.repeat(50),
  }));
  fixture.providerAccounts = [{ id: 'design-provider', label: '模型供应', enabled: true, hasApiKey: true, apiKind: 'openai-compatible', baseUrl: 'https://example.invalid/v1', manualModels: ['deepseek/deepseek-v4.1-flash', ...Array.from({ length: 17 }, (_, i) => `vendor/model-${i}`)], discoveredModels: [] }];
  fixture.defaultModelConfig = { providerAccountId: 'design-provider', modelId: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'off' };
  fixture.providerAccounts.push({ ...fixture.providerAccounts[0], id: 'missing-key', label: '待配置供应商', hasApiKey: false });
  Object.assign(fixture.employees.at(-1), { providerAccountId: 'missing-key', modelId: 'deepseek/deepseek-v4.1-flash' });
  fixture.projects = [{ id: 'design-project', name: '产品设计项目', status: 'active', localDir: '/synthetic/design-project', ownerPrincipalId: 'local-owner:owner', members: [{ principalId: 'local-owner:owner', role: 'owner' }, ...fixture.employees.map((employee, i) => ({ principalId: `local:${employee.id}`, role: i ? 'executor' : 'coordinator' }))], grants: {}, allowExternalDownload: false }];
  fixture.skills.push({ id: 'design-skill', name: '设计评审', description: '核对设计目标、交互与交付要求。', source: 'synced', enabled: true, content: '---\nname: 设计评审\ndescription: 核对设计目标、交互与交付要求。\n---\n\n# 审查步骤\n\n先检查任务能否完成，再检查视觉层级。' });
  fixture.skills.push({ ...fixture.skills.at(-1), id: 'long-skill', name: '很长的技能名称'.repeat(20), description: '用于验证长文本不会把右侧控件挤出内容区。'.repeat(30) });
  await page.addInitScript(data => {
    const clone = value => structuredClone(value);
    const messages = [
      { messageId: 'design-user', role: 'user', authorPrincipalId: 'local-owner:owner', authorLabel: '我', text: '帮我整理 **星芒 S1** 的发布方案。', createdAt: Date.now() - 2000 },
      { messageId: 'design-assistant', role: 'assistant', authorPrincipalId: 'local:steward', authorLabel: 'Claire', text: '## 发布安排\n\n先确认目标与负责人。\n\n| 工作 | 状态 |\n| --- | --- |\n| 需求核对 | 已完成 |\n| 视觉评审 | 进行中 |\n\n```js\nconst status = "review";\n```', replyTo: { messageId: 'design-user', senderName: '我', excerpt: '**星芒 S1** ~~旧版方案作废~~' }, createdAt: Date.now() },
    ];
    const name = '设计项目验收说明'.repeat(8) + '.md';
    messages[1].process = [{ toolName:'write_project_file', fileReceipt:{ id:'receipt', name }, result:{ details:{ relPath:name } } }];
    window.__designFixture = data;
    window.__designCalls = [];
    window.crewlink = {
      onEvent: () => () => {},
      async invoke(channel, payload = {}) {
        window.__designCalls.push({ channel, payload });
        if (channel === 'runtime:bootstrap') return clone(data);
        if (channel === 'chat:listMessages') return clone(messages);
        if (channel === 'project:listFiles') return [{ type:'directory',path:'文档' }, { type:'file',path:'文档/说明.md',size:12 }, { type:'file',path:'计划.md',size:12 }];
        if (channel === 'operations:device') return { reviewer:null, defaultRules:{ reviewerPrompt:'代审', helperPrompt:'辅助' }, fixedRules:{ reviewerPrompt:'JSON matchesTask', helperPrompt:'JSON' } };
        if (channel === 'employee:update') return Object.assign(data.employees.find(row => row.id === payload.employeeId), payload.patch);
        if (['outbox:list','operations:query','discussion:helpers','chat:search','approval:listGrants'].includes(channel)) return [];
        if (channel === 'usage:summary') return clone(data.usage);
        if (channel === 'preferences:save') { Object.assign(data.preferences, payload); return clone(data.preferences); }
        if (channel === 'company:update') { Object.assign(data.company, payload.patch); return clone(data.company); }
        if (channel === 'userProfile:save') { Object.assign(data.userProfile, payload); return clone(data.userProfile); }
        if (channel === 'dialog:pickDirectory') return { path: '/synthetic/chosen-directory' };
        if (channel === 'skill:save') { const skill = data.skills.find(item => item.id === payload.id); Object.assign(skill, payload); return clone(skill); }
        const project = data.projects.find(item => item.id === payload.projectId);
        if (channel === 'project:removeMember') project.members = project.members.filter(member => member.principalId !== `local:${payload.employeeId}`);
        else if (channel === 'project:addMember') project.members.push({ principalId: `local:${payload.employeeId}`, role: payload.role });
        else if (channel === 'project:setExternalDownload') project.allowExternalDownload = payload.allowExternalDownload;
        else throw Error(`Unexpected synthetic IPC: ${channel}`);
        return clone(project);
      },
    };
  }, fixture);
  const errors = [], screenshots = [], geometry = [];
  page.on('pageerror', error => errors.push(error.message));
  const shot = async name => { const path = `/tmp/crewlink-design-${name}.png`; await page.screenshot({ path, fullPage: true, animations: 'disabled' }); screenshots.push(path); };
  const check = (value, message) => { if (!value) throw Error(message); };
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.reload();
  await page.locator('[data-message-id="design-assistant"]').waitFor();
  await page.getByRole('button', { name: '展开对话详情', exact: true }).click();
  for (const [id, mine] of [['design-user', true], ['design-assistant', false]]) {
    check(await page.locator(`[data-message-id="${id}"]`).evaluate((row, mine) => {
      const author = row.querySelector('.message-author').getBoundingClientRect();
      const bubble = row.querySelector('.bubble').getBoundingClientRect();
      return mine ? author.left > bubble.right : author.right < bubble.left;
    }, mine), `Misplaced message author: ${id}`);
  }
  const person = page.locator('.person-detail');
  const toggle = person.locator('.persona-expand');
  check(await person.locator('.persona-summary').evaluate(el => el.textContent.startsWith('【岗位】') && el.previousElementSibling.contains(el.parentElement.querySelector('.persona-expand'))), 'Persona heading or prefix');
  const file = page.locator('.chat-action-card');
  check(await file.locator('strong').evaluate(el => el.title === el.textContent && el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'), 'Untruncated receipt');
  const slider = person.locator('.ui-step-track');
  for (const label of ['只读', '工作区自动', '自动代审', '完全访问']) {
    await person.getByRole('button', { name:label, exact:true }).click();
    if (label === '完全访问') await person.getByText('确认允许', { exact:true }).click();
    await page.waitForFunction(() => !document.querySelector('.ui-step-track input').disabled && !document.querySelector('.ui-step-track').getAnimations({subtree:true}).length);
    const gap = await slider.evaluate(track => {
      const fill = track.querySelector('.ui-step-fill').getBoundingClientRect();
      const thumb = track.querySelector('.ui-step-thumb');
      const style = getComputedStyle(thumb,'::before');
      const edge = thumb.getBoundingClientRect().left + parseFloat(style.marginLeft) + parseFloat(style.width);
      return [fill.right - edge, track.getBoundingClientRect().right - fill.right];
    });
    check(Math.abs(gap[0]-2)<0.1 && (label !== '完全访问' || Math.abs(gap[1])<0.1), label + ' fill gap ' + gap);
    check(await person.locator('.reviewer-notice').count() === Number(label==='自动代审'), 'Missing reviewer warning');
    check(!await person.locator('.ui-step-slider p').count(), 'Redundant slider description');
  }
  await shot('01-chat-detail');
  await person.getByLabel('编辑员工').click();
  const editor = page.getByRole('dialog', { name:'编辑员工' });
  check((await editor.getByLabel('工作说明').inputValue()).startsWith('【岗位】'), 'Editor leaked formatting header');
  await editor.getByLabel('姓名', { exact:true }).fill('待保存姓名');
  await editor.getByText('自动代审', { exact:true }).click();
  await editor.getByText('去设置', { exact:true }).click();
  await page.getByLabel('裁判模型查看/编辑规则').waitFor();
  await page.getByLabel('关闭设置', { exact:true }).click();
  check(await editor.getByLabel('姓名', { exact:true }).inputValue() === '待保存姓名', 'Reviewer navigation lost employee draft');
  await shot('01-employee');
  await editor.getByLabel('关闭编辑员工').click();
  const expandAndScroll = async () => {
    await toggle.click();
    await person.evaluate(el => { el.scrollTop = el.scrollHeight; });
    check(await person.evaluate(el => el.scrollTop > 0 && el.querySelector('.persona-expand').ariaExpanded === 'true'), 'No expanded scroll');
  };
  const assertReset = async () => {
    check(await person.evaluate(el => el.scrollTop === 0 && el.querySelector('.persona-expand').ariaExpanded === 'false'), 'Stale detail state');
  };
  await expandAndScroll();
  check(await toggle.evaluate(button => button.getBoundingClientRect().top >= button.closest('aside').getBoundingClientRect().top + 52), 'Collapse button scrolled behind toolbar');
  await shot('01-scrolled');
  await person.getByLabel('关闭详情').click();
  await page.getByLabel('展开对话详情').click();
  await assertReset();
  await expandAndScroll();
  await page.locator('.room-button[title="Alex"]').click();
  await page.getByLabel('展开对话详情').click();
  await assertReset();
  await page.locator('.message').last().click({button:'right'});
  await page.keyboard.press('Escape');
  check(await page.locator('.message').last().evaluate(el => getComputedStyle(el).boxShadow === 'none'), 'Message mouse focus ring');
  await page.getByRole('button', { name: '团队', exact: true }).click();
  const heights = await page.locator('.employee-card').evaluateAll(cards => cards.map(card => card.getBoundingClientRect().height));
  check(Math.max(...heights) - Math.min(...heights) < 1, 'Team cards are not equal height');
  await shot('02-team');
  const dot = await page.locator('.model-alert i').first().evaluate(el => ({ width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height, background: getComputedStyle(el).backgroundColor }));
  check(dot.width === 6 && dot.height === 6 && dot.background === 'rgb(217, 119, 6)', 'Unconfigured model dot is not a crisp 6px amber circle');
  await page.getByRole('button', { name: '群聊 1', exact: true }).click();
  await page.locator('.room-button[title="产品设计项目"]').click();
  await page.getByRole('button', { name: '展开对话详情', exact: true }).click();
  const folder = page.locator('.file-row[aria-expanded]');
  check(await folder.locator('.file-chevron').innerText() === '▾', 'Missing expanded marker');
  await shot('03-files');
  await folder.click();
  check(await folder.locator('.file-chevron').innerText() === '▸' && await page.locator('.file-row').count() === 2, 'Folder did not collapse');
  await page.getByRole('tab', { name: '成员与伙伴联结', exact: true }).click();
  check(await page.locator('.project-member-row .ui-select--sm button').first().evaluate(el => {
    const style = getComputedStyle(el);
    return style.paddingLeft === '10px' && style.paddingRight === '10px' && getComputedStyle(el.querySelector('svg')).opacity === '1' && el.firstChild.scrollWidth <= el.firstChild.clientWidth;
  }), 'Role layout');
  const gear = page.getByLabel('项目设置',{exact:true});
  await gear.click();
  await shot('03-project-settings');
  check(await page.locator('.project-settings-form').evaluate(form => {
    const bg = el => getComputedStyle(el).backgroundColor;
    return bg(form.closest('dialog')) === 'rgb(243, 244, 247)' && bg(form.querySelector('.modal-foot')) === bg(form.closest('dialog')) &&
      ['.project-settings-group','.project-danger-card'].every(sel => bg(form.querySelector(sel)) === 'rgb(255, 255, 255)');
  }), 'Inverted dialog surfaces');
  await page.getByLabel('关闭项目设置').click();
  check(await gear.evaluate(el => getComputedStyle(el).boxShadow === 'none'), 'Mouse focus ring on gear');
  await page.keyboard.press('Tab');
  check(await page.evaluate(() => document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).boxShadow !== 'none'), 'Missing Tab focus');
  check(await page.locator('.chat-header .group-avatar').getAttribute('data-columns') === '3', 'Group collage lost 3 columns');
  await shot('03-project-members');
  const before = await page.locator('.conversation').boundingBox();
  await page.getByRole('button', { name: '查找聊天记录', exact: true }).click();
  check(await page.locator('.workbench').count() === 0, 'Search did not replace workbench');
  const after = await page.locator('.conversation').boundingBox();
  check(Math.abs(before.width - after.width) < 1, 'Search squeezed the chat column');
  await shot('04-search');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const nav = page.getByRole('navigation', { name: '设置分组' });
  await nav.getByRole('button', { name: '通用与关于', exact: true }).click();
  const edges = await page.locator('.setting-row').evaluateAll(rows => rows.map(row => row.children[1].getBoundingClientRect().right));
  check(Math.max(...edges) - Math.min(...edges) < 1, 'General settings controls are misaligned');
  const network = await page.locator('.network-settings>summary').evaluate(el => ({ text: el.textContent, columns: getComputedStyle(el).gridTemplateColumns.split(' ').length, arrow: getComputedStyle(el, '::after').content }));
  check(network.text === '网络与自有服务器直连' && network.columns === 3 && network.arrow === '""', 'Network row must have one CSS chevron in a single row');
  await page.locator('.settings-body').evaluate(el => { el.scrollTop = el.scrollHeight; });
  const footer = await page.locator('.settings-body').evaluate(el => ({ gap: el.getBoundingClientRect().bottom - el.querySelector('.settings-about').getBoundingClientRect().bottom, padding: parseFloat(getComputedStyle(el).paddingBottom) }));
  check(footer.gap >= 24 && footer.padding >= 24, 'Settings footer lacks bottom breathing room');
  await shot('05-general-light');
  await nav.getByRole('button', { name: '编辑我的资料', exact: true }).click();
  const nickname = page.getByRole('textbox', { name: '称呼', exact: true });
  check((await nickname.boundingBox()).width <= 360, 'Profile nickname is wider than 360px');
  await nickname.fill('审查昵称');
  await nickname.press('Tab');
  await page.locator('.profile-save-status[data-saved="true"]').waitFor();
  check(await page.locator('.profile-save-status').textContent() === '✓ 已保存', 'Profile save success is not visible');
  await shot('05-profile-saved');
  await nav.getByRole('button', { name: '模型与引擎', exact: true }).click();
  await page.getByRole('button', { name: '编辑模型供应', exact: true }).click();
  await shot('06-provider');
  for (const width of [390,320,1280]) {
    await page.setViewportSize({ width, height:840 });
    check(await page.locator('.provider-modal-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Provider overflow ' + width);
  }
  await page.getByRole('button', { name: '关闭编辑模型供应', exact: true }).click();
  await nav.getByRole('button', { name:'运行与审计', exact:true }).click();
  for (const label of ['裁判模型','副手模型']) await page.getByLabel(label + '查看/编辑规则').click();
  check(!/JSON|matchesTask|固定约束/.test(await page.locator('.operations').innerText()), 'Internal model constraints leaked');
  await nav.getByRole('button', { name: '技能', exact: true }).click();
  await page.getByRole('button', { name: '配置设计评审', exact: true }).click();
  check(await page.locator('.skill-content').count() === 0, 'Skill body is not collapsed');
  check(await page.locator('.skill-open[aria-expanded=true]').evaluate(el => getComputedStyle(el).boxShadow === 'none' && el.parentElement.querySelector('[role=switch]') && !/位员工/.test(el.closest('.skill-summary').textContent)), 'Skill heading or focus');
  await shot('07-skill-summary');
  await page.getByRole('button', { name: '编辑正文', exact: true }).click();
  check(await page.locator('.skill-sync-notice').count() === 1, 'Missing shared source warning');
  await shot('08-skill-edit');
  await nav.getByRole('button', { name: '通用与关于', exact: true }).click();
  await page.getByRole('button', { name: '暗色', exact: true }).click();
  const surfaces = await page.locator('.settings-group-body,.network-settings').evaluateAll(groups => groups.map(el => ({ background: getComputedStyle(el).backgroundColor, modal: getComputedStyle(el.closest('dialog')).backgroundColor })));
  check(surfaces.every(surface => surface.background !== surface.modal), 'Dark settings groups are not elevated');
  await shot('09-general-dark');
  for (const width of [1280, 1440, 1024, 780, 650, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1280 ? 840 : 900 });
    for (const name of ['通用与关于', '技能', '模型与引擎']) {
      await nav.getByRole('button', { name, exact: true }).click();
      const state = await page.locator('.settings-body').evaluate(body => ({ width: body.clientWidth, scrollWidth: body.scrollWidth, smallText: [...body.querySelectorAll('*')].filter(el => el.getClientRects().length && parseFloat(getComputedStyle(el).fontSize) < 12).length }));
      geometry.push({ width, page: name, ...state });
      check(state.smallText === 0, `${width}/${name}: text smaller than 12px`);
      check(state.scrollWidth <= state.width + 1, `${width}/${name}: horizontal overflow`);
      if (name === '技能') {
        const clipped = await page.locator('.settings-body').evaluate(body => {
          const bounds = body.getBoundingClientRect(), style = getComputedStyle(body);
          const right = bounds.right - parseFloat(style.paddingRight), left = bounds.left + parseFloat(style.paddingLeft);
          return [...body.querySelectorAll('.skills-toolbar,.skill-search,.skills-toolbar>button,.action-menu>summary,.skill-list,.skill-summary,.skill-summary .card-actions>*')].filter(el => {
            const box = el.getBoundingClientRect(); return box.width && (box.left < left - 1 || box.right > right + 1);
          }).map(el => el.className || el.tagName);
        });
        check(clipped.length === 0, `${width}/技能: clipped controls ${clipped.join(', ')}`);
      }
    }
  }
  check(errors.length === 0, errors.join('\n'));
  return { screenshots, teamHeights: heights, controlEdges: edges, geometry, errors };
}
