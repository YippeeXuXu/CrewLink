import {sumUsage} from './usage-ledger.mjs';
import { createHash } from 'node:crypto';
import { principalOf, requireOwner } from './shared.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const runTag = value => createHash('sha256').update(value).digest('hex').slice(0,16);
const within = (time, from, now) => Number.isSafeInteger(time) && time >= from && time <= now;
const daysAgo = (now, days) => {
  const date = new Date(now);
  date.setHours(0,0,0,0);
  date.setDate(date.getDate() - days);
  return date.getTime();
};
const stamp = time => new Date(time).toLocaleDateString('zh-CN');
const clean = text => String(text ?? '').replace(/\s+/gu, ' ').trim();
const titleKey = title => clean(title).normalize('NFKC').toLowerCase();
const sourceOf = ({ messageId, projectId, employeeId, at }) => ({ messageId, projectId, employeeId, at });
// A statement of completion is not a delivery receipt. Group duplicate tool
// responses for the same file version within a message, including local writes.
export function deliveryReceipts(message) {
  const files=new Map();
  for (const step of message.process ?? []) {
    if (step.isError || step.outcome!=='succeeded') continue;
    const result=step.result?.details;
    const name=step.fileReceipt?.name ?? (step.toolName==='create_deliverable' && result?.relPath);
    const version=result?.sha256 ?? step.fileReceipt?.id;
    if (name && version) files.set(JSON.stringify([name,version]),{name,version});
  }
  return [...files.values()];
}

function weekly({from,to,deliveries,totals,scope,employees}) {
  const lines=['工作周报 · '+stamp(from)+' 至 '+stamp(to),scope,
    employees.length+' 位员工，交付 '+totals.delivered+' 份文件，其中 '+totals.revised+' 份通过引用原稿修订。'];
  if (deliveries.length) {
    lines.push('','本期交付');
    for (const item of deliveries) lines.push('· '+stamp(item.at)+' '+item.room+' / '+item.employee+' · '+
      item.title+'（'+(item.revised?'修订':'交付')+'） '+item.file);
  } else lines.push('','本期没有可核对的文件交付记录。');
  return lines.join('\n');
}

function usageOf(attempts) {
  const {totalTokens,requestCount,missingCount}=sumUsage(attempts);
  return {tokens:totalTokens,requests:requestCount,unknown:missingCount,
    estimated:attempts.filter(row=>row.status==='estimated').length};
}

function summarize(deliveries) {
  return {delivered:deliveries.length,revised:deliveries.filter(row=>row.revised).length};
}

function repeatSuggestion(group, key) {
  // A second revision or a parallel answer to the same request is not a second task.
  const jobs = new Map();
  for (const item of group) if (!item.revised && item.internal && !jobs.has(item.origin)) jobs.set(item.origin, item);
  if (jobs.size < 2) return;
  const examples = [...jobs.values()].slice(0,3);
  const first = examples[0], subject = first.title.slice(0,64);
  if (subject.length < 3 || /^(?:新建工作|工作任务|待办事项|未命名工作)$/.test(subject)) return;
  const sources = examples.map(sourceOf);
  const body = [
    '开始前确认「' + subject + '」的本次范围、所需资料和交付格式。',
    '从原会话核对资料范围和版本，再处理实际文件。',
    '对照本次要求复核结果，标出缺失材料和需要确认的事项。',
    '在原会话交付「' + subject + '」，附可核对的文件。',
  ].map((line, index) => (index + 1) + '. ' + line).join('\n');
  return { key, revision: digest([key, sources, body]), name: subject + '流程', body, employeeId: first.employeeId,
    employee: first.employee, projectId: first.projectId, room: first.room, sources };
}

function bottleneck(employee, items) {
  const revisions = items.filter(v => v.projectId && v.revised);
  const projects = new Set(revisions.map(item => item.projectId)).size;
  const jobs = new Set(revisions.map(item => item.origin)).size;
  if (employee.projects < 3 || projects < 2 || jobs < 3 || revisions[0].at - revisions.at(-1).at < 7 * 86400000) return;
  return { title: employee.name + ' · 核对分工', text: '目前参与 ' + employee.projects + ' 个项目，近 30 天交付记录中有 ' + projects +
    ' 个项目的 ' + jobs + ' 项工作曾引用修订。请先核对修订原因，再评估是否需要分派给专人。', sources: revisions.slice(0,4).map(sourceOf) };
}

const median = rows => {
  const items = rows.map(row => row.duration).sort((a,b) => a-b);
  return (items[Math.floor((items.length-1)/2)] + items[Math.floor(items.length/2)]) / 2;
};
function modelSuggestion(group) {
  const reviewed = new Map();
  for (const item of group) {
    if (!item.model || !item.duration || !item.internal) continue;
    // Use at most one observed delivery per original request, across both models.
    reviewed.set(item.origin, item);
  }
  const samples = Map.groupBy([...reviewed.values()], item => item.model);
  const comparable = [...samples].filter(([,items]) => items.length >= 3).map(([model, items]) => ({
    model, items, medianMs: median(items), revisions: items.filter(x => x.revised).length,
  })).sort((a,b) => a.medianMs - b.medianMs);
  if (comparable.length < 2) return;
  const a = comparable[0], b = comparable.at(-1);
  if (a.medianMs * 1.5 > b.medianMs || a.revisions / a.items.length > b.revisions / b.items.length) return;
  const line = item => item.model + ' 的运行耗时中位数为 ' + (item.medianMs / 1000).toFixed(1) + ' 秒，' +
    item.items.length + ' 项中修订 ' + item.revisions + ' 项';
  return { title: group[0].employee + ' · ' + group[0].title,
    text: '近 30 天同一会话的同名工作中，' + line(a) + '。' + line(b) + '。可用相同输入再对比一次，耗时包含等待时间。',
    sources: [...a.items.slice(0,2), ...b.items.slice(0,2)].map(sourceOf) };
}

function evidence(runtime, actor, since, now, projectId, attempts) {
  const logs = runtime.audit.query({ since, ...(projectId && { projectId }) }, actor);
  const durations = new Map();
  for (const log of logs) if (log.kind === 'run' && log.status === 'committed' && within(log.time,since,now) &&
      Number.isFinite(log.durationMs) && log.durationMs > 0) durations.set(log.run, log);
  const byRun = Map.groupBy(attempts, row => row.runId);
  return (message, employeeId, project) => {
    const run = message?.runId;
    if (!run) return {};
    const duration = durations.get(runTag(run)), calls = byRun.get(run);
    if (!duration || duration.employeeId !== employeeId || (duration.projectId ?? null) !== project || !calls?.length ||
      calls.some(row => row.employeeId !== employeeId || (row.projectId ?? null) !== project || row.outcome !== 'succeeded' ||
        row.provider !== calls[0].provider || row.model !== calls[0].model)) return {};
    return { model: calls[0].provider + ' / ' + calls[0].model, duration: duration.durationMs };
  };
}

export function retrospective(runtime, actor, filter = {}, now = Date.now()) {
  const owner = principalOf(requireOwner(actor)), store = runtime.workspaceStore;
  const from = daysAgo(now, 6), since = daysAgo(now, 29);
  const projects = store.listProjects().filter(p => p.status === 'active' && !p.joinedLinkId && p.ownerPrincipalId === owner &&
    p.members.some(member => member.principalId === owner));
  const byProject = new Map(projects.map(p => [p.id, p]));
  const members = new Map(projects.map(project => [project.id, new Set(project.members.map(member => member.principalId))]));
  const all = store.listEmployees().filter(row => row.status === 'active').map(employee => ({
    id: employee.id, name: employee.name, role: clean(employee.role) || '未设职能',
    projects: projects.filter(p => members.get(p.id).has('local:' + employee.id)).length,
  }));
  const employees = all.filter(row => (!filter.role || row.role === filter.role) &&
    (!filter.projectId || members.get(filter.projectId)?.has('local:' + row.id)));
  const byEmployee = new Map(employees.map(emp => [emp.id, emp]));
  const attempts = runtime.usageLedger.listAttempts().filter(row => within(row.createdAt, since, now) && byEmployee.has(row.employeeId) &&
    (!filter.projectId || row.projectId === filter.projectId) && (!row.projectId || members.get(row.projectId)?.has('local:' + row.employeeId)));
  const timing = evidence(runtime, actor, since, now, filter.projectId, attempts);
  const history=[];
  const rooms=projects.filter(p=>!filter.projectId || p.id===filter.projectId).map(p=>p.id);
  if (!filter.projectId) rooms.push(...employees.map(e=>'private:'+owner+':'+e.id));
  for (const roomId of rooms) {
    const project=byProject.get(roomId),projectId=project?.id ?? null;
    for (const message of store.ownerReceipts(roomId,actor,since)) {
      if (message.createdAt>now || !message.authorPrincipalId.startsWith('local:')) continue;
      const employee=byEmployee.get(message.authorPrincipalId.slice(6));
      if (!employee || (projectId && !members.get(projectId).has(message.authorPrincipalId))
          || (!projectId && roomId!=='private:'+owner+':'+employee.id)) continue;
      const run=message.runId && runtime.runLedger.getRun(message.runId);
      if (!run || run.roomId!==roomId || run.employeePrincipalId!==message.authorPrincipalId) continue;
      const origin=store.getMessage(message.originMessageId ?? run.triggerMessageId);
      const visible=origin?.roomId===roomId && origin.role==='user' && origin.audience.includes(owner)
        && (!projectId || store.visibleMessages(roomId,actor,origin.messageId).length>0);
      const internal=visible && origin.authorPrincipalId===owner && !origin.forwarded &&
        !project?.members.some(member=>/^(?:peer|human):/.test(member.principalId));
      const revised=Boolean(message.revisionOf && visible && origin.replyTo?.messageId===message.revisionOf);
      for (const {name,version} of deliveryReceipts(message)) {
        history.push({employeeId:employee.id,employee:employee.name,projectId,room:project?.name ?? '员工私聊',
          messageId:message.messageId,at:message.createdAt,file:name,version,revised,
          title:visible && clean(origin.text) || name,origin:visible ? origin.messageId : message.messageId,
          internal:internal && run.status==='committed',...timing(message,employee.id,projectId)});
      }
    }
  }
  history.sort((a,b) => b.at - a.at);
  const deliveries = history.filter(item => item.at >= from).map(({ internal, origin, model, duration, ...row }) => row);
  const tips = [], drafts = [];
  const grouped = Map.groupBy(history, row => digest([row.employeeId, row.projectId, titleKey(row.title)]));
  for (const [key, items] of grouped) {
    const proposal = repeatSuggestion(items,key), tip = modelSuggestion(items);
    if (proposal) drafts.push(proposal);
    if (tip) tips.push(tip);
  }
  const usage = Map.groupBy(attempts.filter(row => row.createdAt >= from), row => row.employeeId);
  const historyByEmployee = Map.groupBy(history, row => row.employeeId);
  for (const employee of employees) {
    const items = historyByEmployee.get(employee.id) ?? [];
    const tip = bottleneck(employee,items);
    if (tip) tips.push(tip);
    Object.assign(employee, summarize(items.filter(item => item.at >= from)), usageOf(usage.get(employee.id) ?? []));
  }
  const scope = (filter.projectId ? byProject.get(filter.projectId)?.name ?? '项目不可用' : '全部项目及员工私聊') + ' · ' + (filter.role ?? '全部职能');
  const report = { from, to: now, scope, employees, deliveries, totals: summarize(deliveries),
    projects: projects.map(({ id, name }) => ({ id, name })), roles: [...new Set(all.map(row => row.role))], drafts, tips };
  return { ...report, weekly: weekly(report) };
}
