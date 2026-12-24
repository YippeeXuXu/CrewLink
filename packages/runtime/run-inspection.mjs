import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CrewLinkError, principalOf } from './shared.mjs';
import { summaryText } from './team-setup.mjs';

const phases = {
  thinking: '正在思考', typing: '正在撰写回复', reading_files: '正在查看资料', using_tool: '正在执行操作',
  retrying: '正在重试', rate_limit_wait: '正在等待模型服务', awaiting_confirmation: '等待确认',
};
const failures = new Map([
  ['provider/retries-exhausted', '多次重试后仍无法连接模型服务'],
  ['provider/request-failed', '模型请求失败，请检查服务连接和模型配置'],
  ['provider/empty-response', '模型没有返回有效回复'],
  ['knowledge/core-window', '模型窗口不足，无法完整放入工作说明和项目规则，请更换模型或精简内容'],
  ['provider/max-tokens', '回复达到长度上限，未能完成'],
  ['provider/key-required', '模型服务尚未配置密钥'],
  ['employee/unavailable', '员工已不可用'],
  ['auth/room-access-denied', '已失去会话访问权限'],
  ['auth/employee-invocation-denied', '项目的派活授权已失效'],
  ['auth/skill-context-revoked', '当前访问范围已变化，不能继续使用先前的资料'],
  ['file/project-directory-changed', '项目工作目录已变化，请重新核对文件'],
  ['run/unanswered-delegation','答复未送达，接手人尚未收到回问的答案'],
  ['run/unsent-delegation','未收到正式委派回执，接手人尚未收到任务'],
  ['auth/context-revoked', '运行期间访问权限发生变化'],
  ['approval/denied', '操作未获批准'],
]);
export function reasonFor({ status, reason }) {
  if (status === 'cancelled') return '运行已取消';
  if (status === 'interrupted' && reason === 'run/tool-loop-paused') return '操作重复，已暂停，可继续处理';
  if (status === 'interrupted') return '应用退出，运行中断';
  if (status === 'outcome_unknown') return '运行中断，已发出的操作结果尚未确认';
  return failures.get(reason) ?? '运行失败，未能完成本次任务';
}

function brief(text, fallback) {
  const label = summaryText(text?.split(/[\r\n]/, 1)[0]);
  if (!label || label === '[已隐藏]' || /[\\/]|sk-|密钥|密码|令牌|api[_ -]?key|password|secret|token|[a-z0-9_-]{32,}/i.test(label)) return fallback;
  return label.length > 60 ? label.slice(0, 60) + '…' : label;
}

// outbox:list performs crash recovery. Inspection reads only pending recipients, never drafts.
function pendingMessages(dataDir, roomIds) {
  const file = dataDir && join(dataDir, 'outbox.sqlite');
  if (!file || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT room AS roomId, target.value AS employeeId, count(*) AS queuedCount " +
      "FROM outbox, json_each(item, '$.targets') AS target WHERE status='pending' " +
      "AND room IN (SELECT value FROM json_each(?)) GROUP BY room, target.value").all(JSON.stringify(roomIds));
  } finally { db.close(); }
}

export function inspectRuns(ctx, args, { store, ledger, approvals, interactions, active, chains, dataDir }) {
  const projectId = ctx.projectId ?? args.projectId;
  const projects = projectId ? [store.getProject(projectId)].filter(Boolean) : store.listProjects();
  const members = ctx.projectId && new Set(projects[0].members.map(member => member.principalId));
  const employees = new Map(), rooms = new Map(projects.map(p => [p.id, brief(p.name, '项目群')]));
  for (const employee of store.listEmployees()) {
    if (args.employeeId && employee.id !== args.employeeId) continue;
    if (members && !members.has('local:' + employee.id)) continue;
    const name = brief(employee.name, '本方员工');
    employees.set(employee.id, name);
    if (!projectId) rooms.set('private:' + principalOf(ctx.actor) + ':' + employee.id, name + '（私聊）');
  }
  const roomIds = [...rooms.keys()];
  const allowed = ({ roomId, employeeId }) => rooms.has(roomId) && employees.has(employeeId);
  const identity = ({ roomId, employeeId }) => ({
    employeeId, employeeName: employees.get(employeeId), roomId, roomName: rooms.get(roomId),
  });
  const queue = new Map(), key = row => row.roomId + '\0' + row.employeeId;
  function enqueue(row) {
    if (!allowed(row)) return;
    const entry = queue.get(key(row)) ?? { ...identity(row), queuedCount: 0 };
    entry.queuedCount += row.queuedCount ?? 1;
    queue.set(key(row), entry);
  }
  try {
    for (const row of pendingMessages(dataDir, roomIds)) enqueue(row);
  } catch { throw new CrewLinkError('outbox/unavailable'); }
  for (const chain of chains) if (!chain.paused && !chain.cancelled) {
    for (const target of chain.pending) enqueue(target);
  }

  const cards = approvals.pendingRunTitles(), choices = interactions.list(), now = Date.now();
  const activeRuns = [...active].filter(allowed).map(run => {
    const matches = item => item.runId === run.runId && item.roomId === run.roomId && item.employeeId === run.employeeId;
    const pending = cards.filter(matches), questions = choices.filter(matches);
    const pendingTitles = [...pending.map(item => item.title), ...questions.map(item => brief(item.question, '等待选择'))];
    const status = pending.length ? 'waiting_approval' : questions.length ? 'waiting_choice' : 'running';
    const phase = pendingTitles.length ? 'awaiting_confirmation' :
      run.phase === 'awaiting_confirmation' ? 'thinking' : run.phase ?? 'thinking';
    const detail = phase === 'reading_files' && run.detail?.startsWith('读取 ') ? '读取项目文件' :
      phase === run.phase && run.detail;
    return {
      ...identity(run), status, elapsedSec: Math.max(0, Math.floor((now - run.startedAt) / 1000)),
      phase, detail: detail || phases[phase] || '正在处理', pendingCount: pendingTitles.length, pendingTitles,
      queuedCount: queue.get(key(run))?.queuedCount ?? 0,
    };
  });
  const employeePrincipalIds = [...employees.keys()].map(id => 'local:' + id);
  const recentRuns = ledger.listRecentRuns({ roomIds, employeePrincipalIds }).map(row => ({
    ...identity({ roomId: row.roomId, employeeId: row.employeePrincipalId.slice(6) }),
    status: row.status, finishedAt: row.finishedAt, ...(row.status !== 'committed' && { reason: reasonFor(row) }),
  }));
  return { activeRuns, queuedRuns: [...queue.values()], recentRuns };
}
