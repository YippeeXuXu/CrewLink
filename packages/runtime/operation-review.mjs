import { isProtectedPath } from '../shared/protected-path.js';

export const REVIEW_TIMEOUT_MS = 60_000;
export const reviewReasons = new Set(['allowed', 'denied', 'skipped', 'invalid_format', 'truncated', 'timeout',
  'low_confidence', 'same_model', 'unconfigured', 'provider_error']);

const reasons = {
  sensitive:'涉及敏感信息或隐藏路径', denied:'代审未确认操作与任务匹配且风险可控', skipped:'代审条件已变化', invalid_format:'代审结果格式无效',
  truncated:'代审结果不完整', timeout:'代审超时', low_confidence:'代审把握不足',
  same_model:'代审身份与执行员工相同', unconfigured:'未配置可用的代审模型', provider_error:'代审模型暂时不可用',
  audit_error:'无法记录代审结果',
};

export function reviewExplanation(policy, employee, external, operation, plan, reason) {
  if (external) return '智能把关未生效 · 涉及外部伙伴的会话由你确认';
  if (policy.reviewer !== 'auto_review') {
    if (employee?.reviewer === 'auto_review') return '智能把关未生效 · 本项目限制了代审或仅允许只读';
    return '智能把关未启用 · ' + (policy.sandbox === 'read_only' ? '超出只读范围' :
      plan.network ? '命令需要联网' : plan.directories?.length ? '超出项目文件夹' : '此操作需要你确认');
  }
  if (reason) return (['unconfigured','provider_error','timeout'].includes(reason) ? '智能把关未生效' : '智能把关转人工') + ' · ' + reasons[reason];
  const cause = plan.network ? '命令联网可能向外发送数据' :
    operation === 'mcp_write' ? '会修改外部服务或产生无法撤回的操作' :
    operation === 'mcp_read' ? '需要使用外部服务授权' :
    operation === 'local_delete' || plan.risk === 'high' ? '删除、重置或覆盖可能无法撤回' :
    plan.replaceOriginal ? '将覆盖已有原件' :
    plan.directories?.length ? '超出本次授权范围' :
    plan.confirm ? '已读取外部资料，需确认后续操作范围' :
    plan.write ? '此操作会改动原件或在授权范围外写入' : '无法核实目标是否在授权范围内';
  return '智能把关已启用 · 本次由你确认，' + cause;
}

function classify(result, employeeId) {
  if (result?.reasonCode) {
    return reviewReasons.has(result.reasonCode) && result.reasonCode !== 'allowed' ? result.reasonCode : 'invalid_format';
  }
  if (typeof result?.reviewerId !== 'string' || !result.reviewerId.trim() ||
      typeof result.allow !== 'boolean' || typeof result.matchesTask !== 'boolean' || !['low', 'medium', 'high'].includes(result.risk) ||
      !Number.isFinite(result.confidence) || result.confidence < 0 || result.confidence > 1) return 'invalid_format';
  if ([employeeId, 'local:' + employeeId].includes(result.reviewerId.trim())) return 'same_model';
  if (!result.allow || !result.matchesTask || result.risk === 'high') return 'denied';
  return result.confidence < 0.8 ? 'low_confidence' : 'allowed';
}

export async function reviewDecision(reviewOperation, input) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), REVIEW_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout.signal]) : timeout.signal;
  let cancel;
  try {
    signal.throwIfAborted();
    const aborted = new Promise(resolve => {
      cancel = () => resolve(null);
      signal.addEventListener('abort', cancel, { once: true });
    });
    const result = await Promise.race([reviewOperation({ ...input, signal }), aborted]);
    if (!signal.aborted) return classify(result, input.employeeId);
  } catch (error) {
    if (error?.name === 'TimeoutError') return 'timeout';
    if (!signal.aborted) return 'provider_error';
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
  }
  return timeout.signal.aborted ? 'timeout' : 'skipped';
}

// Do not send credentials or a partially redacted operation to a second provider.
const credential = /(?:\b(?:bearer|basic)\s+\S+|(?:password|passwd|secret|token|api[_. -]?key|authorization|cookie|credential|private.?key|密钥|口令|密码|令牌)["']?\s*[:=是为]\s*\S+|\bsk-[\w-]{10,}|gh[pousr]_\w+|github_pat_|xox[baprs]-|AKIA[A-Z0-9]{16}|AIza[\w-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY|https?:\/\/[^/\s@]+@)/iu;
export function sensitiveReviewInput(task, args, commandInfo) {
  const paths = [args.path,args.relPath,args.destination,args.cwd,args.office?.sourcePath,commandInfo?.cwd,...(args.paths ?? [])];
  if (paths.some(path => typeof path === 'string' && (isProtectedPath(path) || /(?:^|[\\/])\.[^.\\/]/u.test(path)))) return true;
  if (commandInfo && (commandInfo.line.includes('[已隐藏]') ||
      /(?:^|[\s\x60"'(=,;|&<>/\\])\.[\p{L}_-]/u.test(commandInfo.line))) return true;
  return credential.test(task?.normalize('NFKC')) || credential.test(JSON.stringify(args).normalize('NFKC').replaceAll('\\"','"'));
}

// The raw call is ephemeral. Only the verdict and sanitized metadata enter the ledger.
export async function guardian(ctx,services,input,signal) {
  const {audit,reviewOperation} = services;
  const task = ctx.ownerTask, readPublicMaterial = Boolean(ctx.readPublicMaterial);
  if (ctx.externalOrigin || ctx.foreignSource || services.external !== false || !input.scoped || !task?.trim()) return 'skipped';
  if (sensitiveReviewInput(task,input.args,input.commandInfo)) return 'sensitive';
  const started = Date.now();
  const reviewer = audit?.config?.reviewer;
  let reasonCode = !reviewOperation ? 'unconfigured' : await reviewDecision(reviewOperation,{
    ...input,projectId:ctx.projectId,task,readPublicMaterial,signal,
  });
  if (task !== ctx.ownerTask || readPublicMaterial !== Boolean(ctx.readPublicMaterial)) reasonCode = 'skipped';
  const status = ['allowed','denied'].includes(reasonCode)?reasonCode:'escalated';
  try {
    if (!audit) return 'audit_error';
    const logged = audit.record({kind:'smart_review',action:input.operation,status,reasonCode,risk:input.risk,durationMs:Date.now()-started,
      roomId:ctx.roomId,employeeId:ctx.employeeId,runId:ctx.runId,callId:input.callId,
      reviewerModel:reviewer?.modelId,reviewerProvider:reviewer?.providerAccountId});
    return logged!==false ? reasonCode : 'audit_error';
  } catch { return 'audit_error'; }
}
