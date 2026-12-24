import { createHash } from 'node:crypto';
import { toolOutcome } from '../shared/tool-status.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const fileRead = /^(read_(project_files?|local_files?|local_document|chat_attachment)|list_(project_files|local_directory)|search_(project|local)_files)$/;

function signature(call, result) {
  const args = JSON.stringify(call.arguments ?? {}, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]]));
  });
  // Call IDs and timestamps change on every request. The returned page (including
  // its hash and range) changes only when the read has made genuine progress.
  const evidence = digest(JSON.stringify(result?.content ?? result?.details ?? null));
  return {callKey:digest(JSON.stringify([call.name,args])),evidence};
}

export class ToolLoop {
  #recent = [];
  #pages = new Map();

  step(calls, results) {
    const byId = new Map(results.map(result => [result.toolCallId,result]));
    let hint;
    for (const call of calls) {
      const result = byId.get(call.id);
      if (call.name === 'run_shell' && call.arguments?.jobId && ['status','output'].includes(call.arguments.action)) {
        this.#recent = [];
        continue;
      }
      const success = result && !['failed','denied'].includes(toolOutcome({isError:result.isError,result}));
      const {callKey,evidence} = signature(call,result);
      const key = callKey + (success ? 'ok' : 'failed') + evidence;
      if (this.#pages.has(callKey) && this.#pages.get(callKey) !== evidence) this.#recent = [];
      const recent = this.#recent;
      recent.push(key);
      if (recent.length > 12) recent.shift();
      let count = 1;
      while (count < recent.length && recent.at(-count - 1) === key) count++;
      if (success && fileRead.test(call.name)) {
        if (this.#pages.get(callKey) === evidence) hint = '该范围与上次读取的内容相同。请利用已有证据推进，缺少的部分可按偏移定位。';
      }
      this.#pages.set(callKey,evidence);
      if ([3,5,8].includes(count)) hint = '相同操作已连续执行 ' + count + ' 次。请依据现有结果推进，或调整参数和方法。';
      if (recent.length === 12 && recent[0] !== recent[1] &&
          recent.every((entry,i) => entry === recent[i % 2])) hint = '两项操作返回的结果没有变化，请利用现有证据或调整方法。';
    }
    return {hint};
  }
}
