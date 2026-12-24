import { MAX_BODY_BYTES, connectKeys, ephemeral, PAIR_MS, relay } from './protocol.mjs';

const byId = id => document.getElementById(id);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const date = time => new Date(time).toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
let session, photo, busy = false, decoding = false, lastTasks, noticeTimer;
function notice(text = '', error = false) {
  clearTimeout(noticeTimer);
  byId('notice').textContent = text;
  byId('notice').classList.toggle('error', error);
  if (!error && text) noticeTimer = setTimeout(() => notice(), 4500);
}
function page(id) {
  for (const name of ['pair','verify','workspace']) byId(name).hidden = id !== name;
  byId('leave').hidden = id === 'pair';
}
function availability() {
  const locked = busy || decoding;
  for (const control of document.querySelectorAll('#join button,#join input,#compose button,#compose input,#tasks button,#refresh,#older')) {
    control.disabled = locked;
  }
  byId('send').disabled = locked || (!byId('draft').value.trim() && !photo);
  byId('draft').readOnly = busy;
}
function removePhoto() {
  if (photo) URL.revokeObjectURL(photo.preview);
  photo = undefined;
  byId('preview').hidden = true;
  byId('photo').removeAttribute('src');
  availability();
}
function reset(reason = '') {
  const old = session;
  session = undefined;
  if (old) {
    old.abort.abort();
    if (old.handle) void relay(location.origin, { action:'close', handle:old.handle }, undefined, true).catch(() => {});
  }
  for (const id of ['messages','tasks','daily','name','digits']) byId(id).replaceChildren();
  byId('join').reset();
  byId('compose').reset();
  lastTasks = undefined;
  busy = decoding = false;
  removePhoto();
  page('pair');
  notice(reason, Boolean(reason));
}
function tab(id) {
  notice();
  for (const button of document.querySelectorAll('nav button')) {
    const selected = button.dataset.tab === id;
    button.setAttribute('aria-pressed', String(selected));
    byId(button.dataset.tab).hidden = !selected;
  }
}
function active(current) {
  if (current !== session || current.abort.signal.aborted) throw new Error('companion/ended');
}
async function post(current, input) {
  active(current);
  const timeout = AbortSignal.timeout(10000);
  const result = await relay(location.origin, input, AbortSignal.any([current.abort.signal, timeout]));
  active(current);
  return result;
}
async function command(current, input) {
  let result = await exchange(current,input);
  if (result.chunk === undefined) return result;
  const parts = [result.chunk];
  while (result.next !== undefined) {
    result = await exchange(current,{action:'moreState',offset:result.next});
    if (typeof result.chunk !== 'string') throw new Error('companion/ended');
    parts.push(result.chunk);
  }
  return JSON.parse(parts.join(''));
}
async function exchange(current, input) {
  const end = Date.now() + (current.ready ? 45000 : PAIR_MS);
  let packet = await current.keys.seal(input);
  while (Date.now() < end) {
    active(current);
    let data;
    try { data = await post(current, { action:'sync', handle:current.handle, packet }); }
    catch (error) {
      active(current);
      if (!(error instanceof TypeError || error.name === 'TimeoutError')) throw error;
      notice('网络中断，正在重连…');
      await sleep(1500);
      continue;
    }
    packet = undefined;
    if (data.peer !== current.peer) throw new Error('companion/ended');
    if (data.packet) {
      const result = await current.keys.open(data.packet);
      active(current);
      return result;
    }
    await sleep(650);
  }
  throw new Error('companion/ended');
}
function option(item, index, multi, name) {
  const label = element('label', undefined, 'option');
  const control = element('input');
  control.type = multi ? 'checkbox' : 'radio';
  control.name = name;
  control.checked = item.recommended;
  control.value = String(index);
  const copy = element('span', (index+1)+'. '+item.label + (item.recommended ? '（推荐）' : ''));
  if (item.description) copy.append(element('small', item.description));
  label.append(control, copy);
  return label;
}
function question(item) {
  const form = element('form');
  const questions = item.questions ?? [item];
  questions.forEach((q, i) => {
    const name = 'choice' + i;
    form.append(element('strong', q.question), element('p', q.multi ? '可多选' : '单选'));
    q.options.forEach((row, index) => form.append(option(row, index, q.multi, name)));
    if (q.custom) {
      const input = element('textarea');
      input.name = 'custom' + i;
      input.placeholder = '也可以填写其他回答';
      input.setAttribute('aria-label','其他回答');
      if (!q.multi) {
        const radios = form.querySelectorAll('input[name="' + name + '"]');
        input.oninput = () => radios.forEach((radio, j) => { radio.checked = !input.value.trim() && q.options[j].recommended; });
        radios.forEach(radio => { radio.onchange = () => { input.value = ''; }; });
      }
      form.append(input);
    }
  });
  form.append(element('button', '提交回答', 'main'));
  form.onsubmit = event => {
    event.preventDefault();
    const data = new FormData(form);
    const answers = questions.map((q, i) => ({ indices:data.getAll('choice' + i).map(Number), text:String(data.get('custom' + i) ?? '').trim() }));
    if (answers.some(a => !a.indices.length && !a.text)) return notice('请为每道题选择或填写回答。', true);
    void run({ action:'answer', id:item.id, ...(item.questions ? { answers } : answers[0]) }, '已提交回答');
  };
  return form;
}
function approval(item) {
  const row = element('article');
  row.append(element('strong', item.title), element('p', item.target, 'copy'));
  const actions = element('div', undefined, 'actions');
  for (const accept of [false,true]) {
    if (accept && !item.canApprove) continue;
    const button = element('button', accept ? '仅允许这一次' : '拒绝', accept ? 'main' : '');
    button.onclick = () => void run({ action:'decide', id:item.id, accept }, accept ? '已允许本次操作' : '已拒绝');
    actions.append(button);
  }
  row.append(actions);
  return row;
}
function render(data, append = false) {
  byId('name').textContent = data.name;
  const messages = byId('messages');
  if (!append) messages.replaceChildren();
  byId('older').hidden = !data.before;
  byId('older').onclick = () => run({action:'state',before:data.before});
  session.readingHistory = append;
  for (const item of [...data.messages].reverse()) {
    const row = element('article');
    if (item.mine) row.className='mine';
    row.append(element('strong', item.mine ? '我' : data.name), element('time', date(item.at)),
      element('p', item.text, 'copy'));
    if (item.attachment) row.append(element('p', '附件保存在电脑上'));
    messages.append(row);
  }
  if (!data.messages.length) messages.append(element('p', '还没有私聊消息。'));
  const tasks = byId('tasks'), count = data.questions.length + data.approvals.length;
  document.querySelector('[data-tab="tasks"]').textContent = count ? '待办 ' + count : '待办';
  const version = JSON.stringify([data.questions, data.approvals]);
  if (lastTasks !== version) {
    // Reuse pending forms so an unrelated incoming card cannot erase a draft.
    const remaining = new Map([...tasks.children].map(node => [node.dataset.id,node]));
    const nodes = [];
    for (const item of [...data.questions,...data.approvals]) {
      const node = remaining.get(item.id) ?? (item.options || item.questions ? question(item) : approval(item));
      node.dataset.id = item.id;
      nodes.push(node);
    }
    tasks.replaceChildren(...nodes);
    if (!count) tasks.append(element('p', '目前没有需要你决定的事。'));
    lastTasks = version;
  }
  const daily = byId('daily');
  daily.replaceChildren(element('h2', '今天的工作'),
    element('p', '电脑当地日期 · 私聊回复 '+data.report.replies+' 条 · 交付文件 '+data.report.delivered+' 份'));
  page('workspace');
}
async function run(input, success) {
  const current = session;
  if (!current?.ready || busy || decoding) return;
  busy = true;
  availability();
  const mutating = input.action !== 'state';
  if (mutating && new TextEncoder().encode(JSON.stringify(input)).length > MAX_BODY_BYTES) {
    busy = false; availability();
    return notice('本次内容超过手机连接的传输容量，请分开发送。已保留输入。',true);
  }
  let accepted = false;
  try {
    if (mutating) {
      notice('正在提交…');
      const result = await command(current, input);
      active(current);
      accepted = result.ok === true && result.value?.accepted === true;
      if (accepted && input.action === 'send') { byId('draft').value = ''; removePhoto(); }
      notice(accepted ? success : '未提交，请检查电脑上的任务状态。', !accepted);
    }
    const result = await command(current, mutating ? { action:'state' } : input);
    active(current);
    if (!result.ok) throw new Error('companion/ended');
    render(result.value, Boolean(input.before));
  } catch {
    if (current === session) reset(accepted ? success + '，连接已断开。' :
      mutating ? '连接中断，提交结果未知。请先在电脑上核对，避免重复发送。' : '连接已断开，请重新配对。');
  } finally {
    if (session === current) { busy = false; availability(); }
  }
}
byId('address').textContent = location.origin;
byId('code').oninput = event => { event.target.value = event.target.value.replace(/\D/g, '').slice(0, 8); };
byId('join').onsubmit = async event => {
  event.preventDefault();
  if (busy || session) return;
  busy = true;
  availability();
  notice('正在连接…');
  const current = session = { abort:new AbortController() };
  try {
    const code = byId('code').value;
    const local = await ephemeral();
    const join = await post(current, { action:'join', code, key:local.key });
    current.handle = join.handle;
    current.peer = join.peer;
    current.keys = await connectKeys(local, join.peer, code, true);
    active(current);
    const digits = current.keys.verification;
    byId('digits').textContent = digits.slice(0,4) + ' ' + digits.slice(4);
    page('verify');
    notice();
    const result = await command(current, { action:'state' });
    active(current);
    if (!result.ok) throw new Error('companion/ended');
    current.ready = true;
    tab('chat');
    render(result.value);
  } catch {
    if (session === current) reset('配对失败或已过期，请在电脑上重新生成配对码。');
  } finally {
    if (session === current) { busy = false; availability(); }
  }
};
byId('leave').onclick = () => reset();
byId('refresh').onclick = () => void run({ action:'state' });
for (const button of document.querySelectorAll('nav button')) button.onclick = () => tab(button.dataset.tab);
byId('draft').oninput = availability;
byId('compose').onsubmit = event => {
  event.preventDefault();
  const text = byId('draft').value.trim();
  if (text || photo) void run({ action:'send', text, photo:photo?.data }, '电脑已接收任务');
};
byId('remove').onclick = removePhoto;
byId('camera').onclick = () => byId('capture').click();
byId('album').onclick = () => byId('choose').click();
for (const input of [byId('capture'),byId('choose')]) input.onchange = async () => {
  const current = session, file = input.files[0];
  input.value = '';
  if (!file || !current || busy || decoding) return;
  decoding = true;
  availability();
  let bitmap;
  try {
    if (!file.type.startsWith('image/') || file.size > 50 * 1024 * 1024) throw new Error();
    bitmap = await createImageBitmap(file);
    const canvas = element('canvas');
    // Re-encode without camera metadata. Keep the native dimensions when
    // possible, then size the JPEG to the remaining authenticated frame.
    const envelope = JSON.stringify({action:'send',text:byId('draft').value.trim(),photo:''});
    const available = Math.floor((MAX_BODY_BYTES - new TextEncoder().encode(envelope).length) / 4) * 3;
    let width=bitmap.width, height=bitmap.height, blob;
    while (available>0 && width>0 && height>0) {
      canvas.width=width; canvas.height=height;
      canvas.getContext('2d').drawImage(bitmap,0,0,width,height);
      blob = await new Promise(resolve => canvas.toBlob(resolve,'image/jpeg',.9));
      if (blob?.type==='image/jpeg' && blob.size<=available) break;
      const scale = blob ? Math.min(.95,Math.sqrt(available/blob.size)) : .5;
      width = Math.floor(width*scale); height = Math.floor(height*scale);
      blob = undefined;
    }
    if (!blob) throw new Error();
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
    active(current);
    removePhoto();
    photo = { data, preview:URL.createObjectURL(blob) };
    byId('photo').src = photo.preview;
    byId('preview').hidden = false;
    notice();
  } catch { if (session === current) notice('无法读取照片，请选择较小的图片。', true); }
  finally { bitmap?.close(); if (session === current) { decoding = false; availability(); } }
};
async function refresh() {
  const current = session;
  if (!current?.ready || document.hidden || busy || decoding) return;
  if (current.readingHistory || byId('compose').contains(document.activeElement) || byId('tasks').contains(document.activeElement)) {
    // Keep the editor responsive while still detecting desktop revocation.
    try { await post(current, { action:'sync', handle:current.handle }); }
    catch (error) {
      if (session === current && error.message === 'companion/ended') reset('连接已断开，请重新配对。');
    }
  } else await run({ action:'state' });
}
setInterval(refresh, 15000);
document.addEventListener('visibilitychange', refresh);
window.addEventListener('pagehide', () => reset());
if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => {});
