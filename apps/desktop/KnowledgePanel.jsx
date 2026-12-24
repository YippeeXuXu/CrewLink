import { SettingsMetrics } from './components/SettingsMetrics.jsx';
import { StatusPill } from './components/StatusPill.jsx';
import { fileSize } from './presentation.js';
import { InfoTip } from './components/InfoTip.jsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke, isDesktop, subscribe } from './api.js';
import { CustomSelect } from './components/Select.jsx';
import { Field, Form, errorText as knowledgeError } from './ui.jsx';

const SCOPES = [
  ['personal', '个人偏好'],
  ['company', '公司常识'],
  ['project', '项目背景'],
];
const VISIBILITY = [
  { value: 'internal', label: '仅内部员工可见' },
  { value: 'external', label: '跨公司群可对外引用' },
];

export { knowledgeError };

export function KnowledgeSources({ sources, onJump, formatTime }) {
  return <ol className="knowledge-sources">
    {sources.map(source => <li key={source.messageId}>
      <div className="row spread wrap">
        <small className="muted">{source.authorLabel}{Number.isFinite(source.createdAt) && <>
          {source.authorLabel && ' · '}<time title={new Date(source.createdAt).toLocaleString('zh-CN')}>
            {formatTime ? formatTime(source.createdAt) : new Date(source.createdAt).toLocaleString('zh-CN')}
          </time>
        </>}</small>
        {onJump && <button type="button" className="text-button" onClick={() => onJump(source)}>查看原消息</button>}
      </div>
      <p>{source.text}</p>
    </li>)}
  </ol>;
}

function KnowledgeEditor({ entry, projects, onCancel, onSaved }) {
  const builtin = entry.builtinKey === 'communication';
  const fixedScope = builtin || entry.source === 'auto';
  const [scope, setScope] = useState(entry.scope);
  const [projectId, setProjectId] = useState(entry.projectId || projects[0]?.id);
  const [visibility, setVisibility] = useState(entry.visibility ?? 'internal');
  const destinations = projects.filter(p => p.id !== entry.projectId);
  const [copy, setCopy] = useState(false);
  const [copyProjectId, setCopyProjectId] = useState(destinations[0]?.id);
  const targetScope = copy ? 'project' : scope;
  const targetId = copy ? copyProjectId : projectId;
  const choices = copy ? destinations : projects;
  return <Form label={copy ? '保存副本' : entry.id ? '保存修改' : '加入记忆'} className="knowledge-editor" onCancel={onCancel}
    disabled={!fixedScope && targetScope === 'project' && !choices.some(p => p.id === targetId)}
    submit={async values => {
      const saved = await invoke('knowledge:save', {
        ...(entry.id && { entryId: entry.id, expectedRevision: entry.revision }),
        ...(!fixedScope && { scope: targetScope, ...(targetScope === 'project' && { projectId: targetId }),
          ...(copy && { copy: true }), visibility: targetScope === 'company' ? visibility : 'internal' }),
        title: values.get('title').trim(), text: values.get('text').trim(),
      });
      onSaved(saved);
    }}>
    {!fixedScope && entry.id && destinations.length > 0 && <div className="segments" role="group" aria-label="保存方式">
      <button type="button" aria-pressed={!copy} onClick={() => setCopy(false)}>编辑原条目</button>
      <button type="button" aria-pressed={copy} onClick={() => setCopy(true)}>复制到项目</button>
    </div>}
    {!fixedScope && <div className="form-grid">
      {!copy && <Field label="分类"><CustomSelect value={scope} onChange={setScope}
        options={SCOPES.map(([value, label]) => ({ value, label, disabled: value === 'project' && !projects.length }))} /></Field>}
      {targetScope === 'project' && <Field label={copy ? '目标项目' : '所属项目'}><CustomSelect value={targetId} onChange={copy ? setCopyProjectId : setProjectId}
        options={choices.map(p => ({ value: p.id, label: p.name + (p.status === 'archived' ? '（已解散）' : '') }))} /></Field>}
    </div>}
    <Field label="标题" name="title" defaultValue={entry.title ?? ''} maxLength={120} required />
    <Field label="正文"><textarea name="text" defaultValue={entry.text ?? ''} rows={builtin ? 9 : 4} required /></Field>
    {!fixedScope && targetScope === 'company' && <Field label="可见范围"><CustomSelect options={VISIBILITY} value={visibility} onChange={setVisibility} /></Field>}
  </Form>;
}

function Corrections({ onOpenSource, onChange }) {
  const [records, setRecords] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let live = true;
    invoke('knowledge:suggestions').then(
      result => { if (live) { setRecords(result); setError(''); } },
      failure => { if (live) setError(knowledgeError(failure)); },
    );
    return () => { live = false; };
  }, [reload]);

  async function decide(suggestionId, action) {
    setBusy(true); setError('');
    try {
      await invoke('knowledge:decide', { suggestionId, action });
      onChange();
      setRecords(await invoke('knowledge:suggestions'));
    } catch (failure) { setError(knowledgeError(failure)); }
    finally { setBusy(false); }
  }

  return <div className="knowledge-stack">
    <div className="row spread wrap"><span>近 30 天 <InfoTip label="建议来源" text="根据本方对话整理，采纳后加入个人偏好。" /></span><button type="button" className="text-button" disabled={busy} onClick={() => setReload(version => version + 1)}>刷新</button></div>
    {error && <p className="error" role="alert">{error}</p>}
    {!records && !error && <p className="muted" role="status">正在读取…</p>}
    {records && !records.pending.length && !records.active.length && <p className="knowledge-empty">暂无纠偏建议</p>}
    {records?.pending.map(record => <article className="knowledge-entry" key={record.id}>
      <strong>{record.title}</strong><p>{record.text}</p>
      <details><summary>查看依据</summary><KnowledgeSources sources={record.sources} onJump={onOpenSource} /></details>
      <div className="row wrap">
        <button type="button" className="primary-button" disabled={busy} onClick={() => decide(record.id, 'adopt')}>采纳</button>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => decide(record.id, 'dismiss')}>忽略</button>
      </div>
    </article>)}
    {records?.active.map(record => <article className="knowledge-entry" key={record.id}>
      <div className="row spread"><strong>{record.title}</strong><small className="muted">已采纳</small></div>
      <p>{record.text}</p>
      {record.sources.length > 0 && <details><summary>查看依据</summary><KnowledgeSources sources={record.sources} onJump={onOpenSource} /></details>}
      <button type="button" className="secondary-button" title="移除由这条建议创建的个人偏好" disabled={busy} onClick={() => decide(record.id, 'rollback')}>撤销采纳</button>
    </article>)}
  </div>;
}

export default function KnowledgePanel({ data, onOpenSource }) {
  const [library, setLibrary] = useState(null), [revision, setRevision] = useState(0);
  const [scope, setScope] = useState('all'), [projectId, setProjectId] = useState(''), [query, setQuery] = useState('');
  const [editing, setEditing] = useState(null), [forgetting, setForgetting] = useState(null);
  const [organizing, setOrganizing] = useState(false), [notice, setNotice] = useState('');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const panel = useRef(null), scrollBeforeEdit = useRef(null);
  function edit(entry) {
    scrollBeforeEdit.current = panel.current?.closest('.settings-body')?.scrollTop;
    setEditing(entry);
  }
  useLayoutEffect(() => {
    if (editing) {
      panel.current?.querySelector('.knowledge-editor')?.scrollIntoView({ block: 'nearest' });
    } else if (scrollBeforeEdit.current != null) {
      const pane = panel.current?.closest('.settings-body');
      if (pane) pane.scrollTop = scrollBeforeEdit.current;
      scrollBeforeEdit.current = null;
    }
  }, [editing]);
  const reload = () => setRevision(n => n + 1);
  useEffect(() => {
    if (!isDesktop) return;
    let live = true;
    invoke('knowledge:library').then(value => {
      if (!live) return;
      // The store sorts by last edit. Keep existing rows in place during this visit.
      setLibrary(previous => {
        if (!previous) return value;
        const order = new Map(previous.entries.map((row, i) => [row.id, i]));
        const entries = [...value.entries].sort((a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1));
        return { ...value, entries };
      });
      setError('');
    }, e => { if (live) setError(knowledgeError(e)); });
    return () => { live = false; };
  }, [revision]);
  useEffect(() => subscribe(event => {
    if (event.contextTrace || event.type === 'knowledge_changed' ||
      (event.type === 'tool_end' && event.toolName === 'crewlink_update_auto_memory')) reload();
  }), []);
  useEffect(() => {
    if (!library?.indexing) return;
    const timer = setTimeout(reload, 1000);
    return () => clearTimeout(timer);
  }, [library]);
  async function change(channel, input) {
    setBusy(true); setNotice('');
    try {
      const result = await invoke(channel, input);
      if (channel === 'knowledge:configureAutoMemory') setLibrary(previous => ({ ...previous, autoMemory: result }));
      if (channel === 'knowledge:promote') setNotice('已转为永久规则');
      reload();
    }
    catch (e) { setError(knowledgeError(e)); }
    finally { setBusy(false); setForgetting(null); }
  }
  async function organize() {
    setOrganizing(true); setNotice('');
    try {
      const { processed, changed, skipped } = await invoke('knowledge:organize');
      const reason = { disabled: '自动记忆已关闭', no_model: '暂无可用模型', failed: '整理未完成，请稍后重试', busy: '当前忙碌，请稍后重试' }[skipped];
      const summary = processed || changed ? `已整理 ${processed} 个会话，更新 ${changed} 条记忆` : '';
      setNotice([summary, reason].filter(Boolean).join(' · ') || '暂无待整理的会话');
      reload();
    } catch (e) { setError(knowledgeError(e)); }
    finally { setOrganizing(false); }
  }
  if (!isDesktop) return <p className="knowledge-empty">请在桌面端管理记忆知识库。</p>;
  const projects = (data.projects ?? []).filter(p => !p.joinedLinkId);
  const names = new Map(projects.map(p => [p.id, p.name]));
  const entries = library?.entries ?? [];
  const counts = { all: entries.length, personal: 0, company: 0, project: 0, auto: 0 };
  for (const row of entries) {
    counts[row.scope]++;
    if (row.source === 'auto') counts.auto++;
  }
  const term = query.trim().toLowerCase();
  const rows = entries.filter(row => row.id === editing?.id || ((scope === 'all' || row.scope === scope || (scope === 'auto' && row.source === 'auto'))
    && (scope !== 'project' || !projectId || row.projectId === projectId)
    && (!term || [row.title, row.text, row.sourceRoomName, names.get(row.projectId)].some(value => value?.toLowerCase().includes(term)))));
  // An automatic refresh may move or remove the row. Leave the draft and Cancel accessible.
  if (editing?.id && !rows.some(row => row.id === editing.id)) rows.push(editing);
  const locked = Boolean(editing || rows.some(row => row.id === forgetting?.id));
  const available = library?.bundled && !library.failed;
  const editor = editing && <KnowledgeEditor key={editing.id || 'new'} entry={editing} projects={projects} onCancel={() => setEditing(null)}
    onSaved={saved => {
      setLibrary(previous => {
        const entries = [...previous.entries];
        const index = entries.findIndex(row => row.id === editing.id);
        if (index < 0) entries.unshift(saved);
        else if (saved.id === editing.id) entries[index] = saved;
        else entries.splice(index + 1, 0, saved);
        return { ...previous, entries };
      });
      setEditing(null);
      reload();
    }} />;
  return <div ref={panel} className="knowledge-panel knowledge-stack">
    {error && <div className="row"><span className="error" role="alert">{error}</span>
      <button className="text-button" onClick={() => { setForgetting(null); reload(); }}>刷新</button></div>}
    {!library && !error && <small role="status">正在读取…</small>}
    {library && <>
      <div className="compact-settings" data-setting-id="auto-memory">
        <div className="setting-row">
          <span><label htmlFor="auto-memory">自动记忆</label> <InfoTip label="自动记忆说明"
            text="本方私聊和内部项目群静置 15 分钟后，将脱敏的新消息发给副手或快速模型整理。立即整理会检查近 7 天未整理的会话。关闭后停止整理，已存记忆保留。" /></span>
          <div className="row wrap">
            <button type="button" className="secondary-button" disabled={!library.autoMemory?.enabled || organizing || busy || locked}
              onClick={organize}>{organizing ? '正在整理…' : '立即整理近期会话'}</button>
            <input id="auto-memory" type="checkbox" role="switch" aria-label="自动记忆" checked={Boolean(library.autoMemory?.enabled)}
              disabled={busy || !library.autoMemory} onChange={e => change('knowledge:configureAutoMemory', { enabled: e.target.checked })} />
          </div>
        </div>
        {notice && <small className="muted" role="status">{notice}</small>}
      </div>
      <div data-setting-id="embedding">
        <SettingsMetrics items={[
          ['记忆总数', counts.all],
          ['内置离线向量', <StatusPill tone={available ? 'success' : 'muted'}>{library.failed ? '推理失败' : library.loaded ? '已加载推理' : available ? '资源就绪' : '未安装'}</StatusPill>, fileSize(library.modelBytes)],
          ['向量索引', available ? <>{library.indexed} / {library.indexable} <InfoTip label="向量索引说明" text="按需建立索引，不含常驻规则。" /></> : '—',
            library.indexing ? '正在建立索引' : available ? null : library.customService ? '本机检索服务' : '已降级为关键词检索'],
        ]} />
      </div>
      {library.customService && <div className="row spread">
        <StatusPill>旧版本机检索服务已启用</StatusPill>
        {library.semanticCoverage && <small>上次语义检索 · 已核对 {library.semanticCoverage.checked} / {library.semanticCoverage.total} 条候选记忆
          {library.semanticCoverage.busy?'，服务繁忙，本次使用关键词':library.semanticStatus==='fallback'?'，请求未完成，本次使用关键词':''}</small>}
        <button className="text-button" disabled={busy} onClick={() => change('knowledge:configureSemantic', { enabled: false })}>恢复内置检索</button>
      </div>}
      <div className="skill-filters" role="group" aria-label="记忆分类">
        {[['all', '全部'], ['auto', '自动记忆'], ...SCOPES, ['suggestions', '纠偏建议']].map(([key, label]) =>
          <button key={key} disabled={locked} aria-pressed={scope === key} onClick={() => setScope(key)}>
            {label}{key in counts && <small>{counts[key]}</small>}
          </button>)}
      </div>
      {scope === 'suggestions' ? <Corrections onOpenSource={onOpenSource} onChange={reload} /> : <>
        <div className="row wrap knowledge-search">
          <input type="search" aria-label="搜索记忆" placeholder="搜索标题、正文、会话或项目" value={query} disabled={locked} onChange={e => setQuery(e.target.value)} />
          {scope === 'project' && projects.length > 0 && <CustomSelect label="筛选项目" value={projectId} onChange={setProjectId} disabled={locked}
            options={[{ value: '', label: '全部项目' }, ...projects.map(p => ({ value: p.id, label: p.name + (p.status === 'archived' ? '（已解散）' : '') }))]} />}
          {scope !== 'auto' && <button className="primary-button" disabled={locked || (scope === 'project' && !projects.length)}
            onClick={() => edit({ scope: scope === 'all' ? 'personal' : scope, projectId })}>新增记忆</button>}
        </div>
        {editing && !editing.id && editor}
        {!rows.length && !editing && <p className="knowledge-empty">{term ? '没有匹配的记忆' : scope === 'project' && !projects.length ? '请先创建项目' : '暂无记忆'}</p>}
        <div className="memory-list">
          {rows.map(row => editing?.id === row.id ? editor : <article key={row.id} className="memory-row">
            <div className="row spread wrap">
              <strong>{row.title}</strong>
              <div className="row wrap memory-tags">
                {row.builtinKey && <StatusPill tag tone={row.enabled ? 'accent' : 'muted'}>内置 · {row.enabled ? '已启用' : '已停用'}</StatusPill>}
                {row.source === 'auto' && <StatusPill tag tone="accent">自动记事</StatusPill>}
                {row.source === 'manual' && row.permanent && <StatusPill tag>永久规则</StatusPill>}
                <StatusPill tag>{names.get(row.projectId) ?? SCOPES.find(([key]) => key === row.scope)[1]}</StatusPill>
                {row.scope === 'company' && <StatusPill tag tone={row.visibility === 'external' ? 'accent' : 'muted'}>{row.visibility === 'external' ? '可对外引用' : '仅内部'}</StatusPill>}
              </div>
            </div>
            <p>{row.text}</p>
            {forgetting?.id === row.id ? <div className="row wrap" role="group" aria-label="确认删除记忆">
              <span>删除后员工将停止使用这条记忆。</span>
              <button className="quiet-button" disabled={busy} onClick={() => setForgetting(null)}>取消</button>
              <button className="danger-text" disabled={busy} onClick={() => change('knowledge:forget', { entryId: row.id, expectedRevision: forgetting.revision })}>确认删除</button>
            </div> : <div className="row wrap knowledge-actions">
              {row.source === 'auto' && <small className="muted">来自 {row.sourceRoomName}
                {Number.isFinite(row.updatedAt) && <> · <time dateTime={new Date(row.updatedAt).toISOString()}>{new Date(row.updatedAt).toLocaleString('zh-CN')}</time></>}</small>}
              <button className="text-button" disabled={locked || busy} onClick={() => edit(row)}>编辑</button>
              {row.source === 'auto' && <button className="text-button" disabled={locked || busy}
                onClick={() => change('knowledge:promote', { entryId: row.id, expectedRevision: row.revision })}>转为永久规则</button>}
              {row.builtinKey ? <>
                <button className="text-button" disabled={locked || busy} onClick={() => change('knowledge:communication',
                  {expectedRevision: row.revision, enabled: !row.enabled})}>{row.enabled ? '停用' : '启用'}</button>
                <button className="text-button" disabled={locked || busy} onClick={() => change('knowledge:communication',
                  {expectedRevision: row.revision, reset: true})}>恢复默认</button>
              </> : <button className="danger-text" disabled={locked || busy} onClick={() => setForgetting({ id: row.id, revision: row.revision })}>删除</button>}
            </div>}
          </article>)}
        </div>
      </>}
    </>}
  </div>;
}
