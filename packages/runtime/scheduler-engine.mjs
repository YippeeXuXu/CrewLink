import { CrewLinkError, principalOf, requireOwner } from './shared.mjs';
import { checkAt } from './scheduler-store.mjs';
import { scheduleInFlight, failedMember } from '../shared/schedule.js';

const publicTask = ({history, current, ...row}) => row;
export class SchedulerEngine {
  #workspace; #store; #dispatch; #timer; #now; #notify; #actor; #recovery;
  constructor(workspace, now = () => Date.now(), recovery) {
    this.#recovery=recovery;
    this.#workspace = workspace;
    this.#store = workspace.schedules;
    this.#now = now;
  }
  start(actor, dispatch, notify) {
    this.dispose();
    this.#actor = requireOwner(actor);
    this.#dispatch = dispatch;
    this.#notify = notify;
    const tasks = this.list().map(task => scheduleInFlight(task.lastStatus)
      ? this.#restore(task.id,dispatch) : task);
    this.#arm(tasks);
  }
  #restore(id,dispatch) {
    const task=this.#store.get(id),current=task.current;
    if (!this.#recovery || !current?.members?.length) return publicTask(this.#store.finish(id,this.#now(),'上次运行中断'));
    const settle=restored=>{
      if (this.#dispatch!==dispatch) return;
      const live=new Map(restored?.members.map(member=>[member.runId,member]));
      const members=current.members.map(member=>{
        if (!live.has(member.runId)) return this.#reconcile(member,current.roomId);
        const result=live.get(member.runId);
        live.delete(member.runId);
        return result;
      });
      members.push(...live.values());
      const partial=members.some(m=>m.status==='interrupted' || m.status==='outcome_unknown');
      const note=partial ? members.some(m=>m.files?.length)
        ? '已核实保存的文件，上次运行中断，后续处理未确认。' : '上次运行中断，操作结果待核实。' : null;
      return publicTask(this.#store.finish(id,this.#now(),note,false,{chainRootId:current.chainRootId,members}));
    };
    const active=this.#recovery.activeChain(current.chainRootId);
    if (!active) return settle();
    void active.then(result=>{ if (settle(result)) this.#changed(); });
    return publicTask(task);
  }
  #reconcile(member,roomId) {
    if (!scheduleInFlight(member.status) && member.status!=='queued') return member;
    const {ledger,files}=this.#recovery;
    const {employeeId,runId}=member;
    const run=runId && ledger.getRun(runId);
    const interrupted={...member,status:'interrupted',files:[]};
    if (!run || run.roomId!==roomId || run.employeePrincipalId!=='local:'+employeeId) return interrupted;
    if (run.status==='cancelled') return {...interrupted,status:'cancelled'};
    const store=this.#workspace,actor=this.#actor,owner=principalOf(actor);
    const source=store.getMessage(member.triggerMessageId ?? run.triggerMessageId);
    if (!source || source.roomId!==roomId || !source.audience.includes(owner)) return interrupted;
    const project=store.getProject(roomId);
    if (project && (project.status!=='active' || project.ownerPrincipalId!==owner || project.joinedLinkId ||
        !store.capabilities(roomId,'local:'+employeeId).roomIds.includes(roomId))) return interrupted;
    let reply=store.replyForRun(roomId,runId);
    if (reply && (reply.authorPrincipalId!==run.employeePrincipalId || !reply.audience.includes(owner) ||
        (project && !store.visibleMessages(roomId,actor,reply.messageId).length))) return interrupted;
    const verified=project ? files.verifiedDeliveries({projectId:roomId,actor,runId,employeeId,calls:ledger.getToolCalls(runId)}) : [];
    if (!reply && verified.length && ['interrupted','outcome_unknown'].includes(run.status)) {
      const audience=source.audience.filter(principal=>verified.every(file=>file.audience.includes(principal))
        && store.capabilities(roomId,principal).fileGrant!=='chat_only');
      if (!audience.includes(owner)) return interrupted;
      const process=verified.map(({callId,relPath,sha256})=>({callId,toolName:'create_deliverable',
        outcome:'succeeded',result:{details:{relPath,sha256,status:'committed'}}}));
      reply=store.appendMessage({roomId,runId,messageId:'recovered-'+runId,role:'assistant',authorLabel:member.employeeName,
        originMessageId:source.messageId,visibilityScope:'file_read_required',audience,fileIds:[roomId],process,
        text:'已核实以下文件已保存。上次运行中断，后续处理尚未确认。\n'+verified.map(file=>'`'+file.relPath+'`').join('\n')},
        {kind:'local-employee',callerId:'runtime',employeeId});
    }
    const status=run.status==='committed' && (reply || run.reason==='run/no-reply') ? 'succeeded'
      : run.status==='outcome_unknown' ? 'outcome_unknown' : 'interrupted';
    return {...member,status,messageId:reply?.messageId,summary:reply?.text ?? '',files:verified.map(file=>file.relPath)};
  }
  dispose() {
    clearTimeout(this.#timer);
    this.#timer = this.#dispatch = this.#notify = undefined;
  }
  #arm(tasks) {
    clearTimeout(this.#timer);
    if (!this.#dispatch) return;
    const active = (tasks ?? this.list()).filter(t => t.enabled);
    if (!active.length) return;
    const due = active.reduce((at,t) => Math.min(at,checkAt(t)), Infinity);
    this.#timer = setTimeout(() => {
      for (const task of active) {
        if (checkAt(task) <= this.#now()) this.#run(task.id, true);
      }
      this.#arm();
    }, Math.min(60000, Math.max(0, due - this.#now()))).unref();
  }
  #changed() {
    this.#arm();
    this.#notify?.({ type:'schedules_changed' });
  }
  list() { return this.#store.list(false); }
  get(key) { return publicTask(this.#store.get(key)); }
  history(key) {
    const {current, lastRunAt, lastStatus, history} = this.#store.get(key);
    if (current?.chainRootId) history.unshift({ ...current, status:lastStatus, timestamp:lastRunAt, durationMs:this.#now()-lastRunAt });
    return history;
  }
  target(task, actor = this.#actor) {
    const project = task.targetType === 'project' && this.#workspace.getProject(task.roomId);
    let employeeId = task.employeeId;
    if (task.targetType === 'project') {
      if (project?.status !== 'active' || project.joinedLinkId || project.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('schedule/target');
      employeeId ??= this.#workspace.defaultProjectEmployee(project.id);
      if (!project.members.some(m => m.principalId === 'local:' + employeeId)) throw new CrewLinkError('schedule/target');
    } else if (task.roomId !== 'private:' + principalOf(actor) + ':' + employeeId) throw new CrewLinkError('schedule/target');
    const employee = employeeId && this.#workspace.getEmployee(employeeId);
    if (employee?.status !== 'active') throw new CrewLinkError('schedule/target');
    return { employeeId, label:project ? project.name + ' · ' + employee.name : '私聊 · ' + employee.name };
  }
  plan(input, key, actor = this.#actor) {
    requireOwner(actor);
    const old = key && this.get(key);
    const patch = { ...input };
    if ((patch.targetType ?? old?.targetType) === 'dm' && !patch.roomId && (!old || patch.employeeId || patch.targetType)) {
      patch.roomId = 'private:' + principalOf(actor) + ':' + (patch.employeeId ?? old?.employeeId);
    }
    const plan = this.#store.plan(patch, old, this.#now());
    if (patch.enabled !== false || Object.keys(patch).length > 1) this.target(plan, actor);
    return plan;
  }
  create(input, actor) {
    const task = this.#store.create(this.plan(input, undefined, actor), this.#now());
    this.#changed();
    return publicTask(task);
  }
  update(key, patch, actor) {
    const plan = this.plan(patch, key, actor);
    const row = { ...this.#store.get(key), ...plan, updatedAt:this.#now() };
    if (row.retryChainRootId && !row.history.some(run => run.chainRootId === row.retryChainRootId && run.roomId === row.roomId)) row.retryChainRootId = null;
    if (!row.enabled || row.missedPolicy !== 'run_once') {
      delete row.pending;
      if (row.lastStatus === 'queued') row.lastStatus = 'skipped';
    }
    this.#store.save(row);
    this.#changed();
    return publicTask(row);
  }
  delete(key) {
    const result = this.#store.delete(key);
    this.#changed();
    return result;
  }
  runNow(key) { return this.#run(key, false); }
  retryFailed(key, chainRootId) {
    const task = this.#store.get(key);
    if (scheduleInFlight(task.lastStatus)) throw new CrewLinkError('schedule/busy');
    const prior = task.history.find(run => run.chainRootId === chainRootId);
    if (!prior?.members?.some(failedMember) || prior.roomId !== task.roomId || task.retryChainRootId !== chainRootId) {
      throw new CrewLinkError('schedule/retry-unavailable');
    }
    return this.#run(key, false, prior);
  }
  #run(key, automatic, prior) {
    const dispatch = this.#dispatch;
    if (!dispatch) throw new CrewLinkError('runtime/closed');
    const row = this.#store.claim(key, this.#now(), automatic, prior?.chainRootId);
    if (!row) {
      this.#notify?.({ type:'schedules_changed' });
      return;
    }
    this.#changed();
    let settled = false, reported = false;
    let progress;
    const saveProgress = () => {
      if (settled || this.#dispatch !== dispatch || !progress) return;
      this.#store.progress(key, this.#now(), progress);
      progress = null;
      this.#notify?.({ type:'schedules_changed' });
    };
    const onChainProgress = snapshot => {
      reported = true;
      if (!progress) queueMicrotask(saveProgress);
      progress = snapshot;
    };
    const finish = (error, busy, result) => {
      settled = true;
      if (this.#dispatch !== dispatch) return;
      this.#store.finish(key, this.#now(), error, automatic && busy, result);
      this.#changed();
    };
    void (async () => {
      try {
        const { employeeId } = this.target(row);
        const start = await dispatch({ employeeId, ...(row.targetType === 'project' && {projectId:row.roomId}),
          text:row.prompt, waitForAll:true, onChainProgress,
          ...(prior && { retryMembers:prior.members.filter(failedMember), previousMembers:prior.members }) });
        if (start.chainCompletion) {
          if (!reported) onChainProgress({chainRootId:start.chainRootId, members:[], status:'dispatched'});
          finish(null, false, await start.chainCompletion);
        } else {
          const result = await (start.completion ?? start);
          finish(result.status === 'committed' ? null : result.status === 'cancelled' ? '运行已取消' : '执行失败，请查看会话');
        }
      } catch (error) {
        if (error.code === 'run/employee-busy') finish('员工正在处理其他任务', true);
        else finish(error.code === 'schedule/target' ? '员工或项目已不可用' : '无法执行，请检查模型和权限');
      }
    })();
    return this.get(key);
  }
}
