import { CrewLinkError } from './shared.mjs';
import { publicReader, readPublicText } from './public-material.mjs';
import { automaticPublicRead, directOwnerTask } from './permission-policy.mjs';

export function officeDefinitions(ctx, { business, canManageBusiness, external }) {
  if (external || ctx.foreignSource || ctx.actor.kind !== 'local-owner') return [];
  const definitions = [];
  if (business?.canUse({ ...ctx, external })) definitions.push(...business.definitions.filter(t => canManageBusiness || t.replay === 'safe'));
  if (ctx.links?.length && directOwnerTask(ctx, external)) definitions.push(publicReader);
  return definitions;
}

const explanations = {
  'approval/denied':'你未同意查阅，没有发起请求', 'material/not-found':'未找到公开文件，或仓库没有开放访问',
  'material/not-text':'内容不是可读文本', 'material/timeout':'读取超时', 'material/too-large':'文件超过 256 KB',
  'material/unavailable':'暂时无法读取公开文件', 'material/invalid-link':'只支持你本轮发出的公开仓库或文件链接',
};

async function readApproved(ctx, { approvals, fetchFn, activity, event, store }, callId, url, signal, authorize, dispatch) {
  if (!ctx.links.some(item => item.url === url)) throw new CrewLinkError('material/invalid-link');
  const input = { onceOnly:true, operation:'external_tool', projectId:ctx.roomId, employeeId:ctx.employeeId, resource:url, runId:ctx.runId, callId };
  const allowed = () => automaticPublicRead(store.effectiveEmployeePolicy(ctx.employeeId, ctx.projectId));
  const automatic = allowed();
  const recheck = () => {
    authorize();
    if (automatic && !allowed()) throw new CrewLinkError('auth/tool-denied');
  };
  try {
    if (!automatic) {
      const request = approvals.requestApproval(input,ctx.actor,{signal,authorize});
      activity('awaiting_confirmation','等待你确认查阅公开资料');
      event({type:'approval_required',approval:{...request,roomId:ctx.roomId}});
      if (await approvals.waitForDecision(request.id,signal) !== 'approve_once') throw new CrewLinkError('approval/denied');
      authorize();
      approvals.consume(input,ctx.actor,{signal,authorize});
    }
    activity('using_tool','查阅公开资料');
    recheck();
    dispatch();
    const material = await readPublicText(url,{fetchFn,signal,authorize:recheck});
    recheck();
    ctx.readPublicMaterial = true;
    ctx.sources.set(url, material.truncated ? '只读到开头部分' : '');
    return material;
  } finally { approvals.finishCall(ctx.runId,callId); }
}

export function officeTools(ctx, services) {
  const { business, ledger, audit, event } = services;
  const calls = new Set();
  return officeDefinitions(ctx,services).map(definition => ({
    ...definition,
    async execute(callId,args,signal) {
      const {name} = definition;
      if (calls.has(callId)) throw new CrewLinkError('run/duplicate-tool-call');
      calls.add(callId);
      const authorize = () => services.authorize(name);
      const reading = name === publicReader.name;
      let dispatched = false;
      const dispatch = () => {
        ledger.recordToolDispatched(ctx.runId,{callId,idempotency:definition.replay === 'safe' ? 'idempotent':'non_idempotent'});
        dispatched = true;
        event({type:'run_status',status:'tool_dispatched',callId});
        authorize();
      };
      let status = 'failed';
      try {
        authorize();
        let result;
        if (reading) result = await readApproved(ctx,services,callId,args.url,signal,authorize,dispatch);
        else {
          dispatch();
          result = business.execute(name,args,{...ctx,external:false});
        }
        status = 'succeeded';
        return {content:[{type:'text',text:JSON.stringify(result)}],details:reading?{source:result.source,truncated:result.truncated}:result};
      } catch (error) {
        if (reading && Object.hasOwn(explanations,error.code)) {
          if (error.code === 'approval/denied') status='denied';
          const reason=explanations[error.code];
          if (ctx.links.some(link=>link.url===args.url)) ctx.sources.set(args.url,'未读到资料，'+reason);
          return {content:[{type:'text',text:reason+'。请说明未读到的范围，不要声称已查阅。'}],details:{reason}};
        }
        throw new CrewLinkError(error.code ?? 'tool/failed');
      } finally {
        if (dispatched) ledger.recordToolFinished(ctx.runId,{callId,outcome:status==='succeeded'?'succeeded':'failed'});
        audit?.record({kind:'tool',action:name,status,runId:ctx.runId,roomId:ctx.roomId,employeeId:ctx.employeeId,risk:reading?'medium':'low'});
      }
    },
  }));
}
