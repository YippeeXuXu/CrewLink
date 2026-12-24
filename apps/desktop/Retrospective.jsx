import { useEffect, useState } from 'react';
import { invoke, isDesktop } from './api.js';
import { Avatar, Field, Icon, Modal, errorText } from './ui.jsx';
import { CustomSelect } from './components/Select.jsx';

const day = at => new Date(at).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
const time = at => new Date(at).toLocaleString('zh-CN', { month:'short',day:'numeric',hour:'2-digit',minute:'2-digit' });
const failure = error => String(error?.message).includes('retrospective/changed') ? '依据或技能已经变化，请刷新后核对。' : errorText(error);

function SourceLinks({ sources, jump }) {
  return <div className="retro-sources">{sources.map((item,index) => <button className="text-button" key={item.messageId} type="button"
    onClick={() => jump(item)}>{index + 1}. {time(item.at)} · 查看交付</button>)}</div>;
}

function Weekly({ report, close }) {
  const [text,setText] = useState(report.weekly), [status,setStatus] = useState('');
  async function copy() {
    try { await invoke('clipboard:writeText',{text}); setStatus('周报已复制'); }
    catch (error) { setStatus(errorText(error)); }
  }
  return <Modal title="周报底稿" onClose={close}>
    <div className="retro-editor">
      <Field label="周报内容" hint="按当前筛选整理，关闭后修改不保留。">
        <textarea rows={16} value={text} onChange={e => { setText(e.target.value); setStatus(''); }} />
      </Field>
      <div className="row spread wrap"><span role="status" className="muted">{status}</span>
        <button type="button" className="primary-button" disabled={!text.trim()} onClick={copy}>复制周报</button></div>
    </div>
  </Modal>;
}

function ReviewDraft({ draft, done, close }) {
  const [name,setName] = useState(draft.name), [body,setBody] = useState(draft.body);
  const [busy,setBusy] = useState(false), [error,setError] = useState('');
  const cancel = event => { if (busy) event?.preventDefault(); else close(); };
  async function apply(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try {
      await invoke('retrospective:adopt',{ key:draft.key, revision:draft.revision, name:name.trim(), body:body.trim() });
      done('已启用技能');
    } catch (err) { setError(failure(err)); }
    finally { setBusy(false); }
  }
  return <Modal title="审阅技能草稿" onClose={cancel}>
    <form className="retro-editor" onSubmit={apply}>
      <Field label="技能名称" hint="启用后所有员工都可读取这份技能，接到外部伙伴的任务时也可使用。原有权限和模型设置保持不变。" maxLength={100} required disabled={busy} value={name} onChange={e => setName(e.target.value)} />
      <Field label="执行步骤"><textarea rows={9} required maxLength={6000} disabled={busy} value={body} onChange={e => setBody(e.target.value)} /></Field>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row wrap"><button type="button" className="secondary-button" disabled={busy} onClick={cancel}>取消</button>
        <button type="submit" className="primary-button" disabled={busy || !name.trim() || !body.trim()}>确认启用</button></div>
    </form>
  </Modal>;
}

function LoadTable({ report, data, selected, onSelect }) {
  const { employees, totals } = report;
  return <section className="retro-section" aria-label="员工负载">
    <div className="row spread wrap"><h2>员工负载</h2><small className="muted">{day(report.from)} 至 {day(report.to)} · 近 7 天</small></div>
    <div className="retro-table"><table>
      <thead><tr><th>员工 / 职能</th><th>活跃项目（当前成员）</th><th>交付文件</th><th>引用原稿修订</th><th>用量</th></tr></thead>
      <tbody>{employees.map(row => <tr key={row.id} data-selected={selected === row.id}>
        <td data-label="员工 / 职能"><button type="button" className="retro-person" onClick={() => onSelect(selected === row.id ? '' : row.id)} aria-pressed={selected === row.id}
          aria-label={'查看' + row.name + '的工作记录'}><Avatar {...data.employees.find(emp => emp.id === row.id)} name={row.name} size={32}/>
          <span><strong>{row.name}</strong><small>{row.role}</small></span></button></td>
        <td data-label="活跃项目">{row.projects}</td><td data-label="交付文件">{row.delivered}</td>
        <td data-label="引用原稿修订">{row.revised} 份</td>
        <td data-label="用量">{row.tokens == null ? '未返回' : row.tokens.toLocaleString('zh-CN') + ' Token'}
          <small>{row.requests} 次请求{row.unknown > 0 && ' · ' + row.unknown + ' 次未知'}{row.estimated > 0 && ' · 含估算'}</small></td>
      </tr>)}</tbody>
      <tfoot><tr><th scope="row" colSpan={2}>交付回执合计</th><td data-label="交付文件">{totals.delivered} 份</td><td data-label="引用原稿修订">{totals.revised} 份</td><td /></tr></tfoot>
    </table></div>
    {!employees.length && <p className="muted">没有符合筛选条件的在岗员工。</p>}
  </section>;
}

function RecordList({ title, items, jump }) {
  const [all,setAll] = useState(false);
  if (!items.length) return null;
  return <section className="retro-section">
    <h2>{title} · {items.length}</h2>
    <div className="retro-list">{items.slice(0,all ? undefined : 6).map(item => <button type="button" key={JSON.stringify([item.messageId,item.file,item.version])}
      className="retro-record" onClick={() => jump(item)}>
      <span><strong>{item.title}</strong><small>{item.employee} · {item.room} · {time(item.at)}</small></span>
      <span>{item.revised ? '修订' : '交付'} · {item.file} <Icon name="chevron" size={14}/></span>
    </button>)}</div>
    {items.length > 6 && <button type="button" className="text-button" onClick={() => setAll(!all)}>{all ? '收起' : '查看全部'}</button>}
  </section>;
}

export default function Retrospective({ data, openRoom, refresh }) {
  const [project,setProject] = useState(''), [role,setRole] = useState(''), [selected,setSelected] = useState('');
  const [report,setReport] = useState(null), [modal,setModal] = useState(null), [version,setVersion] = useState(0);
  const [error,setError] = useState(''), [status,setStatus] = useState(''), [busy,setBusy] = useState(false);
  useEffect(() => {
    if (!isDesktop) return;
    let live = true;
    setBusy(true); setError('');
    invoke('retrospective:read',{ ...(project && {projectId:project}), ...(role && {jobRole:role}) })
      .then(value => { if (live) setReport(value); })
      .catch(err => { if (live) { setError(failure(err)); setReport(null); } })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [version,project,role]);
  if (!isDesktop) return <div className="page-content" id="team-panel" role="tabpanel" aria-labelledby="team-tab-load"><p className="panel-empty">请在桌面端查看员工负载和周报。</p></div>;
  const reload = () => { setVersion(n => n+1); setStatus(''); };
  const filter = setter => value => { setter(value); setSelected(''); setStatus(''); };
  const jump = item => openRoom(item.projectId ? { projectId:item.projectId } : { employeeId:item.employeeId },{ messageId:item.messageId });
  const done = message => {
    setModal(null); setStatus(message); setVersion(n => n+1);
    Promise.resolve(refresh?.()).catch(err => setError(failure(err)));
  };
  async function undo(item) {
    if (busy) return;
    setBusy(true);
    try { await invoke('retrospective:undo',{ key:item.key, skillId:item.skillId }); done('已撤销，本次新增的技能已移除。'); }
    catch (err) { setError(failure(err)); }
    finally { setBusy(false); }
  }
  const employee = report?.employees.find(row => row.id === selected);
  const include = item => !employee || employee.id === item.employeeId;
  const deliveries = report?.deliveries.filter(include) ?? [];
  return <div className="page-content retrospective" id="team-panel" role="tabpanel" aria-labelledby="team-tab-load">
    <div className="retro-controls">
      <CustomSelect label="按项目筛选" value={project} onChange={filter(setProject)} disabled={busy}
        options={[{value:'',label:'全部项目及私聊'},...(report?.projects ?? []).map(row => ({value:row.id,label:row.name}))]}/>
      <CustomSelect label="按职能筛选" value={role} onChange={filter(setRole)} disabled={busy}
        options={[{value:'',label:'全部职能'},...(report?.roles ?? []).map(value => ({value,label:value}))]}/>
      <button type="button" className="secondary-button" disabled={busy} onClick={reload}>{busy ? '读取中…' : '刷新'}</button>
      <button type="button" className="secondary-button" disabled={busy || !report} onClick={() => setModal({weekly:true})}>周报底稿</button>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {status && <p role="status" className="muted">{status}</p>}
    {report && <>
      <LoadTable report={report} data={data} selected={selected} onSelect={setSelected}/>
      {(report.drafts.length + report.tips.length + report.saved.length > 0) && <section className="retro-section">
        <h2>复盘建议</h2>
        {report.drafts.map(item => <article key={item.key} className="retro-card">
          <div className="row spread wrap"><strong>{item.name}</strong>
            <button type="button" className="secondary-button" onClick={() => setModal({draft:item})}>审阅技能草稿</button></div>
          <p>{item.employee} · {item.room} · 近 30 天 · 同名工作交付回执 {item.sources.length} 项</p>
          <SourceLinks sources={item.sources} jump={jump}/>
        </article>)}
        {report.tips.map(item => <article key={item.title + item.sources[0].messageId} className="retro-card">
          <strong>{item.title}</strong><p>{item.text}</p><SourceLinks sources={item.sources} jump={jump}/>
        </article>)}
        {report.saved.map(item => <article className="retro-card" key={item.skillId}>
          <div className="row spread wrap"><strong>{item.name} · 已采纳</strong>
            {item.canUndo && <button type="button" disabled={busy} className="text-button" onClick={() => undo(item)}>撤销启用并移除</button>}</div>
          <p>{item.employee} · {time(item.at)}{!item.canUndo && ' · 技能已修改，请到技能设置中管理。'}</p>
          <SourceLinks sources={item.sources} jump={jump}/>
        </article>)}
      </section>}
      {!!employee && <div className="row spread wrap"><strong>{employee.name}的工作记录</strong><button type="button" className="text-button" onClick={() => setSelected('')}>查看所有员工</button></div>}
      {!deliveries.length && <p className="muted">没有可核对的近期文件交付。</p>}
      <RecordList items={deliveries} title="近 7 天交付" jump={jump}/>
      {modal?.weekly && <Weekly report={report} close={() => setModal(null)}/>}
      {modal?.draft && <ReviewDraft draft={modal.draft} done={done} close={() => setModal(null)}/>}
    </>}
  </div>;
}
