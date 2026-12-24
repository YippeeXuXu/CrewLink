import { extractMentionedEmployeeIds } from './mentions.js';

export function distinctMentionNames(members) {
  const names = new Set();
  return members.map(person => {
    const name = person.name;
    const duplicate = members.some(other => other !== person && other.name === name);
    // A partner's name must never turn into a broadcast or a second mention.
    const qualified = /^(所有人|all)(?:$|[^a-z0-9])/i.test(name) || /[@＠]/.test(name)
      ? person.badge + '·' + name.replace(/[@＠]/g,'﹫') : duplicate ? name + '（' + person.badge + '）' : name;
    let label = qualified;
    for (let n=2; names.has(label) || (label !== name && members.some(other => other.name === label)); n++) label = qualified + n;
    names.add(label);
    return { ...person, name:label, ...(duplicate && { ambiguousName:name }) };
  });
}

// The host's external roster is for display and public chat only. Never take
// employee IDs or execution rights from a remote profile.
export function hostMentionMembers(project, employees) {
  const local = project.members.flatMap(m => {
    const employee = employees.find(e => 'local:' + e.id === m.principalId);
    return employee && employee.status !== 'disabled' ? [employee] : [];
  });
  const partners = project.members.flatMap(m => {
    if (!/^(human|peer):/.test(m.principalId) || !m.name) return [];
    const badge = m.principalId.startsWith('human:') ? '外部伙伴' : '外部员工';
    return [{id:m.principalId, name:m.name, badge, remote:true, callable:false, partnerName:m.partnerName}];
  });
  if (!partners.length) return local;
  return distinctMentionNames([...local.map(e => ({...e,badge:'本方员工'})), ...partners]);
}

export function projectMentions(text, roster, joined) {
  if (!/[@＠]/.test(text)) return {ids:[],externalIds:[],targets:[],ambiguous:false};
  const ids = extractMentionedEmployeeIds(text, roster, {includeAll:!joined});
  const externalIds = [], targets = [];
  for (const id of ids) {
    const person = roster.find(p => p.id === id);
    if (!joined && person.remote) externalIds.push(id);
    else if (!joined || person.callable) targets.push(id);
  }
  // A bare namesake is not permission to fall back to the coordinator.
  const ambiguous = !ids.length && roster.some(p => p.ambiguousName) &&
    extractMentionedEmployeeIds(text, roster.filter(p => p.ambiguousName).map(p => ({id:p.id,name:p.ambiguousName}))).length > 0;
  return { ids, externalIds, targets, ambiguous };
}
