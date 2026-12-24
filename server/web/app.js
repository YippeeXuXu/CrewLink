import { TeamClient } from '/client.mjs';

const main = document.querySelector('main'), nav = document.querySelector('nav');
const client = new TeamClient({ url: location.origin });
const token = location.hash.slice(1);
if (token) history.replaceState(null, '', '/');
const status = document.querySelector('#notice');
let generation = 0, timer, noticeTimer;
const time = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
const errors = {
  'team/input': '请检查必填项、编号和数据格式。',
  'team/denied': '请核对账号和授权，链接可能已撤销或过期。',
  'team/session': '请重新登录。',
  'team/conflict': '记录已变更，请核对后再提交。',
  'team/offline': '暂时无法连接站点，请稍后重试。',
  'team/limit': '请求过多或数据过大，请稍后重试。',
  'team/version': '此站点与当前客户端版本不兼容。',
};
function notice(text) {
  clearTimeout(noticeTimer);
  status.textContent = text;
  if (text) noticeTimer = setTimeout(() => { status.textContent = ''; }, 6000);
}
function report(error) {
  if (error.code === 'team/session') { client.token = ''; login(); }
  notice(errors[error.code] || '操作未完成，请重试。');
}
function reset() {
  generation++;
  clearTimeout(timer);
  main.replaceChildren(); nav.replaceChildren(); notice('');
}
function add(parent, tag, value = '', cls = '') {
  const node = document.createElement(tag);
  node.textContent = value; node.className = cls;
  parent.append(node);
  return node;
}
const line = parent => add(parent, 'div', '', 'line');
const meta = (parent, text) => add(parent, 'p', text, 'meta');
function button(parent, title, run, cls = 'minor') {
  const node = add(parent, 'button', title, cls);
  node.type = 'button';
  node.onclick = async () => {
    node.disabled = true;
    try { await run(); } catch (e) { report(e); } finally { node.disabled = false; }
  };
  return node;
}
function field(parent, title, type = 'text', maxLength = 500, required = true) {
  const label = add(parent, 'label', title);
  const el = add(label, type === 'textarea' ? type : 'input');
  el.required = required;
  if (el.tagName === 'INPUT') el.type = type;
  el.maxLength = maxLength;
  if (type === 'number') { el.min = 0; el.max = 999999999999999; el.step = 1; }
  return el;
}
function submit(form, title, run) {
  const el = add(form, 'button', title);
  el.type = 'submit';
  form.onsubmit = async event => {
    event.preventDefault();
    if (el.disabled) return;
    el.disabled = true;
    try { await run(); } catch (e) { report(e); } finally { el.disabled = false; }
  };
}
function fold(parent, title) {
  const el = add(parent, 'details');
  add(el, 'summary', title);
  return el;
}
function copyBox(parent, value) {
  const box = line(parent), input = add(box, 'input');
  input.readOnly = true; input.value = value; input.setAttribute('aria-label', '授权信息');
  button(box, '复制', async () => {
    input.select(); await navigator.clipboard.writeText(value); notice('已复制');
  });
}
function login() {
  reset();
  const box = add(main, 'section', '', 'compact');
  add(box, 'h1', token ? '请使用获授权的账号登录' : '登录团队');
  meta(box, location.host);
  const form = add(box, 'form');
  const name = field(form, '账号', 'text', 60), password = field(form, '密码', 'password', 128);
  name.autocomplete = 'username'; password.autocomplete = 'current-password'; password.minLength = 10;
  const invite = field(form, '新成员首次注册时填写邀请码', 'text', 64, false);
  const device = field(form, '设备名称', 'text', 80);
  device.value = matchMedia('(max-width:680px)').matches ? '手机浏览器' : '电脑浏览器';
  submit(form, '进入团队', async () => {
    await client.login({ name: name.value, password: password.value, device: device.value, invite: invite.value.trim() });
    if (token) await guest(); else await dashboard();
  });
  meta(box, '新成员请设置至少 10 位的密码。关闭或刷新页面后需重新登录。');
}

async function guest() {
  reset();
  const page = await client.call('open', { token });
  const current = generation;
  const box = add(main, 'section', '', page.access === 'view' ? '' : 'compact');
  add(box, 'h1', page.title);
  meta(box, page.reporter + ' · ' + ({ base:'仅填报', event:'分批填报', view:'仅查看', comment:'文档批注' })[page.access]);
  if (page.description) add(box, page.access === 'comment' ? 'blockquote' : 'p', page.description);
  meta(box, '最近同步 ' + time(page.updatedAt) + ' · 授权至 ' + time(page.expiresAt));
  if (client.token) button(nav, '退出', async () => { await client.logout(); login(); });
  if (page.access === 'view') {
    add(box, 'p', page.formula);
    const table = add(add(box, 'div', '', 'scroll'), 'table');
    for (const [n, row] of [page.headers, ...page.rows].entries()) {
      const tr = add(table, 'tr');
      for (const cell of row) add(tr, n ? 'td' : 'th', cell ?? '待填报');
    }
    if (table.scrollWidth > table.parentElement.clientWidth) meta(box, '左右滑动查看其他列。');
    if (page.pages) {
      let part = 0;
      const count = meta(box, '');
      const prev = button(box, '上一页', () => show(part-1));
      const next = button(box, '下一页', () => show(part+1));
      function update() {
        prev.hidden = !part;
        next.hidden = part+1 >= page.pages;
        count.textContent = '共 '+page.total+' 条 · 第 '+(part+1)+' / '+page.pages+' 页';
      }
      async function show(index) {
        if (index<0 || index>=page.pages) return;
        const result = await client.call('open', { token,part:index,revision:page.revision });
        if (generation!==current) return;
        table.replaceChildren(table.firstChild);
        for (const row of result.rows) {
          const tr=add(table,'tr');
          for (const cell of row) add(tr,'td',cell??'待填报');
        }
        table.parentElement.scrollTop=0;
        part=index;
        update();
      }
      update();
    }
    button(box, '刷新看板', guest);
  } else {
    const form = add(box, 'form');
    if (page.access === 'comment') {
      const anchor = field(form, '引用文中原句（可选）', 'text', 200, false);
      anchor.name = 'anchor';
      field(form, '批注内容', 'textarea', 2000).name = 'text';
    } else for (const f of page.fields) {
      const input = field(form, f.label + (f.required ? ' *' : ''), f.number ? 'number' : 'text', 4000, f.required);
      input.name = f.key;
      if (page.code && f.key === 'code') { input.value = page.code; input.readOnly = true; }
    }
    const receipt = add(box, 'p');
    receipt.setAttribute('role', 'status');
    const show = data => {
      receipt.textContent = (data.status === 'processed' ? '已处理' : '已收件') + ' · ' + time(data.createdAt) + '\n回执 ' + data.deliveryId;
    };
    let saved, deliveryId;
    submit(form, page.access === 'comment' ? '提交批注' : '提交填报', async () => {
      const values = Object.fromEntries(new FormData(form));
      const content = JSON.stringify(values);
      if (saved !== content) { deliveryId = crypto.randomUUID(); saved = content; }
      show(await client.call('submit', { token, deliveryId, values }));
      actions.hidden = false;
    });
    const actions = add(box, 'div');
    actions.hidden = true;
    button(actions, '查询回执', async () => show(await client.call('receipt', { token, deliveryId })));
    button(actions, '新建一笔', () => { saved = null; receipt.textContent = ''; actions.hidden = true; form.reset();
      if (page.code) form.elements.code.value = page.code; });
  }
  async function recheck() {
    if (generation !== current) return;
    try {
      const latest = await client.call('open', { token });
      if (current === generation && latest.updatedAt !== page.updatedAt) return await guest();
    } catch (e) {
      if (current !== generation) return;
      if (e.code === 'team/denied' || e.code === 'team/session') { reset(); report(e); return; }
      notice(errors['team/offline']);
    }
    if (current === generation) timer = setTimeout(recheck, 30000);
  }
  timer = setTimeout(recheck, 30000);
}

async function administration(parent, state) {
  const data = await client.call('admin');
  add(parent, 'h1', '站点管理');
  meta(parent, '服务运行中 · 版本 ' + data.version + ' · 数据库 ' + (data.bytes / 1048576).toFixed(2) + ' MB');
  meta(parent, data.transport === 'tls' ? '证书有效至 ' + time(data.validTo) :
    data.transport === 'proxy' ? 'HTTPS 由反向代理提供，点击浏览器地址栏查看证书。' : '仅本机测试');
  add(parent, 'p', data.published + ' 个已发布页面 · ' + data.pending + ' 份填报待同步');
  const inviteArea = add(parent, 'div');
  button(parent, '创建一天有效的单次邀请', async () => {
    const invited = await client.invite({ expiresAt: Date.now() + 86400000 });
    inviteArea.replaceChildren();
    add(inviteArea, 'p', '请将以下邀请码和站点地址交给新成员，页面关闭后无法再次查看邀请码。');
    copyBox(inviteArea, invited.invite);
    showInvite(invited);
  }, '');
  const invites = fold(parent, '有效邀请');
  function showInvite(invite) {
    const row = line(invites);
    add(row, 'span', invite.id.slice(0, 8) + ' · ' + time(invite.expiresAt) + ' 失效');
    button(row, '撤销', async () => {
      await client.call('revokeInvite', { id: invite.id }); row.remove(); inviteArea.replaceChildren();
    }, 'danger');
  }
  data.invites.forEach(showInvite);
  const members = fold(parent, '站点成员');
  for (const user of state.members) {
    const row = line(members);
    add(row, 'span', user.name);
    if (user.id !== state.user.id) button(row, '移除成员', async () => {
      if (!confirm('移除“' + user.name + '”后，其项目和发布链接将停止共享。确定移除？')) return;
      await client.call('removeMember', { id: user.id }); await dashboard('admin');
    }, 'danger');
  }
  const devices = fold(parent, '已绑定设备');
  devices.open = true;
  for (const device of data.devices) {
    const row = line(devices);
    add(row, 'span', device.name + ' · ' + device.label + ' · ' + (Date.now() - device.lastSeen < 60000 ? '最近在线' : time(device.lastSeen)));
    if (device.id !== state.deviceId) button(row, '移除设备', async () => {
      await client.call('removeDevice', { id: device.id }); row.remove();
    }, 'danger');
  }
}
async function sharing(parent, state, project) {
  const projectId = project.id;
  const area = fold(parent, '项目授权');
  const { grants } = await client.call('grants', { projectId });
  const peers = state.members.filter(u => u.id !== state.user.id);
  if (!peers.length) meta(area, '站点中还没有其他成员。');
  for (const user of peers) {
    const row = line(area);
    add(row, 'span', user.name);
    const select = add(row, 'select');
    select.setAttribute('aria-label', user.name + ' 的权限');
    for (const [title, value] of [['无权限',''],['仅查看','view'],['查看和下载','view download'],
      ['查看和协作','view collaborate'],['查看、协作和下载','view collaborate download']]) {
      const option = add(select, 'option', title);
      option.value = value;
    }
    const current = grants.find(g => g.userId === user.id)?.rights || [];
    select.value = ['view','collaborate','download'].filter(x => current.includes(x)).join(' ');
    button(row, '保存', async () => {
      await client.grant({ projectId, userId: user.id, rights: select.value ? select.value.split(' ') : [] });
      notice('已更新授权');
    });
  }
  const docs = fold(parent, '发布文档批注');
  const form = add(docs, 'form');
  const title = field(form, '标题', 'text', 120), description = field(form, '文档正文', 'textarea', 100000);
  const reporter = field(form, '批注人或收件组名称', 'text', 60);
  const recipient = add(add(form, 'label', '授权范围'), 'select');
  add(recipient, 'option', '持链接者可批注').value = '';
  for (const peer of peers) add(recipient, 'option', '仅限 ' + peer.name).value = peer.id;
  const output = add(docs, 'div');
  submit(form, '生成七天有效的链接', async () => {
    const link = await client.publish({ projectId, appId: crypto.randomUUID(), version: 1, title: title.value,
      description: description.value, access: 'comment', userId: recipient.value || undefined,
      reporter: reporter.value, expiresAt: Date.now() + 7 * 86400000 });
    output.replaceChildren();
    copyBox(output, link.url);
    renderLink({ ...link, access: 'comment', title: title.value, reporter: reporter.value });
    form.reset();
  });
  const published = fold(parent, '已发布页面');
  function renderLink(link) {
    const item = add(published, 'article'), row = line(item);
    add(row, 'span', link.title + ' · ' + link.reporter);
    if (link.expiresAt) meta(item, '有效至 ' + time(link.expiresAt));
    if (link.access === 'comment') {
      const list = add(item, 'div');
      button(row, '查看批注', async () => {
        list.replaceChildren();
        let after = 0, more = true;
        while (more) {
          const data = await client.call('comments', { id: link.id, after });
          for (const comment of data.comments) {
            meta(list, time(comment.createdAt));
            if (comment.anchor) add(list, 'blockquote', comment.anchor);
            add(list, 'p', comment.text); after = comment.seq;
          }
          more = data.more;
        }
        if (!after) meta(list, '尚无批注');
      });
    }
    button(row, '撤销链接', async () => {
      if (!confirm('撤销「' + link.title + '」后，' + link.reporter +
        ' 将立即失去链接访问权限。原链接无法恢复，已提交的内容会保留。确定撤销？')) return;
      await client.revoke({ id: link.id });
      item.remove(); output.replaceChildren();
    }, 'danger');
  }
  state.links.filter(link => link.projectId === projectId).forEach(renderLink);
}

async function attachments(parent, project) {
  const projectId = project.id, area = fold(parent, '项目附件');
  if (project.rights.includes('collaborate')) {
    const form = add(area, 'form'), input = field(form, '上传非空文件（每片最多 4 MiB，自动分片）', 'file');
    submit(form, '上传', async () => {
      const file = input.files[0];
      if (!file?.size) return notice('请选择非空文件。');
      const upload=crypto.randomUUID(), size=file.size, step=4*1024*1024;
      for(let start=0,part=0;start<size;start+=step,part++) {
        const bytes=new Uint8Array(await file.slice(start,start+step).arrayBuffer());
        let data='';
        for(let i=0;i<bytes.length;i+=8192) data+=String.fromCharCode(...bytes.subarray(i,i+8192));
        const result=await client.call('upload',{projectId,name:file.name,data:btoa(data),
          ...(size>step && {upload,part,size,final:start+step>=size})});
        if (start+step<size && result.part!==part) throw new Error('team/version');
      }
      form.reset(); await reload();
    });
  }
  const list = add(area, 'div');
  async function reload() {
    return loadFiles();
  }
  async function loadFiles(before) {
    const { files,more } = await client.call('files', { projectId,before });
    if (!before) list.replaceChildren();
    else list.lastElementChild?.remove();
    for (const file of files) {
      const row = line(list);
      add(row, 'span', file.name + ' · ' + Math.ceil(file.size / 1024) + ' KB');
      if (project.rights.includes('download')) button(row, '下载', async () => {
        const chunks=[];
        for(let part=0;;part++) {
          const result=await client.call('download',{projectId,id:file.id,part});
          chunks.push(new Blob([Uint8Array.from(atob(result.data),ch=>ch.charCodeAt(0))]));
          if (!result.more) break;
        }
        const blob=new Blob(chunks,{type:'application/octet-stream'});
        if (blob.size!==file.size) return notice('附件未完整下载，请重试。');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = file.name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      });
    }
    if (more) button(list, '查看更早附件', () => loadFiles(files.at(-1).seq));
    if (!files.length && !before) meta(list, '尚无附件');
  }
  button(area, '刷新附件', reload);
  await reload();
}

async function discussion(parent, project) {
  const projectId = project.id, current = generation;
  const history = add(parent, 'div', '', 'scroll');
  history.setAttribute('role', 'log');
  let after = 0, running = false;
  async function sync() {
    if (current !== generation || running) return;
    running = true;
    clearTimeout(timer);
    try {
      let more = true;
      while (more && current === generation) {
        const result = await client.messages({ projectId, after });
        const atBottom = history.scrollTop + history.clientHeight >= history.scrollHeight - 36;
        if (result.messages.length && !after) history.replaceChildren();
        for (const message of result.messages) {
          const article = add(history, 'article');
          add(article, 'small', message.author + ' · ' + time(message.createdAt));
          add(article, 'p', message.text); after = message.seq;
        }
        if (!after && !history.childElementCount) meta(history, '还没有消息。');
        if (atBottom) history.scrollTop = history.scrollHeight;
        more = result.more;
      }
    } catch (error) {
      if (current !== generation) return;
      if (error.code === 'team/denied') { await dashboard(); return; }
      report(error);
    } finally {
      running = false;
      if (current === generation) timer = setTimeout(sync, document.hidden ? 15000 : 3000);
    }
  }
  if (project.rights.includes('collaborate')) {
    const form = add(parent, 'form');
    const input = field(form, '新消息', 'textarea', 4000000);
    input.removeAttribute('maxlength');
    let before, deliveryId;
    submit(form, '发送', async () => {
      const text = input.value;
      if (before !== text) { deliveryId = crypto.randomUUID(); before = text; }
      if (new Blob([JSON.stringify({projectId,text,deliveryId})]).size>4000000)
        return notice('消息超过站点单次请求的 4,000,000 字节，请分段发送。');
      await client.send({ projectId, text, deliveryId });
      before = null;
      if (input.value === text) input.value = '';
      await sync();
    });
  } else meta(parent, '你对本项目只有查看权限。');
  await sync();
}

async function dashboard(selected) {
  reset();
  const current = generation, state = await client.state();
  if (current !== generation) return;
  add(nav, 'span', state.user.name);
  button(nav, '刷新', () => dashboard(selected));
  if (state.user.admin) button(nav, '站点管理', () => dashboard('admin'));
  button(nav, '退出登录', async () => { try { await client.logout(); } finally { login(); } });
  const grid = add(main, 'div', '', 'grid');
  const side = add(grid, 'section'), content = add(grid, 'section');
  add(side, 'h2', '团队项目');
  const project = state.projects.find(p => p.id === selected) || state.projects[0];
  for (const p of state.projects) {
    const owner = state.members.find(user => p.ownerId === user.id);
    button(side, p.name + ' · ' + (p.ownerId === state.user.id ? '我' : owner?.name), () => dashboard(p.id),
      p.id === project?.id && selected !== 'admin' ? 'tab' : 'tab minor');
  }
  const form = add(side, 'form'), name = field(form, '项目名称', 'text', 100);
  submit(form, '新建项目', async () => { const result = await client.createProject({ name: name.value }); await dashboard(result.id); });
  if (state.pending) meta(side, '待同步至桌面端 · 填报 ' + state.pending + ' 份');
  if (selected === 'admin') return administration(content, state);
  if (!project) { add(content, 'h1', '还没有团队项目'); meta(content, '新建项目或联系项目发起人授权。'); return; }
  add(content, 'h1', project.name);
  await discussion(content, project);
  if (generation !== current) return;
  await attachments(content, project);
  if (project.ownerId === state.user.id) await sharing(content, state, project);
}

if (token) guest().catch(error => {
  if (error.code !== 'team/session') {
    const area = add(main, 'section', '', 'compact');
    add(area, 'h1', '暂时无法打开页面');
    meta(area, errors[error.code] || '请联系项目发起人。');
    button(area, '重新加载', guest);
  }
  report(error);
});
else login();

// Pasting a second link into the same tab only changes the fragment in some browsers.
window.addEventListener('hashchange', () => { if (location.hash) location.reload(); });
