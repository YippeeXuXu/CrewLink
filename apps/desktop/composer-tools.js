import { explicitSkillIds } from '../../packages/shared/skill-invocation.js';

export const LONG_TEXT_THRESHOLD = 4000;
export function isLongText(text) {
  if (text.length < LONG_TEXT_THRESHOLD) return false;
  // Count Unicode code points without copying an entire pasted document into an array.
  let length = 0;
  for (const _ of text) if (++length >= LONG_TEXT_THRESHOLD) return true;
  return false;
}

export function skillMarkers(text) {
  return explicitSkillIds(text).map(id => `[skill:${id}]`).join(' ');
}

function matches(query, name, id = '', keywords = '') {
  if (!query || keywords.toLowerCase().includes(query)) return true;
  return [name, id].some(value => {
    const lower = value.toLowerCase();
    let from = 0;
    for (const char of query) {
      const at = lower.indexOf(char, from);
      if (at === -1) return false;
      from = at + char.length;
    }
    return true;
  });
}

// The menu exposes enabled skills, never executable tools or permission grants.
export function composerCommands({ skills = [], quickCommands = [], actions = [], internal, query = '', text = '', manage }) {
  const q = query.trim().toLowerCase();
  const selected = new Set(explicitSkillIds(text));
  const commands = [];
  if (internal) for (const skill of skills) {
    if (!skill.enabled || !matches(q, skill.name, skill.id, skill.description)) continue;
    commands.push({ group:'调用技能', icon:'skill', name:skill.name, id:skill.id, description:skill.description,
      text:`[skill:${skill.id}]`, selected:selected.has(skill.id) });
  }
  if (q) {
    // A guide may mention a different skill in its description. Prefer the requested slug.
    const rank = ({id, name}) => id.toLowerCase() === q ? 0 : name.toLowerCase() === q ? 1 :
      [id, name].some(value=>value.toLowerCase().includes(q)) ? 2 : 3;
    commands.sort((a,b)=>rank(a) - rank(b));
  }
  for (const command of quickCommands) {
    if (matches(q, command.name, '', command.text)) commands.push({ ...command, group:'常用指令', icon:'quote', description:command.text });
  }
  if (manage && matches(q,'管理常用指令')) commands.push({ group:'常用指令', icon:'settings', name:'管理常用指令', run:manage });
  if (internal) for (const action of actions) {
    if (action.run && matches(q, action.name, '', action.keywords)) commands.push({ ...action, group:'会话与系统动作' });
  }
  return commands;
}

export function editCommand(text, end, token, command) {
  const start = end - (token?.length ?? 0);
  let before = text.slice(0, start);
  const after = text.slice(end);
  if (command.run || command.selected) return { text:before + after, caret:start };
  if (command.id && before && !/\s$/u.test(before)) before += ' ';
  before += command.text + (command.id ? ' ' : '');
  return { text: before + after, caret: before.length };
}
