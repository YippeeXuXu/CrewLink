import {randomUUID} from 'node:crypto';
import {reasonFor} from './run-inspection.mjs';
import {computeRunId} from '../core/contracts/run-ledger.mjs';
import {filterVisibleItems} from '../core/contracts/policy.mjs';
import {CrewLinkError,principalOf} from './shared.mjs';
import {extractMentionedEmployeeIds, mentionsAll} from '../shared/mentions.js';

const text = {type:'string', minLength:1, pattern:'\\S'};
const definitions = [
  ['delegate_work','委派工作','把一项明确工作交给本群员工。从可派成员名单原样复制完整 employeeId，目标不明确时不要猜。task 写给同事的一句交接话，完整口径、材料、版本与交付要求放在 materials、version、criteria。复核时 kind 传 review。可同时派出多项独立工作，结果会自动送回。',
    {employeeId:{...text,description:'本群可派成员的完整 employeeId。重名必须用完整 ID，不要填序号、岗位或截断 ID。'},
      task:text,kind:{type:'string',enum:['execute','review']},materials:text,version:text,criteria:text},['employeeId','task']],
  ['ask_back','向派出人核实','沿当前委派向派出人提问，保留原任务，收到回答后继续。',{question:text},['question']],
  ['answer_work','答复同事','答复当前委派的回问，让接手人继续原工作。',{delegationId:text,answer:text},['answer']],
  ['cancel_work','取消委派','取消你派出的指定工作以及依赖它的后续步骤，其他工作继续。',{delegationId:text},['delegationId']],
];
export const isDelegationTool = name => definitions.some(d=>d[0]===name);

// Only replayable references and the original authority cross a turn boundary.
// The model cannot choose the sender, caller, audience, parent or return address.
export function relayScope(ctx) {
  const {actor,employeeId,projectId,roomId,runId,ceiling,allowedAudience,publicAudience,hops,chainRootId,
    usesProjectFiles,origin,steps,rootEmployeeIds,ownerTask,foreignSource,assignmentId,delegationReadOnly,ancestors,
    readPublicMaterial,externalOrigin,revisionOf,returnReference,delegationRoot} = ctx;
  return {actor,employeeId,projectId,roomId,runId,ceiling,allowedAudience,publicAudience,hops,chainRootId,
    usesProjectFiles,origin,steps,rootEmployeeIds,ownerTask,foreignSource,assignmentId,delegationReadOnly,ancestors,
    readPublicMaterial,externalOrigin,revisionOf,returnReference,delegationRoot};
}

const active = row => row && !['received','cancelled','paused','failed','unknown'].includes(row.status);
const instruction = a => [a.task,a.materials && '材料：'+a.materials,a.version && '版本：'+a.version,
  a.criteria && '验收要求：'+a.criteria].filter(Boolean).join('\n');

// Match the mention prefix in shared/mentions.js so email addresses stay in the sentence.
const mentionCount = line => line.match(/(?<![A-Za-z0-9._+-])[@＠]/g)?.length ?? 0;

// A single line break can fall in the middle of the handoff sentence.
// Keep its continuation, but leave separate notes and work-order fields in the trace.
function handoffSentence(lines, index = 0) {
  let text = lines[index].trim();
  for (const line of lines.slice(index + 1)) {
    if (/[。！？.!?]$/.test(text) || !line.trim() || mentionCount(line) || /^\s*(?:材料|版本|验收要求)[:：]/.test(line)) break;
    text += '\n' + line.trimEnd();
  }
  return text;
}

// A mention is evidence for a private clarification, never authority to start a run.
function handoffTargets(text, candidates, ctx) {
  if (!/[@＠]/.test(text) || mentionsAll(text)) return [];
  const ids = new Set();
  const prose = text.replace(/`{3}[\s\S]*?`{3}|`[^`\n]*`|^[ \t]*>.*$|“[^”]*”|「[^」]*」/gm, '');
  for (const clause of prose.split(/[。！？；!;?]/)) {
    if (!/[@＠]/.test(clause)) continue;
    // A new addressee starts a new instruction. A bare list of names, however,
    // shares the next action, including when the verb starts on the next line.
    let recipients = [], bareNames = false;
    for (let part of clause.split(/(\n\s*\n)|[,，\n]|(?=(?:请|麻烦|抄送|知会)\s*[@＠])/)) {
      // Only a bare salutation carries over a paragraph break.
      if (part?.startsWith('\n')) {
        if (!bareNames) recipients = [];
        bareNames = false;
      }
      if (!part?.trim()) continue;
      if (/[@＠]/.test(part)) {
        const named = extractMentionedEmployeeIds(part,candidates);
        recipients = bareNames && /^\s*[@＠]/.test(part) ? recipients.concat(named) : named;
        for (const employee of candidates) if (named.includes(employee.id))
          part = part.replaceAll('@'+employee.name,'').replaceAll('＠'+employee.name,'');
      }
      bareNames = /^[\s、和与及:：]*$/.test(part);
      if (!recipients.length || bareNames) continue;
      if (/知悉|知会|仅供|抄送|无需|不用|先别|暂不|不要|请勿|尚未|暂缓|等候|感谢|谢谢/.test(part)) {
        recipients = [];
        continue;
      }
      if (ctx.inbox?.kind === 'return' && /已(?:经)?(?:委派|派给|交给|通知|安排)/.test(part)) continue;
      if (/已(?:经)?(?:完成|送审|交付|开工|核对|处理|复核|接手|补齐|提交|安排|执行|修改|审核|负责|跟进)/.test(part)
        && !/请|麻烦|继续/.test(part)) continue;
      if (/请|麻烦|交给|开工|接手|继续|重派|送审|审查|复核|审核|核查|核对|打回|退改|返工|修改|修订|改稿|补齐|提交|执行|负责|安排|跟进|处理/.test(part))
        for (const id of recipients) ids.add(id);
    }
  }
  return candidates.filter(e => ids.has(e.id));
}

export class Delegations {
  #ledger; #store; #start; #cancel; #authorize; #inFlight; #failed;
  constructor({ledger,store,start,cancel,authorize,inFlight,failed}) {
    this.#inFlight=inFlight; this.#failed=failed;
    this.#ledger=ledger; this.#store=store; this.#start=start; this.#cancel=cancel; this.#authorize=authorize;
  }
  // Rebuild on every call. A file read, revocation or return can narrow the audience after prompting.
  #roster(ctx) {
    const members = [], targets = [];
    const waiting = ctx.inbox?.questionId && this.#ledger.getDelegation(ctx.inbox.questionId)?.args.employeeId;
    const project = ctx.projectId && this.#store.getProject(ctx.projectId);
    const original = ctx.origin && this.#store.getMessage(ctx.origin);
    if (project?.status !== 'active' || ctx.roomId !== ctx.projectId || original?.roomId !== ctx.roomId ||
        (original.authorPrincipalId !== principalOf(ctx.actor) && !original.audience.includes(principalOf(ctx.actor))))
      return {members,targets,waiting};
    const audience = new Set(ctx.usesProjectFiles ? ctx.allowedAudience : ctx.publicAudience);
    const source = {...original,visibility:original.visibilityScope};
    for (const {principalId,role} of project.members) {
      if (!principalId.startsWith('local:')) continue;
      const employeeId = principalId.slice(6);
      const employee = this.#store.getEmployee(employeeId);
      if (!employee) continue;
      // Count names before filtering so a hidden namesake never silently redirects a handoff.
      members.push(employee);
      if (employee.status !== 'active' || employeeId === ctx.employeeId || employeeId === waiting ||
          ctx.ancestors?.includes(employeeId) || !audience.has(principalId) || !original.audience.includes(principalId)) continue;
      const cap = this.#store.capabilities(ctx.projectId,principalId);
      if (!cap.canChat || !filterVisibleItems([source],cap).length ||
          (ctx.usesProjectFiles && (cap.fileGrant === 'chat_only' || !cap.fileIds.includes(ctx.projectId)))) continue;
      targets.push({employeeId,name:employee.name,role,job:employee.role});
    }
    return {members,targets,waiting,project};
  }
  targets(ctx) { return this.#roster(ctx).targets; }
  #uniqueName({members,project},name) {
    const matches = members.filter(m=>m.name?.trim() === name);
    if (!matches.length) return;
    return matches.length === 1 && this.#store.canUseProjectEmployeeName(project,name) ? matches[0] : null;
  }
  handoffTargets(ctx,draft) {
    if (!/[@＠]/.test(draft)) return [];
    const roster = this.#roster(ctx);
    const candidates = roster.targets.map(({employeeId:id,name})=>({id,name}));
    // Mention parsing resolves overlapping text, not identities. Never suggest the first namesake.
    return handoffTargets(draft,candidates,ctx).map(e=>({...e,
      ambiguous:this.#uniqueName(roster,e.name.trim())?.id !== e.id}));
  }
  #recipient(ctx,value) {
    const roster = this.#roster(ctx);
    const {members,targets,waiting} = roster;
    const input = typeof value === 'string' ? value.trim() : '';
    const id = input.replace(/^local:/,'');
    // A qualified principal, UUID or sequence number must never be retried as a name.
    let employee = /^(?:local|peer|human|local-owner):/.test(id) ? undefined : members.find(m=>m.id === id);
    if (!employee && input && !input.includes(':') && !/^(?:\d+|[a-f\d]{8,}(?:-[a-f\d-]*)?)$/i.test(input))
      employee = this.#uniqueName(roster,input);
    const employeeId = employee?.id;
    if (employeeId && employeeId === waiting)
      throw new CrewLinkError('接手人正在等你答复，请用 answer_work 补充材料并继续原委派。');
    if (employeeId && (employeeId === ctx.employeeId || ctx.ancestors?.includes(employeeId)))
      throw new CrewLinkError('派出人正在等待原委派，请沿原单回问或直接回复结果。');
    if (targets.some(m=>m.employeeId === employeeId)) return employeeId;
    const denied = employee?.status === 'active';
    const reason = employee === null ? '本群有重名或无法确认姓名唯一，必须指定完整 employeeId。'
      : denied ? 'auth/context-revoked：本次材料不允许交给该成员。' : '未派出，接手人不可用。';
    const hint = targets.length ? '请从本群可派成员中复制原目标的完整 employeeId；无法确定原目标时请说明情况，不要改派他人。' + JSON.stringify(targets.map(({name,employeeId})=>({name,employeeId})))
      : '本群当前没有可派成员，请说明情况，不要猜测 employeeId。';
    throw new CrewLinkError(denied ? 'auth/context-revoked' : 'employee/unavailable',reason + hint);
  }
  tools(ctx) {
    if (!ctx.projectId || ctx.side || ctx.summary) return [];
    return definitions.filter(([name]) => (name!=='ask_back' || ctx.assignmentId)
      && (name!=='answer_work' || ctx.inbox?.questionId)).map(([name,label,description,properties,required])=>({
      name,label,description,replay:'never',parameters:{type:'object',properties,required,additionalProperties:false},
      execute:async (_callId,args)=>{
        this.#authorize(ctx,name);
        const result=this.#request(ctx,name,args);
        return {content:[{type:'text',text:JSON.stringify(result)}],details:result};
      },
    }));
  }
  #request(ctx,name,args) {
    const pending = ctx.requests ??= [];
    if (name==='cancel_work') {
      const row=this.#ledger.getDelegation(args.delegationId);
      if (!active(row) || row.source.roomId!==ctx.roomId || row.source.employeeId!==ctx.employeeId
        || principalOf(row.source.actor)!==principalOf(ctx.actor)) throw new CrewLinkError('auth/tool-denied');
      if (row.next.kind==='return') throw new CrewLinkError('本次委派已交回结果，无需取消。');
      this.cancel(row.source.chainRootId,row.id,ctx.runId);
      return {status:'cancelled',delegationId:row.id};
    }
    if (name==='delegate_work') {
      const employeeId = this.#recipient(ctx,args.employeeId);
      args={kind:'execute',...args,employeeId};
      if (pending.some(r=>r.name!=='delegate_work')) throw new CrewLinkError('请先完成当前回问。');
      const existing=pending.find(r=>r.args.employeeId===employeeId && instruction(r.args)===instruction(args) && r.args.kind===args.kind);
      if (existing) return existing.receipt;
      const activeMatch=this.#ledger.delegations(ctx.chainRootId).find(row=>active(row) && row.next.kind!=='return'
        && row.source.employeeId===ctx.employeeId && row.source.assignmentId===ctx.assignmentId
        && row.args.employeeId===employeeId && (row.args.kind??'execute')===args.kind
        && instruction(row.args)===instruction(args));
      if (activeMatch) return {status:'queued',delegationId:activeMatch.id,employeeId};
    } else if (pending.length || (name==='ask_back' && !ctx.assignmentId)
      || (name==='answer_work' && (!ctx.inbox?.questionId || (args.delegationId && ctx.inbox.questionId!==args.delegationId)))) {
      throw new CrewLinkError('auth/tool-denied');
    }
    const id=name==='delegate_work' ? randomUUID() : (name==='ask_back' ? ctx.assignmentId : ctx.inbox.questionId);
    const row = name === 'delegate_work' ? undefined : this.#ledger.getDelegation(id);
    const recipient = name === 'ask_back' ? row?.source.employeeId : row?.args.employeeId ?? args.employeeId;
    const receipt={delegationId:id,status:'queued',employeeId:recipient,employeeName:this.#store.getEmployee(recipient)?.name};
    pending.push({name,id,args,receipt});
    return receipt;
  }
  message(ctx, draft) {
    const lines = draft.trim().split(/\r?\n/);
    return ctx.requests.map(({args,receipt})=>{
      const employee = {id:receipt.employeeId, name:receipt.employeeName};
      const mentionsTarget = line => extractMentionedEmployeeIds(line,[employee]).includes(employee.id);
      const index = lines.findIndex(line => mentionsTarget(line) && !line.includes('委派给') &&
        line.replace(/[@＠]/,'').trim() !== employee.name && mentionCount(line) === 1);
      if (index !== -1 && ctx.requests.length === 1) return handoffSentence(lines,index);
      const task = (args.task ?? args.question ?? args.answer).trim().replace(/^委派给[^:：\n]+[:：]\s*/,'');
      const brief = handoffSentence(task.split(/\r?\n/)).split(/[，,；;]\s*(?=材料|版本|验收要求)/)[0];
      return mentionsTarget(brief) ? brief : '@' + (employee.name ?? '原成员') + ' ' + brief;
    }).join('\n');
  }
  #packet(row,kind,message,source,employeeId,prompt,ids=[row.id],triggerMessageId=message.messageId) {
    const runId=computeRunId({roomId:source.roomId,triggerMessageId,employeePrincipalId:'local:'+employeeId});
    const forward=kind==='delegate_work' || kind==='answer_work';
    row.next={kind,id:row.id,ids,messageId:message.messageId,triggerMessageId,runId,employeeId,prompt,
      source,assignmentId:forward ? row.id : row.source.assignmentId,
      readOnly:row.source.delegationReadOnly,
      ancestors:forward ? [...(row.source.ancestors ?? []),row.source.employeeId] : row.source.ancestors};
    row.status='queued';
  }
  // Write all recipients before committing the sending run. A crash may leave a
  // prepared request, but it is delivered only after the sender has committed.
  stage(ctx,message) {
    if (!ctx.requests?.length) return;
    const used=new Set(),source=relayScope(ctx);
    const rows=ctx.requests.map(({name,id,args})=>{
      const row=name==='delegate_work' ? {id,args,source,messageId:message.messageId} : this.#ledger.getDelegation(id);
      if (!active(row)) throw new CrewLinkError('run/cancelled');
      const receiver=name==='ask_back' ? row.source.employeeId : row.args.employeeId;
      if (name==='ask_back') row.pendingQuestion=ctx.inbox?.questionId;
      const title=name==='ask_back' ? '同事回问，请用 answer_work 答复：'+args.question
        : name==='answer_work' ? '派出人已答复，继续原委派：'+args.answer : '收到正式委派';
      const prompt=title+'\n委派编号：'+id+'\n'+instruction(row.args)
        +(row.args.kind==='review' && name!=='ask_back'?'\n请返回复核意见，勿直接改动原稿。':'');
      this.#packet(row,name,message,source,receiver,prompt,[id],used.has(receiver)?randomUUID():message.messageId);
      if (name==='ask_back') row.next.questionId=id;
      if (name==='answer_work' && row.pendingQuestion) {
        const lower=this.#ledger.getDelegation(row.pendingQuestion);
        if (active(lower) && lower.source.assignmentId===id && lower.source.employeeId===receiver) {
          row.next.questionId=lower.id;
          row.next.prompt+='\n请用 answer_work 将答复送回正在等待的下级委派：'+lower.id+'。\n'+lower.next.prompt;
        }
        delete row.pendingQuestion;
      }
      used.add(receiver);
      return row;
    });
    this.#ledger.saveDelegations(rows);
  }
  retry(rows,actor,chainRootId) {
    // Reuse the original mandate. #start rechecks current membership and permissions.
    const batch=rows.map(({row,message})=>{
      const prior=this.#ledger.getDelegation(row.delegationId);
      if (!prior || prior.source.roomId!==message.roomId || prior.args.employeeId!==row.employeeId
        || prior.messageId!==message.messageId || principalOf(prior.source.actor)!==principalOf(actor)
        || ['paused','cancelled','unknown'].includes(prior.status)) throw new CrewLinkError('schedule/target');
      const source={...prior.source,chainRootId,assignmentId:undefined};
      const next={id:randomUUID(),source,args:prior.args,messageId:prior.messageId};
      const prompt='继续未完成的委派。\n委派编号：'+next.id+'\n'+instruction(prior.args)
        +(prior.args.kind==='review'?'\n请返回复核意见，勿直接改动原稿。':'');
      this.#packet(next,'delegate_work',message,source,row.employeeId,prompt,[next.id],randomUUID());
      return next;
    });
    this.#ledger.saveDelegations(batch);
    let first;
    for (const next of batch) {
      const handle=this.#send(next);
      first ??= handle;
    }
    return first;
  }
  #send(row) {
    const next=row.next, {source,employeeId,triggerMessageId,runId}=next;
    const sent=this.#ledger.getRun(source.runId);
    const existing=this.#ledger.getRun(runId);
    if (this.#inFlight(runId)) return;
    if (existing && existing.status!=='accepted') return this.#resume(row,existing);
    try {
      if (sent?.status!=='committed') throw new CrewLinkError('run/interrupted');
      const message=this.#store.getMessage(next.messageId);
      const original=this.#store.getMessage(source.origin);
      if (!message || message.roomId!==source.roomId || !message.audience.includes('local:'+employeeId)
        || message.runId!==source.runId || !original || original.roomId!==source.roomId
        || (original.authorPrincipalId!==principalOf(source.actor) && !original.audience.includes(principalOf(source.actor)))
        || !original.audience.includes('local:'+employeeId))
        throw new CrewLinkError('auth/context-revoked');
      return this.#start({projectId:source.projectId,employeeId,triggerMessageId,chainRootId:source.chainRootId,
        waitForAll:true,text:message.text,inbox:next},source.actor,source,message);
    } catch (error) {
      if (this.#ledger.getRun(runId)?.status==='accepted') this.#ledger.markFailed(runId,error.code ?? 'run/failed');
      row.status='failed';
      if (next.kind!=='return' && sent?.status==='committed') {
        this.#failed(next);
        row.result={status:'failed',reason:error.code ?? 'run/failed',employeeId};
        row.status='pending';
      }
      this.#ledger.saveDelegations([row]);
      if (row.status==='pending') this.#return(row);
    }
  }
  #return(row) {
    // Parallel assignments share one wake-up and the intersection of all result audiences.
    const group=this.#ledger.delegations(row.source.chainRootId).filter(r=>r.source.runId===row.source.runId);
    if (group.some(r=>active(r) && r.status!=='pending')) return;
    const ready=group.filter(r=>r.status==='pending');
    if (!ready.length) return;
    const first=ready[0],source={...first.source};
    const items=ready.map(r=>{
      const message=r.result.messageId && this.#store.getMessage(r.result.messageId);
      const visible=message?.audience.includes('local:'+source.employeeId) && message.roomId===source.roomId
        && this.#store.visibleMessages(source.roomId,source.actor,message.messageId).length;
      if (visible) {
        source.usesProjectFiles ||= message.visibilityScope==='file_read_required';
        source.publicAudience=source.publicAudience.filter(id=>message.audience.includes(id));
        source.allowedAudience=source.allowedAudience.filter(id=>message.audience.includes(id));
      }
      return {委派编号:r.id,员工:this.#store.getEmployee(r.args.employeeId)?.name ?? '原成员',任务:r.args.task,
        版本:r.args.version,状态:r.result.status==='committed'?'已返回':r.result.status==='cancelled'?'已取消':'未完成',
        原因:r.result.reason==='run/no-reply'?'同事已静默结束，没有提供结论。'
          : r.result.status==='committed'?undefined:reasonFor(r.result),回复:visible?message.text:undefined};
    });
    // Only the root may close silently. A delegated author still needs
    // the review outcome (including no opinion) in order to finish their work.
    if (!source.assignmentId && ready.every(r=>r.result.reason==='run/no-reply')) {
      this.#ledger.saveDelegations(ready.map(r=>({...r,status:'received'})));
      return;
    }
    const message=this.#store.getMessage(first.messageId);
    if (!message) {
      this.#ledger.saveDelegations(ready.map(r=>({...r,status:'failed'})));
      return;
    }
    const summary=!source.assignmentId && this.#store.getProject(source.projectId)?.coordinationMode==='coordinator_summary'
      && this.#store.getProject(source.projectId)?.members.some(m=>m.principalId==='local:'+source.employeeId && m.role==='coordinator');
    const prompt=(summary?'本轮为收口汇总。':'原委派有结果。')+
      '核对以下回传。需修改时修订并重新委派复核；已交付且无需补充可用 no_reply，不要重复交付。\n'+JSON.stringify(items);
    this.#packet(first,'return',message,source,source.employeeId,prompt,ready.map(r=>r.id),randomUUID());
    first.next.summary=summary;
    if (ready.some(r=>r.result.status==='outcome_unknown')) {
      first.next.readOnly=true;
      first.next.prompt+='\n有操作结果待核实，只核对现有结果并说明情况，不要重复写入或外发。';
    }
    this.#ledger.saveDelegations([first,...ready.slice(1).map(r=>({...r,status:'received'}))]);
    this.#send(first);
  }
  finish(ctx,result,message) {
    if (!ctx.inbox && !ctx.requests?.length) return;
    const inbound=ctx.inbox && this.#ledger.getDelegation(ctx.inbox.id);
    if (inbound?.status==='cancelled') return;
    const outgoing=this.#ledger.delegations(ctx.chainRootId).filter(r=>r.status==='queued' && r.next.source.runId===ctx.runId
      && r.next.kind!=='return');
    const consumed=inbound?.next.runId===ctx.runId && ctx.inbox.kind==='return';
    if (consumed) inbound.status='received';
    if (outgoing.length && result.status==='committed') {
      if (consumed) this.#ledger.saveDelegations([inbound]);
      else if (inbound?.next.runId===ctx.runId) this.#ledger.saveDelegations([{...inbound,status:'waiting'}]);
      for (const row of outgoing) this.#send(row);
      return;
    }
    if (ctx.inbox?.questionId) {
      const unanswered=this.#ledger.getDelegation(ctx.inbox.questionId);
      if (active(unanswered)) {
        unanswered.status='pending';
        unanswered.result={status:'failed',reason:result.reason ?? 'run/unanswered-delegation'};
        this.#ledger.saveDelegations([unanswered]);
        this.#return(unanswered);
      }
      return;
    }
    const row=ctx.assignmentId && this.#ledger.getDelegation(ctx.assignmentId);
    if (!active(row)) {
      if (consumed) this.#ledger.saveDelegations([inbound]);
      return;
    }
    row.result={status:result.status,reason:result.reason,messageId:message?.messageId};
    row.status='pending';
    this.#ledger.saveDelegations(consumed?[inbound,row]:[row]);
    this.#return(row);
  }
  pause(chainRootId) {
    const rows=this.#ledger.delegations(chainRootId).filter(active);
    this.#ledger.saveDelegations(rows.map(row=>({...row,status:'paused'})));
  }
  cancel(chainRootId,id,except) {
    const rows=this.#ledger.delegations(chainRootId),ids=new Set(id?[id]:rows.map(r=>r.id));
    for (const row of rows) if (ids.has(row.source.assignmentId)) ids.add(row.id);
    const stopped=rows.filter(row=>ids.has(row.id) && active(row));
    this.#ledger.saveDelegations(stopped.map(row=>({...row,status:'cancelled'})));
    if (!id) return;
    for (const row of stopped) if (row.next.runId!==except) this.#cancel(row.next.runId);
    const row=stopped.find(r=>r.id===id);
    if (row) this.#return(row);
  }
  #resume(row,run) {
    const inbox=row.next;
    if (run.status==='cancelled') {
      this.#ledger.saveDelegations([{...row,status:'cancelled'}]);
      this.#return(row);
      return;
    }
    const message=this.#store.replyForRun(run.roomId,run.runId);
    const uncertain=run.status!=='committed' && (run.status==='outcome_unknown' ||
      this.#ledger.getToolCalls(run.runId).some(t=>t.idempotency==='non_idempotent' && (t.status==='dispatched' || t.outcome==='succeeded')));
    const result=uncertain ? {...run,status:'outcome_unknown'} : run;
    // Feed both success and failure into the normal join. A stale running
    // record is never an instruction to execute the worker a second time.
    this.finish({inbox,runId:run.runId,chainRootId:row.source.chainRootId,assignmentId:inbox.assignmentId},result,message);
  }
  recover() {
    for (const saved of this.#ledger.delegations()) {
      const row=this.#ledger.getDelegation(saved.id);
      if (row.status==='pending') this.#return(row);
      else if (row.status==='queued') this.#send(row);
    }
  }
}
