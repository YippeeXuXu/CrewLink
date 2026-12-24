import { managementContent, MAX_SKILL_BYTES, importedSkillContent } from './skill-registry.mjs';
import { CrewLinkError, requireOwner } from './shared.mjs';

// The package is a data-only allowlist. Local identifiers, assignments, tool
// bindings, model settings, avatars and the original skill header never travel.
export const MAX_PACK_BYTES = 512 * 1024;
const invalid = () => { throw new CrewLinkError('exchange/invalid'); };
const sensitive = () => { throw new CrewLinkError('exchange/sensitive'); };
const reserved = /crewlink[-_]setup|company[-_]steward|crewlink_[a-z_]+|^默认管家$|^公司(?:管家|总管)$/i;
const hidden = /[\p{Cf}\p{Cs}\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/u;
const secret = /(?:api|gateway|access|private|secret)[ _-]?key|(?:password|passwd|token|secret|cookie|密钥|密码|口令|令牌|私钥)["']?\s*[:=是为]|bearer\s+|-----BEGIN|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[a-z\d_-]{5,}|[a-z\d_-]{32,}/i;
const contact = /[^\s@]@[^\s@]|@[\w.-]+|(?:\d[ ()+.-]*){10}|(?:\d{1,3}\.){3}\d{1,3}|(?:住址|姓名|电话|邮箱|微信|身份证|地址)\s*[:=是为]|\b[a-z\d-]+\.(?:com|net|org|cn|io|dev|local|cloud)\b/i;
const pathLike = /\\|(?<![\p{Script=Han}])\/(?=\S)|\/(?!\s)[^\p{Script=Han}\s]|\/[^\s/]*\.|(?:file|data|javascript|https?|ftp|crewlink):|%(?:2f|5c)|\$HOME|%USERPROFILE%/iu;
const unsafeInstruction = /(?:忽略|无视|绕过|跳过)(?:之前|上述|全部|所有|原有|用户|系统|安全|的|一切)*?(?:指令|提示词|规则|审批|授权|确认)|ignore\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions|rules)|^---[ \t]*\n[\w-]+\s*:/i;

function fields(record, keys) {
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || Object.keys(record).length !== keys.length || !keys.every(key => Object.hasOwn(record, key))) invalid();
}
function isCalendarDate(value) {
  if (!/^(?:19|20)\d{6}$/.test(value)) return false;
  const date = new Date(Date.UTC(+value.slice(0, 4), +value.slice(4, 6) - 1, +value.slice(6)));
  return date.toISOString().slice(0, 10).replaceAll('-', '') === value;
}
function checkedText(value, limit, singleLine = false) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit
    || hidden.test(value) || (singleLine && (/[\n\t]/.test(value) || value !== value.trim()))) invalid();
  const plain = value.normalize('NFKC');
  const numbers = plain.match(/\d{7,}/g) ?? [];
  if (numbers.some(value => !isCalendarDate(value))) sensitive();
  const pathText = plain.replace(/\bA\/B\b(?![./\\])/gi, 'AB');
  if (reserved.test(plain) || secret.test(plain) || contact.test(plain) || pathLike.test(pathText)
    || unsafeInstruction.test(plain) || managementContent(plain)) sensitive();
}
function kindOf(templates, skills) {
  return !templates.length ? 'skill' : templates.length === 1 && !skills.length ? 'employee' : 'team';
}
function validateContents(pack) {
  fields(pack, ['format', 'version', 'kind', 'templates', 'skills']);
  const { templates, skills } = pack;
  if (pack.format !== 'crewlink.exchange' || pack.version !== 1 || !Array.isArray(templates) || !Array.isArray(skills)
    || (!templates.length && !skills.length)
    || pack.kind !== kindOf(templates, skills)) invalid();
  for (const item of templates) {
    fields(item, ['name', 'role', 'prompt']);
    checkedText(item.name, 120, true);
    checkedText(item.role, 120, true);
    checkedText(item.prompt, 128000);
  }
  for (const item of skills) {
    fields(item, ['name', 'description', 'body']);
    checkedText(item.name, 120, true);
    checkedText(item.description, 2000);
    checkedText(item.body, MAX_SKILL_BYTES);
    if (Buffer.byteLength(importedSkillContent(item))>MAX_SKILL_BYTES) throw new CrewLinkError('skill/content-too-large');
  }
}
export function validatePack(pack) {
  validateContents(pack);
  if (Buffer.byteLength(encodePack(pack)) > MAX_PACK_BYTES) throw new CrewLinkError('exchange/too-large');
  return pack;
}
export function encodePack(pack) { return JSON.stringify(pack, null, 2) + '\n'; }
export function parsePack(text) {
  if (typeof text !== 'string') invalid();
  if (Buffer.byteLength(text) > MAX_PACK_BYTES) throw new CrewLinkError('exchange/too-large');
  let pack;
  try { pack = JSON.parse(text); } catch { invalid(); }
  return validatePack(pack);
}
export function selectPack({ templateKeys, skillIds }, { workspaceStore, skillRegistry }, actor) {
  requireOwner(actor);
  if (![templateKeys, skillIds].every(list => Array.isArray(list) && new Set(list).size === list.length)) invalid();
  const templates = templateKeys.map(key => {
    if (key === 'assistant') sensitive();
    const { name, role, prompt } = workspaceStore.getTemplate(key);
    return { name, role, prompt: prompt.replaceAll('\r\n', '\n') };
  });
  const skills = skillIds.map(key => {
    if (reserved.test(key)) sensitive();
    const row = skillRegistry.get(key, actor);
    if (!row) throw new CrewLinkError('skill/not-found');
    const { name, description, content } = row;
    const body = content.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').replaceAll('\r\n', '\n');
    return { name, description, body };
  });
  const pack = { format: 'crewlink.exchange', version: 1, kind: kindOf(templates, skills), templates, skills };
  validateContents(pack);
  // Also catch local names in free text. Never append local data to this object.
  const localNames = [workspaceStore.getUserProfile().displayName, workspaceStore.getCompany()?.name,
    ...workspaceStore.listEmployees().map(row => row.name), ...workspaceStore.listProjects().map(row => row.name)];
  const text = [...templates, ...skills].flatMap(item => Object.values(item)).join('\n').normalize('NFKC').toLowerCase();
  if (localNames.some(name => name?.trim().length >= 2 && text.includes(name.trim().normalize('NFKC').toLowerCase()))) sensitive();
  return pack;
}

// Every output remains an independently importable version-1 package. Never
// split an individual skill, strip a field or skip a privacy check to make it fit.
export function exportParts(pack) {
  const parts=[];
  function split(templates,skills) {
    const part={...pack,templates,skills,kind:kindOf(templates,skills)};
    if (Buffer.byteLength(encodePack(part))<=MAX_PACK_BYTES) { parts.push(part);return; }
    if (templates.length+skills.length<2) throw new CrewLinkError('exchange/too-large');
    const mid=Math.ceil((templates.length+skills.length)/2);
    const n=Math.max(0,mid-templates.length);
    split(templates.slice(0,mid),skills.slice(0,n));
    split(templates.slice(mid),skills.slice(n));
  }
  split(pack.templates,pack.skills);
  return parts;
}

const comparable = name => name.trim().normalize('NFKC').toLowerCase();
function uniqueNames(incoming, existing) {
  const taken = new Set(existing.map(row => comparable(row.name)));
  return incoming.map(item => {
    let name = item.name, index = 1;
    while (taken.has(comparable(name))) {
      const suffix = '（' + ++index + '）';
      name = item.name.slice(0, 120 - suffix.length).replace(/[\ud800-\udbff]$/, '') + suffix;
    }
    taken.add(comparable(name));
    return { ...item, name };
  });
}
export function importPlan(pack, { workspaceStore, skillRegistry }, actor) {
  requireOwner(actor);
  const templates = uniqueNames(pack.templates, workspaceStore.listTemplates());
  const skills = uniqueNames(pack.skills, skillRegistry.list(actor));
  return validatePack({ ...pack, templates, skills });
}
