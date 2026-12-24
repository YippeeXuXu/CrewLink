import { randomUUID } from 'node:crypto';
import { requireOwner, CrewLinkError } from './shared.mjs';

const questionFields = {
  recommended: { type: 'string', description: '推荐选项的 id，省略时默认第一项。', maxLength: 64 },
  question: { type: 'string', minLength: 1 }, multiSelect: { type: 'boolean' }, allowCustom: { type: 'boolean' },
  options: { type: 'array', minItems: 2, items: { type: 'object', additionalProperties: false, required: ['id', 'label'], properties: {
    recommended: { type: 'boolean' }, id: { type: 'string', minLength: 1, maxLength: 64 }, label: { type: 'string', minLength: 1 }, description: { type: 'string' },
  } } },
};
export const CHOICE_PARAMETERS = { type: 'object', additionalProperties: false, properties: {
  ...questionFields,
  questions: { type: 'array', minItems: 1, items: {
    type: 'object', additionalProperties: false, required: ['question', 'options'], properties: questionFields,
  } },
} };

function question(input) {
  if (!input || typeof input.question !== 'string' || !input.question.trim() || !Array.isArray(input.options) || input.options.length < 2
    || new Set(input.options.map(x => x?.id)).size !== input.options.length || input.options.some(x => !x || typeof x.id !== 'string' || !x.id.trim() || x.id.length > 64 || typeof x.label !== 'string' || !x.label.trim() || (x.description !== undefined && (typeof x.description !== 'string')))
    || ['multiSelect', 'allowCustom'].some(key => input[key] !== undefined && typeof input[key] !== 'boolean')) throw new CrewLinkError('interaction/invalid-question');
  return { ...structuredClone(input), multiSelect: input.multiSelect ?? false, allowCustom: input.allowCustom ?? true };
}

function answerFor(prompt, { selectedIds = [], customText = '' }) {
  if (!Array.isArray(selectedIds) || new Set(selectedIds).size !== selectedIds.length || selectedIds.some(id => !prompt.options.some(x => x.id === id)) || (!prompt.multiSelect && selectedIds.length > 1)
    || typeof customText !== 'string' || (!prompt.allowCustom && customText.trim()) || (!selectedIds.length && !customText.trim())) throw new CrewLinkError('interaction/invalid-answer');
  return { selectedIds, customText: customText.trim() };
}

export class ChatInteractions {
  #pending = new Map();
  list() { return [...this.#pending.values()].map(x => structuredClone(x.prompt)); }
  ask(input, context, { signal, emit, onAnswer } = {}) {
    const batch = input?.questions;
    if (batch !== undefined && (!Array.isArray(batch) || !batch.length)) throw new CrewLinkError('interaction/invalid-question');
    const content = batch ? { question: batch[0]?.question, questions: batch.map(question) } : question(input);
    signal?.throwIfAborted();
    const prompt = { ...content, id: randomUUID(), kind: 'choice', roomId: context.roomId, runId: context.runId, employeeId: context.employeeId, employeeName: context.employeeName,
      status: 'pending' };
    return new Promise((resolve, reject) => {
      const finish = (status, answer, error) => {
        if (!this.#pending.delete(prompt.id)) return;
        signal?.removeEventListener('abort', abort);
        try { emit?.({ type: 'interaction', interaction: { ...prompt, status },
          ...(status === 'answered' && onAnswer && { choiceRecorded:true }) }); } catch { /* Revocation cannot strand a waiter. */ }
        if (error) reject(error); else resolve(answer);
      };
      const abort = () => finish('cancelled', null, new CrewLinkError('run/cancelled'));
      this.#pending.set(prompt.id, { prompt, finish, onAnswer });
      signal?.addEventListener('abort', abort, { once: true });
      try { emit?.({ type: 'interaction', interaction: prompt }); } catch { abort(); }
    });
  }
  respond({ interactionId, answers, ...single }, actor) {
    requireOwner(actor); const entry = this.#pending.get(interactionId);
    if (!entry) throw new CrewLinkError('interaction/not-pending');
    const { prompt } = entry;
    // Validate the entire batch before settling its single pending request.
    if (prompt.questions && (!Array.isArray(answers) || answers.length !== prompt.questions.length)) throw new CrewLinkError('interaction/invalid-answer');
    const answer = prompt.questions
      ? { answers: prompt.questions.map((q, index) => answerFor(q, answers[index] ?? {})) }
      : answerFor(prompt, single);
    entry.onAnswer?.(prompt, answer);
    entry.finish('answered', answer); return { interactionId, status: 'answered', ...answer };
  }
  cancelRun(runId) { for (const entry of [...this.#pending.values()]) if (entry.prompt.runId === runId) entry.finish('cancelled', null, new CrewLinkError('run/cancelled')); }
  close() { for (const entry of [...this.#pending.values()]) entry.finish('cancelled', null, new CrewLinkError('run/cancelled')); }
}
