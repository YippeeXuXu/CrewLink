import { RELAY_LIMITS } from '../../packages/shared/collaboration-limits.js';
import { validCompactionRatios } from '../../packages/shared/compaction.js';
import { LOCAL_TOOL_LABELS } from '../../packages/shared/tool-status.js';
import { SettingsMetrics } from './components/SettingsMetrics.jsx';
import { StatusPill } from './components/StatusPill.jsx';
import { InfoTip } from './components/InfoTip.jsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke, isDesktop, subscribe } from './api.js';
import { errorText } from './ui.jsx';
import { employeeModelConfig } from './presentation.js';
import { CustomSelect, GroupedModelSelect } from './components/Select.jsx';

const labels = {
  auto_memory:'整理自动记忆', crewlink_get_auto_memory:'查看自动记忆', crewlink_update_auto_memory:'管理自动记忆',
  crewlink_update_meeting_transcription:'修改会议转写设置', crewlink_update_light_mode:'修改轻量模式',
  prompt_optimize:'润色提问', crewlink_update_prompt_optimizer:'修改提示词优化设置',
  compact:'整理上下文', crewlink_update_compaction:'修改会话压缩设置',
  ...LOCAL_TOOL_LABELS,
  escalated:'转人工确认', read_skill:'读取技能', read_chat_attachment:'读取聊天附件',
  crewlink_get_setup_status:'查看团队现状', crewlink_plan_team:'提出组队方案', crewlink_propose_team_setup:'提出组队方案',
  crewlink_create_employee:'创建员工', crewlink_create_project:'创建项目群', crewlink_update_employee:'修改员工', crewlink_batch_update_employees:'批量配置员工', crewlink_update_project:'修改项目群',
  crewlink_add_project_member:'拉入项目成员', crewlink_post_project_message:'派出首单',
  model:'模型请求', approval:'审批', file:'文件', smart_review:'智能把关', tool:'工具', run:'员工回复', ipc:'桌面操作',
  pending:'待确认', approve_once:'允许一次', approve_directory:'会话目录授权', approve_project:'项目持续授权', deny:'已拒绝', revoke_all_grants:'撤销全部持续授权', revoked:'已撤销', expired:'已失效',
  partial:'首单已发出，员工尚未启动', denied:'未获准', allowed:'已允许', accepted:'已接收', committed:'已结束', succeeded:'成功', failed:'失败', outcome_unknown:'结果待核对',
  running:'后台运行', stopped:'已停止', cancelled:'已取消', blocked:'已暂停', error:'错误', warning:'提醒', info:'普通', low:'低', medium:'中', high:'高',
  file_delivery:'写入项目文件', image_edit:'修改图片', image_generate:'生成图片',
  crewlink_delete_employee:'删除员工',crewlink_remove_project_member:'移出项目',crewlink_dissolve_project:'解散项目',
  local_read:'查阅本机资料',local_task:'执行项目任务',web_read:'查阅网页',read_local_document:'查阅本机资料',
  run_shell:'执行项目任务',web_fetch:'查阅网页',web_search:'搜索公开网页',mcp_read:'查阅外部服务',mcp_write:'调用外部工具',  sensitive_read:'读取项目文件', external_tool:'使用外部工具', read_public_github:'查阅公开资料',
  cross_endpoint_elevation:'调整外部权限',
};
const reviewReasons = {
  allowed:'代审通过', denied:'判定拦截', skipped:'已跳过', invalid_format:'返回格式无效', truncated:'仅显示部分输出',
  timeout:'代审超时', low_confidence:'把握不足转人工', same_model:'与执行模型相同', unconfigured:'未配置代审模型', provider_error:'代审接口异常',
};
const bytes = n => !Number.isFinite(n) ? '—' : n >= 1024**3 ? (n/1024**3).toFixed(1)+' GB' : Math.round(n/1024**2)+' MB';
// Lists distinguish an outstanding request (undefined), a failed read (null) and an empty result ([]).
const readStatus = rows => rows === null ? '读取失败' : '读取中…';
export function OperationsPanel({data}) {
  const [config,setConfig]=useState(), [rows,setRows]=useState(), [grants,setGrants]=useState();
  const [status,setStatus]=useState(''), [busy,setBusy]=useState(false), [filters,setFilters]=useState({}), request=useRef(0);
  const [saveError,setSaveError]=useState('');
  const failed = [config === null && '本机信息', rows === null && '运行记录', grants === null && '授权列表'].filter(Boolean);
  const refreshError = failed.length ? failed.join('、')+'刷新失败，请稍后重试。' : '';
  useEffect(()=>{
    if (!status) return;
    const timer=setTimeout(()=>setStatus(''),2200);
    return ()=>clearTimeout(timer);
  },[status]);
  const load=useCallback(async()=>{
    const seq=++request.current;
    async function read(promise, set) {
      const value = await promise.catch(() => null);
      if (seq === request.current) set(value);
    }
    // A slow log query must not block configuration or revocation.
    setRows(undefined);
    void read(invoke('operations:query',filters),setRows);
    await Promise.all([
      read(invoke('operations:device'),setConfig),
      read(invoke('approval:listGrants').then(items => items.filter(g=>['approve_project','approve_directory'].includes(g.scope))),setGrants),
    ]);
  },[filters]);
  useEffect(()=>{load(); return ()=>{++request.current;};},[load]);
  useEffect(() => isDesktop ? subscribe(event => {
    if (event.type === 'tool_end' && event.toolName === 'crewlink_update_light_mode') void load();
  }) : undefined, [load]);
  async function perform(fn,done = '') {
    if (busy) return;
    setBusy(true); setStatus(''); setSaveError('');
    try { await fn(); setStatus(done); return true; }
    catch(error) { setSaveError(errorText(error)); return false; }
    finally { await load(); setBusy(false); }
  }
  const save = (patch, feedback)=>perform(()=>invoke('operations:configure',patch),feedback);
  const employee = id=>data.employees.find(e=>e.id===id)?.name ?? '原员工';
  const project = id=>data.projects.find(p=>p.id===id)?.name ?? '原项目';
  const sameReviewer = config?.reviewer && data.employees.some(e => e.status === 'active' &&
    employeeModelConfig(e, data).modelId === config.reviewer.modelId);
  const filter = (key, label, options) => <CustomSelect aria-label={label} value={filters[key] ?? ''} disabled={busy}
    options={[{ value: '', label: '全部' + label }, ...options.map(({id, name}) => ({ value: id, label: name }))]}
    onChange={value => {
      const next = { ...filters };
      if (value) next[key] = value;
      else delete next[key];
      ++request.current;
      setRows(undefined);
      setFilters(next);
    }} />;
  return <div className="operations general-settings compact-settings">
    {status && <p role="status" className="operation-feedback">{status}</p>}
    {(saveError || refreshError) && <p role="alert" className="error">{[saveError,refreshError].filter(Boolean).join(' · ')}</p>}
    {config ? <>
      <section className="settings-group"><h4 className="row spread">本机运行<button className="text-button" disabled={busy} onClick={load}>刷新</button></h4>
      <div className="settings-card">
      <SettingsMetrics items={[
        ['主进程内存', bytes(config.rss)], ['可用内存', bytes(config.free), '共 ' + bytes(config.memory)],
        ['可用磁盘', bytes(config.disk)], ['持续授权', grants?.length],
      ]} />
        <div className="setting-row"><span><label htmlFor="operation-lightMode">轻量模式</label> <InfoTip label="轻量模式说明" text={`最多同时运行 ${RELAY_LIMITS.lightRuns} 项任务，每项任务最多并行执行 ${RELAY_LIMITS.lightReads} 个读取工具。`} /></span>
          <input id="operation-lightMode" type="checkbox" role="switch" disabled={busy} checked={config.lightMode} onChange={e=>save({lightMode:e.target.checked})}/></div>
      </div></section>
      <section className="settings-group"><h4>智能把关 <InfoTip label="自动审批裁判模型说明" text="代审只接收本轮要求、操作与目标，不带聊天历史，也不能调用工具。高风险、把握不足或未配置时，由你确认。" /></h4>
        <div className="settings-card">
          <div className="setting-row" data-setting-id="review"><span>审批模型 {sameReviewer && <InfoTip label="审批模型与执行模型相同" text="审批模型与员工的执行模型相同。建议配置不同模型，也可继续使用。" />}</span><div className="model-choice">
            <GroupedModelSelect label="自动审批裁判模型" disabled={busy} accounts={data.providerAccounts} value={config.reviewer} onChange={reviewer=>save({reviewer})}/>
            {config.reviewer && <button disabled={busy} className="text-button" onClick={()=>save({reviewer:null})}>停用</button>}
          </div></div>
          <ModelRules config={config} field="reviewerPrompt" label="裁判模型" busy={busy} save={save} />
        </div>
      </section>
    </> : <div className="row spread"><span>本机信息 · {readStatus(config)}</span>
      <button type="button" className="text-button" disabled={busy} onClick={load}>刷新</button></div>}
      <section className="settings-group"><h4>授权与审计</h4><div className="settings-card">
      <ActiveGrants grants={grants} project={project} busy={busy} perform={perform} />
      <details className="settings-disclosure">
        <summary data-setting-id="audit"><strong>运行记录 · {rows ? `最近 ${rows.length} 条` : readStatus(rows)}</strong></summary>
        <div className="settings-group-body">
          <div className="setting-row"><span>诊断工具</span><div className="row wrap">
            <button className="secondary-button" disabled={busy} onClick={()=>perform(async()=>invoke('clipboard:writeText',{text:await invoke('operations:summary')}),'已复制脱敏摘要')}>复制诊断摘要</button>
            <button className="secondary-button" disabled={busy} onClick={()=>perform(()=>invoke('operations:open'),'已打开日志目录')}>打开日志目录</button>
          </div></div>
          <div className="setting-row audit-filter">{filter('employeeId','员工',data.employees)}{filter('projectId','项目',data.projects)}
            {filter('level','类型',['info','warning','error'].map(id=>({id,name:labels[id]})))}
            {filter('risk','风险',['low','medium','high'].map(id=>({id,name:labels[id]+'风险'})))}</div>
          {rows?.length === 0 && <div className="setting-row"><small>暂无符合条件的记录</small></div>}
          {rows?.map(row=><div key={row.id} className="setting-row audit-entry">
            <small>{new Date(row.time).toLocaleString('zh-CN')} · {labels[row.risk]}风险{row.durationMs!=null && ' · '+row.durationMs+' 毫秒'}</small>
            <strong>{[row.employeeId && employee(row.employeeId),row.projectId && project(row.projectId),labels[row.kind]??'操作',labels[row.action]].filter(Boolean).join(' · ')}</strong>
            {row.target && <span>{row.target}</span>}
            {(row.reviewerModel || row.reasonCode) && <small>{[
              row.reviewerModel && '代审模型：' + row.reviewerModel,
              row.reasonCode && '原因：' + (Object.hasOwn(reviewReasons, row.reasonCode) ? reviewReasons[row.reasonCode] : '其他原因'),
            ].filter(Boolean).join(' · ')}</small>}
            <b className={row.level}>{['succeeded', 'failed'].includes(row.status)
              ? <StatusPill tone={row.status === 'succeeded' ? 'success' : 'danger'}>{labels[row.status]}</StatusPill>
              : labels[row.status] ?? '已记录'}</b>
          </div>)}
        </div>
      </details>
      </div></section>
  </div>;
}

export function ActiveGrants({ grants, project, busy, perform }) {
  const [confirm, setConfirm] = useState(false);
  return <details className="settings-disclosure">
    <summary data-setting-id="grants"><strong>持续授权 · {grants ? `${grants.length} 项` : readStatus(grants)}</strong></summary>
    {grants && (!grants.length ? <div className="ui-empty">还没有持续授权</div> : <div className="settings-group-body">
        <div className="setting-row">
          <span>{confirm ? '撤销所有项目和私聊的持续授权？' : '全部项目和私聊'}</span>
          {confirm ? <div className="row">
            <button className="quiet-button" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
            <button className="danger-text" disabled={busy} onClick={() => {
              setConfirm(false);
              return perform(() => invoke('approval:revokeAllGrants', {}), '已撤销全部持续授权');
            }}>确认撤销</button>
          </div> : <button className="danger-text" disabled={busy} onClick={() => setConfirm(true)}>一键撤销全部</button>}
        </div>
        {grants.map(g => <div key={g.id} className="setting-row">
          <span className="break">{g.projectId.startsWith('private:') ? '私聊' : project(g.projectId)} · {g.scope === 'approve_directory' ? g.resource : labels[g.operation] ?? '项目操作'} · {g.scopeLabel ?? (g.requesterPrincipalId?.startsWith('local-owner:') ? '本项目所有员工' : '仅此申请人')}</span>
          <button disabled={busy || confirm} className="danger-text" onClick={() => perform(() => invoke('approval:revokeGrant', { grantId:g.id }), '已撤销授权')}>撤销</button>
        </div>)}
    </div>)}
  </details>;
}

function ModelRules({config, field, label, busy, save, title}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(null);
  const builtin = config.defaultRules[field];
  const effective = config[field] || builtin;
  const value = draft ?? effective;
  const apply = async next => {
    if (await save({ [field]: next }, next ? '规则已保存' : '已恢复默认规则')) setDraft(null);
  };
  return <div className="model-rules">
    <div className="setting-row">
      <span>{title ? title + (config[field] ? ' · 自定义' : ' · 默认') : config[field] ? '自定义规则' : '默认规则'}</span>
      <button className="text-button" aria-label={label + '查看/编辑规则'} aria-expanded={open} onClick={() => setOpen(!open)}>查看/编辑规则</button>
    </div>
    {open && <div className="model-rule-editor">
      <textarea aria-label={label + '规则'} rows={5} maxLength={field === 'optimizerPrompt' ? undefined : 4000} value={value} disabled={busy} onChange={event => setDraft(event.target.value)} />
      {config[field] && <details><summary>内置默认规则</summary><p>{builtin}</p></details>}
      <div className="row wrap">
        <button className="primary-button" disabled={busy || !value.trim() || value.trim() === effective} onClick={() => apply(value.trim())}>保存规则</button>
        <button className="secondary-button" disabled={busy || (!config[field] && draft === null)} onClick={() => apply('')}>恢复默认</button>
      </div>
    </div>}
  </div>;
}

export function PromptOptimizerSettings({config, accounts, save, busy}) {
  const model = config.promptModel;
  const account = model && accounts.find(row => row.enabled && row.id === model.providerAccountId);
  const unavailable = model && ![...account?.manualModels ?? [], ...account?.discoveredModels ?? []].includes(model.modelId);
  return <section className="settings-group compact-settings" data-setting-id="prompt-optimizer">
    <h4>润色提问 <InfoTip label="提示词优化说明" text="仅将草稿、接收人岗位和附件名发给所选模型。自动模式优先用已启用的员工副手，再从默认账户选择快速模型，没有快速模型时沿用默认模型。"/></h4>
    <div className="settings-card">
      <div className="setting-row"><small>选择由哪个模型帮你把草稿改得更清楚。</small></div>
      <div className="setting-row"><span>提示词优化模型</span><div className="model-choice">
        <GroupedModelSelect label="提示词优化模型" inherit inheritLabel="自动选择副手或快速模型"
          accounts={accounts} value={model} disabled={busy}
          onChange={value=>save({promptModel:value.providerAccountId ? value : null})}/>
      </div></div>
      {unavailable && <div className="setting-row"><small role="alert">原优化模型 {model.modelId} 已不可用，请重新选择。</small></div>}
      <ModelRules config={config} field="optimizerPrompt" label="提示词优化" title="改写规则" busy={busy} save={save}/>
    </div>
  </section>;
}

export function CompactionSettings({config, accounts, save, busy}) {
  const [draft,setDraft] = useState({});
  const values = { ...config, ...draft };
  const valid = validCompactionRatios(values);
  const dirty = Object.keys(draft).some(key => draft[key] !== config[key]);
  const modelAccount = config.model && accounts.find(account => account.enabled && account.id === config.model.providerAccountId);
  const unavailable = config.model && ![...modelAccount?.manualModels ?? [], ...modelAccount?.discoveredModels ?? []].includes(config.model.modelId);
  function ratio(key, label) {
    return <label className="compaction-percent">
      <input type="number" min="1" max="99" step="1" required aria-label={label} value={values[key]} disabled={busy}
        onChange={event => setDraft({...draft,[key]:event.target.value === '' ? '' : Number(event.target.value)})} />%
    </label>;
  }
  return <section className="settings-group compact-settings" data-setting-id="compaction">
    <h4>会话压缩 <InfoTip label="会话压缩说明" text="按各员工预留输出后的可用窗口计算。先精简较早的只读结果，仍接近上限时把可见对话和工作过程发给压缩模型生成摘要。目标占用是参考范围，原记录会保留。"/></h4>
    <div className="settings-card">
      <div className="setting-row"><small>对话变长时，自动整理前文，原消息仍会保留。</small></div>
      <label className="setting-row"><span>自动压缩</span>
        <input type="checkbox" role="switch" checked={config.enabled} disabled={busy} onChange={event=>save({compaction:{enabled:event.target.checked}})} />
      </label>
      <div className="setting-row"><span>压缩模型</span><div className="model-choice">
        <GroupedModelSelect label="压缩模型" inherit inheritLabel="跟随员工执行模型" accounts={accounts} value={config.model} disabled={busy}
          onChange={model=>save({compaction:{model:model.providerAccountId ? model : null}})}/>
      </div></div>
      {unavailable && <div className="setting-row"><small role="alert">原压缩模型 {config.model.modelId} 已不可用，请重新选择。</small></div>}
      <div className="setting-row"><span>轻量压缩触发比例</span>{ratio('lightPercent','轻量压缩触发比例')}</div>
      <div className="setting-row"><span>AI 压缩触发比例</span>{ratio('aiPercent','AI 压缩触发比例')}</div>
      <div className="setting-row"><span>压缩后目标占用</span>
        <div className="row wrap">{ratio('targetMinPercent','目标占用下限')}至{ratio('targetMaxPercent','目标占用上限')}</div>
      </div>
      <div className="setting-row">
        {valid ? <span /> : <small role="alert">请填写 1–99 的整数。下限 ≤ 上限 &lt; 轻量触发 &lt; AI 触发。</small>}
        <button type="button" className="secondary-button" disabled={busy || !dirty || !valid}
          onClick={async()=>{ if (await save({compaction:draft})) setDraft({}); }}>保存比例</button>
      </div>
    </div>
  </section>;
}

export function HelperModels({data}) {
  const [config, setConfig] = useState(null);
  const [saving, setSaving] = useState(false);
  const reload = async () => setConfig(await invoke('operations:device'));
  async function save(patch) {
    setSaving(true); setStatus('');
    try { await invoke('operations:configure', patch); await reload(); return true; }
    catch (e) { setStatus(errorText(e)); }
    finally { setSaving(false); }
  }
  const [rows,setRows]=useState(),[busy,setBusy]=useState(false),[status,setStatus]=useState('');
  function loadHelpers() {
    setRows(undefined);
    return invoke('discussion:helpers').then(setRows, () => setRows(null));
  }
  useEffect(() => {
    if (!isDesktop) return;
    reload().catch(e => setStatus(errorText(e)));
    void loadHelpers();
    return subscribe(event => {
      if (event.type === 'tool_end' && ['crewlink_update_compaction','crewlink_update_prompt_optimizer'].includes(event.toolName))
        reload().catch(e => setStatus(errorText(e)));
    });
  }, []);
  if (!config) return status ? <p className="error" role="alert">{status}</p> : null;
  async function update(employeeId,model){
    if(busy) return;
    setBusy(true); setStatus('');
    try{
      const row=await invoke('discussion:configure',{employeeId,model});
      setRows(old=>old.map(r=>r.employeeId===employeeId?row:r));
      await reload();
    } catch(e){setStatus(errorText(e));}
    finally{setBusy(false);}
  }
  const employees = new Map(data.employees.map(employee => [employee.id, employee]));
  const activeRows = rows?.filter(row => employees.get(row.employeeId)?.status === 'active');
  const configured = activeRows?.filter(row => row.model).length;
  return <>
  <CompactionSettings config={config.compaction} accounts={data.providerAccounts} save={save} busy={saving || busy} />
  <PromptOptimizerSettings config={config} accounts={data.providerAccounts} save={save} busy={saving || busy} />
  {status && <p className="error" role="alert">{status}</p>}
  <section className="settings-group compact-settings" data-setting-id="helpers"><h4>副手模型 <InfoTip label="副手模型（辅助起草）说明" text="允许员工将复杂问题或只读资料分析拆给副手模型并行处理，不能修改或写入文件。本轮要求和拆分的问题会发给副手模型，可继续复核，按实际调用计入用量。只读员工也可使用。跨公司会话下暂停使用。" /></h4>
    <div className="settings-card">
      <div className="setting-row"><small>让另一个模型帮员工查资料、打草稿。</small></div>
      <label className="setting-row"><span>启用副手模型</span>
        <input type="checkbox" role="switch" checked={config.helpersEnabled} disabled={saving || busy} onChange={event => save({helpersEnabled:event.target.checked})} />
      </label>
      <ModelRules config={config} field="helperPrompt" label="副手模型" busy={saving || busy} save={save} />
      <details className="settings-disclosure">
        <summary><strong>按员工配置 · {rows ? <>{config.helpersEnabled ? '已启用' : '已配置'} {configured} 位 / {activeRows.length === rows.length ? '共' : '在职'} {activeRows.length} 位</> : readStatus(rows)}</strong></summary>
        {rows === null && <button type="button" className="secondary-button" onClick={loadHelpers}>重新读取员工配置</button>}
        {rows?.length === 0 && <div className="setting-row"><small>暂无可分派的员工</small></div>}
        {rows?.map(({ employeeId, model }) => {
          const employee = employees.get(employeeId);
          const unavailable = employee?.status !== 'active';
          return <div className="setting-row" key={employeeId}>
            <span>{employee?.name ?? '原员工'}</span><div className="model-choice">
              {unavailable ? <small>停用员工不分派</small> :
                <GroupedModelSelect label={employee.name + '的副手模型'} disabled={busy} accounts={data.providerAccounts} value={model} onChange={value=>update(employeeId,value)}/>}
              {model && <button className="text-button" disabled={busy} onClick={()=>update(employeeId,null)}>停用</button>}
            </div>
          </div>;
        })}
      </details>
    </div>
  </section></>;
}
