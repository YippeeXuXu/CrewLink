import { MAX_BODY_BYTES } from './companion-protocol.mjs';
import { deliveryReceipts } from './retrospective.mjs';
import { recommendedIds } from '../shared/choice.js';
import { randomUUID } from 'node:crypto';
import { CrewLinkError, principalOf, requireOwner } from './shared.mjs';

const reject = () => { throw new CrewLinkError('companion/unavailable'); };
const check = value => { if (!value) reject(); };
const fields = (value, keys) => check(value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key)));
const string = (value, max = Number.MAX_SAFE_INTEGER) => typeof value === 'string' && value.length <= max && !value.includes('\0');
const approvalTypes = new Set(['web_read','external_tool','local_read','local_task','mcp_read','mcp_write','sensitive_read','file_delivery']);

// A mobile session can address exactly one owner-selected, active local DM.
// Assignments, staging, answers and decisions use the normal desktop services.
export function companionAccess({ runtime, actor, redact, sendChat, stageImage }, employeeId, live) {
  requireOwner(actor);
  const owner = principalOf(actor), room = 'private:' + owner + ':' + employeeId;
  const store = runtime.workspaceStore;
  function employee() {
    check(live() && /^[A-Za-z0-9_-]{1,128}$/.test(employeeId));
    const item = store.getEmployee(employeeId);
    check(item && item.id === employeeId && item.status === 'active');
    return item;
  }
  const clean = text => String(text ?? '')
    .replace(/(?:file:\/\/|(?<![A-Za-z])[A-Za-z]:[\\/]|(?:^|[\s“‘（(=：])(?:\/(?!\/)|~\/|\\\\)|\/(?:Users|private|Volumes|home|tmp|etc|var|opt|mnt|root)\/)[^\r\n，。；]*/gmu, '[本机位置]')
    .replace(/https?:\/\/[^/\s@]+@/gi, '[凭据已隐藏]@')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{10,}|Bearer\s+\S+|(?:token|api[_-]?key|password)\s*[:=]\s*\S+)/gi, '[凭据已隐藏]');
  function own(item) {
    if (item.employeeId !== employeeId || item.roomId !== room || !item.runId || item.status !== 'pending') return false;
    const run = runtime.runLedger.getRun(item.runId);
    return run?.roomId === room && run.employeePrincipalId === 'local:' + employeeId;
  }
  function questions() {
    return runtime.interactions.list().filter(own);
  }
  function approvals() {
    return runtime.approvalGateway.listPendingApprovals().filter(item => own(item) && item.projectId === room &&
      [owner, 'local:' + employeeId].includes(item.requesterPrincipalId) && approvalTypes.has(item.operation));
  }
  function decision(item) {
    const target = clean(redact(item.targetLabel));
    const desktopDetails = item.mcpArguments || item.commandInfo || item.directories?.length || item.directoryAccess;
    const canApprove = Boolean(!desktopDetails && target && target === item.targetLabel && target.length <= 600);
    return { id: item.id, title: item.title, target: canApprove ? target : '请在电脑上查看完整操作对象', canApprove };
  }
  function mobileQuestion(item) {
    const recommended = recommendedIds(item);
    return { question: clean(item.question), multi: item.multiSelect, custom: item.allowCustom,
      options: item.options.map(option => ({ label: clean(option.label), description: clean(option.description), recommended: recommended.includes(option.id) })) };
  }
  function mobileAnswer(question, input) {
    check(input && string(input.text) && Array.isArray(input.indices) && input.indices.length <= question.options.length);
    const selectedIds = input.indices.map(index => {
      check(Number.isSafeInteger(index) && question.options[index]);
      return question.options[index].id;
    });
    return { selectedIds, customText: input.text };
  }
  function snapshot(before) {
    const name = employee().name;
    const visible = store.listMessages(room).filter(item => item.roomId === room && item.audience.includes(owner) &&
      ((item.role === 'user' && item.authorPrincipalId === owner) ||
        (item.role === 'assistant' && item.authorPrincipalId === 'local:' + employeeId)));
    const end = before ?? visible.length;
    check(Number.isSafeInteger(end) && end >= 0 && end <= visible.length);
    const start = Math.max(0,end - 12);
    const messages=visible.slice(start,end);
    const since = new Date().setHours(0, 0, 0, 0);
    const today=visible.filter(item=>item.createdAt>=since && item.role==='assistant');
    const delivered=today.reduce((n,item)=>n+deliveryReceipts(item).length,0);
    const result = redact({
      name: clean(name), ...(start && {before:start}),
      messages: messages.map(item => ({ mine: item.role === 'user', text: clean(item.text), at: item.createdAt, attachment: Boolean(item.attachments?.length) })),
      report:{replies:today.length,delivered},
      questions: questions().map(item => ({ id:item.id,
        ...(item.questions ? { questions:item.questions.map(mobileQuestion) } : mobileQuestion(item)) })),
      approvals: approvals().map(decision),
    });
    return result;
  }
  async function dispatch(input) {
    employee();
    if (input?.action === 'state') {
      fields(input, ['action','before']);
      return snapshot(input.before);
    }
    if (input?.action === 'send') {
      fields(input, ['action','text','photo']);
      check(string(input.text) && (input.text.trim() || input.photo));
      const attachments = [];
      let vision;
      if (input.photo !== undefined) {
        check(string(input.photo, MAX_BODY_BYTES) && /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(input.photo));
        const bytes = Buffer.from(input.photo, 'base64');
        check(bytes.toString('base64') === input.photo && bytes.at(-2) === 255 && bytes.at(-1) === 217);
        const { providerAccountId:accountId, modelId, baseUrl } = store.resolveEmployeeModel(employee());
        check(accountId && modelId && baseUrl);
        vision = { employeeId, accountId, modelId, baseUrl };
        const image = await stageImage({ employeeId, mime: 'image/jpeg', dataBase64: input.photo, name: '手机照片.jpg' });
        employee();
        check(image.roomId === room && image.id);
        attachments.push({ id: image.id });
      }
      await sendChat({ employeeId, fromCompanion:true, text: input.text.trim(), attachments, ...(vision && {vision}), triggerMessageId: randomUUID() });
    } else if (input?.action === 'answer') {
      const item = questions().find(row => row.id === input.id);
      check(item);
      if (item.questions) {
        fields(input, ['action','id','answers']);
        check(Array.isArray(input.answers) && input.answers.length === item.questions.length);
        const answers = input.answers.map((answer, i) => mobileAnswer(item.questions[i], answer));
        runtime.interactions.respond({ interactionId:item.id, answers }, actor);
      } else {
        fields(input, ['action','id','indices','text']);
        runtime.interactions.respond({ interactionId:item.id, ...mobileAnswer(item, input) }, actor);
      }
    } else if (input?.action === 'decide') {
      fields(input, ['action','id','accept']);
      const item = approvals().find(row => row.id === input.id);
      check(item && typeof input.accept === 'boolean' && (!input.accept || decision(item).canApprove));
      await runtime.approvalGateway.decideApproval(item.id, actor, input.accept ? 'approve_once' : 'deny');
    } else reject();
    return { accepted: true };
  }
  return { dispatch, employee };
}
