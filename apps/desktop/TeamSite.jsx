import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { InfoTip } from './components/InfoTip.jsx';
import { CustomSelect } from './components/Select.jsx';
import { invoke } from './api.js';
import { errorText, Icon } from './ui.jsx';
import { businessFields } from '../../packages/shared/business-board.js';

const call=(action,input={})=>invoke('team:'+action,input);
const texts={input:'请检查地址、姓名和填写内容。站点使用 HTTPS，本机测试可用回环地址。',session:'登录已失效，请断开后重新登录。',denied:'未获授权，或账号、密码、邀请信息不正确。',conflict:'已有同名内容或版本变化，请刷新核对。',offline:'暂时无法连接团队站点。本机工作仍可继续。',version:'站点版本或身份不匹配。',limit:'已超过站点允许的大小或数量。'};
const friendly=e=>texts[String(e.message).match(/team\/([a-z-]+)/)?.[1]]??errorText(e);
const actionLabels={base:'主表填报',event:'分批填报',view:'查看快照',comment:'文稿批注'};
const when=value=>new Date(value).toLocaleString('zh-CN');
const expires=hours=>Date.now()+Number(hours)*3600000;
const valuesOf=form=>Object.fromEntries(new FormData(form));
const field=(label,name,more={})=><label>{label}<input name={name} required maxLength={60} {...more}/></label>;

function Sharing({apps,project,members,busy,act}) {
  const [choice,setChoice]=useState(''), [access,setAccess]=useState('base');
  const app=apps.find(a=>a.id===choice)??apps[0];
  const note=access==='comment';
  const labels=app && (access==='view'?['code','title','group','plan','actual','gap'].map(k=>app.config.labels[k]):
    businessFields(app.config,access).filter(f=>f.key!=='reporter').map(f=>f.label));
  return <form className="site-stack" onSubmit={e=>{
    e.preventDefault();
    const {reporter,userId,hours,title,description,code}=valuesOf(e.currentTarget);
    const target={reporter,projectId:project.id,expiresAt:expires(hours),...(userId?{userId}:{})};
    act(async()=>{
      const result=note?await call('publishNote',{...target,title,description}):
        await call('publish',{...target,appId:app.id,version:app.version,access,code:code??''});
      return {message:(result.count==null?'':'已发布 '+result.count+' 条记录。')+'链接只在本次显示。请仅发给被授权人。',link:result.url};
    });
  }}>
    <div className="site-fields">
      <label>发布内容<CustomSelect label="发布内容" value={access} onChange={setAccess}
        options={Object.entries(actionLabels).map(([value,label]) => ({ value, label, disabled: value === 'event' && app?.config.mode !== 'events' }))} /></label>
      {!note && <label>本机业务应用<CustomSelect label="本机业务应用" value={app?.id ?? ''} required onChange={id => { setChoice(id); setAccess('base'); }}
        placeholder="请先在业务应用中发布" options={apps.map(a => ({ value: a.id, label: `${a.config.name} · 第 ${a.version} 版` }))} /></label>}
    </div>
    {note?<>{field('文稿标题','title',{maxLength:120})}<label>需要批注的正文<textarea name="description" rows={5} required maxLength={64000}/></label></>:
      app && <><p>可见字段 · {labels.join('、')}{access==='view' && '、状态'} <InfoTip label="网页访问范围说明" text={access==='view'?'仅发送这一版快照，后续可手动刷新。':'只提交，不展示已有记录。'} /></p>
      {field('限定记录编号','code',{required:false,placeholder:'留空表示全部编号',maxLength:4000})}</>}
    <div className="site-fields">{field('接收人姓名或标识','reporter')}
      <label>访问范围<CustomSelect label="访问范围" name="userId" options={[{ value: '', label: '持有此链接的人' },
        ...members.map(m => ({ value: m.id, label: '仅限成员 · ' + m.name }))]} /></label>
      <label>有效期<CustomSelect label="有效期" name="hours" options={[
        { value: '8', label: '8 小时' }, { value: '24', label: '1 天' }, { value: '168', label: '7 天' }]} /></label>
    </div>
    <button className="primary-button" disabled={busy || (!note && !app)}>发布到「{project.name}」并生成链接</button>
  </form>;
}
function PendingForm({item,busy,act}) {
  const [archive,setArchive]=useState(false);
  if (item.unmatched) return <article className="site-box">
    <strong>第 {item.seq} 笔 · {item.reporter} · {item.reason}</strong>
    <p>请在原发布设备和公司空间收取。本站点仍保留这份填报，本机不能收取或归档。原设备处理后，再点「收取填报」更新状态。</p>
  </article>;
  return <details className="site-box">
    <summary>{item.name} · {item.reporter} · {item.reason}</summary>
    <p>原表第 {item.sourceVersion} 版 · {item.archiveOnly?'可恢复原应用后重新核对，或只归档。':'当前第 '+item.version+' 版'}</p>
    {!item.archiveOnly && <dl>{item.originalFields.filter(f=>Object.hasOwn(item.values,f.key)).map(f=><div className="site-line" key={f.key}><dt>{f.label}</dt><dd>{item.values[f.key] || '空白'}</dd></div>)}</dl>}
    {archive?<div className="site-line"><span>站点会将这笔填报标为已处理，之后不能再收取，数据不会计入看板。</span>
      <button className="secondary-button" onClick={()=>setArchive(false)}>返回</button>
      <button className="danger-text" disabled={busy} onClick={()=>act(async()=>{
        await call('resolve',{seq:item.seq,decision:'archive'});return {message:'已归档，数据未计入看板。'};
      })}>确认归档</button></div>:
      item.archiveOnly?<button className="quiet-button" type="button" onClick={()=>setArchive(true)}>只归档</button>:
      <form className="site-stack" onSubmit={e=>{
        e.preventDefault();const values=valuesOf(e.currentTarget);
        act(async()=>{await call('resolve',{seq:item.seq,version:item.version,decision:'apply',values});return {message:'已按当前字段收取，有冲突的记录请在业务应用中核对。'};});
      }}>
        <h4>核对当前字段</h4>
        <div className="site-fields">{item.fields.map(f=><label key={f.key}>{f.label}
          <input name={f.key} maxLength={4000} required={f.required} readOnly={Boolean(item.code && f.key==='code')} defaultValue={item.values[f.key]??''}/></label>)}</div>
        <div className="site-line"><button className="primary-button" disabled={busy}>按当前版本收取</button>
          <button className="quiet-button" type="button" onClick={()=>setArchive(true)}>只归档</button></div>
      </form>}
  </details>;
}
function RevokeLink({link,busy,act}) {
  const [confirming,setConfirming]=useState(false);
  if (!confirming) return <button disabled={busy} className="danger-text" onClick={()=>setConfirming(true)}>撤销链接</button>;
  return <div className="site-stack" role="group" aria-label="确认撤销链接">
    <p>撤销「{link.title}」后，{link.reporter} 将立即失去链接访问权限。原链接无法恢复，已提交的内容会保留。</p>
    <div className="site-line">
      <button disabled={busy} className="secondary-button" onClick={()=>setConfirming(false)}>取消</button>
      <button disabled={busy} className="danger-text" onClick={()=>act(async()=>{
        await call('revoke',{id:link.id});return {message:'链接已撤销。'};
      })}>确认撤销</button>
    </div>
  </div>;
}
export default function TeamSite({ pageActions = actions => actions } = {}) {
  const [site,setSite]=useState(null), [selected,select]=useState(''), [apps,setApps]=useState([]);
  const [feedback,setFeedback]=useState({}), [error,setError]=useState(''), [busy,setBusy]=useState(false);
  const [messages,setMessages]=useState([]), [draft,setDraft]=useState(''), sendId=useRef(null);
  const [held,setHeld]=useState([]), [comments,setComments]=useState(null), sequence=useRef(0);
  const project=site?.projects?.find(p=>p.id===selected)??site?.projects?.[0];
  const owned=project && project.ownerId===site.user.id;
  const others=site?.members?.filter(m=>m.id!==site.user.id)??[];
  async function load(id) {
    const seq=++sequence.current;
    const current=await call('state');
    if(seq!==sequence.current) return;
    const active=current.projects?.find(p=>p.id===id)??current.projects?.[0];
    if (!active || active.id!==selected) { setDraft(''); sendId.current=null; setMessages([]); setComments(null); }
    setSite(current);select(active?.id??'');
    if (!current.connected) { setApps([]);return; }
    const [items,unresolved]=await Promise.all([invoke('business:list'),call('held')]);
    if (seq===sequence.current) setHeld(unresolved);
    if (seq!==sequence.current) return;
    const metadata=await Promise.all(items.filter(x=>!x.draft).map(async item=>{
      const {config}=await call('layout',{appId:item.id,version:item.version});
      return {...item,config};
    }));
    if (seq!==sequence.current) return;
    setApps(metadata);
    if (!active) return;
    const part=await call('messages',{projectId:active.id,before:Number.MAX_SAFE_INTEGER});
    if (seq!==sequence.current) return;
    anchor.current=null;
    setEarlier(part.more);
    setMessages(part.messages);
  }
  const history=useRef(null),anchor=useRef(null),[earlier,setEarlier]=useState(false);
  useLayoutEffect(()=>{
    const el=history.current;
    if (el) el.scrollTop=el.scrollHeight-(anchor.current??0);
    anchor.current=null;
  },[messages]);
  async function older() {
    const seq=sequence.current;
    setBusy(true);
    try {
      const part=await call('messages',{projectId:project.id,before:messages[0].seq});
      if (seq!==sequence.current) return;
      const el=history.current;
      if (!el) return;
      anchor.current=el.scrollHeight-el.scrollTop;
      setEarlier(part.more);
      setMessages(current=>[...part.messages,...current]);
    } catch(e) {
      setError(friendly(e));
      if (/team\/(denied|session)/.test(e.message)) { setMessages([]);setComments(null);setSite(null); }
    } finally { setBusy(false); }
  }
  async function act(fn,id=selected) {
    if(busy) return;
    setBusy(true);setError('');setFeedback({});
    try {
      const result=await fn();
      if(result) setFeedback(result);
      await load(result?.projectId??id);
    } catch(e) {
      setError(friendly(e));
      if (/team\/(denied|session)/.test(e.message)) { setMessages([]);setComments(null);setSite(null); }
    } finally { setBusy(false); }
  }
  useEffect(()=>{void act(async()=>{});return ()=>{++sequence.current;};},[]);
  const logout=()=>act(async()=>{const r=await call('logout');setSite(null);setComments(null);setMessages([]);return {message:r.revoked?'已断开站点':'本机登录已清除，站点暂时不可达。'};});
  function form(fn) { return e=>{e.preventDefault();const form=e.currentTarget;const values=valuesOf(form);act(async()=>{const result=await fn(values);form.reset();return result;});}; }
  return <div className="page-content team-site">
    <div className="site-inner">
      {error && <div role="alert" className="site-line"><p className="error">{error}</p>
        <button className="text-button" disabled={busy} onClick={()=>act(async()=>{})}>重试</button>
        {!site && <button className="text-button" disabled={busy} onClick={logout}>断开本机连接</button>}</div>}
      {feedback.message && <div className="site-callout inset-card" role="status">{feedback.message}
        {feedback.link && <div className="site-line"><input value={feedback.link} readOnly aria-label="本次生成的链接或邀请码" onFocus={e=>e.target.select()}/>
          <button className="secondary-button" onClick={async()=>{try{await invoke('clipboard:writeText',{text:feedback.link});setFeedback({...feedback,message:'已复制，请仅发给被授权人。'});}catch(e){setError(errorText(e));}}}>复制</button></div>}</div>}
      {busy && <small role="status">正在连接…</small>}
      {site && !site.connected && <div className="site-login">
        <Icon name="link" size={24}/><h2>连接团队站点 <InfoTip label="站点数据说明" text="本机员工、模型和私聊保留在这台电脑。" /></h2>
        <form id="site-login" className="site-stack inset-card inset-body" onSubmit={form(async input=>{
          if(!input.invite) delete input.invite;
          input.remember=input.remember==='on';
          const login=await call('login',input);
          return {message:login.saved?'已连接团队站点':input.remember?'已连接，当前设备无法安全保存登录，下次需重新登录。':'已连接，本次退出应用后需重新登录。'};
        })}>
          {field('站点地址','url',{type:'url',maxLength:2048,placeholder:'https://team.example.org'})}
          <div className="site-fields">{field('姓名','name',{autoComplete:'username'})}{field('密码','password',{type:'password',maxLength:128,autoComplete:'current-password'})}</div>
          {field('设备名称','device',{defaultValue:'我的办公电脑',maxLength:80})}
          {field('首次加入时填写邀请码','invite',{required:false,maxLength:256,autoComplete:'off'})}
          <label className="site-remember"><input name="remember" type="checkbox"/>在这台电脑上记住登录（使用系统钥匙串）</label>
          {pageActions(<button form="site-login" className="primary-button" disabled={busy}>连接站点</button>)}
        </form>
      </div>}
      {site?.connected && <>
        <header className="site-line"><div><h2>{site.user.name}</h2><small>{site.url}</small></div>
          {pageActions(<><button className="text-button" disabled={busy} onClick={()=>act(async()=>{})}>刷新</button><button disabled={busy} className="quiet-button" onClick={logout}>断开</button></>)}</header>
        <div className="site-line site-callout inset-card"><strong>{site.pending} 条待同步填报</strong>
          <button disabled={busy} className="primary-button" onClick={()=>act(async()=>{
            const r=await call('sync');return {message:'已收件 '+r.received+' 条，冲突 '+r.conflicts+' 条，待核对 '+r.held+' 条。'+(r.more?'仍有未同步的数据。':'')};
          })}>收取填报</button>
          {site.user.admin && <button className="secondary-button" disabled={busy} onClick={()=>act(async()=>({message:'入站邀请码 24 小时内有效，仅可使用一次。',link:(await call('invite',{expiresAt:expires(24)})).invite}))}>邀请成员</button>}
        </div>
        {held.length>0 && <section className="site-stack"><h3>本机待核对</h3>
          <div className="inset-card inset-rows">{held.map(item=><PendingForm key={item.seq+'-'+item.version} item={item} busy={busy} act={act}/>)}</div></section>}
        <div className="site-line"><CustomSelect disabled={busy} aria-label="团队项目" value={project?.id ?? ''} onChange={id => act(async()=>{}, id)}
          placeholder="尚无团队项目" options={site.projects.map(p => ({ value: p.id, label: p.name + ' · ' + (p.ownerId === site.user.id ? '我发起的' : '参与的') }))} />
          <form className="site-line" onSubmit={form(async input=>({projectId:(await call('createProject',input)).id,message:'已创建空白团队项目。'}))}>
            <input aria-label="新项目名称" name="name" required maxLength={100} placeholder="新项目名称"/><button className="secondary-button" disabled={busy}>新建共享项目</button></form>
        </div>
        {project && <>
          <section><h3>{project.name} <InfoTip label="团队消息范围" text="团队消息只发送给这个共享项目的成员。" /></h3>
            <div className="inset-card inset-body">
              <div className="site-messages" ref={history}>
                {earlier && messages.length>0 && <button className="quiet-button" disabled={busy} onClick={older}>查看更早消息</button>}
                {!messages.length && <p>暂无消息</p>}
                {messages.map(m=><article key={m.seq}><small>{m.author} · {when(m.createdAt)}</small><p>{m.text}</p></article>)}
              </div>
              {project.rights.includes('collaborate') && <form className="site-line" onSubmit={e=>{
                e.preventDefault(); const text=draft.trim(); if(!text)return;
                sendId.current??=crypto.randomUUID();
                if(new Blob([JSON.stringify({text,deliveryId:sendId.current,projectId:project.id})]).size>4000000) {
                  setError('消息超过站点单次请求的 4,000,000 字节，请分段发送。');return;
                }
                act(async()=>{await call('send',{text,deliveryId:sendId.current,projectId:project.id});setDraft('');sendId.current=null;});
              }}><input placeholder="发给团队项目成员" aria-label="团队消息" value={draft} disabled={busy} onChange={e=>{setDraft(e.target.value);sendId.current=null;}}/><button disabled={busy || !draft.trim()} className="primary-button">发送</button></form>}
            </div>
          </section>
          <div className="inset-card inset-rows">
            {owned && others.length>0 && <details className="site-box"><summary>项目成员权限</summary><form className="site-line" onSubmit={form(async ({userId,right})=>{
              await call('grant',{projectId:project.id,userId,rights:right?right.split(','):[]});return {message:right?'成员权限已更新。':'已撤销项目权限。'};
            })}>
              <CustomSelect aria-label="成员" name="userId" options={others.map(m => ({ value: m.id, label: m.name }))} />
              <CustomSelect aria-label="项目权限" name="right" options={[
                { value: 'view', label: '仅查看' }, { value: 'collaborate', label: '查看并协作' },
                { value: 'collaborate,download', label: '协作和下载' }, { value: '', label: '撤销权限' }]} />
              <button disabled={busy} className="secondary-button">应用权限</button>
            </form></details>}
            {owned && <details key={project.id} className="site-box"><summary>发布授权网页</summary><Sharing project={project} members={others} apps={apps} act={act} busy={busy}/></details>}
            {site.links.filter(link=>link.projectId===project.id).map(link=><article className="site-box" key={link.id}>
              <strong>{link.title} · {actionLabels[link.access]}</strong><p>{link.reporter} · {when(link.expiresAt)} 失效</p>
              <div className="site-line">
                {link.local && link.access==='view' && <button disabled={busy} className="text-button" onClick={()=>act(async()=>{const {count}=await call('refresh',{id:link.id});return {message:'已更新网页快照，共 '+count+' 条记录。'};})}>更新快照</button>}
                {link.access==='comment' && <button disabled={busy} className="text-button" onClick={()=>act(async()=>setComments({...await call('comments',{id:link.id,after:0}),id:link.id}))}>读取批注</button>}
                <RevokeLink link={link} busy={busy} act={act}/>
              </div>
              {comments?.id===link.id && comments.more && <button className="text-button" disabled={busy} onClick={()=>act(async()=>{
                const page=await call('comments',{id:link.id,after:comments.comments.at(-1).seq});
                setComments({id:link.id,more:page.more,comments:[...comments.comments,...page.comments]});
              })}>加载更多批注</button>}
              {comments?.id===link.id && (!comments.comments.length?<p>暂无批注。</p>:comments.comments.map(c=><p key={c.seq}>{c.reporter} · {c.anchor} · {c.text}</p>))}
            </article>)}
          </div>
        </>}
      </>}
    </div>
  </div>;
}
