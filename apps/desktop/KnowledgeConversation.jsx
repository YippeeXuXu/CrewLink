import { useEffect, useState } from 'react';
import { searchPreviewText } from '../../packages/shared/search-preview.js';
import { invoke, isDesktop, subscribe } from './api.js';
import { formatShortTime } from './presentation.js';
import { knowledgeError, KnowledgeSources } from './KnowledgePanel.jsx';
import { CustomSelect } from './components/Select.jsx';
import { phaseLabels, terminalStatuses } from './chat-state.js';

const count = number => Number.isFinite(number) ? number.toLocaleString('zh-CN') : '—';

export default function KnowledgeConversation({ roomId, onJump, initialEmployeeId }) {
  const [state, setState] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState('');
  const [query, setQuery] = useState(''), [matches, setMatches] = useState(null);
  const [reload, setReload] = useState(0);
  const [employeeId, setEmployeeId] = useState(initialEmployeeId ?? null);
  const [stopping, setStopping] = useState(false);
  const compacting = busy === 'knowledge:compress' || state?.compacting;
  const refresh = () => setReload(value => value + 1);
  useEffect(() => {
    if (!isDesktop || busy) return;
    let live = true;
    invoke('knowledge:status', { roomId, ...(employeeId && {employeeId}) }).then(
      status => { if (live) { setState(status); setError(''); } },
      failure => { if (live) { setState(null); setError(knowledgeError(failure)); } },
    );
    return () => { live = false; };
  }, [roomId, employeeId, reload]);
  useEffect(() => {
    if (!isDesktop || busy) return;
    // Reopening the dialog while a manual request is pending loses its original promise.
    if (state?.compacting) {
      const timer = setTimeout(refresh, 1000);
      return () => clearTimeout(timer);
    }
    return subscribe(event => {
      if (event.roomId === roomId && event.employeeId === state?.employeeId &&
        (event.contextTrace || (event.type === 'run_status' && terminalStatuses.has(event.status)))) refresh();
    });
  }, [roomId, state, busy]);
  if (!isDesktop) return <p className="knowledge-empty">请在桌面端查看会话记忆。</p>;

  async function change(channel) {
    setBusy(channel); setError('');
    try { setState(await invoke(channel, { roomId, employeeId:state.employeeId })); }
    catch (failure) { setError(String(failure).includes('run/cancelled') ? '已停止整理，原记录和上次摘要保留。' : knowledgeError(failure)); }
    finally { setBusy(''); }
  }

  async function stop() {
    setStopping(true);
    try { setState(await invoke('knowledge:compress', {roomId,employeeId:state.employeeId,cancel:true})); }
    catch (failure) { setError(knowledgeError(failure)); }
    finally { setStopping(false); }
  }

  async function search(event) {
    event.preventDefault();
    if (!query.trim() || busy) return;
    setBusy('search'); setError(''); setMatches(null);
    try { setMatches(await invoke('knowledge:search', { roomId, query: query.trim() })); }
    catch (failure) { setError(knowledgeError(failure)); }
    finally { setBusy(''); }
  }

  const jump = onJump ? source => onJump(source.messageId) : undefined;
  return <div className="knowledge-conversation knowledge-stack">
    {error && <div className="row wrap"><p className="error" role="alert">{error}</p><button type="button" className="text-button" onClick={() => { if (!state) setEmployeeId(null); refresh(); }}>刷新</button></div>}
    {state === null && !error && <p className="muted" role="status">正在读取…</p>}
    {state && <>
      {state.employees?.length > 1 && <CustomSelect aria-label="查看员工上下文" value={state.employeeId} disabled={Boolean(busy) || stopping}
        options={state.employees.map(({id,name}) => ({value:id,label:name}))}
        onChange={next=>{ if (next !== state.employeeId) { setEmployeeId(next); setState(null); setMatches(null); setQuery(''); } }}/>}
      <div className="knowledge-context-status">
        <strong>{state.restored ? '已恢复原始上下文' : state.summary ? '使用阶段摘要和近期原文' : '使用近期原文'}</strong>
        {state.checkpointTooLarge && <p className="muted">原摘要超出当前模型窗口，已改用可容纳的原文。</p>}
        {state.contextWindow ? <>
          <p>{state.modelId && state.modelId + ' · '}模型窗口 {count(state.contextWindow)} Token</p>
          <p className="muted">{state.occupancySource === 'request' ? '最近请求估算' : '会话内容估算'} {count(state.estimatedTokens)} / 可用 {count(state.usable)} Token
            {state.usable > 0 && Number.isFinite(state.estimatedTokens) && '（' + Math.round(state.estimatedTokens / state.usable * 100) + '%）'}</p>
        </> : <p className="muted">{state.employeeId ? '请先在「模型与引擎」中选择可用模型。' : '本会话暂无可整理上下文的员工。'}</p>}
        <p className="muted">{state.restored ? '会话原文' : '近期原文'} {count(state.recentMessages)} 条 · 约 {count(state.recentCharacters)} 字</p>
        {state.active && state.createdAt && <p className="muted">最近压缩于 {new Date(state.createdAt).toLocaleString('zh-CN')}</p>}
        {state.active && Number.isFinite(state.beforeTokens) && <p>压缩前 {count(state.beforeTokens)} → 压缩后 {count(state.afterTokens)} · 释放 {count(state.releasedTokens)} Token</p>}
        <div className="row wrap">
          {compacting ? <>
            <span role="status">{phaseLabels.compacting}</span>
            <button type="button" className="secondary-button" disabled={stopping} onClick={stop}>停止整理</button>
          </> : <>
            <button type="button" className="primary-button" disabled={Boolean(busy) || !state.canCompress || !state.employeeId} onClick={() => change('knowledge:compress')}>
              {state.active ? '更新阶段摘要' : '立即压缩'}
            </button>
            {state.active && state.employeeId && <button type="button" className="text-button" disabled={Boolean(busy)} onClick={() => change('knowledge:restore')}>恢复原始上下文</button>}
          </>}
        </div>
      </div>
      {state.summary && <section aria-label="AI 阶段摘要">
        <h3>AI 阶段摘要</h3><p className="knowledge-summary">{state.summary}</p>
      </section>}
      {state.active && <details key={state.employeeId}>
        <summary>回看原始记录</summary>
        {state.fileSources?.length > 0 && <p>资料来源 · {state.fileSources.join('、')}</p>}
        {state.sources.length ? <KnowledgeSources formatTime={formatShortTime} sources={state.sources.map(source => ({ ...source,
          authorLabel: source.authorLabel === 'owner' ? '我' : source.authorLabel,
          text: searchPreviewText(source.text).replace(/^[-*+]\s+/u, '') }))} onJump={jump} /> : <p className="muted">暂无可回看的消息</p>}
      </details>}
    </>}
    <form className="knowledge-search row" onSubmit={search}>
      <input type="search" aria-label="检索会话原文" placeholder="检索会话原文" maxLength={1000} value={query} disabled={busy === 'search'} onChange={event => { setQuery(event.target.value); setMatches(null); }} />
      <button type="submit" className="secondary-button" disabled={!query.trim() || Boolean(busy)}>检索</button>
    </form>
    {matches && (matches.length ? <KnowledgeSources formatTime={formatShortTime} sources={matches} onJump={jump} /> : <p className="knowledge-empty">没有找到相关消息</p>)}
  </div>;
}
