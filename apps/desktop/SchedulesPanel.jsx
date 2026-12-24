import { SettingsMetrics } from './components/SettingsMetrics.jsx';
import { useEffect, useState } from 'react';
import { Cron } from 'croner';
import { shortDateTime as stamp } from './presentation.js';
import { describeCron, frequencies, presetCron, weekdays, scheduleInFlight } from '../../packages/shared/schedule.js';
import { invoke, subscribe, isDesktop } from './api.js';
import { roomOf } from './chat-state.js';
import { Field, Form, Modal, errorText } from './ui.jsx';
import { ActionMenu, CustomSelect } from './components/Select.jsx';
import { StatusPill } from './components/StatusPill.jsx';

const states = {
  idle:['muted','尚未运行'], dispatched:['accent','已派发'], running:['accent','执行中'],
  waiting_approval:['warning','等待确认'], partial_failed:['warning','部分失败'],
  queued:['accent','已排队补跑'], skipped:['muted','已跳过'], succeeded:['success','已交付'],
  failed:['danger','失败'], cancelled:['muted','已取消'], outcome_unknown:['warning','结果待核实'], interrupted:['warning','运行中断']
};
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

const option = ({id,name}) => ({value:id,label:name});

export function ScheduleEditor({ data, task, close, save }) {
  const initial = describeCron(task.cronExpr ?? '0 9 * * *');
  const [preset,setPreset] = useState(initial.preset);
  const [time,setTime] = useState(initial.time ?? '09:00');
  const [weekday,setWeekday] = useState(initial.weekday ?? '1');
  const [cronExpr,setCronExpr] = useState(task.cronExpr ?? '0 9 * * *');
  const [manual,setManual] = useState(initial.preset === 'custom');
  function switchPreset(next) {
    if (!manual && next === 'custom') {
      const derived = presetCron(preset,time,weekday);
      if (derived) setCronExpr(derived);
    }
    setPreset(next);
  }
  const [room,setRoom] = useState(task.targetType === 'project' ? task.roomId : '');
  const projects = data.projects.filter(p => p.status === 'active' && !p.joinedLinkId);
  const project = projects.find(p => p.id === room);
  const employees = data.employees.filter(e => e.status === 'active' && (!room ||
    project?.members.some(m => m.principalId === 'local:' + e.id))).map(option);
  if (project?.members.some(m => m.role === 'coordinator' && m.principalId.startsWith('local:'))) {
    employees.unshift({value:'',label:'跟随项目协调员'});
  }
  async function submit(form) {
    const employeeId = form.get('employeeId') || null;
    const expression = preset === 'custom' ? cronExpr.trim() : presetCron(preset,time,weekday);
    try {
      const timezone = form.get('timezone');
      new Intl.DateTimeFormat('en', { timeZone: timezone });
      if (!/^[0-9*,/ -]+$/.test(expression) || expression.split(/\s+/).length !== 5 ||
          !new Cron(expression,{timezone,mode:'5-part',paused:true}).nextRun()) throw new Error();
    } catch { throw new Error('schedule/invalid'); }
    await save({ title:form.get('title'), prompt:form.get('prompt'), targetType:room ? 'project' : 'dm',
      roomId:room || roomOf({employeeId}), employeeId, cronExpr:expression, timezone:form.get('timezone'), missedPolicy:form.get('missedPolicy') });
  }
  return <Modal title={task.id ? '编辑定时任务' : '新建定时任务'} onClose={close}>
    <Form className="schedule-editor" submit={submit} onCancel={close} disabled={!employees.length}>
      <Field label="任务名称" name="title" required maxLength={120} defaultValue={task.title} placeholder="例如，工作日报" />
      <div className="schedule-grid">
        <Field label="发送到"><CustomSelect value={room} onChange={setRoom} options={[{value:'',label:'员工私聊'},...projects.map(option)]}/></Field>
        <Field label="执行员工"><CustomSelect key={room} name="employeeId" defaultValue={task.targetType && room === (task.targetType === 'project' ? task.roomId : '') ? task.employeeId ?? '' : undefined} options={employees}/></Field>
      </div>
      {!employees.length && <small className="error">请先为该项目添加员工。</small>}
      <Field label="任务内容"><textarea required name="prompt" rows={4} defaultValue={task.prompt} placeholder="告诉员工要做什么，以及如何汇报结果"/></Field>
      <div className="schedule-grid">
        <Field label="重复频率"><CustomSelect value={preset} onChange={switchPreset} options={Object.entries(frequencies).map(([value,label])=>({value,label}))}/></Field>
        {preset === 'custom' ? <Field label="五段式 Cron" name="cronExpr" required maxLength={120} key="cron" value={cronExpr} onChange={e=>{setManual(true);setCronExpr(e.target.value);}} placeholder="0 9 * * 1-5"/>
          : <Field label="运行时间" type="time" name="time" required key="time" value={time} onChange={e=>setTime(e.target.value)}/>}
        {preset === 'weekly' && <Field label="星期"><CustomSelect name="weekday" key="weekday" value={weekday} onChange={setWeekday} options={weekdays.map((d,i)=>({value:String(i),label:'周'+d}))}/></Field>}
        <Field label="时区" name="timezone" required maxLength={80} defaultValue={task.timezone ?? localZone}/>
        <Field label="错过运行时"><CustomSelect name="missedPolicy" defaultValue={task.missedPolicy} options={[{value:'skip',label:'跳过'},{value:'run_once',label:'补跑一次'}]}/></Field>
      </div>
    </Form>
  </Modal>;
}

function memberStatus({status, role}) {
  if (status === 'queued') return '排队中';
  if (status === 'succeeded' && role === 'lead') return '已派发';
  if (status === 'succeeded' && role === 'summary') return '已完成';
  return states[status][1];
}

export function RunRecord({run, onOpenSource}) {
  const {roomId, members = [], status} = run;
  const open = messageId => onOpenSource({roomId, messageId});
  const caption = <>{stamp(run.timestamp)} · {run.retryOf && '补跑 · '}{states[status][1]}
    {!scheduleInFlight(status) && !['skipped','queued'].includes(status) && ' · '+(run.durationMs/1000).toFixed(1)+' 秒'} {run.error}</>;
  if (!roomId) return <small>{caption}</small>;
  const source = members.find(member => member.role === 'lead') ?? members[0];
  return <section className="schedule-result">
    <div className="row spread"><small>{caption}</small>
      <button className="text-button" onClick={()=>open(source?.triggerMessageId ?? run.chainRootId)}>查看会话</button>
    </div>
    {members.map((member,i) => <div className="schedule-member" key={member.runId ?? i}>
      <span>{member.employeeName}{member.role==='summary' && ' · 汇总'}</span>
      <small className={member.status==='failed' ? 'error' : 'muted'}>{memberStatus(member)}</small>
      {member.summary && <small className="muted schedule-excerpt" title={member.summary}>{member.summary}</small>}
      {member.files?.map(file=><button className="text-button" key={file} onClick={()=>open(member.messageId)}>{file}</button>)}
    </div>)}
  </section>;
}

function History({task, onOpenSource}) {
  const [rows,setRows] = useState([]);
  useEffect(() => {
    let active = true;
    invoke('schedules:history',{id:task.id}).then(r => { if (active) setRows(r); }).catch(()=>{ if (active) setRows(null); });
    return () => { active = false; };
  },[task]);
  return <div className="stack">{!rows ? '读取失败' : !rows.length ? '暂无运行记录' : rows.map((run,i) => {
    const record = <RunRecord key={run.chainRootId ?? i} run={run} onOpenSource={onOpenSource}/>;
    return i && run.members?.length ? <details key={run.chainRootId ?? i}>
      <summary>{stamp(run.timestamp)} · {states[run.status][1]}</summary>{record}
    </details> : record;
  })}</div>;
}

export default function SchedulesPanel({data, scope, manageAll, onOpenSource}) {
  const [allTasks,setTasks] = useState([]), [editing,edit] = useState(), [deleting,remove] = useState();
  const [error,setError] = useState(''), [historyId,showHistory] = useState();
  const tasks = scope ? allTasks.filter(task => task.roomId === scope.roomId) : allTasks;
  const refresh = async () => setTasks(await invoke('schedules:list'));
  useEffect(() => {
    if (!isDesktop) return;
    const reload = () => refresh().catch(e => setError(errorText(e)));
    let queued = false;
    const off = subscribe(event => {
      if (event.type !== 'schedules_changed' || queued) return;
      queued = true;
      queueMicrotask(() => { if (queued) reload(); queued = false; });
    });
    reload();
    return () => { queued = false; off(); };
  },[]);
  if (!isDesktop) return <p className="muted">请在桌面端管理本机定时任务。</p>;
  async function change(action, payload) {
    setError('');
    await invoke('schedules:' + action,payload);
    await refresh();
  }
  const act = (action,payload) => change(action,payload).catch(e=>setError(errorText(e)));
  const active = tasks.filter(task => task.enabled);
  const history = tasks.find(task => task.id === historyId);
  const nextRun = Math.min(...active.map(task => task.nextRunAt).filter(Number.isFinite));
  return <div className="stack schedule-panel">
    {!scope && tasks.length>0 && <SettingsMetrics items={[
      ['任务总数', tasks.length], ['已启用', active.length], ['下次运行', Number.isFinite(nextRun) ? stamp(nextRun) : '—'],
    ]} />}
    <div className="row spread">{scope ? <button className="text-button" onClick={manageAll}>管理全部</button> : <span/>}
      <button className="primary-button" onClick={()=>edit(scope ?? {})}>+ 新建定时任务</button></div>
    {error && <p role="alert" className="error">{error}</p>}
    {!tasks.length && !error && <div className="soft-card muted">暂无定时任务</div>}
    {tasks.length > 0 && <div className="settings-card-grid">{tasks.map(task => {
      const {id,enabled,title,lastStatus,retryChainRootId} = task;
      const busy = scheduleInFlight(lastStatus);
      const room = task.targetType === 'project' ? data.projects.find(p=>p.id===task.roomId)?.name ?? '项目不可用' : '私聊';
      const name = task.employeeId ? data.employees.find(e=>e.id===task.employeeId)?.name ?? '员工不可用' : '项目协调员';
      return <article key={id} className="schedule-card">
        <div className="row spread"><h4 title={title}>{title}</h4>
          <input type="checkbox" role="switch" aria-label={'启用'+title} checked={enabled} onChange={()=>act('update',{id,patch:{enabled:!enabled}})}/></div>
        <p>{describeCron(task.cronExpr).summary} {task.timezone !== localZone && task.timezone} · {room} · {name}</p>
        <div className="row"><StatusPill tone={states[lastStatus][0]}>{states[lastStatus][1]}</StatusPill>
          <small className="muted">{enabled ? '下次 '+stamp(task.nextRunAt) : '已暂停'}</small>
        </div>
        {task.lastError && <small className="error">{task.lastError}</small>}
        <div className="schedule-actions">
          <button type="button" className="primary-button" disabled={busy} onClick={()=>act('runNow',{id})}>立即运行</button>
          <button type="button" className="secondary-button" aria-haspopup="dialog" onClick={()=>showHistory(id)}>记录</button>
          <ActionMenu label={title + '的更多操作'}>
            {retryChainRootId && !busy && <button type="button" role="menuitem" onClick={()=>act('retryFailed',{id,chainRootId:retryChainRootId})}>仅重跑失败成员</button>}
            <button type="button" role="menuitem" onClick={()=>edit(task)}>编辑</button>
            <button type="button" role="menuitem" className="danger-text" disabled={busy} onClick={()=>remove(task)}>删除</button>
          </ActionMenu>
        </div>
      </article>;
    })}</div>}
    {history && <Modal title={'运行记录 · ' + history.title} onClose={()=>showHistory()}>
      <History task={history} onOpenSource={onOpenSource}/>
    </Modal>}
    {editing && <ScheduleEditor key={editing.id ?? "new"} data={data} task={editing} close={()=>edit()} save={async patch=>{
      await change(editing.id ? 'update' : 'create',editing.id ? {id:editing.id,patch} : patch);
      edit();
    }}/>}
    {deleting && <Modal title="删除定时任务" onClose={()=>remove()}>
      <Form danger label="删除" onCancel={()=>remove()} submit={async()=>{
        const index = tasks.findIndex(task=>task.id===deleting.id);
        const panel = document.querySelector('.schedule-panel');
        await change('delete',{id:deleting.id});
        remove();
        requestAnimationFrame(()=>{
          if (panel?.isConnected) (panel.querySelectorAll('.schedule-card [role=switch]')[index] ?? panel.querySelector('.primary-button'))?.focus();
        });
      }}>
        <p>确定删除「{deleting.title}」和全部运行记录？已发送的消息会保留。</p>
      </Form></Modal>}
  </div>;
}
