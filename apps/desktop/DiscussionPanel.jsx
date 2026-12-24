import { searchPreviewText } from '../../packages/shared/search-preview.js';
import { useEffect, useRef, useState } from 'react';
import { invoke } from './api.js';
import { Avatar, Icon, errorText } from './ui.jsx';
import { friendlyModelName } from './presentation.js';
import ChatDrawer from './components/ChatDrawer.jsx';
import { InfoTip } from './components/InfoTip.jsx';
import { GroupedModelSelect } from './components/Select.jsx';

const toggle=(list,id)=>list.includes(id)?list.filter(row=>row!==id):[...list,id];
export function adoptionDraft(answer, name) {
  // Quote each line, keeping copied mentions from rerouting the source chat.
  const quote = (name + '：\n' + answer.text.trim()).replace(/(^|[^A-Za-z0-9._+-])([@＠])(?=\S)/gu, '$1$2\u200b').replace(/^/gm, '> ');
  return { text: quote + '\n\n', target: answer.employeeId, attachments: [], replyTo: null };
}

export function AnswerComparison({ answers, people, busy, adopt }) {
  return <div className="discussion-answers">
    {answers.map(answer => {
      const person = people.find(e => e.id === answer.employeeId);
      const name = person?.name ?? '原员工';
      return <section key={answer.employeeId}>
        <header><Avatar {...person} name={name} size={24}/><strong title={name}>{name}</strong></header>
        <small>{friendlyModelName(answer.modelId) || '未记录模型'}</small>
        {!answer.failed && <button className="secondary-button" disabled={busy || !person}
          title="引用到原会话输入框" onClick={() => adopt(adoptionDraft(answer, name))}>采纳</button>}
        <p>{answer.failed ? '本次未能完成。' : answer.text}</p>
      </section>;
    })}
  </div>;
}

export function SourceChips({ selected, messages, locked, remove }) {
  return <div className="discussion-chips">
    {selected.map(id => {
      const message = messages.find(row => row.messageId === id);
      const preview = message ? searchPreviewText(message.text ?? '') || '附件' : '原消息未加载';
      return <button type="button" className="discussion-chip" key={id} title={preview}
        disabled={locked} aria-label={locked ? preview : '移除引用 ' + preview} onClick={() => remove(id)}>
        <span><strong>{message?.authorPrincipalId === 'local-owner:owner' ? '我' : message?.authorLabel}</strong>{preview}
        {message?.attachments?.length > 0 && ' · 附件 ' + message.attachments.length + ' 份'}</span>
        {!locked && <Icon name="close" size={14}/>}
      </button>;
    })}
  </div>;
}

export default function DiscussionPanel({hidden,roomId,sources = [],retryMode,recipient,employees,data,messages,onClose,onDraft}){
  const initial = sources.length === 1 ? sources[0] : null;
  const people=employees.filter(e=>e?.status==='active');
  const author=people.find(e=>'local:'+e.id===initial?.authorPrincipalId) ?? people.find(e=>e.id===recipient?.id) ?? people[0];
  const [selected,setSelected]=useState(() => sources.map(m => m.messageId)),[targets,setTargets]=useState(author?[author.id]:[]);
  const [chooseModel,setChooseModel]=useState(retryMode==='change');
  const [model,setModel]=useState(null),[text,setText]=useState(''),[query,setQuery]=useState('');
  const [topic,setTopic]=useState(null),[topics,setTopics]=useState([]),[title,setTitle]=useState('');
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[confirm,setConfirm]=useState(false);
  const request=useRef(null),live=useRef(true),last=useRef(null),tail=useRef(null);
  last.current=topic;
  const api=(method,args={})=>invoke('discussion:'+method,{roomId,...args});
  useEffect(()=>{
    live.current=true;
    api('list').then(setTopics).catch(e=>setError(errorText(e)));
    return ()=>{
      live.current=false;
      if(request.current) void invoke('discussion:stop',{requestId:request.current}).catch(()=>{});
      if(last.current && !last.current.title) void api('discard',{topicId:last.current.topicId}).catch(()=>{});
    };
  },[roomId]);
  useEffect(()=>{if(topic) tail.current?.lastElementChild?.scrollIntoView({block:'start'});},[topic]);
  useEffect(() => {
    if (!retryMode) return;
    if (retryMode==='original') {
      applyOrigin({messageId:initial.messageId,employeeId:recipient.id});
      return;
    }
    let current = true;
    setBusy(true);
    api('origin', { messageId: initial.messageId }).then(origin => {
      if (current) applyOrigin(origin);
    }).catch(e => { if (current) setError(errorText(e)); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [roomId, retryMode, initial?.messageId]);
  function present(item){
    setChooseModel(false);
    setSelected(item.messageIds);setTargets(item.employeeIds);setTopic(item);last.current=item;setTitle(item.title??'');setText('');setError('');
  }
  async function perform(fn){
    if(busy) return;
    setError('');setBusy(true);
    try {await fn();}
    catch(e) {
      const reason=String(e.code??e.message);
      setError(reason.includes('discussion/limit')?'本次讨论内容过长，请精简问题、减少引用或另开话题。':
        reason.includes('run/cancelled')?'已停止。草稿已保留。':errorText(e));
    } finally {setBusy(false);}
  }
  async function ask(){
    if(!text.trim() || !targets.length || busy) return;
    await perform(async()=>{
      const requestId=crypto.randomUUID();request.current=requestId;
      try {
        const next=await api('ask',{requestId,employeeIds:targets,messageIds:selected,text:text.trim(),
          ...(topic?{topicId:topic.topicId}:{}),...(model?{model}:{})});
        if(live.current) present(next);
        else if(!next.title) await api('discard',{topicId:next.topicId});
      } finally {request.current=null;}
    });
  }
  function applyOrigin(origin) {
    setSelected([origin.messageId]);setTargets([origin.employeeId]);setText('请重新回答选中的原始要求，只给出文字答复。');
  }
  function retry(){
    void perform(async()=>{
      const origin=await api('origin',{messageId:initial.messageId});
      applyOrigin(origin);
    });
  }
  const visible=messages.filter(m=>!query || (m.authorLabel+' '+m.text).toLowerCase().includes(query.toLowerCase()) || selected.includes(m.messageId));
  const recipients = targets.map(id => {
    const person = people.find(employee => employee.id === id);
    return person ? '@' + person.name : '原员工不可用';
  }).join('、');
  const participants = <div className="row wrap">{people.map(e => <label key={e.id}>
    <input type="checkbox" disabled={busy || !!topic} checked={targets.includes(e.id)}
      onChange={()=>setTargets(toggle(targets,e.id))}/>{e.name}
  </label>)}</div>;
  const close=()=>onClose();
  if (hidden) return null;
  return <ChatDrawer className="discussion-drawer" title={topic?.title??'单独讨论'} onClose={close}>
    <div className="discussion-layout">
      <main>
        <div className="discussion-history">
        {!topic && topics.length>0 && <details className="discussion-picker"><summary>继续话题 · {topics.length} 个</summary>{topics.map(item=><button type="button" className="topic-link" key={item.topicId} disabled={busy}
          onClick={()=>perform(async()=>{present(await api('open',{topicId:item.topicId}));setModel(null);})}>{item.title}<small>{item.count} 轮</small></button>)}</details>}
        <div className="discussion-context">
          <h4>带入原消息 · {selected.length} 条 <InfoTip label="讨论范围说明"
            text="仅带入勾选的消息和附件中已提取的文字。每位员工独立作答，只看到自己的历史回答，无工具权限。采纳的答复会引用到原会话草稿，由你发送。" /></h4>
          <SourceChips selected={selected} messages={messages} locked={busy || !!topic} remove={id=>setSelected(toggle(selected,id))}/>
        </div>
        {!topic && <details className="discussion-picker">
        <summary>选择更多消息 · {messages.length} 条</summary>
        <input type="search" aria-label="筛选讨论消息" placeholder="筛选消息" value={query} onChange={e=>setQuery(e.target.value)}/>
        <div className="discussion-sources">
          {visible.slice().reverse().map(m=>{
            const preview = searchPreviewText(m.text ?? '') || '附件';
            return <label key={m.messageId} title={preview}><input type="checkbox" checked={selected.includes(m.messageId)}
              disabled={busy || !!topic} onChange={()=>setSelected(toggle(selected,m.messageId))}/>
              <span><strong>{m.authorPrincipalId==='local-owner:owner'?'我':m.authorLabel}</strong>{preview}{m.attachments?.length>0 && ' · 附件 '+m.attachments.length+' 份'}</span></label>;
          })}
          {!visible.length && <small>没有匹配的消息</small>}
        </div>
        </details>}
        {people.length > 1 ? <details className="discussion-picker">
          <summary>参与员工 · 已选 {targets.length} 人 / 共 {people.length} 人</summary>
          {participants}
        </details> : participants}
        <div className="row wrap">
          {topic && <small>{topic.turns.length} 轮</small>}
          {!topic?.title && <small>临时讨论 <InfoTip label="临时讨论说明" text="关闭时会丢弃临时记录，保存为话题后可继续。" /></small>}
          {!topic && initial?.role==='assistant' && initial.runId && <button className="secondary-button" disabled={busy} onClick={retry}>选取原问题再答</button>}
        </div>
        <div className="discussion-thread" aria-live="polite" ref={tail}>
          {topic?.turns.map((turn,i)=><article key={i}><p className="topic-question">{turn.text}</p><AnswerComparison
            answers={turn.answers} people={people} busy={busy} adopt={draft => {
              if (onDraft(draft)) close();
              else setError('请先处理主会话的草稿。');
            }}/></article>)}
        </div>
        {topic && <div className="row wrap discussion-save">
          {topic.title ? <><small>已保存在本机</small><button className="danger-text" disabled={busy} onClick={()=>confirm?
            perform(async()=>{await api('discard',{topicId:topic.topicId});close();}):setConfirm(true)}>{confirm?'确认删除话题':'删除话题'}</button>
            {confirm && <button className="text-button" onClick={()=>setConfirm(false)}>取消</button>}</> :
          <><input aria-label="话题名称" placeholder="话题名称" maxLength={80} value={title} onChange={e=>setTitle(e.target.value)}/><button className="secondary-button" disabled={busy||!title.trim()}
            onClick={()=>perform(async()=>present(await api('keep',{topicId:topic.topicId,title})))}>保存为话题</button></>}
        </div>}
        </div>
        {error && <p role="alert" className="error">{error}</p>}
        {people.length > 1 && <small className="discussion-recipients" role="status" title={recipients}>
          {recipients ? '发给 ' + recipients : '请选择参与员工'}
        </small>}
        <textarea aria-label="讨论问题" placeholder="输入问题或补充要求…" disabled={busy} value={text} onChange={e=>setText(e.target.value)}/>
        <footer className="row spread discussion-footer">
          <div className="row wrap"><GroupedModelSelect accounts={data.providerAccounts} value={model} label="仅本次讨论使用的模型" onChange={setModel}/>
          {model ? <button className="text-button" onClick={()=>setModel(null)}>恢复默认</button> : <small>{chooseModel ? '请选择本次重试的模型' : '沿用员工模型'}</small>}</div>
          {busy && request.current ? <button className="secondary-button" onClick={()=>invoke('discussion:stop',{requestId:request.current}).catch(e=>setError(errorText(e)))}>停止作答</button> :
          <button className="primary-button" disabled={busy || !targets.length || !text.trim() || (chooseModel && !model)} onClick={ask}>{topic?'继续讨论':targets.length>1?'独立作答':'开始讨论'}</button>}
        </footer>
      </main>
    </div>
  </ChatDrawer>;
}
