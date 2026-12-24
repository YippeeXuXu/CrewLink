import { CHAT_LIMITS } from '../../packages/shared/collaboration-limits.js';
import { useEffect, useRef, useState } from 'react';
import { invoke } from './api.js';
import { Field, Icon, Modal, errorText } from './ui.jsx';
import { GroupedModelSelect } from './components/Select.jsx';
import { isLoopbackUrl, providerHasCredentials } from '../../packages/shared/provider-auth.js';

const problems = {
  account:'图片服务或所选模型不可用。请在设置中检查服务地址、密钥和模型列表。',
  room:'会话已变更。图片创作仅限本方员工私聊和内部项目群。',
  service:'服务未返回结果。请检查模型是否支持当前功能，重试前请先核对服务用量。',
  format:'可选 PNG、JPEG 或 WebP。转换后的静态 PNG 和服务返回的图片须在 8 MiB、4096 × 4096 像素以内。',
  exists:'这个名称已被使用。请换一个新文件名，原文件已保留。',
  cancelled:'已停止等待，图片服务仍可能计费。描述和参考图已保留。',
  save:'无法保存，请换一个位置并保留 .png 扩展名。',
  missing:'这张图片已不可用，请另选一版。',
};
function friendly(error) {
  const code=String(error?.message).match(/image\/([a-z-]+)/)?.[1];
  return problems[code] ?? errorText(error);
}

// Only retain unsent text in the current renderer, including while the user
// closes the dialog to add a provider. Switching company restarts the app.
const drafts=new Map();
function remember(roomId,text) {
  drafts.delete(roomId);
  if (text) drafts.set(roomId,text);
}
async function upload(file) {
  if (!file || !['image/png','image/jpeg','image/webp'].includes(file.type)) throw new Error('image/format');
  const name = file.name;
  if (file.type !== 'image/png') {
    const bitmap = await createImageBitmap(file);
    try {
      if (bitmap.width>4096 || bitmap.height>4096) throw new Error('image/format');
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap,0,0);
      file = await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    } finally { bitmap.close(); }
  }
  if (!file || file.size>8*1024*1024) throw new Error('image/format');
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onerror=()=>reject(new Error('image/format'));
    reader.onload=()=>resolve({name,dataUrl:reader.result});
    reader.readAsDataURL(file);
  });
}
const label=row=>row.model?'作品 '+row.seq:'原图 '+row.seq;
export default function ImageStudio({roomId,accounts=[],onClose,onAttach,canAttach=false}) {
  const [prompt,setPrompt]=useState(()=>drafts.get(roomId)??'');
  const [model,setModel]=useState(null);
  const [picture,setPicture]=useState(null), [reference,setReference]=useState(null);
  const [history,setHistory]=useState([]), [more,setMore]=useState(false);
  const [task,setTask]=useState(''), [error,setError]=useState(''), [notice,setNotice]=useState('');
  const lock=useRef(false), picker=useRef(null), requests=useRef(new Map());
  const [pending,setPending]=useState([]), [failed,setFailed]=useState([]);
  const providers=accounts.filter(a=>a.enabled && a.apiKind==='openai-compatible' && providerHasCredentials(a) &&
    (a.baseUrl.startsWith('https://') || isLoopbackUrl(a.baseUrl)) && (a.manualModels.length || a.discoveredModels.length));
  const account=providers.find(a=>a.id===model?.providerAccountId);
  const busy=!!task;
  async function load(before) {
    const rows=await invoke('image:list',{roomId,...(before?{before}:{})});
    setMore(rows.length===25);
    setHistory(old=>before ? [...old,...rows] : rows);
    return rows;
  }
  const read=id=>invoke('image:read',{roomId,id});
  useEffect(()=>{
    let live=true;
    invoke('image:list',{roomId}).then(async rows=>{
      if (!live) return;
      setHistory(rows);setMore(rows.length===25);
      if (rows.length) {
        const last=await read(rows[0].id);
        if (live) setPicture(old=>old??last);
      }
    }).catch(e=>{if(live)setError(friendly(e));});
    return ()=>{
      live=false;
      for (const requestId of requests.current.keys()) void invoke('image:cancel',{roomId,requestId}).catch(()=>{});
    };
  },[roomId]);
  async function run(kind,action) {
    if (lock.current) return;
    lock.current=true;setTask(kind);setError('');setNotice('');
    try { await action(); }
    catch (e) { setError(friendly(e)); }
    finally { setTask('');lock.current=false; }
  }
  function close(e) {
    if (lock.current || requests.current.size) {e?.preventDefault();return;}
    onClose();
  }
  async function cancel(requestId) {
    try { await invoke('image:cancel',{roomId,requestId}); }
    catch (e) { setError(friendly(e)); }
  }
  async function generate() {
    if (!prompt.trim() || !account || lock.current) return;
    const requestId=crypto.randomUUID();
    const payload={roomId,requestId,accountId:account.id,expectedBaseUrl:account.baseUrl,
      modelId:model.modelId,prompt:prompt.trim()};
    if (reference?.id) payload.parentId=reference.id;
    else if (reference) payload.reference=reference.dataUrl.split(',')[1];
    requests.current.set(requestId,{requestId,prompt});
    setPending([...requests.current.values()]);
    setError(''); setNotice('');
    setPrompt(''); setReference(null); remember(roomId,'');
    try {
      const result=await invoke('image:generate',payload);
      setPicture(result);
      setNotice('已保存在本次会话的图片记录里。');
      await load().catch(()=>setNotice('图片已保存，重新打开后可查看历史。'));
    } catch (e) {
      setError(friendly(e));
      setFailed(old=>[...old,{requestId,prompt,reference}]);
    } finally {
      requests.current.delete(requestId);
      setPending([...requests.current.values()]);
    }
  }
  function chooseFile(event) {
    const file=event.target.files[0];
    event.target.value='';
    if (file) void run('reference',async()=>setReference(await upload(file)));
  }
  return <Modal title="图片创作" wide onClose={close}>
    <div className="image-studio">
      <section className="image-studio-form">
        <div inert={busy}><Field label="图片模型" hint={account
          ? `将把${reference?'描述和这张参考图':'描述'}发送给「${account.label}」的 ${new URL(account.baseUrl).host}。请确认模型支持${reference?'基于参考图修改':'生成图片'}。服务可能计费，停止等待后不会自动重试。`
          : '在「设置 → 模型与引擎」配置兼容图片接口的服务，并添加图片模型。'}><GroupedModelSelect value={model} accounts={providers} onChange={setModel} label="图片模型"/></Field></div>
        {!providers.length && <p role="status" className="muted">暂无可用服务，请在「模型与引擎」添加图片模型。</p>}
        <Field label="图片描述"><textarea rows={6} value={prompt} disabled={busy} placeholder="例如，画一张招聘海报背景，右侧留出职位说明的位置" onChange={e=>{setPrompt(e.target.value);remember(roomId,e.target.value);}}/></Field>
        <input type="file" hidden ref={picker} accept="image/png,image/jpeg,image/webp" onChange={chooseFile} aria-label="参考图片文件"/>
        {reference ? <div className="image-studio-reference">
          <img src={reference.dataUrl} alt="本次参考图"/>
          <span>{reference.id ? label(reference) : reference.name}</span>
          <button type="button" className="icon-button" aria-label="移除参考图" disabled={busy} onClick={()=>setReference(null)}><Icon name="close" size={16}/></button>
        </div> : <button type="button" className="secondary-button" disabled={busy} onClick={()=>picker.current.click()}>选择参考图</button>}
        <button type="button" className="primary-button" onClick={generate} disabled={busy||!account||!prompt.trim()}>
          {pending.length?'加入队列':reference?'生成修改版':'生成图片'}
        </button>
        {pending.map(({requestId,prompt},index)=><div key={requestId} className="row">
          <span className="image-job-label">{index?'排队中':'正在生成'} · {prompt}</span>
          <button type="button" className="secondary-button" onClick={()=>cancel(requestId)}>{index?'取消排队':'停止等待'}</button>
        </div>)}
        {failed.map(item=><div key={item.requestId} className="row">
          <span className="image-job-label" title={item.prompt}>未完成 · {item.prompt}</span>
          <button type="button" className="secondary-button" disabled={busy || !!prompt || !!reference}
            onClick={()=>{setPrompt(item.prompt);setReference(item.reference);remember(roomId,item.prompt);
              setFailed(old=>old.filter(row=>row!==item));}}>恢复到输入框</button>
        </div>)}
        {error && <p className="error" role="alert">{error}</p>}
        {notice && <p className="muted" role="status">{notice}</p>}
      </section>
      <section className="image-studio-result">
        <div className="image-studio-preview">
          {picture ? <img src={picture.dataUrl} alt={label(picture)} onError={()=>setError(problems.format)}/> :
            <div><Icon name="image" size={30}/>{!!pending.length && <p>正在等待图片服务返回结果…</p>}</div>}
        </div>
        {picture && <>
          <div className="row wrap">
            <strong>{label(picture)}</strong>
            {picture.parent && <button type="button" className="text-button" disabled={busy} onClick={()=>run('view',async()=>setPicture(await read(picture.parent)))}>查看上一版</button>}
            <span className="muted">{new Date(picture.created).toLocaleString('zh-CN')}</span>
          </div>
          <div className="row wrap">
            <button type="button" className="secondary-button" disabled={busy} onClick={()=>{setReference(picture);setNotice('请在图片描述中写下修改要求。');}}>基于此图修改</button>
            <button type="button" className="secondary-button" disabled={busy} onClick={()=>run('save',async()=>{
              const result=await invoke('image:save',{roomId,id:picture.id});
              if(!result.cancelled)setNotice('图片已另存。');
            })}>另存为</button>
            <button type="button" className="secondary-button" disabled={busy||!canAttach} onClick={()=>run('attach',async()=>{
              if (!canAttach) return;
              const attachment=await invoke('image:stage',{roomId,id:picture.id});
              await onAttach(attachment);onClose();
            })}>{task==='attach'?'正在添加…':'加入消息草稿'}</button>
          </div>
          {!canAttach && <p className="muted">草稿最多放 {CHAT_LIMITS.attachments} 个附件。请先移除多余附件，或等当前消息和附件处理完成。</p>}
        </>}
        {!!history.length && <details><summary>本会话图片记录 · {history.length}{more && '+'} 张</summary>
          <div className="image-studio-history">
          {history.map(row=><button type="button" className="secondary-button" key={row.id} disabled={busy} aria-pressed={picture?.id===row.id}
            onClick={()=>run('view',async()=>setPicture(await read(row.id)))}>{label(row)}</button>)}
          {more && <button type="button" className="text-button" disabled={busy} onClick={()=>run('history',()=>load(history.at(-1).seq))}>更多</button>}
          </div>
        </details>}
      </section>
    </div>
  </Modal>;
}
