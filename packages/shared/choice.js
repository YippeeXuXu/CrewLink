// A question can recommend an option by ID, or mark options individually for multi-select.
export function recommendedIds(question) {
  const { options, recommended, multiSelect } = question;
  const ids = options.filter(option => option.id === recommended || option.recommended === true).map(option => option.id);
  if (!ids.length) return [options[0].id];
  return multiSelect ? ids : ids.slice(0, 1);
}

export function submittedChoices(message, step) {
  if (step.toolName !== 'ask_user_choice' || step.isError) return [];
  const prompt = message.toolCalls?.find(call => call.id === step.callId)?.arguments;
  return choiceRows(prompt, step.result?.details);
}

export function choiceRows(prompt, result) {
  if (!prompt || !result) return [];
  const questions = prompt.questions ?? [prompt], answers = result.answers ?? [result];
  if (!Array.isArray(questions) || !Array.isArray(answers) || questions.length !== answers.length ||
      questions.some((q, i) => !Array.isArray(q?.options) || !Array.isArray(answers[i]?.selectedIds))) return [];
  return questions.map(({ question, options }, i) => {
    const { selectedIds, customText } = answers[i];
    const labels = options.filter(option => selectedIds.includes(option.id)).map(option => option.label);
    return { question, answer:[...labels, customText].filter(Boolean).join('、') };
  });
}
